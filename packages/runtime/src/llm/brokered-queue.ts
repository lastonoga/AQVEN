/**
 * `BrokeredLlmQueue` — HTTP/1.1 keep-alive `LlmQueuePort` RPC client for Worker Pods.
 * Talks to Central `LlmBroker` over Unix domain socket, Windows Named Pipe, or
 * loopback HTTP(S) (`/internal/llm/{acquire,rate-limit,release,backpressure,stats}`).
 *
 * Also provides `wrapQueueForEmbedder(embedder, queue, routeKey?)`, an async-aware
 * embedder wrapper compatible with any `LlmQueuePort` (`LlmQueue` or `BrokeredLlmQueue`).
 */
import http from "node:http";
import https from "node:https";
import { classifyError } from "@aqven/core";
import {
	type Embedder,
	type EmbedderInput,
	isAiSdkEmbeddingModelLike,
	isEmbeddingAdapterLike,
	resolveEmbedder,
} from "@aqven/matching";
import { llmAcquireResponseSchema } from "../ports/controller-port";
import type {
	AcquireOptions,
	LlmQueueOptions,
	LlmQueuePort,
	LlmSlotLease,
	RateLimitSignal,
	RouteDetailedStats,
} from "../ports/llm-port";
import { JobCancelledError } from "./broker";
import { resolveRouteLimit } from "./route-config";

export interface BrokeredLlmQueueOptions {
	/** Unix socket path (`/tmp/aqven.sock` or `unix:///tmp/aqven.sock`), Named Pipe (`\\.\pipe\...`), or `http(s)://...` URL. */
	endpoint: string;
	workerId: string;
	authToken?: string;
	defaultJobId?: string;
	/** Optional fallback route configuration used for synchronous `maxQuotaWaitMsOf` before first acquire. */
	queueOptions?: LlmQueueOptions;
	maxSockets?: number;
}

interface ParsedEndpoint {
	protocol: "http:" | "https:";
	socketPath?: string;
	hostname?: string;
	port?: number;
	basePath: string;
}

function parseBrokerEndpoint(rawEndpoint: string): ParsedEndpoint {
	const trimmed = rawEndpoint.trim();
	if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
		const url = new URL(trimmed);
		const basePath =
			url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
		return {
			protocol: url.protocol === "https:" ? "https:" : "http:",
			hostname: url.hostname,
			...(url.port ? { port: Number(url.port) } : {}),
			basePath,
		};
	}
	const socketPath = trimmed.startsWith("unix://")
		? trimmed.slice("unix://".length)
		: trimmed;
	return {
		protocol: "http:",
		socketPath,
		basePath: "",
	};
}

export class BrokeredLlmQueue implements LlmQueuePort {
	private readonly target: ParsedEndpoint;
	private readonly workerId: string;
	private readonly authToken?: string;
	private readonly defaultJobId?: string;
	private readonly queueOptions: LlmQueueOptions;
	private readonly agent: http.Agent | https.Agent;
	private readonly cachedMaxQuotaWaitMs = new Map<string, number>();

	constructor(options: BrokeredLlmQueueOptions) {
		this.target = parseBrokerEndpoint(options.endpoint);
		this.workerId = options.workerId;
		this.authToken = options.authToken;
		this.defaultJobId = options.defaultJobId;
		this.queueOptions = options.queueOptions ?? {};
		const agentOpts: http.AgentOptions = {
			keepAlive: true,
			maxSockets: options.maxSockets ?? 64,
		};
		this.agent =
			this.target.protocol === "https:"
				? new https.Agent(agentOpts)
				: new http.Agent(agentOpts);
	}

	private requestJson<T>(
		method: "GET" | "POST",
		routePath: string,
		body?: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<T> {
		if (signal?.aborted) {
			return Promise.reject(
				signal.reason ??
					new DOMException("The operation was aborted.", "AbortError"),
			);
		}
		const payload = body !== undefined ? JSON.stringify(body) : undefined;
		const headers: Record<string, string | number> = {
			accept: "application/json",
		};
		if (payload !== undefined) {
			headers["content-type"] = "application/json; charset=utf-8";
			headers["content-length"] = Buffer.byteLength(payload);
		}
		if (this.authToken) {
			headers.authorization = `Bearer ${this.authToken}`;
		}

		const transport = this.target.protocol === "https:" ? https : http;
		const reqOptions: http.RequestOptions = {
			method,
			path: `${this.target.basePath}${routePath}`,
			headers,
			agent: this.agent,
			...(this.target.socketPath
				? { socketPath: this.target.socketPath }
				: {
						hostname: this.target.hostname,
						...(this.target.port !== undefined
							? { port: this.target.port }
							: {}),
					}),
		};

		return new Promise<T>((resolve, reject) => {
			let settled = false;
			let cleanupAbort: (() => void) | undefined;
			const finish = (fn: () => void) => {
				if (settled) return;
				settled = true;
				cleanupAbort?.();
				fn();
			};

			const req = transport.request(reqOptions, (res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk: Buffer | string) => {
					chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
				});
				res.on("end", () => {
					const rawText = Buffer.concat(chunks).toString("utf8");
					let parsed: unknown = {};
					if (rawText.trim().length > 0) {
						try {
							parsed = JSON.parse(rawText);
						} catch {
							parsed = { error: rawText };
						}
					}
					const status = res.statusCode ?? 500;
					if (status >= 200 && status < 300) {
						finish(() => resolve(parsed as T));
						return;
					}
					const errRecord =
						parsed && typeof parsed === "object"
							? (parsed as { error?: unknown; code?: unknown; jobId?: unknown })
							: {};
					const message =
						typeof errRecord.error === "string"
							? errRecord.error
							: `LlmBroker HTTP ${status} on ${routePath}`;
					if (errRecord.code === "JOB_CANCELLED") {
						const jobId =
							typeof errRecord.jobId === "string"
								? errRecord.jobId
								: (this.defaultJobId ?? "unknown");
						finish(() => reject(new JobCancelledError(jobId, message)));
						return;
					}
					const err = Object.assign(new Error(message), {
						statusCode: status,
						...(typeof errRecord.code === "string"
							? { code: errRecord.code }
							: {}),
					});
					finish(() => reject(err));
				});
			});

			req.on("error", (err) => {
				if (signal?.aborted) {
					finish(() =>
						reject(
							signal.reason ??
								new DOMException("The operation was aborted.", "AbortError"),
						),
					);
					return;
				}
				finish(() => reject(err));
			});

			if (signal) {
				const onAbort = () => {
					req.destroy();
					finish(() =>
						reject(
							signal.reason ??
								new DOMException("The operation was aborted.", "AbortError"),
						),
					);
				};
				signal.addEventListener("abort", onAbort, { once: true });
				cleanupAbort = () => signal.removeEventListener("abort", onAbort);
			}

			if (payload !== undefined) {
				req.write(payload);
			}
			req.end();
		});
	}

	async acquireSlot(
		key: string,
		options?: AcquireOptions,
	): Promise<LlmSlotLease> {
		const jobId = options?.jobId ?? this.defaultJobId;
		const rawResp = await this.requestJson<unknown>(
			"POST",
			"/internal/llm/acquire",
			{
				workerId: this.workerId,
				...(jobId !== undefined ? { jobId } : {}),
				...(options?.runId !== undefined ? { runId: options.runId } : {}),
				routeKey: key,
				...(options?.priority !== undefined
					? { priority: options.priority }
					: {}),
			},
			options?.signal,
		);
		const acquired = llmAcquireResponseSchema.parse(rawResp);
		this.cachedMaxQuotaWaitMs.set(key, acquired.maxQuotaWaitMs);

		let releasePromise: Promise<void> | undefined;
		return {
			leaseId: acquired.leaseId,
			queueWaitMs: acquired.queueWaitMs,
			maxQuotaWaitMs: acquired.maxQuotaWaitMs,
			release: (outcome) => {
				if (!releasePromise) {
					releasePromise = this.requestJson<{ ok: boolean }>(
						"POST",
						"/internal/llm/release",
						{
							workerId: this.workerId,
							leaseId: acquired.leaseId,
							routeKey: key,
							...(outcome?.failureClass !== undefined
								? { failureClass: outcome.failureClass }
								: {}),
							...(outcome?.responseHeaders !== undefined
								? { responseHeaders: outcome.responseHeaders }
								: {}),
						},
					).then(() => undefined);
				}
				return releasePromise;
			},
		};
	}

	async reportRateLimit(
		key: string,
		signal?: RateLimitSignal,
		leaseId?: string,
	): Promise<number> {
		const resp = await this.requestJson<{ waitMs: number }>(
			"POST",
			"/internal/llm/rate-limit",
			{
				workerId: this.workerId,
				...(leaseId !== undefined ? { leaseId } : {}),
				routeKey: key,
				...(signal?.retryAfterMs !== undefined
					? { retryAfterMs: signal.retryAfterMs }
					: {}),
				...(signal?.responseHeaders !== undefined
					? { responseHeaders: signal.responseHeaders }
					: {}),
			},
		);
		return resp.waitMs;
	}

	async waitForBackpressure(key?: string): Promise<void> {
		await this.requestJson<{ ok: boolean }>(
			"POST",
			"/internal/llm/backpressure",
			{
				workerId: this.workerId,
				...(key !== undefined ? { routeKey: key } : {}),
			},
		);
	}

	maxQuotaWaitMsOf(key: string): number {
		const cached = this.cachedMaxQuotaWaitMs.get(key);
		if (cached !== undefined) return cached;
		return resolveRouteLimit(this.queueOptions, key).maxQuotaWaitMs;
	}

	async detailedStats(): Promise<RouteDetailedStats[]> {
		const resp = await this.requestJson<{
			detailedStats: RouteDetailedStats[];
		}>("GET", "/internal/llm/stats");
		return resp.detailedStats;
	}

	close(): void {
		this.agent.destroy();
	}
}

export interface BatchEmbedderObjectLike {
	embed?: (text: string) => Promise<number[]>;
	embedBatch: (texts: string[]) => Promise<number[][]>;
	id?: string;
	dimensions?: number;
	[key: string]: unknown;
}

const SKIPPED_FUNCTION_PROPS = new Set([
	"length",
	"name",
	"prototype",
	"arguments",
	"caller",
	"embed",
	"embedBatch",
]);

/**
 * Async-aware `LlmQueuePort` embedder wrapper supporting both in-process `LlmQueue`
 * and Worker Pod `BrokeredLlmQueue`. Preserves embedder identity/metadata, skips
 * empty batches without acquiring a slot, and replays `429` head-of-line (`priority: 1`).
 */
export function wrapQueueForEmbedder<
	T extends EmbedderInput | BatchEmbedderObjectLike,
>(
	embedder: T,
	queue: LlmQueuePort,
	routeKey?: string,
): T &
	Embedder & {
		embed(text: string): Promise<number[]>;
		embedBatch(texts: string[]): Promise<number[][]>;
	};
export function wrapQueueForEmbedder(
	embedder: Embedder,
	queue: LlmQueuePort,
	routeKey?: string,
): Embedder & {
	embed(text: string): Promise<number[]>;
	embedBatch(texts: string[]): Promise<number[][]>;
};
export function wrapQueueForEmbedder(
	embedder: EmbedderInput | BatchEmbedderObjectLike,
	queue: LlmQueuePort,
	routeKey = "embedder|default",
): Embedder & {
	embed(text: string): Promise<number[]>;
	embedBatch(texts: string[]): Promise<number[][]>;
} {
	const rawRecord = embedder as unknown as Record<string, unknown>;
	const rawEmbedBatch =
		typeof rawRecord.embedBatch === "function"
			? (rawRecord.embedBatch as (texts: string[]) => Promise<number[][]>).bind(
					embedder,
				)
			: undefined;
	const rawEmbedSingle =
		typeof rawRecord.embed === "function"
			? (rawRecord.embed as (text: string) => Promise<number[]>).bind(embedder)
			: undefined;
	const fallbackBatch: ((texts: string[]) => Promise<number[][]>) | undefined =
		typeof embedder === "function"
			? embedder
			: isEmbeddingAdapterLike(embedder) || isAiSdkEmbeddingModelLike(embedder)
				? resolveEmbedder(embedder)
				: undefined;

	const invokeBatch = async (texts: string[]): Promise<number[][]> => {
		if (rawEmbedBatch) return rawEmbedBatch(texts);
		if (fallbackBatch) return fallbackBatch(texts);
		if (rawEmbedSingle) {
			return Promise.all(texts.map((text) => rawEmbedSingle(text)));
		}
		throw new Error(
			"wrapQueueForEmbedder requires a callable Embedder or embedBatch/embed method",
		);
	};

	const invokeSingle = async (text: string): Promise<number[]> => {
		if (rawEmbedSingle) return rawEmbedSingle(text);
		const batch = await invokeBatch([text]);
		return batch[0] ?? [];
	};

	const executeQueued = async <R>(invoke: () => Promise<R>): Promise<R> => {
		let attempt = 0;
		let cumulativeWaitMs = 0;
		for (;;) {
			const slot = await queue.acquireSlot(routeKey, {
				priority: attempt > 0 ? 1 : 0,
			});
			let shouldRetry = false;
			let releaseOutcome:
				| {
						failureClass?: string;
						responseHeaders?: Record<string, string>;
				  }
				| undefined;
			try {
				const result = await invoke();
				releaseOutcome = {};
				return result;
			} catch (err) {
				const classified = classifyError(err);
				if (classified.class === "rate_limited") {
					const maxWaitMs = queue.maxQuotaWaitMsOf(routeKey);
					const waitMs = await queue.reportRateLimit(
						routeKey,
						{ responseHeaders: classified.responseHeaders },
						slot.leaseId,
					);
					releaseOutcome = {
						failureClass: "rate_limited",
						responseHeaders: classified.responseHeaders,
					};
					cumulativeWaitMs += waitMs;
					if (cumulativeWaitMs <= maxWaitMs) {
						attempt += 1;
						shouldRetry = true;
					}
				} else {
					releaseOutcome = {
						failureClass: classified.class,
						responseHeaders: classified.responseHeaders,
					};
				}
				if (!shouldRetry) throw err;
			} finally {
				await slot.release(releaseOutcome);
			}
		}
	};

	const wrappedBatch = async (texts: string[]): Promise<number[][]> => {
		if (texts.length === 0) return invokeBatch(texts);
		return executeQueued(() => invokeBatch(texts));
	};

	const wrappedSingle = async (text: string): Promise<number[]> =>
		executeQueued(() => invokeSingle(text));

	const wrappedCallable = async (texts: string[]): Promise<number[][]> =>
		wrappedBatch(texts);

	let canonicalIdentity: string | undefined;
	let canonicalModel: unknown;
	if (typeof embedder === "function") {
		canonicalIdentity =
			typeof embedder.identity === "string" && embedder.identity.length > 0
				? embedder.identity
				: embedder.toString();
		canonicalModel = "model" in embedder ? embedder.model : undefined;
	} else if (
		isEmbeddingAdapterLike(embedder) ||
		isAiSdkEmbeddingModelLike(embedder)
	) {
		const resolved = resolveEmbedder(embedder);
		canonicalIdentity = resolved.identity;
		canonicalModel = resolved.model;
	}

	const descriptors = Object.getOwnPropertyDescriptors(embedder);
	for (const [propKey, descriptor] of Object.entries(descriptors)) {
		if (SKIPPED_FUNCTION_PROPS.has(propKey)) continue;
		Object.defineProperty(wrappedCallable, propKey, descriptor);
	}

	if (isEmbeddingAdapterLike(embedder)) {
		Object.assign(wrappedCallable, {
			getDimensions: () => embedder.getDimensions(),
			getModelName: () => embedder.getModelName(),
		});
	}

	if (canonicalModel !== undefined && !("model" in wrappedCallable)) {
		Object.defineProperty(wrappedCallable, "model", {
			value: canonicalModel,
			enumerable: true,
			configurable: true,
		});
	}
	if (canonicalIdentity !== undefined) {
		Object.defineProperty(wrappedCallable, "identity", {
			value: canonicalIdentity,
			enumerable: true,
			configurable: true,
		});
	}

	return Object.assign(wrappedCallable, {
		embed: wrappedSingle,
		embedBatch: wrappedBatch,
	});
}
