/**
 * Fields selector mechanics (owner @267, R78): the field selector picks
 * WHICH field the per-rep cells show — ONE row set for every field, never
 * a row filter by kind/membership. Fixture = REAL rows of matrices 0801
 * (zone golden rows, memberships.fields/clusters) and 231835 (the moved
 * zone «Корпус № 2» with minority group reps).
 *
 * §6 fail-before/pass-after: the mutant «selector filters rows by
 * membership/kind» drops the reference-only zone row → the row-set asserts
 * go RED; the working helper keeps every row (scratch mutant run).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type ByItemRow,
	type FieldRow,
	type Membership,
	type RawRow,
	type RunRow,
	buildByItemRows,
	buildRawRows,
} from "./field-rows";

/* ---------- REAL 0801 rows ---------- */

const R1 = "e90f6e33-1423-4858-9a7a-8e23be639867";
const R2 = "05c260c9-6ec8-4e84-99ae-288c1eb91423";
const R3 = "000a7b92-8785-450e-9cd9-049993b303e2";

const runs: RunRow[] = [R1, R2, R3].map((runId, i) => ({
	runId,
	rep: i + 1,
	status: "done",
	headline: { label: "Items", value: 62, source: "fixture.items" },
	coverage: { matched: 60, total: 60 },
	checks: { matched: 1, total: 1 },
	attempts: { ok: 1, total: 1 },
	durationS: 90,
	costUsd: 0.02,
}));

const PG = "Питьевая галерея «Пятитысячник»";
const BL = "Бактериологическая лаборатория";

/** Real memberships slice: fields {name,kind,group} + per-rep group
 *  clusters; Питьевая галерея absent in rep3 (the real 0801 shape). */
const memberships: Membership[] = [
	{
		entityId: PG,
		fields: { name: PG, kind: "zone", group: "Лечение" },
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

const byItem: ByItemRow[] = memberships.map((m) => {
	const present = m.clusters.filter((c) => c != null).length;
	return {
		entityId: m.entityId,
		name: String(m.fields?.name),
		state: present === m.clusters.length ? "stable" : "flaky",
		present,
		cells: m.clusters.map((c, i) => ({
			rep: i + 1,
			value: c == null ? null : String(m.fields?.name),
		})),
	};
});

/** Real rawValues rows (zone universe — the mapper already excluded the
 *  group reference rows). Бактериологическая лаборатория has NO membership
 *  in this slice: a reference-only zone must KEEP its row (honest nulls). */
const rawValues: RawRow[] = [
	{
		goldenId: "питьевая галерея пятитысячник zone лечение",
		name: PG,
		cells: [
			{ rep: 1, value: PG, passedFraction: 1 },
			{ rep: 2, value: PG, passedFraction: 1 },
			{ rep: 3, value: null, passedFraction: 0 },
		],
	},
	{
		goldenId: "бактериологическая лаборатория zone лечение",
		name: BL,
		cells: [
			{ rep: 1, value: BL, passedFraction: 1 },
			{ rep: 2, value: BL, passedFraction: 1 },
			{ rep: 3, value: BL, passedFraction: 1 },
		],
	},
];

const FIELD_NAMES = ["kind", "name", "group"];

function raw(field: string, search = ""): RawRow[] {
	return buildRawRows({
		rawValues,
		memberships,
		runs,
		field,
		search,
	});
}

function by(field: string, search = ""): FieldRow[] {
	return buildByItemRows({
		byItem,
		memberships,
		runs,
		field,
		fieldNames: FIELD_NAMES,
		search,
	});
}

test("raw values: ONE row set for every field — selector never filters rows", () => {
	const ids = (rows: RawRow[]) => rows.map((r) => r.goldenId);
	// Mutant target «field selector filters rows by kind/membership»: the
	// original code dropped every row without a membership for derived
	// fields — the reference-only zone disappeared when selecting group/kind.
	assert.deepEqual(ids(raw("name")), ids(rawValues));
	assert.deepEqual(ids(raw("group")), ids(rawValues));
	assert.deepEqual(ids(raw("kind")), ids(rawValues));
	assert.deepEqual(ids(raw("all")), ids(rawValues));
	// Search is the ONLY row filter (user intent, not the field selector).
	assert.deepEqual(ids(raw("group", "бактериологическая")), [
		rawValues[1]?.goldenId,
	]);
});

test("Vs golden R84: field applicability filters projected rows; kind keeps every kind", () => {
	const gate = { score: 1, passed: true };
	const zone = (id: string, name: string): RawRow => ({
		goldenId: id,
		name,
		cells: runs.map((run) => ({
			rep: run.rep,
			value: name,
			passedFraction: 1,
			golden: { kind: gate, name: gate, group: gate },
		})),
	});
	const projected: RawRow[] = [
		zone("zone-a", "А"),
		zone("zone-b", "Б"),
		{
			goldenId: "group-a",
			name: "Лечение",
			cells: runs.map((run) => ({
				rep: run.rep,
				value: "Лечение",
				passedFraction: 1,
				// The mapper leaves only the applicable discriminator gate. The
				// model's own kind value remains available in the same DTO cell.
				golden: { kind: gate },
				candidate: {
					value: "Лечение",
					fields: { name: "Лечение", kind: "group", group: null },
				},
			})),
		},
	];
	const ids = (field: string) =>
		buildRawRows({
			rawValues: projected,
			memberships: [],
			runs,
			field,
			search: "",
		}).map((row) => row.goldenId);
	// Mutant «name/group views include group-items» → all 3, RED.
	assert.deepEqual(ids("name"), ["zone-a", "zone-b"]);
	assert.deepEqual(ids("group"), ["zone-a", "zone-b"]);
	assert.deepEqual(ids("kind"), ["zone-a", "zone-b", "group-a"]);
	assert.deepEqual(ids("all"), ["zone-a", "zone-b", "group-a"]);
	const groupKind = buildRawRows({
		rawValues: projected,
		memberships: [],
		runs,
		field: "kind",
		search: "",
	}).find((row) => row.goldenId === "group-a");
	assert.deepEqual(
		groupKind?.cells.map((cell) => cell.value),
		["group", "group", "group"],
	);
	// Existing rawValues above have no gate projection: the old-payload
	// control deliberately keeps every row instead of inventing an empty view.
	assert.equal(raw("name").length, rawValues.length);
});

test("raw values: field=group shows EACH ZONE's group per rep (memberships)", () => {
	const pg = raw("group").find((r) => r.name === PG);
	assert.deepEqual(
		pg?.cells.map((c) => c.value),
		["Лечение", "Лечение", null],
	);
	// Heat = PRESENCE FRACTION (owner @278): «Лечение» present in 2 of 3 reps
	// → 2/3 for every cell of the row (not a per-cell golden gate).
	assert.deepEqual(
		pg?.cells.map((c) => c.passedFraction),
		[2 / 3, 2 / 3, 2 / 3],
	);
	// Reference-only zone (no membership): row kept, honest null cells.
	const bl = raw("group").find((r) => r.name === BL);
	assert.ok(bl, "reference-only zone keeps its row");
	assert.deepEqual(
		bl?.cells.map((c) => c.value),
		[null, null, null],
	);
	// field=kind → memberships.fields.kind per present rep.
	const pgKind = raw("kind").find((r) => r.name === PG);
	assert.deepEqual(
		pgKind?.cells.map((c) => c.value),
		["zone", "zone", null],
	);
	// field=name → the persisted matched-item cells, untouched.
	assert.deepEqual(
		raw("name")
			.find((r) => r.name === PG)
			?.cells.map((c) => c.value),
		[PG, PG, null],
	);
});

test("by item: ONE entity row set for every field, entityId-joined values", () => {
	const ids = (rows: ByItemRow[]) => rows.map((r) => r.entityId);
	assert.deepEqual(ids(by("name")), ids(byItem));
	assert.deepEqual(ids(by("group")), ids(byItem));
	assert.deepEqual(ids(by("kind")), ids(byItem));
	assert.deepEqual(ids(by("all")), ids(byItem));
	const pg = by("group").find((r) => r.entityId === PG);
	assert.deepEqual(
		pg?.cells.map((c) => c.value),
		["Лечение", "Лечение", null],
	);
	// All = structured multi-field cells (name + kind + group per rep).
	const all = by("all").find((r) => r.entityId === PG);
	assert.deepEqual(all?.cells[0]?.multi, [
		{ field: "kind", value: "zone" },
		{ field: "name", value: PG },
		{ field: "group", value: "Лечение" },
	]);
	assert.deepEqual(all?.cells[2]?.multi, [
		{ field: "kind", value: null },
		{ field: "name", value: null },
		{ field: "group", value: null },
	]);
});

test("R85 by item: canonical entity rows/state win; non-partition items stay visible", () => {
	const canonical: ByItemRow[] = [
		{ ...byItem[0], state: "stable" },
		...byItem.slice(1),
		{
			entityId: "питьевая галерея group",
			name: "Питьевая галерея",
			state: "flaky",
			present: 1,
			cells: [
				{ rep: 1, value: "Питьевая галерея" },
				{ rep: 2, value: null },
				{ rep: 3, value: null },
			],
		},
	];
	const rows = buildByItemRows({
		byItem: canonical,
		memberships,
		runs,
		field: "all",
		fieldNames: FIELD_NAMES,
		search: "",
	});
	// Mutant «partition memberships replace canonical byItem» → group row lost
	// and the first entity recomputed as flaky, both assertions RED.
	assert.equal(rows.length, 4);
	assert.equal(rows[0]?.state, "stable");
	assert.equal(rows[0]?.entityId, canonical[0]?.entityId);
	assert.ok(rows.some((row) => row.entityId === "питьевая галерея group"));
});

test("R84 by item: partition membership scopes measured fields; kind/all keep every entity", () => {
	const group: ByItemRow = {
		entityId: "лечение group",
		name: "Лечение",
		state: "stable",
		present: 3,
		cells: [
			{ rep: 1, value: "Лечение" },
			{ rep: 2, value: "Лечение" },
			{ rep: 3, value: "Лечение" },
		],
	};
	const input = [...byItem, group];
	const rows = (field: string, withMemberships = true) =>
		buildByItemRows({
			byItem: input,
			memberships: withMemberships ? memberships : [],
			runs,
			field,
			fieldNames: FIELD_NAMES,
			search: "",
		});
	// Mutant «byItem name leaks groups» → 4 instead of 3, RED.
	assert.equal(rows("name").length, 3);
	assert.equal(rows("group").length, 3);
	assert.equal(rows("kind").length, 4);
	assert.equal(rows("all").length, 4);
	// No partition/memberships = no filtering, byte-level row preservation.
	assert.equal(rows("name", false).length, 4);
});

test("same-named entities keep BOTH rows with their own values (real 0801)", () => {
	// REAL 0801: two aligned entities display as «Питьевая галерея
	// «Пятитысячник»» — one in group Лечение (reps 1–2), one in the
	// run-invented group «Питьевая галерея» (rep 3). The DTO byItem rows
	// collide (display-id join upstream); the memberships are authoritative.
	const name = PG;
	const dual: Membership[] = [
		{
			entityId: name,
			fields: { name, kind: "zone", group: "Лечение" },
			clusters: ["Лечение", "Лечение", null],
		},
		{
			entityId: name,
			fields: { name, kind: "zone", group: "Питьевая галерея" },
			clusters: [null, null, "Питьевая галерея"],
		},
	];
	const collidingByItem: ByItemRow[] = [
		byItem[0],
		{
			...byItem[0],
			entityId: "питьевая галерея пятитысячник zone питьевая галерея",
			present: 1,
			cells: [
				{ rep: 1, value: null },
				{ rep: 2, value: null },
				{ rep: 3, value: name },
			],
		},
	];
	const rows = buildByItemRows({
		byItem: collidingByItem,
		memberships: dual,
		runs,
		field: "group",
		fieldNames: FIELD_NAMES,
		search: "",
	});
	// Mutant target «display-id Map join»: the last membership overwrites
	// the first → both rows would show [null, null, «Питьевая галерея»].
	assert.equal(rows.length, 2);
	assert.deepEqual(
		rows[0]?.cells.map((c) => c.value),
		["Лечение", "Лечение", null],
	);
	assert.deepEqual(
		rows[1]?.cells.map((c) => c.value),
		[null, null, "Питьевая галерея"],
	);
	// Raw values: the golden row (present reps 1–2, golden group Лечение)
	// joins the presence-matching membership, never the rep-3 namesake.
	const rawPg = buildRawRows({
		rawValues: [rawValues[0]],
		memberships: dual,
		runs,
		field: "group",
		search: "",
	});
	assert.deepEqual(
		rawPg[0]?.cells.map((c) => c.value),
		["Лечение", "Лечение", null],
	);
	// Mutant target «Between-runs heat = golden gate» (owner @278): a per-cell
	// gate would give [1,1,0]; the presence fraction is 2/3 for the whole row.
	assert.deepEqual(
		rawPg[0]?.cells.map((c) => c.passedFraction),
		[2 / 3, 2 / 3, 2 / 3],
	);
});

test("by item: minority group reps are marked, never hidden (real 231835 row)", () => {
	// REAL «Корпус № 2» membership: majority «Размещение» (8/10 reps),
	// rep1 «Размещение и проживание» and rep5 «Проживание» differ.
	const moved: Membership = {
		entityId: "Корпус № 2",
		fields: {
			name: "Корпус № 2",
			kind: "zone",
			group: "Размещение и проживание",
		},
		clusters: [
			"Размещение и проживание",
			"Размещение",
			"Размещение",
			"Размещение",
			"Проживание",
			"Размещение",
			"Размещение",
			"Размещение",
			"Размещение",
			"Размещение",
		],
	};
	const movedRuns: RunRow[] = Array.from({ length: 10 }, (_, i) => ({
		...runs[0],
		runId: `rep-${i + 1}`,
		rep: i + 1,
	}));
	const movedByItem: ByItemRow[] = [
		{
			entityId: moved.entityId,
			name: "Корпус № 2",
			state: "stable",
			present: 10,
			cells: moved.clusters.map((c, i) => ({
				rep: i + 1,
				value: c == null ? null : "Корпус № 2",
			})),
		},
	];
	const rows = buildByItemRows({
		byItem: movedByItem,
		memberships: [moved],
		runs: movedRuns,
		field: "group",
		fieldNames: FIELD_NAMES,
		search: "",
	});
	const cells = rows[0]?.cells ?? [];
	assert.equal(cells.length, 10);
	assert.equal(cells[0]?.differsFromMajority, true);
	assert.equal(cells[4]?.differsFromMajority, true);
	assert.equal(cells[1]?.differsFromMajority, false);
	assert.equal(cells[0]?.value, "Размещение и проживание");
	assert.equal(cells[4]?.value, "Проживание");
});

test("errored Rep 1 does not shift Rep 2/3 clusters in byItem, rawValues, or colliding disambiguation", () => {
	const errorRuns: RunRow[] = [
		{ ...runs[0], rep: 1, status: "error" },
		{ ...runs[1], rep: 2, status: "done" },
		{ ...runs[2], rep: 3, status: "done" },
	];
	// partitionReport.heatmap.runIds only includes done runs [R2, R3],
	// so m.clusters has length 2 (indexed by [R2, R3]), not 3!
	const doneRunIds = [R2, R3];
	const errorMemberships: Membership[] = [
		{
			entityId: "item-alpha",
			fields: { name: "item-alpha", kind: "type-a", group: "group-1" },
			clusters: ["group-1", "group-2"],
		},
		{
			entityId: "item-dup",
			fields: { name: "item-dup", kind: "type-a", group: "group-1" },
			clusters: ["group-1", null],
		},
		{
			entityId: "item-dup",
			fields: { name: "item-dup", kind: "type-a", group: "group-2" },
			clusters: [null, "group-2"],
		},
	];
	const errorByItem: ByItemRow[] = [
		{
			entityId: "item-alpha",
			name: "item-alpha",
			state: "flaky",
			present: 2,
			cells: [
				{ rep: 1, value: null },
				{ rep: 2, value: "item-alpha" },
				{ rep: 3, value: "item-alpha" },
			],
		},
		{
			entityId: "item-dup#rep2",
			name: "item-dup",
			state: "flaky",
			present: 1,
			cells: [
				{ rep: 1, value: null },
				{ rep: 2, value: "item-dup" },
				{ rep: 3, value: null },
			],
		},
		{
			entityId: "item-dup#rep3",
			name: "item-dup",
			state: "flaky",
			present: 1,
			cells: [
				{ rep: 1, value: null },
				{ rep: 2, value: null },
				{ rep: 3, value: "item-dup" },
			],
		},
	];
	const groupByItem = buildByItemRows({
		byItem: errorByItem,
		memberships: errorMemberships,
		runs: errorRuns,
		doneRunIds,
		field: "group",
		fieldNames: FIELD_NAMES,
		search: "",
	});
	// Rep 1 errored -> null; Rep 2 -> clusters[0] ("group-1"); Rep 3 -> clusters[1] ("group-2")
	assert.deepEqual(
		groupByItem[0]?.cells.map((c) => ({ rep: c.rep, value: c.value })),
		[
			{ rep: 1, value: null },
			{ rep: 2, value: "group-1" },
			{ rep: 3, value: "group-2" },
		],
	);
	// Colliding display names still disambiguate cleanly when m.clusters.length < runs.length
	assert.deepEqual(
		groupByItem[1]?.cells.map((c) => c.value),
		[null, "group-1", null],
	);
	assert.deepEqual(
		groupByItem[2]?.cells.map((c) => c.value),
		[null, null, "group-2"],
	);

	// buildRawRows also aligns Rep 1 as null, Rep 2 as group-1, Rep 3 as group-2
	const errorRaw: RawRow[] = [
		{
			goldenId: "golden-alpha",
			name: "item-alpha",
			cells: [
				{ rep: 1, value: null, passedFraction: 0 },
				{ rep: 2, value: "item-alpha", passedFraction: 1 },
				{ rep: 3, value: "item-alpha", passedFraction: 1 },
			],
		},
	];
	const rawGroup = buildRawRows({
		rawValues: errorRaw,
		memberships: errorMemberships,
		runs: errorRuns,
		doneRunIds,
		field: "group",
		search: "",
	});
	assert.deepEqual(
		rawGroup[0]?.cells.map((c) => ({ rep: c.rep, value: c.value })),
		[
			{ rep: 1, value: null },
			{ rep: 2, value: "group-1" },
			{ rep: 3, value: "group-2" },
		],
	);
});

test("non-partitioned arbitrary schema (imageId/action/targetSlot) works without name/group/kind or memberships", () => {
	const imageByItem: ByItemRow[] = [
		{
			entityId: "img-01",
			name: "img-01",
			state: "stable",
			present: 3,
			cells: [
				{
					rep: 1,
					value: "img-01",
					fields: {
						imageId: "img-01",
						action: "assign",
						targetSlot: "lobby",
					},
				},
				{
					rep: 2,
					value: "img-01",
					fields: {
						imageId: "img-01",
						action: "assign",
						targetSlot: "lobby",
					},
				},
				{
					rep: 3,
					value: "img-01",
					fields: {
						imageId: "img-01",
						action: "discard",
						targetSlot: null,
					},
				},
			],
		},
	];
	const imageFields = ["imageId", "action", "targetSlot"];
	const actionRows = buildByItemRows({
		byItem: imageByItem,
		memberships: [],
		runs,
		field: "action",
		fieldNames: imageFields,
		search: "",
		partition: null,
		identityField: "imageId",
	});
	assert.equal(actionRows.length, 1);
	assert.deepEqual(
		actionRows[0]?.cells.map((c) => ({
			value: c.value,
			differs: c.differsFromMajority,
		})),
		[
			{ value: "assign", differs: false },
			{ value: "assign", differs: false },
			{ value: "discard", differs: true },
		],
	);

	const allRows = buildByItemRows({
		byItem: imageByItem,
		memberships: [],
		runs,
		field: "all",
		fieldNames: imageFields,
		search: "",
		partition: null,
		identityField: "imageId",
	});
	assert.deepEqual(allRows[0]?.cells[0]?.multi, [
		{ field: "imageId", value: "img-01" },
		{ field: "action", value: "assign" },
		{ field: "targetSlot", value: "lobby" },
	]);
	assert.equal(allRows[0]?.cells[2]?.differsFromMajority, true);

	const imageRaw: RawRow[] = [
		{
			goldenId: "img-01",
			name: "img-01",
			cells: [
				{
					rep: 1,
					value: "img-01",
					passedFraction: 1,
					golden: {
						imageId: { score: 1, passed: true },
						action: { score: 1, passed: true },
					},
					candidate: {
						value: "img-01",
						fields: {
							imageId: "img-01",
							action: "assign",
							targetSlot: "lobby",
						},
					},
				},
				{
					rep: 2,
					value: "img-01",
					passedFraction: 1,
					golden: {
						imageId: { score: 1, passed: true },
						action: { score: 0, passed: false },
					},
					candidate: {
						value: "img-01",
						fields: { imageId: "img-01", action: "discard", targetSlot: null },
					},
				},
				{
					rep: 3,
					value: "img-01",
					passedFraction: 1,
					golden: {
						imageId: { score: 1, passed: true },
						action: { score: 1, passed: true },
					},
					candidate: {
						value: "img-01",
						fields: {
							imageId: "img-01",
							action: "assign",
							targetSlot: "lobby",
						},
					},
				},
			],
		},
	];
	const rawAction = buildRawRows({
		rawValues: imageRaw,
		memberships: [],
		runs,
		field: "action",
		fieldNames: imageFields,
		search: "",
		partition: null,
		identityField: "imageId",
	});
	assert.equal(rawAction.length, 1);
	assert.deepEqual(
		rawAction[0]?.cells.map((c) => c.value),
		["assign", "discard", "assign"],
	);
	assert.equal(rawAction[0]?.cells[1]?.golden?.action?.passed, false);
});
