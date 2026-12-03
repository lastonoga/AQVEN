/**
 * Project-level platform configuration (owner decision 2026-11-20: provider,
 * capacities, rate limits are configured by the PROJECT, not the library —
 * same rule as pinOpenRouter living at project level).
 *
 * Convention: `aqven.config.ts` (or .mts/.js) at the project root — the
 * parent of PROBE_DIR (probes/<name>/.. → project root), cwd as fallback.
 * The file default-exports typed config via defineAqvenConfig:
 *
 *   import { defineAqvenConfig } from "@aqven/runtime";
 *   export default defineAqvenConfig({
 *     providers: {
 *       "deepinfra/fp8": {
 *         capacity: 8,                      // max concurrent calls overall
 *         ratePerMinute: 240,               // max requests/min (optional)
 *         models: {
 *           "deepseek/deepseek-v4.1-flash-1017": { capacity: 4 },
 *         },
 *       },
 *       "google-ai-studio": { capacity: 4, ratePerMinute: 60 },
 *     },
 *     defaultLimit: { capacity: 4 },
 *   });
 *
 * The LLM FIFO queue (llm-queue.ts) resolves the most specific rule:
 * provider+model → provider → defaultLimit.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
	type Embedder,
	type EmbedderInput,
	type EmbeddingAdapterLike,
	resolveEmbedder,
} from "@aqven/matching";
import type { LlmQueueOptions, RouteLimit } from "./llm-queue";

export type { Embedder, EmbedderInput, EmbeddingAdapterLike };

export interface AqvenConfig {
	/** Default concurrency / rate limit for routes without an explicit rule. */
	defaultLimit?: RouteLimit;
	/** Per-provider concurrency / rate rules (model rules override provider rules). */
	providers?: LlmQueueOptions["providers"];
	/** Agnostic project resources (embedder, etc.) supplied to workflows and stability. */
	resources?: {
		embedder?: EmbedderInput;
		[key: string]: unknown;
	};
	/** Free-form project configuration parameters forwarded into workflow build(deps, { config }). */
	config?: Record<string, unknown>;
	/** Per-probe configuration overrides keyed by probe id. */
	probes?: Record<string, Record<string, unknown>>;
	/** Explicit CLI retention policies; no automatic deletion from lifecycle hooks. */
	retention?: {
		checkpoints?: {
			/** Default for aqven db prune-checkpoints (days; default 7). */
			olderThanDays?: number;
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
		// PROBE_DIR=probes → project root = parent of probesDir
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
): Promise<AqvenConfig | undefined> {
	for (const candidate of candidatePaths(probesDir)) {
		if (!existsSync(candidate)) continue;
		const module = (await import(pathToFileURL(candidate).href)) as {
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
