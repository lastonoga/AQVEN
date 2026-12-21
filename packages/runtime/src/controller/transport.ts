/**
 * Controller IPC/HTTP Transport Server (`ControllerTransportServer`).
 *
 * Serves authenticated JSON RPC + SSE event streams over Unix domain socket,
 * Windows Named Pipe, or loopback TCP (`127.0.0.1`), using constant-time
 * SHA-256 Bearer token comparison (`timingSafeEqual`).
 */
import { createHash, timingSafeEqual } from "node:crypto";
import {
	type IncomingMessage,
	type Server,
	type ServerResponse,
	createServer,
} from "node:http";
import type { Socket } from "node:net";
import {
	CONTROLLER_LOG_COMPONENTS,
	CONTROLLER_LOG_LEVELS,
	type ControllerLogComponent,
	type ControllerLogLevel,
	type ControllerTransport,
	isOneOf,
} from "@aqven/db/enums";
import type {
	BatchCancelRequest,
	BatchRetryRequest,
	BatchRetryResult,
	BatchSyncRequest,
	BatchSyncResult,
	ControllerHealthSummary,
	ControllerLogsQuery,
	ControllerLogsResponse,
	ControllerReconcileCheckResult,
	HitlResumeRequest,
	HitlResumeResult,
	PipelineRetryRequest,
	PipelineRetryResult,
} from "@aqven/shared";
import { ControllerTransportError, NonRetryableJobError } from "../errors";
import {
	type JobEventFrame,
	type OrchestratorJobSpec,
	type WorkerEventAck,
	type WorkerToControllerIpcMessage,
	orchestratorDesiredStateSchema,
	orchestratorJobSpecSchema,
} from "../ports/controller-port";
import {
	AmbiguousEntityIdError,
	EntityNotFoundError,
	InvalidEntityIdError,
	TerminalRunError,
} from "../repositories";
import { type JobStore, TERMINAL_JOB_PHASES } from "./job-store";
import type { LlmBroker } from "./llm-rpc";
import {
	ensureSecureDir,
	removeFileQuietly,
	secureSocketPermissions,
} from "./paths";

const MAX_BODY_BYTES = 16 * 1024 * 1024;

function tokenDigest(token: string): Buffer {
	return createHash("sha256").update(token, "utf8").digest();
}

export function verifyBearerToken(
	authHeader: string | undefined,
	queryToken: string | null,
	expectedDigest: Buffer,
): boolean {
	let candidate: string | null = null;
	if (authHeader?.startsWith("Bearer ")) {
		candidate = authHeader.slice("Bearer ".length).trim();
	} else if (queryToken) {
		candidate = queryToken.trim();
	}
	if (!candidate) return false;
	const actualDigest = tokenDigest(candidate);
	return (
		actualDigest.length === expectedDigest.length &&
		timingSafeEqual(actualDigest, expectedDigest)
	);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buf.length;
		if (total > MAX_BODY_BYTES) {
			throw new ControllerTransportError(
				`Request JSON body exceeds ${MAX_BODY_BYTES} bytes`,
			);
		}
		chunks.push(buf);
	}
	if (chunks.length === 0) return {};
	const text = Buffer.concat(chunks).toString("utf8").trim();
	if (!text) return {};
	return JSON.parse(text);
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
	if (res.writableEnded || res.destroyed) return;
	const raw = JSON.stringify(payload);
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Content-Length": Buffer.byteLength(raw),
		"Cache-Control": "no-store",
	});
	res.end(raw);
}

function bindRequestDisconnectSignal(
	req: IncomingMessage,
	res: ServerResponse,
): { signal: AbortSignal; cleanup: () => void } {
	const controller = new AbortController();
	const socket = res.socket ?? req.socket;
	const onClose = () => {
		if (!res.writableEnded) {
			controller.abort(
				new DOMException("RPC client disconnected", "AbortError"),
			);
		}
	};
	req.on("aborted", onClose);
	res.on("close", onClose);
	socket?.on("close", onClose);
	return {
		signal: controller.signal,
		cleanup: () => {
			req.off("aborted", onClose);
			res.off("close", onClose);
			socket?.off("close", onClose);
		},
	};
}

export interface ControllerTransportHandlers {
	getHealth: () => Promise<ControllerHealthSummary>;
	onShutdownRequested: () => void;
	onWakeReconciler: () => void;
	onActivity: () => void;
	onWorkerEvent: (msg: WorkerToControllerIpcMessage) => Promise<WorkerEventAck>;
	syncBatches: (
		req: BatchSyncRequest,
		signal?: AbortSignal,
	) => Promise<BatchSyncResult>;
	retryBatch: (
		batchJobId: string,
		req: BatchRetryRequest,
	) => Promise<BatchRetryResult>;
	cancelBatch: (
		batchJobId: string,
		req?: BatchCancelRequest,
	) => Promise<{
		batchJobId: string;
		status: string;
		fallbackToSync?: boolean;
		jobId?: string | null;
	}>;
	retryPipeline: (
		pipelineRunId: string,
		req: PipelineRetryRequest,
		signal?: AbortSignal,
	) => Promise<PipelineRetryResult>;
	resumeHitl: (
		targetType: "run" | "pipeline_run",
		targetId: string,
		req: HitlResumeRequest,
		signal?: AbortSignal,
	) => Promise<HitlResumeResult>;
	getLogs: (query: ControllerLogsQuery) => Promise<ControllerLogsResponse>;
	reconcileNow: () => Promise<ControllerReconcileCheckResult>;
}

export interface ControllerTransportOptions {
	transport: ControllerTransport;
	endpoint: string;
	socketDir: string | null;
	authToken: string;
	jobStore: JobStore;
	llmBroker: LlmBroker;
	handlers: ControllerTransportHandlers;
}

export class ControllerTransportServer {
	private server: Server | null = null;
	private boundEndpoint: string;
	private readonly expectedTokenDigest: Buffer;
	private readonly sockets = new Set<Socket>();
	private readonly jobSubscribers = new Map<
		string,
		Set<(frame: JobEventFrame) => void>
	>();
	private readonly globalSubscribers = new Set<
		(frame: JobEventFrame) => void
	>();

	constructor(private readonly opts: ControllerTransportOptions) {
		this.boundEndpoint = opts.endpoint;
		this.expectedTokenDigest = tokenDigest(opts.authToken);
	}

	getEndpoint(): string {
		return this.boundEndpoint;
	}

	getWireEndpoint(): string {
		if (this.opts.transport === "unix") return `unix:${this.boundEndpoint}`;
		if (this.opts.transport === "pipe") return `pipe:${this.boundEndpoint}`;
		return this.boundEndpoint;
	}

	watcherCount(): number {
		let jobSubs = 0;
		for (const set of this.jobSubscribers.values()) {
			jobSubs += set.size;
		}
		return this.globalSubscribers.size + jobSubs;
	}

	broadcastJobEvent(frame: JobEventFrame): void {
		const subs = this.jobSubscribers.get(frame.job.jobId);
		if (subs) {
			for (const listener of [...subs]) {
				listener(frame);
			}
		}
		for (const listener of [...this.globalSubscribers]) {
			listener(frame);
		}
	}

	async start(): Promise<string> {
		if (this.opts.transport === "unix") {
			if (this.opts.socketDir) {
				ensureSecureDir(this.opts.socketDir);
			}
			removeFileQuietly(this.opts.endpoint);
		}

		const server = createServer((req, res) => {
			void this.routeRequest(req, res);
		});
		// Keep server idle timeout well above Node's 5s default so worker pods holding
		// pooled keep-alive Unix/TCP sockets across 10–60s LLM calls do not race EOF/EPIPE.
		server.keepAliveTimeout = 65_000;
		server.headersTimeout = 70_000;
		server.on("connection", (socket) => {
			this.sockets.add(socket);
			socket.once("close", () => this.sockets.delete(socket));
		});

		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			if (this.opts.transport === "tcp") {
				const parsed = new URL(this.opts.endpoint);
				const port = parsed.port ? Number(parsed.port) : 0;
				server.listen(port, parsed.hostname || "127.0.0.1", () => {
					server.removeListener("error", reject);
					const addr = server.address();
					if (addr && typeof addr === "object") {
						this.boundEndpoint = `http://127.0.0.1:${addr.port}`;
					}
					resolve();
				});
			} else {
				server.listen(this.opts.endpoint, () => {
					server.removeListener("error", reject);
					if (this.opts.transport === "unix") {
						secureSocketPermissions(this.opts.endpoint);
					}
					resolve();
				});
			}
		});

		this.server = server;
		return this.boundEndpoint;
	}

	async close(options?: { unlinkSocket?: boolean }): Promise<void> {
		const server = this.server;
		this.server = null;
		this.jobSubscribers.clear();
		this.globalSubscribers.clear();
		for (const socket of this.sockets) {
			try {
				socket.destroy();
			} catch {
				// Ignore
			}
		}
		this.sockets.clear();
		if (server) {
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
			});
		}
		if (this.opts.transport === "unix" && options?.unlinkSocket !== false) {
			removeFileQuietly(this.boundEndpoint);
		}
	}

	private async routeRequest(
		req: IncomingMessage,
		res: ServerResponse,
	): Promise<void> {
		const method = req.method ?? "GET";
		const url = new URL(req.url ?? "/", "http://aqven.local");
		const pathname = url.pathname;

		if (
			!verifyBearerToken(
				req.headers.authorization,
				url.searchParams.get("token"),
				this.expectedTokenDigest,
			)
		) {
			sendJson(res, 401, { ok: false, error: "Unauthorized controller token" });
			return;
		}

		this.opts.handlers.onActivity();

		try {
			if (await this.opts.llmBroker.handleHttpRequest(req, res)) {
				return;
			}

			if (method === "GET" && pathname === "/internal/health") {
				const summary = await this.opts.handlers.getHealth();
				sendJson(res, 200, summary);
				return;
			}

			if (method === "GET" && pathname === "/internal/logs") {
				const levelParam = url.searchParams.get("level");
				const compParam = url.searchParams.get("component");
				const epochParam = url.searchParams.get("epoch");
				const limitParam = url.searchParams.get("limit");
				const offsetParam = url.searchParams.get("offset");
				const query: ControllerLogsQuery = {
					...(levelParam
						? {
								level: levelParam
									.split(",")
									.filter((l): l is ControllerLogLevel =>
										isOneOf(CONTROLLER_LOG_LEVELS, l),
									),
							}
						: {}),
					...(compParam
						? {
								component: compParam
									.split(",")
									.filter((c): c is ControllerLogComponent =>
										isOneOf(CONTROLLER_LOG_COMPONENTS, c),
									),
							}
						: {}),
					...(epochParam && Number.isInteger(Number(epochParam))
						? { epoch: Number(epochParam) }
						: {}),
					...(url.searchParams.get("jobId")
						? { jobId: url.searchParams.get("jobId") ?? undefined }
						: {}),
					...(url.searchParams.get("runId")
						? { runId: url.searchParams.get("runId") ?? undefined }
						: {}),
					...(url.searchParams.get("pipelineRunId")
						? {
								pipelineRunId:
									url.searchParams.get("pipelineRunId") ?? undefined,
							}
						: {}),
					...(url.searchParams.get("q")
						? { q: url.searchParams.get("q") ?? undefined }
						: {}),
					...(limitParam && Number.isInteger(Number(limitParam))
						? { limit: Number(limitParam) }
						: {}),
					...(offsetParam && Number.isInteger(Number(offsetParam))
						? { offset: Number(offsetParam) }
						: {}),
				};
				const logs = await this.opts.handlers.getLogs(query);
				sendJson(res, 200, logs);
				return;
			}

			if (method === "POST" && pathname === "/internal/reconcile") {
				const check = await this.opts.handlers.reconcileNow();
				sendJson(res, 200, check);
				return;
			}

			if (method === "POST" && pathname === "/internal/shutdown") {
				sendJson(res, 200, { ok: true });
				setImmediate(() => this.opts.handlers.onShutdownRequested());
				return;
			}

			if (method === "GET" && pathname === "/internal/events") {
				this.handleGlobalSse(req, res);
				return;
			}

			if (method === "POST" && pathname === "/internal/jobs") {
				const raw = (await readJsonBody(req)) as {
					spec?: unknown;
					priority?: number;
					maxCrashes?: number;
					expectedHash?: string;
				};
				const spec: OrchestratorJobSpec = orchestratorJobSpecSchema.parse(
					raw?.spec ?? raw,
				);
				const created = await this.opts.jobStore.createJob({
					spec,
					priority:
						typeof raw?.priority === "number" ? raw.priority : undefined,
					maxCrashes:
						typeof raw?.maxCrashes === "number" ? raw.maxCrashes : undefined,
					expectedHash:
						typeof raw?.expectedHash === "string"
							? raw.expectedHash
							: undefined,
				});
				const summary = await this.opts.jobStore.getJob(created.jobId);
				if (!summary) {
					throw new ControllerTransportError(
						`Created job ${created.jobId} missing`,
					);
				}
				this.opts.handlers.onWakeReconciler();
				sendJson(res, 201, { jobId: created.jobId, job: summary });
				return;
			}

			if (method === "GET" && pathname === "/internal/jobs") {
				const jobs = await this.opts.jobStore.listJobs({
					activeOnly: url.searchParams.get("activeOnly") === "true",
					runId: url.searchParams.get("runId") ?? undefined,
					pipelineRunId: url.searchParams.get("pipelineRunId") ?? undefined,
					matrixId: url.searchParams.get("matrixId") ?? undefined,
				});
				sendJson(res, 200, { jobs });
				return;
			}

			const jobStreamMatch = /^\/internal\/jobs\/([^/]+)\/stream$/.exec(
				pathname,
			);
			if (method === "GET" && jobStreamMatch) {
				await this.handleJobSse(
					decodeURIComponent(jobStreamMatch[1] ?? ""),
					req,
					res,
				);
				return;
			}

			const desiredMatch = /^\/internal\/jobs\/([^/]+)\/desired-state$/.exec(
				pathname,
			);
			if (method === "POST" && desiredMatch) {
				const idOrTarget = decodeURIComponent(desiredMatch[1] ?? "");
				const body = (await readJsonBody(req)) as {
					desiredState?: unknown;
					byRunId?: boolean;
					byPipelineRunId?: boolean;
					byMatrixId?: boolean;
				};
				const desiredState = orchestratorDesiredStateSchema.parse(
					body.desiredState,
				);
				const result = await this.opts.jobStore.updateDesiredState(
					idOrTarget,
					desiredState,
					{
						byRunId: body.byRunId === true,
						byPipelineRunId: body.byPipelineRunId === true,
						byMatrixId: body.byMatrixId === true,
					},
				);
				this.opts.handlers.onWakeReconciler();
				sendJson(res, 200, result);
				return;
			}

			const jobRetryMatch = /^\/internal\/jobs\/([^/]+)\/retry$/.exec(pathname);
			if (method === "POST" && jobRetryMatch) {
				const retried = await this.opts.jobStore.retryJob(
					decodeURIComponent(jobRetryMatch[1] ?? ""),
				);
				const summary = await this.opts.jobStore.getJob(retried.jobId);
				if (!summary) {
					throw new ControllerTransportError(
						`Retried job ${retried.jobId} missing`,
					);
				}
				this.broadcastJobEvent({ type: "job_update", job: summary });
				this.opts.handlers.onWakeReconciler();
				sendJson(res, 200, { job: summary });
				return;
			}

			const jobDetailMatch = /^\/internal\/jobs\/([^/]+)$/.exec(pathname);
			if (method === "GET" && jobDetailMatch) {
				const job = await this.opts.jobStore.getJob(
					decodeURIComponent(jobDetailMatch[1] ?? ""),
				);
				if (!job) {
					sendJson(res, 404, { ok: false, error: "Job not found", job: null });
					return;
				}
				sendJson(res, 200, { job });
				return;
			}

			const workerEventMatch = /^\/internal\/workers\/([^/]+)\/event$/.exec(
				pathname,
			);
			if (method === "POST" && workerEventMatch) {
				const msg = (await readJsonBody(req)) as WorkerToControllerIpcMessage;
				const ack = await this.opts.handlers.onWorkerEvent(msg);
				sendJson(res, 200, ack);
				return;
			}

			if (method === "POST" && pathname === "/internal/batch/sync") {
				const body = (await readJsonBody(req)) as BatchSyncRequest;
				const disconnect = bindRequestDisconnectSignal(req, res);
				try {
					const result = await this.opts.handlers.syncBatches(
						body ?? {},
						disconnect.signal,
					);
					sendJson(res, 200, result);
				} finally {
					disconnect.cleanup();
				}
				return;
			}

			const batchRetryMatch = /^\/internal\/batch\/([^/]+)\/retry$/.exec(
				pathname,
			);
			if (method === "POST" && batchRetryMatch) {
				const body = (await readJsonBody(req)) as BatchRetryRequest;
				const result = await this.opts.handlers.retryBatch(
					decodeURIComponent(batchRetryMatch[1] ?? ""),
					body ?? {},
				);
				sendJson(res, 200, result);
				return;
			}

			const batchCancelMatch = /^\/internal\/batch\/([^/]+)\/cancel$/.exec(
				pathname,
			);
			if (method === "POST" && batchCancelMatch) {
				const body = (await readJsonBody(req)) as BatchCancelRequest;
				const result = await this.opts.handlers.cancelBatch(
					decodeURIComponent(batchCancelMatch[1] ?? ""),
					body ?? {},
				);
				sendJson(res, 200, result);
				return;
			}

			const pipeRetryMatch = /^\/internal\/pipelines\/([^/]+)\/retry$/.exec(
				pathname,
			);
			if (method === "POST" && pipeRetryMatch) {
				const body = (await readJsonBody(req)) as PipelineRetryRequest;
				const disconnect = bindRequestDisconnectSignal(req, res);
				try {
					const result = await this.opts.handlers.retryPipeline(
						decodeURIComponent(pipeRetryMatch[1] ?? ""),
						body ?? {},
						disconnect.signal,
					);
					sendJson(res, 200, result);
				} finally {
					disconnect.cleanup();
				}
				return;
			}

			const hitlMatch =
				/^\/internal\/hitl\/(run|pipeline_run)\/([^/]+)\/resume$/.exec(
					pathname,
				);
			if (method === "POST" && hitlMatch) {
				const targetType = hitlMatch[1] as "run" | "pipeline_run";
				const targetId = decodeURIComponent(hitlMatch[2] ?? "");
				const body = (await readJsonBody(req)) as HitlResumeRequest;
				const disconnect = bindRequestDisconnectSignal(req, res);
				try {
					const result = await this.opts.handlers.resumeHitl(
						targetType,
						targetId,
						body ?? {},
						disconnect.signal,
					);
					sendJson(res, 200, result);
				} finally {
					disconnect.cleanup();
				}
				return;
			}

			sendJson(res, 404, {
				ok: false,
				error: `Unknown controller route: ${method} ${pathname}`,
			});
		} catch (error) {
			if (res.writableEnded || res.destroyed) return;
			const message = error instanceof Error ? error.message : String(error);
			let status: 400 | 404 | 409 = 400;
			let code: string | undefined;
			if (error instanceof NonRetryableJobError) {
				status = error.httpStatus;
				code = error.code;
			} else if (error instanceof EntityNotFoundError) {
				status = 404;
				code = error.code;
			} else if (
				error instanceof InvalidEntityIdError ||
				error instanceof AmbiguousEntityIdError
			) {
				status = 400;
				code = error.code;
			} else if (error instanceof TerminalRunError) {
				status = 409;
				code = error.code;
			}
			sendJson(res, status, {
				ok: false,
				error: message,
				...(code ? { code } : {}),
			});
		}
	}

	private handleGlobalSse(req: IncomingMessage, res: ServerResponse): void {
		res.writeHead(200, {
			"Content-Type": "text/event-stream; charset=utf-8",
			"Cache-Control": "no-cache, no-transform",
			Connection: "keep-alive",
		});
		res.write(": connected\n\n");

		const listener = (frame: JobEventFrame) => {
			if (!res.writableEnded && !res.destroyed) {
				res.write(`data: ${JSON.stringify(frame)}\n\n`);
			}
		};
		this.globalSubscribers.add(listener);

		const keepAlive = setInterval(() => {
			if (!res.writableEnded && !res.destroyed) {
				res.write(": ping\n\n");
			}
		}, 15_000);
		keepAlive.unref?.();

		req.once("close", () => {
			clearInterval(keepAlive);
			this.globalSubscribers.delete(listener);
		});
	}

	private async handleJobSse(
		idOrPrefix: string,
		req: IncomingMessage,
		res: ServerResponse,
	): Promise<void> {
		const initial = await this.opts.jobStore.getJob(idOrPrefix);
		if (!initial) {
			sendJson(res, 404, { ok: false, error: `Job "${idOrPrefix}" not found` });
			return;
		}

		res.writeHead(200, {
			"Content-Type": "text/event-stream; charset=utf-8",
			"Cache-Control": "no-cache, no-transform",
			Connection: "keep-alive",
		});

		const isSettledPhase = (phase: string) =>
			TERMINAL_JOB_PHASES.has(phase as never) || phase === "waiting_batch";

		// Subscribe BEFORE re-checking DB state to avoid missing a transition between query and subscribe.
		let closed = false;
		const cleanup = () => {
			if (closed) return;
			closed = true;
			clearInterval(keepAlive);
			const subs = this.jobSubscribers.get(initial.jobId);
			if (subs) {
				subs.delete(listener);
				if (subs.size === 0) this.jobSubscribers.delete(initial.jobId);
			}
		};

		const listener = (frame: JobEventFrame) => {
			if (closed || res.writableEnded || res.destroyed) return;
			res.write(`data: ${JSON.stringify(frame)}\n\n`);
			if (frame.type === "settled" || isSettledPhase(frame.job.phase)) {
				cleanup();
				res.end();
			}
		};

		let subs = this.jobSubscribers.get(initial.jobId);
		if (!subs) {
			subs = new Set();
			this.jobSubscribers.set(initial.jobId, subs);
		}
		subs.add(listener);

		const keepAlive = setInterval(() => {
			if (!closed && !res.writableEnded && !res.destroyed) {
				res.write(": ping\n\n");
			}
		}, 10_000);
		keepAlive.unref?.();

		req.once("close", cleanup);

		const current = (await this.opts.jobStore.getJob(initial.jobId)) ?? initial;
		const initialFrame: JobEventFrame = {
			type: isSettledPhase(current.phase) ? "settled" : "job_update",
			job: current,
		};
		res.write(`data: ${JSON.stringify(initialFrame)}\n\n`);
		if (isSettledPhase(current.phase)) {
			cleanup();
			res.end();
		}
	}
}
