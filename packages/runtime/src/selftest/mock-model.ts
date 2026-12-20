import { SimulationError } from "../errors";
import { sampleFromJsonSchema } from "./json-schema-sample";

interface GenerateCall {
	prompt: unknown;
	responseFormat?: { type?: unknown; schema?: unknown };
}

const USAGE = {
	inputTokens: {
		total: 10,
		noCache: 10,
		cacheRead: undefined,
		cacheWrite: undefined,
	},
	outputTokens: { total: 5, text: 5, reasoning: undefined },
};

/**
 * Deterministic LanguageModel (AI SDK v3 shape) for probe selftests:
 * - returns schema-valid sample output (from responseFormat.schema);
 * - records every call for assertions;
 * - chaos mode: the first `failFirstCalls` calls throw, to prove retry
 *   journaling end-to-end.
 */
/** Local deterministic embeddings for workflow selftests: no project API key. */
export function createMockEmbedder() {
	const embedder = async (texts: string[]): Promise<number[][]> =>
		texts.map((text) => {
			let hash = 2166136261;
			for (const symbol of text.normalize("NFKC").toLowerCase()) {
				hash ^= symbol.codePointAt(0) ?? 0;
				hash = Math.imul(hash, 16777619);
			}
			const vector = Array.from({ length: 64 }, () => 0);
			vector[(hash >>> 0) % vector.length] = 1;
			return vector;
		});
	embedder.model = "mock-embedding-v1";
	return embedder;
}

export function createMockModel(options: {
	modelId: string;
	failFirstCalls?: number;
}) {
	const state = { calls: 0 };
	const callsLog: GenerateCall[] = [];
	const model = {
		specificationVersion: "v3" as const,
		provider: "mock",
		modelId: options.modelId,
		callsLog,
		async doGenerate(call: GenerateCall) {
			state.calls += 1;
			callsLog.push(call);
			if (options.failFirstCalls && state.calls <= options.failFirstCalls) {
				throw new SimulationError("chaos: provider failure (selftest)");
			}
			const schema =
				call.responseFormat?.type === "json"
					? call.responseFormat.schema
					: undefined;
			const text = JSON.stringify(
				schema ? sampleFromJsonSchema(schema) : { text: "mock" },
			);
			return {
				content: [{ type: "text" as const, text }],
				finishReason: { unified: "stop" as const, raw: "stop" },
				usage: USAGE,
				warnings: [],
				response: {
					id: `mock-${state.calls}`,
					timestamp: new Date(0),
					modelId: options.modelId,
				},
			};
		},
		async doStream(): Promise<never> {
			throw new SimulationError("mock model does not stream");
		},
	};
	return model;
}
