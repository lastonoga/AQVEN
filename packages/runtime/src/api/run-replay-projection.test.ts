/**
 * R76 Resume/Replay projection (run detail): the API must project the SAME
 * guards UiRunController.resume/replay enforce — per-step replayDisabledReason
 * and run-level resume availability — so the studio buttons are honest
 * BEFORE a click. Additive-only: done/running payloads keep their exact shape.
 *
 * Asserts the FAULT, not the happy path:
 *  - M1 «projection ignores replayDisabledReason (always replayable)» →
 *    disabled-step assertions red;
 *  - M2 «resume availability fabricated (always available)» → durable-state
 *    refusal assertions red;
 *  - M3 «fields leak onto healthy runs» → byte-identity control red.
 * Plus a cross-check: the projection and the REAL controller guard agree
 * step-for-step (two independent code paths, not a repeated expression).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createPlatformDb, createPlatformReadDb } from "@aqven/db";
import type { RunDetail, Step } from "@aqven/shared";
import { type PlatformInvocation, UiRunController } from "../ui-actions";
import type { ApiContext } from "./context";
import { createApiApp } from "./routes";

const PROBE_ID = "zone.clean-dedup";
const HASH = "hash-replay-projection";
const GRAPH = {
	nodes: [
		{ id: "pre-pass" },
		{ id: "clean-group" },
		{ id: "dedup-cluster", type: "foreach", children: [{ id: "dedup-item" }] },
		{ id: "assemble" },
	],
};
const POLICY =
	'{"concurrency":"max","concurrencyLimit":64,"maxRetries":3,"retry":"standard"}';

const REASON_NOT_FAILED =
	"Replay requires a failed/error step in the source run";
const REASON_TOP_LEVEL =
	"Replay is disabled: only exact top-level workflow steps are replayable; nested/foreach item ids are not resume targets";
const REASON_NO_DURABLE = "No durable workflow state is recorded for this run";
const REASON_CRASHED =
	"The source execution is stopped or crashed; use Restart run for crash recovery instead of timeTravel";
const REASON_NO_GRAPH =
	"No workflow graph is recorded; the replay target cannot be verified as top-level";
const RESUME_NO_DURABLE =
	"Run has no durable workflow state; Resume is unavailable";
const RESUME_RUNNING =
	"The source durable execution is running; use Restart for crash recovery";

interface RunSeed {
	runId: string;
	status: string;
	executionId?: string;
	durableStatus?: string;
	graph?: unknown;
	hash?: string;
	steps: Array<{ stepId: string; status: string; rowId?: string }>;
}

async function seedRun(
	client: Awaited<ReturnType<typeof createPlatformDb>>,
	seed: RunSeed,
): Promise<void> {
	const hash = seed.hash ?? HASH;
	await client.execute({
		sql: "INSERT OR IGNORE INTO definitions (hash, kind, id, version, content_json, graph_json) VALUES (?, 'probe', ?, '7', ?, ?)",
		args: [
			hash,
			PROBE_ID,
			JSON.stringify({ id: PROBE_ID, graph: GRAPH }),
			seed.graph === undefined ? null : JSON.stringify(seed.graph),
		],
	});
	await client.execute({
		sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
		      resolved_policy_json, started_at, finished_at, workflow_execution_id)
		      VALUES (?, ?, ?, 'full', ?, 'datasets/test.json', 'input-hash', ?,
		      '2026-11-25T08:00:00.000Z', '2026-11-25T08:02:00.000Z', ?)`,
		args: [
			seed.runId,
			hash,
			PROBE_ID,
			seed.status,
			POLICY,
			seed.executionId ?? null,
		],
	});
	if (seed.executionId && seed.durableStatus) {
		await client.execute(
			"CREATE TABLE IF NOT EXISTS voltagent_memory_workflow_states (id TEXT PRIMARY KEY, status TEXT NOT NULL)",
		);
		await client.execute({
			sql: "INSERT OR REPLACE INTO voltagent_memory_workflow_states (id, status) VALUES (?, ?)",
			args: [seed.executionId, seed.durableStatus],
		});
	}
	let i = 0;
	for (const step of seed.steps) {
		i += 1;
		await client.execute({
			sql: "INSERT INTO steps (step_row_id, run_id, step_id, step_type, status, started_at, finished_at) VALUES (?, ?, ?, 'func', ?, ?, ?)",
			args: [
				step.rowId ?? `${seed.runId}-s${i}`,
				seed.runId,
				step.stepId,
				step.status,
				`2026-11-25T08:00:0${i}.000Z`,
				`2026-11-25T08:00:0${i}.500Z`,
			],
		});
	}
}

async function fixture() {
	const root = mkdtempSync(path.join(tmpdir(), "api-replay-projection-"));
	const dbUrl = `file:${path.join(root, "platform.db")}`;
	const writer = await createPlatformDb(dbUrl);
	// The battle run shape: error + terminal durable execution + failed
	// top-level clean-group + a success sibling + foreach item rows.
	await seedRun(writer, {
		runId: "run-error-terminal",
		status: "error",
		executionId: "exec-terminal",
		durableStatus: "error",
		graph: GRAPH,
		steps: [
			{ stepId: "pre-pass", status: "success" },
			{ stepId: "clean-group", status: "error" },
			{ stepId: "dedup-cluster[cluster-0001]", status: "error" },
			{ stepId: "dedup-item", status: "error", rowId: "dup-1" },
			{ stepId: "dedup-item", status: "error", rowId: "dup-2" },
			{ stepId: "assemble", status: "error", rowId: "asm-1" },
			{ stepId: "assemble", status: "error", rowId: "asm-2" },
		],
	});
	// No durable state (pruned / legacy run).
	await seedRun(writer, {
		runId: "run-error-no-durable",
		status: "error",
		graph: GRAPH,
		steps: [{ stepId: "clean-group", status: "error" }],
	});
	// Durable execution still running (crash recovery belongs to Restart).
	await seedRun(writer, {
		runId: "run-error-durable-running",
		status: "error",
		executionId: "exec-running",
		durableStatus: "running",
		graph: GRAPH,
		steps: [{ stepId: "clean-group", status: "error" }],
	});
	// Aborted run with terminal durable state.
	await seedRun(writer, {
		runId: "run-aborted-terminal",
		status: "aborted",
		executionId: "exec-aborted",
		durableStatus: "error",
		graph: GRAPH,
		steps: [{ stepId: "clean-group", status: "error" }],
	});
	// No graph recorded (pre-graph definition).
	await seedRun(writer, {
		runId: "run-error-no-graph",
		status: "error",
		executionId: "exec-no-graph",
		durableStatus: "error",
		graph: undefined,
		hash: "hash-no-graph",
		steps: [{ stepId: "clean-group", status: "error" }],
	});
	// Healthy control: done run, success steps — payload shape must not change.
	await seedRun(writer, {
		runId: "run-done-healthy",
		status: "done",
		executionId: "exec-done",
		durableStatus: "completed",
		graph: GRAPH,
		steps: [
			{ stepId: "pre-pass", status: "success" },
			{ stepId: "clean-group", status: "success" },
		],
	});
	writer.close();
	const client = await createPlatformReadDb(dbUrl);
	const ctx: ApiContext = {
		client,
		probes: new Map([
			[PROBE_ID, { definition: { id: PROBE_ID, version: 7 }, dir: "x" }],
		]),
		probeErrors: [],
		config: undefined,
		probeDir: path.join(root, "probes"),
		dbUrl,
	};
	return {
		ctx,
		root,
		app: createApiApp(ctx),
		close: () => client.close(),
	};
}

async function detailOf(
	app: ReturnType<typeof createApiApp>,
	id: string,
): Promise<RunDetail> {
	const res = await app.request(`/api/runs/${id}`);
	assert.equal(res.status, 200);
	return (await res.json()) as RunDetail;
}

const stepOf = (run: RunDetail, id: string): Step => {
	const step = run.steps.find((s) => s.id === id);
	assert.ok(step, `step ${id} must exist`);
	return step;
};

test("error run + terminal durable: failed top-level step is replayable, resume available", async () => {
	const f = await fixture();
	try {
		const run = await detailOf(f.app, "run-error-terminal");
		assert.deepEqual(run.resume, { available: true });
		const failed = stepOf(run, "clean-group");
		assert.ok(
			!("replayDisabledReason" in failed),
			"a replayable step must carry NO disabled reason (absent = enabled)",
		);
	} finally {
		f.close();
	}
});

test("M1 target: success/nested/ambiguous steps carry the EXACT controller refusal reasons", async () => {
	const f = await fixture();
	try {
		const run = await detailOf(f.app, "run-error-terminal");
		assert.equal(
			stepOf(run, "pre-pass").replayDisabledReason,
			REASON_NOT_FAILED,
		);
		assert.equal(
			stepOf(run, "dedup-cluster[cluster-0001]").replayDisabledReason,
			REASON_TOP_LEVEL,
		);
		// Foreach child id: not a top-level node (checked BEFORE stepFailed).
		assert.equal(
			stepOf(run, "dedup-item").replayDisabledReason,
			REASON_TOP_LEVEL,
		);
		// Ambiguous TOP-LEVEL id (2 rows): the controller's single-row query
		// finds no unique failed step — never replayable.
		assert.equal(
			stepOf(run, "assemble").replayDisabledReason,
			REASON_NOT_FAILED,
		);
	} finally {
		f.close();
	}
});

test("M2 target: missing durable state disables BOTH resume and replay with honest reasons", async () => {
	const f = await fixture();
	try {
		const run = await detailOf(f.app, "run-error-no-durable");
		assert.deepEqual(run.resume, {
			available: false,
			disabledReason: RESUME_NO_DURABLE,
		});
		assert.equal(
			stepOf(run, "clean-group").replayDisabledReason,
			REASON_NO_DURABLE,
		);
	} finally {
		f.close();
	}
});

test("M2 target: a RUNNING durable execution routes to Restart, not resume/replay", async () => {
	const f = await fixture();
	try {
		const run = await detailOf(f.app, "run-error-durable-running");
		assert.deepEqual(run.resume, {
			available: false,
			disabledReason: RESUME_RUNNING,
		});
		assert.equal(
			stepOf(run, "clean-group").replayDisabledReason,
			REASON_CRASHED,
		);
	} finally {
		f.close();
	}
});

test("aborted run: replay refuses (crash recovery), resume stays available with terminal durable", async () => {
	const f = await fixture();
	try {
		const run = await detailOf(f.app, "run-aborted-terminal");
		assert.deepEqual(run.resume, { available: true });
		assert.equal(
			stepOf(run, "clean-group").replayDisabledReason,
			REASON_CRASHED,
		);
	} finally {
		f.close();
	}
});

test("no recorded graph: replay cannot verify a top-level target", async () => {
	const f = await fixture();
	try {
		const run = await detailOf(f.app, "run-error-no-graph");
		assert.equal(
			stepOf(run, "clean-group").replayDisabledReason,
			REASON_NO_GRAPH,
		);
	} finally {
		f.close();
	}
});

test("M3 target: healthy done run is byte-identical — no resume, no replay keys", async () => {
	const f = await fixture();
	try {
		const res = await f.app.request("/api/runs/run-done-healthy");
		assert.equal(res.status, 200);
		const body = await res.text();
		assert.ok(!body.includes("replayDisabledReason"));
		assert.ok(!body.includes('"resume"'));
		const run = JSON.parse(body) as RunDetail;
		assert.equal(run.resume, undefined);
		for (const step of run.steps) {
			assert.ok(!("replayDisabledReason" in step));
		}
	} finally {
		f.close();
	}
});

test("projection and the REAL controller guard agree step-for-step (cross-check)", async (t) => {
	const f = await fixture();
	const cwd = mkdtempSync(path.join(tmpdir(), "replay-projection-cwd-"));
	const writer = await createPlatformDb(f.ctx.dbUrl);
	const pids: number[] = [];
	const controller = new UiRunController({
		client: writer,
		cwd,
		spawnProcess: (invocation: PlatformInvocation) => {
			assert.ok(invocation.args.includes("resume"));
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
		writer.close();
		rmSync(cwd, { recursive: true, force: true });
		rmSync(f.root, { recursive: true, force: true });
		for (const pid of pids) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}
	});
	try {
		const run = await detailOf(f.app, "run-error-terminal");
		for (const step of run.steps) {
			if (step.replayDisabledReason === undefined) {
				// Projection says replayable → the real guard must accept.
				const handle = await controller.replay("run-error-terminal", step.id);
				assert.ok(handle.pid, "replayable step must launch");
			} else {
				// Projection says disabled → the real guard must refuse with
				// the SAME message (the tooltip the user already saw).
				await assert.rejects(
					controller.replay("run-error-terminal", step.id),
					(error: Error) => error.message === step.replayDisabledReason,
				);
			}
		}
		// Run-level: projection says resume available → the guard accepts.
		assert.deepEqual(run.resume, { available: true });
		const handle = await controller.resume("run-error-terminal", false);
		assert.ok(handle.pid);
	} finally {
		f.close();
	}
});
