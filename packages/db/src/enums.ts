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

export const DEFINITION_KINDS = list("probe", "agent");
export type DefinitionKind = (typeof DEFINITION_KINDS)[number];

export const RUN_KINDS = list("smoke", "full");
export type RunKind = (typeof RUN_KINDS)[number];

export const RUN_STATUSES = list(
	"running",
	"evaluating",
	"done",
	"error",
	"aborted",
);
export type RunStatus = (typeof RUN_STATUSES)[number];

export const STEP_STATUSES = list("running", "success", "error", "skipped");
export type StepStatus = (typeof STEP_STATUSES)[number];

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

/** Type guard helper for rendering paths that must not drop unknowns. */
export const isOneOf = <T extends readonly string[]>(
	values: T,
	value: string,
): value is T[number] => values.includes(value);
