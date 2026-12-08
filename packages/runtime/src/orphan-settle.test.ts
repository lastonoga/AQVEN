/**
 * Orphan liveness settle (battle 2026-11-25: rep 3 of matrix 2200 stayed
 * running for hours after pid 64245 died silently). The reconcile path must
 * finalize provably dead-owner runs as aborted («process died», never a fake
 * done) and NEVER touch a run with live-owner evidence.
 * Fail-before target: removing the liveness check settles the LIVE-pid run.
 * Real Node children (not mocks) — the evidence is actual process death.
 */
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createPlatformDb } from "@aqven/db";
import type { Client } from "@libsql/client";
import type { ApiContext } from "./api/context";
import {
	deadOwnerEvidence,
	runControlStatuses,
	settleOrphanedRuns,
} from "./api/control";
import { createApiApp } from "./api/routes";
import { acquireRestartLease } from "./restart-lease";

function tempDir(): string {
	return mkdtempSync(path.join(tmpdir(), "orphan-settle-"));
}

function spawnChild(): ChildProcess {
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
		detached: true,
		stdio: "ignore",
	});
	child.unref();
	return child;
}

async function killAndWait(child: ChildProcess): Promise<void> {
	if (child.pid === undefined) return;
	const exited = once(child, "exit");
	child.kill("SIGKILL");
	await exited;
	// The pid must be GONE (ESRCH), not a zombie — positive death evidence.
	for (let attempt = 0; attempt < 100; attempt += 1) {
		try {
			process.kill(child.pid, 0);
		} catch {
			return;
		}
		await sleep(10);
	}
	throw new Error(`pid ${child.pid} still observable after SIGKILL`);
}

function lstartOf(pid: number): string {
	return spawnSync("ps", ["-p", String(pid), "-o", "lstart="], {
		encoding: "utf8",
	}).stdout.trim();
}

function writeRegistry(
	cwd: string,
	entries: Array<Record<string, unknown>>,
): void {
	mkdirSync(path.join(cwd, ".aqven"), { recursive: true });
	writeFileSync(
		path.join(cwd, ".aqven", "ui-processes.json"),
		JSON.stringify({ version: 1, entries }),
	);
}

async function insertRun(
	client: Client,
	input: {
		runId: string;
		status?: string;
		matrixId?: string;
		startedAt?: string;
	},
): Promise<void> {
	await client.execute({
		sql: "INSERT OR IGNORE INTO definitions (hash, kind, id, version, content_json) VALUES ('hash-settle', 'probe', 'probe.settle', '1', '{}')",
	});
	await client.execute({
		sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
		      matrix_id, resolved_policy_json, started_at)
		      VALUES (?, 'hash-settle', 'probe.settle', 'full', ?, 'dataset', 'input', ?, '{}', ?)`,
		args: [
			input.runId,
			input.status ?? "running",
			input.matrixId ?? null,
			input.startedAt ?? "2026-11-24T22:08:35.477Z",
		],
	});
}

test("dead registry pid settles a running run as aborted with a process-died reason", async (t) => {
	const cwd = tempDir();
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const dbUrl = `file:${path.join(cwd, "platform.db")}`;
	const client = await createPlatformDb(dbUrl);
	t.after(() => client.close());
	await insertRun(client, { runId: "orphan-rep3" });
	await client.execute({
		sql: "INSERT INTO steps (step_row_id, run_id, step_id, step_type, status, started_at) VALUES ('step-o', 'orphan-rep3', 'clean-group', 'step', 'running', '2026-11-24T22:09:23.754Z')",
	});
	await client.execute({
		sql: "INSERT INTO attempts (attempt_id, run_id, stage, attempt_seq, status, started_at) VALUES ('attempt-o', 'orphan-rep3', 'clean-group', 1, 'running', '2026-11-24T22:10:01.616Z')",
	});
	const child = spawnChild();
	assert.ok(child.pid);
	writeRegistry(cwd, [{ pid: child.pid, runId: "orphan-rep3" }]);
	await killAndWait(child);

	const settled = await settleOrphanedRuns({ client, dbUrl, cwd });
	assert.deepEqual(settled, ["orphan-rep3"]);
	const run = await client.execute(
		"SELECT status, error, finished_at FROM runs WHERE run_id = 'orphan-rep3'",
	);
	assert.equal(run.rows[0]?.status, "aborted", "never a fake done");
	assert.match(String(run.rows[0]?.error), /process died/);
	assert.ok(run.rows[0]?.finished_at);
	const step = await client.execute(
		"SELECT status FROM steps WHERE step_row_id = 'step-o'",
	);
	assert.equal(step.rows[0]?.status, "error");
	const attempt = await client.execute(
		"SELECT status FROM attempts WHERE attempt_id = 'attempt-o'",
	);
	assert.equal(attempt.rows[0]?.status, "error");
	const audit = await client.execute(
		"SELECT payload_json FROM run_events WHERE run_id = 'orphan-rep3' AND type = 'run_orphaned_finalized'",
	);
	assert.equal(audit.rows.length, 1);
	assert.match(String(audit.rows[0]?.payload_json), /process died/);
	// Idempotent: a second pass finds nothing.
	assert.deepEqual(await settleOrphanedRuns({ client, dbUrl, cwd }), []);
});

test("a LIVE registry pid is never settled (mutant: liveness check removed → red)", async (t) => {
	const cwd = tempDir();
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const dbUrl = `file:${path.join(cwd, "platform.db")}`;
	const client = await createPlatformDb(dbUrl);
	t.after(() => client.close());
	await insertRun(client, { runId: "live-run" });
	const child = spawnChild();
	assert.ok(child.pid);
	t.after(() => killAndWait(child));
	writeRegistry(cwd, [
		{
			pid: child.pid,
			runId: "live-run",
			startSignature: lstartOf(child.pid),
		},
	]);
	assert.equal(
		deadOwnerEvidence({ pid: child.pid, startSignature: lstartOf(child.pid) }),
		"alive",
	);
	const settled = await settleOrphanedRuns({ client, dbUrl, cwd });
	assert.deepEqual(settled, [], "live owner evidence must skip the run");
	const run = await client.execute(
		"SELECT status FROM runs WHERE run_id = 'live-run'",
	);
	assert.equal(run.rows[0]?.status, "running");
});

test("PID reuse (start signature mismatch) is dead evidence even though the pid exists", async (t) => {
	const cwd = tempDir();
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const dbUrl = `file:${path.join(cwd, "platform.db")}`;
	const client = await createPlatformDb(dbUrl);
	t.after(() => client.close());
	await insertRun(client, { runId: "reused-pid-run" });
	const child = spawnChild();
	assert.ok(child.pid);
	t.after(() => killAndWait(child));
	// The pid is alive but belongs to a DIFFERENT process than the launch record.
	writeRegistry(cwd, [
		{
			pid: child.pid,
			runId: "reused-pid-run",
			startSignature: "Thu Jan  1 00:00:00 1970",
		},
	]);
	assert.equal(
		deadOwnerEvidence({
			pid: child.pid,
			startSignature: "Thu Jan  1 00:00:00 1970",
		}),
		"dead",
	);
	const settled = await settleOrphanedRuns({ client, dbUrl, cwd });
	assert.deepEqual(settled, ["reused-pid-run"]);
});

test("stabilize matrix entry owns EVERY rep: dead pid settles only the running rep", async (t) => {
	const cwd = tempDir();
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const dbUrl = `file:${path.join(cwd, "platform.db")}`;
	const client = await createPlatformDb(dbUrl);
	t.after(() => client.close());
	await insertRun(client, {
		runId: "rep-1",
		status: "done",
		matrixId: "m-1",
		startedAt: "2026-11-24T22:00:20.604Z",
	});
	await insertRun(client, {
		runId: "rep-2",
		status: "done",
		matrixId: "m-1",
		startedAt: "2026-11-24T22:05:12.417Z",
	});
	await insertRun(client, { runId: "rep-3", matrixId: "m-1" });
	const child = spawnChild();
	assert.ok(child.pid);
	writeRegistry(cwd, [
		{
			pid: child.pid,
			runId: "rep-1", // registry links the FIRST rep only
			matrixId: "m-1",
			action: { type: "stabilize", probeId: "probe.settle", n: 3 },
		},
	]);
	await killAndWait(child);
	const settled = await settleOrphanedRuns({ client, dbUrl, cwd });
	assert.deepEqual(settled, ["rep-3"]);
	const runs = await client.execute(
		"SELECT run_id, status FROM runs WHERE matrix_id = 'm-1' ORDER BY started_at",
	);
	assert.deepEqual(
		runs.rows.map((row) => row.status),
		["done", "done", "aborted"],
	);
});

test("API reads reconcile: /api/control/runs and /api/matrix/:id settle the dead-owner rep", async (t) => {
	const cwd = tempDir();
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const dbUrl = `file:${path.join(cwd, "platform.db")}`;
	const client = await createPlatformDb(dbUrl);
	t.after(() => client.close());
	await insertRun(client, {
		runId: "rep-1",
		status: "done",
		matrixId: "m-2",
		startedAt: "2026-11-24T22:00:20.604Z",
	});
	await insertRun(client, { runId: "rep-2", matrixId: "m-2" });
	const child = spawnChild();
	assert.ok(child.pid);
	writeRegistry(cwd, [
		{
			pid: child.pid,
			runId: "rep-1",
			matrixId: "m-2",
			action: { type: "stabilize", n: 3 },
		},
	]);
	await killAndWait(child);
	const ctx: ApiContext = {
		client,
		probes: new Map(),
		probeErrors: [],
		config: undefined,
		probeDir: cwd,
		dbUrl,
		cwd,
	};
	const app = createApiApp(ctx);
	const control = await app.request("/api/control/runs");
	assert.equal(control.status, 200);
	assert.deepEqual(
		await control.json(),
		[],
		"the orphan is settled, not listed",
	);
	const matrix = await app.request("/api/matrix/m-2");
	assert.equal(matrix.status, 200);
	const report = (await matrix.json()) as {
		rollup: { runs: number; done: number; running: number };
		runs: Array<{ runId: string; status: string }>;
		repeatsPlanned: number;
	};
	assert.equal(report.rollup.running, 0);
	assert.equal(report.rollup.done, 1);
	assert.equal(report.runs.find((r) => r.runId === "rep-2")?.status, "aborted");
	// No persisted plan event/registry-n link for m-2's n? The registry entry
	// carries action.n=3 → backfill applies even without a stored report.
	assert.equal(report.repeatsPlanned, 3);
});

test("an active PID execution lease (acquireRestartLease from controller / worker pod / batch sync) is NEVER settled by /api/control/runs even without ui-processes.json or cli.ts run", async (t) => {
	const cwd = tempDir();
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const dbUrl = `file:${path.join(cwd, "platform.db")}`;
	const client = await createPlatformDb(dbUrl);
	t.after(() => client.close());

	await insertRun(client, {
		runId: "leased-batch-item",
		startedAt: "2026-11-24T05:16:18.859Z",
	});
	const lease = await acquireRestartLease(client, "leased-batch-item");
	try {
		const settled = await settleOrphanedRuns({ client, dbUrl, cwd });
		assert.deepEqual(
			settled,
			[],
			"live acquireRestartLease must prevent settleOrphanedRuns from aborting the active run",
		);

		const ctx: ApiContext = {
			client,
			probes: new Map(),
			probeErrors: [],
			config: undefined,
			probeDir: cwd,
			dbUrl,
			cwd,
		};
		const statuses = await runControlStatuses(ctx, cwd);
		assert.equal(statuses.length, 1);
		assert.equal(statuses[0]?.runId, "leased-batch-item");
		assert.equal(statuses[0]?.alive, true);
		assert.equal(statuses[0]?.pid, process.pid);
		assert.equal(statuses[0]?.orphan, false);

		const run = await client.execute(
			"SELECT status, error FROM runs WHERE run_id = 'leased-batch-item'",
		);
		assert.equal(run.rows[0]?.status, "running");
		assert.equal(run.rows[0]?.error, null);
	} finally {
		await lease.release();
	}
});
