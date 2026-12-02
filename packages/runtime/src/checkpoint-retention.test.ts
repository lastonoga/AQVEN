import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { type RunStatus, createPlatformDb } from "@aqven/db";
import type { Client } from "@libsql/client";
import {
	Memory,
	type WorkflowStateEntry,
	createWorkflowChain,
} from "@voltagent/core";
import { LibSQLMemoryAdapter } from "@voltagent/libsql";
import { z } from "zod";
import {
	WORKFLOW_STATES_TABLE,
	pruneWorkflowCheckpoints,
	resolveCheckpointRetentionDays,
} from "./checkpoint-retention";
import { type ProbeDefinition, createProbeRuntime } from "./runtime";

const NOW = new Date("2026-11-21T00:00:00.000Z");
const OLD = "2026-11-01T00:00:00.000Z";
const RECENT = "2026-11-20T00:00:00.000Z";

function tempDbUrl(): string {
	const dir = mkdtempSync(path.join(tmpdir(), "checkpoint-retention-"));
	return `file:${path.join(dir, "test.db")}`;
}

interface SeedRun {
	runId: string;
	status: RunStatus;
	createdAt?: string;
	resumedFrom?: string;
	replayFromStep?: string;
}

function memoryAt(dbUrl: string): Memory {
	return new Memory({
		storage: new LibSQLMemoryAdapter({ url: dbUrl }),
	});
}

function workflowState(run: SeedRun): WorkflowStateEntry {
	const createdAt = new Date(run.createdAt ?? OLD);
	return {
		id: run.runId,
		workflowId: "test.retention",
		workflowName: "Retention fixture",
		status:
			run.status === "done"
				? "completed"
				: run.status === "error"
					? "error"
					: run.status === "aborted"
						? "cancelled"
						: "running",
		input: { runId: run.runId },
		output: { value: run.runId },
		workflowState: { checkpoint: "x".repeat(128) },
		events: [
			{
				id: `event-${run.runId}`,
				type: "step-complete",
				name: "a",
				startTime: createdAt.toISOString(),
				output: { value: run.runId },
			},
		],
		metadata: { auxiliary: { runId: run.runId } },
		createdAt,
		updatedAt: createdAt,
	};
}

async function seedRun(client: Client, run: SeedRun): Promise<void> {
	const createdAt = run.createdAt ?? OLD;
	const terminal = !["running", "evaluating"].includes(run.status);
	await client.execute({
		sql: `INSERT INTO definitions (hash, kind, id, version, content_json, created_at)
		      VALUES (?, 'probe', 'test.retention', '1', '{}', ?)`,
		args: [`hash-${run.runId}`, createdAt],
	});
	await client.execute({
		sql: `INSERT INTO runs (
		        run_id, probe_hash, probe_id, kind, status, dataset_ref,
		        input_hash, resolved_policy_json, workflow_execution_id,
		        resumed_from, replay_from_step, started_at, finished_at
		      ) VALUES (?, ?, 'test.retention', 'smoke', ?, 'fixture', 'input', '{}', ?, ?, ?, ?, ?)`,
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

async function seedDatabase(
	dbUrl: string,
	runs: SeedRun[],
	orphanIds: string[] = [],
): Promise<Client> {
	const client = await createPlatformDb(dbUrl);
	const memory = memoryAt(dbUrl);
	for (const run of runs) {
		await memory.setWorkflowState(run.runId, workflowState(run));
		await seedRun(client, run);
	}
	for (const runId of orphanIds) {
		await memory.setWorkflowState(
			runId,
			workflowState({ runId, status: "done" }),
		);
	}
	return client;
}

async function stateIds(client: Client): Promise<string[]> {
	const result = await client.execute(
		`SELECT id FROM ${WORKFLOW_STATES_TABLE} ORDER BY id`,
	);
	return result.rows.map((row) => String(row.id));
}

async function executionId(client: Client, runId: string): Promise<string> {
	const result = await client.execute({
		sql: "SELECT workflow_execution_id FROM runs WHERE run_id = ?",
		args: [runId],
	});
	return String(result.rows[0]?.workflow_execution_id);
}

test("prune deletes old terminal standalone states and protects every resume-chain member", async () => {
	const dbUrl = tempDbUrl();
	const runs: SeedRun[] = [
		{ runId: "old-done", status: "done" },
		{ runId: "old-error", status: "error" },
		{ runId: "old-aborted", status: "aborted" },
		{ runId: "recent-done", status: "done", createdAt: RECENT },
		{ runId: "old-running", status: "running" },
		{ runId: "old-evaluating", status: "evaluating" },
		{ runId: "chain-a", status: "done" },
		{
			runId: "chain-b",
			status: "done",
			resumedFrom: "chain-a",
			replayFromStep: "b",
		},
		{
			runId: "chain-c",
			status: "done",
			resumedFrom: "chain-b",
			replayFromStep: "b",
		},
	];
	const client = await seedDatabase(dbUrl, runs, ["orphan-state"]);
	try {
		const report = await pruneWorkflowCheckpoints(client, {
			olderThanDays: 7,
			now: NOW,
		});
		assert.equal(report.total, 10);
		assert.equal(report.candidates, 3);
		assert.equal(report.deleted, 3);
		assert.equal(report.estimatedBytes > 0, true);
		assert.deepEqual(report.protected, {
			lineage: 3,
			non_terminal: 2,
			recent: 1,
			unlinked: 1,
		});
		assert.deepEqual(await stateIds(client), [
			"chain-a",
			"chain-b",
			"chain-c",
			"old-evaluating",
			"old-running",
			"orphan-state",
			"recent-done",
		]);
		const memory = memoryAt(dbUrl);
		for (const runId of ["chain-a", "chain-b", "chain-c"]) {
			assert.equal((await memory.getWorkflowState(runId))?.id, runId);
		}
	} finally {
		client.close();
	}
});

test("dry-run reports counts and bytes without changing runs or workflow states", async () => {
	const dbUrl = tempDbUrl();
	const client = await seedDatabase(dbUrl, [
		{ runId: "old-done", status: "done" },
		{ runId: "recent-done", status: "done", createdAt: RECENT },
	]);
	try {
		const snapshot = async () => ({
			runs: (await client.execute("SELECT * FROM runs ORDER BY run_id")).rows,
			states: (
				await client.execute(
					`SELECT * FROM ${WORKFLOW_STATES_TABLE} ORDER BY id`,
				)
			).rows,
		});
		const before = await snapshot();
		const report = await pruneWorkflowCheckpoints(client, {
			olderThanDays: 7,
			dryRun: true,
			now: NOW,
		});
		// Check the fault before report metadata: a dry-run that writes must go
		// red on the changed database itself, not on an earlier reporting assertion.
		assert.deepEqual(await snapshot(), before);
		assert.equal(report.dryRun, true);
		assert.equal(report.total, 2);
		assert.equal(report.candidates, 1);
		assert.equal(report.deleted, 0);
		assert.equal(report.estimatedBytes > 0, true);
		assert.deepEqual(await stateIds(client), ["old-done", "recent-done"]);
	} finally {
		client.close();
	}
});

function linearProbe(): ProbeDefinition {
	return {
		id: "test.retention-replay",
		version: 1,
		build: () =>
			createWorkflowChain({
				id: "test.retention-replay",
				name: "Retention replay fixture",
				input: z.object({ value: z.number() }),
				result: z.any(),
			})
				.andThen({
					id: "a",
					execute: async ({ data }) => ({ value: data.value + 1 }),
				})
				.andThen({
					id: "b",
					execute: async ({ data }) => ({ value: data.value * 2 }),
				}) as never,
	};
}

async function withRuntime<T>(
	dbUrl: string,
	fn: (runtime: Awaited<ReturnType<typeof createProbeRuntime>>) => Promise<T>,
): Promise<T> {
	const runtime = await createProbeRuntime({ dbUrl });
	try {
		return await fn(runtime);
	} finally {
		await runtime.close();
	}
}

test("an old lineage source remains actually replayable after standalone pruning", async () => {
	const dbUrl = tempDbUrl();
	const probe = linearProbe();
	const source = await withRuntime(dbUrl, (runtime) =>
		runtime.runProbe(probe, {
			datasetRef: "fixture",
			input: { value: 2 },
			kind: "smoke",
		}),
	);
	assert.equal(source.status, "done", source.error);
	const child = await withRuntime(dbUrl, (runtime) =>
		runtime.resumeProbe(probe, {
			runId: source.runId,
			stepId: "b",
			inputData: { value: 10 },
		}),
	);
	assert.equal(child.status, "done", child.error);
	const standalone = await withRuntime(dbUrl, (runtime) =>
		runtime.runProbe(probe, {
			datasetRef: "fixture",
			input: { value: 5 },
			kind: "smoke",
		}),
	);
	assert.equal(standalone.status, "done", standalone.error);

	const client = await createPlatformDb(dbUrl);
	let childExecutionId: string;
	try {
		childExecutionId = await executionId(client, child.runId);
		await client.execute({
			sql: "UPDATE runs SET started_at = ?, finished_at = ? WHERE run_id IN (?, ?, ?)",
			args: [OLD, OLD, source.runId, child.runId, standalone.runId],
		});
		await client.execute({
			sql: `UPDATE ${WORKFLOW_STATES_TABLE} SET created_at = ?, updated_at = ?`,
			args: [OLD, OLD],
		});
		await pruneWorkflowCheckpoints(client, { olderThanDays: 7, now: NOW });
	} finally {
		client.close();
	}

	const memory = memoryAt(dbUrl);
	assert.equal(await memory.getWorkflowState(standalone.runId), null);
	// Negative-control target: removing the lineage guard deletes this source
	// and resumeProbe fails here with "no durable workflow state".
	const replay = await withRuntime(dbUrl, (runtime) =>
		runtime.resumeProbe(probe, {
			runId: source.runId,
			stepId: "b",
		}),
	);
	assert.equal(replay.status, "done", replay.error);
	assert.equal(
		(await memory.getWorkflowState(childExecutionId))?.status,
		"completed",
	);
});

test("retention days resolve CLI override, project config and safe default", () => {
	assert.equal(resolveCheckpointRetentionDays(undefined, undefined), 7);
	assert.equal(resolveCheckpointRetentionDays(undefined, 14), 14);
	assert.equal(resolveCheckpointRetentionDays("3d", 14), 3);
	for (const invalid of ["0d", "-1d", "7", "1.5d", "true"]) {
		assert.throws(() => resolveCheckpointRetentionDays(invalid, 14));
	}
	assert.throws(() => resolveCheckpointRetentionDays(undefined, 0));
	assert.throws(() => resolveCheckpointRetentionDays(undefined, 1.5));
});
