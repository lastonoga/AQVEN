/**
 * Project-level AI SDK provider setup (agents/ space).
 *
 * AQVEN works natively with any AI SDK / VoltAgent `LanguageModel` instance
 * (`@ai-sdk/openai`, `@ai-sdk/anthropic`, `@ai-sdk/google`, `@ai-sdk/deepinfra`,
 * `@openrouter/ai-sdk-provider`, `@ai-sdk/openai-compatible`, etc.).
 * Create your shared provider instance(s) once here and export them to
 * `agents/index.ts` and `aqven.config.ts`.
 */
import { createOpenRouter } from "@openrouter/ai-sdk-provider";

export const openrouter = createOpenRouter();

export type OpenRouterQuantization =
	| "bf16"
	| "fp16"
	| "fp8"
	| "int8"
	| "int4"
	| "unknown";

export type ReasoningEffort =
	| "none"
	| "minimal"
	| "low"
	| "medium"
	| "high"
	| "xhigh";

export interface PinnedOpenRouterModelOptions {
	reasoningEffort?: ReasoningEffort;
	quantizations?: readonly OpenRouterQuantization[];
	dataCollection?: "allow" | "deny";
	zdr?: boolean;
}

/**
 * Reproducible experiment mode: creates a typed OpenRouter `LanguageModel`
 * locked to one exact upstream provider (`allow_fallbacks: false`) so
 * `providerObserved` and quantization never drift silently across A/B runs.
 */
export function pinnedOpenRouterModel(
	modelId: string,
	providerTag: string,
	options: PinnedOpenRouterModelOptions = {},
) {
	return openrouter.chat(modelId, {
		reasoning: { effort: options.reasoningEffort ?? "none" },
		provider: {
			only: [providerTag],
			allow_fallbacks: false,
			require_parameters: true,
			...(options.quantizations
				? { quantizations: [...options.quantizations] }
				: {}),
			...(options.dataCollection
				? { data_collection: options.dataCollection }
				: {}),
			...(options.zdr !== undefined ? { zdr: options.zdr } : {}),
		},
	});
}

export interface RoutedOpenRouterModelOptions {
	order: readonly string[];
	allowFallbacks?: boolean;
	quantizations?: readonly OpenRouterQuantization[];
	reasoningEffort?: ReasoningEffort;
	sort?: "price" | "throughput" | "latency";
	maxPrice?: { prompt?: number; completion?: number };
	dataCollection?: "allow" | "deny";
	zdr?: boolean;
}

/**
 * High-uptime production mode: prefers `order` upstreams first, allows failover
 * on 429/outages, enforces structured-output parameter support, and prevents
 * silent degradation to low-bit (`int4`) backends via `quantizations`.
 */
export function routedOpenRouterModel(
	modelId: string,
	options: RoutedOpenRouterModelOptions,
) {
	return openrouter.chat(modelId, {
		reasoning: { effort: options.reasoningEffort ?? "none" },
		provider: {
			order: [...options.order],
			allow_fallbacks: options.allowFallbacks ?? true,
			require_parameters: true,
			quantizations: options.quantizations
				? [...options.quantizations]
				: ["bf16", "fp16", "fp8"],
			data_collection: options.dataCollection ?? "deny",
			...(options.zdr !== undefined ? { zdr: options.zdr } : {}),
			...(options.sort ? { sort: options.sort } : {}),
			...(options.maxPrice ? { max_price: options.maxPrice } : {}),
		},
	});
}
