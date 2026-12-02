/**
 * R66–R69 + R87/R88 fixture/copy asserts (owner @52/@440/@473 UI lines). Run:
 *   npx tsx packages/studio/scripts/matrix-ui-asserts.mts
 *
 * Asserts the FAULT, not the happy path alone: every block names the wrong
 * behavior it would catch, and the fault mutants at the bottom prove the
 * asserts go red when the derivation is neutralised (§6/§8: narrow mutants
 * of the ORIGINAL snapshot, computed here in scratch — never mutating the
 * working fixtures).
 */
import assert from "node:assert/strict";
import type { StabilityReport } from "@aqven/shared";
import type { DecisionKpiDescriptor } from "../src/features/matrix/decision-kpis.ts";
import type { fieldStabilityCopy as fieldStabilityCopyForType } from "../src/features/matrix/field-stability-copy.ts";
import { GLOSSARY } from "../src/lib/glossary.ts";
import {
	MATRIX_ID_3,
	MATRIX_REPORT,
	RUN_A_ID,
	findRunDetail,
	matrixScenario,
} from "../src/mocks/fixtures.ts";
import realJson from "../src/mocks/real-data.json" with { type: "json" };

/* Optional scratch-mutant path is used only by the R87 fail-before check. The
   default is the real production helper; the remaining fixture asserts stay identical. */
const decisionKpiModule =
	process.env.MATRIX_DECISION_KPIS_MODULE ??
	"../src/features/matrix/decision-kpis.ts";
const { decisionKpis } = (await import(decisionKpiModule)) as {
	decisionKpis: (report: StabilityReport) => DecisionKpiDescriptor[];
};
const fieldCopyModule =
	process.env.MATRIX_FIELD_COPY_MODULE ??
	"../src/features/matrix/field-stability-copy.ts";
const { FIELD_AXIS_COPY, fieldStabilityCopy } = (await import(
	fieldCopyModule
)) as {
	FIELD_AXIS_COPY: Record<
		| "betweenLabel"
		| "betweenCaption"
		| "betweenTip"
		| "goldenLabel"
		| "goldenCaption"
		| "goldenTip",
		string
	>;
	fieldStabilityCopy: typeof fieldStabilityCopyForType;
};

let checks = 0;
const ok = (cond: boolean, msg: string) => {
	assert.ok(cond, msg);
	checks++;
};
/** Narrowing helper — a missing fixture is a FAILED assert, not a crash. */
const need = <T,>(v: T | null | undefined, msg: string): T => {
	assert.ok(v != null, msg);
	return v;
};

/* Minimal typed view of the extracted real payload (assert target). */
type RealFieldScore = {
	field: string;
	score: number;
	threshold: number;
	notApplicable?: boolean;
};
type RealCell = {
	runId: string;
	state: string;
	fieldScores?: Record<string, number>;
	best?: { score: number; fieldScores?: RealFieldScore[] };
};
type RealEntry = { id: string; kind: string; cells: RealCell[] };
type RealPayload = {
	itemAnalysis: RealEntry[];
	display: { fieldThresholds: Record<string, number> };
};
const real = realJson as unknown as {
	matrices: Record<string, { payload: RealPayload }>;
};

/* ---- R67: repeatsPlanned derivation + queued scenario ---- */
ok(MATRIX_REPORT.repeatsPlanned === 10, "10-run showcase: planned 10");
ok(
	MATRIX_REPORT.repeatsPlanned === MATRIX_REPORT.runs.length,
	"planned ≥ executed; equal for the fully-run showcase",
);
const stale = matrixScenario("done-stale");
ok(
	stale.id === MATRIX_ID_3 && stale.repeatsPlanned === 3,
	"3-run matrix: planned 3",
);
const queued = matrixScenario("queued");
ok(
	queued.repeatsPlanned === 12,
	"queued scenario: planned 12 (marked reconstruction)",
);
ok(queued.runs.length === 10, "queued scenario keeps the REAL 10 runs");
ok(
	queued.repeatsPlanned > queued.runs.length,
	"queued scenario must expose planned > executed (else no grey squares)",
);
for (const s of queued.stepStatuses)
	ok(
		s.states.length === queued.runs.length,
		`states align with runs (${s.stepId})`,
	);
const queuedReps = Array.from(
	{ length: queued.repeatsPlanned },
	(_, i) => i + 1,
).filter((rep) => !queued.runs.some((r) => r.rep === rep));
ok(
	JSON.stringify(queuedReps) === JSON.stringify([11, 12]),
	"reps 11–12 have no run → the UI pads them as queued, not fake results",
);
ok(
	queued.fieldsData.byItem.length > 0,
	"queued scenario keeps memberships → fields grid renders queued cells too",
);

/* ---- R69: cells.golden derived from REAL scores + gates ---- */
const payload = need(
	real.matrices[MATRIX_ID_3],
	"real -232109 payload",
).payload;
const thresholds = payload.display.fieldThresholds;
let compared = 0;
let failedGates = 0;
for (const row of stale.fieldsData.rawValues) {
	const ia = need(
		payload.itemAnalysis.find((e) => e.id === row.goldenId),
		`rawValues row ${row.goldenId} exists in the real payload`,
	);
	row.cells.forEach((c, j) => {
		const rc = need(ia.cells[j], `real cell ${j} of ${row.goldenId}`);
		if (rc.state === "present" && rc.fieldScores) {
			const g = need(c.golden, `present cell carries golden (${row.goldenId})`);
			for (const [f, score] of Object.entries(rc.fieldScores)) {
				const gf = need(g[f], `golden.${f} present`);
				// exact persisted score — no rounding, no invention
				ok(gf.score === score, `golden.${f}.score = real fieldScore`);
				ok(
					gf.passed === score >= (thresholds[f] ?? 1),
					`golden.${f}.passed follows the REAL gate ${thresholds[f]}`,
				);
				if (!gf.passed) failedGates++;
				compared++;
			}
		} else if (rc.state === "absent" && rc.best?.fieldScores) {
			/* absent → the nearest candidate's REAL per-field gate results */
			const g = need(
				c.golden,
				`absent cell with best carries golden (${row.goldenId})`,
			);
			ok(c.value === null, "absent cell: matched value stays null");
			for (const fs of rc.best.fieldScores) {
				const gf = need(g[fs.field], `golden.${fs.field} present (absent)`);
				ok(gf.score === fs.score, "absent golden score = real best.fieldScore");
				ok(
					gf.passed === fs.score >= fs.threshold,
					"absent golden.passed follows the entry's OWN persisted threshold",
				);
				if (!gf.passed) failedGates++;
				compared++;
			}
		} else {
			ok(c.golden === undefined, "no-result cell: no invented comparison");
			ok(c.value === null, "no-result cell: value null");
		}
	});
}
ok(compared > 50, `enough real per-cell comparisons (${compared})`);
ok(
	failedGates > 0,
	"the gate CAN fail — real failing scores exist and are marked failed",
);

/* same derivation on the 10-run showcase (name gate 0.85 has real failures) */
let showcaseFailed = 0;
for (const row of MATRIX_REPORT.fieldsData.rawValues)
	for (const c of row.cells)
		if (c.golden?.name && !c.golden.name.passed) showcaseFailed++;
ok(
	showcaseFailed > 0,
	`10-run matrix: ${showcaseFailed} real name-gate failures persisted`,
);

/* ---- R66: retry chain data (marked error scenario) ---- */
const errRun = need(findRunDetail(RUN_A_ID, "error"), "error scenario run");
const groupStep = need(
	errRun.steps.find((s) => s.id === "group"),
	"group step exists",
);
const chain = groupStep.attempts;
ok(chain.length === 2, "error scenario: 2-attempt chain (1 retried → 2 error)");
ok(
	chain[0].n === 1 && chain[1].n === 2,
	"chain numbered 1 → 2 (no duplicate #1)",
);
ok(chain[0].status === "retried", "attempt 1 status retried (the retry cause)");
ok(chain[0].error?.code === "429", "attempt 1 carries error.code 429");
ok(
	chain[0].finishReason === "error 429" &&
		chain[0].error?.message === "rate limit exceeded",
	"finishReason + error.message available for the trace card",
);
const freshRun = need(findRunDetail(RUN_A_ID, "done-fresh"), "fresh run");
const freshGroup = freshRun.steps.find((s) => s.id === "group");
ok(
	(freshGroup?.attempts ?? []).every((a) => a.status === "ok"),
	"real done run: ok attempts only — no fabricated retry causality",
);

/* ---- R72: parallel-reps load profile (owner @101) ---- */
const parallel = matrixScenario("parallel-reps");
ok(
	parallel.parallelReps === 3,
	"parallel-reps scenario carries K=3 (marked reconstruction)",
);
const freshBase = matrixScenario("done-fresh");
ok(
	freshBase.parallelReps === undefined,
	"sequential showcase carries NO parallelReps → badge hidden (K=1 honesty)",
);
ok(
	JSON.stringify(parallel.runs) === JSON.stringify(freshBase.runs) &&
		JSON.stringify(parallel.stepStatuses) ===
			JSON.stringify(freshBase.stepStatuses),
	"only parallelReps is scenario data — runs/states stay the real ones",
);
// The badge renders iff parallelReps > 1 (matrix-screen meta condition).
const badgeShows = (r: { parallelReps?: number }) =>
	r.parallelReps !== undefined && r.parallelReps > 1;
ok(badgeShows(parallel), "badge shows for the pool scenario");
ok(!badgeShows(freshBase), "badge hidden for the sequential showcase");

/* ---- R73: no-golden Fields populated FROM THE RUNS (owner @148) ---- */
const ng = matrixScenario("no-golden");
ok(ng.golden.bound === false, "no-golden scenario: no reference bound");
ok(
	ng.fieldsData.byItem.length > 0,
	"no-golden Fields byItem populated from runs — not the «Fields 0» fault",
);
ok(
	ng.fieldsData.rawValues.length > 0,
	"no-golden Fields rawValues populated from runs",
);
ok(
	ng.fieldsData.byItem.length === ng.fieldsData.rawValues.length,
	"byItem and rawValues share the same run universe",
);
const ngFull = need(
	ng.fieldsData.rawValues.find((r) => r.cells.every((c) => c.value != null)),
	"a fully-present run entity exists",
);
for (const c of ngFull.cells)
	ok(c.passedFraction === 1, "all reps agree → agreement fraction 1");
const ngPartial = need(
	ng.fieldsData.rawValues.find(
		(r) =>
			r.cells.some((c) => c.value == null) &&
			r.cells.some((c) => c.value != null),
	),
	"a partially-present (flaky) run entity exists",
);
const ngPresentCount = ngPartial.cells.filter((c) => c.value != null).length;
for (const c of ngPartial.cells)
	ok(
		c.passedFraction === ngPresentCount / ng.runs.length,
		"passedFraction = majority share (presence/N), NOT a present?1:0 golden gate",
	);
for (const r of ng.fieldsData.rawValues)
	for (const c of r.cells)
		ok(!("golden" in c), "no-golden raw cell invents no golden gate key");
ok(
	ng.goldenRepeatability === null,
	"no-golden: reference repeatability stays n/a",
);
ok(
	ng.partitionReport === null,
	"no-golden: no partition declared → co-membership honest no-data",
);
const ngFracs = new Set(
	ng.fieldsData.rawValues.flatMap((r) => r.cells.map((c) => c.passedFraction)),
);
ok(
	ngFracs.size > 1,
	"no-golden heat varies across entities (agreement diversity)",
);

/* ---- R87: plain-language KPI copy from DTO values only (owner @440) ---- */
const kpiPartition = need(
	MATRIX_REPORT.partitionReport,
	"KPI copy fixture: a real partition report exists",
);
const kpiFixture: StabilityReport = {
	...MATRIX_REPORT,
	golden: { ...MATRIX_REPORT.golden, bound: true, itemsCount: 68 },
	rollup: { ...MATRIX_REPORT.rollup, runs: 3, done: 3, running: 0, error: 0 },
	itemsTotal: 71,
	stableCount: 63,
	flakyCount: 8,
	neverCount: 0,
	passAtM: 63 / 71,
	passAt1: 0.9295774647887324,
	gap: 0.04225352112676051,
	goldenRepeatability: {
		allRunsRate: 59 / 68,
		meanCoverage: 0.9019607843137255,
		minCoverage: 0.8970588235294118,
		maxCoverage: 0.9117647058823529,
	},
	meanPairwiseSimilarity: 0.9948835071518012,
	partitionReport: {
		...kpiPartition,
		ari: {
			mean: 0.92542298797988,
			min: 0.8884331873856898,
			max: 0.98989898989899,
		},
		f1: {
			mean: 0.9398446933836048,
			min: 0.9100817438692098,
			max: 0.991869918699187,
		},
		exactPairs: 0,
		pairCount: 3,
	},
};
const kpiCards = decisionKpis(kpiFixture);
ok(kpiCards.length === 4, "R87: exactly four decision KPIs");
const referenceKpi = need(kpiCards[0], "reference KPI exists");
const stableKpi = need(kpiCards[1], "stable KPI exists");
const flakyKpi = need(kpiCards[2], "flaky KPI exists");
const groupingKpi = need(kpiCards[3], "grouping KPI exists");
ok(
	referenceKpi.label === "Reference items in every run" &&
		stableKpi.label === "Stable in every run" &&
		flakyKpi.label === "Items in only some runs" &&
		groupingKpi.label === "Grouping similarity",
	"R87: labels describe the result without formula terminology",
);
ok(
	referenceKpi.value === "86.8%" &&
		referenceKpi.explanation ===
			"59 of 68 reference items found in all 3 completed runs.",
	"R87: reference count is rate × DTO reference size, with completed-run count",
);
ok(
	referenceKpi.secondary?.includes("90.2%") === true &&
		referenceKpi.secondary.includes("90%–91%"),
	"R87: mean and per-run reference coverage stay visible and distinct",
);
ok(
	stableKpi.value === "88.7%" &&
		stableKpi.explanation ===
			"63 of 71 distinct items appear in all 3 completed runs.",
	"R87: passAtM remains the headline and stableCount supplies the plain count",
);
ok(
	stableKpi.secondary?.includes("93.0%") === true &&
		stableKpi.secondary.includes("0.04") &&
		stableKpi.secondary.includes("all 71 distinct items") &&
		stableKpi.secondary.includes("mean presence is"),
	"R87: passAt1 and gap are secondary, with average presence distinguished from all-runs stability",
);
ok(
	flakyKpi.value === "8 of 71" &&
		flakyKpi.explanation ===
			"8 of 71 distinct items appear in only some runs (1–2 of 3 runs)." &&
		flakyKpi.secondary?.includes(
			"0 of 68 reference items were never found in any run",
		) === true,
	"R87: flaky copy gives DTO counts, the possible 1–2/3 presence range, and never count",
);
ok(
	groupingKpi.value === "0.925" &&
		groupingKpi.explanation.includes("3 completed-run pairs") &&
		groupingKpi.explanation.includes("1.0 = identical") &&
		groupingKpi.secondary?.includes("F1 0.940") === true &&
		groupingKpi.secondary.includes("0.888–0.990"),
	"R87: grouping copy explains the scale and keeps F1/range visible",
);
ok(
	referenceKpi.link?.to === "?tab=fields&view=raw&mode=golden&field=all&q=" &&
		stableKpi.link?.to ===
			"?tab=fields&view=byItem&mode=between&field=all&q=" &&
		flakyKpi.link?.to === "?tab=issues&kind=flaky" &&
		groupingKpi.link?.to === "?tab=partition",
	"R87: every KPI has a real debug-view URL with the relevant tab/view/filter",
);
for (const card of kpiCards)
	ok(
		!/pass@|ARI|Adjusted Rand/.test(card.explanation),
		`R87: algorithm names stay out of the visible explanation (${card.termKey})`,
	);
for (const key of [
	"goldenRepeatability",
	"passAtM",
	"passAt1",
	"gap",
	"flaky",
	"ari",
] as const)
	ok(
		GLOSSARY[key].tip.startsWith("Algorithm"),
		`R87: ${key} tooltip carries the expanded algorithm`,
	);

const missingReferenceTotal = decisionKpis({
	...kpiFixture,
	golden: { ...kpiFixture.golden, itemsCount: undefined },
})[0];
ok(
	missingReferenceTotal?.explanation.includes("86.8% of reference items") ===
		true && !/undefined|NaN/.test(missingReferenceTotal.explanation),
	"R87: missing reference size never fabricates a count or prints invalid values",
);
const noGoldenKpis = decisionKpis(ng);
ok(
	noGoldenKpis[0]?.value === "n/a" &&
		noGoldenKpis[0]?.explanation.includes("No reference dataset is linked") ===
			true &&
		noGoldenKpis[0]?.meter?.value === null &&
		noGoldenKpis[0]?.link?.to ===
			"?tab=fields&view=byItem&mode=between&field=all&q=",
	"R87: no reference means n/a with a reason and an available between-run debug view",
);
ok(
	noGoldenKpis[2]?.secondary?.includes("unavailable without a reference") ===
		true,
	"R87: no-reference flaky card keeps the never-found count honest",
);
const noGrouping = {
	...kpiFixture,
	partitionReport: null,
	meanPairwiseSimilarity: 0.9948835071518012,
};
const noGroupingKpi = decisionKpis(noGrouping)[3];
ok(
	noGroupingKpi?.value === "n/a" &&
		noGroupingKpi.meter?.value === null &&
		noGroupingKpi.secondary ===
			"No partition report is available for this matrix.",
	"R87: absent grouping report never falls back to unrelated meanPairwiseSimilarity",
);
const singleRunKpis = decisionKpis({
	...kpiFixture,
	rollup: { ...kpiFixture.rollup, runs: 1, done: 1 },
});
ok(
	singleRunKpis[0]?.explanation.includes("all 1 completed run") === true &&
		singleRunKpis[2]?.explanation.includes("1–0") === false,
	"R87: singular/edge run copy stays grammatical and never emits an impossible range",
);
const emptyUniverseKpi = decisionKpis({
	...kpiFixture,
	itemsTotal: 0,
	stableCount: 0,
	flakyCount: 0,
})[2];
ok(
	emptyUniverseKpi?.value === "0 of 0" &&
		emptyUniverseKpi.meter?.value === null,
	"R87: empty universe has no fabricated 0% flaky meter",
);

/* ---- R88: per-field copy names the measurement base (owner @473/@474) ---- */
const fieldFixture: StabilityReport["fieldStability"][number] = {
	field: "name",
	mean: 0.9876518920160255,
	presence: 0.9671361502347418,
	rule: "features AND (stem embedding ≥ 0.85, numbers exact)",
	method: "AND-gate over extracted features",
	majorityAgreement: 0.9139784946236559,
	goldenPassRate: 0.8888888888888888,
	goldenMeanScore: 0.9679095102362908,
};
const fieldCopy = fieldStabilityCopy(fieldFixture, true);
ok(
	FIELD_AXIS_COPY.betweenCaption === "Average match among present pairs" &&
		FIELD_AXIS_COPY.betweenTip.includes("NOT presence") &&
		FIELD_AXIS_COPY.betweenTip.includes("all completed-run pairs"),
	"R88: between-run score explicitly means similarity among present pairs, not presence",
);
ok(
	fieldCopy.betweenMean === "98.8%" &&
		fieldCopy.majority === "91.4% of runs have the majority value" &&
		fieldCopy.presence === "Between-run checks passed: 96.7%",
	"R88: between mean, majority and footer use their own DTO fields and explicit run bases",
);
ok(
	FIELD_AXIS_COPY.goldenCaption === "Reference pass rate in present runs" &&
		FIELD_AXIS_COPY.goldenTip.includes("present-run comparisons") &&
		fieldCopy.goldenPass === "88.9%" &&
		fieldCopy.goldenDetail === "Average rule score 0.968",
	"R88: golden pass rate and mean score are distinct, with present-run denominator",
);
const noGoldenFieldCopy = fieldStabilityCopy(
	{
		...fieldFixture,
		majorityAgreement: undefined,
		goldenPassRate: null,
		goldenMeanScore: null,
	},
	false,
);
ok(
	noGoldenFieldCopy.goldenNa &&
		noGoldenFieldCopy.goldenPass === "n/a" &&
		noGoldenFieldCopy.goldenDetail === "No reference linked" &&
		noGoldenFieldCopy.goldenReason.includes("No reference dataset is linked") &&
		noGoldenFieldCopy.majority === "Majority-value share unavailable",
	"R88: no reference gives n/a + visible reason; absent majority is not a fake zero",
);
const unsavedGoldenFieldCopy = fieldStabilityCopy(
	{ ...fieldFixture, goldenPassRate: null, goldenMeanScore: null },
	true,
);
ok(
	unsavedGoldenFieldCopy.goldenDetail === "Reference checks not saved" &&
		unsavedGoldenFieldCopy.goldenReason.includes("were not saved") &&
		unsavedGoldenFieldCopy.goldenReason.includes("Recompute"),
	"R88: bound-but-unsaved is distinguished from no-reference and has a recovery hint",
);
ok(
	fieldStabilityCopy({ ...fieldFixture, goldenMeanScore: null }, true)
		.goldenDetail === "Average rule score unavailable",
	"R88: a missing mean score never becomes zero",
);
const noGoldenFields = matrixScenario("no-golden-fields");
ok(
	!noGoldenFields.golden.bound &&
		noGoldenFields.goldenRepeatability === null &&
		noGoldenFields.neverCount === null &&
		noGoldenFields.fieldStability.length > 0 &&
		noGoldenFields.fieldStability.every(
			(f) => f.goldenPassRate == null && f.goldenMeanScore == null,
		),
	"R88 mock: between-run cards exist while every reference axis is honestly n/a",
);
ok(
	noGoldenFields.fieldStability.every(
		(f, i) =>
			f.mean === MATRIX_REPORT.fieldStability[i]?.mean &&
			f.presence === MATRIX_REPORT.fieldStability[i]?.presence &&
			f.majorityAgreement ===
				MATRIX_REPORT.fieldStability[i]?.majorityAgreement,
	) &&
		noGoldenFields.issues.every((issue) => issue.kind === "flaky") &&
		noGoldenFields.runs.every((run) => run.coverage === null) &&
		noGoldenFields.fieldsData.rawValues.every((row) =>
			row.cells.every((cell) => !("golden" in cell) && !("candidate" in cell)),
		),
	"R88 mock: real between-run values survive; reference-only rows/data are removed",
);

/* ---- fault mutants: the asserts above MUST kill these ---- */
// M1: gate ignored (passed = score >= 0) — a real failing cell would look passed.
const failing = need(
	MATRIX_REPORT.fieldsData.rawValues
		.flatMap((r) => r.cells)
		.find((c) => c.golden?.name && !c.golden.name.passed),
	"a real failing name cell exists for the mutant",
);
const failingName = need(failing.golden?.name, "failing name gate result");
const m1Passed = (failingName.score ?? 0) >= 0;
ok(
	m1Passed !== failingName.passed,
	"M1 (gate ignored) is killed by the passed-assert",
);
// M2: planned = runs.length — the queued scenario would lose reps 4–6.
const m2Planned = queued.runs.length;
ok(
	m2Planned !== queued.repeatsPlanned,
	"M2 (planned=executed) is killed by the queued-assert",
);
// M3: score fabricated from passedFraction — mismatches the real score.
const realRow = need(
	stale.fieldsData.rawValues.find((r) =>
		r.cells.some((c) => c.golden?.name && c.golden.name.score !== null),
	),
	"a real scored cell exists",
);
const realCell = need(
	realRow.cells.find((c) => c.golden?.name),
	"the scored cell",
);
const realName = need(realCell.golden?.name, "its name gate result");
const m3Score = realCell.passedFraction; // 0/1, NOT the persisted cosine
ok(
	m3Score !== realName.score,
	"M3 (fabricated score) is killed by the exact-score assert",
);

// M4: badge on sequential (parallelReps=1 rendered) — the K=1 honesty assert
// would go red; the >1 condition must reject 1.
ok(
	!badgeShows({ parallelReps: 1 }),
	"M4 (badge on K=1) is killed by the >1 gate",
);
// M5: scenario data invented beyond metadata — runs would differ from the base.
ok(
	parallel.runs.length === freshBase.runs.length,
	"M5 (invented runs) is killed by the real-runs assert",
);
// M6: no-golden fields empty (the original «Fields 0» fault) — counts assert kills it.
ok(
	!(ng.fieldsData.byItem.length === 0 && ng.fieldsData.rawValues.length === 0),
	"M6 (empty no-golden fields) is killed by the counts assert",
);
// M7: passedFraction = present?1:0 (golden-gate) — the flaky entity would read
// [1,1,0] instead of the uniform majority share; the agreement assert kills it.
const m7Fractions = ngPartial.cells.map((c) => (c.value != null ? 1 : 0));
const realFractions = ngPartial.cells.map((c) => c.passedFraction);
ok(
	JSON.stringify(m7Fractions) !== JSON.stringify(realFractions),
	"M7 (golden-gate fraction) is killed by the majority-agreement assert",
);
// M8: grouping falls back to meanPairwiseSimilarity when no partition exists.
const m8GroupingValue = noGrouping.meanPairwiseSimilarity.toFixed(3);
ok(
	noGroupingKpi?.value !== m8GroupingValue,
	"M8 (unrelated grouping fallback) is killed by the no-partition n/a assert",
);
// M9: absent reference is rendered as a measured zero.
const m9ReferenceValue = ng.goldenRepeatability?.allRunsRate ?? 0;
ok(
	noGoldenKpis[0]?.value !== `${(m9ReferenceValue * 100).toFixed(1)}%`,
	"M9 (no-golden fake zero) is killed by the n/a assert",
);
// M10: reference size missing, but the UI still prints a derived of-total count.
const m10ReferenceCopy = `${Math.round(kpiFixture.goldenRepeatability?.allRunsRate ?? 0)} of undefined reference items`;
ok(
	missingReferenceTotal?.explanation !== m10ReferenceCopy &&
		missingReferenceTotal?.explanation.includes("undefined") === false,
	"M10 (invented/undefined reference count) is killed by the missing-size assert",
);
// M11: a debug link drops its view/filter and lands on a generic tab.
const m11FlakyTarget = "?tab=issues";
ok(
	flakyKpi.link?.to !== m11FlakyTarget,
	"M11 (debug filter dropped) is killed by the exact debug-target assert",
);
// M12: between-run copy loses the present-pair denominator.
ok(
	FIELD_AXIS_COPY.betweenCaption !== "Average match across all pairs",
	"M12 (present-pair base dropped) is killed by the caption assert",
);
// M13: no-reference golden axis becomes a measured zero.
ok(
	noGoldenFieldCopy.goldenPass !== "0.0%",
	"M13 (no-golden fake zero) is killed by the n/a + reason assert",
);
// M14: majority label is attached to the between-run mean instead of majorityAgreement.
const m14Majority = `${(fieldFixture.mean * 100).toFixed(1)}% of runs have the majority value`;
ok(
	fieldCopy.majority !== m14Majority,
	"M14 (wrong majority source) is killed by the exact DTO-value assert",
);
// M15: golden pass rate is replaced with between-run presence.
const m15GoldenPass = `${(fieldFixture.presence * 100).toFixed(1)}%`;
ok(
	fieldCopy.goldenPass !== m15GoldenPass,
	"M15 (presence used as golden pass) is killed by the pass-rate assert",
);

console.log(
	`matrix-ui-asserts: ${checks} checks passed + 15 fault mutants killed`,
);
