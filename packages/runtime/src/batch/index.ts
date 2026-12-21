/**
 * Modular AQVEN v0.3.0 Asynchronous Batch Engine & Central `BatchController` barrel.
 *
 * Re-exports 100% of `batch-types.ts`, `batch-engine.ts`, `batch-validate.ts`,
 * and `batch-selftest.ts` contracts and implementations, plus the port-clean
 * `createAmbientBatchCallInterceptor` and central `BatchController`.
 */
export type {
	AqvenBatchConfig,
	BatchChatRequestBody,
	BatchEndpointKind,
	BatchMediaInput,
	BatchMediaStager,
	BatchRequestItem,
	BatchResultItem,
	BatchRouteRule,
	BatchStatusOutput,
	BatchSubmitInput,
	BatchSubmitOutput,
	BatchTokenUsage,
	BatchTransport,
	BatchTransportCapabilities,
	BatchWaveFlushOutcome,
	FlushedBatchJobRecord,
	PendingBatchWaveRequest,
} from "./types";

export {
	BatchPendingSignal,
	createBatchStageContext,
	createBatchStageStepTracker,
	currentBatchStageContext,
	hasActiveToolsInCallOptions,
	isBatchPendingSignal,
	withBatchStageContext,
	type BatchStageContext,
	type BatchStageStepTracker,
} from "./context";

export {
	DEFAULT_MAX_CONCURRENT_BATCHES,
	DEFAULT_MIN_BATCH_SIZE,
	SELFTEST_ALLOW_SINGLE_BATCH,
	candidateProvidersForModel,
	isBatchRouteDisabled,
	resolveBatchRoute,
	resolveEffectiveMaxConcurrentBatches,
	resolveEffectiveMinBatchSize,
	resolveTransportById,
	type ResolvedBatchRoute,
} from "./router";

export {
	convertCallOptionsToBatchRequest,
	type ConvertBatchRequestOutcome,
} from "./converter";

export {
	findCompletedBatchItem,
	hydrateBatchResultToGenerateResult,
	mapBatchFinishReason,
	type BatchItemLookupOutcome,
	type UnifiedFinishReason,
} from "./hydrator";

export {
	createAmbientBatchCallInterceptor,
	type AmbientBatchCallInterceptorOptions,
} from "./interceptor";

export {
	computeSyncCallHash,
	deserializeCachedSyncGenerateResult,
	findCachedBatchSyncCall,
	isCacheableSyncGenerateResult,
	serializeSyncGenerateResult,
	storeCachedBatchSyncCall,
	type BatchSyncCacheToken,
	type ComputeSyncCallHashInput,
} from "./sync-cache";

export {
	buildDeterministicBatchCustomIds,
	computeBatchIdempotencyKey,
	BatchWaveCollector,
	extractOffendingCustomId,
	persistAndSubmitBatchChunk,
	submitPersistedBatchJob,
	type PreparedPersistedBatchItem,
	type WaitingWaveItemRef,
} from "./collector";

export {
	admitQueuedBatchJobs,
	buildPendingChunkFromStoredItems,
	loadBatchRequestBodiesInSlices,
	type AdmitQueuedBatchJobsOptions,
} from "./admission";

export {
	pollAndHydrateBatchJobs,
	type PollAndHydrateBatchJobsOptions,
	type PollAndHydrateSummary,
} from "./poller";

export {
	hasUnrecoveredFailedBatchItems,
	retryFailedBatchJob,
	type RetryFailedBatchJobOptions,
	type RetryFailedBatchJobOutcome,
} from "./retry";

export {
	DEFAULT_MOCK_BATCH_CAPABILITIES,
	FULL_MOCK_BATCH_CAPABILITIES,
	createMockBatchTransport,
	createSelftestMockBatchTransport,
	type CreateSelftestMockBatchTransportOptions,
	type MockBatchCustomResponse,
	type MockBatchStoredJob,
	type MockBatchTransport,
	type MockBatchTransportOptions,
	type SelftestMockTransportStats,
} from "./transports/mock-transport";

export {
	createHttpBatchTransport,
	normalizeRawBatchResultRow,
	normalizeRemoteBatchStatus,
	serializeOrderedBatchSubmitBody,
	type HttpBatchTransportOptions,
} from "./transports/http-transport";

export {
	evaluateMediaFieldOnTransport,
	inspectZodMediaFields,
	type ExtractedMediaField,
	type ExtractedMediaSource,
} from "./media-inspector";

export {
	agentDeclaresTools,
	inspectProbeForBatch,
	type ExtractedModelRoute,
	type StageProbeInspection,
} from "./probe-inspector";

export { validatePipelineBatchReadiness } from "./validate";

export {
	selfTestPipelineBatch,
	type PipelineBatchSelfTestOptions,
	type PipelineBatchSelfTestReport,
} from "./selftest";

export {
	BatchController,
	computeAdaptiveBatchPollDelayMs,
	type AdaptiveBatchPollDelayInput,
	type BatchControllerOptions,
	type BatchControllerSyncFilter,
	type BatchControllerSyncSummary,
} from "./controller";
