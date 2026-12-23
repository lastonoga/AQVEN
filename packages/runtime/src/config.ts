/**
 * Project-level platform configuration (owner decision 2026-11-20: provider,
 * capacities, rate limits are configured by the PROJECT, not the library —
 * same rule as pinOpenRouter living at project level).
 *
 * Convention: `aqven.config.ts` (or .mts/.js) at the project root — the
 * parent of PROBE_DIR (probes/<name>/.. -> project root), cwd as fallback.
 * The file default-exports typed config via defineAqvenConfig:
 *
 *   import { defineAqvenConfig } from "@aqven/runtime";
 *   export default defineAqvenConfig({
 *     providers: {
 *       "deepinfra/fp8": {
 *         strategy: "auto",
 *         initialCapacity: 4,
 *         maxCapacity: 8,
 *         ratePerMinute: 240,
 *         models: {
 *           "deepseek/deepseek-v4.1-flash-1017": { capacity: 4 },
 *         },
 *       },
 *       "google-ai-studio": { capacity: 4, ratePerMinute: 60 },
 *     },
 *     defaultLimit: { strategy: "auto", initialCapacity: 4, maxCapacity: 16 },
 *   });
 *
 * The LLM queue (llm-queue.ts) resolves the most specific rule:
 * provider+model -> provider -> defaultLimit.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { classifyError } from "@aqven/core";
import {
	type Embedder,
	type EmbedderInput,
	type EmbeddingAdapterLike,
	isAiSdkEmbeddingModelLike,
	isEmbeddingAdapterLike,
	resolveEmbedder,
} from "@aqven/matching";
import type { AqvenBatchConfig } from "./batch-types";
import { RuntimeConfigError } from "./errors";
import type { HotModuleImporter } from "./hot-import";
import type {
	LlmQueue,
	LlmQueueOptions,
	RouteDetailedStats,
	RouteLimit,
	RouteStrategy,
} from "./llm-queue";

export type {
	AqvenBatchConfig,
	Embedder,
	EmbedderInput,
	EmbeddingAdapterLike,
	LlmQueueOptions,
	RouteDetailedStats,
	RouteLimit,
	RouteStrategy,
};

export const DEFAULT_WORKFLOW_MAX_IN_FLIGHT_CEILING = 16;

export interface AqvenConfig {
	/** Default concurrency / rate limit for routes without an explicit rule. */
	defaultLimit?: RouteLimit;
	/** Per-provider concurrency / rate rules (model rules override provider rules). */
	providers?: LlmQueueOptions["providers"];
	/**
	 * Optional runtime host/memory governance for multi-item workflow campaigns.
	 * LLM call concurrency is governed per provider/model route by `providers` and
	 * `defaultLimit`; `workflows.maxInFlight` bounds how many item workflows stay
	 * active in memory simultaneously (derived automatically from provider
	 * capacities when omitted).
	 */
	workflows?: {
		maxInFlight?: number;
	};
	/**
	 * Asynchronous Provider Batch Inference configuration for Pipelines
	 * (transports, media staging, wave chunking, polling, and route overrides).
	 */
	batch?: AqvenBatchConfig;
	/** Agnostic project resources (embedder, etc.) supplied to workflows and stability. */
	resources?: {
		embedder?: EmbedderInput;
		[key: string]: unknown;
	};
	/** Free-form project configuration parameters forwarded into workflow build(deps, { config }). */
	config?: Record<string, unknown>;
	/** Per-probe configuration overrides keyed by probe id. */
	probes?: Record<string, Record<string, unknown>>;
	/** Retention & automatic controller idle garbage-collection policies. */
	retention?: {
		checkpoints?: {
			/** Days to retain failed/aborted checkpoints (and CLI default for prune-checkpoints; default 7). */
			olderThanDays?: number;
			/** Days to retain completed (`done`) checkpoints & batch payloads in automatic idle GC (default 1). */
			doneOlderThanDays?: number;
		};
		gc?: {
			/** Enable automatic idle storage GC in `aqven controller` (default true). */
			enabled?: boolean;
			/** Minimum interval between automatic idle GC passes in ms (default 600_000 = 10m). */
			intervalMs?: number;
		};
	};
	/** Project lifecycle adapters. Built-ins run first and their ids are reserved. */
	hooks?: import("./lifecycle").LifecycleHook[];
}

/** Resolve the project embedder from an explicit override or `config.resources.embedder`. */
export function projectEmbedderOf(
	config: AqvenConfig | undefined,
	override?: EmbedderInput,
): Embedder | undefined {
	const raw = override ?? config?.resources?.embedder;
	return raw ? resolveEmbedder(raw) : undefined;
}

/** Typed identity helper for aqven.config.ts. */
export function defineAqvenConfig(config: AqvenConfig): AqvenConfig {
	return config;
}

function candidatePaths(probesDir?: string): string[] {
	const names = ["aqven.config.ts", "aqven.config.mts", "aqven.config.js"];
	const roots: string[] = [];
	if (probesDir) {
		// PROBE_DIR=probes -> project root = parent of probesDir
		roots.push(path.dirname(path.resolve(probesDir)));
	}
	roots.push(process.cwd());
	return [...new Set(roots)].flatMap((root) =>
		names.map((name) => path.join(root, name)),
	);
}

/** Best-effort load of the project config; undefined when absent (library
 * works without it — defaults apply). An unreadable/broken config throws:
 * silent config loss is worse than a loud failure. */
export async function loadAqvenConfig(
	probesDir?: string,
	options?: { importer?: HotModuleImporter },
): Promise<AqvenConfig | undefined> {
	for (const candidate of candidatePaths(probesDir)) {
		if (!existsSync(candidate)) continue;
		const module = (
			options?.importer
				? await options.importer(candidate)
				: await import(pathToFileURL(candidate).href)
		) as {
			default?: AqvenConfig;
		};
		return module.default ?? {};
	}
	return undefined;
}

/** Extract queue options from the project config (matching shape). */
export function queueOptionsOf(config: AqvenConfig): LlmQueueOptions {
	return {
		defaultLimit: config.defaultLimit,
		providers: config.providers,
	};
}

function routeLimitCapacityOf(
	limit: RouteLimit | undefined,
): number | undefined {
	const raw = limit?.maxCapacity ?? limit?.capacity ?? limit?.initialCapacity;
	return typeof raw === "number" && Number.isFinite(raw) && raw > 0
		? Math.floor(raw)
		: undefined;
}

/**
 * Derive the active in-flight workflow window from `aqven.config.ts`:
 * explicit `workflows.maxInFlight` wins; otherwise sum configured provider
 * capacities (`maxCapacity ?? capacity ?? initialCapacity`, falling back to
 * `defaultLimit` or `4`), clamped to `[1, DEFAULT_WORKFLOW_MAX_IN_FLIGHT_CEILING]`
 * to protect process memory.
 */
export function resolveWorkflowMaxInFlight(
	config: AqvenConfig | undefined,
): number {
	const explicit = config?.workflows?.maxInFlight;
	if (
		typeof explicit === "number" &&
		Number.isInteger(explicit) &&
		explicit >= 1
	) {
		return explicit;
	}
	const defaultCap = routeLimitCapacityOf(config?.defaultLimit) ?? 4;
	const providers = config?.providers
		? Object.values(config.providers)
		: undefined;
	if (!providers || providers.length === 0) {
		return Math.max(
			1,
			Math.min(DEFAULT_WORKFLOW_MAX_IN_FLIGHT_CEILING, defaultCap),
		);
	}
	let totalCapacity = 0;
	for (const entry of providers) {
		const entryCap = routeLimitCapacityOf(entry);
		if (entryCap !== undefined) {
			totalCapacity += entryCap;
			continue;
		}
		const modelCaps = entry.models
			? Object.values(entry.models)
					.map((m) => routeLimitCapacityOf(m) ?? 0)
					.filter((c) => c > 0)
			: [];
		totalCapacity += modelCaps.length > 0 ? Math.max(...modelCaps) : defaultCap;
	}
	return Math.max(
		1,
		Math.min(
			DEFAULT_WORKFLOW_MAX_IN_FLIGHT_CEILING,
			totalCapacity > 0 ? totalCapacity : defaultCap,
		),
	);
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
 * Wrap an `Embedder` (callable function and/or object with `embed` / `embedBatch`,
 * preserving `id`, `dimensions`, `model`, `identity`, and extra properties) so
 * every non-empty network call acquires a slot from `LlmQueue` and replays `429`
 * rate-limit responses head-of-line (`priority: 1`) within `maxQuotaWaitMs`.
 */
export function wrapEmbedderWithQueue(
	embedder: Embedder,
	queue: LlmQueue,
	routeKey?: string,
): Embedder & {
	embed(text: string): Promise<number[]>;
	embedBatch(texts: string[]): Promise<number[][]>;
};
export function wrapEmbedderWithQueue<
	T extends EmbedderInput | BatchEmbedderObjectLike,
>(
	embedder: T,
	queue: LlmQueue,
	routeKey?: string,
): T &
	Embedder & {
		embed(text: string): Promise<number[]>;
		embedBatch(texts: string[]): Promise<number[][]>;
	};
export function wrapEmbedderWithQueue(
	embedder: EmbedderInput | BatchEmbedderObjectLike,
	queue: LlmQueue,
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
		throw new RuntimeConfigError(
			"wrapEmbedderWithQueue requires a callable Embedder or embedBatch/embed method",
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
			const release = await queue.acquire(routeKey, {
				priority: attempt > 0 ? 1 : 0,
			});
			let shouldRetry = false;
			try {
				const result = await invoke();
				queue.reportOutcome(routeKey);
				return result;
			} catch (err) {
				const classified = classifyError(err);
				if (classified.class === "rate_limited") {
					const maxWaitMs = queue.maxQuotaWaitMsOf(routeKey);
					const waitMs = queue.reportRateLimit(routeKey, {
						responseHeaders: classified.responseHeaders,
					});
					cumulativeWaitMs += waitMs;
					if (cumulativeWaitMs <= maxWaitMs) {
						attempt += 1;
						shouldRetry = true;
					}
				} else {
					queue.reportOutcome(
						routeKey,
						classified.class,
						classified.responseHeaders,
					);
				}
				if (!shouldRetry) throw err;
			} finally {
				release();
			}
		}
	};

	const wrappedBatch = async (texts: string[]): Promise<number[][]> => {
		if (texts.length === 0) return invokeBatch(texts);
		return executeQueued(() => invokeBatch(texts));
	};

	const wrappedSingle = async (text: string): Promise<number[]> => {
		return executeQueued(() => invokeSingle(text));
	};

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
