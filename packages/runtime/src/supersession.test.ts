/**
 * Supersession (owner @245 «Сделать supersession-исключение»): a replay
 * REPLACES the rep it resumed from — the superseded run is excluded from
 * every matrix aggregate but stays in the journal. Fixture = the REAL
 * matrix 0801 lineage (d61f0571 error rep3 → 000a7b92 done replay, same
 * matrixId+rep). Fail-before targets (§6): the «superseded not excluded»
 * mutant turns the aggregate assertions RED (infra.error, cells, items,
 * passAt1 on the done-replay case); the no-lineage control stays
 * byte-identical (payload carries no supersededRuns, fingerprint formula
 * unchanged).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createPlatformDb } from "@aqven/db";
import type { Client } from "@libsql/client";
import {
	type LineageRun,
	readStabilityReport,
	recomputeStabilityReport,
	supersededByOf,
} from "./lifecycle";
import type { ProbeDefinition } from "./runtime";

/* Real matrix stab-zone.clean-dedup-2026-11-250801 run ids. */
const R1 = "e90f6e33-1423-4858-9a7a-8e23be639867";
const R2 = "05c260c9-6ec8-4e84-99ae-288c1eb91423";
const R3 = "d61f0571-6ac4-48c8-8415-49cca5bef0eb";
const R4 = "000a7b92-8785-450e-9cd9-049993b303e2";
const MATRIX = "stab-zone.clean-dedup-2026-11-250801";
const HASH = "probe-hash-supersession";

function definition(): ProbeDefinition {
	return {
		id: "probe",
		version: 1,
		sourceHash: "probe-source-supersession",
		stability: {
			items: (result) =>
				(result as { ids: string[] }).ids.map((name) => ({ name })),
			fields: { name: "exact" },
		},
	};
}

interface SeedRun {
	id: string;
	rep: number;
	status: string;
	startedAt: string;
	finishedAt: string;
	ids?: string[];
	resumedFrom?: string;
	/** Cost/retries the superseded run would pollute the aggregates with. */
	extraCost?: number;
	retries?: number;
}

async function seed(client: Client, runs: SeedRun[]): Promise<void> {
	await client.execute({
		sql: "INSERT INTO definitions (hash, kind, id, version, content_json) VALUES (?, 'probe', 'probe', '1', '{}')",
		args: [HASH],
	});
	for (const run of runs) {
		await client.execute({
			sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
			      matrix_id, model_requested, resolved_policy_json, variant_json, started_at, finished_at, resumed_from)
			      VALUES (?, ?, 'probe', 'full', ?, 'dataset', 'input', ?, 'model-v1', '{}', ?, ?, ?, ?)`,
			args: [
				run.id,
				HASH,
				run.status,
				MATRIX,
				JSON.stringify({ rep: run.rep }),
				run.startedAt,
				run.finishedAt,
				run.resumedFrom ?? null,
			],
		});
		if (run.ids !== undefined) {
			await client.execute({
				sql: "INSERT INTO artifacts (run_id, name, json) VALUES (?, 'result', ?)",
				args: [run.id, JSON.stringify({ ids: run.ids })],
			});
		}
		await client.execute({
			sql: `INSERT INTO attempts (attempt_id, run_id, step_row_id, stage, agent_name, model_requested,
			      attempt_seq, status, finish_reason, prompt, raw_output, parsed_output, usage_json, duration_ms, started_at)
			      VALUES (?, ?, NULL, 's1', 'agent-v1', 'model-v1', 1, ?, 'stop', 'P', '{}', '{}', ?, 1000, ?)`,
			args: [
				`${run.id}-a1`,
				run.id,
				run.status === "error" ? "error" : "ok",
				JSON.stringify({
					inputTokens: 10,
					outputTokens: 5,
					raw: { cost: run.extraCost ?? 0.005 },
				}),
				run.startedAt,
			],
		});
		for (let i = 0; i < (run.retries ?? 0); i++) {
			await client.execute({
				sql: "INSERT INTO run_events (run_id, type, payload_json) VALUES (?, 'llm_retry', '{}')",
				args: [run.id],
			});
		}
	}
}

/** The real 0801 shape: rep1/rep2 done, rep3 error, rep3 replay done. */
function realLineage(): SeedRun[] {
	return [
		{
			id: R3,
			rep: 3,
			status: "error",
			startedAt: "2026-11-25T08:01:56.634Z",
			finishedAt: "2026-11-25T08:04:01.885Z",
			extraCost: 0.05,
			retries: 2,
		},
		{
			id: R1,
			rep: 1,
			status: "done",
			startedAt: "2026-11-25T08:01:56.661Z",
			finishedAt: "2026-11-25T08:03:33.593Z",
			ids: ["alpha", "beta"],
		},
		{
			id: R2,
			rep: 2,
			status: "done",
			startedAt: "2026-11-25T08:01:56.685Z",
			finishedAt: "2026-11-25T08:03:45.576Z",
			ids: ["alpha", "beta"],
		},
		{
			id: R4,
			rep: 3,
			status: "done",
			startedAt: "2026-11-25T08:49:54.728Z",
			finishedAt: "2026-11-25T08:51:20.203Z",
			ids: ["alpha", "beta", "gamma"],
			resumedFrom: R3,
		},
	];
}

function ctx(client: Client) {
	return {
		client,
		probes: new Map([["probe", { definition: definition() }]]),
	};
}

/* ---------- unit: the ONE supersession rule ---------- */

const lineageRun = (
	over: Partial<LineageRun> & { runId: string },
): LineageRun => ({
	status: "done",
	startedAt: "2026-11-25T08:00:00.000Z",
	rep: 1,
	resumedFrom: null,
	...over,
});

test("supersededByOf: direct and transitive replay chains map to the latest done successor", () => {
	const mid = lineageRun({
		runId: "mid",
		status: "error",
		startedAt: "2026-11-25T08:10:00.000Z",
		resumedFrom: "orig",
	});
	const last = lineageRun({
		runId: "last",
		startedAt: "2026-11-25T08:20:00.000Z",
		resumedFrom: "mid",
	});
	const map = supersededByOf([
		lineageRun({ runId: "orig", status: "error" }),
		mid,
		last,
	]);
	assert.equal(map.get("orig"), "last");
	assert.equal(map.get("mid"), "last");
	assert.equal(map.has("last"), false);
});

test("supersededByOf: different rep, non-done successor or earlier start never supersede", () => {
	const base = lineageRun({ runId: "orig", status: "error" });
	// Different rep.
	assert.equal(
		supersededByOf([
			base,
			lineageRun({
				runId: "other-rep",
				rep: 2,
				startedAt: "2026-11-25T09:00:00.000Z",
				resumedFrom: "orig",
			}),
		]).size,
		0,
	);
	// Running / aborted / error successors are not terminal success.
	for (const status of ["running", "aborted", "error"]) {
		assert.equal(
			supersededByOf([
				base,
				lineageRun({
					runId: "succ",
					status,
					startedAt: "2026-11-25T09:00:00.000Z",
					resumedFrom: "orig",
				}),
			]).size,
			0,
			`status ${status} must not supersede`,
		);
	}
	// A done run started EARLIER (clock skew) is not a replacement.
	assert.equal(
		supersededByOf([
			lineageRun({
				runId: "orig",
				status: "error",
				startedAt: "2026-11-25T10:00:00.000Z",
			}),
			lineageRun({
				runId: "succ",
				startedAt: "2026-11-25T09:00:00.000Z",
				resumedFrom: "orig",
			}),
		]).size,
		0,
	);
	// No lineage at all → empty (replay-free matrices untouched).
	assert.equal(supersededByOf([base]).size, 0);
});

/* ---------- derive: real 0801 lineage ---------- */

test("matrix derive excludes the superseded error rep from every aggregate", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		await seed(client, realLineage());
		const stored = await recomputeStabilityReport(MATRIX, ctx(client));
		const payload = stored.payload;
		// Mutant target: without exclusion infra.error=1, retries=2 and the
		// superseded run's cost pollute the totals; cells/itemsByRun carry 4 runs.
		assert.equal(payload.report.infra.done, 3);
		assert.equal(payload.report.infra.error, 0);
		assert.equal(payload.report.infra.retries, 0);
		assert.ok(
			Math.abs(payload.report.infra.totalCost - 0.015) < 1e-9,
			`cost must exclude the superseded run (got ${payload.report.infra.totalCost})`,
		);
		assert.deepEqual(payload.supersededRuns, { [R3]: R4 });
		assert.deepEqual(
			Object.keys(payload.itemsByRun).sort(),
			[R1, R2, R4].sort(),
		);
		for (const entry of payload.itemAnalysis) {
			assert.equal(entry.cells.length, 3);
			assert.equal(entry.runs, 3);
			assert.ok(!entry.cells.some((cell) => cell.runId === R3));
		}
		// Honest 3-done-rep metrics: alpha/beta in all 3, gamma only in replay.
		assert.equal(payload.report.itemsTotal, 3);
		assert.equal(payload.report.stableCount, 2);
		assert.equal(payload.report.flakyCount, 1);
		assert.ok(Math.abs(payload.report.passAt1 - 7 / 9) < 1e-9);
		assert.ok(Math.abs(payload.report.passAtM - 2 / 3) < 1e-9);
		assert.equal(payload.report.totalPairs, 3);
		// Fingerprint formula unchanged → the recompute reads fresh.
		const read = await readStabilityReport(MATRIX, ctx(client));
		assert.equal(read.state, "fresh");
	} finally {
		client.close();
	}
});

test("superseded derive equals a control derive with ONLY the 3 done reps", async () => {
	const withReplay = await createPlatformDb(":memory:");
	const control = await createPlatformDb(":memory:");
	try {
		await seed(withReplay, realLineage());
		await seed(
			control,
			realLineage().filter((run) => run.id !== R3),
		);
		const a = (await recomputeStabilityReport(MATRIX, ctx(withReplay))).payload
			.report;
		const b = (await recomputeStabilityReport(MATRIX, ctx(control))).payload
			.report;
		const metrics = (report: typeof a) => ({
			passAt1: report.passAt1,
			passAtM: report.passAtM,
			gap: report.gap,
			itemsTotal: report.itemsTotal,
			stableCount: report.stableCount,
			flakyCount: report.flakyCount,
			neverCount: report.neverCount,
			meanPairwiseSimilarity: report.meanPairwiseSimilarity,
			identicalPairs: report.identicalPairs,
			totalPairs: report.totalPairs,
			infra: report.infra,
		});
		assert.deepEqual(metrics(a), metrics(b));
	} finally {
		withReplay.close();
		control.close();
	}
});

test("a replay of a DONE rep replaces its items too (aggregate mutant target)", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		const runs = realLineage().map((run) =>
			run.id === R3
				? {
						...run,
						status: "done",
						ids: ["alpha", "beta", "delta"],
						extraCost: 0.005,
					}
				: run,
		);
		await seed(client, runs);
		const payload = (await recomputeStabilityReport(MATRIX, ctx(client)))
			.payload;
		// Mutant target: without exclusion done=4, universe grows by "delta"
		// (itemsTotal 4) and passAt1 drops to 10/16 — the replaced rep counts twice.
		assert.equal(payload.report.infra.done, 3);
		assert.equal(payload.report.itemsTotal, 3);
		assert.ok(Math.abs(payload.report.passAt1 - 7 / 9) < 1e-9);
		assert.deepEqual(payload.supersededRuns, { [R3]: R4 });
	} finally {
		client.close();
	}
});

test("a still-running replay does NOT supersede the failed rep yet", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		await seed(
			client,
			realLineage().map((run) =>
				run.id === R4 ? { ...run, status: "running", ids: undefined } : run,
			),
		);
		const payload = (await recomputeStabilityReport(MATRIX, ctx(client)))
			.payload;
		assert.equal(payload.supersededRuns, undefined);
		assert.equal(payload.report.infra.error, 1);
		assert.equal(payload.report.infra.done, 2);
	} finally {
		client.close();
	}
});

test("replay-free matrix payload carries no supersededRuns (byte-identical form)", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		await seed(
			client,
			realLineage().filter((run) => run.id !== R3 && run.id !== R4),
		);
		const stored = await recomputeStabilityReport(MATRIX, ctx(client));
		assert.equal(stored.payload.supersededRuns, undefined);
		assert.ok(!("supersededRuns" in stored.payload));
		assert.equal(stored.payload.report.infra.done, 2);
		assert.equal(stored.payload.report.totalPairs, 1);
	} finally {
		client.close();
	}
});
