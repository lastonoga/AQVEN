/**
 * Mapper passthrough of the between-runs VALUE universe (owner @310, R80):
 * fieldsData.betweenValues = the derive-persisted per-field value clusters
 * (canonical majority + per-rep surface, run-only included). The golden-keyed
 * rawValues / byItem / constantFields / runOnlyValues stay BYTE-IDENTICAL —
 * Vs golden is untouched. Old payloads carry no betweenValues → the key
 * stays absent (honest recompute hint), never a fabricated universe.
 *
 * §6 fail-before/pass-after (scratch mutants of the ORIGINAL mapper):
 *   M1 «mapper drops betweenValues» → the passthrough assert RED;
 *   M2 «between-runs stays golden/entity-keyed» (betweenValues substituted
 *      with the entity-keyed rawValues rows) → the value-shape asserts RED.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type {
	StabilityReportPayload,
	StoredMatrixItemAnalysis,
} from "../lifecycle";
import { buildFieldsData } from "./matrix";

const R1 = "e90f6e33-1423-4858-9a7a-8e23be639867";
const R2 = "05c260c9-6ec8-4e84-99ae-288c1eb91423";
const R3 = "000a7b92-8785-450e-9cd9-049993b303e2";
const RUN_IDS = [R1, R2, R3];

const item = (id: string, fields: Record<string, unknown>) => ({ id, fields });

const PG = "Питьевая галерея «Пятитысячник»";
const PG_FIELDS = { name: PG, kind: "zone", group: "Лечение" };
const BL_FIELDS = {
	name: "Бактериологическая лаборатория",
	kind: "zone",
	group: "Лечение",
};

const gates = {
	kind: { score: 1, passed: true },
	name: { score: 1, passed: true },
	group: { score: 0.9999999999999998, passed: true },
};

/** Real-shape golden zone row (present every rep, persisted gates). */
const ZONE_BLIND: StoredMatrixItemAnalysis = {
	id: "бактериологическая лаборатория zone лечение",
	text: "Бактериологическая лаборатория",
	kind: "blind",
	target: item("бактериологическая лаборатория zone лечение", BL_FIELDS),
	present: 3,
	runs: 3,
	cells: RUN_IDS.map((runId) => ({
		runId,
		state: "present" as const,
		item: item("бактериологическая лаборатория zone лечение", BL_FIELDS),
		golden: gates,
	})),
};

/** Real-shape run-only cluster («Грязелечебница», reps 1–2 only). */
const RUN_ONLY: StoredMatrixItemAnalysis = {
	id: "грязелечебница zone лечение",
	text: "Грязелечебница",
	kind: "flaky",
	target: item("грязелечебница zone лечение", {
		name: "Грязелечебница",
		kind: "zone",
		group: "Лечение",
	}),
	present: 2,
	runs: 3,
	cells: RUN_IDS.map((runId, i) => ({
		runId,
		state: i < 2 ? ("present" as const) : ("absent" as const),
		...(i < 2
			? {
					item: item("грязелечебница zone лечение", {
						name: "Грязелечебница",
						kind: "zone",
						group: "Лечение",
					}),
				}
			: {}),
	})),
};

/** Real-shape golden row ABSENT in every rep: failed name gate (0.803) with
 *  the persisted nearest candidate «Столовая № 2» (owner @318 fixture). */
const ZONE_ABSENT: StoredMatrixItemAnalysis = {
	id: "столовая корпуса 2 zone питание",
	text: "Столовая корпуса № 2",
	kind: "blind",
	target: item("столовая корпуса 2 zone питание", {
		name: "Столовая корпуса № 2",
		kind: "zone",
		group: "Питание",
	}),
	present: 0,
	runs: 3,
	cells: RUN_IDS.map((runId) => ({
		runId,
		state: "absent" as const,
		golden: {
			kind: { score: 1, passed: true },
			name: { score: 0.8033167657580983, passed: false },
			group: { score: 1, passed: true },
		},
		candidate: {
			value: "Столовая № 2",
			fields: { name: "Столовая № 2", kind: "zone", group: "Питание" },
		},
	})),
};

/** The derive-persisted value universe (real 0801 shape: name clusters
 *  include the run-only value; group rows are group VALUES). */
const BETWEEN_VALUES = {
	name: [
		{
			value: "Бактериологическая лаборатория",
			cells: [
				{ rep: 1, value: "Бактериологическая лаборатория" },
				{ rep: 2, value: "Бактериологическая лаборатория" },
				{ rep: 3, value: "Бактериологическая лаборатория" },
			],
		},
		{
			value: "Грязелечебница",
			cells: [
				{ rep: 1, value: "Грязелечебница" },
				{ rep: 2, value: "Грязелечебница" },
				{ rep: 3, value: null },
			],
		},
	],
	group: [
		{
			value: "Лечение",
			cells: [
				{ rep: 1, value: "Лечение" },
				{ rep: 2, value: "Лечение" },
				{ rep: 3, value: "Лечение" },
			],
		},
	],
	kind: [
		{
			value: "zone",
			cells: [
				{ rep: 1, value: "zone" },
				{ rep: 2, value: "zone" },
				{ rep: 3, value: "zone" },
			],
		},
	],
};

function payload(withBetween: boolean): StabilityReportPayload {
	return {
		schemaVersion: 1,
		report: {
			passAt1: 0.9,
			passAtM: 0.8,
			gap: 0.1,
			itemsTotal: 2,
			stableCount: 1,
			flakyCount: 1,
			neverCount: 0,
			flaky: [],
			meanPairwiseSimilarity: 0.95,
			identicalPairs: 1,
			totalPairs: 3,
			infra: {
				done: 3,
				error: 0,
				retries: 0,
				errorAttempts: 0,
				runawayAttempts: 0,
				totalCost: 0.07,
				durationMs: { min: 60000, max: 120000, avg: 90000 },
			},
		},
		goldenReport: {
			items: [
				{ id: ZONE_BLIND.id, text: ZONE_BLIND.text, present: 3, runs: 3 },
				{ id: ZONE_ABSENT.id, text: ZONE_ABSENT.text, present: 0, runs: 3 },
			],
			allRunsRate: 1,
			meanCoverage: 1,
			minCoverage: 1,
			maxCoverage: 1,
			flaky: [],
		},
		itemsByRun: {
			[R1]: [ZONE_BLIND.target, RUN_ONLY.target],
			[R2]: [ZONE_BLIND.target, RUN_ONLY.target],
			[R3]: [ZONE_BLIND.target],
		},
		goldenItems: [ZONE_BLIND.target, ZONE_ABSENT.target],
		itemAnalysis: [ZONE_BLIND, ZONE_ABSENT, RUN_ONLY],
		...(withBetween ? { betweenValues: BETWEEN_VALUES } : {}),
		display: {
			fieldDescriptions: {},
			fieldRules: {},
			fieldThresholds: { kind: 1, name: 0.85, group: 0.85 },
			itemSetup: { item: "items", id: "normalizeText(identity(fields))" },
			comparisonRule: "AND",
			customMatch: false,
		},
	};
}

test("buildFieldsData passes the value universe through unchanged", () => {
	const fields = buildFieldsData(payload(true)) as ReturnType<
		typeof buildFieldsData
	> & { betweenValues: typeof BETWEEN_VALUES };
	assert.deepEqual(fields.betweenValues, BETWEEN_VALUES);
	// Value-cluster shape: canonical value + per-rep surface — NO entity or
	// golden key anywhere (mutant «entity-keyed substitution» → RED).
	for (const rows of Object.values(fields.betweenValues))
		for (const row of rows) {
			assert.ok(!("goldenId" in row), "no golden anchor in a value row");
			assert.ok(!("name" in row), "no entity key in a value row");
			assert.equal(typeof row.value, "string");
			for (const cell of row.cells)
				assert.ok(cell.value === null || typeof cell.value === "string");
		}
	// Run-only value is a first-class row.
	assert.ok(
		fields.betweenValues.name.some((r) => r.value === "Грязелечебница"),
	);
});

test("old payload without betweenValues → key absent, DTO byte-identical", () => {
	const fields = buildFieldsData(payload(false));
	assert.ok(!("betweenValues" in fields), "no fabricated universe");
	assert.deepEqual(Object.keys(fields).sort(), [
		"byItem",
		"constantFields",
		"rawValues",
		"runOnlyValues",
	]);
});

test("Vs golden byte-identical: rawValues/byItem/runOnly unaffected by betweenValues", () => {
	const withBv = buildFieldsData(payload(true));
	const without = buildFieldsData(payload(false));
	assert.equal(
		JSON.stringify(withBv.rawValues),
		JSON.stringify(without.rawValues),
		"golden-keyed rawValues unchanged (Vs golden source)",
	);
	assert.equal(JSON.stringify(withBv.byItem), JSON.stringify(without.byItem));
	assert.equal(
		JSON.stringify(withBv.runOnlyValues),
		JSON.stringify(without.runOnlyValues),
	);
	assert.equal(
		JSON.stringify(withBv.constantFields),
		JSON.stringify(without.constantFields),
	);
	// The golden row keeps its persisted per-cell gates.
	assert.deepEqual(withBv.rawValues[0].cells[0].golden, gates);
});

test("@318: failed-gate cells carry the model's candidate (never hidden)", () => {
	const fields = buildFieldsData(payload(true));
	const row = fields.rawValues.find((r) => r.goldenId === ZONE_ABSENT.id);
	assert.ok(row, "absent golden row exists");
	for (const cell of row.cells) {
		assert.equal(cell.value, null, "no full match in the rep");
		assert.equal(cell.golden?.name.passed, false, "the gate really failed");
		assert.deepEqual(
			(cell as { candidate?: unknown }).candidate,
			ZONE_ABSENT.cells[0].candidate,
			"the nearest candidate surface + fields pass through",
		);
	}
});

test("@318: old payload without candidate → key absent, gates byte-identical", () => {
	const p = payload(true);
	p.itemAnalysis = p.itemAnalysis.map((e) => ({
		...e,
		cells: e.cells.map((c) => {
			const { candidate: _drop, ...rest } = c;
			return rest;
		}),
	}));
	const fields = buildFieldsData(p);
	const row = fields.rawValues.find((r) => r.goldenId === ZONE_ABSENT.id);
	assert.ok(row);
	for (const cell of row.cells)
		assert.ok(!("candidate" in cell), "no invented candidate");
	const withCandidate = buildFieldsData(payload(true)).rawValues.find(
		(r) => r.goldenId === ZONE_ABSENT.id,
	);
	assert.equal(
		JSON.stringify(row.cells.map((c) => c.golden)),
		JSON.stringify(withCandidate?.cells.map((c) => c.golden)),
		"gates unchanged by the additive candidate",
	);
});

test("no-golden payload: betweenValues passes through; rawValues stay run-cluster agreement", () => {
	const { goldenReport: _golden, ...p } = payload(true);
	p.itemAnalysis = [RUN_ONLY];
	p.goldenItems = [];
	const fields = buildFieldsData(p) as ReturnType<typeof buildFieldsData> & {
		betweenValues: typeof BETWEEN_VALUES;
	};
	assert.deepEqual(fields.betweenValues, BETWEEN_VALUES);
	// no-golden rawValues convention unchanged (owner @148/@278).
	assert.equal(fields.rawValues.length, 1);
	assert.equal(fields.rawValues[0].goldenId, RUN_ONLY.id);
	assert.ok(fields.rawValues[0].cells.every((c) => !("golden" in c)));
});
