/**
 * §6 fault-asserting tests for the settled-checkpoint prune script.
 * Every test asserts the fault a mutant would cause (running/unknown rows
 * deleted, orphan store kept or referenced store deleted, dry-run writes),
 * not just the happy path. Mutant runner: harness/checkpoint-dedup/run-prune-mutants.py.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { type RunStatus, createPlatformDb } from "@aqven/db";
import type { Client } from "@libsql/client";
import { LibSQLMemoryAdapter } from "@voltagent/libsql";
import { PlatformMemoryAdapter } from "../src/checkpoint-dedup";
import {
	estimateVacuumFinalBytes,
	pruneSettledCheckpoints,
} from "./prune-checkpoints";

const SCRIPT_PATH = fileURLToPath(
	new URL("./prune-checkpoints.ts", import.meta.url),
);
const TSX_CLI = createRequire(import.meta.url).resolve("tsx/cli");
const NOW = new Date("2026-11-25T12:00:00.000Z");
const OLD = "2026-11-01T00:00:00.000Z";
const RECENT = "2026-11-24T00:00:00.000Z";
const WS = "voltagent_memory_workflow_states";
const PAYLOADS = "voltagent_checkpoint_payloads";

function tempDbPath(): string {
	const dir = mkdtempSync(path.join(tmpdir(), "prune-settled-"));
	return path.join(dir, "test.db");
}

function sha256File(file: string): string {
	return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function sha256Text(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

interface SeedRun {
	runId: string;
	status: RunStatus;
	createdAt?: string;
	resumedFrom?: string;
	replayFromStep?: string;
}

async function seedRun(client: Client, run: SeedRun): Promise<void> {
	const createdAt = run.createdAt ?? OLD;
	const terminal = !["running", "evaluating"].includes(run.status);
	await client.execute({
		sql: `INSERT INTO definitions (hash, kind, id, version, content_json, created_at)
		      VALUES (?, 'probe', 'test.prune', '1', '{}', ?)`,
		args: [`hash-${run.runId}`, createdAt],
	});
	await client.execute({
		sql: `INSERT INTO runs (
		        run_id, probe_hash, probe_id, kind, status, dataset_ref,
		        input_hash, resolved_policy_json, workflow_execution_id,
		        resumed_from, replay_from_step, started_at, finished_at
		      ) VALUES (?, ?, 'test.prune', 'smoke', ?, 'fixture', 'input', '{}', ?, ?, ?, ?, ?)`,
		args: [
			run.runId,
			`hash-${run.runId}`,
			run.status,
			run.runId,
			run.resumedFrom ?? null,
			run.replayFromStep ?? null,
			createdAt,
			terminal ? createdAt : null,
		],
	});
}

/** Legacy full-format row via the raw adapter (no format marker, big payload). */
async function seedLegacyState(
	dbPath: string,
	id: string,
	createdAt: string = OLD,
): Promise<void> {
	const adapter = new LibSQLMemoryAdapter({ url: `file:${dbPath}` });
	const at = new Date(createdAt);
	await adapter.setWorkflowState(id, {
		id,
		workflowId: "test.prune",
		workflowName: "Prune fixture",
		status: "completed",
		input: { runId: id },
		output: { value: id },
		workflowState: { blob: `${id}-`.repeat(8 * 1024) },
		events: [
			{
				id: `event-${id}`,
				type: "step-complete",
				name: "a",
				startTime: at.toISOString(),
				output: { value: id },
			},
		],
		metadata: { auxiliary: { runId: id } },
		createdAt: at,
		updatedAt: at,
	});
	await adapter.close();
}

function makePayload(label: string): { hash: string; json: string } {
	const json = JSON.stringify({ blob: `${label}-`.repeat(4 * 1024) });
	return { hash: sha256Text(json), json };
}

/**
 * Hand-crafted compact row pinning the {$cp:2,t:"s"} token contract from
 * src/checkpoint-dedup.ts: store tokens in events AND in the restart
 * checkpoint stepData (both must be found by the reference walk).
 */
async function seedCompactState(
	client: Client,
	id: string,
	storeHashes: string[],
	status = "completed",
	createdAt: string = OLD,
): Promise<void> {
	const [first, second] = storeHashes;
	const token = (h: string) => ({ $cp: 2, t: "s", h });
	const events = [
		{
			id: `event-${id}`,
			type: "step-complete",
			name: "a",
			startTime: createdAt,
			...(first ? { output: token(first) } : {}),
		},
	];
	const metadata = {
		__aqven_checkpoint_format: { v: 2, m: 1 },
		__voltagent_restart_checkpoint: {
			stepData: second ? { a: { output: token(second) } } : {},
		},
	};
	await client.execute({
		sql: `INSERT INTO ${WS} (id, workflow_id, workflow_name, status, input, events, metadata, created_at, updated_at)
		      VALUES (?, 'test.prune', 'Prune fixture', ?, ?, ?, ?, ?, ?)`,
		args: [
			id,
			status,
			JSON.stringify({ runId: id }),
			JSON.stringify(events),
			JSON.stringify(metadata),
			createdAt,
			createdAt,
		],
	});
}

async function seedPayloads(
	client: Client,
	payloads: { hash: string; json: string }[],
): Promise<void> {
	await client.execute(
		`CREATE TABLE IF NOT EXISTS ${PAYLOADS} (
			hash TEXT PRIMARY KEY,
			payload TEXT NOT NULL,
			created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
		)`,
	);
	for (const p of payloads) {
		await client.execute({
			sql: `INSERT OR IGNORE INTO ${PAYLOADS} (hash, payload) VALUES (?, ?)`,
			args: [p.hash, p.json],
		});
	}
}

const R1 = makePayload("running-unique");
const S1 = makePayload("settled-unique");
const U1 = makePayload("unlinked-unique");
const SHARED = makePayload("shared-running-and-settled");
const NEVER = makePayload("never-referenced");

/**
 * 11 ws rows: 7 settled-linked (incl. a resume chain and a recent-done),
 * 2 active (running/evaluating), 2 unlinked. Store: R1+SHARED referenced by
 * the running row, S1+SHARED by a settled compact row, U1 by an unlinked
 * compact row, NEVER by nobody.
 */
async function seedMainFixture(dbPath: string): Promise<Client> {
	const client = await createPlatformDb(`file:${dbPath}`);
	const runs: SeedRun[] = [
		{ runId: "old-done", status: "done" },
		{ runId: "old-error", status: "error" },
		{ runId: "old-aborted", status: "aborted" },
		{ runId: "chain-a", status: "done" },
		{
			runId: "chain-b",
			status: "done",
			resumedFrom: "chain-a",
			replayFromStep: "b",
		},
		{ runId: "recent-done", status: "done", createdAt: RECENT },
		{ runId: "compact-settled", status: "done" },
		{ runId: "old-running", status: "running" },
		{ runId: "old-evaluating", status: "evaluating" },
	];
	for (const run of runs) {
		if (run.runId === "compact-settled") {
			await seedCompactState(client, run.runId, [S1.hash, SHARED.hash]);
		} else if (run.runId === "old-running") {
			await seedCompactState(
				client,
				run.runId,
				[R1.hash, SHARED.hash],
				"running",
			);
		} else {
			await seedLegacyState(dbPath, run.runId, run.createdAt);
		}
		await seedRun(client, run);
	}
	await seedLegacyState(dbPath, "orphan-legacy");
	await seedCompactState(client, "orphan-compact", [U1.hash]);
	await seedPayloads(client, [R1, S1, U1, SHARED, NEVER]);
	return client;
}

async function stateIds(client: Client): Promise<string[]> {
	const result = await client.execute(`SELECT id FROM ${WS} ORDER BY id`);
	return result.rows.map((row) => String(row.id));
}

async function payloadHashes(client: Client): Promise<string[]> {
	const result = await client.execute(
		`SELECT hash FROM ${PAYLOADS} ORDER BY hash`,
	);
	return result.rows.map((row) => String(row.hash));
}

async function payloadText(client: Client, hash: string): Promise<string> {
	const result = await client.execute({
		sql: `SELECT payload FROM ${PAYLOADS} WHERE hash = ?`,
		args: [hash],
	});
	return String(result.rows[0]?.payload);
}

test("apply deletes EVERY settled linked row (incl. lineage) and never running/evaluating/unlinked", async () => {
	const dbPath = tempDbPath();
	const client = await seedMainFixture(dbPath);
	try {
		const report = await pruneSettledCheckpoints(client, {
			dryRun: false,
			now: NOW,
		});
		// Fault-first: the surviving row set is what a running/unknown-deleting
		// mutant breaks.
		assert.deepEqual(await stateIds(client), [
			"old-evaluating",
			"old-running",
			"orphan-compact",
			"orphan-legacy",
		]);
		assert.equal(report.total, 11);
		assert.equal(report.candidates, 7);
		assert.equal(report.deleted, 7);
		assert.equal(report.estimatedBytes > 0, true);
		assert.deepEqual(report.protected, {
			non_terminal: 2,
			recent: 0,
			unlinked: 2,
		});
		assert.equal(report.dryRun, false);
	} finally {
		client.close();
	}
});

test("orphan store cleanup deletes settled-only and never-referenced hashes, keeps every referenced payload byte-identical", async () => {
	const dbPath = tempDbPath();
	const client = await seedMainFixture(dbPath);
	try {
		const report = await pruneSettledCheckpoints(client, {
			dryRun: false,
			now: NOW,
		});
		// Fault-first: a mutant that skips orphan cleanup leaves S1/NEVER behind;
		// a mutant that over-deletes removes R1/U1/SHARED.
		assert.deepEqual(
			await payloadHashes(client),
			[R1.hash, SHARED.hash, U1.hash].sort(),
		);
		assert.equal(report.payloads.tablePresent, true);
		assert.equal(report.payloads.total, 5);
		assert.equal(report.payloads.orphanCandidates, 2);
		assert.equal(report.payloads.orphanDeleted, 2);
		assert.equal(report.payloads.skippedReason, null);
		assert.equal(await payloadText(client, R1.hash), R1.json);
		assert.equal(await payloadText(client, SHARED.hash), SHARED.json);
		assert.equal(await payloadText(client, U1.hash), U1.json);
	} finally {
		client.close();
	}
});

test("dry-run reports the full plan and writes NOTHING", async () => {
	const dbPath = tempDbPath();
	const client = await seedMainFixture(dbPath);
	try {
		const snapshot = async () => ({
			states: (await client.execute(`SELECT * FROM ${WS} ORDER BY id`)).rows,
			payloads: (
				await client.execute(`SELECT * FROM ${PAYLOADS} ORDER BY hash`)
			).rows,
			runs: (await client.execute("SELECT * FROM runs ORDER BY run_id")).rows,
		});
		const before = await snapshot();
		const report = await pruneSettledCheckpoints(client, {
			dryRun: true,
			now: NOW,
		});
		// Fault-first: a dry-run that writes goes red on the database itself.
		assert.deepEqual(await snapshot(), before);
		assert.equal(report.dryRun, true);
		assert.equal(report.total, 11);
		assert.equal(report.candidates, 7);
		assert.equal(report.deleted, 0);
		assert.equal(report.batches, 0);
		assert.equal(report.payloads.orphanCandidates, 2);
		assert.equal(report.payloads.orphanDeleted, 0);
		assert.deepEqual(
			await stateIds(client),
			(await snapshot()).states.map((r) => String(r.id)),
		);
	} finally {
		client.close();
	}
});

test("dry-run succeeds under PRAGMA query_only (negative control: any write would fail)", async () => {
	const dbPath = tempDbPath();
	const client = await seedMainFixture(dbPath);
	try {
		await client.execute("PRAGMA query_only = ON");
		const report = await pruneSettledCheckpoints(client, {
			dryRun: true,
			now: NOW,
		});
		assert.equal(report.candidates, 7);
		assert.equal(report.deleted, 0);
		assert.equal(report.payloads.orphanCandidates, 2);
	} finally {
		client.close();
	}
});

test("keep-days protects recent settled rows, default 0 prunes them", async () => {
	const dbPath = tempDbPath();
	const client = await seedMainFixture(dbPath);
	try {
		const report = await pruneSettledCheckpoints(client, {
			dryRun: false,
			keepDays: 7,
			now: NOW,
		});
		assert.deepEqual(await stateIds(client), [
			"old-evaluating",
			"old-running",
			"orphan-compact",
			"orphan-legacy",
			"recent-done",
		]);
		assert.equal(report.candidates, 6);
		assert.equal(report.deleted, 6);
		assert.deepEqual(report.protected, {
			non_terminal: 2,
			recent: 1,
			unlinked: 2,
		});
	} finally {
		client.close();
	}
});

test("batched deletes remove every candidate across many small batches", async () => {
	const dbPath = tempDbPath();
	const client = await createPlatformDb(`file:${dbPath}`);
	try {
		for (let i = 0; i < 25; i++) {
			const runId = `settled-${String(i).padStart(2, "0")}`;
			await seedLegacyState(dbPath, runId);
			await seedRun(client, { runId, status: "done" });
		}
		await seedLegacyState(dbPath, "still-running");
		await seedRun(client, { runId: "still-running", status: "running" });
		const report = await pruneSettledCheckpoints(client, {
			dryRun: false,
			now: NOW,
			batchRows: 7,
		});
		assert.equal(report.deleted, 25);
		assert.equal(report.candidates, 25);
		assert.equal(report.batches, 4);
		assert.deepEqual(await stateIds(client), ["still-running"]);
	} finally {
		client.close();
	}
});

test("byte budget forces one batch per large row", async () => {
	const dbPath = tempDbPath();
	const client = await createPlatformDb(`file:${dbPath}`);
	try {
		for (let i = 0; i < 3; i++) {
			const runId = `big-${i}`;
			await seedLegacyState(dbPath, runId);
			await seedRun(client, { runId, status: "done" });
		}
		const report = await pruneSettledCheckpoints(client, {
			dryRun: false,
			now: NOW,
			batchRows: 500,
			batchBytes: 1,
		});
		assert.equal(report.deleted, 3);
		assert.equal(report.batches, 3);
	} finally {
		client.close();
	}
});

test("GUARD: unparseable remaining row skips orphan cleanup, keeps ALL payloads, still prunes ws", async () => {
	const dbPath = tempDbPath();
	const client = await seedMainFixture(dbPath);
	try {
		// Corrupt the FIRST row the reference scan visits (id order): without
		// the guard the incomplete (empty) reference set orphans EVERY payload.
		await client.execute(
			`UPDATE ${WS} SET events = '{not valid json' WHERE id = 'old-running'`,
		);
		const report = await pruneSettledCheckpoints(client, {
			dryRun: false,
			now: NOW,
		});
		// Fault-first: without the guard the incomplete reference set would
		// delete U1 (and possibly R1/SHARED).
		assert.equal(report.payloads.skippedReason !== null, true);
		assert.equal(report.payloads.orphanDeleted, 0);
		assert.equal(report.payloads.orphanCandidates, null);
		assert.deepEqual(
			await payloadHashes(client),
			[R1.hash, S1.hash, U1.hash, SHARED.hash, NEVER.hash].sort(),
		);
		assert.equal(report.deleted, 7);
		assert.deepEqual(await stateIds(client), [
			"old-evaluating",
			"old-running",
			"orphan-compact",
			"orphan-legacy",
		]);
	} finally {
		client.close();
	}
});

test("missing payloads table is reported, not an error", async () => {
	const dbPath = tempDbPath();
	const client = await createPlatformDb(`file:${dbPath}`);
	try {
		await seedLegacyState(dbPath, "old-done");
		await seedRun(client, { runId: "old-done", status: "done" });
		const report = await pruneSettledCheckpoints(client, {
			dryRun: false,
			now: NOW,
		});
		assert.equal(report.deleted, 1);
		assert.equal(report.payloads.tablePresent, false);
		assert.equal(report.payloads.orphanDeleted, 0);
	} finally {
		client.close();
	}
});

test("missing workflow-states table yields an empty report", async () => {
	const dbPath = tempDbPath();
	const client = await createPlatformDb(`file:${dbPath}`);
	try {
		const report = await pruneSettledCheckpoints(client, {
			dryRun: false,
			now: NOW,
		});
		assert.equal(report.tablePresent, false);
		assert.equal(report.total, 0);
		assert.equal(report.deleted, 0);
	} finally {
		client.close();
	}
});

test("invalid options are rejected", async () => {
	const dbPath = tempDbPath();
	const client = await createPlatformDb(`file:${dbPath}`);
	try {
		for (const keepDays of [-1, 1.5, Number.NaN]) {
			await assert.rejects(() => pruneSettledCheckpoints(client, { keepDays }));
		}
		await assert.rejects(() =>
			pruneSettledCheckpoints(client, { batchRows: 0 }),
		);
		await assert.rejects(() =>
			pruneSettledCheckpoints(client, { batchBytes: -1 }),
		);
	} finally {
		client.close();
	}
});

test("real PlatformMemoryAdapter compact rows: settled pruned + orphaned, running survives with its payload", async () => {
	const dbPath = tempDbPath();
	const client = await createPlatformDb(`file:${dbPath}`);
	try {
		const adapter = new PlatformMemoryAdapter({
			url: `file:${dbPath}`,
			journalClient: client,
		});
		const at = new Date(OLD);
		const bigOutput = (label: string) => ({
			blob: `${label}-`.repeat(16 * 1024),
		});
		for (const [id, status] of [
			["adapter-settled", "done"],
			["adapter-running", "running"],
		] as const) {
			await adapter.setWorkflowState(id, {
				id,
				workflowId: "test.prune",
				workflowName: "Prune fixture",
				status: status === "done" ? "completed" : "running",
				input: { runId: id },
				output: bigOutput(id),
				workflowState: {},
				events: [],
				metadata: {},
				createdAt: at,
				updatedAt: at,
			});
			await seedRun(client, { runId: id, status });
		}
		await adapter.close();
		const hashesBefore = await payloadHashes(client);
		assert.equal(hashesBefore.length, 2);
		const report = await pruneSettledCheckpoints(client, {
			dryRun: false,
			now: NOW,
		});
		assert.deepEqual(await stateIds(client), ["adapter-running"]);
		assert.equal(report.deleted, 1);
		assert.equal(report.payloads.orphanDeleted, 1);
		const remaining = await payloadHashes(client);
		assert.equal(remaining.length, 1);
		// The surviving hash must be the RUNNING run's payload, byte-identical.
		const text = await payloadText(client, remaining[0]);
		assert.deepEqual(JSON.parse(text), bigOutput("adapter-running"));
	} finally {
		client.close();
	}
});

test("VACUUM estimate uses live pages (freelist-aware), not this run's deleted bytes", async () => {
	const dbPath = tempDbPath();
	const client = await createPlatformDb(`file:${dbPath}`);
	try {
		for (let i = 0; i < 12; i++) {
			const runId = `vac-${String(i).padStart(2, "0")}`;
			await seedLegacyState(dbPath, runId);
			await seedRun(client, { runId, status: "done" });
		}
		await pruneSettledCheckpoints(client, { dryRun: false, now: NOW });
		await client.execute("PRAGMA wal_checkpoint(TRUNCATE)");
		const fileSize = readFileSync(dbPath).length;
		const estimate = await estimateVacuumFinalBytes(client);
		// Fault-first: an estimate that ignores the freelist returns ~fileSize
		// and would reject a safe VACUUM after an earlier committed prune.
		assert.equal(estimate > 0, true);
		assert.equal(
			estimate < fileSize / 2,
			true,
			`estimate ${estimate} vs file ${fileSize}`,
		);
	} finally {
		client.close();
	}
});

test("CLI: --apply end-to-end, and default dry-run leaves the database file byte-identical", async () => {
	const dbPath = tempDbPath();
	const client = await seedMainFixture(dbPath);
	await client.execute("PRAGMA wal_checkpoint(TRUNCATE)");
	client.close();
	const hashBeforeDry = sha256File(dbPath);

	const runCli = (args: string[]) =>
		spawnSync(
			process.execPath,
			[TSX_CLI, "--conditions=@aqven/source", SCRIPT_PATH, ...args],
			{
				cwd: process.cwd(),
				encoding: "utf8",
				timeout: 120_000,
			},
		);

	const dry = runCli(["--db", dbPath]);
	assert.equal(dry.status, 0, dry.stderr);
	const dryReport = JSON.parse(dry.stdout);
	assert.equal(dryReport.dryRun, true);
	assert.equal(dryReport.candidates, 7);
	assert.equal(dryReport.deleted, 0);
	// Fault-first: a dry-run that writes changes the main database file.
	assert.equal(sha256File(dbPath), hashBeforeDry);
	const hashAfterDry = sha256File(dbPath);

	const applied = runCli(["--db", dbPath, "--apply"]);
	assert.equal(applied.status, 0, applied.stderr);
	const report = JSON.parse(applied.stdout);
	assert.equal(report.dryRun, false);
	assert.equal(report.deleted, 7);
	assert.equal(report.payloads.orphanDeleted, 2);
	assert.notEqual(sha256File(dbPath), hashAfterDry);

	const verify = await createPlatformDb(`file:${dbPath}`);
	try {
		assert.deepEqual(await stateIds(verify), [
			"old-evaluating",
			"old-running",
			"orphan-compact",
			"orphan-legacy",
		]);
		assert.deepEqual(
			await payloadHashes(verify),
			[R1.hash, SHARED.hash, U1.hash].sort(),
		);
	} finally {
		verify.close();
	}
});

test("CLI rejects --vacuum without --apply and missing --db", () => {
	const noDb = spawnSync(
		process.execPath,
		[TSX_CLI, "--conditions=@aqven/source", SCRIPT_PATH],
		{
			cwd: process.cwd(),
			encoding: "utf8",
			timeout: 120_000,
		},
	);
	assert.equal(noDb.status, 2);
	const vacuumDry = spawnSync(
		process.execPath,
		[
			TSX_CLI,
			"--conditions=@aqven/source",
			SCRIPT_PATH,
			"--db",
			"whatever.db",
			"--vacuum",
		],
		{ cwd: process.cwd(), encoding: "utf8", timeout: 120_000 },
	);
	assert.equal(vacuumDry.status, 2);
});

test("pipeline child stage states (runId::stage::*) are pruned for settled campaigns and protected for suspended/active campaigns", async () => {
	const dbPath = tempDbPath();
	const client = await createPlatformDb(`file:${dbPath}`);
	try {
		const initAdapter = new PlatformMemoryAdapter({
			url: `file:${dbPath}`,
			journalClient: client,
		});
		await initAdapter.getExecutionStatus("init");
		await initAdapter.close();

		const pSettledStage = makePayload("settled-child-stage");
		const pActiveStage = makePayload("active-campaign-child-stage");
		const pSuspendedRun = makePayload("suspended-standalone");
		await seedPayloads(client, [pSettledStage, pActiveStage, pSuspendedRun]);

		// 1. Settled pipeline_run ('done') with multi-wave timeTravel replay chain:
		//    run_id = 'pipe-done-item', initial ws = 'pipe-done-item',
		//    child stage = 'pipe-done-item::stage::site.collect',
		//    intermediate wave replay = 'replay-wave-1' (replayedFromExecutionId = 'pipe-done-item'),
		//    final wave replay = 'replay-wave-2' (replayedFromExecutionId = 'replay-wave-1', stored on runs.workflow_execution_id)
		await seedRun(client, { runId: "pipe-done-item", status: "done" });
		await client.execute({
			sql: `INSERT INTO pipeline_runs (pipeline_run_id, pipeline_hash, pipeline_id, kind, status, dataset_ref, mode, on_check_fail, concurrency, items_total)
			      VALUES ('pr-done', 'hash-pipe-done-item', 'catalog.extract', 'full', 'done', 'ds', 'settle', 'block', 4, 1)`,
		});
		await client.execute(
			"UPDATE runs SET pipeline_run_id = 'pr-done', workflow_execution_id = 'replay-wave-2' WHERE run_id = 'pipe-done-item'",
		);
		await seedCompactState(client, "pipe-done-item", []);
		await seedCompactState(client, "pipe-done-item::stage::site.collect", [
			pSettledStage.hash,
		]);
		await client.execute({
			sql: `INSERT INTO ${WS} (id, workflow_id, workflow_name, status, input, events, metadata, created_at, updated_at)
			      VALUES
			        ('replay-wave-1', 'test.prune', 'Prune fixture', 'completed', '{}', '[]', '{"replayedFromExecutionId":"pipe-done-item"}', ?, ?),
			        ('replay-wave-2', 'test.prune', 'Prune fixture', 'completed', '{}', '[]', '{"replayedFromExecutionId":"replay-wave-1"}', ?, ?)`,
			args: [OLD, OLD, OLD, OLD],
		});

		// 2. Active waiting_batch pipeline_run whose item 1 already finished ('done')
		await seedRun(client, { runId: "pipe-waiting-item", status: "done" });
		await client.execute({
			sql: `INSERT INTO pipeline_runs (pipeline_run_id, pipeline_hash, pipeline_id, kind, status, dataset_ref, mode, on_check_fail, concurrency, items_total)
			      VALUES ('pr-waiting', 'hash-pipe-waiting-item', 'catalog.extract', 'full', 'waiting_batch', 'ds', 'settle', 'block', 4, 2)`,
		});
		await client.execute(
			"UPDATE runs SET pipeline_run_id = 'pr-waiting' WHERE run_id = 'pipe-waiting-item'",
		);
		await seedCompactState(client, "pipe-waiting-item", []);
		await seedCompactState(client, "pipe-waiting-item::stage::zone.prepare", [
			pActiveStage.hash,
		]);

		// 3. Suspended standalone HITL run
		await seedRun(client, { runId: "hitl-suspended", status: "suspended" });
		await seedCompactState(
			client,
			"hitl-suspended",
			[pSuspendedRun.hash],
			"suspended",
		);

		const report = await pruneSettledCheckpoints(client, {
			dryRun: false,
			now: NOW,
		});
		assert.equal(report.deleted, 4);
		assert.equal(report.payloads.orphanDeleted, 1);
		assert.deepEqual(await stateIds(client), [
			"hitl-suspended",
			"pipe-waiting-item",
			"pipe-waiting-item::stage::zone.prepare",
		]);
		assert.deepEqual(
			await payloadHashes(client),
			[pActiveStage.hash, pSuspendedRun.hash].sort(),
		);
	} finally {
		client.close();
	}
});
