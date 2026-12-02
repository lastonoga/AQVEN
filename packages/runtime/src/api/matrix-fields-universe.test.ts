/**
 * Fields universe + dual-axis per-field stability (owner @267/@263/@260,
 * R81 @341/@344: NO hardcoded kind filters — probe-declared universe).
 *
 * History: R78 excluded group-kind reference rows from fieldsData (zone-only
 * rawValues/byItem/runOnly/constantFields). Owner @344 OVERRIDES that: «Не
 * нужно zone only фильтры вообще … Всё должно браться из probe». The mapper
 * no longer invents a universeKind filter — Vs golden rows = ALL probe
 * reference items, run-only/constantFields = ALL output entities, between-
 * runs value universe = ALL entities. The only probe-declared kind selection
 * left is the Partition tab itself (partition.of) + the majorityAgreement
 * axis measured over that declared partition universe — data-first, not a
 * hardcoded literal. A probe schema change (new kind/field) adapts without
 * code edits.
 *
 * Fixture = REAL rows of stab-zone.clean-dedup-2026-11-250801 (extracted
 * 25.11.2026 from .aqven/platform.db, harness/scratch/fields-line): the
 * «лечение group» golden row, zone golden rows with persisted run_golden
 * gates (rep3 name gate 0.590 failed), real memberships.fields/clusters.
 *
 * §6 fail-before/pass-after: the mutant «hardcoded zone-only kind filter»
 * (the ORIGINAL R78 mapper/derive) → group reference rows dropped from
 * rawValues/runOnly/constantFields and the golden axes → these asserts RED.
 * The no-partition payload shape is the replay-free control convention.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createPlatformDb, createPlatformReadDb } from "@aqven/db";
import {
	computeFieldsPresence,
	fieldGoldenAxes,
	readStabilityReportMeta,
} from "../lifecycle";
import type {
	StabilityReportPayload,
	StoredMatrixItemAnalysis,
} from "../lifecycle";
import type { ProbeDefinition } from "../runtime";
import type { StabilitySpec } from "../stability";
import { computeMajorityAgreement, computeStability } from "../stability";
import type { AlignedStabilityCluster, DerivedComparison } from "../stability";
import type { ApiContext } from "./context";
import { lifecycleCtx } from "./context";
import { loadRunIndex } from "./journal";
import { buildFieldsData, stabilityReportOf } from "./matrix";

/* ---------- REAL 0801 rows (provenance: payload-0801.json) ---------- */

const R1 = "e90f6e33-1423-4858-9a7a-8e23be639867";
const R2 = "05c260c9-6ec8-4e84-99ae-288c1eb91423";
const R3 = "000a7b92-8785-450e-9cd9-049993b303e2";
const RUN_IDS = [R1, R2, R3];

const item = (id: string, fields: Record<string, unknown>) => ({ id, fields });

const GROUP_FIELDS = { name: "Лечение", kind: "group" };
const PG_FIELDS = {
	name: "Питьевая галерея «Пятитысячник»",
	kind: "zone",
	group: "Лечение",
};
const BL_FIELDS = {
	name: "Бактериологическая лаборатория",
	kind: "zone",
	group: "Лечение",
};

/** The group-kind golden reference row — feeds partition/golden coverage,
 *  NEVER the Fields universe (owner @267). Real gates: group score null
 *  (notApplicable), name 0.9999999999999998. */
const GROUP_BLIND: StoredMatrixItemAnalysis = {
	id: "лечение group",
	text: "Лечение",
	kind: "blind",
	target: item("лечение group", GROUP_FIELDS),
	present: 3,
	runs: 3,
	cells: RUN_IDS.map((runId) => ({
		runId,
		state: "present" as const,
		item: item("лечение group", GROUP_FIELDS),
		golden: {
			kind: { score: 1, passed: true },
			name: { score: 0.9999999999999998, passed: true },
			group: { score: null, passed: true },
		},
	})),
};

const zoneGates = (nameScore: number, namePassed: boolean) => ({
	kind: { score: 1, passed: true },
	name: { score: nameScore, passed: namePassed },
	group: { score: 0.9999999999999998, passed: true },
});

/** Real zone golden row: rep3 name gate FAILED (0.590 < 0.85), absent cell
 *  with the real nearest candidate «Грязевое отделение». */
const ZONE_FAILING: StoredMatrixItemAnalysis = {
	id: "питьевая галерея пятитысячник zone лечение",
	text: "Питьевая галерея «Пятитысячник»",
	kind: "blind",
	target: item("питьевая галерея пятитысячник zone лечение", PG_FIELDS),
	present: 2,
	runs: 3,
	cells: [
		{
			runId: R1,
			state: "present",
			item: item("питьевая галерея пятитысячник zone лечение", PG_FIELDS),
			golden: zoneGates(1, true),
		},
		{
			runId: R2,
			state: "present",
			item: item("питьевая галерея пятитысячник zone лечение", PG_FIELDS),
			golden: zoneGates(1, true),
		},
		{
			runId: R3,
			state: "absent",
			best: {
				score: 0.8633334985477049,
				item: item("грязевое отделение zone лечение", {
					name: "Грязевое отделение",
					kind: "zone",
					group: "Лечение",
				}),
				fieldScores: [
					{ field: "kind", score: 1, threshold: 1, rule: "exact" },
					{
						field: "name",
						score: 0.5900004956431152,
						threshold: 0.85,
						rule: "features AND (per-feature rules)",
					},
					{
						field: "group",
						score: 0.9999999999999998,
						threshold: 0.85,
						rule: "features AND (per-feature rules)",
					},
				],
			},
			golden: zoneGates(0.5900004956431152, false),
		},
	],
	nearestScore: 0.8633334985477049,
	problemField: "name",
	threshold: 0.85,
};

/** Real zone golden row: present and passed in every rep. */
const ZONE_STABLE: StoredMatrixItemAnalysis = {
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
		golden: zoneGates(1, true),
	})),
};

const flakyOf = (
	analysis: StoredMatrixItemAnalysis,
): StoredMatrixItemAnalysis => ({ ...analysis, kind: "flaky" });

/** Real run-only flaky rows: a group invented by the runs («Питьевая
 *  галерея» group — NOT in the reference) and a zone with a nearest score. */
const UNMATCHED_GROUP: StoredMatrixItemAnalysis = {
	id: "питьевая галерея group",
	text: "Питьевая галерея",
	kind: "flaky",
	target: item("питьевая галерея group", {
		name: "Питьевая галерея",
		kind: "group",
	}),
	present: 1,
	runs: 3,
	cells: [
		{ runId: R1, state: "absent" },
		{ runId: R2, state: "absent" },
		{
			runId: R3,
			state: "present",
			item: item("питьевая галерея group", {
				name: "Питьевая галерея",
				kind: "group",
			}),
		},
	],
};
const UNMATCHED_ZONE: StoredMatrixItemAnalysis = {
	id: "косметологический центр zone красота",
	text: "Косметологический центр",
	kind: "flaky",
	target: item("косметологический центр zone красота", {
		name: "Косметологический центр",
		kind: "zone",
		group: "Красота",
	}),
	present: 2,
	runs: 3,
	cells: [
		{
			runId: R1,
			state: "present",
			item: item("косметологический центр zone красота", {
				name: "Косметологический центр",
				kind: "zone",
				group: "Красота",
			}),
		},
		{
			runId: R2,
			state: "present",
			item: item("косметологический центр zone красота", {
				name: "Косметологический центр",
				kind: "zone",
				group: "Красота",
			}),
		},
		{ runId: R3, state: "absent" },
	],
	nearestScore: 0.9262006366556351,
};

/** Real partition memberships: fields {name,kind,group} + per-rep group
 *  clusters (Питьевая галерея absent in rep3 — the real 0801 shape). */
const MEMBERSHIPS = [
	{
		entityId: "Питьевая галерея «Пятитысячник»",
		fields: PG_FIELDS,
		clusters: ["Лечение", "Лечение", null],
	},
	{
		entityId: "Лечебный корпус",
		fields: { name: "Лечебный корпус", kind: "zone", group: "Лечение" },
		clusters: ["Лечение", "Лечение", "Лечение"],
	},
	{
		entityId: "Водолечебница",
		fields: { name: "Водолечебница", kind: "zone", group: "Лечение" },
		clusters: ["Лечение", "Лечение", "Лечение"],
	},
];
const ENTITIES = MEMBERSHIPS.map((m) => ({
	entityId: m.entityId,
	fields: m.fields,
	meanJaccard: 1,
	minJaccard: 1,
	exactNeighborhoodAllRuns: true,
	worstPair: { aRunId: R1, bRunId: R2, jaccard: 1, added: [], removed: [] },
}));

function partitionOk() {
	return {
		status: "ok" as const,
		runIds: RUN_IDS,
		runs: RUN_IDS.map((runId) => ({
			runId,
			itemCount: 4,
			clusterCount: 2,
			degenerate: false,
		})),
		universeSize: 3,
		pairCount: 3,
		ari: { mean: 1, min: 1, max: 1 },
		f1: { mean: 1, min: 1, max: 1 },
		exactPairs: 3,
		exactPairRate: 1,
		degeneratePairs: 0,
		pairs: [],
		heatmap: { runIds: RUN_IDS, values: [] as number[][] },
		entities: ENTITIES,
		memberships: MEMBERSHIPS,
		resolutions: [],
	};
}

function payload(
	withPartition: boolean,
	withGolden: boolean,
): StabilityReportPayload {
	const blind = withGolden ? [GROUP_BLIND, ZONE_FAILING, ZONE_STABLE] : [];
	const flaky = [
		flakyOf(ZONE_FAILING),
		flakyOf(ZONE_STABLE),
		{ ...GROUP_BLIND, kind: "flaky" as const },
		UNMATCHED_GROUP,
		UNMATCHED_ZONE,
	];
	const zoneItems = [
		item("питьевая галерея пятитысячник zone лечение", PG_FIELDS),
		item("бактериологическая лаборатория zone лечение", BL_FIELDS),
		item("лечебный корпус zone лечение", {
			name: "Лечебный корпус",
			kind: "zone",
			group: "Лечение",
		}),
	];
	return {
		schemaVersion: 1,
		report: {
			passAt1: 0.9,
			passAtM: 0.8,
			gap: 0.1,
			itemsTotal: 5,
			stableCount: 4,
			flakyCount: 1,
			neverCount: 0,
			flaky: [],
			fieldStability: [
				{ field: "kind", type: "exact", mean: 1 },
				{ field: "name", type: "features", mean: 0.98 },
				{ field: "group", type: "features", mean: 0.99 },
			],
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
			...(withPartition ? { partitionReport: partitionOk() } : {}),
		},
		...(withGolden
			? {
					goldenReport: {
						items: [GROUP_BLIND, ZONE_FAILING, ZONE_STABLE].map((e) => ({
							id: e.id,
							text: e.text,
							present: e.present,
							runs: 3,
						})),
						allRunsRate: 0.66,
						meanCoverage: 0.8,
						minCoverage: 0.66,
						maxCoverage: 1,
						flaky: [],
					},
				}
			: {}),
		itemsByRun: {
			[R1]: [
				item("лечение group", GROUP_FIELDS),
				...zoneItems,
				item("косметологический центр zone красота", {
					name: "Косметологический центр",
					kind: "zone",
					group: "Красота",
				}),
			],
			[R2]: [
				item("лечение group", GROUP_FIELDS),
				...zoneItems,
				item("косметологический центр zone красота", {
					name: "Косметологический центр",
					kind: "zone",
					group: "Красота",
				}),
			],
			[R3]: [
				item("лечение group", GROUP_FIELDS),
				...zoneItems.filter(
					(z) => z.id !== "питьевая галерея пятитысячник zone лечение",
				),
			],
		},
		goldenItems: withGolden
			? [GROUP_BLIND.target, ZONE_FAILING.target, ZONE_STABLE.target]
			: [],
		itemAnalysis: [...blind, ...flaky],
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

/* ---------- R84: probe-declared field applicability (@384/@388) ---------- */

const COMPARE_UNIVERSE_SPEC: StabilitySpec = {
	items: (result) => (result as { items: Record<string, unknown>[] }).items,
	fields: { kind: "exact", name: "exact", group: "exact" },
	partition: { of: "zone", clusterBy: "group" },
};

test("R84 mapper: inapplicable golden gates are projected out; no-spec control keeps legacy gates", () => {
	const p = payload(true, true);
	const fields = buildFieldsData(p, COMPARE_UNIVERSE_SPEC);
	const group = fields.rawValues.find((r) => r.goldenId === GROUP_BLIND.id);
	const zone = fields.rawValues.find((r) => r.goldenId === ZONE_FAILING.id);
	assert.ok(group);
	assert.ok(zone);
	for (const cell of group.cells) {
		assert.deepEqual(Object.keys(cell.golden ?? {}), ["kind"]);
	}
	for (const cell of zone.cells) {
		assert.deepEqual(Object.keys(cell.golden ?? {}).sort(), [
			"group",
			"kind",
			"name",
		]);
	}
	// A spec-less read is the old-payload control: no applicability projection.
	const control = buildFieldsData(p);
	assert.equal(control.rawValues.length, 3);
	assert.deepEqual(
		Object.keys(control.rawValues[0]?.cells[0]?.golden ?? {}).sort(),
		["group", "kind", "name"],
	);
});

test("R84 fieldGoldenAxes: name/group use only their declared kinds; kind keeps all", () => {
	const entries = [GROUP_BLIND, ZONE_FAILING, ZONE_STABLE].map((entry) =>
		entry.id === GROUP_BLIND.id
			? {
					...entry,
					cells: entry.cells.map((cell) => ({
						...cell,
						golden: {
							...cell.golden,
							// Negative control: if the group leaks into the group axis it
							// fails this gate, so the fault is observable in the rate.
							group: { score: 0, passed: false },
						},
					})),
				}
			: entry,
	);
	const axes = fieldGoldenAxes(
		entries,
		["kind", "name", "group"],
		COMPARE_UNIVERSE_SPEC,
	);
	assert.equal(axes.get("kind")?.goldenPassRate, 1);
	assert.ok(Math.abs((axes.get("name")?.goldenPassRate ?? 0) - 5 / 6) < 1e-12);
	const nameMean = (5 + 0.5900004956431152) / 6;
	assert.ok(
		Math.abs((axes.get("name")?.goldenMeanScore ?? 0) - nameMean) < 1e-12,
	);
	assert.equal(axes.get("group")?.goldenPassRate, 1);
	assert.ok(
		Math.abs((axes.get("group")?.goldenMeanScore ?? 0) - 0.9999999999999998) <
			1e-12,
	);
});

test("R84 schema change: a newly declared kind joins name view through config, not mapper edits", () => {
	const p = payload(true, true);
	const service = item("массаж service", {
		name: "Массаж",
		kind: "service",
	});
	const serviceBlind: StoredMatrixItemAnalysis = {
		id: service.id,
		text: "Массаж",
		kind: "blind",
		target: service,
		present: 3,
		runs: 3,
		cells: RUN_IDS.map((runId) => ({
			runId,
			state: "present" as const,
			item: service,
			golden: {
				kind: { score: 1, passed: true },
				name: { score: 1, passed: true },
			},
		})),
	};
	p.itemAnalysis.push(serviceBlind);
	const spec: StabilitySpec = {
		...COMPARE_UNIVERSE_SPEC,
		partition: { of: "service", clusterBy: "group" },
	};
	const fields = buildFieldsData(p, spec);
	const row = fields.rawValues.find((r) => r.goldenId === service.id);
	assert.ok(row);
	assert.deepEqual(Object.keys(row.cells[0]?.golden ?? {}).sort(), [
		"kind",
		"name",
	]);
});

test("R84 @418/@422: no partition disables filtering byte-for-byte, including golden axes", () => {
	const { partition: _absent, ...spec } = COMPARE_UNIVERSE_SPEC;
	const p = payload(true, true);
	const fields = buildFieldsData(p, spec);
	assert.equal(JSON.stringify(fields), JSON.stringify(buildFieldsData(p)));
	const group = fields.rawValues.find((r) => r.goldenId === GROUP_BLIND.id);
	assert.deepEqual(Object.keys(group?.cells[0]?.golden ?? {}).sort(), [
		"group",
		"kind",
		"name",
	]);
	const axes = fieldGoldenAxes(
		[GROUP_BLIND, ZONE_FAILING, ZONE_STABLE],
		["name"],
		spec,
	);
	assert.ok(Math.abs((axes.get("name")?.goldenPassRate ?? 0) - 8 / 9) < 1e-12);
});

test("R84 @416: missing/unknown discriminator stays visible instead of being dropped", () => {
	for (const discriminatorValue of [undefined, "unknown"]) {
		const p = payload(true, true);
		p.itemAnalysis = p.itemAnalysis.map((entry) =>
			entry.id === GROUP_BLIND.id
				? {
						...entry,
						target: item(entry.id, {
							name: entry.target.fields.name,
							...(discriminatorValue === undefined
								? {}
								: { kind: discriminatorValue }),
						}),
					}
				: entry,
		);
		const fields = buildFieldsData(p, COMPARE_UNIVERSE_SPEC);
		const group = fields.rawValues.find((r) => r.goldenId === GROUP_BLIND.id);
		assert.deepEqual(Object.keys(group?.cells[0]?.golden ?? {}).sort(), [
			"group",
			"kind",
			"name",
		]);
	}
});

test("R85: Issues, byItem and KPI share the same 8 flaky entities (0801 shape)", async () => {
	const p = payload(true, true);
	const flakySpecs = [
		["pg-name", "Питьевая галерея «Пятитысячник»", "name", 2],
		["conf-dosug", "Конференц-зал", "name", 2],
		["cosmetic", "Косметологический центр", "name", 2],
		["magnet", "Кабинет магнитотерапии", "name", 1],
		["conf-service", "Конференц-зал", "name", 1],
		["beauty", "Центр красоты", "name", 1],
		["pg-group-item", "Питьевая галерея", "name", 1],
		["pg-group-field", "Питьевая галерея «Пятитысячник»", "group", 1],
	] as const;
	const analysis = [...flakySpecs, ["coffee", "Кофейня", null, 2] as const].map(
		([id, name, problemField, present]) => {
			const target = item(id, {
				name,
				kind: id === "pg-group-item" ? "group" : "zone",
			});
			return {
				id,
				text: name,
				kind: "flaky" as const,
				target,
				present,
				runs: 3,
				cells: RUN_IDS.map((runId, index) => {
					const state =
						id === "coffee" && index === 2
							? ("no-result" as const)
							: index < present
								? ("present" as const)
								: ("absent" as const);
					return {
						runId,
						state,
						...(state === "present" ? { item: target } : {}),
					};
				}),
				...(problemField
					? { problemField, nearestScore: 0.5, threshold: 0.85 }
					: {}),
			};
		},
	);
	p.itemAnalysis = [
		...p.itemAnalysis.filter((entry) => entry.kind === "blind"),
		...analysis,
	];
	// Deliberately stale independent count: the R85 fault under test.
	p.report.itemsTotal = 9;
	p.report.stableCount = 0;
	p.report.flakyCount = 9;
	p.fieldsPresence = {
		coffee: {
			// Two present results + one aborted/no-result rep are fully stable:
			// the queued/no-result rep is not a negative value observation.
			name: { fraction: 2 / 3, majority: "Кофейня" },
			// A group/entity without this field is not a zero-fraction issue.
			group: { fraction: 0, majority: null },
		},
	};
	const f = await dbFixture(p);
	try {
		const report = await stabilityReportOf(
			f.ctx,
			MATRIX,
			await loadRunIndex(f.client),
		);
		assert.ok(report);
		assert.equal(report.itemsTotal, 9);
		assert.equal(report.flakyCount, 8);
		assert.equal(report.stableCount, 1);
		const issueFlaky = report.issues.filter((issue) => issue.kind === "flaky");
		const byFlaky = report.fieldsData.byItem.filter(
			(entity) => entity.state === "flaky",
		);
		assert.equal(issueFlaky.length, 8);
		assert.equal(byFlaky.length, 8);
		assert.deepEqual(
			byFlaky.map((entity) => entity.name),
			issueFlaky.map((issue) => issue.text),
		);
		assert.equal(report.fieldsData.byItem.length, 9);
		assert.equal(
			report.fieldsData.byItem.find((entity) => entity.name === "Кофейня")
				?.state,
			"stable",
		);
		// Same-name entities and different problem fields remain distinct rows.
		assert.equal(new Set(issueFlaky.map((issue) => issue.id)).size, 8);
		assert.ok(issueFlaky.some((issue) => issue.problemField === "group"));
	} finally {
		f.close();
	}
});

/* ---------- universe: ALL probe reference items + output entities (@344) ---------- */

test("buildFieldsData: rawValues = ALL reference items; runOnly/constant = all entities (real 0801)", () => {
	const fields = buildFieldsData(payload(true, true));
	// Mutant target «hardcoded zone-only kind filter» (the ORIGINAL R78
	// mapper): the group reference row «Лечение» was dropped → only 2 rows.
	// @344: Vs golden rows = ALL probe reference items, no kind filter.
	assert.deepEqual(
		fields.rawValues.map((r) => r.goldenId),
		[GROUP_BLIND.id, ZONE_FAILING.id, ZONE_STABLE.id],
	);
	assert.ok(
		fields.rawValues.some((r) => r.goldenId === GROUP_BLIND.id),
		"group-kind reference row IS a Fields row (probe declared it)",
	);
	// Per-rep values + persisted gates pass through unchanged for zones.
	const failing = fields.rawValues.find((r) => r.goldenId === ZONE_FAILING.id);
	assert.deepEqual(
		failing?.cells.map((c) => c.value),
		[
			"Питьевая галерея «Пятитысячник»",
			"Питьевая галерея «Пятитысячник»",
			null,
		],
	);
	assert.equal(failing?.cells[2]?.golden?.name.passed, false);
	// R85: byItem = the canonical run-entity/issue universe (not a different
	// partition-only list), preserving group and same-name entities by id.
	assert.deepEqual(
		fields.byItem.map((r) => r.entityId),
		[
			ZONE_FAILING.id,
			ZONE_STABLE.id,
			GROUP_BLIND.id,
			UNMATCHED_GROUP.id,
			UNMATCHED_ZONE.id,
		],
	);
	// runOnly: ALL unmatched output entities — the run-invented group
	// («Питьевая галерея») AND the unmatched zone both stay (no kind filter).
	assert.deepEqual(
		fields.runOnlyValues.map((r) => r.value),
		["Питьевая галерея", "Косметологический центр"],
	);
	assert.equal(
		fields.runOnlyValues.find((r) => r.value === "Косметологический центр")
			?.score,
		0.9262006366556351,
	);
	// Constant-field cards derive from ALL output entities (@344): kind has
	// TWO values (group + zone), and the group card never carries the empty
	// value that group-kind items (no group field) would inject — a missing
	// field contributes nothing, never "".
	const kindCard = fields.constantFields.find((f) => f.field === "kind");
	assert.deepEqual(kindCard?.values, ["group", "zone"]);
	const groupCard = fields.constantFields.find((f) => f.field === "group");
	assert.ok(groupCard, "group is per-entity constant in this fixture");
	assert.ok(!groupCard.values.includes(""), "no group-item empty value");
	assert.deepEqual(groupCard.values, ["Красота", "Лечение"]);
});

test("buildFieldsData: no-golden universe = ALL run clusters incl groups (@344)", () => {
	const fields = buildFieldsData(payload(true, false));
	// Mutant target «zone-only noGoldenRawValues»: the ORIGINAL filter dropped
	// «Лечение» (group) and «Питьевая галерея» (run-invented group). @344: all
	// output entities participate.
	assert.deepEqual(fields.rawValues.map((r) => r.name).sort(), [
		"Бактериологическая лаборатория",
		"Косметологический центр",
		"Лечение",
		"Питьевая галерея",
		"Питьевая галерея «Пятитысячник»",
	]);
	// Between-run agreement convention unchanged (owner @148): absent rep →
	// majority share 2/3, no golden key invented.
	const pg = fields.rawValues.find(
		(r) => r.name === "Питьевая галерея «Пятитысячник»",
	);
	for (const cell of pg?.cells ?? []) {
		assert.equal(cell.passedFraction, 2 / 3);
		assert.equal(Object.hasOwn(cell, "golden"), false);
	}
	assert.deepEqual(
		fields.byItem.map((r) => r.entityId),
		[
			ZONE_FAILING.id,
			ZONE_STABLE.id,
			GROUP_BLIND.id,
			UNMATCHED_GROUP.id,
			UNMATCHED_ZONE.id,
		],
	);
});

test("buildFieldsData: NO partition → no universe filter (control convention)", () => {
	// Replay-free no-partition payloads keep their exact prior shape: every
	// blind entry is a rawValues row, every flaky cluster a run-only candidate.
	const fields = buildFieldsData(payload(false, true));
	assert.equal(fields.rawValues.length, 3);
	assert.ok(fields.rawValues.some((r) => r.goldenId === GROUP_BLIND.id));
	assert.ok(fields.runOnlyValues.some((r) => r.value === "Питьевая галерея"));
});

test("buildFieldsData: probe schema change (new kind + field) adapts (@344)", () => {
	// A new kind «service» and a new field «capacity» the probe declares show
	// up in rawValues / constantFields with NO mapper code edit — the universe
	// and field list are data-first from the payload, never hardcoded.
	const p = payload(true, true);
	const serviceFields = { name: "Массаж", kind: "service", capacity: "10" };
	const serviceItem = item("массаж service", serviceFields);
	for (const runId of RUN_IDS) p.itemsByRun[runId].push(serviceItem);
	const serviceBlind: StoredMatrixItemAnalysis = {
		id: "массаж service",
		text: "Массаж",
		kind: "blind",
		target: serviceItem,
		present: 3,
		runs: 3,
		cells: RUN_IDS.map((runId) => ({
			runId,
			state: "present" as const,
			item: serviceItem,
		})),
	};
	p.itemAnalysis.push(serviceBlind);
	p.goldenItems.push(serviceItem);
	const fields = buildFieldsData(p);
	assert.ok(
		fields.rawValues.some((r) => r.goldenId === "массаж service"),
		"new-kind reference row is a rawValues row",
	);
	const kindCard = fields.constantFields.find((f) => f.field === "kind");
	assert.deepEqual(kindCard?.values, ["group", "service", "zone"]);
	const capacityCard = fields.constantFields.find(
		(f) => f.field === "capacity",
	);
	assert.deepEqual(capacityCard?.values, ["10"], "new field gets a card");
});

/* ---------- between-runs axis: majorityAgreement ---------- */

const EXACT_FIELDS = [
	{ field: "kind", type: "exact" as const, threshold: 1 },
	{ field: "name", type: "exact" as const, threshold: 1 },
	{ field: "group", type: "exact" as const, threshold: 1 },
];

function cluster(
	repFields: Record<string, unknown>,
	perRep: (Record<string, unknown> | null)[],
): AlignedStabilityCluster {
	return {
		rep: { id: String(repFields.name), fields: repFields },
		runMask: perRep.map((v) => v != null),
		itemsByRun: perRep.map((v) =>
			v == null ? [] : [{ id: String(v.name), fields: v }],
		),
	};
}

test("computeMajorityAgreement: zone universe, per-field majority share (real shapes)", () => {
	// Matcher-aligned entity whose rep3 item MOVED group (feature matcher
	// keeps the identity): name agrees 3/3, group 2/3 — the axes differ.
	const pg = cluster(PG_FIELDS, [
		PG_FIELDS,
		PG_FIELDS,
		{ ...PG_FIELDS, group: "Досуг" },
	]);
	const lk = cluster(
		{ name: "Лечебный корпус", kind: "zone", group: "Лечение" },
		[
			{ name: "Лечебный корпус", kind: "zone", group: "Лечение" },
			{ name: "Лечебный корпус", kind: "zone", group: "Лечение" },
			{ name: "Лечебный корпус", kind: "zone", group: "Лечение" },
		],
	);
	// Group-kind cluster with a flipping value: MUST be excluded — including
	// it drags group agreement from 5/6 to 7/9 (mutant «universe leaks groups»).
	const groupCluster = cluster(GROUP_FIELDS, [
		{ ...GROUP_FIELDS, group: "Лечение" },
		{ ...GROUP_FIELDS, group: "Лечение" },
		{ ...GROUP_FIELDS, group: "Досуг" },
	]);
	const agreement = computeMajorityAgreement(
		[pg, lk, groupCluster],
		EXACT_FIELDS,
		"zone",
	);
	assert.equal(agreement.get("kind"), 1);
	assert.equal(agreement.get("name"), 1);
	assert.ok(Math.abs((agreement.get("group") ?? 0) - 5 / 6) < 1e-12);
});

test("computeStability: majorityAgreement persisted only with an ok field partition", () => {
	const zone = (name: string, group: string) => ({ name, kind: "zone", group });
	const items = (withPg: boolean) => [
		{ name: "Лечение", kind: "group" },
		...(withPg ? [zone("Питьевая галерея «Пятитысячник»", "Лечение")] : []),
		zone("Лечебный корпус", "Лечение"),
		zone("Водолечебница", "Лечение"),
	];
	const outcomes = [
		{ runId: R1, status: "done", result: { items: items(true) } },
		{ runId: R2, status: "done", result: { items: items(true) } },
		{ runId: R3, status: "done", result: { items: items(false) } },
	];
	const spec = {
		items: (result: unknown) =>
			(result as { items: Record<string, unknown>[] }).items,
		fields: {
			kind: "exact" as const,
			name: "exact" as const,
			group: "exact" as const,
		},
		partition: { of: "zone", clusterBy: "group" },
	};
	const report = computeStability(outcomes, spec);
	// Питьевая галерея absent in rep3 → every field 2/3 for that entity;
	// the other two zones agree 3/3 → mean (2/3 + 1 + 1)/3 = 8/9.
	for (const field of report.fieldStability ?? []) {
		assert.ok(
			Math.abs((field.majorityAgreement ?? 0) - 8 / 9) < 1e-12,
			`${field.field} majorityAgreement = 8/9 (got ${field.majorityAgreement})`,
		);
	}
	// Mutant target «axes missing»: without the partition the axis is n/a
	// (absent key — the replay-free control shape), never a fake number.
	const noPartition = computeStability(outcomes, {
		items: spec.items,
		fields: spec.fields,
	});
	for (const field of noPartition.fieldStability ?? []) {
		assert.equal(Object.hasOwn(field, "majorityAgreement"), false);
	}
});

/* ---------- vs-golden axis: pass rate + mean score ---------- */

test("fieldGoldenAxes: ALL reference items (@344), null never fake 0", () => {
	const entries = [GROUP_BLIND, ZONE_FAILING, ZONE_STABLE];
	// @344: Vs golden universe = ALL probe reference items (no kind filter).
	// 3 targets × 3 reps = 9 gates per field; rep3 zone name FAILED (0.590),
	// the group reference name gates pass (0.9999…).
	const axes = fieldGoldenAxes(entries, ["kind", "name", "group"]);
	assert.equal(axes.get("kind")?.goldenPassRate, 1);
	assert.equal(axes.get("kind")?.goldenMeanScore, 1);
	// Mutant target «hardcoded zone-only kind filter» (ORIGINAL R78): dropping
	// the group reference row gives 5/6 — this 8/9 assert goes RED.
	assert.ok(Math.abs((axes.get("name")?.goldenPassRate ?? 0) - 8 / 9) < 1e-12);
	const nameMean = (3 * 0.9999999999999998 + 5 + 0.5900004956431152) / 9;
	assert.ok(
		Math.abs((axes.get("name")?.goldenMeanScore ?? 0) - nameMean) < 1e-12,
	);
	assert.equal(axes.get("group")?.goldenPassRate, 1);
	// No gate data → null (honest n/a), NEVER a fake 0 that reads «measured 0%».
	const noGates = fieldGoldenAxes(
		[
			{
				...ZONE_STABLE,
				cells: ZONE_STABLE.cells.map(({ golden: _golden, ...cell }) => cell),
			},
		],
		["name"],
	);
	assert.equal(noGates.get("name")?.goldenPassRate, null);
	assert.equal(noGates.get("name")?.goldenMeanScore, null);
	// notApplicable gates (score null, passed true — the real group-field
	// shape) count toward the pass rate but never toward the mean score.
	const naOnly = fieldGoldenAxes([GROUP_BLIND], ["group"]);
	assert.equal(naOnly.get("group")?.goldenPassRate, 1);
	assert.equal(naOnly.get("group")?.goldenMeanScore, null);
});

/* ---------- mapper: additive passthrough, control shape preserved ---------- */

const PROBE_ID = "test.fields-universe";
const MATRIX = "mx-fields-universe";

function definition(): ProbeDefinition {
	return {
		id: PROBE_ID,
		version: 1,
		sourceHash: "hash-fields-universe-v1",
		stability: {
			items: (result) => (result as { items: Record<string, unknown>[] }).items,
			fields: { kind: "exact", name: "exact", group: "exact" },
			partition: { of: "zone", clusterBy: "group" },
		},
	};
}

async function dbFixture(stored: StabilityReportPayload) {
	const root = mkdtempSync(path.join(tmpdir(), "api-fields-universe-"));
	const dbPath = path.join(root, "platform.db");
	const writer = await createPlatformDb(`file:${dbPath}`);
	await writer.execute({
		sql: "INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('hash-fields-universe-v1', 'probe', ?, '1', '{}')",
		args: [PROBE_ID],
	});
	for (const [index, runId] of RUN_IDS.entries()) {
		await writer.execute({
			sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
			      matrix_id, model_requested, resolved_policy_json, variant_json, started_at, finished_at)
			      VALUES (?, 'hash-fields-universe-v1', ?, 'full', 'done', 'dataset', 'input', ?, 'model-v1', '{}', ?, ?, ?)`,
			args: [
				runId,
				PROBE_ID,
				MATRIX,
				JSON.stringify({ rep: index + 1 }),
				`2026-11-25T08:0${index}:00.000Z`,
				`2026-11-25T08:0${index + 1}:30.000Z`,
			],
		});
		await writer.execute({
			sql: "INSERT INTO artifacts (run_id, name, json) VALUES (?, 'result', ?)",
			args: [runId, JSON.stringify({ items: [] })],
		});
		await writer.execute({
			sql: "INSERT INTO metrics (run_id, name, value_json) VALUES (?, 'counts', '{\"zones\":3}')",
			args: [runId],
		});
		await writer.execute({
			sql: "INSERT INTO steps (step_row_id, run_id, step_id, step_type, status, started_at, finished_at) VALUES (?, ?, 's1', 'func', 'success', ?, ?)",
			args: [
				`${runId}-s1`,
				runId,
				`2026-11-25T08:0${index}:00.000Z`,
				`2026-11-25T08:0${index + 1}:30.000Z`,
			],
		});
		await writer.execute({
			sql: `INSERT INTO attempts (attempt_id, run_id, step_row_id, stage, agent_name, model_requested, attempt_seq, status, finish_reason, usage_json, duration_ms, started_at)
			      VALUES (?, ?, NULL, 's1', 'agent-v1', 'model-v1', 1, 'ok', 'stop', '{"inputTokens":10,"outputTokens":5,"raw":{"cost":0.02}}', 60000, ?)`,
			args: [`${runId}-a1`, runId, `2026-11-25T08:0${index}:00.000Z`],
		});
	}
	await writer.execute({
		sql: "INSERT INTO stability_reports (scope_id, report_kind, probe_id, fingerprint, report_json, computed_at) VALUES (?, 'matrix', ?, 'pending', ?, '2026-11-25T09:00:00.000Z')",
		args: [MATRIX, PROBE_ID, JSON.stringify(stored)],
	});
	writer.close();
	const client = await createPlatformReadDb(`file:${dbPath}`);
	const ctx: ApiContext = {
		client,
		probes: new Map([
			[PROBE_ID, { definition: definition(), dir: "test-fields" }],
		]),
		probeErrors: [],
		config: undefined,
		probeDir: path.join(root, "probes"),
		dbUrl: `file:${dbPath}`,
		cwd: root,
	};
	const writer2 = await createPlatformDb(`file:${dbPath}`);
	const meta = await readStabilityReportMeta(MATRIX, lifecycleCtx(ctx));
	assert.ok(meta.state !== "not_computed");
	await writer2.execute({
		sql: "UPDATE stability_reports SET fingerprint = ?, fingerprint_inputs_json = ? WHERE scope_id = ? AND report_kind = 'matrix'",
		args: [meta.currentFingerprint, JSON.stringify(meta.currentInputs), MATRIX],
	});
	writer2.close();
	return { ctx, client, close: () => client.close() };
}

test("mapper: dual-axis fields pass through; universe filtered; absent axes stay absent", async () => {
	const stored = payload(true, true);
	// Persisted axes exactly as the derive writes them (owner @263).
	stored.report.fieldStability = [
		{
			field: "kind",
			type: "exact",
			mean: 1,
			majorityAgreement: 8 / 9,
			goldenPassRate: 1,
			goldenMeanScore: 1,
		},
		{
			field: "name",
			type: "features",
			mean: 0.98,
			majorityAgreement: 8 / 9,
			goldenPassRate: 5 / 6,
			goldenMeanScore: (5 + 0.5900004956431152) / 6,
		},
		{
			field: "group",
			type: "features",
			mean: 0.99,
			majorityAgreement: 8 / 9,
			goldenPassRate: 1,
			goldenMeanScore: 0.9999999999999998,
		},
	];
	const f = await dbFixture(stored);
	try {
		const report = await stabilityReportOf(
			f.ctx,
			MATRIX,
			await loadRunIndex(f.client),
		);
		assert.ok(report);
		const name = report.fieldStability.find((x) => x.field === "name");
		assert.equal(name?.majorityAgreement, 8 / 9);
		assert.equal(name?.goldenPassRate, 5 / 6);
		assert.equal(name?.goldenMeanScore, (5 + 0.5900004956431152) / 6);
		// Universe through the REAL mapper: ALL reference items (@344), the
		// group reference row included — no hardcoded kind filter.
		assert.deepEqual(
			report.fieldsData.rawValues.map((r) => r.goldenId),
			[GROUP_BLIND.id, ZONE_FAILING.id, ZONE_STABLE.id],
		);
	} finally {
		f.close();
	}
	// Old payload WITHOUT axes → keys absent (control convention: the UI
	// renders n/a; a fake 0 here would read as «measured 0%»).
	const old = payload(true, true);
	const f2 = await dbFixture(old);
	try {
		const report = await stabilityReportOf(
			f2.ctx,
			MATRIX,
			await loadRunIndex(f2.client),
		);
		assert.ok(report);
		for (const field of report.fieldStability) {
			assert.equal(Object.hasOwn(field, "majorityAgreement"), false);
			assert.equal(Object.hasOwn(field, "goldenPassRate"), false);
			assert.equal(Object.hasOwn(field, "goldenMeanScore"), false);
		}
	} finally {
		f2.close();
	}
});

/* ---------- Between-runs heat = presence fraction (owner @278) ---------- */

test("computeFieldsPresence: embedding gate counts near-miss reps as present", () => {
	const zoneItem = (name: string) => ({
		id: `${name} zone лечение`,
		fields: { name, kind: "zone", group: "Лечение" },
	});
	const entry: StoredMatrixItemAnalysis = {
		id: "водолечебница zone лечение",
		text: "Водолечебница",
		kind: "flaky",
		target: zoneItem("Водолечебница"),
		present: 2,
		runs: 3,
		cells: [
			{ runId: R1, state: "present", item: zoneItem("Водолечебница") },
			{ runId: R2, state: "present", item: zoneItem("Водолечебница №2") },
			{ runId: R3, state: "absent" },
		],
	};
	// Controlled matcher: the near-miss rep2 embeds at cosine 0.9 (≥ 0.85).
	const derived: DerivedComparison = {
		match: () => true,
		kernel: () => 1,
		fields: [{ field: "name", type: "embedding", threshold: 0.85 }],
		fieldScores: (a, b) => [
			{
				field: "name",
				type: "embedding",
				threshold: 0.85,
				score: a.fields.name === b.fields.name ? 1 : 0.9,
			},
		],
	};
	const presence = computeFieldsPresence([entry], derived);
	// Mutant target «exact-match only»: rep2 differs textually → 1/3; the
	// embedding gate counts it present → 2/3 (owner @278 formula).
	assert.equal(presence[entry.id]?.name?.fraction, 2 / 3);
	assert.equal(presence[entry.id]?.name?.majority, "Водолечебница");
});

test("buildFieldsData: Between-runs heat uses the persisted presence fraction", () => {
	const p = payload(true, true);
	p.fieldsPresence = {
		[ZONE_FAILING.id]: {
			name: { fraction: 2 / 3, majority: "Питьевая галерея «Пятитысячник»" },
		},
	};
	const fields = buildFieldsData(p);
	const row = fields.rawValues.find((r) => r.goldenId === ZONE_FAILING.id);
	// Mutant target «heat = golden gate» (present?1:0): would give [1,1,0];
	// the presence fraction is 2/3 for the whole row (owner @278).
	for (const cell of row?.cells ?? []) {
		assert.equal(cell.passedFraction, 2 / 3);
	}
	// The Vs-golden gates are untouched by the Between-runs heat change.
	assert.equal(row?.cells[2]?.golden?.name.passed, false);
});

test("buildFieldsData resolves identityField dynamically for fieldsPresence and preserves distinct runOnly items sharing item.id", () => {
	const zoneBar = item("bar", { title: "Bar", kind: "zone" });
	const serviceBar = item("bar", { title: "Bar", kind: "service" });
	const p: StabilityReportPayload = {
		schemaVersion: 1,
		report: {
			passAt1: 1,
			passAtM: 1,
			gap: 0,
			itemsTotal: 2,
			stableCount: 2,
			flakyCount: 0,
			neverCount: 0,
			flaky: [],
			meanPairwiseSimilarity: 1,
			identicalPairs: 1,
			totalPairs: 1,
			infra: {
				done: 2,
				error: 0,
				retries: 0,
				errorAttempts: 0,
				runawayAttempts: 0,
				totalCost: 0,
				durationMs: null,
			},
		},
		itemsByRun: { r1: [zoneBar, serviceBar], r2: [zoneBar, serviceBar] },
		goldenItems: [zoneBar],
		itemAnalysis: [
			{
				id: "golden-bar",
				text: "Bar",
				kind: "blind",
				target: zoneBar,
				present: 2,
				runs: 2,
				cells: [
					{ runId: "r1", state: "present", item: zoneBar },
					{ runId: "r2", state: "present", item: zoneBar },
				],
			},
			{
				id: "bar",
				text: "Bar (zone)",
				kind: "flaky",
				target: zoneBar,
				present: 2,
				runs: 2,
				cells: [
					{ runId: "r1", state: "present", item: zoneBar },
					{ runId: "r2", state: "present", item: zoneBar },
				],
			},
			{
				id: "bar",
				text: "Bar (service)",
				kind: "flaky",
				target: serviceBar,
				present: 2,
				runs: 2,
				cells: [
					{ runId: "r1", state: "present", item: serviceBar },
					{ runId: "r2", state: "present", item: serviceBar },
				],
			},
		],
		fieldsPresence: {
			"golden-bar": {
				title: { fraction: 0.75, majority: "Bar" },
			},
		},
		display: {
			fieldDescriptions: {},
			fieldRules: {},
			fieldThresholds: {},
			itemSetup: { item: "items", id: "title" },
			comparisonRule: "AND",
			customMatch: false,
		},
	};
	const customSpec: StabilitySpec = {
		items: () => [],
		identity: "title",
		fields: { title: "exact", kind: "exact" },
	};
	const fields = buildFieldsData(p, customSpec);
	assert.equal(fields.rawValues[0]?.cells[0]?.passedFraction, 0.75);
	assert.deepEqual(
		fields.runOnlyValues.map((r) => r.value),
		["Bar (service)"],
	);
});
