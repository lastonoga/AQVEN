import { defineAqvenConfig } from "@aqven/runtime";
/**
 * Project-level platform config: provider limits, shared embedding adapter,
 * and workflow config parameters.
 */
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { AiSdkEmbeddingAdapter } from "@voltagent/core";

const openrouter = createOpenRouter({
	apiKey: process.env.OPENROUTER_API_KEY,
});

export default defineAqvenConfig({
	providers: {
		"deepinfra/fp8": {
			capacity: 8,
			ratePerMinute: 240,
			models: {
				"deepseek/deepseek-v4.1-flash-1017": { capacity: 4 },
			},
		},
	},
	defaultLimit: { capacity: 4 },
	resources: {
		embedder: new AiSdkEmbeddingAdapter(
			openrouter.textEmbeddingModel("qwen/qwen3-embedding-8b"),
			{ maxBatchSize: 128, timeout: 60_000 },
		),
	},
	config: {
		labelThreshold: 0.85,
	},
});
