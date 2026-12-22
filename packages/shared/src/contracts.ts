/**
 * Shared API/DTO contracts — single source of truth for backend runtime
 * endpoints and the Studio frontend (packages/studio). Enum domains come from
 * @aqven/db/enums.
 */
import type {
	AttemptStatus,
	BatchItemStatus,
	BatchJobStatus,
	BatchStageMode,
	CheckStatus,
	ContentKind,
	ControllerAlertCode,
	ControllerAlertSeverity,
	ControllerAlertStatus,
	ControllerAlertTargetType,
	ControllerHealthState,
	ControllerLogComponent,
	ControllerLogLevel,
	ControllerTransport,
	GoldenSetStatus,
	IssueKind,
	ItemStabilityState,
	LlmRouteState,
	MetricKind,
	MetricPolarity,
	MetricUnit,
	NoteKind,
	OrchestratorDesiredState,
	OrchestratorJobKind,
	OrchestratorJobPhase,
	PartitionErrorCode,
	PartitionReportStatus,
	PipelineBarrierErrorPolicy,
	PipelineBarrierMode,
	PipelineExecutionMode,
	PipelineNodeKind,
	PipelineRunStatus,
	PipelineStageBarrierMode,
	PipelineStageStatus,
	RunKind,
	RunStatus,
	SetRelationMode,
	StabilityReportState,
	StageCheckPolicy,
	StepStatus,
	Verdict,
	WorkerHeartbeatDirective,
} from "@aqven/db/enums";
import type { ContentDescriptor } from "./media";

export type {
	AttemptStatus,
	BatchItemStatus,
	BatchJobStatus,
	BatchStageMode,
	CheckStatus,
	ContentKind,
	ControllerAlertCode,
	ControllerAlertSeverity,
	ControllerAlertStatus,
	ControllerAlertTargetType,
	ControllerHealthState,
	ControllerLogComponent,
	ControllerLogLevel,
	ControllerTransport,
	GoldenSetStatus,
	IssueKind,
	ItemStabilityState,
	LlmRouteState,
	MetricKind,
	MetricPolarity,
	MetricUnit,
	NoteKind,
	OrchestratorDesiredState,
	OrchestratorJobKind,
	OrchestratorJobPhase,
	PartitionErrorCode,
	PartitionReportStatus,
	PipelineBarrierErrorPolicy,
	PipelineBarrierMode,
	PipelineExecutionMode,
	PipelineNodeKind,
	PipelineRunStatus,
	PipelineStageBarrierMode,
	PipelineStageStatus,
	RunKind,
	RunStatus,
	SetRelationMode,
	StabilityReportState,
	StageCheckPolicy,
	StepStatus,
	Verdict,
	WorkerHeartbeatDirective,
};

/* ---------- Common value objects ---------- */
export type Tone = "success" | "warning" | "error" | "info" | "neutral";
/** Generic run metric selected for headline display. null = no finite numeric
 *  metric was recorded; label/source keep that absence visible, never fake 0. */
export type RunHeadline = {
	label: string;
	value: number | null;
	source: string;
};
export type Ratio = { matched: number; total: number };
export type Range = { mean: number; min: number; max: number };
export type Freshness = {
	state: StabilityReportState;
	computedAt?: string;
	staleReasons?: string[];
	recompute?: { available: boolean; disabledReason?: string };
};
export type HeadlineVerdict = {
	tone: Tone;
	sentence: string;
	links?: { label: string; to?: string; drawer?: string }[];
};
export type KpiDescriptor = {
	label: string;
	termKey?: string;
	value: string | number;
	unit?: string;
	meter?: { kind: "ratio" | "ari"; value: number | null; threshold?: number };
	secondary?: string;
	link?: { label: string; to?: string; drawer?: string };
	text?: boolean;
};
export type Paginated<T> = {
	items: T[];
	total: number;
	page: number;
	perPage: number;
};
export type MetricTarget = {
	min?: number;
	max?: number;
};
export type MetricContract = {
	name: string;
	desc?: string;
	formula?: string;
	kind?: MetricKind;
	unit?: MetricUnit | (string & {});
	polarity?: MetricPolarity;
	target?: number | MetricTarget;
	primary?: boolean;
	headlineKey?: string;
};
export type RatioMetricPayload = {
	value: number | null;
	numerator: number;
	denominator: number;
};
export type DistributionMetricPayload = {
	total: number;
	counts: Record<string, number>;
};
export type FunnelMetricPayload = {
	stages: { stage: string; value: number }[];
};
export type SummaryStatsMetricPayload = {
	count: number;
	sum: number;
	mean: number | null;
	min: number | null;
	p50: number | null;
	p95: number | null;
	max: number | null;
	bins?: { le: number | "+Inf"; count: number }[];
};
export type MetricValue = {
	name: string;
	value:
		| number
		| null
		| Record<string, number | string>
		| RatioMetricPayload
		| DistributionMetricPayload
		| FunnelMetricPayload
		| SummaryStatsMetricPayload
		| Record<string, unknown>;
	desc?: string;
	formula?: string;
	kind?: MetricKind;
	unit?: MetricUnit | (string & {});
	polarity?: MetricPolarity;
	target?: number | MetricTarget;
	primary?: boolean;
	headlineKey?: string;
};
export type FieldRule = {
	field: string;
	type: string;
	threshold: number;
	rule: string;
	method: string;
	features?: { name: string; threshold: number }[];
	content?: ContentDescriptor;
};
/** Single partition spec (0…1); `of` is optional for homogeneous entity universes. */
export type PartitionSpec = {
	of?: string;
	discriminatorField?: string;
	clusterBy: string;
};
export type Variant = Record<string, string | number>;

/** Lazy large-body reference (perf, owner @583): RunDetail no longer inlines
 *  multi-MB step IO / attempt prompt+raw+parsed / result / input blobs. Each
 *  heavy body is a marker pointing at a dedicated lazy endpoint; the studio
 *  fetches it on demand (drawer open). `field` selects one body when the href
 *  returns several (step input/output, attempt prompt/raw/parsed). The mock
 *  adapter uses the string form {__blob:"key"} (real-blobs.json) — the object
 *  form is the LIVE marker and passes through mock inflation untouched. */
export type LazyBodyRef = {
	__blob: { href: string; sizeBytes: number; field?: string };
};
export function isLazyBodyRef(value: unknown): value is LazyBodyRef {
	if (!value || typeof value !== "object") return false;
	const blob = (value as { __blob?: unknown }).__blob;
	return (
		!!blob &&
		typeof blob === "object" &&
		typeof (blob as { href?: unknown }).href === "string" &&
		typeof (blob as { sizeBytes?: unknown }).sizeBytes === "number"
	);
}

/* ---------- Probe ---------- */
export type ProbeSummary = {
	id: string;
	description: string;
	datasets: { ref: string; label: string; note?: string }[];
	latestRun: { id: string; status: RunStatus; startedAt: string } | null;
	runsTotal: number;
	runsOk: number;
	versions: number;
	coverage: Ratio | null;
	ari: number | null;
	costUsd: number;
	regression: boolean;
	stale: boolean;
	trend: (number | null)[];
};
export type ProbeDetail = {
	id: string;
	hash: string;
	description: string;
	model: string;
	dataset: { ref: string; label: string; note: string };
	rollup: {
		runs: number;
		done: number;
		error: number;
		aborted: number;
		running: number;
	};
	status: RunStatus;
	freshness: Freshness | null;
	golden: GoldenBinding;
	headline: HeadlineVerdict | null;
	qualityKpis: KpiDescriptor[];
	processKpis: KpiDescriptor[];
	definition: ProbeDefinition;
	/** Definition validation (R75) — additive: present ONLY when the probe
	 *  has issues/warnings (healthy payloads stay byte-identical). */
	validation?: ProbeValidation;
};
export type ProbeDefinition = {
	fields: FieldRule[];
	resolvedIdentity: string;
	identitySource?: string;
	pipeline: StepContract[];
	/** Single partition spec (0…1) — owner decision §8.3. */
	partition: PartitionSpec | null;
	checks: CheckContract[];
	metrics?: MetricContract[];
	golden: GoldenBinding;
	goldenTargets?: GoldenTargets;
	/** Non-gate display field content descriptors inherited from Zod schemas. */
	itemContent?: Record<string, ContentDescriptor>;
	/** Probe-level contract (R47): shape of the WHOLE probe's dataset input
	 *  and of its result — distinct from the per-step schemas in pipeline. */
	inputSchema?: unknown;
	outputSchema?: unknown;
	nestedExample?: {
		fields: FieldRule[];
		objects: { name: string; rows: { key: string; value: string }[] }[];
	};
};
export type StepContract = {
	id: string;
	pattern: string;
	purpose: string;
	llm?: boolean;
	agent?: string;
	prompt?: string;
	allowedSets?: string[];
	validators?: string[];
	inputSchema: unknown;
	outputSchema: unknown;
	children?: StepContract[];
};
export type CheckContract = {
	name: string;
	desc: string;
	rule: string;
	threshold: string;
	details: string;
};
export type ProbeVersion = {
	label: string;
	hash: string;
	date: string;
	changes: string;
};
export type VersionDiffLine = {
	kind: "added" | "removed" | "context";
	text: string;
};
export type VersionDiff = {
	hash: string;
	label: string;
	date: string;
	summary: string;
	added: number;
	removed: number;
	lines: VersionDiffLine[];
	definition: unknown | null;
	contractIncomplete?: boolean;
};
/** Probe definition validation (R75): the SAME checks as `aqven probe
 *  validate` (runtime/probe-validate.ts), projected onto the probe DTO.
 *  Additive: only probes with issues/warnings carry the field — healthy
 *  payloads stay byte-identical. */
export type ProbeValidationSection =
	| "fields"
	| "identity"
	| "pipeline"
	| "checks"
	| "golden"
	| "partition";
export type ProbeValidationItem = {
	/** Diagnostic family (CLI line prefix); "" for raw stability warnings. */
	code: string;
	/** Reason text after the code prefix. */
	message: string;
	/** Machine locator of the offending declaration. */
	path?: string;
	/** Relevant Definition-tab section for the click-through. */
	section?: ProbeValidationSection;
};
export type ProbeValidation = {
	issues: ProbeValidationItem[];
	warnings: ProbeValidationItem[];
};

/* ---------- Run / Step / Attempt / Check ---------- */
export type RunSummary = {
	id: string;
	shortId: string;
	probeId: string;
	probeHash: string;
	status: RunStatus;
	kind: RunKind;
	startedAt: string;
	datasetRef?: string;
	datasetLabel: string;
	datasetNote?: string;
	matrixId: string | null;
	pipelineRunId?: string | null;
	pipelineId?: string | null;
	itemKey?: string | null;
	itemLabel?: string | null;
	suspension?: RunSuspensionView;
	rep: number | null;
	variant: Variant | null;
	headline: RunHeadline;
	coverage: Ratio | null;
	checks: Ratio;
	attempts: { ok: number; total: number };
	durationMs: number;
	costUsd: number;
	tokensIn: number;
	tokensOut: number;
};
export type RunDetail = RunSummary & {
	freshness: Freshness | null;
	golden: GoldenBinding;
	headlineVerdict: HeadlineVerdict | null;
	summary: string | null;
	qualityKpis: KpiDescriptor[];
	processKpis: KpiDescriptor[];
	metrics: MetricValue[];
	checkResults: CheckResult[];
	steps: Step[];
	resultJson: unknown | null;
	inputJson: unknown | null;
	files: string[];
	notes: { kind: NoteKind | (string & {}); text: string; at: string }[];
	events: { at: string; text: string; type?: string; payload?: unknown }[];
	model?: string;
	previousRunId?: string | null;
	previousShortId?: string | null;
	/** Real resolved_policy_json shape (owner decision §8.8) — the old
	 *  {maxAttempts,timeoutS,repairRounds} form never existed in the journal. */
	policy: {
		concurrency: string;
		concurrencyLimit: number;
		maxRetries: number;
		retry: string;
	};
	goldenReport: RunGoldenReport | null;
	progress?: { pct: number; stepId: string; attempt: number; partial: string };
	/** Run-level Resume availability (R76) — the SAME guard as
	 *  UiRunController.resume(runId, false). Additive: present ONLY for
	 *  error/aborted runs (done/running payloads stay byte-identical). */
	resume?: { available: boolean; disabledReason?: string };
	/** Native VoltAgent HITL suspension metadata when status === "suspended". */
	suspension?: RunSuspensionView;
	/** Parent pipeline campaign link when this run represents one pipeline item. */
	pipeline?: {
		pipelineRunId: string;
		pipelineId: string;
		itemKey: string;
		itemLabel?: string;
	};
};

export type RunSuspensionView = {
	stepId?: string;
	stageId?: string;
	reason?: string;
	reasonCode?: string;
	suspendData?: unknown;
	availableActions?: string[];
	suspendedAt: string;
};
/** Persisted validator-issue example from an llm_retry repair round
 *  (run_events details.issuesTop; the writer records capped examples). */
export type StepRetryIssue = {
	path?: string;
	code?: string;
	message?: string;
};
/** One persisted llm_retry event projected onto its stage step. class is the
 *  RAW persisted value (ErrorClass vocabulary, @aqven/core errors.ts);
 *  unknown values render as a neutral badge with the raw value. repair=true
 *  marks a schema-repair round (details.repair/round/issuesTop); repair=false
 *  a model-layer transport retry (attempt/maxRetries). */
export type StepRetryTraceEntry = {
	class: string;
	repair: boolean;
	/** Schema-repair round number (details.round). */
	round?: number;
	/** Model-layer retry number (payload.attempt) for transport retries. */
	attempt?: number;
	maxRetries?: number;
	/** Persisted retry budget; until_success must never render as "N of max". */
	retryBudget?: "bounded" | "until_success";
	message?: string;
	/** Full persisted validator-issue count; issuesTop are recorded examples. */
	issuesCount?: number;
	issuesTop?: StepRetryIssue[];
	at: string;
};
export type StepToolCallTrace = {
	toolCallId: string;
	toolName: string;
	agentName?: string;
	status: "ok" | "error" | "running";
	startedAt?: string;
	durationMs?: number;
	inputPreview?: unknown;
	outputPreview?: unknown;
	error?: string;
};
export type Step = {
	id: string;
	pattern: string;
	status: StepStatus;
	purpose: string;
	llm?: boolean;
	durationMs: number;
	costUsd: number;
	attempts: Attempt[];
	inputJson: unknown;
	outputJson: unknown;
	deltaInOut?: { input: number; output: number };
	children?: Step[];
	/** Persisted steps.parent_step_row_id when nested under a parent step row. */
	parentStepRowId?: string;
	/** Logical parent step id (from parent row lookup, graph, or loop id). */
	parentStepId?: string;
	/** 1-based iteration index for loop-iteration steps when available. */
	iteration?: number;
	/** Persisted steps.error — the step's failure cause (additive: only
	 *  steps with a journaled error carry it). */
	error?: string;
	/** Persisted llm_retry projection (run_events) — WHY the step retried /
	 *  failed after ok LLM calls. Additive: only steps with journaled retry
	 *  events carry a trace; healthy payloads are unchanged. */
	retryTrace?: StepRetryTraceEntry[];
	/** Correlated tool_call + tool_result / tool_error events for this step in start order.
	 *  Additive: only steps with journaled tool events carry it. */
	toolCalls?: StepToolCallTrace[];
	/** True when this step belongs to an evicted/retried pass (additive: omitted on active steps). */
	superseded?: boolean;
	/** Per-step Replay guard (R76) — the SAME replayDisabledReason the
	 *  UiRunController.replay guard computes (graph/top-level/failed/durable/
	 *  run-status). Additive: projected ONLY for error/aborted runs; absent
	 *  on a step = replayable. Healthy-run payloads stay byte-identical. */
	replayDisabledReason?: string;
};
export type Attempt = {
	id: string;
	n: number;
	status: AttemptStatus;
	/** Persisted attempts.agent_name (distinguishes supervisor vs subagent calls). */
	agentName?: string;
	model: string;
	/** Observed upstream provider from attempts.provider_observed. */
	providerObserved?: string;
	costUsd: number;
	durationMs: number;
	tokensIn: number;
	tokensOut: number;
	finishReason: string;
	error?: { code: string; message: string; responseBody?: unknown };
	promptJson: unknown;
	rawJson: unknown;
	parsedJson: unknown;
	/** Exact journaled AI-SDK model messages (roles + content parts), loaded
	 *  through the same lazy attempt-IO endpoint as the other large bodies. */
	modelMessages: unknown;
};
export type CheckResult = {
	name: string;
	status: CheckStatus;
	info: CheckContract;
	/** Real per-run details_json (violations lists / counts). desc/rule/threshold
	 *  live in the probe declaration only — not persisted per run (gap #7). */
	details?: unknown;
};

/* ---------- Golden ---------- */
export type GoldenTargets = {
	recall?: number;
	precision?: number;
	f1?: number;
	ari?: number;
};
export type GoldenBinding = {
	bound: boolean;
	kind: "file" | "set";
	target?: string;
	/** Persisted golden_sets.golden_id when kind === "set". */
	goldenId?: string;
	status?: GoldenSetStatus | (string & {});
	asOf?: string;
	itemsCount?: number;
	fileAvailable?: boolean;
	items?: GoldenItem[];
	targets?: GoldenTargets;
	fieldContent?: Record<string, ContentDescriptor>;
	deriveStatus?:
		| "no_probe"
		| "no_golden_binding"
		| "no_stability_spec"
		| "no_golden_items"
		| "no_result"
		| "no_embedder"
		| "itemize_error";
};
export type GoldenItem = {
	id: string;
	name: string;
	kind?: string;
	group?: string;
	/** Data-first stability fields from probe.golden.adapt / loadGoldenItems. */
	fields?: Record<string, unknown>;
	matched?: boolean;
};
export type GoldenSetVersion = {
	version: number;
	status: GoldenSetStatus | (string & {});
	itemsCount: number;
};
export type GoldenSetItem = {
	text: string;
	/** Source verdict from the review pipeline; «unreviewed» when the item
	 *  has no source verdict row — honest raw state, never a fabricated keep
	 *  (unknown values render as a neutral badge, owner rule 2026-11-21). */
	verdict: Verdict | "unreviewed" | (string & {});
	rationale: string;
	sourceRunId: string;
};
export type GoldenSetData = {
	versions: GoldenSetVersion[];
	items: GoldenSetItem[];
};

/* ---------- RunGoldenReport ---------- */
/** Per-field gate result — the AND-gate score that DECIDES the match, distinct
 *  from the raw cosine (nearestScore). Real report shape (data-reconciliation §1.7). */
export type FieldScore = {
	field: string;
	score: number;
	threshold: number;
	notApplicable?: boolean;
	passed: boolean;
};
export type RunGoldenReport = {
	reportState: StabilityReportState;
	computedAt?: string;
	staleReasons?: string[];
	goldenTarget?: string;
	embeddingModel?: string;
	resolvedIdentity?: string;
	identitySource?: string;
	totals: {
		golden: number;
		matched: number;
		missing: number;
		runItems: number;
		runOnlyClusters: number;
		runOnlyLinked: number;
		precision?: number | null;
		f1?: number | null;
		unlinkedRunOnly?: number;
	};
	fields: {
		field: string;
		type: string;
		threshold: number;
		rule?: string;
		method?: string;
		content?: ContentDescriptor;
		passed: number;
		total: number;
		missing: number;
		missingGoldenIds: string[];
	}[];
	confusionMatrices?: {
		field: string;
		labels: string[];
		matrix: number[][];
	}[];
	rows: {
		goldenId: string;
		goldenText: string;
		matched: boolean;
		candidateText?: string;
		nearestScore?: number | null;
		candidateRunOnlyIndex?: number | null;
		goldenFields?: Record<string, unknown>;
		candidateFields?: Record<string, unknown>;
		fieldScores?: FieldScore[];
	}[];
	runOnly: {
		text: string;
		count: number;
		nearestOf: {
			goldenId: string;
			goldenText: string;
			score: number;
			failedFields: FieldScore[];
		}[];
	}[];
	partition: {
		status?: string;
		clusterBy?: string;
		universeSize: number;
		ari: number;
		f1: number;
		degenerate: boolean;
		runClusters: number;
		goldenClusters: number;
		meanEntityJaccard?: number;
		minEntityJaccard?: number;
		entities?: {
			entityId: string;
			fields?: Record<string, unknown>;
			jaccard: number;
			goldenOnlyNeighbors?: string[];
			runOnlyNeighbors?: string[];
		}[];
		moved: {
			entityId: string;
			fields: Record<string, unknown>;
			runCluster: string;
			goldenCluster: string;
		}[];
		missing: {
			entityId: string;
			fields: Record<string, unknown>;
			missingIn: string;
			presentCluster?: string;
		}[];
	} | null;
};

/* ---------- Matrix / StabilityReport ---------- */
export type MatrixRunRow = {
	runId: string;
	rep: number;
	status: RunStatus;
	/** Set when a later replay/resume lineage member (resumed_from, same
	 *  matrixId+rep) replaces this run: excluded from matrix aggregates,
	 *  still listed honestly with a «superseded by replay» badge (owner @245). */
	supersededBy?: string;
	/** Full generic metric metadata; never rebind this value to an entity kind. */
	headline: RunHeadline;
	/** null = no golden reference bound → coverage is n/a, never a fake 0/0
	 *  (no-golden honesty; same convention as ProbeSummary/RunSummary.coverage). */
	coverage: Ratio | null;
	checks: Ratio;
	attempts: { ok: number; total: number };
	durationS: number;
	costUsd: number;
};
export type PresenceState =
	| "present"
	| "absent"
	| "running"
	| "no-result"
	| "error";
export type IssueItem = {
	id: string;
	text: string;
	kind: IssueKind | (string & {});
	present: number;
	runs: number;
	problemField: string;
	nearestScore: number;
	threshold: number;
	presence: PresenceState[];
};
export type FieldStability = {
	field: string;
	mean: number;
	presence: number;
	rule: string;
	method: string;
	/** Dual-axis per-field stability (owner @263): between-runs majority
	 *  agreement, and vs-golden gate pass rate / mean score across reps.
	 *  null = axis not applicable (no golden bound / no memberships). */
	majorityAgreement?: number | null;
	goldenPassRate?: number | null;
	goldenMeanScore?: number | null;
};
export type MatrixNumericSeriesSummary = {
	evaluatedRuns: number;
	mean: number | null;
	min: number | null;
	p50: number | null;
	max: number | null;
	targetMetRuns?: number;
	byRun: { rep: number; runId: string; value: number | null }[];
};
export type MatrixMetricSummary = MetricContract & {
	evaluatedRuns: number;
	scalar?: MatrixNumericSeriesSummary;
	ratio?: MatrixNumericSeriesSummary & {
		numeratorSum: number;
		denominatorSum: number;
		pooledValue: number | null;
	};
	distribution?: {
		totalMean: number | null;
		buckets: {
			key: string;
			mean: number;
			min: number;
			max: number;
			share: number | null;
		}[];
	};
	funnel?: {
		stages: {
			stage: string;
			mean: number;
			min: number;
			max: number;
		}[];
	};
	stats?: {
		countMean: number;
		meanOfMeans: number | null;
		p50Mean: number | null;
		p95Mean: number | null;
		min: number | null;
		max: number;
	};
	recordFields?: {
		numeric: {
			key: string;
			mean: number;
			min: number;
			p50: number;
			max: number;
		}[];
		categorical: {
			key: string;
			counts: Record<string, number>;
		}[];
	};
};
export type MatrixCheckSummary = {
	name: string;
	desc: string;
	rule: string;
	threshold: string;
	evaluatedRuns: number;
	passedRuns: number;
	failedRuns: number;
	skippedRuns: number;
	byRun: { rep: number; runId: string; status: CheckStatus }[];
};
export type StabilityReport = {
	id: string;
	probeId: string;
	title: string;
	startedAt: string;
	freshness: Freshness;
	golden: GoldenBinding;
	rollup: { runs: number; done: number; running: number; error: number };
	headline: HeadlineVerdict;
	schemaOlderThanSnapshot: boolean;
	itemsTotal: number;
	stableCount: number;
	flakyCount: number;
	/** null = no golden reference bound → «reference items never found» is n/a
	 *  (no-golden honesty). With a reference: the persisted never-found count. */
	neverCount: number | null;
	passAt1: number;
	passAtM: number;
	gap: number;
	/** null = no golden reference bound → reference repeatability was not
	 *  measured (n/a, never fake zeros). With a reference: the persisted rates. */
	goldenRepeatability: {
		allRunsRate: number;
		meanCoverage: number;
		minCoverage: number;
		maxCoverage: number;
	} | null;
	meanPairwiseSimilarity: number | null;
	identicalPairs: number;
	totalPairs: number;
	fieldStability: FieldStability[];
	infra: {
		costUsd: number;
		durationMs: { total: number; avg: number; min: number; max: number };
		retries: number;
		errorAttempts: number;
		runawayAttempts: number;
		model: string;
		datasetLabel: string;
	};
	matchingRules: {
		identity: string;
		identitySource?: string;
		comparison: string;
		gates: FieldRule[];
		partition?: PartitionSpec | null;
		itemContent?: Record<string, ContentDescriptor>;
	};
	probeMetrics?: MatrixMetricSummary[];
	probeChecks?: MatrixCheckSummary[];
	intraRunSplits?: {
		entityId: string;
		text: string;
		runsWithDuplicates: number;
		totalRuns: number;
		examples: { runId: string; values: string[] }[];
	}[];
	/** Planned repeat count from the launch (owner @52: full rep grid with
	 *  grey placeholders even before reps run). Old reports: runs.length. */
	repeatsPlanned: number;
	/** Parallel-reps load profile (owner @101): K>1 = reps ran in a bounded
	 *  adaptive pool inside one stabilize process — the 429/retry profile
	 *  differs from sequential, so showcase comparisons must read it.
	 *  Absent = sequential (K=1) or a pre-pool report; badge hidden. */
	parallelReps?: number;
	runs: MatrixRunRow[];
	issues: IssueItem[];
	byRunCharts: {
		headline: RunHeadline[];
		durationS: number[];
		costUsd: number[];
	};
	stepStatuses: { stepId: string; states: PresenceState[] }[];
	fieldsData: {
		byItem: {
			entityId: string;
			name: string;
			state: ItemStabilityState | (string & {});
			present: number;
			cells: {
				rep: number;
				value: string | null;
				fields?: Record<string, string | null>;
				nearest?: boolean;
				differsFromMajority?: boolean;
			}[];
		}[];
		rawValues: {
			goldenId: string;
			name: string;
			cells: {
				rep: number;
				value: string | null;
				passedFraction: number;
				/** Per-field gate result of THIS rep's value vs the GOLDEN value
				 *  (owner @52: «values relative to golden» mode). Absent on old
				 *  reports → honest no-data marker, recompute to fill. */
				golden?: Record<string, { score: number | null; passed: boolean }>;
				/** What the model actually returned for THIS rep (nearest candidate
				 *  surface value + per-field values), shown even when the gate fails
				 *  so wording problems stay debuggable (owner @318). */
				candidate?: { value: string; fields: Record<string, string | null> };
			}[];
		}[];
		/** Between-runs per-field value-cluster universe (owner @310): ALL values
		 *  of the field across reps (incl. run-only), embedding-aligned into one
		 *  row per cluster; NO reference anchor. Absent on old reports → recompute. */
		betweenValues?: Record<
			string,
			{ value: string; cells: { rep: number; value: string | null }[] }[]
		>;
		constantFields: { field: string; values: string[]; agreement: number }[];
		runOnlyValues: {
			value: string;
			nearestReference?: string;
			score?: number;
		}[];
	};
	partitionReport: PartitionReport | null;
};
export type PartitionReport = {
	status: PartitionReportStatus;
	notApplicableReason?: "empty_universe" | "insufficient_completed_runs";
	universeSize: number;
	pairCount: number;
	ari: Range;
	f1: Range;
	exactPairs: number;
	exactPairRate: number;
	degeneratePairs: number;
	pairs: {
		aRunId: string;
		bRunId: string;
		ari: number;
		f1: number;
		intersectionSize: number;
		degenerate: boolean;
	}[];
	heatmap: { runIds: string[]; values: (number | null)[][] };
	entities: {
		entityId: string;
		fields?: Record<string, unknown>;
		meanJaccard: number;
		minJaccard: number;
		exactNeighborhoodAllRuns: boolean;
		worstPair?: {
			aRunId: string;
			bRunId: string;
			jaccard: number;
			added: string[];
			removed: string[];
		};
	}[];
	memberships: {
		entityId: string;
		fields?: Record<string, unknown>;
		clusters: (string | null)[];
	}[];
	resolutions: {
		runId: string;
		entityId: string;
		candidates: { itemId: string; clusterValue: string; score: number }[];
		chosen: string;
		rule: string;
	}[];
	runShapes: {
		runId: string;
		itemCount: number;
		clusterCount: number;
		degenerate: boolean;
	}[];
	errors?: {
		code: PartitionErrorCode;
		message: string;
		runId?: string;
		entityId?: string;
		count?: number;
	}[];
};

/* ---------- Compare ---------- */
export type CompareResult = {
	a: RunSummary;
	b: RunSummary;
	comparability: {
		sameDataset: boolean;
		sameGolden: boolean;
		sameHash: boolean;
		guards: string[];
	};
	verdict: HeadlineVerdict;
	counters: { improved: number; regressed: number };
	checkFlips: number;
	changedSteps: number;
	metricsAB: {
		name: string;
		/** null = metric absent on this side; no zero/delta is fabricated. */
		a: number | null;
		b: number | null;
		delta: number | null;
		invert?: boolean;
		polarity?: MetricPolarity;
		unit?: string;
		primary?: boolean;
		/** Additive discriminator for synthetic rows; user metrics omit it. */
		origin?: "infrastructure";
	}[];
	goldenAB: {
		measure: string;
		a: number;
		b: number;
		delta: number;
		invert?: boolean;
	}[];
	checkDiffs?: {
		name: string;
		statusA: CheckStatus | null;
		statusB: CheckStatus | null;
		changed: boolean;
		detailsA?: unknown;
		detailsB?: unknown;
	}[];
	itemDiff: {
		removed: number;
		added: number;
		moved: number;
		unchanged: number;
		valueLabel?: string;
		identityContent?: ContentDescriptor;
		clusterContent?: ContentDescriptor;
		rows: {
			name: string;
			change: "added" | "removed" | "moved";
			a: string | null;
			b: string | null;
		}[];
	};
	stepDiffs: {
		stepId: string;
		deltaIn: number;
		deltaOut: number;
		changed: boolean;
	}[];
	resultDiffCount: number;
};

/* ---------- Dataset / Overview / Config ---------- */
export type DatasetSummary = {
	ref: string;
	label: string;
	note?: string;
	type: "dataset" | "run result";
	runs: number;
	probes: number;
	lastUsed: string;
	sourceProbeId?: string;
};
export type DatasetDetail = DatasetSummary & {
	inputSchema?: unknown;
	preview: {
		exists: boolean;
		json?: unknown;
		structure?: { items: number; fields: string[]; source: string };
	};
	runsUsing: {
		runId: string;
		probeId: string;
		status: RunStatus;
		pipelineRunId?: string | null;
		pipelineId?: string | null;
		itemKey?: string | null;
		suspension?: RunSuspensionView | null;
	}[];
};
export type OverviewData = {
	attention: { regressions: number; staleReports: number; errorProbes: number };
	probes: ProbeSummary[];
	runs: Paginated<RunSummary>;
	datasets: { items: DatasetSummary[]; total: number };
};
export type RunConfigOptions = {
	datasetRef: string;
	kind: RunKind;
	smokeLimit?: number;
	modelOverride?: string;
	concurrency?: "max" | "safe" | "sequential" | `manual:${number}`;
	retry: "standard" | "aggressive" | "none";
	matrixId?: string;
	variant?: Variant;
	force?: boolean;
	smokeGate: {
		satisfied: boolean;
		latestSmoke?: { status: RunStatus; probeHash: string; at: string };
	};
	/** Owner decision §8.5: acceptance is a separate record, not only the
	 *  ui_smoke_accepted event. Real state: 0 records → accepted=false. */
	ownerAcceptance: {
		accepted: boolean;
		record?: {
			reviewer: string;
			acceptedAt: string;
			rationale: string;
			smokeRunId: string;
		} | null;
	};
};
export type MatrixConfigOptions = {
	datasetRef: string;
	repeats: number;
	/** Parallel-reps pool size K (owner @101): integer 1..10; absent/1 =
	 *  sequential. Historical field; new runs are governed by aqven.config.ts. */
	parallelReps?: number;
	concurrency?: RunConfigOptions["concurrency"];
	retry: RunConfigOptions["retry"];
	modelOverride?: string;
	variantOverrides?: Variant;
	matrixIdPreview: string;
	ownerAcceptance: RunConfigOptions["ownerAcceptance"];
};
export type AcceptanceRecordView = {
	reviewer: string;
	acceptedAt: string;
	rationale: string;
	smokeRunId: string;
};
export type AcceptanceView = {
	probeId: string;
	probeHash: string;
	datasetRef: string;
	accepted: boolean;
	record: AcceptanceRecordView | null;
	latestSmoke: { runId: string; status: string; startedAt: string } | null;
};
export type AcceptSmokeInput = {
	dataset?: string;
	smokeRunId?: string;
	reviewer: string;
	rationale: string;
};
export type RunControlStatus = {
	runId: string;
	probeId: string;
	status: string;
	startedAt: string;
	matrixId: string | null;
	pipelineRunId?: string | null;
	ownership: "ui" | "external";
	alive: boolean;
	pid: number | null;
	orphan: boolean;
	jobId?: string;
	phase?: OrchestratorJobPhase;
	crashCount?: number;
};
export type LaunchResult = {
	launchId: string;
	pid: number;
	runId: string | null;
	matrixIdPreview?: string;
};
export type RunActionName = "stop" | "resume" | "replay" | "pause" | "unpause";

/* ---------- First-Class Pipelines & HITL Campaigns ---------- */
export type PipelineGraphNodeDto = {
	id: string;
	kind: PipelineNodeKind;
	label: string;
	probeId?: string;
	pipelineId?: string;
	parentPipelineStageId?: string;
	branchGroup?: string;
	branchKey?: string;
	conditional?: boolean;
	onCheckFail?: StageCheckPolicy;
	barrierMode?: PipelineBarrierMode;
	onErrors?: PipelineBarrierErrorPolicy;
	dependsOn: string[];
	checks?: {
		name: string;
		desc?: string;
		rule?: string;
		threshold?: string;
	}[];
	metrics?: MetricContract[];
};

export type PipelineGraphEdgeDto = {
	from: string;
	to: string;
	conditional?: boolean;
};

export type PipelineGraphDto = {
	nodes: PipelineGraphNodeDto[];
	edges: PipelineGraphEdgeDto[];
};

export type PipelineRunListItem = {
	id: string;
	shortId: string;
	pipelineId: string;
	pipelineHash: string;
	kind: RunKind;
	status: PipelineRunStatus;
	datasetRef: string;
	datasetLabel: string;
	mode: PipelineExecutionMode;
	onCheckFail: StageCheckPolicy;
	itemsTotal: number;
	counts: {
		done: number;
		suspended: number;
		waitingBatch?: number;
		waitingBarrier?: number;
		error: number;
		blocked: number;
		aborted: number;
		running: number;
	};
	costUsd: number;
	durationMs: number;
	startedAt: string;
	finishedAt: string | null;
};

export type PipelineSummary = {
	id: string;
	name: string;
	version: string;
	description: string;
	stageCount: number;
	mode: PipelineExecutionMode;
	onCheckFail: StageCheckPolicy;
	graph: PipelineGraphDto;
	runsTotal: number;
	runsOk?: number;
	latestRun: PipelineRunListItem | null;
};

export type PipelineValidationItem = {
	code: string;
	message: string;
	stageId?: string;
	path?: string;
};

export type PipelineValidation = {
	issues: PipelineValidationItem[];
	warnings: PipelineValidationItem[];
};

export type PipelineDetail = PipelineSummary & {
	hash: string;
	runs: PipelineRunListItem[];
	checks?: PipelineGraphNodeDto["checks"];
	metrics?: MetricContract[];
	/** Definition validation — additive: present ONLY when the pipeline has issues/warnings. */
	validation?: PipelineValidation;
};

export type PipelineStageMetricRollup = {
	name: string;
	label: string;
	unit?: string;
	polarity?: MetricPolarity;
	primary?: boolean;
	target?: number | MetricTarget;
	count: number;
	min: number;
	p50: number;
	mean: number;
	max: number;
	minItem?: { itemKey: string; runId: string };
	maxItem?: { itemKey: string; runId: string };
};

export type PipelineStageCheckRollup = {
	name: string;
	desc?: string;
	passed: number;
	failed: number;
	skipped: number;
	total: number;
	failedItems: { itemKey: string; runId: string; message?: string }[];
};

export type PipelineStageRollup = {
	stageId: string;
	label: string;
	kind: PipelineNodeKind;
	probeId?: string;
	counts: {
		done: number;
		suspended: number;
		waitingBatch?: number;
		waitingBarrier?: number;
		blocked: number;
		skipped: number;
		error: number;
		running: number;
	};
	durationMs: { min: number; p50: number; mean: number; max: number } | null;
	costUsd: number;
	tokensIn: number;
	tokensOut: number;
	headlineMetric: PipelineStageMetricRollup | null;
	metrics: PipelineStageMetricRollup[];
	checks: PipelineStageCheckRollup[];
};

export type PipelineHitlGroup = {
	stageId: string;
	probeId?: string;
	reasonCode: string;
	reason: string;
	count: number;
	availableActions: string[];
	sampleItems: {
		itemKey: string;
		itemLabel: string;
		runId: string;
		suspendData?: unknown;
	}[];
};

export type PipelineItemRow = {
	itemKey: string;
	itemLabel: string;
	runId: string;
	shortRunId: string;
	status: RunStatus;
	currentStageId: string | null;
	currentStageStatus: PipelineStageStatus | null;
	stagesCompleted: number;
	stagesTotal: number;
	costUsd: number;
	durationMs: number;
	error: string | null;
	suspension: RunSuspensionView | null;
	stageHeadlines: Record<string, { label: string; value: number | null }>;
};

export type PipelineRunDetail = PipelineRunListItem & {
	pipelineName: string;
	livePipelineHash?: string | null;
	hashMismatch?: boolean;
	graph: PipelineGraphDto;
	stages: PipelineStageRollup[];
	hitlGroups: PipelineHitlGroup[];
	batches?: BatchJobSummary[];
	orchestratorJob?: OrchestratorJobSummary | null;
	alerts?: ControllerAlertItem[];
	items: PipelineItemRow[];
};

export type PipelineRetryRequest = {
	stageId?: string;
	itemKeys?: string[];
	forceDanger?: boolean;
	modelOverride?: string;
	probesDir?: string;
	pipelinesDir?: string;
	/** Enqueue the checkpoint_retry Worker Pod and return immediately without blocking on execution. */
	async?: boolean;
};

export type PipelineAcceptanceRecordView = {
	reviewer: string;
	acceptedAt: string;
	rationale: string;
	smokePipelineRunId: string;
};

export type PipelineAcceptanceView = {
	pipelineId: string;
	pipelineHash: string;
	datasetRef: string;
	accepted: boolean;
	record: PipelineAcceptanceRecordView | null;
	latestSmoke: {
		pipelineRunId: string;
		status: PipelineRunStatus;
		startedAt: string;
		itemsTotal: number;
		costUsd: number;
	} | null;
	datasetItemsTotal?: number | null;
};

export type AcceptPipelineSmokeInput = {
	dataset?: string;
	smokePipelineRunId?: string;
	reviewer: string;
	rationale: string;
};

export type PipelineBatchLaunchMode = "none" | "attached" | "detach";

export type PipelineLaunchRequest = {
	dataset: string;
	kind: RunKind;
	limit?: number;
	only?: string[];
	batchMode?: PipelineBatchLaunchMode;
	confirmBatch?: boolean;
	mode?: PipelineExecutionMode;
	onCheckFail?: StageCheckPolicy;
	modelOverride?: string;
	policy?: { concurrency?: string; retry?: string };
	force?: boolean;
};

export type PipelineLaunchResult = {
	jobId: string;
	pipelineRunId: string | null;
	batchMode: PipelineBatchLaunchMode;
};

export type PipelineStopRequest = {
	cancelActiveBatches?: boolean;
};

export type PipelineStopResult = {
	pipelineRunId: string;
	status: PipelineRunStatus;
	cancelledJobs: number;
	cancelledBatches: number;
	abortedRuns: number;
};

export type EvaluationRecomputeResult = {
	scope: "run" | "probe" | "pipeline_run";
	id: string;
	recomputedRuns: number;
	recomputedStages: number;
	promotedRuns: number;
	computedAt: string;
};

export type PipelineRetryResult = {
	pipelineRunId: string;
	pipelineId: string;
	matchedCount: number;
	status: PipelineRunStatus;
	retriedRunIds: string[];
	jobId?: string | null;
};

export type HitlResumeRequest = {
	action?: string;
	resumeData?: unknown;
	stageId?: string;
	reasonCode?: string;
	itemKeys?: string[];
	probesDir?: string;
	pipelinesDir?: string;
};

export type HitlResumeResult = {
	matchedCount: number;
	status: string;
	resumedRunIds: string[];
};

export type HitlNotificationItem = {
	runId: string;
	shortRunId: string;
	probeId: string;
	pipelineRunId: string | null;
	shortPipelineRunId: string | null;
	pipelineId: string | null;
	itemKey: string | null;
	itemLabel: string | null;
	datasetRef: string;
	stageId: string | null;
	reasonCode: string | null;
	reason: string;
	availableActions: string[];
	suspendData?: unknown;
	suspendedAt: string;
};

export type HitlNotificationsSummary = {
	totalPending: number;
	items: HitlNotificationItem[];
};

/* ---------- Asynchronous Provider Batch Inference ---------- */

export type BatchJobSummary = {
	batchJobId: string;
	shortBatchJobId: string;
	pipelineRunId: string;
	shortPipelineRunId: string;
	pipelineId: string;
	stageId: string;
	waveIndex: number;
	transportId: string;
	externalBatchId: string | null;
	endpoint: string;
	modelRequested: string;
	batchModelId: string;
	providerPin: string | null;
	status: BatchJobStatus;
	totalRequests: number;
	completedRequests: number;
	failedRequests: number;
	mediaItemsCount: number;
	payloadBytes: number;
	estimatedCostUsd: number | null;
	actualCostUsd: number | null;
	error: string | null;
	/** True when this terminal failed/cancelled/expired batch has not yet been superseded by an active or completed replacement batch. */
	canRetry?: boolean;
	/** Configured candidate batch provider pins for this model from aqven.config.ts (if any). */
	candidateProviders?: string[];
	createdAt: string;
	submittedAt: string | null;
	lastPolledAt: string | null;
	completedAt: string | null;
	expiresAt: string | null;
};

export type BatchCancelRequest = {
	/**
	 * Switch unfinished items of the cancelled batch onto the live sync LlmQueue
	 * and schedule a background batch_sync Worker Pod immediately.
	 * Defaults to `true` automatically when the batch's route is disabled (`enabled: false`) in `aqven.config.ts`.
	 */
	fallbackToSync?: boolean;
};

export type BatchRetryRequest = {
	/** Explicit upstream provider pin override (pass null or "" for unpinned auto-routing). */
	providerPin?: string | null;
	/** Optional explicit transport ID from batch.transports. */
	transportId?: string;
	/** Quarantine this failed batch wave to the real-time sync LlmQueue instead of submitting a new remote batch. */
	fallbackToSync?: boolean;
	/** Resume waiting pipeline items immediately when fallbackToSync is true (default: true). */
	resumeWaitingPipelines?: boolean;
};

export type BatchRetryResult = {
	originalBatchJobId: string;
	mode: "resubmitted_batch" | "fallback_sync";
	newBatchJob: BatchJobSummary | null;
	resumedPipelineRunIds: string[];
	jobId?: string | null;
};

export type BatchNotificationsSummary = {
	totalActive: number;
	items: BatchJobSummary[];
};

export type BatchSyncRequest = {
	pipelineRunId?: string;
	batchJobId?: string;
	resumeWaitingPipelines?: boolean;
};

export type BatchSyncResult = {
	polledBatches: number;
	completedBatches: number;
	failedBatches: number;
	resumedPipelineRunIds: string[];
	batches: BatchJobSummary[];
};

export type PipelineStageMediaFieldReport = {
	path: string;
	mediaType: string;
	source: "uri" | "path" | "base64" | "inline" | "object";
	supportedInBatch: boolean;
	requiresMediaStager: boolean;
	reason?: string;
};

export type PipelineStageBatchReadiness = {
	stageId: string;
	probeId?: string;
	mode: BatchStageMode;
	transportId: string | null;
	models: string[];
	hasTools: boolean;
	mediaFields: PipelineStageMediaFieldReport[];
	issues: {
		severity: "error" | "warning";
		code: string;
		message: string;
	}[];
};

export type PipelineBatchReadinessReport = {
	pipelineId: string;
	ready: boolean;
	batchConfigured: boolean;
	defaultTransportId: string | null;
	stages: PipelineStageBatchReadiness[];
	issues: {
		stageId?: string;
		severity: "error" | "warning";
		code: string;
		message: string;
	}[];
};

/* ---------- Runtime Live Pulse Watermark (/api/pulse) ---------- */
export type ApiPulseSnapshot = {
	ok: true;
	/** SQLite PRAGMA data_version watermark (increments on every external COMMIT). */
	dataVersion: number;
	/** Monotonic domain stamps — clients invalidate only domains whose stamp changed. */
	stamps: {
		runs: string;
		pipelines: string;
		batches: string;
		hitl: string;
		reports: string;
		definitions: string;
		controller?: string;
		incidents?: string;
	};
	/** Active in-flight counts for header live badge & adaptive poll cadence. */
	active: {
		runningRuns: number;
		runningPipelines: number;
		waitingBatchPipelines: number;
		activeBatches: number;
		suspendedHitl: number;
		criticalAlerts?: number;
		warningAlerts?: number;
		controllerHealth?: ControllerHealthState;
	};
	serverTime: string;
};

/* ---------- Unified Control Plane (v0.3.0+ aqven controller) ---------- */

export type ControllerAlertActionKind =
	| "sync_batches"
	| "retry_failed_batches"
	| "fallback_batches_to_sync"
	| "recover_stuck_batches"
	| "retry_pipeline"
	| "unpause_job"
	| "restart_job_now"
	| "cancel_job"
	| "start_controller";

export type ControllerAlertAction = {
	kind: ControllerAlertActionKind;
	label: string;
	endpoint: string;
	method: "POST";
	body?: Record<string, unknown>;
};

export type ControllerAlertItem = {
	incidentKey: string;
	code: ControllerAlertCode | (string & {});
	severity: ControllerAlertSeverity;
	status?: ControllerAlertStatus;
	targetType: ControllerAlertTargetType;
	targetId: string;
	pipelineRunId?: string | null;
	runId?: string | null;
	jobId?: string | null;
	batchJobId?: string | null;
	summary: string;
	autoHealingAction?: string | null;
	suggestedAction?: string | null;
	primaryAction?: ControllerAlertAction | null;
	occurrences: number;
	detectedAt: string;
	lastTransitionAt?: string;
	updatedAt: string;
	resolvedAt?: string | null;
};

export type PipelineBatchRecoverRequest = {
	mode?: "retry_batch" | "fallback_sync";
	providerPin?: string | null;
	includeStuckSubmitting?: boolean;
};

export type PipelineBatchRecoverResult = {
	pipelineRunId: string;
	mode: "retry_batch" | "fallback_sync";
	recoveredSubmittingCount: number;
	retriedBatchCount: number;
	resubmittedBatchJobIds: string[];
	jobId?: string | null;
};

export type LlmRouteLiveStats = {
	key: string;
	strategy: "auto" | "max" | "fixed";
	inFlight: number;
	capacity: number;
	maxCapacity: number;
	queued: number;
	state: LlmRouteState;
	cooldownRemainingMs: number;
	windowRemaining?: number;
};

export type ControllerHealthSummary = {
	ok: true;
	healthState?: ControllerHealthState;
	controllerId: string;
	epoch: number;
	pid: number;
	transport?: ControllerTransport;
	endpoint?: string;
	workspaceRoot: string;
	dbUrl: string;
	codeGeneration: number;
	activeWorkers: number;
	activeJobs: number;
	startedAt: string;
	uptimeMs: number;
	llmRoutes?: LlmRouteLiveStats[];
	alerts?: ControllerAlertItem[];
};

export type ControllerStatusView =
	| (ControllerHealthSummary & { running?: true })
	| {
			ok: false;
			running: boolean;
			healthState?: ControllerHealthState;
			staleInfoFile?: boolean;
			lastKnownEpoch?: number | null;
			lastKnownControllerId?: string | null;
			alerts?: ControllerAlertItem[];
	  };

export type ControllerLogEntry = {
	eventId: number;
	controllerId: string;
	epoch: number;
	level: ControllerLogLevel;
	component: ControllerLogComponent;
	action: string;
	message: string;
	fingerprint?: string | null;
	repeatCount?: number;
	lastSeenAt?: string | null;
	jobId: string | null;
	runId: string | null;
	pipelineRunId: string | null;
	workerPid: number | null;
	details: Record<string, unknown> | null;
	createdAt: string;
};

export type ControllerLogsQuery = {
	level?: ControllerLogLevel[];
	component?: ControllerLogComponent[];
	epoch?: number;
	jobId?: string;
	runId?: string;
	pipelineRunId?: string;
	q?: string;
	limit?: number;
	offset?: number;
};

export type ControllerLogsResponse = {
	items: ControllerLogEntry[];
	total: number;
	filteredTotal: number;
	limit: number;
	offset: number;
	epochs: number[];
	countsByLevel: Record<string, number>;
	countsByComponent: Record<string, number>;
	logFileTail?: string[];
};

export type ControllerReconcileCheckResult = {
	ok: boolean;
	healthState?: ControllerHealthState;
	checkedAt: string;
	controllerId: string;
	epoch: number;
	pid: number;
	codeGeneration: number;
	activeJobsChecked: number;
	activeWorkersAlive: number;
	pendingBatchWork: boolean;
	activeRunsCount: number;
	orphanedRunsCount: number;
	llmRoutesCount: number;
	eventId: number | null;
	alerts?: ControllerAlertItem[];
};

export type OrchestratorJobSummary = {
	jobId: string;
	parentJobId: string | null;
	kind: OrchestratorJobKind;
	desiredState: OrchestratorDesiredState;
	targetId: string;
	expectedHash: string | null;
	lockKey?: string | null;
	attemptSeq?: number;
	specGeneration?: number;
	observedGeneration?: number;
	phase: OrchestratorJobPhase;
	runId: string | null;
	matrixId: string | null;
	pipelineRunId: string | null;
	itemKey: string | null;
	stageId: string | null;
	workerPid: number | null;
	workerGeneration: number;
	heartbeatAt?: string | null;
	lastProgressAt?: string | null;
	spawnedAt?: string | null;
	crashCount: number;
	maxCrashes: number;
	nextRetryAt: string | null;
	error: string | null;
	createdAt: string;
	updatedAt: string;
	startedAt: string | null;
	finishedAt: string | null;
};

export type ControllerLifecycleAction = "start" | "stop" | "restart";

export type ControllerLifecycleResult = {
	action: ControllerLifecycleAction;
	running: boolean;
	pid: number | null;
	epoch: number | null;
	status: ControllerStatusView;
};

export type OrchestratorJobDesiredStateRequest = {
	desiredState: OrchestratorDesiredState;
};

export type OrchestratorJobDesiredStateResult = {
	jobId: string;
	desiredState: OrchestratorDesiredState;
	updatedJobIds: string[];
};

export type PipelineExportMediaFile = {
	id?: string;
	mediaType: string;
	file: string;
	bytes: number;
};

export type PipelineExportItemEntry = {
	itemKey: string;
	itemLabel: string;
	runId: string;
	status: RunStatus;
	finishedAt: string | null;
	file: string;
	bytes: number;
	sha256: string;
	mediaFiles?: PipelineExportMediaFile[];
};

export type PipelineExportSkippedItem = {
	itemKey: string;
	itemLabel: string;
	runId: string;
	status: RunStatus;
	stageId: string | null;
	error: string | null;
};

export type PipelineExportCounts = {
	totalItems: number;
	exportedItems: number;
	skippedItems: number;
	mediaFilesCopied: number;
	totalJsonBytes: number;
	totalMediaBytes: number;
};

export type PipelineExportManifest = {
	schemaVersion: 1;
	exportedAt: string;
	pipelineRunId: string;
	pipelineId: string;
	pipelineHash: string;
	datasetRef: string;
	status: PipelineRunStatus;
	includeMedia: boolean;
	counts: PipelineExportCounts;
	items: PipelineExportItemEntry[];
	skippedItems: PipelineExportSkippedItem[];
};

export type PipelineExportSummary = {
	pipelineRunId: string;
	pipelineId: string;
	pipelineHash: string;
	datasetRef: string;
	status: PipelineRunStatus;
	outputDir: string;
	manifestPath: string;
	includeMedia: boolean;
	counts: PipelineExportCounts;
};
