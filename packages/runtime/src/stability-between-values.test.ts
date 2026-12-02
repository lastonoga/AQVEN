/**
 * Between-runs raw VALUE universe (owner @310, R80): rows = value clusters
 * of the selected field over the union of per-rep values — INCLUDING
 * run-only values — aligned by the prepared matcher's per-field gate
 * (cosine ≥ threshold / features AND-gate; exact for exact fields). NEVER
 * golden/entity-keyed: no reference anchor exists in this mode.
 *
 * Fixture = the REAL 0801 shape (zone.clean-dedup): run-only «Грязелечебница»
 * (reps 1–2) / «Лаборатория» (rep 2), the moved «Питьевая галерея
 * «Пятитысячник»» (Лечение reps 1–2 → own group rep 3), numbered brothers
 * «Корпус № 1»/«№ 2» (numbers veto), group values Лечение/Питание/… .
 * The stem kernel is a deterministic stand-in for the hosted embedder
 * (pair table), so the derive runs WITHOUT an LLM.
 *
 * R81 (owner @341/@344): the between-runs value universe covers ALL output
 * entities (zone AND group AND any future kind) — NO hardcoded kind filter.
 * The R78/R80 `universeKind = partition.of` filter is removed: what the probe
 * itemizer emits is what we compare (data-first). The partition.of declaration
 * still governs the Partition tab + the majorityAgreement axis, never this
 * value universe.
 *
 * §6 fail-before/pass-after (scratch mutants of the ORIGINAL snapshot):
 *   M1 «between-runs stays entity-keyed» (full derived.match instead of the
 *      per-field gate) → same-name merge + group-value asserts RED;
 *   M2 «group-rows = zones» (itemText display instead of the field value)
 *      → group-universe asserts RED;
 *   M3 «canonical = first-seen, not majority» → surface-majority assert RED;
 *   M4 «hardcoded kind filter in betweenValues» (the ORIGINAL R78 zone-only
 *      universe) → kind=1 value + group-name asserts RED.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type StabilityItem,
	computeBetweenValueClusters,
	deriveFromCompare,
} from "./stability";

/* ---------- real probe rules (zone.clean-dedup) ---------- */

const compare = {
	kind: "exact",
	name: {
		type: "features",
		features: {
			stem: { extract: "stem", rule: "embedding" },
			numbers: { extract: "numbers", rule: "exact" },
		},
	},
	group: {
		type: "features",
		features: {
			stem: { extract: "stem", rule: "embedding" },
			numbers: { extract: "numbers", rule: "exact" },
		},
	},
} as const;

/** Deterministic stem cosine stand-in: equal stems → 1; the pair table
 *  carries the measured-style similarities; unknown pairs → 0.1 (far). */
const stemPairs = new Map<string, number>([
	["грязелечебница|грязевая лечебница", 0.92],
]);
const stemKernel = (av: unknown, bv: unknown): number => {
	const a = String(av ?? "");
	const b = String(bv ?? "");
	if (a === b) return 1;
	return stemPairs.get(`${a}|${b}`) ?? stemPairs.get(`${b}|${a}`) ?? 0.1;
};
const derived = deriveFromCompare(compare, {
	embeddingFeatures: {
		name: { stem: stemKernel },
		group: { stem: stemKernel },
	},
});

const zone = (rep: number, name: string, group: string): StabilityItem => ({
	id: `r${rep}-${name}-${group}`,
	fields: { name, kind: "zone", group },
});
const groupRef = (rep: number, name: string): StabilityItem => ({
	id: `r${rep}-${name}-group`,
	fields: { name, kind: "group" },
});

const PG = "Питьевая галерея «Пятитысячник»";

/** Real 0801 shape: 3 reps, zone universe + group reference rows. */
const reps = [
	{
		rep: 1,
		items: [
			groupRef(1, "Лечение"),
			zone(1, "Водолечебница", "Лечение"),
			zone(1, "Лечебный корпус", "Лечение"),
			zone(1, "Грязелечебница", "Лечение"),
			zone(1, PG, "Лечение"),
			zone(1, "Столовая № 2", "Питание"),
			zone(1, "Корпус № 1", "Размещение"),
			zone(1, "Корпус № 2", "Размещение"),
			zone(1, "Бассейн", "Спорт"),
		],
	},
	{
		rep: 2,
		items: [
			groupRef(2, "Лечение"),
			zone(2, "Водолечебница", "Лечение"),
			zone(2, "Лечебный корпус", "Лечение"),
			zone(2, "Грязелечебница", "Лечение"),
			zone(2, "Лаборатория", "Лечение"),
			zone(2, PG, "Лечение"),
			zone(2, "Столовая №2", "Питание"),
			zone(2, "Корпус № 1", "Размещение"),
			zone(2, "Корпус № 2", "Размещение"),
			zone(2, "Бассейн", "Спорт"),
		],
	},
	{
		rep: 3,
		items: [
			groupRef(3, "Лечение"),
			zone(3, "Водолечебница", "Лечение"),
			zone(3, "Лечебный корпус", "Лечение"),
			zone(3, PG, "Питьевая галерея"),
			zone(3, "Столовая №2", "Питание"),
			zone(3, "Корпус № 1", "Размещение"),
			zone(3, "Бассейн", "Спорт"),
		],
	},
];

const between = computeBetweenValueClusters(reps, derived);
const rowOf = (field: string, value: string) => {
	const row = between[field]?.find((r) => r.value === value);
	assert.ok(row, `${field} cluster «${value}» exists`);
	return row;
};
const surfaces = (field: string, value: string) =>
	rowOf(field, value).cells.map((c) => c.value);

/* ---------- name universe: ALL values, run-only included ---------- */

test("name clusters include run-only values with honest per-rep presence", () => {
	// «Грязелечебница» — run-only (never in the golden), reps 1–2 only.
	assert.deepEqual(surfaces("name", "Грязелечебница"), [
		"Грязелечебница",
		"Грязелечебница",
		null,
	]);
	// «Лаборатория» — run-only, rep 2 only.
	assert.deepEqual(surfaces("name", "Лаборатория"), [
		null,
		"Лаборатория",
		null,
	]);
	// Golden-matched values keep their rows too — the universe is the UNION.
	assert.deepEqual(surfaces("name", "Водолечебница"), [
		"Водолечебница",
		"Водолечебница",
		"Водолечебница",
	]);
});

test("same-named zones in different groups are ONE name value row (3/3)", () => {
	const rows = between.name.filter((r) => r.value === PG);
	assert.equal(rows.length, 1, "one row per VALUE, not per entity");
	assert.deepEqual(surfaces("name", PG), [PG, PG, PG]);
});

test("canonical = majority surface form; minority surfaces stay visible", () => {
	const row = rowOf("name", "Столовая №2");
	assert.deepEqual(
		row.cells.map((c) => c.value),
		["Столовая № 2", "Столовая №2", "Столовая №2"],
	);
});

test("numbers veto keeps numbered brothers apart (stem cosine is not enough)", () => {
	assert.ok(between.name.some((r) => r.value === "Корпус № 1"));
	assert.ok(between.name.some((r) => r.value === "Корпус № 2"));
	assert.deepEqual(surfaces("name", "Корпус № 2"), [
		"Корпус № 2",
		"Корпус № 2",
		null,
	]);
});

test("embedding alignment merges paraphrased surfaces (cosine ≥ threshold)", () => {
	const paraphrase = [
		{ rep: 1, items: [zone(1, "Грязелечебница", "Лечение")] },
		{ rep: 2, items: [zone(2, "Грязевая лечебница", "Лечение")] },
		{ rep: 3, items: [zone(3, "Грязелечебница", "Лечение")] },
	];
	const out = computeBetweenValueClusters(paraphrase, derived);
	assert.equal(out.name.length, 1, "0.92 ≥ 0.85 + equal numbers → one value");
	assert.equal(out.name[0].value, "Грязелечебница", "majority surface");
	assert.deepEqual(
		out.name[0].cells.map((c) => c.value),
		["Грязелечебница", "Грязевая лечебница", "Грязелечебница"],
	);
});

/* ---------- group universe: VALUES of groups, never zones ---------- */

test("group rows are the group VALUES aligned across reps, not zones", () => {
	const values = between.group.map((r) => r.value).sort();
	assert.deepEqual(values, [
		"Лечение",
		"Питание",
		"Питьевая галерея",
		"Размещение",
		"Спорт",
	]);
	// «Лечение» is present in every rep (many zones carry it) — ONE row.
	assert.deepEqual(surfaces("group", "Лечение"), [
		"Лечение",
		"Лечение",
		"Лечение",
	]);
	// The moved zone's rep-3 group is a run-only group VALUE.
	assert.deepEqual(surfaces("group", "Питьевая галерея"), [
		null,
		null,
		"Питьевая галерея",
	]);
	// No zone name leaks into the group universe.
	assert.ok(!between.group.some((r) => r.value === "Водолечебница"));
});

test("kind is exact: zone AND group values — no kind filter (owner @341/@344)", () => {
	// M4 mutant «zone-only universe» (the ORIGINAL R78 filter) → kind=1 value
	// «zone» and this assert goes RED. Both kinds the probe emits are rows.
	assert.deepEqual(between.kind.map((r) => r.value).sort(), ["group", "zone"]);
	assert.deepEqual(surfaces("kind", "zone"), ["zone", "zone", "zone"]);
	assert.deepEqual(surfaces("kind", "group"), ["group", "group", "group"]);
	// Group reference NAMES are part of the name universe too (all entities).
	assert.ok(
		between.name.some((r) => r.value === "Лечение"),
		"group entity name «Лечение» is a name value row",
	);
	assert.deepEqual(surfaces("name", "Лечение"), [
		"Лечение",
		"Лечение",
		"Лечение",
	]);
});

test("group entity carrying a group field contributes its group value (@344)", () => {
	// The universe is data-first: a group-kind item that DOES carry a group
	// field feeds the group value clusters like any other entity — no kind
	// gate decides participation, the field's presence does.
	const withGroupField = [
		{
			rep: 1,
			items: [
				{
					id: "r1-Лечение-group",
					fields: { name: "Лечение", kind: "group", group: "Курорт" },
				},
				zone(1, "Водолечебница", "Лечение"),
			],
		},
	];
	const out = computeBetweenValueClusters(withGroupField, derived);
	const row = out.group.find((r) => r.value === "Курорт");
	assert.ok(row, "group-kind item's group value is a cluster");
	assert.deepEqual(
		row.cells.map((c) => c.value),
		["Курорт"],
	);
});

/* ---------- no-golden / determinism controls ---------- */

test("no golden anchor exists: identical reps → identical universe (deterministic)", () => {
	const again = computeBetweenValueClusters(reps, derived);
	assert.deepEqual(again, between);
});

test("rows sort by presence desc, then first-seen (stable order)", () => {
	const present = between.name.map(
		(r) => r.cells.filter((c) => c.value != null).length,
	);
	for (let i = 1; i < present.length; i++)
		assert.ok(present[i - 1] >= present[i], "presence never increases");
});

test("empty reps / all-null field → honest empty clusters, never invented values", () => {
	const empty = computeBetweenValueClusters([], derived);
	assert.deepEqual(empty, { kind: [], name: [], group: [] });
	const nulls = computeBetweenValueClusters(
		[{ rep: 1, items: [{ id: "x", fields: { kind: "zone" } }] }],
		derived,
	);
	assert.deepEqual(nulls.name, []);
	assert.deepEqual(nulls.group, []);
	assert.equal(nulls.kind.length, 1);
});
