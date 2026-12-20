/**
 * Platform enum domains — the single source of truth for every fixed
 * vocabulary stored in the journal DB. The DDL CHECK constraints in
 * schema.ts are built from these lists, and consumers (journal, runtime,
 * UI) must derive types, filters, counts and badge tone maps from them
 * instead of repeating the literals. Adding a new value here migrates
 * the whole platform; rendering code must degrade gracefully
 * (neutral badge with the raw value) rather than dropping unknowns.
 */

const list = <const T extends readonly string[]>(...values: T) => values;

/** CHECK (col IN ('a','b')) clause built from an enum list. */
export const checkIn = (column: string, values: readonly string[]): string =>
	`CHECK (${column} IN (${values.map((value) => `'${value}'`).join(", ")}))`;

export const DEFINITION_KINDS = list("probe", "agent", "pipeline");
export type DefinitionKind = (typeof DEFINITION_KINDS)[number];

export const RUN_KINDS = list("smoke", "full");
export type RunKind = (typeof RUN_KINDS)[number];

export const RUN_STATUSES = list(
	"running",
	"evaluating",
	"done",
	"error",
	"aborted",
	"suspended",
);
export type RunStatus = (typeof RUN_STATUSES)[number];

export const STEP_STATUSES = list(
	"running",
	"success",
	"error",
	"skipped",
	"suspended",
);
export type StepStatus = (typeof STEP_STATUSES)[number];

export const PIPELINE_RUN_STATUSES = list(
	"running",
	"waiting_batch",
	"suspended",
	"done",
	"error",
	"aborted",
);
export type PipelineRunStatus = (typeof PIPELINE_RUN_STATUSES)[number];

export const PIPELINE_EXECUTION_MODES = list("settle", "fail_fast", "auto");
export type PipelineExecutionMode = (typeof PIPELINE_EXECUTION_MODES)[number];

export const STAGE_CHECK_POLICIES = list("block", "continue", "suspend");
export type StageCheckPolicy = (typeof STAGE_CHECK_POLICIES)[number];

export const PIPELINE_BARRIER_MODES = list("auto", "pause");
export type PipelineBarrierMode = (typeof PIPELINE_BARRIER_MODES)[number];

export const PIPELINE_BARRIER_ERROR_POLICIES = list("continue", "pause");
export type PipelineBarrierErrorPolicy =
	(typeof PIPELINE_BARRIER_ERROR_POLICIES)[number];

export const PIPELINE_STAGE_BARRIER_MODES = list("batch", "all", "none");
export type PipelineStageBarrierMode =
	(typeof PIPELINE_STAGE_BARRIER_MODES)[number];

export const PIPELINE_STAGE_STATUSES = list(
	"running",
	"waiting_batch",
	"waiting_barrier",
	"suspended",
	"done",
	"blocked",
	"skipped",
	"error",
);
export type PipelineStageStatus = (typeof PIPELINE_STAGE_STATUSES)[number];

export const BATCH_JOB_STATUSES = list(
	"collecting",
	"submitting",
	"validating",
	"in_progress",
	"finalizing",
	"completed",
	"failed",
	"expired",
	"cancelled",
);
export type BatchJobStatus = (typeof BATCH_JOB_STATUSES)[number];

export const BATCH_ITEM_STATUSES = list(
	"pending",
	"submitted",
	"completed",
	"failed",
	"quarantined",
	"cancelled",
);
export type BatchItemStatus = (typeof BATCH_ITEM_STATUSES)[number];

export const BATCH_STAGE_MODES = list(
	"batch",
	"sync_tools",
	"sync_disabled",
	"sync_unsupported_media",
	"sync_no_transport",
	"non_llm_step",
);
export type BatchStageMode = (typeof BATCH_STAGE_MODES)[number];

export const PIPELINE_NODE_KINDS = list("probe", "pipeline", "step", "barrier");
export type PipelineNodeKind = (typeof PIPELINE_NODE_KINDS)[number];

export const ATTEMPT_STATUSES = list("running", "ok", "error", "retried");
export type AttemptStatus = (typeof ATTEMPT_STATUSES)[number];

export const CHECK_STATUSES = list("passed", "failed", "skipped");
export type CheckStatus = (typeof CHECK_STATUSES)[number];

export const NOTE_KINDS = list("auto", "human");
export type NoteKind = (typeof NOTE_KINDS)[number];

export const VERDICTS = list("keep", "drop", "fix");
export type Verdict = (typeof VERDICTS)[number];

export const GOLDEN_SET_STATUSES = list("draft", "approved");
export type GoldenSetStatus = (typeof GOLDEN_SET_STATUSES)[number];

export const STABILITY_REPORT_STATES = list("fresh", "stale", "not_computed");
export type StabilityReportState = (typeof STABILITY_REPORT_STATES)[number];

/** Persisted derived-report kinds sharing stability_reports (owner 2026-11-24:
 * one storage/overwrite model for matrix and run-vs-golden reports). */
export const REPORT_KINDS = list("matrix", "run_golden");
export type ReportKind = (typeof REPORT_KINDS)[number];

export const PARTITION_REPORT_STATUSES = list(
	"ok",
	"not_applicable",
	"measurement_error",
);
export type PartitionReportStatus = (typeof PARTITION_REPORT_STATUSES)[number];

export const PARTITION_ERROR_CODES = list(
	"extract",
	"invalid_shape",
	"duplicate_universe_entity",
	"duplicate_assignment",
	"missing_cluster_value",
	"unknown_entity",
	"universe_mismatch",
);
export type PartitionErrorCode = (typeof PARTITION_ERROR_CODES)[number];

export const SET_RELATIONS = list(
	"bijection",
	"setEqual",
	"superset",
	"subset",
	"disjoint",
);
export type SetRelationMode = (typeof SET_RELATIONS)[number];

export const METRIC_KINDS = list(
	"scalar",
	"ratio",
	"distribution",
	"funnel",
	"stats",
);
export type MetricKind = (typeof METRIC_KINDS)[number];

export const METRIC_POLARITIES = list("higher", "lower", "neutral");
export type MetricPolarity = (typeof METRIC_POLARITIES)[number];

export const METRIC_UNITS = list(
	"count",
	"ratio",
	"ms",
	"s",
	"usd",
	"tokens",
	"bytes",
);
export type MetricUnit = (typeof METRIC_UNITS)[number];

export const CONTENT_KINDS = list(
	"image",
	"video",
	"audio",
	"pdf",
	"markdown",
	"code",
	"text",
);
export type ContentKind = (typeof CONTENT_KINDS)[number];

export const ISSUE_KINDS = list("blind", "flaky");
export type IssueKind = (typeof ISSUE_KINDS)[number];

export const ITEM_STABILITY_STATES = list("stable", "flaky", "never");
export type ItemStabilityState = (typeof ITEM_STABILITY_STATES)[number];

export const CONTROLLER_TRANSPORTS = list("unix", "tcp", "pipe");
export type ControllerTransport = (typeof CONTROLLER_TRANSPORTS)[number];

export const ORCHESTRATOR_JOB_KINDS = list(
	"probe_run",
	"matrix_run",
	"pipeline_run",
	"pipeline_item_stage",
	"hitl_resume",
	"checkpoint_retry",
	"batch_sync",
);
export type OrchestratorJobKind = (typeof ORCHESTRATOR_JOB_KINDS)[number];

export const ORCHESTRATOR_DESIRED_STATES = list(
	"running",
	"paused",
	"cancelled",
);
export type OrchestratorDesiredState =
	(typeof ORCHESTRATOR_DESIRED_STATES)[number];

export const ORCHESTRATOR_JOB_PHASES = list(
	"pending",
	"spawning",
	"running",
	"paused",
	"waiting_batch",
	"waiting_children",
	"network_wait",
	"crash_loop_backoff",
	"succeeded",
	"failed",
	"cancelled",
);
export type OrchestratorJobPhase = (typeof ORCHESTRATOR_JOB_PHASES)[number];

export const CONTROLLER_LOG_LEVELS = list("info", "warn", "error", "debug");
export type ControllerLogLevel = (typeof CONTROLLER_LOG_LEVELS)[number];

export const CONTROLLER_LOG_COMPONENTS = list(
	"daemon",
	"lease",
	"reconciler",
	"worker",
	"batch",
	"llm_broker",
	"definitions",
	"rpc",
);
export type ControllerLogComponent = (typeof CONTROLLER_LOG_COMPONENTS)[number];

export const LLM_ROUTE_STATES = list("active", "cooling_down", "circuit_open");
export type LlmRouteState = (typeof LLM_ROUTE_STATES)[number];

export const CONTROLLER_HEALTH_STATES = list(
	"healthy",
	"degraded",
	"critical",
	"stopped",
);
export type ControllerHealthState = (typeof CONTROLLER_HEALTH_STATES)[number];

export const CONTROLLER_ALERT_SEVERITIES = list("critical", "warning", "info");
export type ControllerAlertSeverity =
	(typeof CONTROLLER_ALERT_SEVERITIES)[number];

export const CONTROLLER_ALERT_STATUSES = list("active", "resolved");
export type ControllerAlertStatus = (typeof CONTROLLER_ALERT_STATUSES)[number];

export const CONTROLLER_ALERT_TARGET_TYPES = list(
	"controller",
	"orchestrator_job",
	"pipeline_run",
	"run",
	"batch_job",
	"llm_route",
);
export type ControllerAlertTargetType =
	(typeof CONTROLLER_ALERT_TARGET_TYPES)[number];

export const CONTROLLER_ALERT_CODES = list(
	"waiting_batch_deadlock",
	"batch_stuck_submitting",
	"batch_collecting_starved",
	"campaign_parked_batch_failure",
	"batch_expired_unsettled",
	"batch_poll_stale",
	"worker_progress_stalled",
	"job_spawn_stalled",
	"job_crash_loop_backoff",
	"network_outage_hold",
	"pipeline_job_status_divergence",
	"waiting_barrier_deadlock",
	"llm_route_circuit_open",
	"llm_route_rate_limited",
	"controller_stopped_with_active_work",
);
export type ControllerAlertCode = (typeof CONTROLLER_ALERT_CODES)[number];

export const WORKER_HEARTBEAT_DIRECTIVES = list(
	"ok",
	"pause",
	"unpause",
	"abort",
);
export type WorkerHeartbeatDirective =
	(typeof WORKER_HEARTBEAT_DIRECTIVES)[number];

/** Type guard helper for rendering paths that must not drop unknowns. */
export const isOneOf = <T extends readonly string[]>(
	values: T,
	value: string,
): value is T[number] => values.includes(value);
