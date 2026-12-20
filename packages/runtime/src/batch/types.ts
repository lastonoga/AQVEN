/**
 * Provider-agnostic Asynchronous Batch Inference contracts for AQVEN Pipelines.
 *
 * Zero provider lock-in: any batch backend (OpenRouter `/v1/batches`, OpenAI
 * Files + Batches, Anthropic Message Batches, Google Gemini / Vertex Batch,
 * Together `/v1/batches`, Alibaba DashScope, or `$0` in-memory MockBatchTransport)
 * implements `BatchTransport`.
 */
import type { BatchJobStatus } from "@aqven/db";

export interface BatchTransportCapabilities {
	/** Transport natively accepts inline base64 data URIs for `image/*` without external staging. */
	readonly inlineBase64Images: boolean;
	/** Transport accepts public `https://` URLs for `image/*`. */
	readonly imageUrls: boolean;
	/** Transport natively accepts inline base64 data URIs or uploaded files for PDFs / documents. */
	readonly inlineBase64Files: boolean;
	/** Transport accepts public `https://` URLs for PDFs / documents. */
	readonly fileUrls: boolean;
	/** Transport accepts public video URLs (e.g. `https://` MP4 or YouTube). */
	readonly videoUrls: boolean;
	/** Transport natively accepts inline base64 video payloads. */
	readonly inlineVideo: boolean;
	/** Transport accepts public audio URLs. */
	readonly audioUrls: boolean;
	/** Transport natively accepts inline base64 audio payloads. */
	readonly inlineAudio: boolean;
	/** Transport supports JSON Schema `response_format` / `structured_outputs`. */
	readonly structuredOutputs: boolean;
	/** Transport supports `/v1/embeddings` batch jobs. */
	readonly embeddings: boolean;
	/** Maximum requests per single batch job submission before automatic chunking. */
	readonly maxRequestsPerBatch: number;
	/** Maximum serialized JSON/JSONL byte budget per batch job before automatic chunking. */
	readonly maxBytesPerBatch: number;
	/** Maximum total media parts per batch job before automatic chunking (guards screening timeouts). */
	readonly maxMediaItemsPerBatch?: number;
}

export interface BatchMediaInput {
	readonly bytes: Uint8Array;
	readonly mediaType: string;
	readonly sha256: string;
	readonly filename?: string;
}

/**
 * Optional project-supplied media staging hook (e.g. upload resized `.aqven/blobs`
 * bytes to presigned R2/S3/GCS URL with 24-48h TTL) used automatically when a
 * transport supports `imageUrls`/`fileUrls`/`videoUrls` but not inline base64.
 */
export type BatchMediaStager = (media: BatchMediaInput) => Promise<string>;

export type BatchEndpointKind =
	| "/v1/chat/completions"
	| "/v1/responses"
	| "/v1/messages"
	| "/v1/embeddings";

export interface BatchChatRequestBody {
	readonly messages: readonly Record<string, unknown>[];
	readonly temperature?: number;
	readonly max_tokens?: number;
	readonly top_p?: number;
	readonly seed?: number;
	readonly stop?: readonly string[];
	readonly response_format?: Record<string, unknown>;
	readonly reasoning?: Record<string, unknown>;
	readonly reasoning_effort?: string;
	readonly [key: string]: unknown;
}

export interface BatchRequestItem {
	readonly customId: string;
	readonly body: BatchChatRequestBody | Record<string, unknown>;
	/** Optional single-pass pre-serialized JSON string of `body` avoiding duplicate `JSON.stringify` spikes. */
	readonly requestJson?: string;
	readonly mediaCount?: number;
	readonly estimatedBytes?: number;
}

export interface BatchSubmitInput {
	readonly batchJobId: string;
	readonly pipelineRunId: string;
	readonly stageId: string;
	readonly endpoint: BatchEndpointKind;
	readonly modelId: string;
	readonly providerPin?: string;
	readonly completionWindow?: "24h";
	readonly callbackUrl?: string;
	readonly idempotencyKey?: string;
	readonly requests: readonly BatchRequestItem[];
	readonly signal?: AbortSignal;
}

export interface BatchSubmitOutput {
	readonly externalBatchId: string;
	readonly status: Exclude<BatchJobStatus, "collecting" | "submitting">;
	readonly batchModelId?: string;
	readonly providerObserved?: string;
	readonly estimatedCostUsd?: number;
	readonly expiresAt?: string;
	readonly metadata?: Record<string, unknown>;
}

export interface BatchStatusOutput {
	readonly externalBatchId: string;
	readonly status: Exclude<BatchJobStatus, "collecting" | "submitting">;
	readonly totalRequests?: number;
	readonly completedRequests?: number;
	readonly failedRequests?: number;
	readonly actualCostUsd?: number;
	readonly providerObserved?: string;
	readonly error?: string;
	/**
	 * Optional `custom_id` identified by provider validation/screening refusal
	 * (e.g. prohibited image content) so the runtime can quarantine ONLY that
	 * request to sync fallback and resubmit the remaining clean items.
	 */
	readonly offendingCustomId?: string;
	readonly expiresAt?: string;
}

export interface BatchTokenUsage {
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly totalTokens?: number;
	readonly cachedInputTokens?: number;
	readonly reasoningTokens?: number;
	readonly costUsd?: number;
}

export interface BatchResultItem {
	readonly customId: string;
	readonly ok: boolean;
	/** Assistant text / structured JSON string when `ok === true`. */
	readonly text?: string;
	/** Raw provider response payload for audit/metadata. */
	readonly rawResponse?: unknown;
	readonly finishReason?: string;
	readonly modelObserved?: string;
	readonly providerObserved?: string;
	readonly usage?: BatchTokenUsage;
	readonly error?: {
		readonly code?: string;
		readonly statusCode?: number;
		readonly message: string;
		readonly retryable?: boolean;
	};
}

export interface BatchTransport {
	/** Stable identifier persisted in `batch_jobs.transport_id` (e.g. `"openrouter"`, `"openai"`, `"gemini"`, `"mock"`). */
	readonly id: string;
	readonly capabilities: BatchTransportCapabilities;
	/** Optional predicate checking if a model ID is eligible on this transport. */
	readonly supportsModel?: (
		modelId: string,
		providerPin?: string,
	) => boolean | Promise<boolean>;
	/** Optional mapper translating a sync model ID to its batch model slug if needed. */
	readonly resolveBatchModelId?: (
		modelId: string,
		providerPin?: string,
	) => string;
	readonly submitBatch: (input: BatchSubmitInput) => Promise<BatchSubmitOutput>;
	readonly getBatchStatus: (
		externalBatchId: string,
		options?: { signal?: AbortSignal },
	) => Promise<BatchStatusOutput>;
	readonly getBatchResults: (
		externalBatchId: string,
		options?: { signal?: AbortSignal },
	) => Promise<readonly BatchResultItem[]>;
	readonly cancelBatch?: (
		externalBatchId: string,
		options?: { signal?: AbortSignal },
	) => Promise<void>;
}

export interface BatchRouteRule {
	/** Enable/disable batching for this provider or model route (default: true when transport resolves). */
	readonly enabled?: boolean;
	/** Explicit transport ID from `batch.transports` (falls back to `batch.defaultTransport`). */
	readonly transport?: string;
	/** Optional explicit batch model slug override. */
	readonly batchModelId?: string;
	/** Optional explicit upstream provider pin for batch execution (e.g. `"morph/fp8"`). */
	readonly providerPin?: string;
	/** Ordered backup batch provider pins to automatically fail over to IN BATCH MODE if the primary provider rejects submission. */
	readonly fallbackProviderPins?: readonly string[];
}

export interface AqvenBatchConfig {
	/** Named provider-agnostic batch transports registered by the project. */
	readonly transports?: Readonly<Record<string, BatchTransport>>;
	/** Default transport key in `transports` (defaults to the first registered transport). */
	readonly defaultTransport?: string;
	/** Optional blob->URL stager for transports requiring `https://` media URLs instead of inline base64. */
	readonly stageMedia?: BatchMediaStager;
	/** Optional webhook callback URL passed to `submitBatch`. */
	readonly callbackUrl?: string;
	/** Poll interval when waiting or running Studio background sync (default: 15_000 ms). */
	readonly pollIntervalMs?: number;
	/** Max concurrent remote batch jobs in flight across the workspace (default: 8). */
	readonly maxConcurrentBatches?: number;
	/** Max items opened simultaneously per pipeline wave in batch mode (default: 256). */
	readonly waveMaxItems?: number;
	/**
	 * Minimum requests in a batch submission bucket/chunk `(stageId, transport, model, providerPin)`
	 * required to create an asynchronous remote batch job (default: `2`, minimum: `2`).
	 * Any bucket or tail chunk with fewer than `minBatchSize` requests (for example, a single `1/1`
	 * request) bypasses remote batch creation and executes immediately via real-time sync `LlmQueue`.
	 */
	readonly minBatchSize?: number;
	/** Override transport cap on max requests per single batch submission. */
	readonly maxRequestsPerBatch?: number;
	/** Override transport cap on max serialized bytes per single batch submission. */
	readonly maxBytesPerBatch?: number;
	/** Override transport cap on max media items per single batch submission (default: 300). */
	readonly maxMediaItemsPerBatch?: number;
	/** Max transient submit attempts before marking a batch job failed (default: 8). */
	readonly maxSubmitAttempts?: number;
	/** Hard fallback lifetime in ms before an unsettled remote batch is expired (default: 26h). */
	readonly maxBatchLifetimeMs?: number;
	/** Per-blob timeout in ms for `stageMedia` uploads (default: 60_000). */
	readonly stageMediaTimeoutMs?: number;
	/**
	 * Behavior when a stage uses media unsupported by the batch transport (and no `stageMedia` can adapt it):
	 * - `"fallback_sync"` (default at runtime): automatically route unsupported calls through sync `LlmQueue`
	 * - `"error"`: fail pre-flight / submission loudly
	 */
	readonly onUnsupportedMedia?: "fallback_sync" | "error";
	/**
	 * Behavior when an entire remote batch job fails after exhausting `fallbackProviderPins`:
	 * - `"park"` (default): keep the wave parked in `waiting_batch` so the operator can inspect the provider error and retry on another batch provider from Studio UI / CLI without silently burning full-price sync tokens.
	 * - `"fallback_sync"`: automatically execute failed batch requests via the real-time sync `LlmQueue`.
	 */
	readonly onBatchFail?: "park" | "fallback_sync";
	/** Per-route (`provider` or `provider|model` or `model`) batch overrides integrated with queue routing. */
	readonly routes?: Readonly<Record<string, BatchRouteRule>>;
}

export interface PendingBatchWaveRequest {
	readonly pipelineRunId: string;
	readonly pipelineId: string;
	readonly runId: string;
	readonly itemKey: string;
	readonly stageId: string;
	readonly agentName?: string;
	readonly modelRequested: string;
	readonly batchModelId: string;
	readonly providerPin?: string;
	readonly transport: BatchTransport;
	readonly endpoint: BatchEndpointKind;
	readonly requestHash: string;
	readonly body: BatchChatRequestBody;
	readonly requestJson?: string;
	readonly mediaCount: number;
	readonly payloadBytes: number;
}

export interface FlushedBatchJobRecord {
	readonly batchJobId: string;
	readonly externalBatchId: string;
	readonly transportId: string;
	readonly stageId: string;
	readonly totalRequests: number;
	readonly status: BatchJobStatus;
}

export interface BatchWaveFlushOutcome {
	readonly submitted: FlushedBatchJobRecord[];
	readonly bypassedEntries: PendingBatchWaveRequest[];
}
