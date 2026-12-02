/**
 * Project-level provider & routing helpers (agents/ space).
 *
 * AQVEN works with any AI SDK / VoltAgent provider (direct OpenAI, Anthropic,
 * Google, Vertex/Bedrock, inference hosts, aggregators, or local vLLM/Ollama).
 * Below are optional typed helpers for gateway/aggregator routing (illustrated
 * with OpenRouter's `provider` options) and direct provider reasoning controls.
 */

export type OpenRouterQuantization =
	| "bf16"
	| "fp16"
	| "fp8"
	| "int8"
	| "int4"
	| "unknown";

export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high";

export interface PinOpenRouterOptions {
	reasoningEffort?: ReasoningEffort;
	quantizations?: readonly OpenRouterQuantization[];
	dataCollection?: "allow" | "deny";
	zdr?: boolean;
}

/**
 * Reproducible experiment mode: locks requests to one exact upstream provider
 * (`allow_fallbacks: false`) so `providerObserved` and quantization never drift
 * silently across A/B runs.
 */
export function pinOpenRouter(
	providerTag: string,
	options: PinOpenRouterOptions = {},
) {
	return {
		openrouter: {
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
		},
	};
}

export interface RouteOpenRouterOptions {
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
export function routeOpenRouter(options: RouteOpenRouterOptions) {
	return {
		openrouter: {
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
		},
	};
}
