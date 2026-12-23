/**
 * Public barrel for `packages/runtime/src/checkpoints/`.
 * Encapsulates all VoltAgent durable checkpoint storage, `$cp: 2` compaction,
 * token resolution, workflow memory lineage, stage-graph eviction surgery, and retention pruning.
 */
export {
	CHECKPOINT_PAYLOADS_TABLE,
	CheckpointPayloadCompactor,
	FORMAT_KEY,
	INLINE_MAX,
	MAX_WORKFLOW_STATE_BYTES,
	RESOLVE_CACHE_BYTES,
	RESTART_CHECKPOINT_KEY,
	assertBoundedWorkflowState,
	isCompact,
	isRecord,
	isToken,
	type CheckpointPayloadCompactorOptions,
	type CheckpointToken,
	type JournalToken,
	type RunIndex,
	type SlotHint,
	type StepRef,
	type StoreToken,
} from "./compactor";
export {
	CheckpointDedupStorage,
	PlatformMemoryAdapter,
	type CheckpointDedupStorageOptions,
	type PlatformMemoryAdapterOptions,
} from "./memory-adapter";
export {
	CheckpointPayloadResolver,
	type CheckpointPayloadResolverOptions,
} from "./resolver";
export {
	DEFAULT_CHECKPOINT_RETENTION_DAYS,
	WORKFLOW_STATES_TABLE,
	pruneWorkflowCheckpoints,
	resolveCheckpointRetentionDays,
	type CheckpointPruneReport,
	type CheckpointRetentionReason,
	type PruneWorkflowCheckpointsOptions,
} from "./retention";
export {
	applyStageEvictionToState,
	checkpointSurgery,
	collectEvictedCompletionKeys,
	expandTransitiveDownstreamStages,
	hasHistoricalSnapshot,
	hasHistoricalVoltAgentSnapshot,
	inspectDurableReplayState,
	readDurableReplayState,
	resolveReplayTargetStepId,
	stripLegacyCompletedOutputs,
	type CheckpointSurgeryPort,
	type DurableCompletedStageMeta,
	type DurableReplayInspection,
	type DurableReplayState,
	type StageCheckpointEvictionPlan,
	type StageGraphLike,
	type StageGraphNodeLineageLike,
	type TopLevelStepStageMapping,
} from "./state-surgery";
export {
	PlatformWorkflowMemory,
	createPlatformWorkflowMemory,
	replayRestartCheckpoint,
	type ReplayRecoveryContext,
} from "./workflow-memory";
export {
	DEFAULT_GC_BATCH_BYTES,
	DEFAULT_GC_BATCH_ROWS,
	DEFAULT_GC_DONE_OLDER_THAN_DAYS,
	DEFAULT_GC_FAILED_OLDER_THAN_DAYS,
	DEFAULT_GC_HEAD_CAP_CHARS,
	runStorageGc,
	type StorageGcOptions,
	type StorageGcReport,
} from "./storage-gc";
