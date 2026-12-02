/**
 * Battle fixes 2026-11-25 (owner @52):
 *  - repeatsPlanned: the planned n persisted at launch (ui_stability_launch /
 *    stability_launch event, registry action.n backfill, runs.length fallback)
 *    is persisted by the matrix derive and served by the API contract.
 *  - cells.golden: per-field gate of each rep vs the GOLDEN value, joined from
 *    the persisted per-rep run_golden reports; absent without a stored report
 *    (honest no-data, recompute fills).
 * Fail-before targets: resolveRepeatsPlanned returning runCount always; the
 * derive skipping the run_golden join; buildFieldsData dropping cell.golden.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createPlatformDb } from "@aqven/db";
import type { Client } from "@libsql/client";
import { buildFieldsData } from "./api/matrix";
import {
	type LifecycleContext,
	type StabilityReportPayload,
	recomputeStabilityReport,
	resolveRepeatsPlanned,
} from "./lifecycle";
import type { ProbeDefinition } from "./runtime";

function tempDir(): string {
	return mkdtempSync(path.join(tmpdir(), "lifecycle-plan-"));
}

function definition(): ProbeDefinition {
	return {
		id: "probe",
		version: 1,
		sourceHash: "probe-source-v1",
		golden: { set: "gold" },
		stability: {
			items: (result) =>
				(result as { ids: string[] }).ids.map((name) => ({ name })),
			fields: { name: "exact" },
		},
	};
}

function context(client: Client): LifecycleContext {
	return {
		client,
		probes: new Map([["probe", { definition: definition() }]]),
		config: {},
	};
}

/** Two done reps (run-1: alpha; run-2: alpha+beta) + approved golden alpha/beta. */
async function seedMatrix(client: Client): Promise<void> {
	await client.execute({
		sql: "INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('probe-hash-v1', 'probe', 'probe', '1', '{}')",
	});
	await client.execute({
		sql: "INSERT INTO golden_sets (golden_id, name, version, status) VALUES ('golden-1', 'gold', 1, 'approved')",
	});
	for (const name of ["alpha", "beta"]) {
		await client.execute({
			sql: "INSERT INTO golden_items (golden_id, item_key, payload_json) VALUES ('golden-1', ?, ?)",
			args: [name, JSON.stringify({ name })],
		});
	}
	for (const [runId, ids] of [
		["run-1", ["alpha"]],
		["run-2", ["alpha", "beta"]],
	] as const) {
		await client.execute({
			sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
			      matrix_id, model_requested, resolved_policy_json, started_at, finished_at)
			      VALUES (?, 'probe-hash-v1', 'probe', 'full', 'done', 'dataset', 'input', 'matrix-1', 'model-v1', '{}', ?, ?)`,
			args: [
				runId,
				runId === "run-1"
					? "2026-11-24T22:00:00.000Z"
					: "2026-11-24T22:05:00.000Z",
				runId === "run-1"
					? "2026-11-24T22:03:00.000Z"
					: "2026-11-24T22:07:00.000Z",
			],
		});
		await client.execute({
			sql: "INSERT INTO artifacts (run_id, name, json) VALUES (?, 'result', ?)",
			args: [runId, JSON.stringify({ ids })],
		});
	}
}

function goldenReportJson(runId: string): string {
	// Persisted run_golden shape (RunGoldenComparisonDto): per-goldenId field
	// gates. run-1 matched alpha exactly; beta is a near-miss (score below the
	// threshold) with one not-applicable field.
	return JSON.stringify({
		runId,
		probeId: "probe",
		goldenTarget: "gold",
		embeddingModel: null,
		totals: {
			golden: 2,
			matched: 1,
			missing: 1,
			runItems: 1,
			runOnlyClusters: 0,
			runOnlyLinked: 0,
		},
		fields: [],
		rows: [
			{
				goldenId: "alpha",
				goldenText: "alpha",
				matched: true,
				candidateText: "alpha",
				nearestScore: null,
				candidateRunOnlyIndex: null,
				goldenFields: { name: "alpha" },
				candidateFields: { name: "alpha" },
				fieldScores: [
					{
						field: "name",
						score: 1,
						threshold: 1,
						notApplicable: false,
						passed: true,
					},
				],
			},
			{
				goldenId: "beta",
				goldenText: "beta",
				matched: false,
				candidateText: "alpha",
				nearestScore: 0.2,
				candidateRunOnlyIndex: null,
				goldenFields: { name: "beta" },
				candidateFields: { name: "alpha" },
				fieldScores: [
					{
						field: "name",
						score: 0.2,
						threshold: 1,
						notApplicable: false,
						passed: false,
					},
					{
						field: "kind",
						score: 0,
						threshold: 1,
						notApplicable: true,
						passed: true,
					},
				],
			},
		],
		runOnly: [],
		partition: null,
	});
}

async function seedRunGolden(client: Client, runId: string): Promise<void> {
	await client.execute({
		sql: `INSERT INTO stability_reports (scope_id, report_kind, probe_id, fingerprint, report_json)
		      VALUES (?, 'run_golden', 'probe', 'fp-rg', ?)`,
		args: [runId, goldenReportJson(runId)],
	});
}

async function seedLaunchEvent(
	client: Client,
	n: number,
	type = "ui_stability_launch",
): Promise<void> {
	await client.execute({
		sql: "INSERT INTO run_events (run_id, type, payload_json) VALUES ('run-1', ?, ?)",
		args: [type, JSON.stringify({ matrixId: "matrix-1", n, pid: 4242 })],
	});
}

/* ---------- resolveRepeatsPlanned ---------- */

test("repeatsPlanned: launch event n wins over the observed run count", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		await seedMatrix(client);
		await seedLaunchEvent(client, 3);
		assert.equal(await resolveRepeatsPlanned(client, "matrix-1", 2), 3);
		// CLI plan event is the same source class.
		const client2 = await createPlatformDb(":memory:");
		try {
			await seedMatrix(client2);
			await seedLaunchEvent(client2, 7, "stability_launch");
			assert.equal(await resolveRepeatsPlanned(client2, "matrix-1", 2), 7);
		} finally {
			client2.close();
		}
	} finally {
		client.close();
	}
});

test("repeatsPlanned: registry action.n backfills when no launch event landed", async () => {
	const cwd = tempDir();
	const client = await createPlatformDb(":memory:");
	try {
		await seedMatrix(client);
		mkdirSync(path.join(cwd, ".aqven"), { recursive: true });
		writeFileSync(
			path.join(cwd, ".aqven", "ui-processes.json"),
			JSON.stringify({
				version: 1,
				entries: [
					{
						pid: 4242,
						launchedAt: "2026-11-24T22:00:19.457Z",
						matrixId: "matrix-1",
						runId: "run-1",
						action: { type: "stabilize", probeId: "probe", n: 5 },
					},
				],
			}),
		);
		assert.equal(await resolveRepeatsPlanned(client, "matrix-1", 2, cwd), 5);
		// The event still wins over the registry when both exist.
		await seedLaunchEvent(client, 3);
		assert.equal(await resolveRepeatsPlanned(client, "matrix-1", 2, cwd), 3);
	} finally {
		client.close();
	}
});

test("repeatsPlanned: no persisted plan → honest runs.length fallback", async () => {
	const cwd = tempDir();
	const client = await createPlatformDb(":memory:");
	try {
		await seedMatrix(client);
		assert.equal(await resolveRepeatsPlanned(client, "matrix-1", 2, cwd), 2);
		// A registry entry for ANOTHER matrix never leaks its n.
		mkdirSync(path.join(cwd, ".aqven"), { recursive: true });
		writeFileSync(
			path.join(cwd, ".aqven", "ui-processes.json"),
			JSON.stringify({
				entries: [
					{
						pid: 1,
						matrixId: "matrix-OTHER",
						action: { type: "stabilize", n: 10 },
					},
				],
			}),
		);
		assert.equal(await resolveRepeatsPlanned(client, "matrix-1", 2, cwd), 2);
	} finally {
		client.close();
	}
});

/* ---------- derive persistence ---------- */

test("matrix derive persists repeatsPlanned and per-rep golden gate cells", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		await seedMatrix(client);
		await seedLaunchEvent(client, 3);
		await seedRunGolden(client, "run-1"); // run-2 has NO run_golden report
		const stored = await recomputeStabilityReport("matrix-1", context(client));
		assert.equal(stored.payload.repeatsPlanned, 3);

		const blind = stored.payload.itemAnalysis.filter((e) => e.kind === "blind");
		assert.deepEqual(blind.map((e) => e.id).sort(), ["alpha", "beta"]);
		const alpha = blind.find((e) => e.id === "alpha");
		const beta = blind.find((e) => e.id === "beta");
		// rep 1: gates joined from the persisted run_golden report.
		assert.deepEqual(alpha?.cells[0]?.golden, {
			name: { score: 1, passed: true },
		});
		assert.deepEqual(beta?.cells[0]?.golden, {
			name: { score: 0.2, passed: false },
			kind: { score: null, passed: true }, // notApplicable → null score
		});
		// rep 2: no stored run_golden report → honest no-data (field absent).
		assert.equal(alpha?.cells[1]?.golden, undefined);
		assert.equal(beta?.cells[1]?.golden, undefined);
	} finally {
		client.close();
	}
});

test("golden gates appear only after a recompute fills them (old payload stays honest)", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		await seedMatrix(client);
		// First derive WITHOUT any run_golden report: no golden cells.
		const before = await recomputeStabilityReport("matrix-1", context(client));
		assert.ok(
			before.payload.itemAnalysis.every((entry) =>
				entry.cells.every((cell) => cell.golden === undefined),
			),
		);
		// The run_golden report lands later (run finalize); recompute fills.
		await seedRunGolden(client, "run-1");
		const after = await recomputeStabilityReport("matrix-1", context(client));
		const alpha = after.payload.itemAnalysis.find((e) => e.id === "alpha");
		assert.deepEqual(alpha?.cells[0]?.golden, {
			name: { score: 1, passed: true },
		});
	} finally {
		client.close();
	}
});

/* ---------- API contract assembly ---------- */

function payloadWithGoldenCell(): StabilityReportPayload {
	const item = { id: "alpha", text: "alpha", fields: { name: "alpha" } };
	return {
		schemaVersion: 1,
		report: {
			passAt1: 1,
			passAtM: 1,
			gap: 0,
			itemsTotal: 1,
			stableCount: 1,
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
		itemsByRun: { "run-1": [item], "run-2": [item] },
		goldenItems: [item],
		itemAnalysis: [
			{
				id: "alpha",
				text: "alpha",
				kind: "blind",
				target: item,
				present: 2,
				runs: 2,
				cells: [
					{
						runId: "run-1",
						state: "present",
						item,
						golden: { name: { score: 1, passed: true } },
					},
					{ runId: "run-2", state: "present", item },
				],
			},
		],
		display: {
			fieldDescriptions: {},
			fieldRules: {},
			fieldThresholds: {},
			itemSetup: { item: "fixture", id: "fixture" },
			comparisonRule: "fixture",
			customMatch: false,
		},
	};
}

test("buildFieldsData copies cell.golden into rawValues and keeps no-data cells bare", () => {
	const fields = buildFieldsData(payloadWithGoldenCell());
	const cells = fields.rawValues[0]?.cells ?? [];
	assert.deepEqual(cells[0]?.golden, { name: { score: 1, passed: true } });
	assert.equal(
		Object.hasOwn(cells[1] ?? {}, "golden"),
		false,
		"a cell without persisted gates must NOT carry a golden key",
	);
});
