/**
 * Controller RPC Client (`ControllerClient`) & Worker-Pod Remote LLM Queue
 * (`RemoteLlmQueue` / `createRemoteLlmQueueFromEnv`).
 *
 * Uses a keep-alive `node:http.Agent` over Unix domain sockets, Windows Named
 * Pipes, or loopback TCP for sub-millisecond RPC and live SSE job streaming.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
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
import type {
	ControllerClientPort,
	JobEventFrame,
	OrchestratorJobSpec,
	SubmitJobResult,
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

export class ControllerRpcError extends Error {
	constructor(
		public readonly status: number,
		message: string,
	) {
		super(message);
		this.name = "ControllerRpcError";
	}
}

export class ControllerClient implements ControllerClientPort {
	private readonly target: ParsedEndpointTarget;
	private readonly agent: HttpAgent;

	constructor(
		readonly wireEndpoint: string,
		private readonly authToken: string,
		transportHint?: ControllerTransport,
	) {
		this.target = parseWireEndpoint(wireEndpoint, transportHint);
		this.agent = new HttpAgent({
			keepAlive: true,
			maxSockets: 64,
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
		this.agent.destroy();
	}

	async requestJson<T>(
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

			const req = httpRequest(
				{
					...(this.target.socketPath
						? { socketPath: this.target.socketPath }
						: { hostname: this.target.hostname, port: this.target.port }),
					method,
					path: pathWithQuery,
					agent: this.agent,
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
							finish(() => reject(new ControllerRpcError(status, msg)));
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
							new Error(
								`Controller RPC ${method} ${pathWithQuery} timed out after ${options.timeoutMs}ms`,
							),
						),
					);
				}, options.timeoutMs);
				timeoutTimer.unref?.();
			}

			req.on("error", (err) => finish(() => reject(err)));
			if (payload !== undefined) req.write(payload);
			req.end();
		});
	}

	health(timeoutMs = 2_000): Promise<ControllerHealthSummary> {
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
		return this.requestJson<SubmitJobResult>("POST", "/internal/jobs", {
			spec,
			...options,
		});
	}

	async getJob(jobIdOrPrefix: string): Promise<OrchestratorJobSummary | null> {
		try {
			const res = await this.requestJson<{
				job: OrchestratorJobSummary | null;
			}>("GET", `/internal/jobs/${encodeURIComponent(jobIdOrPrefix)}`);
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
		);
		return res.jobs;
	}

	setDesiredState(
		jobIdOrTargetId: string,
		desiredState: "running" | "paused" | "cancelled",
		options?: { byRunId?: boolean; byPipelineRunId?: boolean },
	): Promise<{ updatedJobIds: string[] }> {
		return this.requestJson<{ updatedJobIds: string[] }>(
			"POST",
			`/internal/jobs/${encodeURIComponent(jobIdOrTargetId)}/desired-state`,
			{
				desiredState,
				byRunId: options?.byRunId === true,
				byPipelineRunId: options?.byPipelineRunId === true,
			},
		);
	}

	async waitForJob(
		jobId: string,
		options?: {
			signal?: AbortSignal;
			onEvent?: (frame: JobEventFrame) => void;
		},
	): Promise<OrchestratorJobSummary> {
		const isDone = (phase: string) =>
			TERMINAL_JOB_PHASES.has(phase as never) || phase === "waiting_batch";

		return new Promise<OrchestratorJobSummary>((resolve, reject) => {
			if (options?.signal?.aborted) {
				reject(
					options.signal.reason ??
						new DOMException("waitForJob aborted", "AbortError"),
				);
				return;
			}

			let settled = false;
			const finish = (fn: () => void) => {
				if (settled) return;
				settled = true;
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
					agent: this.agent,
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

					let buffer = "";
					let lastJob: OrchestratorJobSummary | null = null;

					const processChunk = (text: string) => {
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
										finish(() => resolve(frame.job));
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
						if (settled) return;
						if (lastJob && isDone(lastJob.phase)) {
							finish(() => resolve(lastJob as OrchestratorJobSummary));
							return;
						}
						void this.getJob(jobId).then(
							(polled) => {
								if (polled) finish(() => resolve(polled));
								else
									finish(() =>
										reject(new Error(`Job ${jobId} disappeared during wait`)),
									);
							},
							(err) => finish(() => reject(err)),
						);
					});
				},
			);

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
				if (!settled) finish(() => reject(err));
			});
			req.end();
		});
	}

	postWorkerEvent(msg: WorkerToControllerIpcMessage): Promise<{ ok: true }> {
		return this.requestJson<{ ok: true }>(
			"POST",
			`/internal/workers/${encodeURIComponent(msg.jobId)}/event`,
			msg,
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
		);
	}

	reconcileNow(): Promise<ControllerReconcileCheckResult> {
		return this.requestJson<ControllerReconcileCheckResult>(
			"POST",
			"/internal/reconcile",
			{},
		);
	}

	syncBatches(request?: BatchSyncRequest): Promise<BatchSyncResult> {
		return this.requestJson<BatchSyncResult>(
			"POST",
			"/internal/batch/sync",
			request ?? {},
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
		);
	}

	cancelBatch(
		batchJobId: string,
	): Promise<{ batchJobId: string; status: string }> {
		return this.requestJson<{ batchJobId: string; status: string }>(
			"POST",
			`/internal/batch/${encodeURIComponent(batchJobId)}/cancel`,
			{},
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
		);
	}

	async shutdown(): Promise<void> {
		await this.requestJson<{ ok: true }>("POST", "/internal/shutdown", {});
	}
}

/* ---------- Worker Pod Remote LLM Queue Client ---------- */

const REMOTE_SLOT_STORAGE = new AsyncLocalStorage<boolean>();
const DEFAULT_MAX_QUOTA_WAIT_MS = 30 * 60_000;

export class RemoteLlmQueue implements LlmQueuePort {
	private readonly quotaWaitByRoute = new Map<string, number>();

	constructor(
		private readonly client: ControllerClient,
		private readonly workerId: string,
		private readonly defaultJobId?: string,
	) {}

	async acquireSlot(
		key: string,
		options?: AcquireOptions,
	): Promise<LlmSlotLease> {
		const res = await this.client.requestJson<{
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
				await this.client
					.requestJson("POST", "/internal/llm/release", {
						workerId: this.workerId,
						leaseId: res.leaseId,
						routeKey: key,
						...(outcome?.failureClass
							? { failureClass: outcome.failureClass }
							: {}),
						...(outcome?.responseHeaders
							? { responseHeaders: outcome.responseHeaders }
							: {}),
					})
					.catch(() => {
						// Best-effort if controller is shutting down; pod exit also reclaims leases
					});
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
		);
		return res.waitMs;
	}

	async waitForBackpressure(key?: string): Promise<void> {
		await this.client.requestJson("POST", "/internal/llm/backpressure", {
			...(key ? { routeKey: key } : {}),
		});
	}

	maxQuotaWaitMsOf(key: string): number {
		return this.quotaWaitByRoute.get(key) ?? DEFAULT_MAX_QUOTA_WAIT_MS;
	}

	async detailedStats(): Promise<RouteDetailedStats[]> {
		const res = await this.client.requestJson<{ routes: RouteDetailedStats[] }>(
			"GET",
			"/internal/llm/stats",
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
