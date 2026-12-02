/**
 * Shared API/DTO contracts — единый источник типов для бэкенда (runtime endpoint-ы)
 * и фронтенда (packages/studio). Mock-слой studio реализует эти типы; реальные
 * JSON-эндпоинты runtime будут возвращать их же. Enum-домены — @aqven/db/enums.
 * Источник: docs/ui-review/component-architecture.md §3 (24.11.2026).
 */
import type {
	AttemptStatus,
	CheckStatus,
	GoldenSetStatus,
	NoteKind,
	PartitionErrorCode,
	PartitionReportStatus,
	RunKind,
	RunStatus,
	StabilityReportState,
	StepStatus,
	Verdict,
} from "@aqven/db/enums";

/* ---------- общие value-объекты ---------- */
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
export type MetricValue = {
	name: string;
	value: number | Record<string, number | string>;
};
export type FieldRule = {
	field: string;
	type: string;
	threshold: number;
	rule: string;
	method: string;
	features?: { name: string; threshold: number }[];
};
/** Owner decision §8.3 (24.11): the runtime model is a SINGLE partition spec
 *  (0…1), not an array; clusterBy is one field. entityField/entityDisplay/
 *  clusterDisplay were runtime conventions, not declaration — removed. */
export type PartitionSpec = {
	of: string;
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
	datasets: { ref: string; label: string }[];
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
	pipeline: StepContract[];
	/** Single partition spec (0…1) — owner decision §8.3. */
	partition: PartitionSpec | null;
	checks: CheckContract[];
	golden: GoldenBinding;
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
	datasetLabel: string;
	matrixId: string | null;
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
	notes: { kind: NoteKind; text: string; at: string }[];
	events: { at: string; text: string }[];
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
export type GoldenBinding = {
	bound: boolean;
	kind: "file" | "set";
	target?: string;
	status?: GoldenSetStatus;
	asOf?: string;
	itemsCount?: number;
	fileAvailable?: boolean;
	items?: GoldenItem[];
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
	kind: string;
	group: string;
	matched?: boolean;
};
export type GoldenSetVersion = {
	version: number;
	status: GoldenSetStatus;
	itemsCount: number;
};
export type GoldenSetItem = {
	text: string;
	/** Source verdict from the review pipeline; «unreviewed» when the item
	 *  has no source verdict row — honest raw state, never a fabricated keep
	 *  (unknown values render as a neutral badge, owner rule 2026-11-21). */
	verdict: Verdict | "unreviewed";
	rationale: string;
	sourceRunId: string;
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
	totals: {
		golden: number;
		matched: number;
		missing: number;
		runItems: number;
		runOnlyClusters: number;
		runOnlyLinked: number;
	};
	fields: {
		field: string;
		type: string;
		threshold: number;
		passed: number;
		total: number;
		missing: number;
		missingGoldenIds: string[];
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
	kind: "blind" | "flaky";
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
	matchingRules: { identity: string; comparison: string; gates: FieldRule[] };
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
			state: "stable" | "flaky";
			present: number;
			cells: {
				rep: number;
				value: string | null;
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
		/** Additive discriminator for synthetic rows; user metrics omit it. */
		origin?: "infrastructure";
	}[];
	goldenAB: { measure: string; a: number; b: number; delta: number }[];
	itemDiff: {
		removed: number;
		added: number;
		moved: number;
		unchanged: number;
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
	type: "dataset" | "run result";
	runs: number;
	probes: number;
	lastUsed: string;
	sourceProbeId?: string;
};
export type DatasetDetail = DatasetSummary & {
	preview: {
		exists: boolean;
		json?: unknown;
		structure?: { items: number; fields: string[]; source: string };
	};
	runsUsing: { runId: string; probeId: string; status: RunStatus }[];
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
	concurrency: "max" | "safe" | "sequential" | `manual:${number}`;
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
	 *  sequential. Sent to the API only when >1 (byte-identical old bodies). */
	parallelReps?: number;
	concurrency: RunConfigOptions["concurrency"];
	retry: RunConfigOptions["retry"];
	modelOverride?: string;
	variantOverrides?: Variant;
	matrixIdPreview: string;
	ownerAcceptance: RunConfigOptions["ownerAcceptance"];
};
