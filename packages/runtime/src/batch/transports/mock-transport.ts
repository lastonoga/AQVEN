/**
 * `$0` deterministic in-memory `BatchTransport` implementations for unit/integration
 * tests (`createMockBatchTransport`) and multi-poll `$0` pipeline selftests
 * (`createSelftestMockBatchTransport`).
 */
import { randomUUID } from "node:crypto";
import { SimulationError } from "../../errors";
import { sampleFromJsonSchema } from "../../selftest/json-schema-sample";
import type {
	BatchChatRequestBody,
	BatchRequestItem,
	BatchResultItem,
	BatchStatusOutput,
	BatchSubmitInput,
	BatchSubmitOutput,
	BatchTransport,
	BatchTransportCapabilities,
} from "../types";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const DEFAULT_MOCK_BATCH_CAPABILITIES: BatchTransportCapabilities = {
	inlineBase64Images: true,
	imageUrls: true,
	inlineBase64Files: true,
	fileUrls: true,
	videoUrls: true,
	inlineVideo: false,
	audioUrls: true,
	inlineAudio: true,
	structuredOutputs: true,
	embeddings: true,
	maxRequestsPerBatch: 10_000,
	maxBytesPerBatch: 150 * 1024 * 1024,
	maxMediaItemsPerBatch: 300,
};

export const FULL_MOCK_BATCH_CAPABILITIES: BatchTransportCapabilities = {
	inlineBase64Images: true,
	imageUrls: true,
	inlineBase64Files: true,
	fileUrls: true,
	videoUrls: true,
	inlineVideo: true,
	audioUrls: true,
	inlineAudio: true,
	structuredOutputs: true,
	embeddings: true,
	maxRequestsPerBatch: 1_000,
	maxBytesPerBatch: 50 * 1024 * 1024,
	maxMediaItemsPerBatch: 300,
};

export interface MockBatchStoredJob {
	externalBatchId: string;
	input: BatchSubmitInput;
	polls: number;
	cancelled: boolean;
	blockedCustomId?: string;
	blockedMessage?: string;
	results?: BatchResultItem[];
	totalCostUsd?: number;
}

export interface MockBatchCustomResponse {
	ok?: boolean;
	text?: string;
	json?: unknown;
	finishReason?: string;
	inputTokens?: number;
	outputTokens?: number;
	costUsd?: number;
	modelObserved?: string;
	providerObserved?: string;
	error?: BatchResultItem["error"];
}

export interface MockBatchTransportOptions {
	id?: string;
	/** Number of `getBatchStatus` polls required to transition to `"completed"` (default: `1`). */
	pollsBeforeComplete?: number;
	capabilities?: Partial<BatchTransportCapabilities>;
	/** Discounted batch input token price per 1K tokens (default: `$0.0005`, 50% of `$0.001` sync). */
	inputCostPer1kUsd?: number;
	/** Discounted batch output token price per 1K tokens (default: `$0.001`, 50% of `$0.002` sync). */
	outputCostPer1kUsd?: number;
	providerObserved?: string;
	/** Optional shared state map allowing process restart simulation across two transport instances. */
	sharedStore?: Map<string, MockBatchStoredJob>;
	/** Optional predicate simulating provider batch-level content screening refusal (`offendingCustomId`). */
	shouldBlockRequest?: (
		req: BatchRequestItem,
		input: BatchSubmitInput,
	) => boolean | string | { message?: string };
	/** Optional per-request custom generator for deterministic test scenarios (e.g. Round-2 repair). */
	generateResponse?: (
		req: BatchRequestItem,
		input: BatchSubmitInput,
	) =>
		| MockBatchCustomResponse
		| undefined
		| Promise<MockBatchCustomResponse | undefined>;
	supportsModel?: BatchTransport["supportsModel"];
	resolveBatchModelId?: BatchTransport["resolveBatchModelId"];
}

export interface MockBatchTransport extends BatchTransport {
	readonly counters: {
		submitBatch: number;
		getBatchStatus: number;
		getBatchResults: number;
		cancelBatch: number;
	};
	readonly submissions: BatchSubmitInput[];
	readonly store: Map<string, MockBatchStoredJob>;
}

function extractRequestJsonSchema(item: BatchRequestItem): unknown {
	const body = item.body;
	if (!isPlainRecord(body)) return undefined;

	const responseFormat = isPlainRecord(body.response_format)
		? body.response_format
		: isPlainRecord(body.responseFormat)
			? body.responseFormat
			: undefined;

	if (responseFormat) {
		if (
			isPlainRecord(responseFormat.json_schema) &&
			responseFormat.json_schema.schema !== undefined
		) {
			return responseFormat.json_schema.schema;
		}
		if (responseFormat.schema !== undefined) {
			return responseFormat.schema;
		}
	}

	const textCfg = isPlainRecord(body.text) ? body.text : undefined;
	if (textCfg && isPlainRecord(textCfg.format)) {
		if (textCfg.format.schema !== undefined) {
			return textCfg.format.schema;
		}
	}

	return undefined;
}

function sampleResponseTextFromBatchBody(
	body: BatchChatRequestBody | Record<string, unknown>,
): string {
	const rf = isPlainRecord(body.response_format)
		? body.response_format
		: undefined;
	if (rf?.type === "json_schema" && isPlainRecord(rf.json_schema)) {
		const schema = rf.json_schema.schema;
		if (schema && typeof schema === "object") {
			return JSON.stringify(sampleFromJsonSchema(schema));
		}
	}
	return JSON.stringify({ text: "mock" });
}

export function createMockBatchTransport(
	options: MockBatchTransportOptions = {},
): MockBatchTransport {
	const id = options.id ?? "mock";
	const pollsBeforeComplete = Math.max(1, options.pollsBeforeComplete ?? 1);
	const inputCostPer1k = options.inputCostPer1kUsd ?? 0.0005;
	const outputCostPer1k = options.outputCostPer1kUsd ?? 0.001;
	const defaultProviderObserved = options.providerObserved ?? "mock-batch";
	const capabilities: BatchTransportCapabilities = {
		...DEFAULT_MOCK_BATCH_CAPABILITIES,
		...(options.capabilities ?? {}),
	};

	const store = options.sharedStore ?? new Map<string, MockBatchStoredJob>();
	const submissions: BatchSubmitInput[] = [];
	const counters = {
		submitBatch: 0,
		getBatchStatus: 0,
		getBatchResults: 0,
		cancelBatch: 0,
	};

	const materializeJobResults = async (
		job: MockBatchStoredJob,
	): Promise<BatchResultItem[]> => {
		if (job.results) return job.results;
		const results: BatchResultItem[] = [];
		let totalCost = 0;
		for (const req of job.input.requests) {
			const custom = options.generateResponse
				? await options.generateResponse(req, job.input)
				: undefined;
			if (custom && custom.ok === false) {
				results.push({
					customId: req.customId,
					ok: false,
					error: custom.error ?? {
						code: "mock_item_error",
						message: "Simulated item failure",
					},
				});
				continue;
			}
			const text =
				custom?.text !== undefined
					? custom.text
					: custom?.json !== undefined
						? JSON.stringify(custom.json)
						: sampleResponseTextFromBatchBody(req.body);
			const inputTokens = custom?.inputTokens ?? 100;
			const outputTokens = custom?.outputTokens ?? 50;
			const costUsd =
				custom?.costUsd ??
				Math.round(
					((inputTokens / 1000) * inputCostPer1k +
						(outputTokens / 1000) * outputCostPer1k) *
						1_000_000,
				) / 1_000_000;
			totalCost += costUsd;
			results.push({
				customId: req.customId,
				ok: true,
				text,
				finishReason: custom?.finishReason ?? "stop",
				modelObserved: custom?.modelObserved ?? job.input.modelId,
				providerObserved:
					custom?.providerObserved ??
					job.input.providerPin ??
					defaultProviderObserved,
				usage: {
					inputTokens,
					outputTokens,
					totalTokens: inputTokens + outputTokens,
					costUsd,
				},
			});
		}
		job.results = results;
		job.totalCostUsd = Math.round(totalCost * 1_000_000) / 1_000_000;
		return results;
	};

	return {
		id,
		capabilities,
		counters,
		submissions,
		store,
		...(options.supportsModel ? { supportsModel: options.supportsModel } : {}),
		...(options.resolveBatchModelId
			? { resolveBatchModelId: options.resolveBatchModelId }
			: {}),

		async submitBatch(input: BatchSubmitInput): Promise<BatchSubmitOutput> {
			counters.submitBatch += 1;
			submissions.push(input);
			const externalBatchId = `mock_batch_${counters.submitBatch}_${randomUUID().slice(0, 8)}`;

			let blockedCustomId: string | undefined;
			let blockedMessage: string | undefined;
			if (options.shouldBlockRequest) {
				for (const req of input.requests) {
					const verdict = options.shouldBlockRequest(req, input);
					if (verdict) {
						blockedCustomId = req.customId;
						blockedMessage =
							typeof verdict === "string"
								? verdict
								: typeof verdict === "object" && verdict.message
									? verdict.message
									: `Batch validation failed: request ${req.customId} rejected due to prohibited content`;
						break;
					}
				}
			}

			const estimatedPerReq =
				(100 / 1000) * inputCostPer1k + (50 / 1000) * outputCostPer1k;
			const storedJob: MockBatchStoredJob = {
				externalBatchId,
				input,
				polls: 0,
				cancelled: false,
				...(blockedCustomId ? { blockedCustomId, blockedMessage } : {}),
			};
			if (!blockedCustomId) {
				await materializeJobResults(storedJob);
			}
			store.set(externalBatchId, storedJob);

			return {
				externalBatchId,
				status: blockedCustomId ? "validating" : "in_progress",
				batchModelId: input.modelId,
				providerObserved: input.providerPin ?? defaultProviderObserved,
				estimatedCostUsd:
					Math.round(estimatedPerReq * input.requests.length * 1_000_000) /
					1_000_000,
			};
		},

		async getBatchStatus(externalBatchId: string): Promise<BatchStatusOutput> {
			counters.getBatchStatus += 1;
			const job = store.get(externalBatchId);
			if (!job) {
				throw new SimulationError(
					`Mock batch job not found: ${externalBatchId}`,
				);
			}
			if (job.cancelled) {
				return {
					externalBatchId,
					status: "cancelled",
					totalRequests: job.input.requests.length,
					completedRequests: 0,
					failedRequests: 0,
				};
			}
			job.polls += 1;
			if (job.blockedCustomId) {
				return {
					externalBatchId,
					status: "failed",
					totalRequests: job.input.requests.length,
					completedRequests: 0,
					failedRequests: job.input.requests.length,
					error: job.blockedMessage,
					offendingCustomId: job.blockedCustomId,
				};
			}
			if (job.polls < pollsBeforeComplete) {
				return {
					externalBatchId,
					status: "in_progress",
					totalRequests: job.input.requests.length,
					completedRequests: 0,
					failedRequests: 0,
					providerObserved: job.input.providerPin ?? defaultProviderObserved,
				};
			}
			const results = await materializeJobResults(job);
			const completedRequests = results.filter((r) => r.ok).length;
			const failedRequests = results.length - completedRequests;
			return {
				externalBatchId,
				status: "completed",
				totalRequests: results.length,
				completedRequests,
				failedRequests,
				actualCostUsd: job.totalCostUsd,
				providerObserved: job.input.providerPin ?? defaultProviderObserved,
			};
		},

		async getBatchResults(
			externalBatchId: string,
		): Promise<readonly BatchResultItem[]> {
			counters.getBatchResults += 1;
			const job = store.get(externalBatchId);
			if (!job) {
				throw new SimulationError(
					`Mock batch job not found: ${externalBatchId}`,
				);
			}
			return materializeJobResults(job);
		},

		async cancelBatch(externalBatchId: string): Promise<void> {
			counters.cancelBatch += 1;
			const job = store.get(externalBatchId);
			if (job) {
				job.cancelled = true;
			}
		},
	};
}

export interface SelftestMockTransportStats {
	submissions: number;
	polls: number;
	resultsFetched: number;
	requestsSubmitted: number;
}

export interface CreateSelftestMockBatchTransportOptions {
	readonly id?: string;
	readonly capabilities?: BatchTransportCapabilities;
	readonly pollsBeforeComplete?: number;
	readonly supportsModel?: BatchTransport["supportsModel"];
	readonly resolveBatchModelId?: BatchTransport["resolveBatchModelId"];
}

/**
 * Create a `$0` deterministic in-memory `BatchTransport` that simulates a real
 * multi-poll asynchronous lifecycle (`validating` -> `in_progress` -> `completed`)
 * and synthesizes JSON-Schema-valid structured outputs for every request.
 */
export function createSelftestMockBatchTransport(
	options: CreateSelftestMockBatchTransportOptions = {},
): {
	transport: BatchTransport;
	stats: SelftestMockTransportStats;
} {
	const transportId = options.id ?? "mock";
	const capabilities = options.capabilities ?? FULL_MOCK_BATCH_CAPABILITIES;
	const pollsBeforeComplete = Math.max(1, options.pollsBeforeComplete ?? 2);

	const stats: SelftestMockTransportStats = {
		submissions: 0,
		polls: 0,
		resultsFetched: 0,
		requestsSubmitted: 0,
	};

	interface StoredSelftestJob {
		input: BatchSubmitInput;
		batchModelId: string;
		polls: number;
		cancelled: boolean;
	}

	const jobs = new Map<string, StoredSelftestJob>();
	let jobSeq = 0;

	const transport: BatchTransport = {
		id: transportId,
		capabilities,
		...(options.supportsModel ? { supportsModel: options.supportsModel } : {}),
		...(options.resolveBatchModelId
			? { resolveBatchModelId: options.resolveBatchModelId }
			: {}),
		async submitBatch(input: BatchSubmitInput): Promise<BatchSubmitOutput> {
			jobSeq += 1;
			stats.submissions += 1;
			stats.requestsSubmitted += input.requests.length;
			const externalBatchId = `selftest_${transportId}_${jobSeq}`;
			const batchModelId = options.resolveBatchModelId
				? options.resolveBatchModelId(input.modelId, input.providerPin)
				: input.modelId;
			jobs.set(externalBatchId, {
				input,
				batchModelId,
				polls: 0,
				cancelled: false,
			});
			return {
				externalBatchId,
				status: "validating",
				batchModelId,
				providerObserved: "mock",
				estimatedCostUsd: 0,
			};
		},
		async getBatchStatus(externalBatchId: string): Promise<BatchStatusOutput> {
			stats.polls += 1;
			const job = jobs.get(externalBatchId);
			if (!job) {
				return {
					externalBatchId,
					status: "failed",
					error: `Unknown mock batch job: ${externalBatchId}`,
				};
			}
			if (job.cancelled) {
				return {
					externalBatchId,
					status: "cancelled",
					totalRequests: job.input.requests.length,
					completedRequests: 0,
					failedRequests: 0,
					actualCostUsd: 0,
					providerObserved: "mock",
				};
			}
			job.polls += 1;
			const total = job.input.requests.length;
			if (job.polls < pollsBeforeComplete) {
				return {
					externalBatchId,
					status: "in_progress",
					totalRequests: total,
					completedRequests: Math.floor(total / 2),
					failedRequests: 0,
					actualCostUsd: 0,
					providerObserved: "mock",
				};
			}
			return {
				externalBatchId,
				status: "completed",
				totalRequests: total,
				completedRequests: total,
				failedRequests: 0,
				actualCostUsd: 0,
				providerObserved: "mock",
			};
		},
		async getBatchResults(
			externalBatchId: string,
		): Promise<readonly BatchResultItem[]> {
			stats.resultsFetched += 1;
			const job = jobs.get(externalBatchId);
			if (!job) {
				throw new SimulationError(`Unknown mock batch job: ${externalBatchId}`);
			}
			return job.input.requests.map((req): BatchResultItem => {
				const schema = extractRequestJsonSchema(req);
				const payload = schema
					? sampleFromJsonSchema(schema)
					: { text: "mock" };
				return {
					customId: req.customId,
					ok: true,
					text: JSON.stringify(payload),
					finishReason: "stop",
					modelObserved: job.batchModelId,
					providerObserved: "mock",
					usage: {
						inputTokens: 10,
						outputTokens: 5,
						totalTokens: 15,
						costUsd: 0,
					},
				};
			});
		},
		async cancelBatch(externalBatchId: string): Promise<void> {
			const job = jobs.get(externalBatchId);
			if (job) {
				job.cancelled = true;
			}
		},
	};

	return { transport, stats };
}
