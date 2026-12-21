/**
 * Controller RPC Client (`ControllerClient`) & Worker-Pod Remote LLM Queue
 * (`RemoteLlmQueue` / `createRemoteLlmQueueFromEnv`).
 *
 * Uses a keep-alive `node:http.Agent` over Unix domain sockets, Windows Named
 * Pipes, or loopback TCP with universal RPC timeouts and a `30s` SSE idle
 * watchdog + auto-reconnect loop in `waitForJob`.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { AqvenTransportError, computeJitteredBackoffMs } from "@aqven/core";
import type { ControllerTransport } from "@aqven/db/enums";
import type {
	BatchRetryRequest,
	BatchRetryResult,
	BatchSyncRequest,
	BatchSyncResult,
	ControllerHealthSummary,
	ControllerLogsQuery,
	ControllerLogsResponse,
	ControllerReconcileCheckResult,
	HitlResumeRequest,
	OrchestratorJobSummary,
	PipelineRetryRequest,
	PipelineRetryResult,
} from "@aqven/shared";
import { ControllerTransportError } from "../errors";
import type {
	ControllerClientPort,
	JobEventFrame,
	OrchestratorJobSpec,
	SubmitJobResult,
	WorkerEventAck,
	WorkerToControllerIpcMessage,
} from "../ports/controller-port";
import type {
	AcquireOptions,
	LlmQueuePort,
	LlmSlotLease,
	RateLimitSignal,
	RouteDetailedStats,
} from "../ports/llm-port";
import { TERMINAL_JOB_PHASES } from "./job-store";
import type { ControllerConnectionInfo } from "./paths";

export const DEFAULT_FAST_RPC_TIMEOUT_MS = 15_000;
export const DEFAULT_HEALTH_RPC_TIMEOUT_MS = 4_000;
export const DEFAULT_RECONCILE_RPC_TIMEOUT_MS = 30_000;
export const DEFAULT_SSE_IDLE_WATCHDOG_MS = 30_000;

export interface ParsedEndpointTarget {
	transport: ControllerTransport;
	socketPath?: string;
	hostname?: string;
	port?: number;
}

export function parseWireEndpoint(
	wireOrEndpoint: string,
	transportHint?: ControllerTransport,
): ParsedEndpointTarget {
	if (wireOrEndpoint.startsWith("unix:")) {
		return { transport: "unix", socketPath: wireOrEndpoint.slice(5) };
	}
	if (wireOrEndpoint.startsWith("pipe:")) {
		return { transport: "pipe", socketPath: wireOrEndpoint.slice(5) };
	}
	if (
		wireOrEndpoint.startsWith("http://") ||
		wireOrEndpoint.startsWith("https://") ||
		transportHint === "tcp"
	) {
		const url = new URL(wireOrEndpoint);
		return {
			transport: "tcp",
			hostname: url.hostname || "127.0.0.1",
			port: Number(url.port || 80),
		};
	}
	if (wireOrEndpoint.startsWith("\\\\.\\pipe\\") || transportHint === "pipe") {
		return { transport: "pipe", socketPath: wireOrEndpoint };
	}
	return { transport: "unix", socketPath: wireOrEndpoint };
}

export class ControllerRpcError extends AqvenTransportError {
	readonly status: number;

	constructor(status: number, message: string, code?: string) {
		super(message, {
			code: code ?? "",
			httpStatus: status,
		});
		this.name = "ControllerRpcError";
		this.status = status;
	}
}

function abortSleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) {
		return Promise.reject(
			signal.reason ?? new DOMException("waitForJob aborted", "AbortError"),
		);
	}
	return new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => {
			if (signal) signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(
				signal?.reason ?? new DOMException("waitForJob aborted", "AbortError"),
			);
		};
		if (signal) {
			signal.addEventListener("abort", onAbort, { once: true });
		}
	});
}

export class ControllerClient implements ControllerClientPort {
	private readonly target: ParsedEndpointTarget;
	private readonly controlAgent: HttpAgent;
	private readonly acquireAgent: HttpAgent;
	private readonly streamAgent: HttpAgent;

	constructor(
		readonly wireEndpoint: string,
		private readonly authToken: string,
		transportHint?: ControllerTransport,
	) {
		this.target = parseWireEndpoint(wireEndpoint, transportHint);
		// Dedicated control-plane pool for non-blocking RPCs (`/internal/llm/release`,
		// `rate-limit`, `backpressure`, heartbeats, health) so slot releases can never
		// deadlock behind long-polling `/internal/llm/acquire` sockets or SSE streams.
		this.controlAgent = new HttpAgent({
			keepAlive: true,
			keepAliveMsecs: 10_000,
			maxSockets: 128,
		});
		this.acquireAgent = new HttpAgent({
			keepAlive: true,
			keepAliveMsecs: 10_000,
			maxSockets: 256,
		});
		this.streamAgent = new HttpAgent({
			keepAlive: false,
			maxSockets: Number.POSITIVE_INFINITY,
		});
	}

	static fromConnectionInfo(info: ControllerConnectionInfo): ControllerClient {
		const wire =
			info.transport === "unix"
				? `unix:${info.endpoint}`
				: info.transport === "pipe"
					? `pipe:${info.endpoint}`
					: info.endpoint;
		return new ControllerClient(wire, info.authToken, info.transport);
	}

	static fromEnv(): ControllerClient | null {
		const endpoint = process.env.AQVEN_CONTROLLER_ENDPOINT;
		const token = process.env.AQVEN_CONTROLLER_TOKEN;
		if (!endpoint || !token) return null;
		return new ControllerClient(endpoint, token);
	}

	close(): void {
		this.controlAgent.destroy();
		this.acquireAgent.destroy();
		this.streamAgent.destroy();
	}

	async requestJson<T>(
		method: string,
		pathWithQuery: string,
		body?: unknown,
		options?: { timeoutMs?: number; signal?: AbortSignal },
	): Promise<T> {
		const isSafeSocketRetryRoute =
			method === "GET" ||
			pathWithQuery === "/internal/llm/backpressure" ||
			pathWithQuery === "/internal/llm/release" ||
			pathWithQuery === "/internal/llm/acquire";
		const maxAttempts = 3;
		for (let attempt = 1; ; attempt += 1) {
			try {
				return await this.requestJsonOnce<T>(
					method,
					pathWithQuery,
					body,
					options,
				);
			} catch (err) {
				if (options?.signal?.aborted || attempt >= maxAttempts) {
					throw err;
				}
				const shape =
					err && typeof err === "object"
						? (err as {
								code?: unknown;
								message?: unknown;
								reusedSocket?: unknown;
							})
						: {};
				const code = typeof shape.code === "string" ? shape.code : "";
				const msg = typeof shape.message === "string" ? shape.message : "";
				const reused = shape.reusedSocket === true;
				const isBrokenKeepAliveWrite =
					code === "EPIPE" || /\bwrite EPIPE\b/i.test(msg);
				const isEarlyHangUp =
					code === "ECONNRESET" || /\bsocket hang up\b/i.test(msg);
				const canRetry =
					isBrokenKeepAliveWrite ||
					(isEarlyHangUp && (reused || isSafeSocketRetryRoute));
				if (!canRetry) {
					throw err;
				}
				await abortSleep(15 * attempt, options?.signal);
			}
		}
	}

	private async requestJsonOnce<T>(
		method: string,
		pathWithQuery: string,
		body?: unknown,
		options?: { timeoutMs?: number; signal?: AbortSignal },
	): Promise<T> {
		if (options?.signal?.aborted) {
			throw (
				options.signal.reason ??
				new DOMException("Request aborted", "AbortError")
			);
		}
		const payload = body !== undefined ? JSON.stringify(body) : undefined;
		return new Promise<T>((resolve, reject) => {
			let settled = false;
			const finish = (fn: () => void) => {
				if (settled) return;
				settled = true;
				if (timeoutTimer) clearTimeout(timeoutTimer);
				if (options?.signal) {
					options.signal.removeEventListener("abort", onAbort);
				}
				fn();
			};

			const agent =
				pathWithQuery === "/internal/llm/acquire"
					? this.acquireAgent
					: this.controlAgent;
			const req = httpRequest(
				{
					...(this.target.socketPath
						? { socketPath: this.target.socketPath }
						: { hostname: this.target.hostname, port: this.target.port }),
					method,
					path: pathWithQuery,
					agent,
					headers: {
						Authorization: `Bearer ${this.authToken}`,
						Accept: "application/json",
						...(payload !== undefined
							? {
									"Content-Type": "application/json",
									"Content-Length": Buffer.byteLength(payload),
								}
							: {}),
					},
				},
				(res) => {
					const chunks: Buffer[] = [];
					res.on("data", (chunk: Buffer | string) => {
						chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
					});
					res.on("end", () => {
						const raw = Buffer.concat(chunks).toString("utf8");
						const status = res.statusCode ?? 500;
						let parsed: unknown = null;
						if (raw.length > 0) {
							try {
								parsed = JSON.parse(raw);
							} catch {
								parsed = { error: raw };
							}
						}
						if (status >= 200 && status < 300) {
							finish(() => resolve(parsed as T));
						} else {
							const msg =
								parsed &&
								typeof parsed === "object" &&
								"error" in parsed &&
								typeof (parsed as { error?: unknown }).error === "string"
									? (parsed as { error: string }).error
									: `Controller RPC ${method} ${pathWithQuery} failed (${status})`;
							const code =
								parsed &&
								typeof parsed === "object" &&
								"code" in parsed &&
								typeof (parsed as { code?: unknown }).code === "string"
									? (parsed as { code: string }).code
									: undefined;
							finish(() => reject(new ControllerRpcError(status, msg, code)));
						}
					});
				},
			);

			const onAbort = () => {
				req.destroy();
				finish(() =>
					reject(
						options?.signal?.reason ??
							new DOMException("Request aborted", "AbortError"),
					),
				);
			};
			if (options?.signal) {
				options.signal.addEventListener("abort", onAbort, { once: true });
			}

			let timeoutTimer: NodeJS.Timeout | undefined;
			if (options?.timeoutMs && options.timeoutMs > 0) {
				timeoutTimer = setTimeout(() => {
					req.destroy();
					finish(() =>
						reject(
							new ControllerTransportError(
								`Controller RPC ${method} ${pathWithQuery} timed out after ${options.timeoutMs}ms`,
							),
						),
					);
				}, options.timeoutMs);
				timeoutTimer.unref?.();
			}

			req.on("error", (err) => {
				if (err && typeof err === "object" && req.reusedSocket) {
					(err as { reusedSocket?: boolean }).reusedSocket = true;
				}
				finish(() => reject(err));
			});
			if (payload !== undefined) req.write(payload);
			req.end();
		});
	}

	health(
		timeoutMs = DEFAULT_HEALTH_RPC_TIMEOUT_MS,
	): Promise<ControllerHealthSummary> {
		return this.requestJson<ControllerHealthSummary>(
			"GET",
			"/internal/health",
			undefined,
			{ timeoutMs },
		);
	}

	submitJob(
		spec: OrchestratorJobSpec,
		options?: { priority?: number; maxCrashes?: number; expectedHash?: string },
	): Promise<SubmitJobResult> {
		return this.requestJson<SubmitJobResult>(
			"POST",
			"/internal/jobs",
			{
				spec,
				...options,
			},
			{ timeoutMs: DEFAULT_FAST_RPC_TIMEOUT_MS },
		);
	}

	async getJob(jobIdOrPrefix: string): Promise<OrchestratorJobSummary | null> {
		try {
			const res = await this.requestJson<{
				job: OrchestratorJobSummary | null;
			}>(
				"GET",
				`/internal/jobs/${encodeURIComponent(jobIdOrPrefix)}`,
				undefined,
				{ timeoutMs: DEFAULT_FAST_RPC_TIMEOUT_MS },
			);
			return res.job;
		} catch (err) {
			if (err instanceof ControllerRpcError && err.status === 404) {
				return null;
			}
			throw err;
		}
	}

	async listJobs(filter?: {
		activeOnly?: boolean;
		runId?: string;
		pipelineRunId?: string;
		matrixId?: string;
	}): Promise<OrchestratorJobSummary[]> {
		const params = new URLSearchParams();
		if (filter?.activeOnly) params.set("activeOnly", "true");
		if (filter?.runId) params.set("runId", filter.runId);
		if (filter?.pipelineRunId)
			params.set("pipelineRunId", filter.pipelineRunId);
		if (filter?.matrixId) params.set("matrixId", filter.matrixId);
		const qs = params.toString();
		const res = await this.requestJson<{ jobs: OrchestratorJobSummary[] }>(
			"GET",
			`/internal/jobs${qs ? `?${qs}` : ""}`,
			undefined,
			{ timeoutMs: DEFAULT_FAST_RPC_TIMEOUT_MS },
		);
		return res.jobs;
	}

	setDesiredState(
		jobIdOrTargetId: string,
		desiredState: "running" | "paused" | "cancelled",
		options?: {
			byRunId?: boolean;
			byPipelineRunId?: boolean;
			byMatrixId?: boolean;
		},
	): Promise<{ updatedJobIds: string[] }> {
		return this.requestJson<{ updatedJobIds: string[] }>(
			"POST",
			`/internal/jobs/${encodeURIComponent(jobIdOrTargetId)}/desired-state`,
			{
				desiredState,
				byRunId: options?.byRunId === true,
				byPipelineRunId: options?.byPipelineRunId === true,
				byMatrixId: options?.byMatrixId === true,
			},
			{ timeoutMs: DEFAULT_FAST_RPC_TIMEOUT_MS },
		);
	}

	async retryJob(jobIdOrPrefix: string): Promise<OrchestratorJobSummary> {
		const res = await this.requestJson<{ job: OrchestratorJobSummary }>(
			"POST",
			`/internal/jobs/${encodeURIComponent(jobIdOrPrefix)}/retry`,
			{},
			{ timeoutMs: DEFAULT_FAST_RPC_TIMEOUT_MS },
		);
		return res.job;
	}

	private streamJobOnce(
		jobId: string,
		idleWatchdogMs: number,
		isDone: (phase: string) => boolean,
		options?: {
			signal?: AbortSignal;
			onEvent?: (frame: JobEventFrame) => void;
		},
	): Promise<
		| { kind: "settled"; job: OrchestratorJobSummary }
		| { kind: "disconnected"; lastJob: OrchestratorJobSummary | null }
	> {
		return new Promise((resolve, reject) => {
			if (options?.signal?.aborted) {
				reject(
					options.signal.reason ??
						new DOMException("waitForJob aborted", "AbortError"),
				);
				return;
			}

			let finished = false;
			let idleTimer: NodeJS.Timeout | undefined;
			let lastJob: OrchestratorJobSummary | null = null;

			const armIdleWatchdog = () => {
				if (idleTimer) clearTimeout(idleTimer);
				if (idleWatchdogMs <= 0) return;
				idleTimer = setTimeout(() => {
					req.destroy();
					finish(() => resolve({ kind: "disconnected", lastJob }));
				}, idleWatchdogMs);
				idleTimer.unref?.();
			};

			const finish = (fn: () => void) => {
				if (finished) return;
				finished = true;
				if (idleTimer) clearTimeout(idleTimer);
				if (options?.signal) {
					options.signal.removeEventListener("abort", onAbort);
				}
				fn();
			};

			const req = httpRequest(
				{
					...(this.target.socketPath
						? { socketPath: this.target.socketPath }
						: { hostname: this.target.hostname, port: this.target.port }),
					method: "GET",
					path: `/internal/jobs/${encodeURIComponent(jobId)}/stream`,
					agent: this.streamAgent,
					headers: {
						Authorization: `Bearer ${this.authToken}`,
						Accept: "text/event-stream",
					},
				},
				(res) => {
					if ((res.statusCode ?? 500) !== 200) {
						res.resume();
						finish(() =>
							reject(
								new ControllerRpcError(
									res.statusCode ?? 500,
									`Job stream failed with HTTP ${String(res.statusCode)}`,
								),
							),
						);
						return;
					}

					armIdleWatchdog();
					let buffer = "";

					const processChunk = (text: string) => {
						// Reset 30s SSE watchdog on ANY incoming chunk (`: ping\n\n` or `data: ...\n\n`)
						armIdleWatchdog();
						buffer += text;
						let idx = buffer.indexOf("\n\n");
						while (idx >= 0) {
							const block = buffer.slice(0, idx);
							buffer = buffer.slice(idx + 2);
							idx = buffer.indexOf("\n\n");

							for (const line of block.split("\n")) {
								if (!line.startsWith("data:")) continue;
								const dataStr = line.slice(5).trim();
								if (!dataStr) continue;
								try {
									const frame = JSON.parse(dataStr) as JobEventFrame;
									lastJob = frame.job;
									options?.onEvent?.(frame);
									if (frame.type === "settled" || isDone(frame.job.phase)) {
										req.destroy();
										finish(() => resolve({ kind: "settled", job: frame.job }));
										return;
									}
								} catch {
									// Ignore malformed SSE comment/frame
								}
							}
						}
					};

					res.setEncoding("utf8");
					res.on("data", processChunk);
					res.on("end", () => {
						if (finished) return;
						if (lastJob && isDone(lastJob.phase)) {
							finish(() =>
								resolve({
									kind: "settled",
									job: lastJob as OrchestratorJobSummary,
								}),
							);
							return;
						}
						finish(() => resolve({ kind: "disconnected", lastJob }));
					});
					res.on("error", () => {
						finish(() => resolve({ kind: "disconnected", lastJob }));
					});
				},
			);

			armIdleWatchdog();

			const onAbort = () => {
				req.destroy();
				finish(() =>
					reject(
						options?.signal?.reason ??
							new DOMException("waitForJob aborted", "AbortError"),
					),
				);
			};
			if (options?.signal) {
				options.signal.addEventListener("abort", onAbort, { once: true });
			}

			req.on("error", (err) => {
				if (options?.signal?.aborted) {
					onAbort();
					return;
				}
				finish(() => reject(err));
			});
			req.end();
		});
	}

	/**
	 * Streams SSE job frames with a `30s` ping idle watchdog and automatic
	 * reconnection until `isDone(job.phase)` (`succeeded | failed | cancelled | waiting_batch`).
	 * Never resolves a non-terminal `{ phase: "running" }` snapshot on socket drop.
	 */
	async waitForJob(
		jobId: string,
		options?: {
			signal?: AbortSignal;
			idleWatchdogMs?: number;
			onEvent?: (frame: JobEventFrame) => void;
		},
	): Promise<OrchestratorJobSummary> {
		const isDone = (phase: string) =>
			TERMINAL_JOB_PHASES.has(phase as never) || phase === "waiting_batch";
		const idleWatchdogMs =
			options?.idleWatchdogMs ?? DEFAULT_SSE_IDLE_WATCHDOG_MS;

		let consecutiveTransportErrors = 0;

		for (;;) {
			if (options?.signal?.aborted) {
				throw (
					options.signal.reason ??
					new DOMException("waitForJob aborted", "AbortError")
				);
			}

			try {
				const outcome = await this.streamJobOnce(
					jobId,
					idleWatchdogMs,
					isDone,
					options,
				);
				consecutiveTransportErrors = 0;
				if (outcome.kind === "settled") {
					return outcome.job;
				}
			} catch (err) {
				if (options?.signal?.aborted) throw err;
				if (
					err instanceof ControllerRpcError &&
					(err.status === 401 || err.status === 404)
				) {
					throw err;
				}
				consecutiveTransportErrors += 1;
				if (consecutiveTransportErrors > 10) {
					throw err;
				}
			}

			// SSE socket dropped or idle-timed-out before seeing terminal frame:
			// verify job state via RPC and reconnect if still non-terminal!
			try {
				const polled = await this.getJob(jobId);
				consecutiveTransportErrors = 0;
				if (!polled) {
					throw new ControllerTransportError(
						`Job ${jobId} disappeared during wait`,
					);
				}
				if (isDone(polled.phase)) {
					options?.onEvent?.({ type: "settled", job: polled });
					return polled;
				}
			} catch (pollErr) {
				if (options?.signal?.aborted) throw pollErr;
				if (pollErr instanceof ControllerTransportError) {
					consecutiveTransportErrors += 1;
					if (
						pollErr.message.includes("disappeared") ||
						consecutiveTransportErrors > 10
					) {
						throw pollErr;
					}
				} else {
					consecutiveTransportErrors += 1;
					if (consecutiveTransportErrors > 10) {
						throw pollErr;
					}
				}
			}

			const delayMs = computeJitteredBackoffMs(
				Math.max(1, consecutiveTransportErrors),
				{
					baseMs: 150,
					maxMs: 2_000,
				},
			);
			await abortSleep(delayMs, options?.signal);
		}
	}

	postWorkerEvent(msg: WorkerToControllerIpcMessage): Promise<WorkerEventAck> {
		return this.requestJson<WorkerEventAck>(
			"POST",
			`/internal/workers/${encodeURIComponent(msg.jobId)}/event`,
			msg,
			{ timeoutMs: 10_000 },
		);
	}

	getLogs(query?: ControllerLogsQuery): Promise<ControllerLogsResponse> {
		const params = new URLSearchParams();
		if (query?.level && query.level.length > 0) {
			params.set("level", query.level.join(","));
		}
		if (query?.component && query.component.length > 0) {
			params.set("component", query.component.join(","));
		}
		if (query?.epoch !== undefined) {
			params.set("epoch", String(query.epoch));
		}
		if (query?.jobId) params.set("jobId", query.jobId);
		if (query?.runId) params.set("runId", query.runId);
		if (query?.pipelineRunId) params.set("pipelineRunId", query.pipelineRunId);
		if (query?.q) params.set("q", query.q);
		if (query?.limit !== undefined) params.set("limit", String(query.limit));
		if (query?.offset !== undefined) params.set("offset", String(query.offset));
		const qs = params.toString();
		return this.requestJson<ControllerLogsResponse>(
			"GET",
			`/internal/logs${qs ? `?${qs}` : ""}`,
			undefined,
			{ timeoutMs: DEFAULT_FAST_RPC_TIMEOUT_MS },
		);
	}

	reconcileNow(): Promise<ControllerReconcileCheckResult> {
		return this.requestJson<ControllerReconcileCheckResult>(
			"POST",
			"/internal/reconcile",
			{},
			{ timeoutMs: DEFAULT_RECONCILE_RPC_TIMEOUT_MS },
		);
	}

	syncBatches(request?: BatchSyncRequest): Promise<BatchSyncResult> {
		return this.requestJson<BatchSyncResult>(
			"POST",
			"/internal/batch/sync",
			request ?? {},
			{ timeoutMs: 30 * 60_000 },
		);
	}

	retryBatch(
		batchJobId: string,
		request?: BatchRetryRequest,
	): Promise<BatchRetryResult> {
		return this.requestJson<BatchRetryResult>(
			"POST",
			`/internal/batch/${encodeURIComponent(batchJobId)}/retry`,
			request ?? {},
			{ timeoutMs: 120_000 },
		);
	}

	cancelBatch(
		batchJobId: string,
		request?: import("@aqven/shared").BatchCancelRequest,
	): Promise<{
		batchJobId: string;
		status: string;
		fallbackToSync?: boolean;
		jobId?: string | null;
	}> {
		return this.requestJson<{
			batchJobId: string;
			status: string;
			fallbackToSync?: boolean;
			jobId?: string | null;
		}>(
			"POST",
			`/internal/batch/${encodeURIComponent(batchJobId)}/cancel`,
			request ?? {},
			{ timeoutMs: DEFAULT_RECONCILE_RPC_TIMEOUT_MS },
		);
	}

	retryPipeline(
		pipelineRunId: string,
		request?: PipelineRetryRequest,
	): Promise<PipelineRetryResult> {
		return this.requestJson<PipelineRetryResult>(
			"POST",
			`/internal/pipelines/${encodeURIComponent(pipelineRunId)}/retry`,
			request ?? {},
			{ timeoutMs: 30 * 60_000 },
		);
	}

	resumeHitl(
		targetType: "run" | "pipeline_run",
		targetId: string,
		request: HitlResumeRequest,
	): Promise<{
		matchedCount: number;
		status: string;
		resumedRunIds: string[];
	}> {
		return this.requestJson<{
			matchedCount: number;
			status: string;
			resumedRunIds: string[];
		}>(
			"POST",
			`/internal/hitl/${targetType}/${encodeURIComponent(targetId)}/resume`,
			request,
			{ timeoutMs: 30 * 60_000 },
		);
	}

	async shutdown(): Promise<void> {
		await this.requestJson<{ ok: true }>(
			"POST",
			"/internal/shutdown",
			{},
			{ timeoutMs: DEFAULT_FAST_RPC_TIMEOUT_MS },
		);
	}
}

/* ---------- Worker Pod Remote LLM Queue Client ---------- */

const REMOTE_SLOT_STORAGE = new AsyncLocalStorage<boolean>();
const DEFAULT_MAX_QUOTA_WAIT_MS = 30 * 60_000;
export const DEFAULT_MAX_INFLIGHT_ACQUIRE_RPCS = 96;

interface AcquireRpcGateWaiter {
	priority: number;
	seq: number;
	grant: () => void;
}

class LocalAcquireRpcGate {
	private inflight = 0;
	private nextSeq = 0;
	private readonly waiters: AcquireRpcGateWaiter[] = [];

	constructor(private readonly maxInflight: number) {}

	async run<T>(
		fn: () => Promise<T>,
		options?: { priority?: number; signal?: AbortSignal },
	): Promise<T> {
		await this.enter(options?.priority ?? 0, options?.signal);
		try {
			return await fn();
		} finally {
			this.leave();
		}
	}

	private enter(priority: number, signal?: AbortSignal): Promise<void> {
		if (signal?.aborted) {
			return Promise.reject(
				signal.reason ??
					new DOMException("Acquire aborted before RPC", "AbortError"),
			);
		}
		if (this.inflight < this.maxInflight) {
			this.inflight += 1;
			return Promise.resolve();
		}
		return new Promise<void>((resolve, reject) => {
			let cleanupAbort: (() => void) | undefined;
			const waiter: AcquireRpcGateWaiter = {
				priority,
				seq: this.nextSeq++,
				grant: () => {
					cleanupAbort?.();
					resolve();
				},
			};
			// Insert keeping higher priority first, FIFO within equal priority
			let insertIdx = this.waiters.length;
			while (
				insertIdx > 0 &&
				(this.waiters[insertIdx - 1]?.priority ?? 0) < priority
			) {
				insertIdx -= 1;
			}
			this.waiters.splice(insertIdx, 0, waiter);

			if (signal) {
				const onAbort = () => {
					const idx = this.waiters.indexOf(waiter);
					if (idx >= 0) {
						this.waiters.splice(idx, 1);
					}
					reject(
						signal.reason ??
							new DOMException("Acquire aborted in local queue", "AbortError"),
					);
				};
				signal.addEventListener("abort", onAbort, { once: true });
				cleanupAbort = () => signal.removeEventListener("abort", onAbort);
			}
		});
	}

	private leave(): void {
		const next = this.waiters.shift();
		if (next) {
			next.grant();
			return;
		}
		this.inflight = Math.max(0, this.inflight - 1);
	}
}

export class RemoteLlmQueue implements LlmQueuePort {
	private readonly quotaWaitByRoute = new Map<string, number>();
	private readonly acquireRpcGate: LocalAcquireRpcGate;

	constructor(
		private readonly client: ControllerClient,
		private readonly workerId: string,
		private readonly defaultJobId?: string,
		options?: { maxInflightAcquireRpcs?: number },
	) {
		const maxRpcs = Math.max(
			1,
			Math.floor(
				options?.maxInflightAcquireRpcs ?? DEFAULT_MAX_INFLIGHT_ACQUIRE_RPCS,
			),
		);
		this.acquireRpcGate = new LocalAcquireRpcGate(maxRpcs);
	}

	async acquireSlot(
		key: string,
		options?: AcquireOptions,
	): Promise<LlmSlotLease> {
		const res = await this.acquireRpcGate.run(
			() =>
				this.client.requestJson<{
					leaseId: string;
					queueWaitMs: number;
					maxQuotaWaitMs: number;
				}>(
					"POST",
					"/internal/llm/acquire",
					{
						workerId: this.workerId,
						...((options?.jobId ?? this.defaultJobId)
							? { jobId: options?.jobId ?? this.defaultJobId }
							: {}),
						...(options?.runId ? { runId: options.runId } : {}),
						routeKey: key,
						...(options?.priority !== undefined
							? { priority: options.priority }
							: {}),
					},
					{ signal: options?.signal },
				),
			{ priority: options?.priority, signal: options?.signal },
		);

		this.quotaWaitByRoute.set(key, res.maxQuotaWaitMs);
		let released = false;

		return {
			leaseId: res.leaseId,
			queueWaitMs: res.queueWaitMs,
			maxQuotaWaitMs: res.maxQuotaWaitMs,
			release: async (outcome) => {
				if (released) return;
				released = true;
				const body = {
					workerId: this.workerId,
					leaseId: res.leaseId,
					routeKey: key,
					...(outcome?.failureClass
						? { failureClass: outcome.failureClass }
						: {}),
					...(outcome?.responseHeaders
						? { responseHeaders: outcome.responseHeaders }
						: {}),
				};
				for (let attempt = 1; attempt <= 3; attempt += 1) {
					try {
						await this.client.requestJson(
							"POST",
							"/internal/llm/release",
							body,
							{ timeoutMs: DEFAULT_FAST_RPC_TIMEOUT_MS },
						);
						return;
					} catch (err) {
						if (
							err instanceof ControllerRpcError &&
							err.status >= 400 &&
							err.status < 500
						) {
							return;
						}
						if (attempt >= 3) {
							// Best-effort if controller is shutting down; pod exit also reclaims leases
							return;
						}
						await abortSleep(40 * attempt).catch(() => {});
					}
				}
			},
		};
	}

	/**
	 * Reentrancy-safe wrapper around `acquireSlot` so if both `worker/entry.ts`
	 * and a downstream middleware invoke the remote broker on the same call stack,
	 * each LLM call acquires **exactly 1** central broker slot.
	 */
	async runWithSlot<T>(
		routeKey: string,
		options: AcquireOptions | undefined,
		fn: (lease: LlmSlotLease) => Promise<T>,
	): Promise<T> {
		if (REMOTE_SLOT_STORAGE.getStore() === true) {
			return fn({
				leaseId: "reentrant",
				queueWaitMs: 0,
				maxQuotaWaitMs: this.maxQuotaWaitMsOf(routeKey),
				release: () => {},
			});
		}
		const lease = await this.acquireSlot(routeKey, options);
		let outcomeSent = false;
		try {
			const result = await REMOTE_SLOT_STORAGE.run(true, () => fn(lease));
			outcomeSent = true;
			await lease.release();
			return result;
		} catch (err) {
			if (!outcomeSent) {
				const cls =
					err &&
					typeof err === "object" &&
					"class" in err &&
					typeof (err as { class?: unknown }).class === "string"
						? (err as { class: string }).class
						: undefined;
				await lease.release({ failureClass: cls });
			}
			throw err;
		}
	}

	async reportRateLimit(
		key: string,
		signal?: RateLimitSignal,
		leaseId?: string,
	): Promise<number> {
		const res = await this.client.requestJson<{ waitMs: number }>(
			"POST",
			"/internal/llm/rate-limit",
			{
				workerId: this.workerId,
				...(leaseId ? { leaseId } : {}),
				routeKey: key,
				...(signal?.retryAfterMs !== undefined
					? { retryAfterMs: signal.retryAfterMs }
					: {}),
				...(signal?.responseHeaders
					? { responseHeaders: signal.responseHeaders }
					: {}),
			},
			{ timeoutMs: DEFAULT_FAST_RPC_TIMEOUT_MS },
		);
		return res.waitMs;
	}

	async waitForBackpressure(key?: string): Promise<void> {
		try {
			await this.client.requestJson(
				"POST",
				"/internal/llm/backpressure",
				{
					...(key ? { routeKey: key } : {}),
				},
				{ timeoutMs: DEFAULT_FAST_RPC_TIMEOUT_MS },
			);
		} catch (err) {
			// Pull-gate backpressure is strictly an advisory pre-map throttle before
			// `acquireSlot` enforces real broker concurrency/RPM; never abort an entire
			// `andForEach` stage on a transient local IPC socket blip or timeout.
			if (err instanceof ControllerRpcError) {
				throw err;
			}
		}
	}

	maxQuotaWaitMsOf(key: string): number {
		return this.quotaWaitByRoute.get(key) ?? DEFAULT_MAX_QUOTA_WAIT_MS;
	}

	async detailedStats(): Promise<RouteDetailedStats[]> {
		const res = await this.client.requestJson<{ routes: RouteDetailedStats[] }>(
			"GET",
			"/internal/llm/stats",
			undefined,
			{ timeoutMs: DEFAULT_FAST_RPC_TIMEOUT_MS },
		);
		return res.routes;
	}

	close(): void {
		this.client.close();
	}
}

export function createRemoteLlmQueueFromEnv(): RemoteLlmQueue | null {
	const client = ControllerClient.fromEnv();
	const workerId = process.env.AQVEN_WORKER_ID;
	if (!client || !workerId) return null;
	return new RemoteLlmQueue(client, workerId, process.env.AQVEN_JOB_ID);
}
