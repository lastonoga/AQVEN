/**
 * Between-runs VALUE universe + Vs-golden candidate display (owner
 * @310/@318/@321, R80). Fixture = the REAL 0801 shape: run-only «Грязелечебница»
 * (reps 1–2) / «Лаборатория» (rep 2); group VALUES Лечение/Питание/…; the
 * failed «Столовая корпуса № 2» gate (0.803 < 0.85) whose nearest candidate
 * «Столовая № 2» must NEVER be hidden.
 *
 * §6 fail-before/pass-after (scratch mutants of the ORIGINAL snapshot):
 *   M8 «All empty» (All routes to value clusters / no-data instead of the
 *      entity-aligned byItem rows) → the routing asserts RED;
 *   M9 «fail-value hidden» (goldenDisplayValue ignores the candidate) → RED;
 *   M10 «field selector ignored» (always the first field) → RED;
 *   M11 «fraction = golden gate» (present?1:0 instead of presence/N) → RED.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type BetweenValues,
	betweenRawSource,
	buildBetweenRows,
} from "./between-rows";
import { candidateOf, goldenDisplayValue } from "./raw-candidate";

const PG = "Питьевая галерея «Пятитысячник»";

/** Real 0801-shape derive output (name clusters include run-only values). */
const betweenValues: BetweenValues = {
	name: [
		{
			value: "Водолечебница",
			cells: [
				{ rep: 1, value: "Водолечебница" },
				{ rep: 2, value: "Водолечебница" },
				{ rep: 3, value: "Водолечебница" },
			],
		},
		{
			value: PG,
			cells: [
				{ rep: 1, value: PG },
				{ rep: 2, value: PG },
				{ rep: 3, value: PG },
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
		{
			value: "Лаборатория",
			cells: [
				{ rep: 1, value: null },
				{ rep: 2, value: "Лаборатория" },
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
		{
			value: "Питание",
			cells: [
				{ rep: 1, value: "Питание" },
				{ rep: 2, value: "Питание" },
				{ rep: 3, value: "Питание" },
			],
		},
		{
			value: "Питьевая галерея",
			cells: [
				{ rep: 1, value: null },
				{ rep: 2, value: null },
				{ rep: 3, value: "Питьевая галерея" },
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

test("field selector switches the cluster universe (never a row filter)", () => {
	const name = buildBetweenRows({ betweenValues, field: "name", search: "" });
	assert.ok(name);
	assert.equal(name.length, 4);
	assert.ok(name.some((r) => r.value === "Грязелечебница"));
	const group = buildBetweenRows({ betweenValues, field: "group", search: "" });
	assert.ok(group);
	assert.deepEqual(
		group.map((r) => r.value),
		["Лечение", "Питание", "Питьевая галерея"],
		"group rows are group VALUES, not zones",
	);
	const kind = buildBetweenRows({ betweenValues, field: "kind", search: "" });
	assert.deepEqual(
		kind?.map((r) => r.value),
		["zone"],
	);
});

test("presence count + heat = presence fraction (run-only values honest)", () => {
	const rows = buildBetweenRows({ betweenValues, field: "name", search: "" });
	const dirty = rows?.find((r) => r.value === "Грязелечебница");
	assert.equal(dirty?.present, 2);
	assert.equal(dirty?.runs, 3);
	assert.equal(dirty?.fraction, 2 / 3);
	const lab = rows?.find((r) => r.value === "Лаборатория");
	assert.equal(lab?.fraction, 1 / 3);
	const full = rows?.find((r) => r.value === "Водолечебница");
	assert.equal(full?.fraction, 1);
});

test("search filters by canonical value; unknown field → honest empty", () => {
	const rows = buildBetweenRows({
		betweenValues,
		field: "name",
		search: "лаборатория",
	});
	assert.deepEqual(
		rows?.map((r) => r.value),
		["Лаборатория"],
	);
	assert.deepEqual(
		buildBetweenRows({ betweenValues, field: "nope", search: "" }),
		[],
	);
});

test("old payload without betweenValues → undefined (recompute, never invent)", () => {
	assert.equal(
		buildBetweenRows({ betweenValues: undefined, field: "name", search: "" }),
		undefined,
	);
});

/* ---------- R80 routing: «All» is NEVER empty (owner @318) ---------- */

test("Between runs All → entity-aligned byItem rows, even on old payloads", () => {
	assert.equal(
		betweenRawSource({
			view: "raw",
			mode: "between",
			field: "all",
			hasBetweenValues: true,
		}),
		"byItem",
	);
	assert.equal(
		betweenRawSource({
			view: "raw",
			mode: "between",
			field: "all",
			hasBetweenValues: false,
		}),
		"byItem",
		"old payload: All still has objects to compare (mutant «All empty» → RED)",
	);
});

test("single field → value clusters; old payload → no-data; Vs golden → golden", () => {
	assert.equal(
		betweenRawSource({
			view: "raw",
			mode: "between",
			field: "name",
			hasBetweenValues: true,
		}),
		"values",
	);
	assert.equal(
		betweenRawSource({
			view: "raw",
			mode: "between",
			field: "group",
			hasBetweenValues: false,
		}),
		"no-data",
	);
	assert.equal(
		betweenRawSource({
			view: "raw",
			mode: "golden",
			field: "all",
			hasBetweenValues: false,
		}),
		"golden",
	);
	assert.equal(
		betweenRawSource({
			view: "byItem",
			mode: "between",
			field: "name",
			hasBetweenValues: true,
		}),
		"byItem",
	);
});

/* ---------- @318: the model's output is never hidden ---------- */

/** Real 0801 failed cell: «Столовая корпуса № 2» rep1, name 0.803 < 0.85,
 *  nearest candidate «Столовая № 2» persisted by the derive. */
const failedCell = {
	rep: 1,
	value: null,
	passedFraction: 0,
	golden: {
		kind: { score: 1, passed: true },
		name: { score: 0.8033167657580983, passed: false },
		group: { score: 1, passed: true },
	},
	candidate: {
		value: "Столовая № 2",
		fields: { name: "Столовая № 2", kind: "zone", group: "Питание" },
	},
} as Parameters<typeof goldenDisplayValue>[0];

test("failed gate shows the nearest candidate surface (fail-value hidden → RED)", () => {
	assert.equal(goldenDisplayValue(failedCell), "Столовая № 2");
	assert.deepEqual(candidateOf(failedCell)?.fields, {
		name: "Столовая № 2",
		kind: "zone",
		group: "Питание",
	});
});

test("present cell shows the matched value; no candidate → honestly absent", () => {
	assert.equal(
		goldenDisplayValue({
			rep: 1,
			value: "Водолечебница",
			passedFraction: 1,
		}),
		"Водолечебница",
	);
	assert.equal(
		goldenDisplayValue({ rep: 1, value: null, passedFraction: 0 }),
		null,
	);
	assert.equal(
		candidateOf({ rep: 1, value: null, passedFraction: 0 }),
		undefined,
	);
});

test("between-rows handles arbitrary multimodal/service field keys without schema assumptions", () => {
	const customBetween: BetweenValues = {
		speakerRole: [
			{
				value: "clinician",
				cells: [
					{ rep: 1, value: "clinician" },
					{ rep: 2, value: "clinician" },
				],
			},
			{
				value: "observer",
				cells: [
					{ rep: 1, value: null },
					{ rep: 2, value: "observer" },
				],
			},
		],
	};
	const rows = buildBetweenRows({
		betweenValues: customBetween,
		field: "speakerRole",
		search: "",
	});
	assert.equal(rows?.length, 2);
	assert.equal(rows?.[0]?.fraction, 1);
	assert.equal(rows?.[1]?.fraction, 0.5);
});
