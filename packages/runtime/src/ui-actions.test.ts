import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createPlatformDb } from "@aqven/db";
import type { Client } from "@libsql/client";
import type { RunGoldenDeriveResult } from "./run-golden";
import type { ProbeDefinition } from "./runtime";
import {
	type PlatformInvocation,
	RunGoldenRecomputeConflictError,
	RunGoldenRecomputeController,
	UiRunController,
	buildPlatformInvocation,
} from "./ui-actions";

function tempDir(): string {
	return mkdtempSync(path.join(tmpdir(), "ui-actions-test-"));
}

async function insertRun(
	client: Client,
	input: {
		runId: string;
		probeId?: string;
		probeHash?: string;
		kind?: string;
		status?: string;
		dataset?: string;
		startedAt: string;
		matrixId?: string;
		resumedFrom?: string;
		launchId?: string;
		graph?: unknown;
		durableState?: "running" | "terminal";
	},
): Promise<void> {
	await client.execute({
		sql: "INSERT OR IGNORE INTO definitions (hash, kind, id, version, content_json, graph_json) VALUES (?, 'probe', ?, '1', '{}', ?)",
		args: [
			input.probeHash ?? "hash-ui",
			input.probeId ?? "probe.ui",
			JSON.stringify(input.graph ?? null),
		],
	});
	await client.execute({
		sql: `INSERT INTO runs
			(run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
			 matrix_id, resolved_policy_json, started_at, resumed_from, workflow_execution_id)
			VALUES (?, ?, ?, ?, ?, ?, 'input-hash', ?, '{}', ?, ?, ?)`,
		args: [
			input.runId,
			input.probeHash ?? "hash-ui",
			input.probeId ?? "probe.ui",
			input.kind ?? "smoke",
			input.status ?? "running",
			input.dataset ?? "dataset.json",
			input.matrixId ?? null,
			input.startedAt,
			input.resumedFrom ?? null,
			input.durableState ? input.runId : null,
		],
	});
	if (input.durableState) {
		await client.execute(
			"CREATE TABLE IF NOT EXISTS voltagent_memory_workflow_states (id TEXT PRIMARY KEY, status TEXT NOT NULL)",
		);
		await client.execute({
			sql: "INSERT INTO voltagent_memory_workflow_states (id, status) VALUES (?, ?)",
			args: [
				input.runId,
				input.durableState === "running" ? "running" : "error",
			],
		});
	}
	if (input.launchId) {
		await client.execute({
			sql: "INSERT INTO run_events (run_id, type, payload_json) VALUES (?, 'ui_process_launch', ?)",
			args: [input.runId, JSON.stringify({ launchId: input.launchId })],
		});
	}
}

test("platform invocation targets the real Node CLI process, not an npm wrapper", () => {
	const invocation = buildPlatformInvocation({
		cwd: "/project",
		launchId: "launch-test-run",
		action: {
			type: "run",
			probeId: "probe.ui",
			kind: "smoke",
			dataset: "data/input.json",
			smokeLimit: 2,
		},
	});
	assert.equal(invocation.command, process.execPath);
	assert.ok(
		invocation.args.some((arg) => arg.endsWith("packages/runtime/src/cli.ts")),
	);
	assert.deepEqual(invocation.args.slice(-8), [
		"run",
		"probe.ui",
		"--dataset",
		"data/input.json",
		"--smoke",
		"2",
		"--ui-launch",
		"launch-test-run",
	]);
	assert.equal(invocation.args.includes("npm"), false);
	assert.equal(invocation.detached, true);
});

test("a recreated controller links its persisted pid to a journaled run and audits the launch", async (t) => {
	const cwd = tempDir();
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const dbUrl = `file:${path.join(cwd, "platform.db")}`;
	const client = await createPlatformDb(dbUrl);
	t.after(() => client.close());
	const startedAt = "2026-11-22T12:00:00.000Z";
	let invocation: PlatformInvocation | undefined;
	const spawnFixture = (value: PlatformInvocation) => {
		invocation = value;
		const child = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1000)"],
			{
				detached: true,
				stdio: "ignore",
			},
		);
		child.unref();
		return child;
	};
	const first = new UiRunController({
		client,
		cwd,
		dbUrl,
		now: () => new Date(startedAt),
		spawnProcess: spawnFixture,
	});
	const launched = await first.launchRun({
		probeId: "probe.ui",
		probeHash: "hash-ui",
		kind: "smoke",
		dataset: "dataset.json",
		smokeLimit: 2,
	});
	assert.ok(launched.pid > 0);
	t.after(() => {
		try {
			process.kill(launched.pid, "SIGKILL");
		} catch {}
	});
	assert.ok(invocation);
	await insertRun(client, {
		runId: "run-cli-same-window",
		startedAt,
	});
	await insertRun(client, {
		runId: "run-ui-0001",
		startedAt,
		launchId: launched.launchId,
	});
	first.close();

	const recreated = new UiRunController({ client, cwd, dbUrl });
	await Promise.all([recreated.reconcile(), recreated.reconcile()]);
	t.after(() => recreated.close());
	const run = {
		run_id: "run-ui-0001",
		probe_id: "probe.ui",
		kind: "smoke",
		status: "running",
		dataset_ref: "dataset.json",
		matrix_id: null,
		started_at: startedAt,
	};
	assert.deepEqual(recreated.view(run), {
		ownership: "ui",
		pid: launched.pid,
		alive: true,
		paused: false,
	});
	assert.deepEqual(recreated.view({ ...run, run_id: "run-cli-0001" }), {
		ownership: "external",
	});
	const events = await client.execute(
		"SELECT type, payload_json FROM run_events WHERE run_id = 'run-ui-0001'",
	);
	assert.deepEqual(
		events.rows.map((row) => row.type),
		["ui_process_launch", "ui_run_launch"],
	);
	const payload = JSON.parse(String(events.rows[1]?.payload_json));
	assert.equal(payload.pid, launched.pid);
	assert.equal(payload.dataset, "dataset.json");
	const foreignAudit = await client.execute(
		"SELECT event_id FROM run_events WHERE run_id = 'run-cli-same-window' AND type = 'ui_run_launch'",
	);
	assert.equal(
		foreignAudit.rows.length,
		0,
		"same-window CLI run is not claimed",
	);
});

test("pause and unpause send real SIGSTOP/SIGCONT and journal both actions", async (t) => {
	const cwd = tempDir();
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const dbUrl = `file:${path.join(cwd, "platform.db")}`;
	const client = await createPlatformDb(dbUrl);
	const controller = new UiRunController({
		client,
		cwd,
		dbUrl,
		now: () => new Date("2026-11-22T12:00:00.000Z"),
		spawnProcess: () => {
			const child = spawn(
				process.execPath,
				["-e", "setInterval(() => {}, 1000)"],
				{ detached: true, stdio: "ignore" },
			);
			child.unref();
			return child;
		},
	});
	const { pid, launchId } = await controller.launchRun({
		probeId: "probe.ui",
		probeHash: "hash-ui",
		kind: "smoke",
		dataset: "dataset.json",
	});
	t.after(() => {
		controller.close();
		client.close();
		try {
			process.kill(pid, "SIGKILL");
		} catch {}
	});
	await insertRun(client, {
		runId: "run-ui-0001",
		startedAt: "2026-11-22T12:00:00.000Z",
		launchId,
	});
	await controller.reconcile();
	const stat = () =>
		spawnSync("ps", ["-p", String(pid), "-o", "stat="], {
			encoding: "utf8",
		}).stdout.trim();

	await controller.pause("run-ui-0001");
	assert.match(stat(), /T/);
	await controller.unpause("run-ui-0001");
	assert.doesNotMatch(stat(), /T/);
	const events = await client.execute(
		"SELECT type FROM run_events WHERE run_id = 'run-ui-0001' ORDER BY event_id",
	);
	assert.deepEqual(
		events.rows.map((row) => row.type),
		["ui_process_launch", "ui_run_launch", "ui_run_paused", "ui_run_unpaused"],
	);
	await assert.rejects(controller.pause("%"), /not found/);
	assert.doesNotMatch(stat(), /T/, "LIKE wildcard must not select the run");
	await insertRun(client, {
		runId: "run-cli-0001",
		startedAt: "2026-11-22T12:01:00.000Z",
	});
	await assert.rejects(controller.pause("run-cli-0001"), /outside the UI/);
	await client.execute(
		"UPDATE runs SET status = 'done' WHERE run_id = 'run-ui-0001'",
	);
	await assert.rejects(controller.pause("run-ui-0001"), /not running/);
	assert.doesNotMatch(stat(), /T/, "terminal run must not be signaled");
});

test("stop escalates a SIGTERM-ignoring process to SIGKILL and finalizes it as aborted", async (t) => {
	const cwd = tempDir();
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const dbUrl = `file:${path.join(cwd, "platform.db")}`;
	const client = await createPlatformDb(dbUrl);
	const readyPath = path.join(cwd, "sigterm-handler-ready");
	const controller = new UiRunController({
		client,
		cwd,
		dbUrl,
		now: () => new Date("2026-11-22T12:00:00.000Z"),
		spawnProcess: () => {
			const child = spawn(
				process.execPath,
				[
					"-e",
					`require('fs').writeFileSync(${JSON.stringify(readyPath)}, 'ready'); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)`,
				],
				{ detached: true, stdio: "ignore" },
			);
			child.unref();
			return child;
		},
	});
	const { pid, launchId } = await controller.launchRun({
		probeId: "probe.ui",
		probeHash: "hash-ui",
		kind: "smoke",
		dataset: "dataset.json",
	});
	t.after(() => {
		controller.close();
		client.close();
		try {
			process.kill(pid, "SIGKILL");
		} catch {}
	});
	for (let attempt = 0; attempt < 100 && !existsSync(readyPath); attempt += 1) {
		await sleep(10);
	}
	assert.equal(existsSync(readyPath), true, "SIGTERM handler is installed");
	await insertRun(client, {
		runId: "run-ui-0001",
		startedAt: "2026-11-22T12:00:00.000Z",
		launchId,
	});
	await client.execute({
		sql: "INSERT INTO steps (step_row_id, run_id, step_id, step_type, status, started_at) VALUES ('step-ui', 'run-ui-0001', 'work', 'step', 'running', ?)",
		args: ["2026-11-22T12:00:00.000Z"],
	});
	await client.execute({
		sql: "INSERT INTO attempts (attempt_id, run_id, step_row_id, attempt_seq, status, started_at) VALUES ('attempt-ui', 'run-ui-0001', 'step-ui', 1, 'running', ?)",
		args: ["2026-11-22T12:00:00.000Z"],
	});
	await controller.reconcile();
	await controller.stop("run-ui-0001");
	const state = await client.execute(
		"SELECT status, error FROM runs WHERE run_id = 'run-ui-0001'",
	);
	assert.equal(state.rows[0]?.status, "aborted");
	assert.match(String(state.rows[0]?.error), /stopped from UI/);
	const step = await client.execute(
		"SELECT status FROM steps WHERE step_row_id = 'step-ui'",
	);
	assert.equal(step.rows[0]?.status, "error");
	const attempt = await client.execute(
		"SELECT status FROM attempts WHERE attempt_id = 'attempt-ui'",
	);
	assert.equal(attempt.rows[0]?.status, "error");
	const events = await client.execute(
		"SELECT type FROM run_events WHERE run_id = 'run-ui-0001' ORDER BY event_id",
	);
	assert.deepEqual(
		events.rows.map((row) => row.type),
		[
			"ui_process_launch",
			"ui_run_launch",
			"ui_run_stop",
			"run_orphaned_finalized",
		],
	);
	const observation = spawnSync("ps", ["-p", String(pid), "-o", "stat="], {
		encoding: "utf8",
	});
	assert.ok(
		observation.status !== 0 || observation.stdout.trim().startsWith("Z"),
	);
});

test("stop also closes running rows when the CLI gracefully marks the run aborted", async (t) => {
	const cwd = tempDir();
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const dbUrl = `file:${path.join(cwd, "platform.db")}`;
	const client = await createPlatformDb(dbUrl);
	const readyPath = path.join(cwd, "graceful-handler-ready");
	const controller = new UiRunController({
		client,
		cwd,
		dbUrl,
		now: () => new Date("2026-11-22T12:00:00.000Z"),
		spawnProcess: () => {
			const source = `
				const { createClient } = require('@libsql/client');
				require('fs').writeFileSync(${JSON.stringify(readyPath)}, 'ready');
				const client = createClient({ url: ${JSON.stringify(dbUrl)} });
				process.on('SIGTERM', () => {
					client.execute("UPDATE runs SET status = 'aborted' WHERE run_id = 'run-ui-0001'")
						.then(() => { client.close(); process.exit(0); });
				});
				setInterval(() => {}, 1000);
			`;
			const child = spawn(process.execPath, ["-e", source], {
				cwd: process.cwd(),
				detached: true,
				stdio: "ignore",
			});
			child.unref();
			return child;
		},
	});
	const { pid, launchId } = await controller.launchRun({
		probeId: "probe.ui",
		probeHash: "hash-ui",
		kind: "smoke",
		dataset: "dataset.json",
	});
	t.after(() => {
		controller.close();
		client.close();
		try {
			process.kill(pid, "SIGKILL");
		} catch {}
	});
	for (let attempt = 0; attempt < 100 && !existsSync(readyPath); attempt += 1) {
		await sleep(10);
	}
	assert.equal(existsSync(readyPath), true);
	await insertRun(client, {
		runId: "run-ui-0001",
		startedAt: "2026-11-22T12:00:00.000Z",
		launchId,
	});
	await client.execute({
		sql: "INSERT INTO steps (step_row_id, run_id, step_id, step_type, status, started_at) VALUES ('step-ui', 'run-ui-0001', 'work', 'step', 'running', ?)",
		args: ["2026-11-22T12:00:00.000Z"],
	});
	await client.execute({
		sql: "INSERT INTO attempts (attempt_id, run_id, step_row_id, attempt_seq, status, started_at) VALUES ('attempt-ui', 'run-ui-0001', 'step-ui', 1, 'running', ?)",
		args: ["2026-11-22T12:00:00.000Z"],
	});
	await controller.reconcile();
	await client.execute(
		"UPDATE runs SET status = 'aborted' WHERE run_id = 'run-ui-0001'",
	);
	await controller.stop("run-ui-0001");
	const run = await client.execute(
		"SELECT status FROM runs WHERE run_id = 'run-ui-0001'",
	);
	assert.equal(run.rows[0]?.status, "aborted");
	const step = await client.execute(
		"SELECT status FROM steps WHERE step_row_id = 'step-ui'",
	);
	assert.equal(step.rows[0]?.status, "error");
	const attempt = await client.execute(
		"SELECT status FROM attempts WHERE attempt_id = 'attempt-ui'",
	);
	assert.equal(attempt.rows[0]?.status, "error");
	const finalized = await client.execute(
		"SELECT payload_json FROM run_events WHERE run_id = 'run-ui-0001' AND type = 'run_orphaned_finalized'",
	);
	assert.equal(
		JSON.parse(String(finalized.rows[0]?.payload_json)).previousStatus,
		"aborted",
	);
});

test("matrix stop finalizes every running row even when they share one stability pid", async (t) => {
	const cwd = tempDir();
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const dbUrl = `file:${path.join(cwd, "platform.db")}`;
	const client = await createPlatformDb(dbUrl);
	const readyPath = path.join(cwd, "matrix-handler-ready");
	await insertRun(client, {
		runId: "smoke-done",
		status: "done",
		startedAt: "2026-11-22T11:00:00.000Z",
	});
	const controller = new UiRunController({
		client,
		cwd,
		dbUrl,
		now: () => new Date("2026-11-22T12:00:00.000Z"),
		spawnProcess: () => {
			const child = spawn(
				process.execPath,
				[
					"-e",
					`require('fs').writeFileSync(${JSON.stringify(readyPath)}, 'ready'); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)`,
				],
				{ detached: true, stdio: "ignore" },
			);
			child.unref();
			return child;
		},
	});
	const launched = await controller.launchStability({
		probeId: "probe.ui",
		probeHash: "hash-ui",
		dataset: "dataset.json",
		n: 10,
		confirm: true,
	});
	t.after(() => {
		controller.close();
		client.close();
		try {
			process.kill(launched.pid, "SIGKILL");
		} catch {}
	});
	for (let attempt = 0; attempt < 100 && !existsSync(readyPath); attempt += 1) {
		await sleep(10);
	}
	assert.equal(existsSync(readyPath), true);
	for (const runId of ["matrix-run-1", "matrix-run-2"]) {
		await insertRun(client, {
			runId,
			kind: "full",
			matrixId: "matrix-ui",
			launchId: launched.launchId,
			startedAt: "2026-11-22T12:00:00.000Z",
		});
	}
	await controller.reconcile();
	await controller.stopMatrix("matrix-run-1");
	const runs = await client.execute(
		"SELECT run_id, status FROM runs WHERE matrix_id = 'matrix-ui' ORDER BY run_id",
	);
	assert.deepEqual(
		runs.rows.map((row) => row.status),
		["aborted", "aborted"],
	);
	const finalized = await client.execute(
		"SELECT run_id FROM run_events WHERE type = 'run_orphaned_finalized' ORDER BY run_id",
	);
	assert.deepEqual(
		finalized.rows.map((row) => row.run_id),
		["matrix-run-1", "matrix-run-2"],
	);
});

test("stability and restart invocations preserve the CLI contracts", () => {
	const stability = buildPlatformInvocation({
		cwd: "/project",
		launchId: "launch-test-stability",
		action: {
			type: "stabilize",
			probeId: "probe.ui",
			dataset: "data/input.json",
			n: 10,
		},
	});
	assert.deepEqual(stability.args.slice(-8), [
		"stabilize",
		"probe.ui",
		"--dataset",
		"data/input.json",
		"-n",
		"10",
		"--ui-launch",
		"launch-test-stability",
	]);
	const restart = buildPlatformInvocation({
		cwd: "/project",
		launchId: "launch-test-restart",
		action: { type: "resume", runId: "run-1", restart: true },
	});
	assert.deepEqual(restart.args.slice(-5), [
		"resume",
		"run-1",
		"--restart",
		"--ui-launch",
		"launch-test-restart",
	]);
	const configGoverned = buildPlatformInvocation({
		cwd: "/project",
		launchId: "launch-test-cfg",
		action: {
			type: "stabilize",
			probeId: "probe.ui",
			dataset: "data/input.json",
			n: 10,
			options: { retry: "standard" },
		},
	});
	assert.equal(configGoverned.args.includes("--concurrency"), false);
	assert.equal(configGoverned.args.includes("--parallel-reps"), false);
	assert.deepEqual(configGoverned.args.slice(-10), [
		"stabilize",
		"probe.ui",
		"--dataset",
		"data/input.json",
		"-n",
		"10",
		"--retry",
		"standard",
		"--ui-launch",
		"launch-test-cfg",
	]);
});

test("full and stability launches enforce the same hash+dataset smoke gate as the CLI", async (t) => {
	const cwd = tempDir();
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const client = await createPlatformDb(
		`file:${path.join(cwd, "platform.db")}`,
	);
	const pids: number[] = [];
	const controller = new UiRunController({
		client,
		cwd,
		now: () => new Date("2026-11-22T12:00:00.000Z"),
		spawnProcess: () => {
			const child = spawn(
				process.execPath,
				["-e", "setInterval(() => {}, 1000)"],
				{
					detached: true,
					stdio: "ignore",
				},
			);
			child.unref();
			if (child.pid) pids.push(child.pid);
			return child;
		},
	});
	t.after(() => {
		controller.close();
		client.close();
		for (const pid of pids) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}
	});
	await assert.rejects(
		controller.launchRun({
			probeId: "probe.ui",
			probeHash: "hash-ui",
			kind: "full",
			dataset: "dataset.json",
		}),
		/requires a done smoke/,
	);
	await assert.rejects(
		controller.launchStability({
			probeId: "probe.ui",
			probeHash: "hash-ui",
			dataset: "dataset.json",
			n: 10,
		}),
		/requires a done smoke/,
	);
	assert.equal(pids.length, 0, "a blocked launch spawns nothing");
	await insertRun(client, {
		runId: "smoke-done",
		status: "done",
		startedAt: "2026-11-22T11:59:00.000Z",
	});
	await assert.rejects(
		controller.launchRun({
			probeId: "probe.ui",
			probeHash: "hash-ui",
			kind: "full",
			dataset: "dataset.json",
		}),
		/owner.*review|explicit confirmation/i,
	);
	await assert.rejects(
		controller.launchStability({
			probeId: "probe.ui",
			probeHash: "hash-ui",
			dataset: "dataset.json",
			n: 10,
		}),
		/explicit confirmation/i,
	);
	assert.equal(pids.length, 0, "unconfirmed full/stability spawn nothing");
	await controller.launchRun({
		probeId: "probe.ui",
		probeHash: "hash-ui",
		kind: "full",
		dataset: "dataset.json",
		confirm: true,
	});
	assert.equal(pids.length, 1);
	const accepted = await client.execute(
		"SELECT payload_json FROM run_events WHERE run_id = 'smoke-done' AND type = 'ui_smoke_accepted'",
	);
	assert.equal(accepted.rows.length, 1);
	await controller.launchRun({
		probeId: "probe.ui",
		probeHash: "hash-ui",
		kind: "full",
		dataset: "dataset.json",
	});
	assert.equal(pids.length, 2, "accepted latest smoke unlocks Full");
	await assert.rejects(
		controller.launchStability({
			probeId: "probe.ui",
			probeHash: "hash-ui",
			dataset: "dataset.json",
			n: 10,
		}),
		/explicit confirmation/i,
	);
	await controller.launchStability({
		probeId: "probe.ui",
		probeHash: "hash-ui",
		dataset: "dataset.json",
		n: 10,
		confirm: true,
	});
	assert.equal(pids.length, 3, "Stability requires confirmation every time");
	await insertRun(client, {
		runId: "smoke-newer",
		status: "done",
		startedAt: "2026-11-22T12:01:00.000Z",
	});
	await assert.rejects(
		controller.launchRun({
			probeId: "probe.ui",
			probeHash: "hash-ui",
			kind: "full",
			dataset: "dataset.json",
		}),
		/owner.*review|explicit confirmation/i,
	);
	assert.equal(pids.length, 3, "a newer smoke invalidates older acceptance");
});

test("resume launches a new linked run and matrix resume leaves aborted runs for crash restart", async (t) => {
	const cwd = tempDir();
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const client = await createPlatformDb(
		`file:${path.join(cwd, "platform.db")}`,
	);
	const actions: PlatformInvocation[] = [];
	const pids: number[] = [];
	const controller = new UiRunController({
		client,
		cwd,
		now: () => new Date("2026-11-22T12:00:00.000Z"),
		spawnProcess: (invocation) => {
			actions.push(invocation);
			const child = spawn(
				process.execPath,
				["-e", "setInterval(() => {}, 1000)"],
				{
					detached: true,
					stdio: "ignore",
				},
			);
			child.unref();
			if (child.pid) pids.push(child.pid);
			return child;
		},
	});
	t.after(() => {
		controller.close();
		client.close();
		for (const pid of pids) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}
	});
	await insertRun(client, {
		runId: "failed-1",
		status: "error",
		durableState: "terminal",
		matrixId: "matrix-1",
		startedAt: "2026-11-22T11:00:00.000Z",
	});
	await insertRun(client, {
		runId: "failed-2",
		status: "error",
		durableState: "terminal",
		matrixId: "matrix-1",
		startedAt: "2026-11-22T11:01:00.000Z",
	});
	await insertRun(client, {
		runId: "done-1",
		status: "done",
		matrixId: "matrix-1",
		startedAt: "2026-11-22T11:02:00.000Z",
	});
	await insertRun(client, {
		runId: "aborted-1",
		status: "aborted",
		matrixId: "matrix-1",
		startedAt: "2026-11-22T11:03:00.000Z",
	});
	const resumeLaunch = await controller.resume("failed-1", false);
	await insertRun(client, {
		runId: "resumed-1",
		status: "running",
		matrixId: "matrix-1",
		resumedFrom: "failed-1",
		startedAt: "2026-11-22T12:00:00.000Z",
		launchId: resumeLaunch.launchId,
	});
	await controller.reconcile();
	const events = await client.execute(
		"SELECT type, payload_json FROM run_events WHERE run_id = 'resumed-1'",
	);
	assert.deepEqual(
		events.rows.map((row) => row.type),
		["ui_process_launch", "ui_resume_launch"],
	);
	assert.equal(
		JSON.parse(String(events.rows[1]?.payload_json)).sourceRunId,
		"failed-1",
	);
	await controller.resumeMatrix("failed-1");
	assert.equal(
		actions.length,
		3,
		"one initial resume plus error runs; aborted runs need crash restart",
	);
	assert.deepEqual(
		actions.slice(1).map((invocation) => invocation.args.at(-3)),
		["failed-1", "failed-2"],
	);
	await assert.rejects(controller.resume("missing", false), /not found/);
});

test("replay launches resume --step only for an exact failed top-level graph step and audits the new run", async (t) => {
	const cwd = tempDir();
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const client = await createPlatformDb(
		`file:${path.join(cwd, "platform.db")}`,
	);
	const invocations: PlatformInvocation[] = [];
	const pids: number[] = [];
	const controller = new UiRunController({
		client,
		cwd,
		now: () => new Date("2026-11-22T12:00:00.000Z"),
		spawnProcess: (invocation) => {
			invocations.push(invocation);
			const child = spawn(
				process.execPath,
				["-e", "setInterval(() => {}, 1000)"],
				{ detached: true, stdio: "ignore" },
			);
			child.unref();
			if (child.pid) pids.push(child.pid);
			return child;
		},
	});
	t.after(() => {
		controller.close();
		client.close();
		for (const pid of pids) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}
	});
	await insertRun(client, {
		runId: "failed-replay",
		status: "error",
		startedAt: "2026-11-22T11:00:00.000Z",
		durableState: "terminal",
		graph: {
			nodes: [
				{ id: "a" },
				{
					id: "dedup-cluster",
					type: "foreach",
					children: [{ id: "dedup-cluster-item" }],
				},
				{ id: "merge" },
			],
		},
	});
	for (const stepId of ["dedup-cluster[cluster-0001]", "merge"]) {
		await client.execute({
			sql: "INSERT INTO steps (step_row_id, run_id, step_id, step_type, status, started_at) VALUES (?, 'failed-replay', ?, 'step', 'error', ?)",
			args: [`row-${stepId}`, stepId, "2026-11-22T11:00:01.000Z"],
		});
	}
	const launched = await controller.replay("failed-replay", "merge");
	assert.ok(
		invocations[0]?.args.includes("--step") &&
			invocations[0].args.includes("merge"),
	);
	await assert.rejects(
		controller.replay("failed-replay", "dedup-cluster[cluster-0001]"),
		/only exact top-level workflow steps/,
	);
	await assert.rejects(
		controller.replay("failed-replay", "dedup-cluster-item"),
		/only exact top-level workflow steps/,
	);
	for (const fixture of [
		{
			runId: "legacy-no-state",
			probeId: "probe.legacy-state",
			probeHash: "hash-legacy-state",
			graph: { nodes: [{ id: "merge" }] },
			reason: /no durable workflow state/i,
		},
		{
			runId: "legacy-no-graph",
			probeId: "probe.legacy-graph",
			probeHash: "hash-legacy-graph",
			graph: undefined,
			reason: /workflow graph/i,
		},
	]) {
		await insertRun(client, {
			runId: fixture.runId,
			probeId: fixture.probeId,
			probeHash: fixture.probeHash,
			status: "error",
			startedAt: "2026-11-22T11:10:00.000Z",
			graph: fixture.graph,
		});
		await client.execute({
			sql: "INSERT INTO steps (step_row_id, run_id, step_id, step_type, status, started_at) VALUES (?, ?, 'merge', 'step', 'error', ?)",
			args: [`row-${fixture.runId}`, fixture.runId, "2026-11-22T11:10:01.000Z"],
		});
		await assert.rejects(
			controller.replay(fixture.runId, "merge"),
			fixture.reason,
		);
		if (fixture.runId === "legacy-no-state") {
			await assert.rejects(
				controller.resume(fixture.runId, false),
				/no durable workflow state/i,
			);
		}
	}
	assert.equal(invocations.length, 1, "invalid replay spawns nothing");
	await insertRun(client, {
		runId: "replayed-run",
		status: "running",
		resumedFrom: "failed-replay",
		startedAt: "2026-11-22T12:00:00.000Z",
		launchId: launched.launchId,
	});
	await controller.reconcile();
	const events = await client.execute(
		"SELECT type, payload_json FROM run_events WHERE run_id = 'replayed-run'",
	);
	assert.deepEqual(
		events.rows.map((row) => row.type),
		["ui_process_launch", "ui_step_replay"],
	);
	assert.deepEqual(JSON.parse(String(events.rows[1]?.payload_json)), {
		pid: launched.pid,
		sourceRunId: "failed-replay",
		stepId: "merge",
	});
});

test("aborted crashed step uses restart, not timeTravel replay", async (t) => {
	const cwd = tempDir();
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const client = await createPlatformDb(
		`file:${path.join(cwd, "platform.db")}`,
	);
	const pids: number[] = [];
	const controller = new UiRunController({
		client,
		cwd,
		now: () => new Date("2026-11-22T12:00:00.000Z"),
		spawnProcess: () => {
			const child = spawn(
				process.execPath,
				["-e", "setInterval(() => {}, 1000)"],
				{ detached: true, stdio: "ignore" },
			);
			child.unref();
			if (child.pid) pids.push(child.pid);
			return child;
		},
	});
	t.after(() => {
		controller.close();
		client.close();
		for (const pid of pids) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}
	});
	const launched = await controller.launchRun({
		probeId: "probe.ui",
		probeHash: "hash-ui",
		kind: "smoke",
		dataset: "dataset.json",
	});
	await insertRun(client, {
		runId: "aborted-crash",
		status: "aborted",
		startedAt: "2026-11-22T12:00:00.000Z",
		launchId: launched.launchId,
		durableState: "running",
		graph: { nodes: [{ id: "merge" }] },
	});
	await client.execute({
		sql: "INSERT INTO steps (step_row_id, run_id, step_id, step_type, status, started_at) VALUES ('step-aborted', 'aborted-crash', 'merge', 'step', 'error', ?)",
		args: ["2026-11-22T12:00:00.000Z"],
	});
	await controller.reconcile();
	process.kill(launched.pid, "SIGKILL");
	for (let attempt = 0; attempt < 100; attempt += 1) {
		const control = controller.view({
			run_id: "aborted-crash",
			matrix_id: null,
		});
		if (control.ownership === "ui" && !control.alive) break;
		await sleep(20);
	}
	await assert.rejects(
		controller.replay("aborted-crash", "merge"),
		/Restart run/,
	);
	const restarted = await controller.resume("aborted-crash", true);
	assert.ok(restarted.pid > 0);
	assert.notEqual(restarted.pid, launched.pid);
});

// ---------- run-golden recompute (owner 2026-11-24) ----------

test("run-golden recompute resolves the run, delegates to the derive and releases the in-flight slot", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		await insertRun(client, {
			runId: "run-rg-0001",
			probeId: "probe.golden",
			status: "done",
			startedAt: "2026-11-24T10:00:00.000Z",
		});
		const seen: Array<{ runId: string; probeId: string }> = [];
		const controller = new RunGoldenRecomputeController({
			client,
			derive: async (input) => {
				seen.push(input);
				return {
					status: "ok",
					comparison: {},
					reportState: "fresh",
					fingerprint: "fp",
					computedAt: "now",
				} as unknown as RunGoldenDeriveResult;
			},
		});
		// A unique prefix resolves to the full run id, like every UI action.
		const result = await controller.recompute("run-rg-");
		assert.equal(result.runId, "run-rg-0001");
		assert.deepEqual(seen, [{ runId: "run-rg-0001", probeId: "probe.golden" }]);

		await assert.rejects(
			controller.recompute("does-not-exist"),
			/not found/i,
			"unknown runs refuse before any derive work",
		);
		assert.deepEqual(seen.length, 1);
	} finally {
		client.close();
	}
});

test("run-golden recompute: one at a time per run (double click conflicts), errors release the slot", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		await insertRun(client, {
			runId: "run-rg-0002",
			probeId: "probe.golden",
			status: "done",
			startedAt: "2026-11-24T10:00:00.000Z",
		});
		let gate: (() => void) | undefined;
		const controller = new RunGoldenRecomputeController({
			client,
			derive: () =>
				new Promise<RunGoldenDeriveResult>((resolve) => {
					gate = () =>
						resolve({
							status: "ok",
							comparison: {},
							reportState: "fresh",
							fingerprint: "fp",
							computedAt: "now",
						} as unknown as RunGoldenDeriveResult);
				}),
		});
		const first = controller.recompute("run-rg-0002");
		await assert.rejects(
			controller.recompute("run-rg-0002"),
			(error: unknown) => error instanceof RunGoldenRecomputeConflictError,
			"a concurrent recompute of the same run conflicts instead of duplicating embedding work",
		);
		gate?.();
		await first;

		let calls = 0;
		const failing = new RunGoldenRecomputeController({
			client,
			derive: async () => {
				calls += 1;
				return {
					status: "no_embedder",
					message: "no embedder configured",
				} as RunGoldenDeriveResult;
			},
		});
		await assert.rejects(failing.recompute("run-rg-0002"), /no embedder/);
		await assert.rejects(
			failing.recompute("run-rg-0002"),
			/no embedder/,
			"a failed recompute must not leave the run locked",
		);
		assert.equal(calls, 2);
	} finally {
		client.close();
	}
});

test("run-golden recompute endpoint: origin guard 403, POST recomputes and redirects 303", async () => {
	const previousCwd = process.cwd();
	const dir = tempDir();
	const client = await createPlatformDb(
		`file:${path.join(dir, ".aqven", "platform.db")}`,
	);
	let ui: { close: () => void; port: number } | undefined;
	try {
		await client.execute(
			"INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('hash-rg', 'probe', 'probe.golden', '1', '{}')",
		);
		await client.execute(
			"INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash, resolved_policy_json, started_at) VALUES ('run-rg-0003', 'hash-rg', 'probe.golden', 'full', 'done', 'dataset', 'input', '{}', '2026-11-24T10:00:00.000Z')",
		);
		await client.execute(
			"INSERT INTO artifacts (run_id, name, json) VALUES ('run-rg-0003', 'result', '{\"names\":[\"alpha\"]}')",
		);
		await client.execute(
			"INSERT INTO golden_sets (golden_id, name, version, status) VALUES ('golden-rg-1', 'gold', 1, 'approved')",
		);
		await client.execute(
			"INSERT INTO golden_items (golden_id, item_key, payload_json) VALUES ('golden-rg-1', 'item-0', '{\"name\":\"alpha\"}')",
		);
		client.close();
		process.chdir(dir);
		const probe: ProbeDefinition = {
			id: "probe.golden",
			version: 1,
			golden: { set: "gold" },
			stability: {
				items: (result) =>
					(result as { names: string[] }).names.map((name) => ({ name })),
				identity: "name",
				fields: { name: "exact" },
			},
		};
		const { startUiServer } = await import("./ui");
		const netServer = createNetServer();
		netServer.listen(0);
		await once(netServer, "listening");
		const address = netServer.address();
		const port = typeof address === "object" && address ? address.port : 0;
		await new Promise<void>((resolve) => netServer.close(() => resolve()));
		ui = await startUiServer({
			port,
			probes: new Map([["probe.golden", { definition: probe }]]),
		});
		const post = (headers: Record<string, string>) =>
			fetch(`http://127.0.0.1:${port}/ui-actions/run-golden-recompute`, {
				method: "POST",
				redirect: "manual",
				headers: {
					"content-type": "application/x-www-form-urlencoded",
					...headers,
				},
				body: new URLSearchParams({ runId: "run-rg-0003" }),
			});

		const refused = await post({});
		assert.equal(
			refused.status,
			403,
			"a cross-origin mutation is refused before any work",
		);

		const accepted = await post({
			origin: `http://localhost:${port}`,
			"sec-fetch-site": "same-origin",
		});
		assert.equal(accepted.status, 303);
		assert.equal(
			accepted.headers.get("location"),
			"/runs/run-rg-0003?tab=golden",
		);

		const verify = await createPlatformDb(
			`file:${path.join(dir, ".aqven", "platform.db")}`,
		);
		try {
			const stored = await verify.execute(
				"SELECT report_kind, fingerprint FROM stability_reports WHERE scope_id = 'run-rg-0003'",
			);
			assert.equal(stored.rows.length, 1);
			assert.equal(String(stored.rows[0]?.report_kind), "run_golden");
		} finally {
			verify.close();
		}
	} finally {
		ui?.close();
		client.close();
		process.chdir(previousCwd);
		rmSync(dir, { recursive: true, force: true });
	}
});
