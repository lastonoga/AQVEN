/**
 * Between-runs value universe PERSISTENCE (owner @310, R80): the matrix
 * derive stores payload.betweenValues — per-field value clusters over ALL
 * reps including run-only values, aligned by the prepared matcher, with NO
 * golden anchor. Fixture mirrors the real 0801 shape (run-only «Грязелечебница»
 * rep 1 / «Лаборатория» rep 2; group values Лечение/Питание). The embedder is
 * a deterministic one-hot stand-in — the derive runs WITHOUT an LLM.
 *
 * §6 fail-before/pass-after: the mutant «derive skips betweenValues» (the
 * original lifecycle.ts never persisted the key) → the presence asserts go
 * RED. R81 (owner @341/@344): the mutant «hardcoded zone-only kind filter in
 * betweenValues» (the ORIGINAL R78/R80 partition.of universe) → kind=1 value
 * and the group-name asserts go RED. The value universe = ALL output entities
 * the probe itemizer emits (zone AND group AND any future kind), data-first.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createPlatformDb } from "@aqven/db";
import type { Client } from "@libsql/client";
import type { AqvenConfig } from "./config";
import {
	type LifecycleContext,
	createLifecycleRegistry,
	readStabilityReport,
} from "./lifecycle";
import type { ProbeDefinition } from "./runtime";

/** One-hot vectors: distinct values cosine 0 (< 0.8), identical values 1. */
const VECTORS: Record<string, number[]> = {
	Водолечебница: [1, 0, 0, 0, 0, 0],
	Грязелечебница: [0, 1, 0, 0, 0, 0],
	Лаборатория: [0, 0, 1, 0, 0, 0],
	Столовая: [0, 0, 0, 1, 0, 0],
	Лечение: [0, 0, 0, 0, 1, 0],
	Питание: [0, 0, 0, 0, 0, 1],
};
const embedder = Object.assign(
	async (texts: string[]): Promise<number[][]> =>
		texts.map((text) => VECTORS[text] ?? [1, 1, 1, 1, 1, 1]),
	{ model: "one-hot-test" },
);

const REP1 = [
	{ name: "Лечение", kind: "group" },
	{ name: "Водолечебница", kind: "zone", group: "Лечение" },
	{ name: "Грязелечебница", kind: "zone", group: "Лечение" },
	{ name: "Столовая", kind: "zone", group: "Питание" },
];
const REP2 = [
	{ name: "Лечение", kind: "group" },
	{ name: "Водолечебница", kind: "zone", group: "Лечение" },
	{ name: "Лаборатория", kind: "zone", group: "Лечение" },
	{ name: "Столовая", kind: "zone", group: "Питание" },
];

function definition(overrides: Partial<ProbeDefinition> = {}): ProbeDefinition {
	return {
		id: "probe",
		version: 1,
		sourceHash: "probe-source-v1",
		stability: {
			items: (result) => (result as { items: Record<string, unknown>[] }).items,
			fields: {
				kind: "exact",
				name: { type: "embedding", threshold: 0.8 },
				group: { type: "embedding", threshold: 0.8 },
			},
			partition: { of: "zone", clusterBy: "group" },
		},
		...overrides,
	};
}

async function seed(client: Client): Promise<void> {
	await client.execute({
		sql: "INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('probe-hash-v1', 'probe', 'probe', '1', '{}')",
		args: [],
	});
	for (const [index, runId] of ["run-1", "run-2"].entries()) {
		await client.execute({
			sql: `INSERT INTO runs (
				run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
				matrix_id, model_requested, resolved_policy_json
			) VALUES (?, 'probe-hash-v1', 'probe', 'full', 'done', 'dataset', 'input', 'matrix-1', 'model-v1', '{}')`,
			args: [runId],
		});
		await client.execute({
			sql: "INSERT INTO artifacts (run_id, name, json) VALUES (?, 'result', ?)",
			args: [runId, JSON.stringify({ items: index === 0 ? REP1 : REP2 })],
		});
	}
}

function context(client: Client, probe: ProbeDefinition): LifecycleContext {
	const config: AqvenConfig = {
		resources: { embedder },
		config: { embeddingThreshold: 0.8 },
	};
	return {
		client,
		probes: new Map([["probe", { definition: probe }]]),
		config,
	};
}

async function derivePayload(probe: ProbeDefinition) {
	const client = await createPlatformDb(":memory:");
	try {
		await seed(client);
		const registry = createLifecycleRegistry([]);
		await registry.matrixCompleted("matrix-1", context(client, probe));
		const read = await readStabilityReport("matrix-1", context(client, probe));
		assert.ok(read.state !== "not_computed", "report persisted");
		return read.stored.payload;
	} finally {
		client.close();
	}
}

test("derive persists betweenValues: run-only name values with per-rep presence", async () => {
	const payload = await derivePayload(definition());
	const bv = payload.betweenValues;
	assert.ok(bv, "betweenValues persisted (mutant «derive skips it» → RED)");
	const name = bv.name;
	assert.ok(name, "name field clusters exist");
	const dirty = name.find((r) => r.value === "Грязелечебница");
	assert.ok(dirty, "run-only «Грязелечебница» is a row (no golden anchor)");
	assert.deepEqual(dirty.cells, [
		{ rep: 1, value: "Грязелечебница" },
		{ rep: 2, value: null },
	]);
	const lab = name.find((r) => r.value === "Лаборатория");
	assert.ok(lab, "run-only «Лаборатория» is a row");
	assert.deepEqual(lab.cells, [
		{ rep: 1, value: null },
		{ rep: 2, value: "Лаборатория" },
	]);
	const water = name.find((r) => r.value === "Водолечебница");
	assert.deepEqual(water?.cells, [
		{ rep: 1, value: "Водолечебница" },
		{ rep: 2, value: "Водолечебница" },
	]);
	// R81 (owner @341/@344): group reference NAMES are part of the name
	// universe — all output entities, no kind filter. «Лечение» is a group
	// entity present in both reps.
	const treatment = name.find((r) => r.value === "Лечение");
	assert.ok(treatment, "group entity name «Лечение» is a name value row");
	assert.deepEqual(treatment.cells, [
		{ rep: 1, value: "Лечение" },
		{ rep: 2, value: "Лечение" },
	]);
});

test("derive betweenValues: kind = zone AND group (2 values); group VALUES exact", async () => {
	const payload = await derivePayload(definition());
	const bv = payload.betweenValues;
	assert.ok(bv);
	// group field: zones carry group values; group entities have no group
	// field → contribute nothing (never an empty-string value).
	assert.deepEqual(bv.group.map((r) => r.value).sort(), ["Лечение", "Питание"]);
	assert.ok(!bv.group.some((r) => r.value === ""), "no empty group value");
	assert.deepEqual(bv.group.find((r) => r.value === "Лечение")?.cells, [
		{ rep: 1, value: "Лечение" },
		{ rep: 2, value: "Лечение" },
	]);
	// M4 mutant «zone-only kind filter» (ORIGINAL R78) → ["zone"] RED here.
	assert.deepEqual(
		bv.kind.map((r) => r.value).sort(),
		["group", "zone"],
		"kind universe = both kinds the probe emits (owner @341: «у нас же 2 kind»)",
	);
	assert.deepEqual(bv.kind.find((r) => r.value === "zone")?.cells, [
		{ rep: 1, value: "zone" },
		{ rep: 2, value: "zone" },
	]);
	assert.deepEqual(bv.kind.find((r) => r.value === "group")?.cells, [
		{ rep: 1, value: "group" },
		{ rep: 2, value: "group" },
	]);
});

test("no golden bound → betweenValues still derived (between-runs needs no reference)", async () => {
	const payload = await derivePayload(definition());
	assert.equal(payload.goldenReport, undefined, "control: no golden measured");
	assert.ok(payload.betweenValues, "value universe exists without golden");
	assert.ok(
		payload.betweenValues.name.some((r) => r.value === "Грязелечебница"),
	);
});

test("probe schema change (new kind + new field) adapts without code edits (@344)", async () => {
	// The probe declares an extra kind «service» and an extra compare field
	// «capacity». Nothing in derive/mapper hardcodes kinds or fields — the
	// value universe picks both up data-first from the probe declaration.
	const serviceRep1 = [
		...REP1,
		{ name: "Массаж", kind: "service", capacity: "10" },
	];
	const serviceRep2 = [
		...REP2,
		{ name: "Массаж", kind: "service", capacity: "10" },
	];
	const client = await createPlatformDb(":memory:");
	try {
		await client.execute({
			sql: "INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('probe-hash-v1', 'probe', 'probe', '1', '{}')",
			args: [],
		});
		for (const [index, runId] of ["run-1", "run-2"].entries()) {
			await client.execute({
				sql: `INSERT INTO runs (
					run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
					matrix_id, model_requested, resolved_policy_json
				) VALUES (?, 'probe-hash-v1', 'probe', 'full', 'done', 'dataset', 'input', 'matrix-1', 'model-v1', '{}')`,
				args: [runId],
			});
			await client.execute({
				sql: "INSERT INTO artifacts (run_id, name, json) VALUES (?, 'result', ?)",
				args: [
					runId,
					JSON.stringify({ items: index === 0 ? serviceRep1 : serviceRep2 }),
				],
			});
		}
		const probe = definition({
			stability: {
				items: (result) =>
					(result as { items: Record<string, unknown>[] }).items,
				fields: {
					kind: "exact",
					name: { type: "embedding", threshold: 0.8 },
					group: { type: "embedding", threshold: 0.8 },
					capacity: "exact",
				},
				partition: { of: "zone", clusterBy: "group" },
			},
		});
		const registry = createLifecycleRegistry([]);
		await registry.matrixCompleted("matrix-1", context(client, probe));
		const read = await readStabilityReport("matrix-1", context(client, probe));
		assert.ok(read.state !== "not_computed");
		const bv = read.stored.payload.betweenValues;
		assert.ok(bv);
		assert.ok(
			bv.kind.some((r) => r.value === "service"),
			"new kind is a value row",
		);
		assert.ok(
			bv.name.some((r) => r.value === "Массаж"),
			"new entity name is a row",
		);
		assert.ok(bv.capacity, "new compare field gets its own value clusters");
		assert.deepEqual(
			bv.capacity.map((r) => r.value),
			["10"],
		);
	} finally {
		client.close();
	}
});

test("custom-match probe (no compare fields) → no betweenValues key (byte-identical old shape)", async () => {
	const payload = await derivePayload(
		definition({
			stability: {
				items: (result) =>
					(result as { items: Record<string, unknown>[] }).items,
				match: (a, b) => a.id === b.id,
			},
		}),
	);
	assert.ok(!("betweenValues" in payload), "no prepared matcher → no key");
	assert.ok(
		!("fieldsPresence" in payload),
		"same convention as fieldsPresence",
	);
});

/* ---------- @318: the model's candidate output is persisted ---------- */

test("derive joins run_golden candidate into cells: fail never hides the model output", async () => {
	const { mkdtempSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const path = await import("node:path");
	const { normalizeText } = await import("./stability");
	const dir = mkdtempSync(path.join(tmpdir(), "r80-candidate-"));
	const goldenFile = path.join(dir, "golden.json");
	writeFileSync(
		goldenFile,
		JSON.stringify([{ name: "Водолечебница", kind: "zone", group: "Лечение" }]),
	);
	const goldenId = normalizeText("Водолечебница zone Лечение");
	const client = await createPlatformDb(":memory:");
	try {
		await seed(client);
		// Persisted per-rep run_golden reports: rep1 matched, rep2 a FAILED
		// nearest candidate («Грязелечебница», name 0.59 < 0.8).
		for (const [runId, matched] of [
			["run-1", true],
			["run-2", false],
		] as const) {
			const candidateFields = matched
				? { name: "Водолечебница", kind: "zone", group: "Лечение" }
				: { name: "Грязелечебница", kind: "zone", group: "Лечение" };
			await client.execute({
				sql: "INSERT INTO stability_reports (scope_id, report_kind, probe_id, fingerprint, report_json, computed_at) VALUES (?, 'run_golden', 'probe', 'fp', ?, '2026-11-25T09:00:00.000Z')",
				args: [
					runId,
					JSON.stringify({
						rows: [
							{
								goldenId,
								goldenText: "Водолечебница",
								matched,
								candidateText: candidateFields.name,
								nearestScore: matched ? null : 0.59,
								candidateRunOnlyIndex: null,
								goldenFields: {
									name: "Водолечебница",
									kind: "zone",
									group: "Лечение",
								},
								candidateFields,
								fieldScores: [
									{
										field: "kind",
										score: 1,
										threshold: 1,
										notApplicable: false,
										passed: true,
									},
									{
										field: "name",
										score: matched ? 1 : 0.59,
										threshold: 0.8,
										notApplicable: false,
										passed: matched,
									},
									{
										field: "group",
										score: 1,
										threshold: 0.8,
										notApplicable: false,
										passed: true,
									},
								],
							},
						],
					}),
				],
			});
		}
		const probe = definition({
			golden: {
				file: goldenFile,
				stabilityItemAdapter: (p) => {
					const r = p as { name: string; kind: string; group: string };
					return { name: r.name, kind: r.kind, group: r.group };
				},
			},
		});
		const registry = createLifecycleRegistry([]);
		await registry.matrixCompleted("matrix-1", context(client, probe));
		const read = await readStabilityReport("matrix-1", context(client, probe));
		assert.ok(read.state !== "not_computed");
		const entry = read.stored.payload.itemAnalysis.find(
			(e) => e.kind === "blind" && e.id === goldenId,
		);
		assert.ok(entry, "golden target analysed");
		const [c1, c2] = entry.cells;
		assert.deepEqual(c1.candidate, {
			value: "Водолечебница",
			fields: { name: "Водолечебница", kind: "zone", group: "Лечение" },
		});
		// The FAILED rep keeps the model's nearest candidate — never hidden.
		assert.equal(c2.golden?.name.passed, false);
		assert.deepEqual(c2.candidate, {
			value: "Грязелечебница",
			fields: { name: "Грязелечебница", kind: "zone", group: "Лечение" },
		});
		// R81 (@344): golden bound does NOT shrink the between-runs value
		// universe — group entities still participate (no kind filter).
		const bv = read.stored.payload.betweenValues;
		assert.ok(bv);
		assert.deepEqual(bv.kind.map((r) => r.value).sort(), ["group", "zone"]);
		assert.ok(bv.name.some((r) => r.value === "Лечение"));
	} finally {
		client.close();
	}
});
