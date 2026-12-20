/**
 * Public barrel for `packages/runtime/src/repositories/`.
 * Single DRY source of truth for SQLite queries across ID resolution,
 * definition hashes & launch gates, run leases & orphan finalization,
 * pipeline campaign rollups, and async batch readiness queries.
 */
export {
	ACTIVE_BATCH_JOB_STATUSES,
	CAN_RETRY_BATCH_SELECT_EXPR,
	OPEN_BATCH_JOB_STATUSES,
	POLLABLE_REMOTE_BATCH_STATUSES,
	TERMINAL_BATCH_JOB_STATUSES,
	UNRECOVERED_BATCH_ITEM_SQL_CLAUSES,
	buildCanRetryBatchSelectExpr,
	buildUnrecoveredBatchItemSqlClauses,
	hasActiveBatches,
	hasActiveRemoteBatches,
	hasBatchTables,
	hasOpenBatchJobs,
	hasUnrecoveredFailedBatchItems,
	type UnrecoveredFailedBatchItemsFilter,
} from "./batch-repository";
export {
	checkPipelineSmokeGate,
	checkProbeSmokeAndAcceptanceGate,
	computeDefinitionHash,
	type CheckPipelineSmokeGateInput,
	type CheckProbeSmokeGateInput,
	type DefinitionHashInput,
	type SmokeGateVerification,
} from "./gates-repository";
export {
	AmbiguousEntityIdError,
	ENTITY_RESOLUTION_SPECS,
	EntityNotFoundError,
	InvalidEntityIdError,
	resolveEntityId,
	type EntityResolutionSpec,
	type ExtendedResolvableEntityKind,
	type ResolvableEntityKind,
	type SqlExecutor,
} from "./id-resolver";
export {
	WAITING_BATCH_CAMPAIGN_WHERE_SQL,
	computeAndPersistCampaignRollup,
	findCampaignsReadyForBatchSync,
	hasPendingBatchSyncWork,
	hasPipelineTables,
	type BatchSyncCandidateCampaign,
	type FindCampaignsReadyForBatchSyncOptions,
	type PipelineRunStatusUpdater,
} from "./pipeline-repository";
export {
	computeCampaignRollupSnapshot,
	reconcilePipelineRunHeaderFromSiblings,
	type CampaignRollupSnapshot,
} from "./campaign-rollup";
export {
	CLAIM_TTL_MS,
	DEFAULT_UNCLAIMED_GRACE_MS,
	HEARTBEAT_MS,
	TerminalRunError,
	acquireRestartLease,
	finalizeOrphanedPipelineItemRuns,
	finalizeOrphanedRun,
	inspectPipelineRunningLeases,
	isProcessAlive,
	isRunExecutionLeaseAlive,
	type OrphanFinalizeOptions,
	type OrphanFinalizeSummary,
	type PipelineCampaignCounts,
	type PipelineCampaignRollup,
	type PipelineRunningLeaseInspection,
	type RestartLease,
	type RunLeaseRow,
} from "./run-repository";
export {
	BATCH_POLL_STALE_THRESHOLD_MS,
	COLLECTING_STARVED_THRESHOLD_MS,
	JOB_SPAWN_STALLED_MS,
	SUBMITTING_STALE_THRESHOLD_MS,
	WORKER_PROGRESS_CRITICAL_MS,
	WORKER_PROGRESS_WARN_MS,
	evaluateControllerWatchdog,
	type EvaluateIncidentsOptions,
	type WatchdogEvaluationResult,
} from "./incident-repository";
