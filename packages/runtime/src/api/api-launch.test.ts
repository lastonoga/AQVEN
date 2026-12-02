/**
 * Launch / run-control / approve / progress tests (gaps #14/#15/#16/#17).
 *
 * §6 fail-before/pass-after: the gate tests inject a STUB spawn and an
 * isolated cwd, so neutralising a gate makes the stub fire (assert spawn NOT
 * called goes red) WITHOUT ever launching a real run or touching the real
 * .aqven registry. No network, no live-DB writes, no real process.
 */
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { withScope } from "@aqven/core";
import { createPlatformDb, createPlatformReadDb } from "@aqven/db";
import { Journal } from "@aqven/journal";
import { journaled, outputItemCount } from "../../../patterns/src/step";
import type { ProbeDefinition } from "../runtime";
import type { ApiContext } from "./context";
import {
	currentProbeHash,
	launchRunViaApi,
	launchStabilizeViaApi,
	parseMatrixConfig,
	parseRunConfig,
} from "./launch";
import { ApiError, createApiApp } from "./routes";
import { approveGoldenSetViaApi, runActionViaApi } from "./run-actions";

const PROBE_ID = "test.launch";
const DATASET = "datasets/launch-test.json";

function definition(): ProbeDefinition {
	return {
		id: PROBE_ID,
		version: 1,
		sourceHash: "fixed-source-hash",
	} as ProbeDefinition;
}

interface Fixture {
	ctx: ApiContext;
	app: ReturnType<typeof createApiApp>;
	root: string;
	hash: string;
	spawnCalls: number;
	stubSpawn: (invocation: unknown) => ChildProcess;
	seedSmoke: () => Promise<void>;
	seedAcceptance: () => Promise<void>;
	seedDoneRun: (runId: string) => Promise<void>;
	close: () => void;
}

async function fixture(): Promise<Fixture> {
	const root = mkdtempSync(path.join(tmpdir(), "api-launch-"));
	const dbPath = path.join(root, "platform.db");
	const writer = await createPlatformDb(`file:${dbPath}`);
	const hash = currentProbeHash(definition());
	await writer.execute({
		sql: "INSERT INTO definitions (hash, kind, id, version, content_json) VALUES (?, 'probe', ?, '1', '{}')",
		args: [hash, PROBE_ID],
	});
	const f: Fixture = {
		ctx: null as never,
		app: null as never,
		root,
		hash,
		spawnCalls: 0,
		stubSpawn: null as never,
		seedSmoke: async () => {
			await writer.execute({
				sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash, resolved_policy_json, started_at)
				      VALUES ('smoke-1', ?, ?, 'smoke', 'done', ?, 'ih', '{}', '2026-11-24T10:00:00.000Z')`,
				args: [hash, PROBE_ID, DATASET],
			});
		},
		seedAcceptance: async () => {
			await new Journal(writer).recordAcceptance({
				probeId: PROBE_ID,
				probeHash: hash,
				datasetRef: DATASET,
				smokeRunId: "smoke-1",
				reviewer: "owner",
				rationale: "test acceptance",
			});
		},
		seedDoneRun: async (runId) => {
			await writer.execute({
				sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash, resolved_policy_json, started_at, finished_at)
				      VALUES (?, ?, ?, 'full', 'done', ?, 'ih', '{}', '2026-11-24T10:00:00.000Z', '2026-11-24T10:01:00.000Z')`,
				args: [runId, hash, PROBE_ID, DATASET],
			});
		},
		close: () => {
			writer.close();
		},
	};
	f.stubSpawn = () => {
		f.spawnCalls += 1;
		return { pid: 424242 } as ChildProcess;
	};
	const client = await createPlatformReadDb(`file:${dbPath}`);
	f.ctx = {
		client,
		probes: new Map([
			[PROBE_ID, { definition: definition(), dir: "test-launch" }],
		]),
		probeErrors: [],
		config: undefined,
		probeDir: path.join(root, "probes"),
		dbUrl: `file:${dbPath}`,
	};
	f.app = createApiApp(f.ctx);
	const origClose = f.close;
	f.close = () => {
		client.close();
		origClose();
	};
	return f;
}

const hooks = (f: Fixture) => ({
	spawnProcess: f.stubSpawn,
	cwd: f.root,
	reconcileMs: 0,
});

function is403(gate: string) {
	return (err: unknown) =>
		err instanceof ApiError &&
		err.status === 403 &&
		(err.extra as { gate?: string })?.gate === gate;
}

/* ---------- validation (400, JSON) ---------- */

test("launch validation: dataset required, kind domain, repeats 2..100, concurrency/retry", () => {
	assert.throws(() => parseRunConfig({ kind: "full" }), /dataset/);
	assert.throws(
		() => parseRunConfig({ dataset: DATASET, kind: "bogus" }),
		/kind/,
	);
	assert.throws(
		() =>
			parseRunConfig({ dataset: DATASET, kind: "full", concurrency: "warp" }),
		/concurrency/,
	);
	assert.throws(
		() => parseRunConfig({ dataset: DATASET, kind: "full", retry: "yolo" }),
		/retry/,
	);
	assert.throws(
		() => parseMatrixConfig({ dataset: DATASET, repeats: 1 }),
		/2..100/,
	);
	assert.throws(
		() => parseMatrixConfig({ dataset: DATASET, repeats: 101 }),
		/2..100/,
	);
	assert.equal(
		parseMatrixConfig({ dataset: DATASET, repeats: 10 }).repeats,
		10,
	);
	assert.equal(
		parseRunConfig({ dataset: DATASET, kind: "smoke", smokeLimit: 5 })
			.smokeLimit,
		5,
	);
});

/* ---------- gates BLOCK without spawning (mutant-safe) ---------- */

test("full launch: no done smoke → 403 smoke gate, NO spawn", async () => {
	const f = await fixture();
	try {
		await assert.rejects(
			launchRunViaApi(
				f.ctx,
				PROBE_ID,
				{
					dataset: DATASET,
					kind: "full",
					concurrency: "max",
					retry: "standard",
				},
				hooks(f),
			),
			is403("smoke"),
		);
		assert.equal(f.spawnCalls, 0);
	} finally {
		f.close();
	}
});

test("full launch: done smoke but acceptance PENDING → 403 acceptance gate, NO spawn", async () => {
	const f = await fixture();
	try {
		await f.seedSmoke();
		// Mutant target: removing assertAcceptanceGate lets the stub spawn fire.
		await assert.rejects(
			launchRunViaApi(
				f.ctx,
				PROBE_ID,
				{
					dataset: DATASET,
					kind: "full",
					concurrency: "max",
					retry: "standard",
				},
				hooks(f),
			),
			is403("acceptance"),
		);
		assert.equal(f.spawnCalls, 0);
	} finally {
		f.close();
	}
});

test("stabilize: acceptance PENDING → 403 acceptance gate, NO spawn", async () => {
	const f = await fixture();
	try {
		await f.seedSmoke();
		await assert.rejects(
			launchStabilizeViaApi(
				f.ctx,
				PROBE_ID,
				{
					dataset: DATASET,
					repeats: 10,
					concurrency: "max",
					retry: "standard",
				},
				hooks(f),
			),
			is403("acceptance"),
		);
		assert.equal(f.spawnCalls, 0);
	} finally {
		f.close();
	}
});

test("accepted full launch spawns via the stub (no real run) and returns a handle", async () => {
	const f = await fixture();
	try {
		await f.seedSmoke();
		await f.seedAcceptance();
		const result = await launchRunViaApi(
			f.ctx,
			PROBE_ID,
			{ dataset: DATASET, kind: "full", concurrency: "max", retry: "standard" },
			hooks(f),
		);
		assert.equal(f.spawnCalls, 1);
		assert.equal(result.pid, 424242);
		assert.ok(result.launchId);
	} finally {
		f.close();
	}
});

test("smoke kind is NOT acceptance-gated (review entry point)", async () => {
	const f = await fixture();
	try {
		const result = await launchRunViaApi(
			f.ctx,
			PROBE_ID,
			{
				dataset: DATASET,
				kind: "smoke",
				smokeLimit: 2,
				concurrency: "max",
				retry: "standard",
			},
			hooks(f),
		);
		assert.equal(f.spawnCalls, 1);
		assert.equal(result.pid, 424242);
	} finally {
		f.close();
	}
});

/* ---------- run control: honest refusals ---------- */

test("stop on a settled run → 409 disabledReason; replay without stepId → 400", async () => {
	const f = await fixture();
	try {
		await f.seedDoneRun("run-done");
		await assert.rejects(
			runActionViaApi(f.ctx, "run-done", "stop", {}, hooks(f)),
			(err: unknown) =>
				err instanceof ApiError &&
				err.status === 409 &&
				/not running/.test(err.message),
		);
		await assert.rejects(
			runActionViaApi(f.ctx, "run-done", "replay", {}, hooks(f)),
			(err: unknown) => err instanceof ApiError && err.status === 400,
		);
		assert.equal(f.spawnCalls, 0);
	} finally {
		f.close();
	}
});

/* ---------- approve (#17) ---------- */

test("approve: draft→approved, already-approved→409, unknown→404", async () => {
	const f = await fixture();
	try {
		const writer = await createPlatformDb(f.ctx.dbUrl);
		await writer.execute(
			"INSERT INTO golden_sets (golden_id, name, version, status) VALUES ('gs-draft', 'test-set', 1, 'draft')",
		);
		writer.close();
		const ok = await approveGoldenSetViaApi(f.ctx, "gs-draft");
		assert.equal(ok.status, "approved");
		await assert.rejects(
			approveGoldenSetViaApi(f.ctx, "gs-draft"),
			(err: unknown) => err instanceof ApiError && err.status === 409,
		);
		await assert.rejects(
			approveGoldenSetViaApi(f.ctx, "gs-missing"),
			(err: unknown) => err instanceof ApiError && err.status === 404,
		);
	} finally {
		f.close();
	}
});

/* ---------- #16 partial progress: real write path ---------- */

test("outputItemCount: array length / largest object array / no count → null", () => {
	assert.deepEqual(outputItemCount([1, 2, 3]), { count: 3, key: "items" });
	assert.deepEqual(outputItemCount({ vectors: [1, 2], model: "m" }), {
		count: 2,
		key: "vectors",
	});
	assert.equal(outputItemCount({ a: 1, b: "x" }), null);
	assert.equal(outputItemCount(42), null);
});

test("journaled func step journals run_progress with the REAL output count", async () => {
	const root = mkdtempSync(path.join(tmpdir(), "api-progress-"));
	const dbPath = path.join(root, "platform.db");
	const writer = await createPlatformDb(`file:${dbPath}`);
	await writer.execute(
		"INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('h', 'probe', 'p', '1', '{}')",
	);
	const journal = new Journal(writer);
	const runId = await journal.startRun({
		probeHash: "h",
		probeId: PROBE_ID,
		kind: "full",
		datasetRef: DATASET,
		input: {},
		resolvedPolicy: {},
	});
	await withScope({ journal, runId }, async () => {
		await journaled("embed", "func", { in: 1 }, async () => ({
			vectors: [1, 2, 3, 4],
			model: "m",
		}));
	});
	const events = await writer.execute({
		sql: "SELECT payload_json FROM run_events WHERE run_id = ? AND type = 'run_progress'",
		args: [runId],
	});
	// Mutant target: removing the run_progress emit leaves 0 rows.
	assert.equal(events.rows.length, 1);
	const payload = JSON.parse(String(events.rows[0].payload_json));
	assert.equal(payload.outputItems, 4);
	assert.equal(payload.itemsKey, "vectors");
	assert.equal(payload.stepId, "embed");
	writer.close();
});
