import type {
	NoteKind,
	RunKind,
	RunStatus,
	StepStatus,
	Verdict,
} from "@aqven/db/enums";
/**
 * Studio mock fixtures — BASE SNAPSHOT = 100% REAL DATA (owner decision §8.1,
 * data-reconciliation.md 24.11.2026).
 *
 * Source: `.aqven/platform.db` READ-ONLY extraction via
 * `packages/studio/scripts/extract-real-data.mjs` → real-data.json (structured)
 * + real-blobs.json (large journal texts, lazy-loaded by data-access).
 * Re-run the extractor to refresh; nothing here is invented for the base view.
 *
 * Real: all 311 runs (173 zone.clean-dedup = 139 done / 29 error / 4 aborted /
 * 1 orphan running), matrices -231835 (10 runs) & -232109 (2 done + 1 running),
 * run_golden reports (a1a74ab5 / 61751aa0 / 90c620f2 — 65/68 is the persisted
 * truth, §8.11), 25 definition hashes (v2–v7), 7 dataset refs, the 68-item
 * golden file, the real journal golden set (example-classify-golden, 5 items).
 *
 * RECONSTRUCTION (marked): only scenario variants (running/error/stale-reasons/
 * no-data/guard) and lightweight views where the journal holds no data (e.g.
 * step io of non-showcase runs is not extracted; errorRate is vacuumuous for
 * non-batch probes → «n/a», §8.4). Derivations from real data (coverage rows
 * from itemAnalysis.cells, fieldsData from itemsByRun/memberships, compare
 * item-diff from the two persisted reports) are documented at their site.
 *
 * Rules: FULL arrays, no hardcoded truncation (Top-N is display-only);
 * enum vocabularies from @aqven/db/enums; types = @aqven/shared.
 * Display metadata (label/description/unit) is NOT fabricated — UI glossary
 * owns terms (§8.10); fields/metrics/checks render data-first by EN name.
 */
import type {
	Attempt,
	CheckContract,
	CheckResult,
	CompareResult,
	DatasetDetail,
	DatasetSummary,
	FieldRule,
	FieldScore,
	Freshness,
	GoldenBinding,
	GoldenItem,
	GoldenSetItem,
	GoldenSetVersion,
	IssueItem,
	KpiDescriptor,
	MatrixConfigOptions,
	MatrixRunRow,
	MetricValue,
	OverviewData,
	Paginated,
	PartitionReport,
	PartitionSpec,
	PresenceState,
	ProbeDefinition,
	ProbeDetail,
	ProbeSummary,
	ProbeVersion,
	RunConfigOptions,
	RunDetail,
	RunGoldenReport,
	RunHeadline,
	RunSummary,
	StabilityReport,
	Step,
	StepContract,
	Variant,
	VersionDiff,
	VersionDiffLine,
} from "@aqven/shared";
import type {
	CompareScenario,
	DatasetScenario,
	GoldenScenario,
	MatrixScenario,
	ProbeScenario,
	RunScenario,
} from "../lib/api";
import realJson from "./real-data.json";

/* ============================================================
   Typed view over the extracted real data
   ============================================================ */

/** Lazy large-text reference — data-access inflates it from real-blobs.json. */
export type BlobRef = { __blob: string };
const bref = (h: string | null | undefined): BlobRef | null =>
	h ? { __blob: h } : null;

type RealMetric = unknown;
interface RealRun {
	id: string;
	probeId: string;
	probeHash: string;
	kind: RunKind;
	status: RunStatus;
	datasetRef: string;
	matrixId: string | null;
	variant: Variant | null;
	modelRequested: string | null;
	policy: {
		concurrency: string;
		concurrencyLimit: number;
		maxRetries: number;
		retry: string;
	};
	stats: {
		attempts?: Record<string, number>;
		usage?: Record<string, number>;
	} | null;
	error: string | null;
	startedAt: string;
	finishedAt: string | null;
	inputHash: string;
	gitSha: string | null;
	attempts: { ok: number; total: number; retried: number; error: number };
	costUsd: number;
	tokensIn: number;
	tokensOut: number;
	metrics: Record<string, RealMetric>;
	checks: { name: string; status: "passed" | "failed"; details: unknown }[];
	headline: RunHeadline | null;
	coverage: { matched: number; total: number } | null;
}
interface RgPartition {
	status: string;
	universeSize: number;
	ari: number;
	f1: number;
	degenerate: boolean;
	runClusters: number;
	goldenClusters: number;
	meanEntityJaccard: number;
	minEntityJaccard: number;
	entities: {
		entityId: string;
		fields: Record<string, unknown>;
		jaccard: number;
		goldenOnlyNeighbors: string[];
		runOnlyNeighbors: string[];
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
}
interface RgReport {
	runId: string;
	probeId: string;
	goldenTarget: string;
	embeddingModel: string;
	totals: RunGoldenReport["totals"];
	fields: {
		field: string;
		type: string;
		threshold: number;
		passed: number;
		missing: number;
		missingGoldenIds: string[];
	}[];
	rows: {
		goldenId: string;
		goldenText: string;
		matched: boolean;
		candidateText: string | null;
		nearestScore: number | null;
		candidateRunOnlyIndex: number | null;
		goldenFields: Record<string, unknown>;
		candidateFields: Record<string, unknown> | null;
		fieldScores: FieldScore[];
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
	partition: RgPartition;
}
interface IaCell {
	runId: string;
	state: "present" | "absent";
	item?: { id: string; fields: Record<string, string> };
	best?: {
		score: number;
		item: { id: string; fields: Record<string, string> };
		/** Real per-field gate results of the nearest candidate (absent cells). */
		fieldScores?: {
			field: string;
			score: number;
			threshold: number;
			rule?: string;
			notApplicable?: boolean;
		}[];
	};
	fieldScores?: Record<string, number>;
}
interface IaEntry {
	id: string;
	text: string;
	kind: "blind" | "flaky";
	target?: { id: string; fields: Record<string, string>; source?: string };
	present: number;
	runs: number;
	cells: IaCell[];
	nearestScore?: number;
	problemField?: string;
	threshold?: number;
}
interface MatrixPayload {
	schemaVersion: number;
	report: {
		passAt1: number;
		passAtM: number;
		gap: number;
		itemsTotal: number;
		stableCount: number;
		flakyCount: number;
		neverCount: number;
		flaky: { id: string; text: string; present: number; runs: number }[];
		fieldStability: {
			field: string;
			type: string;
			mean: number;
			majorityAgreement?: number;
			goldenPassRate?: number | null;
			goldenMeanScore?: number | null;
		}[];
		fieldPresence: {
			field: string;
			type: string;
			threshold: number;
			present: number;
			runs: number;
			rate: number;
		}[];
		meanPairwiseSimilarity: number;
		identicalPairs: number;
		totalPairs: number;
		infra: {
			done: number;
			error: number;
			retries: number;
			errorAttempts: number;
			runawayAttempts: number;
			totalCost: number;
			durationMs: { min: number; max: number; avg: number };
		};
		partitionReport: {
			status: string;
			runIds: string[];
			universeSize: number;
			pairCount: number;
			ari: { mean: number; min: number; max: number };
			f1: { mean: number; min: number; max: number };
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
			entities: PartitionReport["entities"];
			memberships: PartitionReport["memberships"] | null;
			resolutions: PartitionReport["resolutions"];
			runs: {
				runId: string;
				itemCount: number;
				clusterCount: number;
				degenerate: boolean;
			}[];
		};
	};
	goldenReport: {
		items: { id: string; text: string; present: number; runs: number }[];
		allRunsRate: number;
		meanCoverage: number;
		minCoverage: number;
		maxCoverage: number;
	};
	itemsByRun: Record<string, { id: string; fields: Record<string, string> }[]>;
	goldenItems: { id: string; fields: Record<string, string>; source: string }[];
	itemAnalysis: IaEntry[];
	display: {
		embeddingModel: string;
		goldenBinding: { file: string };
		fieldDescriptions: Record<string, string>;
		fieldRules: Record<string, string>;
		fieldThresholds: Record<string, number>;
		itemSetup: { item: string; id: string };
		comparisonRule: string;
		customMatch: boolean;
	};
}
interface RealDefinition {
	hash: string;
	version: string;
	createdAt: string;
	changes: string;
	content: {
		id: string;
		version: number;
		description: string;
		graph: {
			id: string;
			nodes: { id: string; pattern: string; type: string }[];
		};
		inferences: {
			name: string;
			agent: { name: string; model: string; instructions: string };
			allowedSets: string[];
			input: unknown;
			output: unknown;
			prompt: { template: string };
			validators?: string[];
		}[];
		workflow: { input?: unknown };
	};
}
interface RealData {
	asOf: string;
	probeId: string;
	currentHash: string;
	runs: RealRun[];
	runDetails: Record<
		string,
		{
			steps: {
				id: string;
				type: string;
				name: string | null;
				status: string;
				startedAt: string;
				finishedAt: string | null;
				error: string | null;
				inputBlob: string | null;
				outputBlob: string | null;
			}[];
			attempts: {
				id: string;
				seq: number;
				stage: string;
				itemKey: string | null;
				stepRowId: string | null;
				agent: string;
				modelRequested: string;
				modelObserved: string | null;
				provider: string;
				status: string;
				finishReason: string;
				durationMs: number;
				startedAt: string;
				usage: {
					inputTokens: number;
					outputTokens: number;
					cachedInputTokens?: number;
					raw: { cost: number };
				};
				error: string | null;
				errorDetails: unknown;
				promptBlob: string | null;
				rawBlob: string | null;
				parsedBlob: string | null;
			}[];
			events: { at: string; type: string; payload: Record<string, unknown> }[];
			notes: { kind: NoteKind; text: string; at: string }[];
			files: string[];
			resultBlob: string | null;
			inputBlob: string | null;
		}
	>;
	runGolden: Record<
		string,
		{
			probeId: string;
			computedAt: string;
			fingerprint: string;
			report: RgReport;
		}
	>;
	matrices: Record<
		string,
		{ computedAt: string; fingerprint: string; payload: MatrixPayload }
	>;
	definitionsByProbe: Record<string, RealDefinition[]>;
	otherProbeDefs: Record<
		string,
		{
			hash: string;
			version: string;
			createdAt: string;
			content: RealDefinition["content"];
		}
	>;
	goldenSet: {
		sets: {
			golden_id: string;
			name: string;
			version: number;
			status: "draft" | "approved";
			created_at: string;
		}[];
		items: {
			golden_id: string;
			item_key: string;
			payload: Record<string, unknown>;
			source_verdict_id: string | null;
		}[];
		verdicts: {
			verdict_id: string;
			target_key: string;
			verdict: Verdict;
			rationale: string | null;
			run_id: string | null;
		}[];
	};
	datasets: {
		ref: string;
		runs: number;
		probes: number;
		lastUsed: string;
		probeIds: string;
	}[];
	datasetPreviews: Record<
		string,
		{
			exists: boolean;
			bytes?: number;
			structure?: { items: number | null; fields: string[]; source: string };
			jsonBlob?: string | null;
		}
	>;
	probeStats: Record<
		string,
		{
			runs: number;
			done: number;
			error: number;
			aborted: number;
			running: number;
			evaluating: number;
			costLatest12Done: number;
			versions: number;
			latestRun: { id: string; status: RunStatus; startedAt: string } | null;
		}
	>;
	probeSchemas: { input: unknown; output: unknown };
	compareDerived: { resultDiffCount: number };
	matrixSteps: Record<string, { id: string; status: string }[]>;
	stepSchemas: Record<string, { input: unknown; output: unknown }>;
	stepsMeta: Record<
		string,
		{
			id: string;
			type: string;
			status: string;
			startedAt: string;
			finishedAt: string | null;
		}[]
	>;
	eventsByRun: Record<
		string,
		{ at: string; type: string; payload: Record<string, unknown> }[]
	>;
	notesByRun: Record<string, { kind: NoteKind; text: string; at: string }[]>;
	smokeGate: {
		id: string;
		status: RunStatus;
		at: string;
		probeHash: string;
	} | null;
	goldenFile: {
		$schema: string;
		asOf: string;
		status: string;
		objectId: string;
		items: { name: string; kind: string; group?: string }[];
	};
}

export const REAL = realJson as unknown as RealData;

/* ============================================================
   Real constants
   ============================================================ */

export const PROBE_ID = "zone.clean-dedup";
export const PROBE_HASH = REAL.currentHash.slice(0, 8); // 4d8e568c (current)
/** Real previous hash (guard scenario) — the invented 9a1c02f7 is gone. */
export const PROBE_HASH_PREV = REAL.definitionsByProbe[PROBE_ID]
	.at(-2)!
	.hash.slice(0, 8);
export const MODEL = "deepseek/deepseek-v4.1-flash-1017"; // real model_requested (provider prefix)
export const EMBEDDER =
	REAL.runGolden["a1a74ab5-0a79-4e09-9534-d6ec922f888e"].report.embeddingModel;
export const RUN_A_ID = "a1a74ab5-0a79-4e09-9534-d6ec922f888e";
export const RUN_B_ID = "61751aa0-c5c4-403a-a870-eb80fd745928";
export const MATRIX_ID_10 = "stab-zone.clean-dedup-2026-11-231835";
export const MATRIX_ID_3 = "stab-zone.clean-dedup-2026-11-232109";
/** no-golden honesty scenario (owner @106): zone.extract-batched has a stability
 *  spec but NO golden binding, and no live stability matrix exists for it. This
 *  id is a MARKED RECONSTRUCTION (see buildNoGoldenReport) — real zone names from
 *  the real smoke run 99b97091, reps 2–3 marked perturbations. */
export const MATRIX_ID_NOGOLDEN = "stab-zone.extract-batched-no-golden";
export const NOGOLDEN_PROBE = "zone.extract-batched";
export const DATASET_REF =
	".aqven/runs/zone.extract-batched/e8e76184-c69f-49a7-b856-b479f0301c59.result.json";
export const GOLDEN_FILE =
	"example/datasets/golden/zone-clean-dedup-golden.json";
export const GOLDEN_TARGET = GOLDEN_FILE;
export const PARTITION_METHOD =
	"label-free grouping agreement: ARI (Hubert–Arabie, chance-corrected) + pairwise co-membership F1; cluster names ignored";

/** All reports are STALE now: probe folder source changed 24.11 11:25, after
 *  computation 10:22/10:25 (data-reconciliation §0.2). The backend does not
 *  expose staleReasons yet (gap #9) — this reason is the documented fact. */
const STALE_REASON =
	"probe source changed after computation (probe folder updated 24.11 11:25)";

/* ============================================================
   Helpers
   ============================================================ */

const round4 = (v: number): number => Math.round(v * 10000) / 10000;
const clamp = (v: number, lo: number, hi: number): number =>
	Math.min(hi, Math.max(lo, v));
const usd = (v: number): string => `$${v.toFixed(4)}`;
const secs = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;
const msBetween = (a: string, b: string | null): number =>
	b ? Date.parse(b) - Date.parse(a) : 0;

/** Full pagination over the COMPLETE array — no caps (owner rule 2026-11-23). */
export function paginate<T>(items: T[], page = 1, perPage = 10): Paginated<T> {
	const total = items.length;
	const size = Math.max(1, Math.floor(perPage));
	const pages = Math.max(1, Math.ceil(total / size));
	const p = clamp(Math.floor(page), 1, pages);
	const start = (p - 1) * size;
	return {
		items: items.slice(start, start + size),
		total,
		page: p,
		perPage: size,
	};
}

/** Small LCG — ONLY for marked scenario reconstructions, never base data. */
function lcg(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (s * 1664525 + 1013904223) >>> 0;
		return s / 0x100000000;
	};
}
export function idFromSeed(seed: string): string {
	let h = 2166136261;
	for (let i = 0; i < seed.length; i++) {
		h ^= seed.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	const rnd = lcg(h);
	const hex = (n: number): string =>
		Array.from({ length: n }, () => Math.floor(rnd() * 16).toString(16)).join(
			"",
		);
	return `${hex(8)}-${hex(4)}-4${hex(3)}-8${hex(3)}-${hex(12)}`;
}

/* ============================================================
   Datasets — the REAL 7 catalog entries (DISTINCT runs.dataset_ref)
   ============================================================ */

/** Human label/source derived from the real path/structure (not persisted). */
export function datasetMeta(ref: string): { label: string; note: string } {
	const known: Record<string, { label: string; note: string }> = {
		[DATASET_REF]: {
			label: "Sanatorium Victoria",
			note: "output of zone.extract-batched",
		},
		"datasets/sanatoriy-viktoriya/dataset.json": {
			label: "Sanatorium Victoria",
			note: "source dataset",
		},
		"example/datasets/image-classification-full.json": {
			label: "Image classification (full)",
			note: "example dataset",
		},
		"example/datasets/service-catalog-full.json": {
			label: "Service catalog (full)",
			note: "example dataset",
		},
		"example/datasets/service-catalog-smoke.json": {
			label: "Service catalog (smoke)",
			note: "example dataset",
		},
		"results/sanatoriy-viktoriya/clean-dedup-smoke/input-v3.json": {
			label: "Clean-dedup smoke input v3",
			note: "Sanatorium Victoria",
		},
	};
	if (known[ref]) return known[ref];
	const artifact = ref.match(/^\.aqven\/runs\/([^/]+)\//);
	if (artifact)
		return {
			label:
				ref
					.split("/")
					.pop()
					?.replace(/\.result\.json$/, "") ?? ref,
			note: `output of ${artifact[1]}`,
		};
	const file = ref.split("/").pop() ?? ref;
	return { label: file.replace(/\.[^.]+$/, ""), note: "source file" };
}

const datasetLabelOf = (ref: string): string => {
	const m = datasetMeta(ref);
	return `${m.label} · ${m.note}`;
};
export const DATASET_LABEL = datasetLabelOf(DATASET_REF);

/** REAL catalog: 7 refs, usage counts/lastUsed from the runs table. The golden
 *  file is a BINDING, not a dataset_ref — it is not in this list (§5.11). */
export const DATASETS: DatasetSummary[] = REAL.datasets.map((d) => ({
	ref: d.ref,
	label: datasetLabelOf(d.ref),
	type: d.ref.startsWith(".aqven/runs/") ? "run result" : "dataset",
	runs: d.runs,
	probes: d.probes,
	lastUsed: d.lastUsed,
	...(d.ref.startsWith(".aqven/runs/")
		? { sourceProbeId: d.ref.split("/")[2] }
		: {}),
}));

/** Dataset card fields for probe/run headers (R43/R46): name + source + ref. */
export function datasetCardForLabel(label: string): {
	name: string;
	source?: string;
	ref?: string;
} {
	const d = DATASETS.find((x) => x.label === label);
	if (d) {
		const m = datasetMeta(d.ref);
		return { name: m.label, source: m.note, ref: d.ref };
	}
	const split = label.split(" · ");
	return split.length > 1
		? { name: split[0], source: split.slice(1).join(" · ") }
		: { name: label };
}

/* ============================================================
   Golden — the REAL 68-item file; ids are the REAL report slugs
   ============================================================ */

const RG_A = REAL.runGolden[RUN_A_ID].report;
const RG_B = REAL.runGolden[RUN_B_ID].report;

/** goldenId = normalizeText(identity(fields)) slug from the persisted report
 *  (NOT g0…g67). Matched by goldenText — every file item appears in rows[68]. */
const slugByName = new Map(RG_A.rows.map((r) => [r.goldenText, r.goldenId]));
export const GOLDEN_ITEMS: GoldenItem[] = REAL.goldenFile.items.map((g) => ({
	id: slugByName.get(g.name) ?? g.name.toLowerCase(),
	name: g.name,
	kind: g.kind,
	group: g.group ?? "",
	/* matched is a PER-RUN property of the report, not of the binding (§7.1). */
}));

/** Real missing names of the latest run (a1a74ab5): the AND-gate failures. */
export const MISSING_GOLDEN_NAMES = RG_A.rows
	.filter((r) => !r.matched)
	.map((r) => r.goldenText);

export const GOLDEN_BINDING: GoldenBinding = {
	bound: true,
	kind: "file",
	target: GOLDEN_TARGET,
	status: "approved",
	asOf: REAL.goldenFile.asOf,
	itemsCount: REAL.goldenFile.items.length,
	fileAvailable: true,
	items: GOLDEN_ITEMS,
};

/* Golden-binding state variants (DATA scenarios; set = the REAL journal set). */
export type { GoldenScenario };

const REAL_SET = REAL.goldenSet.sets[0]; // example-classify-golden v1 approved
export const GOLDEN_BINDINGS: Record<GoldenScenario, GoldenBinding> = {
	"file-approved": GOLDEN_BINDING,
	"file-draft": { ...GOLDEN_BINDING, status: "draft" }, // scenario
	"no-binding": {
		bound: false,
		kind: "file",
		deriveStatus: "no_golden_binding",
	},
	"file-absent": {
		...GOLDEN_BINDING,
		fileAvailable: false,
		itemsCount: 0,
		items: [],
		deriveStatus: "no_result",
	},
	"file-empty": {
		...GOLDEN_BINDING,
		itemsCount: 0,
		items: [],
		deriveStatus: "no_golden_items",
	},
	"set-approved": {
		bound: true,
		kind: "set",
		target: `golden_set: ${REAL_SET.name}`,
		goldenId: REAL_SET.golden_id,
		status: REAL_SET.status,
		asOf: `v${REAL_SET.version}`,
		itemsCount: REAL.goldenSet.items.length,
	},
	"set-draft": {
		bound: true,
		kind: "set",
		target: `golden_set: ${REAL_SET.name}`,
		goldenId: REAL_SET.golden_id,
		status: "draft",
		asOf: `v${REAL_SET.version}`,
		itemsCount: REAL.goldenSet.items.length,
	},
};

/** REAL journal golden set: example-classify-golden v1 approved, 5 items.
 *  (The old 61-item keep54/drop4/fix3 set was invented — removed.) */
export const GOLDEN_SET_VERSIONS: GoldenSetVersion[] = REAL.goldenSet.sets.map(
	(s) => ({
		version: s.version,
		status: s.status,
		itemsCount: REAL.goldenSet.items.filter((i) => i.golden_id === s.golden_id)
			.length,
	}),
);

export const GOLDEN_SET_ITEMS: GoldenSetItem[] = REAL.goldenSet.items.map(
	(i) => {
		const v = REAL.goldenSet.verdicts.find(
			(x) => x.verdict_id === i.source_verdict_id,
		);
		const payload = i.payload as {
			id?: string;
			label?: string;
			confidence?: number;
			output?: { label?: string };
		};
		const label = payload.label ?? payload.output?.label ?? i.item_key;
		return {
			text: `${i.item_key}: ${label}`,
			verdict: v?.verdict ?? "keep",
			rationale: v?.rationale ?? "",
			sourceRunId: v?.run_id ?? "",
		};
	},
);

/* ============================================================
   Field rules / checks / partition / pipeline — probe declaration
   (data-first EN names; NO display metadata — §8.10)
   ============================================================ */

export const ZONE_FIELD_RULES: FieldRule[] = [
	{
		field: "kind",
		type: "exact",
		threshold: 1,
		rule: "exact string equality",
		method: "exact",
	},
	{
		field: "name",
		type: "features",
		threshold: 0.85,
		rule: "stem embedding ≥ 0.85 AND numbers exact (veto)",
		method: "cosineKernel (cosine) on word stem + numbers exact, AND-gate",
		features: [
			{ name: "stem", threshold: 0.85 },
			{ name: "numbers", threshold: 1 },
		],
	},
	{
		field: "group",
		type: "features",
		threshold: 0.85,
		rule: "stem embedding ≥ 0.85 AND numbers exact (veto)",
		method: "cosineKernel (cosine) on word stem + numbers exact, AND-gate",
		features: [
			{ name: "stem", threshold: 0.85 },
			{ name: "numbers", threshold: 1 },
		],
	},
];

/** Check contracts from probe.ts (desc/rule/threshold are code, not persisted
 *  per run — gap #7). `details` describes the real details_json shape. */
export const ZONE_CHECKS: CheckContract[] = [
	{
		name: "zone-id-conservation",
		desc: "Every input zone ID survives into the result (no lost or invented IDs).",
		rule: "set(input.zoneId) == set(output.zoneId)",
		threshold: "exact set equality",
		details:
			"details_json: selected / universe / missing[] / duplicates[] / unknown[]",
	},
	{
		name: "nonempty-evidence",
		desc: "Each extracted item carries at least one non-empty evidence span from the source text.",
		rule: "every item.evidence.length ≥ 1",
		threshold: "≥ 1 span",
		details: "details_json: invalid[]",
	},
	{
		name: "valid-group-references",
		desc: "Every group reference points to a group that exists in the result (no dangling refs).",
		rule: "item.group ∈ result.groups",
		threshold: "all refs resolve",
		details:
			"details_json: duplicateGroups[] / emptyGroups[] / invalidZoneRefs[]",
	},
];

export const COVERAGE_CHECK: CheckContract = {
	name: "coverage",
	desc: "Every input item is covered by the result (platform coverage check).",
	rule: "set(input.id) ⊆ set(output.id)",
	threshold: "full coverage",
	details: "platform factory coverage()",
};

/** Owner decision §8.3: SINGLE spec (0…1), real probe.ts declaration
 *  {of:"zone", clusterBy:"group"} — no array, no runtime-convention fields. */
export const ZONE_PARTITION: PartitionSpec = { of: "zone", clusterBy: "group" };

/* Pipeline: real graph nodes (id/pattern) + real inference contracts
   (agent/prompt/allowedSets/schemas). Purposes = probe.ts semantics. */
const CURRENT_DEF = REAL.definitionsByProbe[PROBE_ID].at(-1)!;
const STEP_PURPOSES: Record<string, string> = {
	"pre-pass": "Normalize source text into items",
	embed: "Embed item names (cosineKernel)",
	"embed-merge": "Merge embedding shards",
	"clean-group": "LLM: clean + dedup zone names",
	collect: "Collect cleaned items",
	group: "LLM: assign items to groups",
	assemble: "Assemble final result",
};
const INF_BY_STEP: Record<string, string> = {
	"clean-group": "cleanDedupZones",
	group: "groupZones",
};

export const ZONE_PIPELINE: StepContract[] =
	CURRENT_DEF.content.graph.nodes.map((n) => {
		const inf = CURRENT_DEF.content.inferences.find(
			(i) => i.name === INF_BY_STEP[n.id],
		);
		return {
			id: n.id,
			pattern: n.pattern,
			purpose: STEP_PURPOSES[n.id] ?? n.id,
			...(inf
				? {
						llm: true,
						agent: inf.agent.name,
						prompt: inf.prompt.template,
						allowedSets: inf.allowedSets,
						inputSchema: inf.input,
						outputSchema: inf.output,
					}
				: {
						/* func steps: no declared schema — the REAL journal io shape. */
						inputSchema: REAL.stepSchemas[n.id]?.input ?? null,
						outputSchema: REAL.stepSchemas[n.id]?.output ?? null,
					}),
		};
	});

/* ============================================================
   RunGoldenReport — the persisted reports, verbatim shapes
   ============================================================ */

function rgContract(runId: string): RunGoldenReport | null {
	const saved = REAL.runGolden[runId];
	if (!saved) return null;
	const r = saved.report;
	return {
		reportState: "stale", // all reports stale now (§0.2)
		computedAt: saved.computedAt,
		staleReasons: [STALE_REASON],
		goldenTarget: r.goldenTarget,
		embeddingModel: r.embeddingModel,
		totals: r.totals,
		fields: r.fields.map((f) => ({ ...f, total: r.totals.golden })), // total derived = golden
		rows: r.rows.map((row) => ({
			goldenId: row.goldenId,
			goldenText: row.goldenText,
			matched: row.matched,
			candidateText: row.candidateText ?? undefined,
			nearestScore: row.nearestScore,
			candidateRunOnlyIndex: row.candidateRunOnlyIndex,
			goldenFields: row.goldenFields,
			candidateFields: row.candidateFields ?? undefined,
			fieldScores: row.fieldScores,
		})),
		runOnly: r.runOnly,
		partition: {
			status: r.partition.status,
			universeSize: r.partition.universeSize,
			ari: r.partition.ari,
			f1: r.partition.f1,
			degenerate: r.partition.degenerate, // real boolean
			runClusters: r.partition.runClusters,
			goldenClusters: r.partition.goldenClusters,
			meanEntityJaccard: r.partition.meanEntityJaccard,
			minEntityJaccard: r.partition.minEntityJaccard,
			entities: r.partition.entities,
			moved: r.partition.moved,
			missing: r.partition.missing, // missingIn: single string ("run"/"golden")
		},
	};
}

export const RUN_GOLDEN_A = rgContract(RUN_A_ID)!;
export const RUN_GOLDEN_B = rgContract(RUN_B_ID)!;

/* ============================================================
   Runs — ALL 311 real runs (no reconstruction in the base list)
   ============================================================ */

function realRunSummary(r: RealRun): RunSummary {
	return {
		id: r.id,
		shortId: r.id.slice(0, 8),
		probeId: r.probeId,
		probeHash: r.probeHash.slice(0, 8),
		status: r.status,
		kind: r.kind,
		startedAt: r.startedAt,
		datasetLabel: datasetLabelOf(r.datasetRef),
		matrixId: r.matrixId,
		rep: typeof r.variant?.rep === "number" ? r.variant.rep : null,
		variant: r.variant,
		headline: r.headline ?? {
			label: "No metric",
			value: null,
			source: "no metric",
		},
		coverage: r.coverage, // only the 3 persisted run_golden reports (§1.2)
		checks: {
			matched: r.checks.filter((c) => c.status === "passed").length,
			total: r.checks.length || 3,
		},
		attempts: { ok: r.attempts.ok, total: r.attempts.total },
		durationMs: msBetween(r.startedAt, r.finishedAt),
		costUsd: round4(r.costUsd), // Σ attempts raw.cost — stats.cost=0 defect (§8.9)
		tokensIn: r.tokensIn,
		tokensOut: r.tokensOut,
	};
}

export const ZONE_RUNS: RunSummary[] = REAL.runs
	.filter((r) => r.probeId === PROBE_ID)
	.map(realRunSummary);
export const OTHER_RUNS: Record<string, RunSummary[]> = Object.fromEntries(
	[
		"zone.extract-batched",
		"service.clean-dedup",
		"service.definitions",
		"service.extraction",
		"zone.images",
	].map((pid) => [
		pid,
		REAL.runs.filter((r) => r.probeId === pid).map(realRunSummary),
	]),
);
export const ALL_RUNS: RunSummary[] = REAL.runs.map(realRunSummary); // already newest-first

export const RUN_A = realRunSummary(REAL.runs.find((r) => r.id === RUN_A_ID)!);
export const RUN_B = realRunSummary(REAL.runs.find((r) => r.id === RUN_B_ID)!);

/* ============================================================
   RunDetail — real journal (steps/attempts/io/events/notes/policy)
   ============================================================ */

/** Real event text rendered from type+payload (contract events {at,text}). */
export function eventText(type: string, p: Record<string, unknown>): string {
	switch (type) {
		case "run_started":
			return `run started, kind ${p.kind}`;
		case "step_started":
			return `step ${p.stepId} started`;
		case "allowed_sets": {
			const sets = (p.sets ?? {}) as Record<string, number>;
			const total = Object.values(sets).reduce(
				(a, b) => a + (typeof b === "number" ? b : 0),
				0,
			);
			return `allowed sets: ${Object.keys(sets).join(", ")} (${total} ids), stage ${p.stage}`;
		}
		case "run_status":
			return `run status: ${p.status}`;
		case "check":
			return `check ${p.name}: ${p.status}`;
		case "run_finished":
			return `run finished: ${p.status}`;
		case "llm_retry":
			return `LLM retry (${p.stage ?? "stage?"}): ${String(p.reason ?? p.error ?? "").slice(0, 100)}`;
		case "llm_fallback": {
			const nonEmpty = (v: unknown): string | undefined =>
				typeof v === "string" && v.length > 0 ? v : undefined;
			const from = nonEmpty(p.fromModel) ?? "unknown";
			const next = nonEmpty(p.nextModel) ?? "none";
			const nestedError =
				p.error && typeof p.error === "object" && !Array.isArray(p.error)
					? (p.error as Record<string, unknown>)
					: undefined;
			const fallbackStage = nonEmpty(p.fallbackStage);
			const qualifiers = [
				nonEmpty(p.stage),
				fallbackStage ? `fallbackStage=${fallbackStage}` : undefined,
				nonEmpty(p.class) ?? nonEmpty(nestedError?.class),
			].filter((value): value is string => Boolean(value));
			const detail =
				nonEmpty(p.message) ??
				nonEmpty(nestedError?.message) ??
				nonEmpty(p.error) ??
				"";
			const meta = qualifiers.length > 0 ? ` (${qualifiers.join(", ")})` : "";
			const suffix = detail ? `: ${detail.slice(0, 100)}` : "";
			return `LLM fallback ${from} -> ${next}${meta}${suffix}`;
		}
		case "output_normalized":
			return `output normalized, stage ${p.stage ?? ""}`;
		case "tool_call": {
			const toolName =
				typeof p.toolName === "string" && p.toolName.length > 0
					? p.toolName
					: "unknown";
			const qualifiers = [
				typeof p.agentName === "string" && p.agentName.length > 0
					? p.agentName
					: undefined,
				typeof p.stage === "string" && p.stage.length > 0 ? p.stage : undefined,
			].filter((value): value is string => Boolean(value));
			const meta = qualifiers.length > 0 ? ` (${qualifiers.join(", ")})` : "";
			return `tool call ${toolName}${meta}`;
		}
		case "tool_result": {
			const toolName =
				typeof p.toolName === "string" && p.toolName.length > 0
					? p.toolName
					: "unknown";
			const qualifiers = [
				typeof p.agentName === "string" && p.agentName.length > 0
					? p.agentName
					: undefined,
				typeof p.stage === "string" && p.stage.length > 0 ? p.stage : undefined,
			].filter((value): value is string => Boolean(value));
			const meta = qualifiers.length > 0 ? ` (${qualifiers.join(", ")})` : "";
			const dur =
				typeof p.durationMs === "number" && Number.isFinite(p.durationMs)
					? ` in ${p.durationMs}ms`
					: "";
			return `tool result ${toolName}${meta}${dur}`;
		}
		case "tool_error": {
			const toolName =
				typeof p.toolName === "string" && p.toolName.length > 0
					? p.toolName
					: "unknown";
			const qualifiers = [
				typeof p.agentName === "string" && p.agentName.length > 0
					? p.agentName
					: undefined,
				typeof p.stage === "string" && p.stage.length > 0 ? p.stage : undefined,
			].filter((value): value is string => Boolean(value));
			const meta = qualifiers.length > 0 ? ` (${qualifiers.join(", ")})` : "";
			const dur =
				typeof p.durationMs === "number" && Number.isFinite(p.durationMs)
					? ` in ${p.durationMs}ms`
					: "";
			const detail =
				typeof p.error === "string" && p.error.length > 0 ? p.error : "";
			const suffix = detail ? `: ${detail.slice(0, 100)}` : "";
			return `tool error ${toolName}${meta}${dur}${suffix}`;
		}
		case "subagent_handoff": {
			const target =
				typeof p.targetAgentName === "string" && p.targetAgentName.length > 0
					? p.targetAgentName
					: typeof p.agentName === "string" && p.agentName.length > 0
						? p.agentName
						: "subagent";
			const source =
				typeof p.sourceAgentName === "string" && p.sourceAgentName.length > 0
					? p.sourceAgentName
					: undefined;
			const stage =
				typeof p.stage === "string" && p.stage.length > 0
					? ` (${p.stage})`
					: "";
			return `subagent handoff ${source ? `${source} -> ${target}` : target}${stage}`;
		}
		case "subagent_handoff_complete": {
			const target =
				typeof p.targetAgentName === "string" && p.targetAgentName.length > 0
					? p.targetAgentName
					: typeof p.agentName === "string" && p.agentName.length > 0
						? p.agentName
						: "subagent";
			const source =
				typeof p.sourceAgentName === "string" && p.sourceAgentName.length > 0
					? p.sourceAgentName
					: undefined;
			const stage =
				typeof p.stage === "string" && p.stage.length > 0
					? ` (${p.stage})`
					: "";
			return `subagent handoff complete ${source ? `${source} <- ${target}` : target}${stage}`;
		}
		default:
			return `${type}: ${JSON.stringify(p).slice(0, 120)}`;
	}
}

const eventsOf = (runId: string): { at: string; text: string }[] =>
	(REAL.eventsByRun[runId] ?? []).map((e) => ({
		at: e.at,
		text: eventText(e.type, e.payload),
	}));
const notesOf = (
	runId: string,
): { kind: NoteKind; text: string; at: string }[] =>
	REAL.notesByRun[runId] ?? [];

/** Real attempt (step_row_id is NULL in the journal — attempts map to their
 *  func step BY STAGE, owner decision §8.7). */
function realAttempt(
	a: RealData["runDetails"][string]["attempts"][number],
): Attempt {
	return {
		id: a.id,
		n: a.seq,
		status: a.status as Attempt["status"],
		model: a.modelObserved ?? a.modelRequested ?? MODEL,
		costUsd: a.usage?.raw?.cost ?? 0,
		durationMs: a.durationMs ?? 0,
		tokensIn: a.usage?.inputTokens ?? 0,
		tokensOut: a.usage?.outputTokens ?? 0,
		finishReason: a.finishReason ?? "",
		...(a.error
			? {
					error: {
						code: "error",
						message: a.error,
						responseBody: a.errorDetails ?? undefined,
					},
				}
			: {}),
		promptJson: bref(a.promptBlob), // real TEXT prompt (inflated lazily)
		rawJson: bref(a.rawBlob),
		parsedJson: bref(a.parsedBlob),
		modelMessages: null, // not present in the frozen mock snapshot
	};
}

/** Real steps with attempts mapped by stage; io = real journal blobs. */
function realSteps(runId: string): Step[] {
	const det = REAL.runDetails[runId];
	return det.steps.map((s) => {
		const c = ZONE_PIPELINE.find((p) => p.id === s.id)!;
		const attempts = det.attempts
			.filter((a) => a.stage === s.id)
			.map(realAttempt);
		return {
			id: s.id,
			pattern: c.pattern,
			status: s.status as StepStatus,
			purpose: c.purpose,
			llm: c.llm,
			durationMs: msBetween(s.startedAt, s.finishedAt),
			costUsd: attempts.reduce((a, x) => a + x.costUsd, 0),
			attempts,
			inputJson: bref(s.inputBlob),
			outputJson: bref(s.outputBlob),
		};
	});
}

/** Public MetricValue is flat key-value only: arrays/nested values are n/a. */
function realMetrics(r: RealRun): MetricValue[] {
	return Object.entries(r.metrics).map(([name, value]) => ({
		name,
		value:
			typeof value === "number"
				? value
				: value && typeof value === "object" && !Array.isArray(value)
					? Object.fromEntries(
							Object.entries(value).map(([k, v]) => [
								k,
								typeof v === "number" || typeof v === "string" ? v : "n/a",
							]),
						)
					: { value: Array.isArray(value) ? "n/a" : String(value ?? "n/a") },
	}));
}

function realCheckResults(r: RealRun): CheckResult[] {
	const declared =
		r.probeId === PROBE_ID ? ZONE_CHECKS : probeDefinition(r.probeId).checks;
	return r.checks.map((c) => ({
		name: c.name,
		status: c.status,
		info: declared.find((x) => x.name === c.name) ?? COVERAGE_CHECK,
		details: c.details,
	}));
}

const STALE_FRESHNESS = (computedAt: string): Freshness => ({
	state: "stale",
	computedAt,
	staleReasons: [STALE_REASON],
	recompute: { available: true },
});

function runKpis(
	r: RealRun,
	rg: RunGoldenReport | null,
): { quality: KpiDescriptor[]; process: KpiDescriptor[] } {
	const counts = r.metrics["clean-dedup-counts"] as
		| Record<string, number>
		| undefined;
	const quality: KpiDescriptor[] = [];
	if (counts) {
		quality.push({
			label: "Zones extracted",
			termKey: "headline",
			value: counts.zones,
			secondary: `clean-dedup-counts.zones, groups ${counts.groups}, dropped ${counts.dropped}`,
		});
	}
	if (rg) {
		quality.push(
			{
				label: "Found from reference",
				termKey: "coverage",
				value: `${rg.totals.matched}/${rg.totals.golden}`,
				meter: {
					kind: "ratio",
					value: rg.totals.matched / rg.totals.golden,
					threshold: 0.95,
				},
				secondary: `${rg.totals.missing} missing`,
				link: { label: "open Golden →", drawer: "golden" },
			},
			{
				label: "Grouping agreement",
				termKey: "ari",
				value: round4(rg.partition!.ari),
				meter: { kind: "ari", value: rg.partition!.ari },
				secondary: `F1 ${round4(rg.partition!.f1)}`,
			},
		);
	}
	quality.push({
		label: "Contract checks",
		termKey: "checks",
		value: `${r.checks.filter((c) => c.status === "passed").length}/${r.checks.length || 3}`,
		meter: {
			kind: "ratio",
			value:
				r.checks.length > 0 && r.checks.every((c) => c.status === "passed")
					? 1
					: 0,
		},
		secondary: r.checks.every((c) => c.status === "passed")
			? "all passed"
			: "see checks",
	});
	const process: KpiDescriptor[] = [
		{
			label: "Attempts",
			termKey: "attempts",
			value: String(r.attempts.total),
			secondary: `${r.attempts.ok}/${r.attempts.total} ok`,
		},
		{
			label: "Duration",
			termKey: "duration",
			value: secs(msBetween(r.startedAt, r.finishedAt)),
		},
		{ label: "Cost", termKey: "cost", value: usd(r.costUsd) },
		{
			label: "Tokens",
			value: `${r.tokensIn.toLocaleString("en-US")}→${r.tokensOut.toLocaleString("en-US")}`,
		},
	];
	return { quality, process };
}

function runSummaryText(r: RealRun, rg: RunGoldenReport | null): string | null {
	if (r.status !== "done" || !rg) return null;
	const near = rg.totals.runOnlyLinked;
	return `Found ${rg.totals.matched} of ${rg.totals.golden} reference zones, ${rg.totals.missing} missing; grouping ARI ${rg.partition!.ari.toFixed(3)}; ${rg.totals.runOnlyClusters} run-only clusters (${near} near-misses).`;
}

/** Previous done run of the same probe (real journal order). */
function prevDoneRun(r: RealRun): RealRun | null {
	const older = REAL.runs.filter(
		(x) =>
			x.probeId === r.probeId &&
			x.status === "done" &&
			Date.parse(x.startedAt) < Date.parse(r.startedAt),
	);
	return older[0] ?? null;
}

/** Full real detail for the showcase runs (a1a74ab5 / 61751aa0). */
function fullRunDetail(r: RealRun): RunDetail {
	const summary = realRunSummary(r);
	const rg = rgContract(r.id);
	const det = REAL.runDetails[r.id];
	const { quality, process } = runKpis(r, rg);
	const text = runSummaryText(r, rg);
	const prev = prevDoneRun(r);
	return {
		...summary,
		freshness: rg
			? STALE_FRESHNESS(REAL.runGolden[r.id].computedAt)
			: { state: "not_computed", recompute: { available: true } },
		golden: GOLDEN_BINDING,
		headlineVerdict: {
			tone: "success",
			sentence: `Run completed successfully: ${text}`,
			links: [
				...(prev
					? [
							{
								label: "Compare previous",
								to: `/compare?a=${prev.id}&b=${r.id}`,
							},
						]
					: []),
				{ label: "Open Golden", drawer: "golden" },
			],
		},
		summary: text,
		qualityKpis: quality,
		processKpis: process,
		metrics: realMetrics(r),
		checkResults: realCheckResults(r),
		steps: realSteps(r.id),
		resultJson: bref(det.resultBlob),
		inputJson: bref(det.inputBlob),
		files: det.files, // real artifact names: only «result»
		notes: notesOf(r.id),
		events: eventsOf(r.id),
		policy: r.policy, // real resolved_policy_json (§8.8)
		goldenReport: rg,
	};
}

/** Lightweight detail for the other real runs: real summary/metrics/checks/
 *  steps statuses/events/notes; step io not extracted (null, honest). Golden
 *  report only where persisted (3 runs) — never reconstructed (§8.1). */
function journalRunDetail(r: RealRun): RunDetail {
	const summary = realRunSummary(r);
	const rg = rgContract(r.id);
	const { quality, process } = runKpis(r, rg);
	const pipeline =
		r.probeId === PROBE_ID
			? ZONE_PIPELINE
			: (GENERIC_PIPELINES[r.probeId] ?? ZONE_PIPELINE);
	const meta = REAL.stepsMeta[r.id] ?? [];
	const steps: Step[] = pipeline.map((c) => {
		const m = meta.find((s) => s.id === c.id);
		return {
			id: c.id,
			pattern: c.pattern,
			status: (m?.status ??
				(r.status === "done"
					? "success"
					: r.status === "error"
						? "error"
						: "skipped")) as StepStatus,
			purpose: c.purpose,
			llm: c.llm,
			durationMs: m ? msBetween(m.startedAt, m.finishedAt) : 0,
			costUsd: 0,
			attempts: [],
			inputJson: null,
			outputJson: null,
		};
	});
	const text = runSummaryText(r, rg);
	return {
		...summary,
		freshness: rg
			? STALE_FRESHNESS(REAL.runGolden[r.id].computedAt)
			: r.status === "done"
				? { state: "not_computed", recompute: { available: true } }
				: null,
		golden:
			r.probeId === PROBE_ID
				? GOLDEN_BINDING
				: probeDefinition(r.probeId).golden,
		headlineVerdict:
			r.status === "done"
				? {
						tone: "success",
						sentence: text
							? `Run completed successfully: ${text}`
							: `Run completed successfully: ${summary.headline.label} ${summary.headline.value ?? "n/a"}.`,
					}
				: r.status === "error"
					? {
							tone: "error",
							sentence: `Run failed: ${r.error ?? "model call error"}. Partial data, no verdict.`,
						}
					: r.status === "running" || r.status === "evaluating"
						? { tone: "info", sentence: "Run in progress. No verdict yet." }
						: { tone: "error", sentence: "Run aborted. Partial result saved." },
		summary: text,
		qualityKpis: r.status === "done" ? quality : [],
		processKpis: process,
		metrics: realMetrics(r),
		checkResults: realCheckResults(r),
		steps,
		resultJson: null, // artifact not extracted for non-showcase runs
		inputJson: null,
		files: [],
		notes: notesOf(r.id),
		events: eventsOf(r.id),
		policy: r.policy,
		goldenReport: rg,
	};
}

export function findRun(id: string): RunSummary | null {
	return ALL_RUNS.find((r) => r.id === id || r.shortId === id) ?? null;
}

/* ---------- Run state scenarios (RECONSTRUCTION variants, marked) ---------- */

export type { RunScenario };

/** RECONSTRUCTION: retry-429 attempt for the error scenario only. The real
 *  a1a74ab5 has 2 ok attempts, 0 retries — this story is a DATA variant. */
const SCENARIO_RETRY: Attempt = {
	id: `${RUN_A_ID}:group:scenario-retry`,
	n: 1,
	status: "retried",
	model: MODEL,
	costUsd: 0.0009,
	durationMs: 4100,
	tokensIn: 91984,
	tokensOut: 0,
	finishReason: "error 429",
	error: {
		code: "429",
		message: "rate limit exceeded",
		responseBody: {
			error: { type: "rate_limit", message: "Too many requests" },
		},
	},
	promptJson: {
		note: "scenario reconstruction — see real prompt in the ok attempt",
	},
	rawJson: null,
	parsedJson: null,
	modelMessages: null,
};

export function runDetailScenario(scenario: RunScenario): RunDetail {
	const real = REAL.runs.find((r) => r.id === RUN_A_ID)!;
	const base = fullRunDetail(real);
	switch (scenario) {
		case "done-fresh":
			/* Base snapshot is the REAL state: stale (all reports stale now). */
			return base;
		case "done-stale":
			/* RECONSTRUCTION: embedder-unavailable variant (gated recompute). */
			return {
				...base,
				freshness: {
					state: "stale",
					computedAt: REAL.runGolden[RUN_A_ID].computedAt,
					staleReasons: ["embedder unavailable (qwen/qwen3-embedding-8b)"],
					recompute: {
						available: false,
						disabledReason: "embedder unavailable — configure it to recompute",
					},
				},
				headlineVerdict: {
					tone: "warning",
					sentence:
						"Golden report is stale: embedder unavailable. Old numbers shown and marked. Configure the embedder and recompute.",
					links: [{ label: "Recompute", drawer: "recompute" }],
				},
				summary:
					"Saved coverage 65/68 (stale). Embedder unavailable — recompute not possible now.",
				goldenReport: base.goldenReport
					? {
							...base.goldenReport,
							staleReasons: ["embedder unavailable (qwen/qwen3-embedding-8b)"],
						}
					: null,
			};
		case "running":
			return {
				...base,
				status: "running",
				freshness: null,
				goldenReport: null,
				headlineVerdict: {
					tone: "info",
					sentence:
						"Run in progress: step clean-group, LLM call 1 of 2. No verdict yet.",
				},
				summary: null,
				qualityKpis: [],
				processKpis: [
					{
						label: "Attempts",
						termKey: "attempts",
						value: "1",
						secondary: "running",
					},
					{
						label: "Duration",
						termKey: "duration",
						value: "31.2s",
						secondary: "elapsed",
					},
				],
				steps: base.steps.map((s, i) => ({
					...s,
					status: (i < 3
						? "success"
						: i === 3
							? "running"
							: "skipped") as StepStatus,
					attempts:
						i === 3
							? [
									{
										...s.attempts[0],
										status: "running" as const,
										finishReason: "running",
										parsedJson: null,
									},
								]
							: i > 3
								? []
								: s.attempts,
					outputJson: i >= 3 ? null : s.outputJson,
				})),
				resultJson: null,
				progress: {
					pct: 55,
					stepId: "clean-group",
					attempt: 1,
					partial: "48 zones extracted so far (partial)",
				},
			};
		case "evaluating":
			return {
				...base,
				status: "evaluating",
				freshness: null,
				goldenReport: null,
				headlineVerdict: {
					tone: "info",
					sentence:
						"Evaluating: workflow done, checks/metrics running. No verdict yet.",
				},
				summary: null,
				qualityKpis: [],
				checkResults: base.checkResults.map((c, i) =>
					i === 2 ? { ...c, status: "skipped" as const } : c,
				),
				progress: {
					pct: 90,
					stepId: "evaluate",
					attempt: 0,
					partial: "Result ready, evaluation running (checks 2/3, metrics 1/2)",
				},
			};
		case "error":
			return {
				...base,
				status: "error",
				freshness: null,
				goldenReport: null,
				durationMs: 41000,
				costUsd: 0.0081,
				attempts: { ok: 1, total: 3 },
				/* RECONSTRUCTION (R76): the failed run has a terminal durable
				   execution — resume available; the failed top-level step is
				   replayable, its success siblings carry the exact guard reason. */
				resume: { available: true },
				headlineVerdict: {
					tone: "error",
					sentence:
						"Run failed: HTTP 429 rate limit at step group. Partial data, no verdict.",
					links: [{ label: "Open attempt", drawer: "attempt" }],
				},
				summary: null,
				qualityKpis: [],
				processKpis: [
					{
						label: "Attempts",
						termKey: "attempts",
						value: "3",
						secondary: "1 ok, 1 retried, 1 error",
					},
					{ label: "Duration", termKey: "duration", value: "41.0s" },
					{ label: "Cost", termKey: "cost", value: "$0.0081" },
				],
				steps: base.steps.map((s) =>
					s.id === "group"
						? {
								...s,
								status: "error" as StepStatus,
								attempts: [
									SCENARIO_RETRY,
									{
										...s.attempts[0],
										/* R66: the chain is numbered 1 retried → 2 error
										   (scenario reconstruction, was a duplicate #1). */
										n: 2,
										status: "error" as const,
										finishReason: "error 429",
										error: SCENARIO_RETRY.error,
										parsedJson: null,
										rawJson: null,
									},
								],
							}
						: {
								...s,
								replayDisabledReason:
									"Replay requires a failed/error step in the source run",
							},
				),
				checkResults: base.checkResults.map((c, i) =>
					i === 0 ? c : { ...c, status: "failed" as const },
				),
			};
		case "aborted":
			return {
				...base,
				status: "aborted",
				freshness: null,
				goldenReport: null,
				durationMs: 22400,
				attempts: { ok: 1, total: 1 },
				/* RECONSTRUCTION (R76): no durable state survived the stop —
				   resume honestly disabled with the server guard's reason. */
				resume: {
					available: false,
					disabledReason:
						"Run has no durable workflow state; Resume is unavailable",
				},
				headlineVerdict: {
					tone: "error",
					sentence:
						"Run aborted: aborted by signal (UI stop). Partial result saved.",
					links: [{ label: "Restart", drawer: "run" }],
				},
				summary: null,
				qualityKpis: [],
				processKpis: [
					{
						label: "Attempts",
						termKey: "attempts",
						value: "1",
						secondary: "ok",
					},
					{ label: "Duration", termKey: "duration", value: "22.4s" },
				],
			};
		case "not_computed":
			return {
				...base,
				goldenReport: null,
				freshness: { state: "not_computed", recompute: { available: true } },
				headlineVerdict: {
					tone: "neutral",
					sentence:
						"Golden report not computed. Run finished but the report is not saved. Recompute is explicit (no LLM run).",
				},
				qualityKpis: base.qualityKpis.filter(
					(k) => k.termKey !== "coverage" && k.termKey !== "ari",
				),
			};
		case "no-reference":
			return {
				...base,
				golden: GOLDEN_BINDINGS["no-binding"],
				goldenReport: null,
				freshness: null,
				headlineVerdict: {
					tone: "neutral",
					sentence:
						"No reference bound. Golden tab hidden. Stability = run-to-run repeatability only.",
					links: [{ label: "Bind golden", drawer: "golden" }],
				},
				qualityKpis: base.qualityKpis.filter(
					(k) => k.termKey !== "coverage" && k.termKey !== "ari",
				),
			};
		case "no-data":
			return {
				...base,
				status: "running",
				freshness: null,
				goldenReport: null,
				resultJson: null,
				headlineVerdict: {
					tone: "info",
					sentence:
						"Result not ready yet. Run not finished — no result artifact.",
					links: [{ label: "Open Steps", drawer: "steps" }],
				},
				summary: null,
				qualityKpis: [],
				processKpis: [
					{
						label: "Attempts",
						termKey: "attempts",
						value: "1",
						secondary: "running",
					},
				],
			};
	}
}

export function findRunDetail(
	id: string,
	scenario: RunScenario = "done-fresh",
): RunDetail | null {
	const real = REAL.runs.find((r) => r.id === id || r.id.slice(0, 8) === id);
	if (!real) return null;
	if (real.id === RUN_A_ID) return runDetailScenario(scenario);
	if (REAL.runDetails[real.id]) return fullRunDetail(real);
	return journalRunDetail(real);
}

/* ============================================================
   Matrix — REAL -231835 payload + journal assembly
   ============================================================ */

const MX10 = REAL.matrices[MATRIX_ID_10];

export const MATRIX_RUN_IDS: string[] =
	MX10.payload.report.partitionReport.runIds;

const matrixRealRuns = (mid: string): RealRun[] =>
	REAL.runs
		.filter((r) => r.matrixId === mid)
		.sort((a, b) => Number(a.variant?.rep ?? 0) - Number(b.variant?.rep ?? 0));

/** Per-run coverage DERIVED from itemAnalysis golden-target cells
 *  (state=present) — the real [27,32,31,32,24,23,31,27,23,33]/68 (§1.8). */
function coverageByRun(payload: MatrixPayload, runIds: string[]): number[] {
	const golden = payload.itemAnalysis.filter((e) => e.kind === "blind");
	return runIds.map(
		(rid) =>
			golden.filter((e) =>
				e.cells.some((c) => c.runId === rid && c.state === "present"),
			).length,
	);
}

function matrixRunRows(mid: string, payload: MatrixPayload): MatrixRunRow[] {
	const runs = matrixRealRuns(mid);
	const runIds = payload.report.partitionReport.runIds;
	const cov = coverageByRun(payload, runIds);
	return runs.map((r) => {
		const idx = runIds.indexOf(r.id);
		return {
			runId: r.id,
			rep: Number(r.variant?.rep ?? idx + 1),
			status: r.status,
			headline: realRunSummary(r).headline,
			coverage: {
				matched: idx >= 0 ? cov[idx] : 0,
				total: payload.goldenReport.items.length,
			},
			checks: {
				matched: r.checks.filter((c) => c.status === "passed").length,
				total: r.checks.length || 3,
			},
			attempts: { ok: r.attempts.ok, total: r.attempts.total },
			durationS: msBetween(r.startedAt, r.finishedAt) / 1000,
			costUsd: round4(r.costUsd),
		};
	});
}

/** Issues = the 146 real itemAnalysis entries with problemField
 *  (57 golden-side «blind» + 89 flaky). Presence from real cells; runs without
 *  a measured result (orphan running) pad as no-result, never fake absent. */
function buildIssues(
	payload: MatrixPayload,
	expectedRuns: number,
): IssueItem[] {
	return payload.itemAnalysis
		.filter((e) => e.problemField != null)
		.map((e) => {
			const presence = e.cells.map(
				(c): PresenceState => (c.state === "present" ? "present" : "absent"),
			);
			while (presence.length < expectedRuns) presence.push("no-result");
			return {
				id: e.id,
				text: e.text,
				kind: e.kind,
				present: e.present,
				runs: e.runs,
				problemField: e.problemField!,
				nearestScore: e.nearestScore ?? 0,
				threshold: e.threshold ?? 0.85,
				presence,
			};
		});
}

/** fieldsData DERIVED from real payload (§1.8, R78 universe rule @267):
 *  byItem — aligned entities, per-run presence from memberships (name is the
 *  alignment identity, so a present entity shows its fields.name);
 *  rawValues — golden targets OF THE PARTITION UNIVERSE (zone entities),
 *  per-run matched item name from itemAnalysis cells (present → the real
 *  matched item, absent → null); group-kind reference rows feed partition/
 *  golden coverage, never Fields;
 *  runOnlyValues — universe items never matched by any golden target. */
function buildFieldsData(
	payload: MatrixPayload,
): StabilityReport["fieldsData"] {
	const pr = payload.report.partitionReport;
	const memberships = pr.memberships ?? [];
	/* No memberships (old snapshot) → no per-run entity breakdown at all. */
	const byItem =
		memberships.length === 0
			? []
			: pr.entities.map((e) => {
					const m = memberships.find((x) => x.entityId === e.entityId);
					const clusters = m?.clusters ?? [];
					const present = clusters.filter((c) => c != null).length;
					return {
						entityId: e.entityId,
						name: String(e.fields?.name ?? e.entityId),
						state: (clusters.length > 0 && present === clusters.length
							? "stable"
							: "flaky") as "stable" | "flaky",
						present,
						cells: clusters.map((c, j) => ({
							rep: j + 1,
							value: c == null ? null : String(e.fields?.name ?? e.entityId),
						})),
					};
				});
	/* Universe kind derived data-first from the partition handler's fields
	   (the same rule as the real mapper): no partition → no filter. */
	const universeKind =
		memberships.find((m) => m.fields?.kind != null)?.fields?.kind ??
		pr.entities.find((e) => e.fields?.kind != null)?.fields?.kind;
	const inUniverse = (target?: { fields: Record<string, unknown> }) =>
		universeKind === undefined || target?.fields.kind === universeKind;
	const goldenEntries = payload.itemAnalysis.filter(
		(e) => e.kind === "blind" && inUniverse(e.target),
	);
	const rawValues = goldenEntries.map((e) => ({
		goldenId: e.id,
		name: e.text,
		cells: e.cells.map((c, j) => {
			/* Per-field golden gate results DERIVED from the REAL persisted
			   scores (owner @52 vs-golden mode) — no invented numbers:
			   present cells → cell.fieldScores vs display.fieldThresholds;
			   absent cells → the nearest candidate's best.fieldScores (each
			   entry carries its own persisted threshold). No-result cells
			   carry no comparison (no golden key → honest neutral cell). */
			const golden: Record<string, { score: number | null; passed: boolean }> =
				{};
			if (c.state === "present" && c.fieldScores) {
				for (const [f, score] of Object.entries(c.fieldScores)) {
					golden[f] = {
						score,
						passed: score >= (payload.display.fieldThresholds[f] ?? 1),
					};
				}
			} else if (c.state === "absent" && c.best?.fieldScores) {
				for (const fs of c.best.fieldScores) {
					golden[fs.field] = {
						score: fs.score,
						passed: fs.score >= fs.threshold,
					};
				}
			}
			return {
				rep: j + 1,
				value: c.state === "present" && c.item ? c.item.fields.name : null,
				passedFraction: c.state === "present" ? 1 : 0,
				...(Object.keys(golden).length > 0 ? { golden } : {}),
			};
		}),
	}));
	const matchedRunItems = new Set<string>();
	for (const e of goldenEntries)
		for (const c of e.cells)
			if (c.state === "present" && c.item) matchedRunItems.add(c.item.id);
	const runOnlyValues = payload.itemAnalysis
		.filter(
			(e) =>
				e.kind === "flaky" &&
				inUniverse(e.target) &&
				!matchedRunItems.has(e.id),
		)
		.map((e) => ({
			value: e.text,
			...(e.nearestScore != null ? { score: e.nearestScore } : {}),
		}));
	const kindValues = [
		...new Set(
			Object.values(payload.itemsByRun)
				.flat()
				.filter((i) => inUniverse(i))
				.map((i) => i.fields.kind),
		),
	].sort();
	return {
		byItem,
		rawValues,
		constantFields: [{ field: "kind", values: kindValues, agreement: 1 }],
		runOnlyValues,
	};
}

function buildPartitionReport(payload: MatrixPayload): PartitionReport {
	const pr = payload.report.partitionReport;
	return {
		status: pr.status as PartitionReport["status"],
		universeSize: pr.universeSize,
		pairCount: pr.pairCount,
		ari: pr.ari,
		f1: pr.f1,
		exactPairs: pr.exactPairs,
		exactPairRate: pr.exactPairRate,
		degeneratePairs: pr.degeneratePairs,
		pairs: pr.pairs, // REAL per-pair ari/f1/intersection (no sine rebuild)
		heatmap: pr.heatmap,
		entities: pr.entities, // REAL names/Jaccard/worstPair; exact 1/109 = Косметологический центр
		memberships: pr.memberships ?? [], // NULL in -232109 (old snapshot)
		resolutions: pr.resolutions, // REAL 37 (10 in -232109)
		runShapes: pr.runs, // REAL itemCount=zones, clusterCount 51–67
	};
}

function buildStabilityReport(mid: string): StabilityReport {
	const saved = REAL.matrices[mid];
	const payload = saved.payload;
	const rep = payload.report;
	const pr = rep.partitionReport;
	const rows = matrixRunRows(mid, payload);
	const doneRows = rows.filter((r) => r.status === "done");
	const durationTotal = doneRows.reduce((a, r) => a + r.durationS * 1000, 0);
	const startedAt =
		matrixRealRuns(mid)
			.map((r) => r.startedAt)
			.sort()[0] ?? saved.computedAt;
	const issues = buildIssues(payload, rows.length);
	const blind = issues.filter((i) => i.kind === "blind").length;
	const never = payload.itemAnalysis.filter(
		(e) => e.kind === "blind" && e.present === 0,
	).length;
	const membershipsMissing = pr.memberships == null;
	const running = rows.filter((r) => r.status === "running").length;
	const nameField = rep.fieldStability.find((f) => f.field === "name");
	const tone =
		rep.passAtM >= 0.8 ? "success" : rep.passAtM >= 0.5 ? "warning" : "error";
	const qualityWord =
		tone === "success"
			? "High stability"
			: tone === "warning"
				? "Moderate stability"
				: "Low stability";
	const fieldStability = rep.fieldStability.map((f) => ({
		field: f.field,
		mean: f.mean,
		presence: rep.fieldPresence.find((p) => p.field === f.field)?.rate ?? 1,
		rule: payload.display.fieldRules[f.field] ?? f.type,
		method: ZONE_FIELD_RULES.find((g) => g.field === f.field)?.method ?? f.type,
		// R78 dual-axis passthrough: present only when the real payload carries
		// them (old snapshots → absent → the UI renders n/a, never a fake 0).
		...(f.majorityAgreement !== undefined
			? { majorityAgreement: f.majorityAgreement }
			: {}),
		...(f.goldenPassRate !== undefined ? { goldenPassRate: f.goldenPassRate } : {}),
		...(f.goldenMeanScore !== undefined
			? { goldenMeanScore: f.goldenMeanScore }
			: {}),
	}));
	return {
		id: mid,
		probeId: PROBE_ID,
		title: `Stability run · ${new Date(startedAt).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" })}, ${new Date(startedAt).toISOString().slice(11, 16)}`,
		startedAt,
		freshness: {
			state: "stale",
			computedAt: saved.computedAt,
			staleReasons: [STALE_REASON],
			recompute: { available: true },
		},
		golden: GOLDEN_BINDING,
		rollup: {
			runs: rows.length,
			done: doneRows.length,
			running,
			error: rows.filter((r) => r.status === "error").length,
		},
		headline: {
			tone,
			sentence: `${qualityWord}: ${rep.flakyCount} of ${rep.itemsTotal} items appear in only some runs; ${issues.length} issues (${blind} blind + ${rep.flakyCount} flaky), ${never} reference items never found. Mean presence ${(rep.passAt1 * 100).toFixed(1)}%, weakest field name (mean ${nameField ? nameField.mean.toFixed(3) : "—"}). Grouping ARI ${pr.ari.mean.toFixed(3)}. Reference repeatability ${(payload.goldenReport.allRunsRate * 100).toFixed(1)}%.`,
			links: [
				{ label: "Review blind spots", drawer: "issues" },
				{ label: "Inspect name", drawer: "fields" },
			],
		},
		schemaOlderThanSnapshot: membershipsMissing,
		itemsTotal: rep.itemsTotal,
		stableCount: rep.stableCount,
		flakyCount: rep.flakyCount,
		neverCount: rep.neverCount,
		passAt1: rep.passAt1,
		passAtM: rep.passAtM,
		gap: rep.gap,
		goldenRepeatability: {
			allRunsRate: payload.goldenReport.allRunsRate,
			meanCoverage: payload.goldenReport.meanCoverage,
			minCoverage: payload.goldenReport.minCoverage,
			maxCoverage: payload.goldenReport.maxCoverage,
		},
		meanPairwiseSimilarity: rep.meanPairwiseSimilarity,
		identicalPairs: rep.identicalPairs,
		totalPairs: rep.totalPairs,
		fieldStability,
		infra: {
			costUsd: rep.infra.totalCost,
			durationMs: {
				total: durationTotal,
				avg: rep.infra.durationMs.avg,
				min: rep.infra.durationMs.min,
				max: rep.infra.durationMs.max,
			},
			retries: rep.infra.retries,
			errorAttempts: rep.infra.errorAttempts, // REAL 0 (mock 2 was invented)
			runawayAttempts: rep.infra.runawayAttempts, // REAL 0
			model: MODEL,
			datasetLabel: datasetMeta(DATASET_REF).label,
		},
		matchingRules: {
			identity: payload.display.itemSetup.id, // real auto-string
			comparison: payload.display.comparisonRule,
			gates: ZONE_FIELD_RULES,
		},
		/* Planned repeats DERIVED from the launch variants (max rep across the
		   matrix's runs — the journal persists no separate planned count).
		   The UI falls back to runs.length when the field is absent (old
		   reports / backend not yet serving it). */
		repeatsPlanned: rows.reduce((a, r) => Math.max(a, r.rep), rows.length),
		runs: rows,
		issues,
		byRunCharts: {
			headline: rows.map((r) => r.headline),
			durationS: rows.map((r) => round4(r.durationS)),
			costUsd: rows.map((r) => r.costUsd),
		},
		stepStatuses: ZONE_PIPELINE.map((s) => ({
			stepId: s.id,
			states: rows.map((r): PresenceState => {
				const st = (REAL.matrixSteps[r.runId] ?? []).find(
					(x) => x.id === s.id,
				)?.status;
				return st === "success"
					? "present"
					: st === "error"
						? "error"
						: st === "running"
							? "running"
							: "no-result";
			}),
		})),
		fieldsData: buildFieldsData(payload),
		partitionReport: buildPartitionReport(payload),
	};
}

/* ---------- no-golden matrix (MARKED RECONSTRUCTION, owner @106) ----------
 * zone.extract-batched: stability spec present, golden binding ABSENT, no live
 * stability matrix. Rep 1 = the REAL smoke run 99b97091 (37 merged zones, real
 * headline/checks/attempts/steps). Reps 2–3 = MARKED perturbations of that real
 * zone set (drop/add a few real-named zones) so between-run stability is visible.
 * Reference-side fields are null/n/a (goldenRepeatability, coverage, neverCount);
 * the headline carries no blind/never/repeatability clause. No partition spec is
 * declared by this probe → partitionReport null, co-membership honest no-data.
 * Fields byItem/rawValues ARE populated from the runs (owner @148): between-run
 * agreement, no golden gate. Zone names below are REAL (99b97091.result.json). */
const NOGOLDEN_REAL_RUN = "99b97091-5f7b-4ac7-8efe-c399dff49cbc";
const NOGOLDEN_ZONES: string[] = [
	"Питьевая галерея «Пятитысячник»", "Конференц-зал", "Бассейн", "Корпус №1",
	"Столовая №1", "Ресторан-зал «Люкс»", "Ресепшн", "Процыдурный кабынет",
	"Инъекционный кабынет", "Прачечная самообслужывания", "Корпус №2",
	"Комната для храненя багажа", "Корпус №3", "Столовая №2", "Масажные кабынеты",
	"Кабынеты терапевтов", "Лечебные душы", "Досуговый клуб", "Корпус №4",
	"Детская комната", "Кабынет дежурного врача", "лечебный корпус",
	"Центр функциональных методов исследования и кардиологии",
	"Отделение ультразвуковой диагностики",
	"Центр лечения заболеваний органов дыхания и слуха",
	"Гастроэнтерологический центр", "Урологический центр",
	"Эндокринологическое отделение", "Гинекологическое отделение",
	"Неврологическое отделение", "Физиотерапевтическое отделение",
	"Отделение ЛФК и массажа", "Отделение психотерапии",
	"Отделение оксигенобаротерапии", "Стоматологическое отделение",
	"Косметологический центр", "Центр красоты санатория «Виктория»",
];

/** no-golden Fields (owner @148): the universe is the RUN entities (zone names,
 *  identity-aligned across reps), not a reference. byItem carries per-rep
 *  presence values; rawValues carry passedFraction = AGREEMENT BETWEEN RUNS
 *  (share of reps equal to the majority value). For a name-identity probe every
 *  present rep shows the same name, so agreement = presence share — honest, no
 *  golden gate. Mirrors the runtime mapper's no-golden branch (api/matrix.ts). */
function buildNoGoldenFieldsData(
	reps: string[][],
	universe: string[],
): StabilityReport["fieldsData"] {
	const n = reps.length;
	const presence = (z: string) =>
		reps.filter((set) => set.includes(z)).length;
	const byItem = universe.map((z) => {
		const present = presence(z);
		return {
			entityId: z,
			name: z,
			state: (present === n ? "stable" : "flaky") as "stable" | "flaky",
			present,
			cells: reps.map((set, i) => ({
				rep: i + 1,
				value: set.includes(z) ? z : null,
			})),
		};
	});
	const rawValues = universe.map((z) => {
		const present = presence(z);
		const passedFraction = n > 0 ? present / n : 0;
		return {
			goldenId: z,
			name: z,
			cells: reps.map((set, i) => ({
				rep: i + 1,
				value: set.includes(z) ? z : null,
				passedFraction,
			})),
		};
	});
	return {
		byItem,
		rawValues,
		constantFields: [],
		runOnlyValues: universe
			.filter((z) => presence(z) < n)
			.map((z) => ({ value: z, score: 0.6 })),
	};
}

function buildNoGoldenReport(): StabilityReport {
	const real = REAL.runs.find((r) => r.id === NOGOLDEN_REAL_RUN);
	const rep1 = [...NOGOLDEN_ZONES];
	// MARKED perturbations (reconstruction): rep 2 drops 2 real zones; rep 3
	// drops a different real zone and adds one new real-named zone.
	const rep2 = rep1.filter(
		(z) => z !== "Прачечная самообслужывания" && z !== "Детская комната",
	);
	const rep3 = [...rep1.filter((z) => z !== "Бассейн"), "Тренажёрный зал"];
	const reps = [rep1, rep2, rep3];
	const universe = [...new Set(reps.flat())];
	const presence = (z: string) => reps.filter((set) => set.includes(z)).length;
	const stable = universe.filter((z) => presence(z) === 3).length;
	const flaky = universe.filter((z) => presence(z) < 3);
	const itemsTotal = universe.length;
	const passAtM = stable / itemsTotal;
	const passAt1 =
		universe.reduce((a, z) => a + presence(z), 0) / (itemsTotal * 3);
	const jaccard = (a: string[], b: string[]) => {
		const sa = new Set(a);
		const sb = new Set(b);
		const inter = [...sa].filter((x) => sb.has(x)).length;
		const union = new Set([...a, ...b]).size;
		return union === 0 ? 1 : inter / union;
	};
	const pairSims = [
		jaccard(rep1, rep2),
		jaccard(rep1, rep3),
		jaccard(rep2, rep3),
	];
	const meanPairwiseSimilarity =
		pairSims.reduce((a, b) => a + b, 0) / pairSims.length;
	const runIds = [
		NOGOLDEN_REAL_RUN,
		idFromSeed("no-golden-rep2"),
		idFromSeed("no-golden-rep3"),
	];
	const realDurationS = real
		? msBetween(real.startedAt, real.finishedAt) / 1000
		: 12;
	const rows: MatrixRunRow[] = reps.map((set, i) => {
		const isReal = i === 0 && real != null;
		return {
			runId: runIds[i],
			rep: i + 1,
			status: "done",
			// Rep 1 keeps the REAL persisted generic headline. Reconstructed reps
			// declare their own source instead of borrowing its metric identity.
			headline:
				isReal && real
					? realRunSummary(real).headline
					: {
							label: "Items",
							value: set.length,
							source: "marked reconstruction.items",
						},
			coverage: null, // no reference bound → n/a
			checks: { matched: 1, total: 1 },
			attempts: { ok: 3, total: 3 },
			durationS: round4(isReal ? realDurationS : 11.5 + i),
			costUsd: round4(isReal ? (real?.costUsd ?? 0.002) : 0.002),
		};
	});
	const issues: IssueItem[] = flaky.map((z) => ({
		id: z,
		text: z,
		kind: "flaky",
		present: presence(z),
		runs: 3,
		problemField: "name",
		nearestScore: 0.6, // marked reconstruction placeholder
		threshold: 0.85,
		presence: reps.map((set): PresenceState =>
			set.includes(z) ? "present" : "absent",
		),
	}));
	const realSteps = REAL.stepsMeta[NOGOLDEN_REAL_RUN] ?? [];
	const stepIds = realSteps.map((s) => s.id);
	const startedAt = real?.startedAt ?? "2026-11-20T08:08:26.830Z";
	const durationTotal = rows.reduce((a, r) => a + r.durationS * 1000, 0);
	return {
		id: MATRIX_ID_NOGOLDEN,
		probeId: NOGOLDEN_PROBE,
		title: `Stability run · ${new Date(startedAt).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" })}, ${new Date(startedAt).toISOString().slice(11, 16)} · no-golden reconstruction`,
		startedAt,
		freshness: {
			state: "fresh",
			computedAt: real?.finishedAt ?? startedAt,
			recompute: { available: true },
		},
		golden: GOLDEN_BINDINGS["no-binding"],
		rollup: { runs: 3, done: 3, running: 0, error: 0 },
		headline: {
			tone: passAtM >= 0.8 ? "success" : passAtM >= 0.5 ? "warning" : "error",
			sentence: `${passAtM >= 0.8 ? "High stability" : passAtM >= 0.5 ? "Moderate stability" : "Low stability"}: ${flaky.length} of ${itemsTotal} items appear in only some runs; ${issues.length} issues (${flaky.length} flaky). Mean presence ${(passAt1 * 100).toFixed(1)}%. No reference bound — between-run stability only.`,
			links: [{ label: "Review issues", drawer: "issues" }],
		},
		schemaOlderThanSnapshot: false,
		itemsTotal,
		stableCount: stable,
		flakyCount: flaky.length,
		neverCount: null, // no reference → «reference items never found» n/a
		passAt1,
		passAtM,
		gap: passAt1 - passAtM,
		goldenRepeatability: null, // no reference bound → not measured
		meanPairwiseSimilarity,
		identicalPairs: 0,
		totalPairs: 3,
		fieldStability: [],
		infra: {
			costUsd: rows.reduce((a, r) => a + r.costUsd, 0),
			durationMs: {
				total: durationTotal,
				avg: durationTotal / 3,
				min: Math.min(...rows.map((r) => r.durationS * 1000)),
				max: Math.max(...rows.map((r) => r.durationS * 1000)),
			},
			retries: 0,
			errorAttempts: 0,
			runawayAttempts: 0,
			model: real?.modelRequested ?? MODEL,
			datasetLabel: datasetMeta(real?.datasetRef ?? "").label,
		},
		matchingRules: {
			identity: "name",
			comparison: "AND",
			gates: [
				{ field: "name", type: "embedding", threshold: 0.85, rule: "cosine embedding ≥ 0.85", method: "embedding" },
				{ field: "evidence", type: "set", threshold: 1, rule: "source-id set equality", method: "set" },
			],
		},
		repeatsPlanned: 3,
		runs: rows,
		issues,
		byRunCharts: {
			headline: rows.map((r) => r.headline),
			durationS: rows.map((r) => round4(r.durationS)),
			costUsd: rows.map((r) => r.costUsd),
		},
		stepStatuses: stepIds.map((stepId) => ({
			stepId,
			states: rows.map((): PresenceState => "present"),
		})),
		/* owner @148: Fields works WITHOUT a reference — the universe comes from
		   the runs (between-run agreement), not from a golden set. No partition
		   is declared → co-membership stays honest no-data. */
		fieldsData: buildNoGoldenFieldsData(reps, universe),
		partitionReport: null, // probe declares no partition spec
	};
}

/* ---------- Matrix scenarios ---------- */

/** MARKED RECONSTRUCTION (owner @360, R83): a synthetic 20-rep × 20-field
 *  matrix to exercise toolbar/table SCALE — horizontal rep scroll with edge
 *  affordance, 20 field chips, compact density. NOT a real run; presence is
 *  generated to span the heat range (20/20, 10/20, 1/20). */
function buildWideReport(): StabilityReport {
	const base = buildStabilityReport(MATRIX_ID_10);
	const REPS = 20;
	const reps = Array.from({ length: REPS }, (_, i) => i + 1);
	const fields = [
		"name",
		"group",
		"kind",
		"capacity",
		"area",
		"level",
		"floor",
		"wing",
		"zone_type",
		"service",
		"category",
		"label",
		"tag",
		"note",
		"source",
		"url",
		"phone",
		"hours",
		"price",
		"rating",
	];
	const runs: MatrixRunRow[] = reps.map((rep) => ({
		runId: `wide-rep-${rep}`,
		rep,
		status: "done",
		headline: {
			label: "Items",
			value: 68,
			source: "marked reconstruction.items",
		},
		coverage: { matched: 65, total: 68 },
		checks: { matched: 3, total: 3 },
		attempts: { ok: 1, total: 1 },
		durationS: 90 + rep,
		costUsd: 0.02,
	}));
	const betweenValues: NonNullable<
		StabilityReport["fieldsData"]["betweenValues"]
	> = {};
	for (const f of fields) {
		betweenValues[f] = [
			{
				value: `${f} alpha`,
				cells: reps.map((rep) => ({ rep, value: `${f} alpha` })),
			},
			{
				value: `${f} beta`,
				cells: reps.map((rep) => ({
					rep,
					value: rep <= 10 ? `${f} beta` : null,
				})),
			},
			{
				value: `${f} gamma`,
				cells: reps.map((rep) => ({
					rep,
					value: rep === 3 ? `${f} gamma` : null,
				})),
			},
			{
				value: `${f} delta`,
				cells: reps.map((rep) => ({
					rep,
					value: rep % 2 === 0 ? `${f} delta` : null,
				})),
			},
		];
	}
	const byItem = Array.from({ length: 12 }, (_, i) => ({
		entityId: `wide-entity-${i + 1}`,
		name: `Entity ${i + 1}`,
		state: (i % 3 === 0 ? "flaky" : "stable") as "flaky" | "stable",
		present: REPS,
		cells: reps.map((rep) => ({
			rep,
			value: `Entity ${i + 1}`,
			differsFromMajority: i % 3 === 0 && rep % 4 === 0,
		})),
	}));
	const rawValues = Array.from({ length: 12 }, (_, i) => ({
		goldenId: `wide-golden-${i + 1}`,
		name: `Entity ${i + 1}`,
		cells: reps.map((rep) => ({
			rep,
			value: `Entity ${i + 1}`,
			passedFraction: 1,
			golden: { name: { score: 1, passed: true } },
		})),
	}));
	const gates: FieldRule[] = fields.map((f) => ({
		field: f,
		type: "string",
		threshold: f === "name" ? 0.85 : 1,
		rule: "cosine",
		method: "embedding",
	}));
	return {
		...base,
		id: "wide-20x20",
		title: "Wide scale reconstruction — 20 reps × 20 fields",
		rollup: { runs: REPS, done: REPS, running: 0, error: 0 },
		repeatsPlanned: REPS,
		runs,
		matchingRules: { ...base.matchingRules, gates },
		fieldStability: fields.map((f) => ({
			field: f,
			mean: 1,
			presence: 1,
			rule: "cosine",
			method: "embedding",
			majorityAgreement: 1,
			goldenPassRate: 1,
			goldenMeanScore: 1,
		})),
		fieldsData: {
			byItem,
			rawValues,
			betweenValues,
			constantFields: [],
			runOnlyValues: [],
		},
		stepStatuses: base.stepStatuses.map((s) => ({
			...s,
			states: reps.map((): PresenceState => "present"),
		})),
		byRunCharts: {
			headline: runs.map((run) => run.headline),
			durationS: reps.map((r) => 90 + r),
			costUsd: reps.map(() => 0.02),
		},
		partitionReport: null,
		issues: [],
		itemsTotal: 12,
		stableCount: 8,
		flakyCount: 4,
		neverCount: 0,
		headline: {
			tone: "info",
			sentence:
				"MARKED RECONSTRUCTION: 20 reps × 20 fields to exercise toolbar and table scale (horizontal rep scroll, field chips, density). Not a real run.",
		},
	};
}

export type { MatrixScenario };

export function matrixScenario(scenario: MatrixScenario): StabilityReport {
	/* Base = REAL -231835 (owner §8.2: keep the old low-quality showcase).
	   -232109 is the real stale/small matrix (2 done + 1 orphan running). */
	const base = buildStabilityReport(MATRIX_ID_10);
	switch (scenario) {
		case "no-golden":
			/* MARKED RECONSTRUCTION: zone.extract-batched, no reference bound. */
			return buildNoGoldenReport();
		case "no-golden-fields":
			/* MARKED RECONSTRUCTION (R88): the REAL 10-run field metrics with the
			   reference binding and all reference-side data removed. Between-run
			   means/presence/majority stay untouched; golden axes are honestly n/a. */
			return {
				...base,
				title: `${base.title} · no-reference field-card reconstruction`,
				golden: GOLDEN_BINDINGS["no-binding"],
				goldenRepeatability: null,
				neverCount: null,
				runs: base.runs.map((run) => ({ ...run, coverage: null })),
				issues: base.issues.filter((issue) => issue.kind === "flaky"),
				fieldStability: base.fieldStability.map((field) => ({
					...field,
					goldenPassRate: null,
					goldenMeanScore: null,
				})),
				fieldsData: {
					...base.fieldsData,
					rawValues: base.fieldsData.rawValues.map((row) => ({
						...row,
						cells: row.cells.map((cell) => ({
							rep: cell.rep,
							value: cell.value,
							passedFraction: cell.passedFraction,
						})),
					})),
					runOnlyValues: [],
				},
				headline: {
					tone: "info",
					sentence:
						"MARKED RECONSTRUCTION: real between-run field metrics; the reference binding and reference-side measurements are removed to exercise honest n/a states.",
					links: [{ label: "Review between-run issues", drawer: "issues" }],
				},
			};
		case "done-fresh":
			return base;
		case "done-stale":
			return buildStabilityReport(MATRIX_ID_3);
		case "queued":
			/* RECONSTRUCTION (owner @52 full rep grid): the REAL 10-run showcase
			   with a planned count of 12 — reps 11–12 have no run yet → grey
			   disabled «queued» squares in the step heatmap AND the fields
			   grid. Only repeatsPlanned is scenario data; runs/states/fields
			   stay the real persisted ones. */
			return { ...base, repeatsPlanned: 12 };
		case "parallel-reps":
			/* MARKED RECONSTRUCTION (owner @101, R72): the REAL 10-run showcase
			   as if launched with --parallel-reps 3 — the header carries the
			   «parallel reps 3» load-profile badge + honest 429/retry note.
			   Only parallelReps is scenario data; runs/states/fields stay the
			   real persisted ones (a battle K>1 launch awaits the owner's go). */
			return { ...base, parallelReps: 3 };
		case "wide-20":
			/* MARKED RECONSTRUCTION (owner @360, R83): 20 reps × 20 fields. */
			return buildWideReport();
		case "no-data": {
			const small = buildStabilityReport(MATRIX_ID_3);
			return {
				...small,
				headline: {
					tone: "warning",
					sentence:
						"Snapshot older than code schema: per-run groups/fields not persisted (memberships NULL). The «which groups diverged» breakdown is unavailable. Recompute.",
					links: [{ label: "Recompute", drawer: "recompute" }],
				},
			};
		}
		case "running":
			/* RECONSTRUCTION: 2 still-running repeats over the real base. */
			return {
				...base,
				rollup: { runs: 10, done: 8, running: 2, error: 0 },
				headline: {
					tone: "info",
					sentence:
						"Runs in progress: 2 runs still executing. Matrix auto-refreshes; verdict over finished runs is preliminary.",
				},
				runs: base.runs.map((r, i) =>
					i >= 8
						? {
								...r,
								status: "running" as const,
								headline: {
									label: "No metric",
									value: null,
									source: "no metric",
								},
								coverage: { matched: 0, total: 68 },
								checks: { matched: 0, total: 3 },
								attempts: { ok: 0, total: 1 },
							}
						: r,
				),
				byRunCharts: {
					...base.byRunCharts,
					headline: base.runs.map((run, i) =>
						i >= 8
							? { label: "No metric", value: null, source: "no metric" }
							: run.headline,
					),
				},
				stepStatuses: base.stepStatuses.map((s) => ({
					...s,
					states: s.states.map(
						(st, j): PresenceState => (j >= 8 ? "running" : st),
					),
				})),
			};
		case "error":
			/* RECONSTRUCTION: measurement_error variant (real status=ok). */
			return {
				...base,
				headline: {
					tone: "error",
					sentence:
						"Grouping could not be measured: partition measurement_error (universe_mismatch). ARI is not shown — the number would be meaningless. Fix extract/spec.",
					links: [{ label: "Open errors", drawer: "partition" }],
				},
				partitionReport: base.partitionReport
					? {
							...base.partitionReport,
							status: "measurement_error",
							ari: { mean: 0, min: 0, max: 0 },
							f1: { mean: 0, min: 0, max: 0 },
							errors: [
								{
									code: "universe_mismatch",
									message: "declared universe differs across runs",
									runId: MATRIX_RUN_IDS[2],
									count: 12,
								},
								{
									code: "unknown_entity",
									message: "entity assigned but absent in universe",
									runId: MATRIX_RUN_IDS[6],
									entityId: "Косметологический центр",
								},
							],
						}
					: null,
			};
		case "not_computed":
			return {
				...base,
				freshness: { state: "not_computed", recompute: { available: true } },
				headline: {
					tone: "neutral",
					sentence:
						"Stability metrics not computed. Runs exist (10) but no saved report. Recompute is explicit.",
				},
				itemsTotal: 0,
				stableCount: 0,
				flakyCount: 0,
				neverCount: null,
				goldenRepeatability: null,
				runs: base.runs.map((r) => ({ ...r, coverage: null })),
				passAt1: 0,
				passAtM: 0,
				gap: 0,
				meanPairwiseSimilarity: null,
				identicalPairs: 0,
				totalPairs: 0,
				issues: [],
				fieldsData: {
					byItem: [],
					rawValues: [],
					constantFields: [],
					runOnlyValues: [],
				},
				partitionReport: null,
			};
		case "no-runs":
			return {
				...base,
				rollup: { runs: 0, done: 0, running: 0, error: 0 },
				freshness: { state: "not_computed" },
				headline: {
					tone: "neutral",
					sentence:
						"No runs. Need ≥2 runs on the same dataset — run a repeat in the probe.",
				},
				runs: [],
				issues: [],
				byRunCharts: { headline: [], durationS: [], costUsd: [] },
				stepStatuses: [],
				fieldsData: {
					byItem: [],
					rawValues: [],
					constantFields: [],
					runOnlyValues: [],
				},
				partitionReport: null,
				itemsTotal: 0,
				stableCount: 0,
				flakyCount: 0,
				neverCount: null,
				goldenRepeatability: null,
				passAt1: 0,
				passAtM: 0,
				gap: 0,
				meanPairwiseSimilarity: null,
				identicalPairs: 0,
				totalPairs: 0,
			};
	}
}

export const MATRIX_REPORT = buildStabilityReport(MATRIX_ID_10);

/* ============================================================
   Compare — REAL pair 61751aa0 (A) → a1a74ab5 (B)
   ============================================================ */

export type { CompareScenario };

/** Item-level diff DERIVED from the two persisted reports (aligned by
 *  goldenId) + run-only sets — real data, the backend aggregate is pending
 *  (gap #10). No invented rows. */
function realItemDiff(): CompareResult["itemDiff"] {
	const a = RG_B; // base A = 61751aa0
	const b = RG_A; // run B = a1a74ab5
	const rows: CompareResult["itemDiff"]["rows"] = [];
	let added = 0,
		removed = 0,
		moved = 0,
		unchanged = 0;
	const byIdB = new Map(b.rows.map((r) => [r.goldenId, r]));
	for (const ra of a.rows) {
		const rb = byIdB.get(ra.goldenId);
		if (!rb) continue;
		const ga = ra.matched ? String(ra.candidateFields?.group ?? "—") : null;
		const gb = rb.matched ? String(rb.candidateFields?.group ?? "—") : null;
		if (ra.matched && !rb.matched) {
			removed++;
			rows.push({ name: ra.goldenText, change: "removed", a: ga, b: null });
		} else if (!ra.matched && rb.matched) {
			added++;
			rows.push({ name: ra.goldenText, change: "added", a: null, b: gb });
		} else if (ra.matched && rb.matched && ga !== gb) {
			moved++;
			rows.push({ name: ra.goldenText, change: "moved", a: ga, b: gb });
		} else if (ra.matched && rb.matched) unchanged++;
	}
	const runOnlyA = new Set(a.runOnly.map((r) => r.text));
	const runOnlyB = new Set(b.runOnly.map((r) => r.text));
	for (const t of runOnlyB)
		if (!runOnlyA.has(t)) {
			added++;
			rows.push({ name: t, change: "added", a: null, b: "run-only" });
		}
	for (const t of runOnlyA)
		if (!runOnlyB.has(t)) {
			removed++;
			rows.push({ name: t, change: "removed", a: "run-only", b: null });
		}
	return { removed, added, moved, unchanged, rows };
}

export function compareResult(
	scenario: CompareScenario = "comparable",
): CompareResult {
	const guard = scenario === "guard";
	const b: RunSummary = guard
		? { ...RUN_A, probeHash: PROBE_HASH_PREV }
		: RUN_A;
	const itemDiff = realItemDiff();
	const costA = REAL.runs.find((r) => r.id === RUN_B_ID)!.costUsd;
	const costB = REAL.runs.find((r) => r.id === RUN_A_ID)!.costUsd;
	const durA = msBetween(
		RUN_B.startedAt,
		REAL.runs.find((r) => r.id === RUN_B_ID)!.finishedAt,
	);
	const durB = msBetween(
		RUN_A.startedAt,
		REAL.runs.find((r) => r.id === RUN_A_ID)!.finishedAt,
	);
	return {
		a: RUN_B,
		b,
		comparability: {
			sameDataset: true,
			sameGolden: true,
			sameHash: !guard,
			guards: guard
				? [
						`probe_hash A (${PROBE_HASH}) ≠ B (${PROBE_HASH_PREV}) — quality delta is not trustworthy; pick a run of the same version`,
					]
				: [],
		},
		verdict: guard
			? {
					tone: "warning",
					sentence:
						"Comparison in question: runs on different definition versions. Numbers shown but the quality delta is not trustworthy.",
					links: [{ label: "Open definition diff", drawer: "compare" }],
				}
			: {
					tone: "success",
					/* REAL narrative (§5.13): more zones +7, more dropped +8,
					   coverage unchanged, and CHEAPER ($0.0284 → $0.0116). */
					sentence: `More zones extracted (64 → 71, +7) and more dropped (26 → 34, +8) at the same coverage 65/68 — and cheaper: ${usd(costA)} → ${usd(costB)}, ${secs(durA)} → ${secs(durB)}.`,
					links: [
						{ label: "Regressions only", drawer: "compare" },
						{ label: "Item-level diff", drawer: "compare" },
					],
				},
		counters: { improved: itemDiff.added, regressed: itemDiff.removed },
		checkFlips: 0,
		changedSteps: ZONE_PIPELINE.filter((s) => {
			const da = REAL.runDetails[RUN_B_ID].steps.find((x) => x.id === s.id);
			const db = REAL.runDetails[RUN_A_ID].steps.find((x) => x.id === s.id);
			return (
				da?.inputBlob !== db?.inputBlob || da?.outputBlob !== db?.outputBlob
			);
		}).length,
		metricsAB: [
			{ name: "clean-dedup-counts.zones", a: 64, b: 71, delta: 7 },
			{
				name: "clean-dedup-counts.dropped",
				a: 26,
				b: 34,
				delta: 8,
				invert: true,
			},
			{ name: "clean-dedup-counts.groups", a: 8, b: 8, delta: 0 },
			{
				name: "infrastructure.cost",
				a: round4(costA),
				b: round4(costB),
				delta: round4(costB - costA),
				invert: true,
				origin: "infrastructure",
			},
			{
				name: "infrastructure.durationS",
				a: round4(durA / 1000),
				b: round4(durB / 1000),
				delta: round4((durB - durA) / 1000),
				invert: true,
				origin: "infrastructure",
			},
		],
		goldenAB: [
			{
				measure: "matched",
				a: RG_B.totals.matched,
				b: RG_A.totals.matched,
				delta: 0,
			},
			{
				measure: "missing",
				a: RG_B.totals.missing,
				b: RG_A.totals.missing,
				delta: 0,
			},
			{
				measure: "run-only",
				a: RG_B.totals.runOnlyClusters,
				b: RG_A.totals.runOnlyClusters,
				delta: 0,
			},
			{
				measure: "run-only near-misses",
				a: RG_B.totals.runOnlyLinked,
				b: RG_A.totals.runOnlyLinked,
				delta: RG_A.totals.runOnlyLinked - RG_B.totals.runOnlyLinked,
			},
		],
		itemDiff,
		stepDiffs: ZONE_PIPELINE.map((s) => {
			const da = REAL.runDetails[RUN_B_ID].steps.find((x) => x.id === s.id)!;
			const db = REAL.runDetails[RUN_A_ID].steps.find((x) => x.id === s.id)!;
			/* Δ item counts where the real result gives them (zones 64→71);
			   input universe is the same 140 for both runs. */
			const outDelta = ["clean-group", "collect", "group", "assemble"].includes(
				s.id,
			)
				? 7
				: 0;
			return {
				stepId: s.id,
				deltaIn: 0,
				deltaOut: outDelta,
				changed:
					da.inputBlob !== db.inputBlob || da.outputBlob !== db.outputBlob,
			};
		}),
		resultDiffCount: REAL.compareDerived.resultDiffCount, // REAL full count, no cap
	};
}

/* ============================================================
   Dataset detail — real preview files (lazy blobs)
   ============================================================ */

export type { DatasetScenario };

export function datasetDetail(
	ref: string,
	scenario: DatasetScenario = "present",
): DatasetDetail | null {
	const d = DATASETS.find((x) => x.ref === ref);
	if (!d) return null;
	const absent = scenario === "absent";
	const noRuns = scenario === "no-runs";
	const preview = REAL.datasetPreviews[ref];
	const runsUsing = noRuns
		? []
		: REAL.runs
				.filter((r) => r.datasetRef === ref)
				.map((r) => ({ runId: r.id, probeId: r.probeId, status: r.status }));
	return {
		...d,
		runs: noRuns ? 0 : d.runs,
		preview:
			absent || !preview?.exists
				? { exists: false }
				: {
						exists: true,
						json: bref(preview.jsonBlob), // REAL file content (inflated lazily)
						structure: {
							items: preview.structure?.items ?? 0,
							fields: preview.structure?.fields ?? [],
							source: ref,
						},
					},
		runsUsing,
	};
}

/* ============================================================
   Probes — real rollups / costs / trends
   ============================================================ */

/** Honest trend: coverage of the latest 12 runs, null where no persisted
 *  run_golden report exists (only 3 of 173 zone runs have one — §5.10). */
function trendOf(pid: string): (number | null)[] {
	return REAL.runs
		.filter((r) => r.probeId === pid)
		.slice(0, 12)
		.map((r) => (r.coverage ? r.coverage.matched / r.coverage.total : null));
}

const PROBE_DESCRIPTIONS: Record<string, string> = Object.fromEntries(
	Object.entries(REAL.otherProbeDefs).map(([pid, d]) => [
		pid,
		d.content.description,
	]),
);
PROBE_DESCRIPTIONS[PROBE_ID] = CURRENT_DEF.content.description;

function probeDatasets(pid: string): { ref: string; label: string }[] {
	const refs = [
		...new Set(
			REAL.runs.filter((r) => r.probeId === pid).map((r) => r.datasetRef),
		),
	];
	return refs.map((ref) => ({ ref, label: datasetLabelOf(ref) }));
}

export const PROBE_SUMMARIES: ProbeSummary[] = Object.keys(REAL.probeStats).map(
	(pid) => {
		const st = REAL.probeStats[pid];
		const latestReport = REAL.runs.find(
			(r) => r.probeId === pid && r.coverage != null,
		);
		const rg = latestReport ? REAL.runGolden[latestReport.id]?.report : null;
		return {
			id: pid,
			description: PROBE_DESCRIPTIONS[pid] ?? pid,
			datasets: probeDatasets(pid),
			latestRun: st.latestRun,
			runsTotal: st.runs,
			runsOk: st.done,
			versions: st.versions,
			coverage: latestReport?.coverage ?? null,
			ari: rg?.partition?.ari ?? null,
			costUsd: round4(st.costLatest12Done), // Σ attempts of latest 12 done (REAL)
			regression: false, // no persisted baseline series — not invented
			stale: pid === PROBE_ID, // documented: zone reports stale (§0.2)
			trend: trendOf(pid),
		};
	},
);

export const COVERAGE_TREND = trendOf(PROBE_ID);

/* Lightweight pipelines for the other 5 probes — RECONSTRUCTION marked
   (probe-config-variability inventory; their definition snapshots hold the
   graph, but purposes/field rules live in code). */
const GENERIC_PIPELINES: Record<string, StepContract[]> = {
	"zone.extract-batched": [
		{
			id: "start-extraction",
			pattern: "adapt",
			purpose: "Normalize source into batches",
			inputSchema: { type: "object" },
			outputSchema: { type: "object" },
		},
		{
			id: "extract",
			pattern: "batch",
			purpose: "LLM: extract zone mentions per batch",
			llm: true,
			agent: "zone-extractor",
			prompt: "Extract zone mentions with evidence spans.",
			allowedSets: ["sourceId"],
			validators: ["coverage"],
			inputSchema: { type: "object" },
			outputSchema: { type: "object" },
			children: [
				{
					id: "extract-item",
					pattern: "batch",
					purpose: "Extract one batch",
					llm: true,
					inputSchema: { type: "object" },
					outputSchema: { type: "object" },
				},
			],
		},
		{
			id: "merge-mentions",
			pattern: "reduce",
			purpose: "Merge mention batches",
			inputSchema: { type: "object" },
			outputSchema: { type: "object" },
		},
	],
	"zone.images": [
		{
			id: "classify-images",
			pattern: "inferenceThenApply",
			purpose: "Multimodal: classify zone photos",
			llm: true,
			agent: "zone-image-classifier",
			prompt: "Classify each photo by zone and action.",
			inputSchema: { type: "object" },
			outputSchema: { type: "object" },
		},
	],
	"service.clean-dedup": [
		{
			id: "pre-pass",
			pattern: "adapt",
			purpose: "Normalize source",
			inputSchema: { type: "object" },
			outputSchema: { type: "object" },
		},
		{
			id: "embed",
			pattern: "embed",
			purpose: "Embed names",
			inputSchema: { type: "object" },
			outputSchema: { type: "object" },
		},
		{
			id: "cluster",
			pattern: "cluster",
			purpose: "Cluster candidates",
			inputSchema: { type: "object" },
			outputSchema: { type: "object" },
		},
		{
			id: "dedup-cluster",
			pattern: "batch",
			purpose: "LLM dedup per cluster",
			llm: true,
			agent: "service-clean-dedup",
			prompt: "Deduplicate service candidates; keep evidence.",
			allowedSets: ["candidateId", "groupId", "zoneId"],
			validators: ["candidate-conservation"],
			inputSchema: { type: "object" },
			outputSchema: { type: "object" },
			children: [
				{
					id: "dedup-item",
					pattern: "batch",
					purpose: "Dedup one cluster",
					llm: true,
					inputSchema: { type: "object" },
					outputSchema: { type: "object" },
				},
				{
					id: "verify-item",
					pattern: "batch",
					purpose: "Verify evidence",
					inputSchema: { type: "object" },
					outputSchema: { type: "object" },
				},
			],
		},
		{
			id: "merge",
			pattern: "reduce",
			purpose: "Merge clusters",
			inputSchema: { type: "object" },
			outputSchema: { type: "object" },
		},
		{
			id: "collect",
			pattern: "reduce",
			purpose: "Collect services",
			inputSchema: { type: "object" },
			outputSchema: { type: "object" },
		},
	],
	"service.definitions": [
		{
			id: "start-definitions",
			pattern: "adapt",
			purpose: "Normalize sources",
			inputSchema: { type: "object" },
			outputSchema: { type: "object" },
		},
		{
			id: "define",
			pattern: "batch",
			purpose: "LLM: define service candidates",
			llm: true,
			agent: "service-definitions",
			prompt: "Define canonical services from sources.",
			allowedSets: ["sourceId"],
			validators: ["coverage"],
			inputSchema: { type: "object" },
			outputSchema: { type: "object" },
			children: [
				{
					id: "define-item",
					pattern: "batch",
					purpose: "Define one source",
					llm: true,
					inputSchema: { type: "object" },
					outputSchema: { type: "object" },
				},
			],
		},
		{
			id: "define-retry",
			pattern: "batch",
			purpose: "LLM: retry failed definitions",
			llm: true,
			agent: "service-definitions",
			prompt: "Retry definition with repair feedback.",
			allowedSets: ["sourceId"],
			inputSchema: { type: "object" },
			outputSchema: { type: "object" },
			children: [
				{
					id: "retry-item",
					pattern: "batch",
					purpose: "Retry one source",
					llm: true,
					inputSchema: { type: "object" },
					outputSchema: { type: "object" },
				},
			],
		},
		{
			id: "merge-results",
			pattern: "reduce",
			purpose: "Merge definition batches",
			inputSchema: { type: "object" },
			outputSchema: { type: "object" },
		},
		{
			id: "collect-definitions",
			pattern: "reduce",
			purpose: "Collect candidates",
			inputSchema: { type: "object" },
			outputSchema: { type: "object" },
		},
	],
	"service.extraction": [
		{
			id: "start-extraction",
			pattern: "adapt",
			purpose: "Normalize source",
			inputSchema: { type: "object" },
			outputSchema: { type: "object" },
		},
		{
			id: "extract",
			pattern: "batch",
			purpose: "LLM: extract services",
			llm: true,
			agent: "service-extractor",
			prompt: "Extract services with schedule and terms.",
			allowedSets: ["sourceId", "groupId", "zoneId"],
			validators: ["coverage"],
			inputSchema: { type: "object" },
			outputSchema: { type: "object" },
			children: [
				{
					id: "extract-item",
					pattern: "batch",
					purpose: "Extract one batch",
					llm: true,
					inputSchema: { type: "object" },
					outputSchema: { type: "object" },
				},
			],
		},
		{
			id: "collect-extraction",
			pattern: "reduce",
			purpose: "Collect extraction",
			inputSchema: { type: "object" },
			outputSchema: { type: "object" },
		},
	],
};

/* Service field rules — RECONSTRUCTION from probe code (probe-config-
   variability §1.1); not persisted in definition snapshots. */
const SERVICE_FIELD_RULES: FieldRule[] = [
	{
		field: "name",
		type: "embedding",
		threshold: 0.85,
		rule: "embedding ≥ 0.85",
		method: "cosineKernel (cosine) on name embeddings",
	},
	{
		field: "groupId",
		type: "fn",
		threshold: 0.5,
		rule: "probe-owned exact group gate (run↔run)",
		method: "runOnlyExact(groupId): exact equality, golden pairs exempt",
	},
	{
		field: "zoneId",
		type: "fn",
		threshold: 0.5,
		rule: "probe-owned exact zone gate (run↔run)",
		method: "runOnlyExact(zoneId): exact equality, golden pairs exempt",
	},
	{
		field: "evidence",
		type: "set",
		threshold: 0.5,
		rule: "set overlap ≥ 0.5",
		method: "Jaccard over evidence sourceId sets",
	},
	{
		field: "schedule",
		type: "fn",
		threshold: 0.5,
		rule: "canonical schedule-set score ≥ 0.5",
		method:
			"metricSetScore: canonical semantic keys (6 subfields), set Jaccard",
	},
	{
		field: "terms",
		type: "fn",
		threshold: 0.5,
		rule: "canonical terms-set score ≥ 0.5",
		method:
			"metricSetScore: canonical semantic keys (11 subfields), set Jaccard",
	},
];

const SCHEDULE_SUBFIELDS = [
	"label",
	"daysOfWeek",
	"slots",
	"text",
	"validFrom",
	"validTo",
];
const TERM_SUBFIELDS = [
	"inclusionStatus",
	"price",
	"unit",
	"unitNote",
	"limitNote",
	"conditions",
	"appliesTo",
	"observedAt",
	"quantityLimit",
	"validFrom",
	"validTo",
];

const NESTED_EXAMPLE: NonNullable<ProbeDefinition["nestedExample"]> = {
	fields: [
		...SCHEDULE_SUBFIELDS.map(
			(f): FieldRule => ({
				field: `schedule.${f}`,
				type: "normalized",
				threshold: 1,
				rule: "canonical semantic key",
				method:
					"canonicalMetricKey (sorted keys; slots canonical, text dropped when slots present)",
			}),
		),
		...TERM_SUBFIELDS.map(
			(f): FieldRule => ({
				field: `terms.${f}`,
				type: "normalized",
				threshold: 1,
				rule: "canonical semantic key",
				method: "canonicalMetricKey (sorted keys)",
			}),
		),
	],
	objects: [
		{
			name: "schedule[0]",
			rows: [
				{ key: "label", value: "Вечер танцев" },
				{ key: "daysOfWeek", value: "[1, 2, 3, 4, 5, 6]" },
				{ key: "slots", value: "[{ startMinute: 1260, endMinute: 1350 }]" },
				{
					key: "text",
					value: "Ежедневно, кроме воскресенья, с 21:00 до 22:30",
				},
				{ key: "validFrom", value: "null" },
				{ key: "validTo", value: "null" },
			],
		},
		{
			name: "terms[0]",
			rows: [
				{ key: "inclusionStatus", value: "included" },
				{ key: "price", value: "1500" },
				{ key: "unit", value: "₽" },
				{ key: "unitNote", value: "за сеанс" },
				{ key: "limitNote", value: "null" },
				{ key: "conditions", value: "по назначению врача" },
				{ key: "appliesTo", value: "взрослые" },
				{ key: "observedAt", value: "2026-11-18" },
				{ key: "quantityLimit", value: "10" },
				{ key: "validFrom", value: "null" },
				{ key: "validTo", value: "null" },
			],
		},
	],
};

export function probeDefinition(id: string): ProbeDefinition {
	if (id === PROBE_ID) {
		return {
			fields: ZONE_FIELD_RULES,
			resolvedIdentity: "join of all fields (runtime default)",
			pipeline: ZONE_PIPELINE,
			partition: ZONE_PARTITION, // single spec (0…1), §8.3
			checks: ZONE_CHECKS,
			golden: GOLDEN_BINDING,
			/* R47: input = REAL persisted workflow.input; output = schema of the
			   REAL result artifact (output schema is not persisted — gap). */
			inputSchema: REAL.probeSchemas.input,
			outputSchema: REAL.probeSchemas.output,
		};
	}
	const service = id.startsWith("service.");
	const golden: GoldenBinding =
		id === "zone.extract-batched" || id === "zone.images"
			? GOLDEN_BINDINGS["no-binding"]
			: id === "service.definitions"
				? {
						bound: true,
						kind: "file",
						target: "service-definition-golden.json",
						status: "approved",
						asOf: "2026-11-18",
						itemsCount: 50,
						fileAvailable: true,
					}
				: {
						bound: true,
						kind: "file",
						target: "service-metrics-golden.json",
						status: "draft",
						asOf: "2026-11-18",
						itemsCount: id === "service.clean-dedup" ? 61 : 60,
						fileAvailable: true,
					};
	const fields: FieldRule[] =
		id === "zone.extract-batched"
			? [
					{
						field: "name",
						type: "embedding",
						threshold: 0.85,
						rule: "embedding ≥ 0.85",
						method: "cosineKernel (cosine)",
					},
					{
						field: "evidence",
						type: "set",
						threshold: 0.5,
						rule: "set overlap ≥ 0.5",
						method: "Jaccard over evidence sets",
					},
				]
			: id === "zone.images"
				? [
						{
							field: "imageId",
							type: "exact",
							threshold: 1,
							rule: "exact",
							method: "exact string equality",
						},
						{
							field: "action",
							type: "exact",
							threshold: 1,
							rule: "exact",
							method: "exact string equality",
						},
					]
				: id === "service.definitions"
					? SERVICE_FIELD_RULES.filter(
							(f) => f.field === "name" || f.field === "evidence",
						)
					: SERVICE_FIELD_RULES;
	const checks: CheckContract[] =
		id === "zone.images"
			? [
					{
						name: "image-id-conservation",
						desc: "Every input image ID survives into the result.",
						rule: "set(input.imageId) == set(output.imageId)",
						threshold: "exact set equality",
						details: "details_json: missing[] / extra[]",
					},
				]
			: id === "service.clean-dedup"
				? [
						{
							name: "candidate-conservation",
							desc: "Every input candidate ID survives into the result.",
							rule: "set(input.candidateId) == set(output.candidateId)",
							threshold: "exact set equality",
							details: "details_json: missing[] / extra[]",
						},
					]
				: [COVERAGE_CHECK];
	return {
		fields,
		resolvedIdentity:
			id === "zone.images"
				? "imageId"
				: service || id === "zone.extract-batched"
					? "name"
					: "join of all fields (runtime default)",
		pipeline: GENERIC_PIPELINES[id] ?? [],
		partition: null, // only zone.clean-dedup declares a partition
		checks,
		golden,
		inputSchema: REAL.otherProbeDefs[id]?.content.workflow?.input ?? null,
		outputSchema: null, // not persisted for other probes (honest no-data)
		...(id === "service.clean-dedup" || id === "service.extraction"
			? { nestedExample: NESTED_EXAMPLE }
			: {}),
	};
}

/* ---------- Probe detail + scenarios ---------- */

export type { ProbeScenario };

function baseProbeDetail(): ProbeDetail {
	const st = REAL.probeStats[PROBE_ID];
	const latest = REAL.runs.find((r) => r.id === RUN_A_ID)!;
	const rg = RUN_GOLDEN_A;
	return {
		id: PROBE_ID,
		hash: PROBE_HASH,
		description: CURRENT_DEF.content.description,
		model: MODEL,
		dataset: { ref: DATASET_REF, ...datasetMeta(DATASET_REF) },
		rollup: {
			runs: st.runs,
			done: st.done,
			error: st.error,
			aborted: st.aborted,
			running: st.running,
		},
		status: st.latestRun?.status ?? "done",
		freshness: STALE_FRESHNESS(REAL.runGolden[RUN_A_ID].computedAt),
		golden: GOLDEN_BINDING,
		headline: {
			tone: "warning",
			/* R63 (@572): stale badge + reasons — только в freshness strip;
			   вердикт несёт решение (saved numbers), без дубля причин. */
			sentence: `Saved numbers from the last computation: ${rg.totals.matched} of ${rg.totals.golden} reference zones found (ARI ${rg.partition!.ari.toFixed(3)}), ${rg.totals.missing} missing. Runs: ${st.done} of ${st.runs} done, ${st.error} error, ${st.aborted} aborted, ${st.running} orphan running.`,
			links: [
				{ label: "Review blind spots", drawer: "issues" },
				{ label: "Open latest run", to: `/runs/${RUN_A_ID}` },
			],
		},
		qualityKpis: [
			{
				label: "Found from reference",
				termKey: "coverage",
				value: `${rg.totals.matched}/${rg.totals.golden}`,
				meter: {
					kind: "ratio",
					value: rg.totals.matched / rg.totals.golden,
					threshold: 0.95,
				},
				secondary: `${rg.totals.missing} missing (threshold 95%)`,
				link: { label: "open Golden →", to: `/runs/${RUN_A_ID}?tab=golden` },
			},
			{
				label: "Grouping agreement",
				termKey: "ari",
				value: round4(rg.partition!.ari),
				meter: { kind: "ari", value: rg.partition!.ari },
				secondary: "near-identical",
				link: { label: "which groups diverged →", drawer: "partition" },
			},
			{
				label: "Contract checks",
				termKey: "checks",
				value: "3/3",
				meter: { kind: "ratio", value: 1 },
				secondary:
					"zone-id-conservation, nonempty-evidence, valid-group-references",
			},
		],
		processKpis: [
			{
				label: "Cost",
				termKey: "cost",
				value: usd(st.costLatest12Done),
				secondary: "latest 12 done runs",
			},
			{ label: "Versions", value: st.versions },
			{
				label: "Attempts",
				termKey: "attempts",
				value: `${latest.attempts.ok}/${latest.attempts.total} ok`,
			},
			{
				label: "Duration",
				termKey: "duration",
				value: secs(msBetween(latest.startedAt, latest.finishedAt)),
			},
		],
		definition: probeDefinition(PROBE_ID),
	};
}

export function probeDetailScenario(
	id: string,
	scenario: ProbeScenario = "done-fresh",
): ProbeDetail | null {
	if (id !== PROBE_ID) {
		const summary = PROBE_SUMMARIES.find((p) => p.id === id);
		if (!summary) return null;
		const st = REAL.probeStats[id];
		return {
			id,
			hash: (REAL.otherProbeDefs[id]?.hash ?? "").slice(0, 8),
			description: summary.description,
			model: MODEL,
			dataset: (() => {
				const ref = summary.datasets[0]?.ref ?? "";
				return ref
					? { ref, ...datasetMeta(ref) }
					: { ref, label: "", note: "" };
			})(),
			rollup: {
				runs: st.runs,
				done: st.done,
				error: st.error,
				aborted: st.aborted,
				running: st.running,
			},
			status: summary.latestRun?.status ?? "done",
			freshness: null, // live freshness check for other probes not exposed yet
			golden: probeDefinition(id).golden,
			headline:
				summary.latestRun?.status === "error"
					? {
							tone: "error",
							sentence:
								"Latest run failed: model call error. Partial data, no verdict.",
						}
					: summary.latestRun?.status === "running"
						? { tone: "info", sentence: "Run in progress. No verdict yet." }
						: {
								tone: "success",
								sentence: `Probe is healthy: ${summary.runsOk} of ${summary.runsTotal} runs successful.`,
							},
			qualityKpis: summary.coverage
				? [
						{
							label: "Found from reference",
							termKey: "coverage",
							value: `${summary.coverage.matched}/${summary.coverage.total}`,
							meter: {
								kind: "ratio",
								value: summary.coverage.matched / summary.coverage.total,
								threshold: 0.95,
							},
							secondary: `${summary.coverage.total - summary.coverage.matched} missing`,
						},
						...(summary.ari != null
							? [
									{
										label: "Grouping agreement",
										termKey: "ari",
										value: round4(summary.ari),
										meter: { kind: "ari" as const, value: summary.ari },
									},
								]
							: []),
					]
				: [],
			processKpis: [
				{
					label: "Cost",
					termKey: "cost",
					value: usd(summary.costUsd),
					secondary: "latest 12 done runs",
				},
				{ label: "Versions", value: summary.versions },
			],
			definition: probeDefinition(id),
		};
	}
	const base = baseProbeDetail();
	switch (scenario) {
		case "done-fresh":
			return base; // real state = stale
		case "done-stale":
			return base;
		case "running":
			return {
				...base,
				status: "running",
				headline: {
					tone: "info",
					sentence: `Run in progress: ${base.rollup.running} orphan running run (79de84db, since 23.11). Partial results appear as ready.`,
				},
				qualityKpis: [],
			};
		case "error":
			return {
				...base,
				status: "error",
				headline: {
					tone: "error",
					sentence: `${base.rollup.error} error runs in the journal. Latest run done; open the runs list to inspect failures.`,
					links: [{ label: "Open latest run", to: `/runs/${RUN_A_ID}` }],
				},
				qualityKpis: [],
			};
		case "not_computed":
			return {
				...base,
				freshness: { state: "not_computed", recompute: { available: true } },
				headline: {
					tone: "neutral",
					sentence:
						"Quality reports not computed. Runs exist but run_golden/matrix reports are not saved yet. Recompute is explicit.",
				},
				qualityKpis: [],
			};
		case "no-reference":
			return {
				...base,
				golden: GOLDEN_BINDINGS["no-binding"],
				definition: {
					...base.definition,
					golden: GOLDEN_BINDINGS["no-binding"],
				},
				headline: {
					tone: "neutral",
					sentence:
						"No reference bound. Stability measures run-to-run repeatability only. Bind a golden to see coverage.",
					links: [{ label: "Bind golden", drawer: "golden" }],
				},
				qualityKpis: [
					{
						label: "Run-to-run repeatability",
						termKey: "passAtM",
						value: "29.4%",
						meter: { kind: "ratio", value: MATRIX_REPORT.passAtM },
						secondary: "matrix -231835, no reference view",
					},
				],
			};
		case "no-runs":
			return {
				...base,
				rollup: { runs: 0, done: 0, error: 0, aborted: 0, running: 0 },
				freshness: null,
				headline: null,
				qualityKpis: [],
				processKpis: [],
			};
		case "validation":
			/* RECONSTRUCTION (R75): a definition-validation state variant.
			   The REAL zone.extract-batched passes `aqven probe validate`;
			   these items are scenario data shaped EXACTLY like the
			   probe-validate.ts projection (code/message/path/section). */
			return {
				...base,
				validation: {
					issues: [
						{
							code: "content-hash-coverage",
							message:
								"agent[0] has no model — scenario reconstruction",
							path: "content.agents[0].model",
							section: "pipeline",
						},
						{
							code: 'inference "zone-extract"',
							message:
								'allowed set "sourceId" is declared but has no allowedField marker in the output schema',
							path: "inferences.zone-extract.allowedSets.sourceId",
							section: "pipeline",
						},
						{
							code: "golden-alignment",
							message:
								'golden item "Бассейн" has no compare field "kind" (exact) — the field gate would silently zero matching',
							path: "golden.file",
							section: "golden",
						},
					],
					warnings: [
						{
							code: "",
							message:
								"stability field \"name\" threshold 0.85 is below the project default 0.9 — scenario reconstruction",
							section: "fields",
						},
					],
				},
			};
	}
}

/* ============================================================
   Versions — REAL 25 hashes, labels v2–v7 (not v25…v1)
   ============================================================ */

export const PROBE_VERSIONS: ProbeVersion[] = [
	...REAL.definitionsByProbe[PROBE_ID],
]
	.reverse()
	.map((d, i) => ({
		label: `v${d.version}${i === 0 ? " (current)" : ""}`,
		hash: d.hash.slice(0, 8),
		date: d.createdAt,
		changes: d.changes, // derived from the REAL content_json diff
	}));

/* ---------- Version diffs (R39) — REAL content_json snapshots ---------- */

export type { VersionDiff, VersionDiffLine };

/** Classic LCS line diff — context / added / removed, deterministic. */
function diffLines(oldText: string, newText: string): VersionDiffLine[] {
	if (oldText === "" && newText === "") return [];
	if (oldText === newText)
		return newText
			.split("\n")
			.map((text) => ({ kind: "context" as const, text }));
	if (oldText === "")
		return newText
			.split("\n")
			.map((text) => ({ kind: "added" as const, text }));
	if (newText === "")
		return oldText
			.split("\n")
			.map((text) => ({ kind: "removed" as const, text }));
	const a = oldText.split("\n");
	const b = newText.split("\n");
	const n = a.length;
	const m = b.length;
	const dp: number[][] = Array.from({ length: n + 1 }, () =>
		new Array<number>(m + 1).fill(0),
	);
	for (let i = n - 1; i >= 0; i--) {
		for (let j = m - 1; j >= 0; j--) {
			dp[i][j] =
				a[i] === b[j]
					? dp[i + 1][j + 1] + 1
					: Math.max(dp[i + 1][j], dp[i][j + 1]);
		}
	}
	const out: VersionDiffLine[] = [];
	let i = 0;
	let j = 0;
	while (i < n && j < m) {
		if (a[i] === b[j]) {
			out.push({ kind: "context", text: b[j] });
			i++;
			j++;
		} else if (dp[i + 1][j] >= dp[i][j + 1]) {
			out.push({ kind: "removed", text: a[i] });
			i++;
		} else {
			out.push({ kind: "added", text: b[j] });
			j++;
		}
	}
	while (i < n) out.push({ kind: "removed", text: a[i++] });
	while (j < m) out.push({ kind: "added", text: b[j++] });
	return out;
}

export function versionDiff(hash: string): VersionDiff | null {
	const defs = REAL.definitionsByProbe[PROBE_ID];
	const idx = defs.findIndex(
		(d) => d.hash.slice(0, 8) === hash || d.hash === hash,
	);
	if (idx < 0) return null;
	const cur = defs[idx];
	const prev = idx > 0 ? defs[idx - 1] : null;
	const lines = diffLines(
		prev ? JSON.stringify(prev.content, null, 2) : "",
		JSON.stringify(cur.content, null, 2),
	);
	const v = PROBE_VERSIONS.find((x) => x.hash === cur.hash.slice(0, 8))!;
	return {
		hash: cur.hash.slice(0, 8),
		label: v.label,
		date: cur.createdAt,
		summary: cur.changes,
		added: lines.filter((l) => l.kind === "added").length,
		removed: lines.filter((l) => l.kind === "removed").length,
		lines,
		definition: cur.content,
		contractIncomplete: true, // stability/golden/checks not in the snapshot
	};
}

/* ============================================================
   Overview — attention derived from real probe data
   ============================================================ */

export function overviewData(page = 1, perPage = 10): OverviewData {
	return {
		attention: {
			regressions: PROBE_SUMMARIES.filter((p) => p.regression).length,
			staleReports: PROBE_SUMMARIES.filter((p) => p.stale).length,
			errorProbes: PROBE_SUMMARIES.filter(
				(p) => p.latestRun?.status === "error",
			).length,
		},
		probes: PROBE_SUMMARIES,
		runs: paginate(ALL_RUNS, page, perPage),
		datasets: { items: DATASETS, total: DATASETS.length },
	};
}

/* ============================================================
   Launch configs (R38) — mock NEVER launches; gates are REAL data
   ============================================================ */

export function runConfigOptions(kind: RunKind): RunConfigOptions {
	return {
		datasetRef: DATASET_REF,
		kind,
		smokeLimit: kind === "smoke" ? 10 : undefined,
		retry: "standard",
		variant: undefined,
		force: false,
		smokeGate: {
			satisfied: REAL.smokeGate != null,
			...(REAL.smokeGate
				? {
						latestSmoke: {
							status: REAL.smokeGate.status,
							probeHash: REAL.smokeGate.probeHash.slice(0, 8),
							at: REAL.smokeGate.at,
						},
					}
				: {}),
		},
		/* Owner acceptance gate (§8.5): separate record; real state = 0 records
		   → Launch stays disabled until the owner personally accepts. */
		ownerAcceptance: { accepted: false, record: null },
	};
}

export function matrixConfigOptions(): MatrixConfigOptions {
	return {
		datasetRef: DATASET_REF,
		repeats: 10,
		retry: "standard",
		matrixIdPreview: `stab-${PROBE_ID}-${new Date().toISOString().slice(0, 10)}${new Date().toISOString().slice(11, 16).replace(":", "")}`,
		ownerAcceptance: { accepted: false, record: null },
	};
}

/** Variant type re-export convenience for config forms. */
export type { Variant };
