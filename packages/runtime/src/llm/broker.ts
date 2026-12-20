/**
 * Central `LlmBroker` — workspace-wide LLM rate-limit & concurrency broker
 * coordinating multiple Worker Pods over a single `LlmQueue`.
 *
 * Responsibilities:
 * - Single-epoch debounced AIMD `x0.7` backoff across concurrent pods
 * - Cooperative per-job pause barrier (`pauseJob` / `unpauseJob`) *before* `p-queue` slot grant
 * - Immediate `JOB_CANCELLED` rejection on `cancelJob`
 * - Instant crash slot recovery via `reclaimWorkerLeases(workerId)` without tripping 5xx circuits
 * - Built-in HTTP/1.1 `/internal/llm/*` RPC handler over Unix domain socket / Named Pipe / loopback
 */
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { AqvenStateError } from "@aqven/core";
import {
	llmAcquireRequestSchema,
	llmRateLimitRequestSchema,
	llmReleaseRequestSchema,
} from "../ports/controller-port";
import type {
	CircuitOptions,
	LlmQueueOptions,
	RouteDetailedStats,
} from "../ports/llm-port";
import { LlmQueue } from "./in-process-queue";

export class JobCancelledError extends AqvenStateError {
	declare readonly code: "JOB_CANCELLED";
	readonly jobId: string;

	constructor(jobId: string, message?: string) {
		super(message ?? `JOB_CANCELLED: job "${jobId}" was cancelled`, {
			code: "JOB_CANCELLED",
		});
		this.name = "JobCancelledError";
		this.jobId = jobId;
	}
}

export function isJobCancelledError(
	error: unknown,
): error is JobCancelledError {
	return (
		error instanceof JobCancelledError ||
		(typeof error === "object" &&
			error !== null &&
			(error as { code?: unknown }).code === "JOB_CANCELLED")
	);
}

export interface LlmBrokerAcquireRequest {
	workerId: string;
	jobId?: string;
	runId?: string;
	routeKey: string;
	priority?: number;
	abortSignal?: AbortSignal;
}

export interface LlmBrokerAcquireResult {
	leaseId: string;
	queueWaitMs: number;
	maxQuotaWaitMs: number;
}

export interface LlmBrokerRateLimitRequest {
	workerId: string;
	leaseId?: string;
	routeKey: string;
	retryAfterMs?: number;
	responseHeaders?: Record<string, string>;
}

export interface LlmBrokerReleaseRequest {
	workerId: string;
	leaseId: string;
	routeKey: string;
	failureClass?: string;
	responseHeaders?: Record<string, string>;
}

export interface LlmBrokerHttpOptions {
	authToken?: string;
}

export const DEFAULT_BROKER_LEASE_TTL_MS = 15 * 60_000;

export interface LlmBrokerOptions extends LlmQueueOptions, CircuitOptions {
	/** Max monotonic hold duration before an abandoned lease is reclaimed (`15m` default). */
	leaseTtlMs?: number;
}

interface ActiveBrokerLease {
	leaseId: string;
	workerId: string;
	jobId?: string;
	runId?: string;
	routeKey: string;
	acquiredAt: number;
	acquiredAtMono: number;
	rateLimitReported: boolean;
	rawRelease: () => void;
}

interface PauseBarrierWaiter {
	resolve: () => void;
	reject: (error: unknown) => void;
}

function abortReasonOf(signal: AbortSignal): unknown {
	return (
		signal.reason ??
		new DOMException("The operation was aborted.", "AbortError")
	);
}

export class LlmBroker {
	readonly queue: LlmQueue;
	private readonly leases = new Map<string, ActiveBrokerLease>();
	private readonly workerLeases = new Map<string, Set<string>>();
	private readonly pausedJobs = new Set<string>();
	private readonly cancelledJobs = new Set<string>();
	private readonly pauseWaiters = new Map<string, Set<PauseBarrierWaiter>>();
	private readonly pendingJobAborts = new Map<string, Set<AbortController>>();
	private readonly leaseTtlMs: number;
	private readonly leaseSweepTimer?: NodeJS.Timeout;

	constructor(queueOrOptions?: LlmQueue | LlmBrokerOptions) {
		this.queue =
			queueOrOptions instanceof LlmQueue
				? queueOrOptions
				: new LlmQueue(queueOrOptions);
		this.leaseTtlMs =
			!(queueOrOptions instanceof LlmQueue) &&
			typeof queueOrOptions?.leaseTtlMs === "number" &&
			queueOrOptions.leaseTtlMs > 0
				? queueOrOptions.leaseTtlMs
				: DEFAULT_BROKER_LEASE_TTL_MS;
		const sweepCadence = Math.max(
			50,
			Math.min(60_000, Math.floor(this.leaseTtlMs / 2)),
		);
		this.leaseSweepTimer = setInterval(() => {
			this.sweepExpiredLeases();
		}, sweepCadence);
		this.leaseSweepTimer.unref?.();
	}

	isJobPaused(jobId: string): boolean {
		return this.pausedJobs.has(jobId);
	}

	isJobCancelled(jobId: string): boolean {
		return this.cancelledJobs.has(jobId);
	}

	/** Cooperatively pause new slot acquisitions for `jobId` before entering `p-queue`. */
	pauseJob(jobId: string): void {
		if (this.cancelledJobs.has(jobId)) return;
		this.pausedJobs.add(jobId);
	}

	/** Release the cooperative pause barrier for `jobId`, waking waiters in FIFO order. */
	unpauseJob(jobId: string): void {
		this.pausedJobs.delete(jobId);
		const waiters = this.pauseWaiters.get(jobId);
		if (!waiters || waiters.size === 0) return;
		this.pauseWaiters.delete(jobId);
		for (const waiter of [...waiters]) {
			waiter.resolve();
		}
	}

	/** Cancel `jobId`, immediately rejecting any paused or queued slot acquisitions with `JOB_CANCELLED`. */
	cancelJob(jobId: string): number {
		this.cancelledJobs.add(jobId);
		this.pausedJobs.delete(jobId);
		const err = new JobCancelledError(jobId);
		let cancelled = 0;

		const waiters = this.pauseWaiters.get(jobId);
		if (waiters) {
			this.pauseWaiters.delete(jobId);
			for (const waiter of [...waiters]) {
				waiter.reject(err);
				cancelled += 1;
			}
		}

		const aborts = this.pendingJobAborts.get(jobId);
		if (aborts) {
			this.pendingJobAborts.delete(jobId);
			for (const controller of [...aborts]) {
				controller.abort(err);
				cancelled += 1;
			}
		}
		return cancelled;
	}

	/** Alias used by Controller Reconciler when cancelling all pending queue waiters for a job. */
	cancelJobWaiters(jobId: string): number {
		return this.cancelJob(jobId);
	}

	/** Clear terminal pause/cancel bookkeeping once an orchestrator job is fully retired. */
	clearJobState(jobId: string): void {
		this.pausedJobs.delete(jobId);
		this.cancelledJobs.delete(jobId);
	}

	private waitAtPauseBarrier(
		jobId: string,
		signal?: AbortSignal,
	): Promise<void> {
		if (this.cancelledJobs.has(jobId)) {
			return Promise.reject(new JobCancelledError(jobId));
		}
		if (!this.pausedJobs.has(jobId)) {
			return Promise.resolve();
		}
		if (signal?.aborted) {
			return Promise.reject(abortReasonOf(signal));
		}

		return new Promise<void>((resolve, reject) => {
			let set = this.pauseWaiters.get(jobId);
			if (!set) {
				set = new Set();
				this.pauseWaiters.set(jobId, set);
			}
			let cleanupAbort: (() => void) | undefined;
			const entry: PauseBarrierWaiter = {
				resolve: () => {
					cleanupAbort?.();
					resolve();
				},
				reject: (err) => {
					cleanupAbort?.();
					reject(err);
				},
			};
			set.add(entry);

			if (signal) {
				const onAbort = () => {
					const currentSet = this.pauseWaiters.get(jobId);
					currentSet?.delete(entry);
					if (currentSet && currentSet.size === 0) {
						this.pauseWaiters.delete(jobId);
					}
					reject(abortReasonOf(signal));
				};
				signal.addEventListener("abort", onAbort, { once: true });
				cleanupAbort = () => {
					signal.removeEventListener("abort", onAbort);
				};
			}
		});
	}

	async acquire(req: LlmBrokerAcquireRequest): Promise<LlmBrokerAcquireResult> {
		this.sweepExpiredLeases();
		const startedAtMono = performance.now();
		if (req.abortSignal?.aborted) {
			throw abortReasonOf(req.abortSignal);
		}

		for (;;) {
			if (req.jobId && this.cancelledJobs.has(req.jobId)) {
				throw new JobCancelledError(req.jobId);
			}
			if (req.jobId && this.pausedJobs.has(req.jobId)) {
				await this.waitAtPauseBarrier(req.jobId, req.abortSignal);
				continue;
			}

			const combinedAbort = new AbortController();
			let removeUserAbort: (() => void) | undefined;
			if (req.abortSignal) {
				const userSignal = req.abortSignal;
				if (userSignal.aborted) throw abortReasonOf(userSignal);
				const onAbort = () => combinedAbort.abort(abortReasonOf(userSignal));
				userSignal.addEventListener("abort", onAbort, { once: true });
				removeUserAbort = () =>
					userSignal.removeEventListener("abort", onAbort);
			}

			if (req.jobId) {
				let jobSet = this.pendingJobAborts.get(req.jobId);
				if (!jobSet) {
					jobSet = new Set();
					this.pendingJobAborts.set(req.jobId, jobSet);
				}
				jobSet.add(combinedAbort);
			}

			let rawRelease: () => void;
			try {
				rawRelease = await this.queue.acquire(req.routeKey, {
					priority: req.priority,
					signal: combinedAbort.signal,
					jobId: req.jobId,
					runId: req.runId,
				});
			} finally {
				removeUserAbort?.();
				if (req.jobId) {
					const jobSet = this.pendingJobAborts.get(req.jobId);
					jobSet?.delete(combinedAbort);
					if (jobSet && jobSet.size === 0) {
						this.pendingJobAborts.delete(req.jobId);
					}
				}
			}

			if (req.jobId && this.cancelledJobs.has(req.jobId)) {
				rawRelease();
				this.queue.releaseAbandonedSlot(req.routeKey);
				throw new JobCancelledError(req.jobId);
			}
			if (req.abortSignal?.aborted) {
				rawRelease();
				this.queue.releaseAbandonedSlot(req.routeKey);
				throw abortReasonOf(req.abortSignal);
			}
			if (req.jobId && this.pausedJobs.has(req.jobId)) {
				rawRelease();
				this.queue.releaseAbandonedSlot(req.routeKey);
				continue;
			}

			const leaseId = `lease-${randomUUID()}`;
			const lease: ActiveBrokerLease = {
				leaseId,
				workerId: req.workerId,
				...(req.jobId !== undefined ? { jobId: req.jobId } : {}),
				...(req.runId !== undefined ? { runId: req.runId } : {}),
				routeKey: req.routeKey,
				acquiredAt: Date.now(),
				acquiredAtMono: performance.now(),
				rateLimitReported: false,
				rawRelease,
			};
			this.leases.set(leaseId, lease);
			let workerSet = this.workerLeases.get(req.workerId);
			if (!workerSet) {
				workerSet = new Set();
				this.workerLeases.set(req.workerId, workerSet);
			}
			workerSet.add(leaseId);

			return {
				leaseId,
				queueWaitMs: Math.max(0, Math.round(performance.now() - startedAtMono)),
				maxQuotaWaitMs: this.queue.maxQuotaWaitMsOf(req.routeKey),
			};
		}
	}

	reportRateLimit(req: LlmBrokerRateLimitRequest): number {
		if (req.leaseId) {
			const lease = this.leases.get(req.leaseId);
			if (lease) {
				lease.rateLimitReported = true;
			}
		}
		return this.queue.reportRateLimit(req.routeKey, {
			retryAfterMs: req.retryAfterMs,
			responseHeaders: req.responseHeaders,
		});
	}

	release(req: LlmBrokerReleaseRequest): boolean {
		const lease = this.leases.get(req.leaseId);
		if (!lease) return false;
		this.removeLeaseRecord(lease);
		lease.rawRelease();
		if (!lease.rateLimitReported) {
			this.queue.reportOutcome(
				lease.routeKey,
				req.failureClass,
				req.responseHeaders,
			);
		} else {
			this.queue.clearProbingAfterRateLimit(lease.routeKey);
		}
		return true;
	}

	/** Abandon a single lease without reporting an outcome (used on client disconnect / crash). */
	reclaimLease(leaseId: string): boolean {
		const lease = this.leases.get(leaseId);
		if (!lease) return false;
		this.removeLeaseRecord(lease);
		lease.rawRelease();
		this.queue.releaseAbandonedSlot(lease.routeKey);
		return true;
	}

	/**
	 * Reclaims leaked / zombie leases held longer than `leaseTtlMs` (`15m` default)
	 * without tripping the 5xx circuit breaker.
	 */
	sweepExpiredLeases(nowMono = performance.now()): number {
		if (this.leases.size === 0 || this.leaseTtlMs <= 0) return 0;
		const expiredIds: string[] = [];
		for (const [leaseId, lease] of this.leases) {
			if (nowMono - lease.acquiredAtMono > this.leaseTtlMs) {
				expiredIds.push(leaseId);
			}
		}
		let count = 0;
		for (const leaseId of expiredIds) {
			if (this.reclaimLease(leaseId)) {
				count += 1;
			}
		}
		return count;
	}

	/**
	 * Instantly free all active slots held by a crashed or exited Worker Pod
	 * without falsely tripping the upstream 5xx circuit breaker.
	 */
	reclaimWorkerLeases(workerId: string): number {
		const set = this.workerLeases.get(workerId);
		if (!set || set.size === 0) return 0;
		const leaseIds = [...set];
		let count = 0;
		for (const leaseId of leaseIds) {
			if (this.reclaimLease(leaseId)) {
				count += 1;
			}
		}
		return count;
	}

	private removeLeaseRecord(lease: ActiveBrokerLease): void {
		this.leases.delete(lease.leaseId);
		const workerSet = this.workerLeases.get(lease.workerId);
		if (workerSet) {
			workerSet.delete(lease.leaseId);
			if (workerSet.size === 0) {
				this.workerLeases.delete(lease.workerId);
			}
		}
	}

	async waitForBackpressure(
		routeKey?: string,
		signal?: AbortSignal,
	): Promise<void> {
		if (signal?.aborted) {
			throw abortReasonOf(signal);
		}
		if (!signal) {
			await this.queue.waitForBackpressure(routeKey);
			return;
		}
		let onAbort: (() => void) | undefined;
		const abortPromise = new Promise<never>((_resolve, reject) => {
			onAbort = () => reject(abortReasonOf(signal));
			signal.addEventListener("abort", onAbort, { once: true });
		});
		try {
			await Promise.race([
				this.queue.waitForBackpressure(routeKey),
				abortPromise,
			]);
		} finally {
			if (onAbort) {
				signal.removeEventListener("abort", onAbort);
			}
		}
	}

	updateOptions(options: LlmQueueOptions & CircuitOptions): void {
		this.queue.updateOptions(options);
	}

	activeLeaseCount(workerId?: string): number {
		if (workerId !== undefined) {
			return this.workerLeases.get(workerId)?.size ?? 0;
		}
		return this.leases.size;
	}

	stats(): Array<{
		key: string;
		inFlight: number;
		capacity: number;
		queued: number;
	}> {
		return this.queue.stats();
	}

	detailedStats(): RouteDetailedStats[] {
		return this.queue.detailedStats();
	}

	liveStats(): RouteDetailedStats[] {
		return this.queue.detailedStats();
	}

	/**
	 * Handle `/internal/llm/{acquire,rate-limit,release,backpressure,stats}` HTTP/1.1
	 * requests over Unix domain socket, Named Pipe, or loopback HTTP.
	 * Returns `true` when the URL matched `/internal/llm/*`, `false` otherwise.
	 */
	async handleHttpRequest(
		req: IncomingMessage,
		res: ServerResponse,
		options?: LlmBrokerHttpOptions,
	): Promise<boolean> {
		const rawUrl = req.url ?? "/";
		const parsedUrl = new URL(rawUrl, "http://localhost");
		const pathname = parsedUrl.pathname;
		if (!pathname.startsWith("/internal/llm/")) {
			return false;
		}

		const sendJson = (statusCode: number, payload: unknown): void => {
			if (res.writableEnded || res.destroyed) return;
			const body = JSON.stringify(payload);
			res.writeHead(statusCode, {
				"content-type": "application/json; charset=utf-8",
				"content-length": Buffer.byteLength(body),
			});
			res.end(body);
		};

		if (options?.authToken) {
			const expected = `Bearer ${options.authToken}`;
			const authHeader = req.headers.authorization;
			const tokenHeader = req.headers["x-aqven-token"];
			if (authHeader !== expected && tokenHeader !== options.authToken) {
				sendJson(401, { error: "Unauthorized", code: "UNAUTHORIZED" });
				return true;
			}
		}

		const readJsonBody = async (): Promise<unknown> => {
			const chunks: Buffer[] = [];
			for await (const chunk of req) {
				chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
			}
			const text = Buffer.concat(chunks).toString("utf8").trim();
			return text.length > 0 ? JSON.parse(text) : {};
		};

		const bindDisconnectSignal = (): {
			signal: AbortSignal;
			isDisconnected: () => boolean;
			cleanup: () => void;
		} => {
			const controller = new AbortController();
			let disconnected = false;
			const socket = res.socket ?? req.socket;
			const onClose = () => {
				if (!res.writableEnded) {
					disconnected = true;
					controller.abort(
						new DOMException("Client disconnected", "AbortError"),
					);
				}
			};
			req.on("aborted", onClose);
			res.on("close", onClose);
			socket?.on("close", onClose);
			return {
				signal: controller.signal,
				isDisconnected: () =>
					disconnected || res.destroyed || Boolean(socket?.destroyed),
				cleanup: () => {
					req.off("aborted", onClose);
					res.off("close", onClose);
					socket?.off("close", onClose);
				},
			};
		};

		try {
			if (pathname === "/internal/llm/stats" && req.method === "GET") {
				const detailed = this.detailedStats();
				sendJson(200, {
					ok: true,
					routes: detailed,
					stats: this.stats(),
					detailedStats: detailed,
					activeLeases: this.activeLeaseCount(),
				});
				return true;
			}

			if (pathname === "/internal/llm/acquire" && req.method === "POST") {
				const parsed = llmAcquireRequestSchema.parse(await readJsonBody());
				const disconnect = bindDisconnectSignal();
				try {
					const acquired = await this.acquire({
						...parsed,
						abortSignal: disconnect.signal,
					});
					if (disconnect.isDisconnected()) {
						this.reclaimLease(acquired.leaseId);
						return true;
					}
					sendJson(200, acquired);
				} finally {
					disconnect.cleanup();
				}
				return true;
			}

			if (pathname === "/internal/llm/rate-limit" && req.method === "POST") {
				const parsed = llmRateLimitRequestSchema.parse(await readJsonBody());
				const waitMs = this.reportRateLimit(parsed);
				sendJson(200, { waitMs });
				return true;
			}

			if (pathname === "/internal/llm/release" && req.method === "POST") {
				const parsed = llmReleaseRequestSchema.parse(await readJsonBody());
				const released = this.release(parsed);
				sendJson(200, { ok: true, released });
				return true;
			}

			if (
				pathname === "/internal/llm/backpressure" &&
				(req.method === "POST" || req.method === "GET")
			) {
				let routeKey = parsedUrl.searchParams.get("routeKey") ?? undefined;
				if (req.method === "POST") {
					const raw = await readJsonBody();
					if (
						raw &&
						typeof raw === "object" &&
						typeof (raw as { routeKey?: unknown }).routeKey === "string"
					) {
						routeKey = (raw as { routeKey: string }).routeKey;
					}
				}
				const disconnect = bindDisconnectSignal();
				try {
					await this.waitForBackpressure(routeKey, disconnect.signal);
					sendJson(200, { ok: true });
				} finally {
					disconnect.cleanup();
				}
				return true;
			}

			sendJson(404, {
				error: `Unknown LLM broker endpoint: ${req.method} ${pathname}`,
				code: "NOT_FOUND",
			});
			return true;
		} catch (error) {
			if (isJobCancelledError(error)) {
				sendJson(409, {
					error: error.message,
					code: "JOB_CANCELLED",
					jobId: error.jobId,
				});
				return true;
			}
			const isZod =
				typeof error === "object" &&
				error !== null &&
				(error as { name?: unknown }).name === "ZodError";
			sendJson(isZod ? 400 : 500, {
				error: error instanceof Error ? error.message : String(error),
				code: isZod ? "BAD_REQUEST" : "INTERNAL_ERROR",
			});
			return true;
		}
	}
}
