import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { withScope } from "@aqven/core";
import { createPlatformDb } from "@aqven/db";
import { Journal } from "@aqven/journal";
import type { WorkflowStateEntry } from "@voltagent/core";
import { LibSQLMemoryAdapter } from "@voltagent/libsql";
import {
	CHECKPOINT_PAYLOADS_TABLE,
	CheckpointDedupStorage,
	DEFAULT_CHECKPOINT_RETENTION_DAYS,
	MAX_WORKFLOW_STATE_BYTES,
	PlatformMemoryAdapter,
	PlatformWorkflowMemory,
	RESTART_CHECKPOINT_KEY,
	assertBoundedWorkflowState,
	checkpointSurgery,
	collectEvictedCompletionKeys,
	createPlatformWorkflowMemory,
	expandTransitiveDownstreamStages,
	inspectDurableReplayState,
	isToken,
	pruneWorkflowCheckpoints,
	resolveCheckpointRetentionDays,
	stripLegacyCompletedOutputs,
} from "./index";

function tempDir(prefix: string): string {
	return mkdtempSync(path.join(tmpdir(), prefix));
}

function largeObject(tag: string, kb = 8): Record<string, unknown> {
	return { tag, payload: `${tag}-segment-`.repeat(kb * 100) };
}

test("checkpoints: $cp:2 journal + content-store compaction, single-reference coalescing, and historical event checkpoint pruning", async (t) => {
	const dir = tempDir("aqven-cp-test-");
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const dbUrl = `file:${path.join(dir, "platform.db")}`;
	const client = await createPlatformDb(dbUrl);
	t.after(() => client.close());

	assert.equal(CheckpointDedupStorage, PlatformMemoryAdapter);

	const journal = new Journal(client);
	await journal.registerDefinition({
		hash: "def-hash-1",
		kind: "probe",
		id: "probe.alpha",
		version: "1",
		content: { id: "probe.alpha", version: 1 },
	});

	const runInput = largeObject("run-input", 10);
	const stepOneIn = largeObject("step-one-in", 9);
	const stepOneOut = largeObject("step-one-out", 12);
	const unjournaledShared = largeObject("unjournaled-shared", 10);

	const runId = await journal.startRun({
		probeHash: "def-hash-1",
		probeId: "probe.alpha",
		kind: "smoke",
		datasetRef: "dataset.json",
		input: runInput,
		resolvedPolicy: { concurrency: "max" } as never,
	});
	const stepRowId = await journal.startStep({
		runId,
		stepId: "step-one",
		stepType: "func",
		input: stepOneIn,
	});
	await journal.finishStep(stepRowId, "success", { output: stepOneOut });

	const adapter = new PlatformMemoryAdapter({
		url: dbUrl,
		tablePrefix: "voltagent_memory",
		journalClient: client,
	});
	const rawInspector = new LibSQLMemoryAdapter({
		url: dbUrl,
		tablePrefix: "voltagent_memory",
	});
	t.after(async () => {
		await adapter.close();
		await rawInspector.close();
	});

	const state: WorkflowStateEntry = {
		id: runId,
		workflowId: "probe.alpha",
		workflowName: "probe.alpha",
		status: "suspended",
		input: runInput,
		output: unjournaledShared,
		workflowState: {
			completedStages: {
				"step-one": { skipped: false, output: stepOneOut },
			},
		},
		suspension: {
			suspendedAt: new Date(),
			reason: "review",
			stepIndex: 1,
			suspendData: { summary: "ok" },
			checkpoint: {
				stepExecutionState: unjournaledShared,
				stepData: {
					"step-one": {
						input: stepOneIn,
						output: stepOneOut,
						status: "success",
						error: null,
					},
				},
				completedStepsData: [
					{
						stepId: "step-one",
						stepName: "step-one",
						stepIndex: 0,
						output: stepOneOut,
						status: "success",
					},
				],
			},
		} as unknown as WorkflowStateEntry["suspension"],
		events: [
			{
				id: "ev-1",
				type: "step-complete",
				name: "step-one",
				from: "step-one",
				input: stepOneIn,
				output: stepOneOut,
				status: "success",
				metadata: {
					suspension: {
						reason: "historical",
						checkpoint: { hugeBloatedDuplicate: unjournaledShared },
					},
				},
			},
		] as unknown as WorkflowStateEntry["events"],
		metadata: {
			[RESTART_CHECKPOINT_KEY]: {
				resumeStepIndex: 1,
				stepExecutionState: unjournaledShared,
				stepData: {
					"step-one": {
						input: stepOneIn,
						output: stepOneOut,
						status: "success",
						error: null,
					},
				},
				completedStepsData: [
					{
						stepId: "step-one",
						stepName: "step-one",
						stepIndex: 0,
						output: stepOneOut,
						status: "success",
					},
				],
			},
		},
		createdAt: new Date(),
		updatedAt: new Date(),
	};

	await adapter.setWorkflowState(runId, state);

	// Inspect raw stored row in SQLite: large slots must be $cp:2 tokens (ri, si, so, and s)
	const rawStored = await rawInspector.getWorkflowState(runId);
	assert.ok(rawStored);
	assert.ok(isToken(rawStored.input));
	assert.equal(rawStored.input.t, "j");
	assert.equal(rawStored.input.k, "ri");
	assert.ok(isToken(rawStored.output));
	assert.equal(rawStored.output.t, "s");

	const rawCp = (rawStored.metadata as Record<string, unknown>)[
		RESTART_CHECKPOINT_KEY
	] as Record<string, unknown>;
	const rawStepOne = (
		rawCp.stepData as Record<string, Record<string, unknown>>
	)["step-one"];
	assert.ok(isToken(rawStepOne?.input));
	assert.equal(rawStepOne.input.t, "j");
	assert.equal(rawStepOne.input.k, "si");
	assert.ok(isToken(rawStepOne?.output));
	assert.equal(rawStepOne.output.t, "j");
	assert.equal(rawStepOne.output.k, "so");

	// Only unjournaledShared should be inserted into voltagent_checkpoint_payloads (1 row)
	const payloadCount = await client.execute(
		`SELECT COUNT(*) AS n FROM ${CHECKPOINT_PAYLOADS_TABLE}`,
	);
	assert.equal(Number(payloadCount.rows[0]?.n), 1);

	// Historical event.metadata.suspension.checkpoint must be stripped
	const rawEv0 = (
		rawStored.events as unknown as Array<Record<string, unknown>>
	)[0];
	const rawEvMeta = rawEv0?.metadata as Record<string, unknown>;
	const rawEvSusp = rawEvMeta?.suspension as Record<string, unknown>;
	assert.equal("checkpoint" in rawEvSusp, false);

	// Hydrate via cold adapter to verify passResolved single-reference coalescing
	const reader = new PlatformMemoryAdapter({
		url: dbUrl,
		tablePrefix: "voltagent_memory",
		journalClient: client,
	});
	t.after(() => reader.close());

	const hydrated = await reader.getWorkflowState(runId);
	assert.ok(hydrated);
	assert.deepEqual(hydrated.input, runInput);
	assert.deepEqual(hydrated.output, unjournaledShared);

	const hydratedCp = (hydrated.metadata as Record<string, unknown>)[
		RESTART_CHECKPOINT_KEY
	] as Record<string, unknown>;
	// Same token hash within one pass resolves to the exact same object reference (===)
	assert.equal(hydrated.output === hydratedCp.stepExecutionState, true);

	const hydratedStepData = hydratedCp.stepData as Record<
		string,
		Record<string, unknown>
	>;
	const hydratedCompletedList = hydratedCp.completedStepsData as Array<
		Record<string, unknown>
	>;
	const hydratedEv0 = (
		hydrated.events as unknown as Array<Record<string, unknown>>
	)[0];
	assert.equal(
		hydratedStepData["step-one"]?.output === hydratedCompletedList[0]?.output,
		true,
	);
	assert.equal(
		hydratedStepData["step-one"]?.output === hydratedEv0?.output,
		true,
	);
});

test("checkpoints: assertBoundedWorkflowState enforces WORKFLOW_STATE_INLINE_MEDIA_FORBIDDEN and WORKFLOW_STATE_BLOAT_FORBIDDEN", () => {
	const baseState = {
		id: "exec-guard",
		workflowId: "wf",
		workflowName: "wf",
		status: "running",
		createdAt: new Date(),
		updatedAt: new Date(),
	} as WorkflowStateEntry;

	const inlineDataUri = `data:image/png;base64,${"A".repeat(5000)}`;
	assert.throws(
		() =>
			assertBoundedWorkflowState("exec-guard", {
				...baseState,
				workflowState: { nested: { preview: inlineDataUri } },
			}),
		/WORKFLOW_STATE_INLINE_MEDIA_FORBIDDEN/,
	);

	assert.throws(
		() =>
			assertBoundedWorkflowState("exec-guard", {
				...baseState,
				workflowState: { rawBytes: new Uint8Array([1, 2, 3]) },
			}),
		/WORKFLOW_STATE_INLINE_MEDIA_FORBIDDEN/,
	);

	assert.throws(
		() =>
			assertBoundedWorkflowState("exec-guard", {
				...baseState,
				suspension: {
					suspendedAt: new Date(),
					suspendData: { media: inlineDataUri },
				} as unknown as WorkflowStateEntry["suspension"],
			}),
		/WORKFLOW_STATE_INLINE_MEDIA_FORBIDDEN/,
	);

	const bloatedText = "x".repeat(MAX_WORKFLOW_STATE_BYTES + 1024);
	assert.throws(
		() =>
			assertBoundedWorkflowState("exec-guard", {
				...baseState,
				workflowState: { huge: bloatedText },
			}),
		/WORKFLOW_STATE_BLOAT_FORBIDDEN/,
	);

	assert.throws(
		() =>
			assertBoundedWorkflowState("exec-guard", {
				...baseState,
				suspension: {
					suspendedAt: new Date(),
					suspendData: { huge: bloatedText },
				} as unknown as WorkflowStateEntry["suspension"],
			}),
		/WORKFLOW_STATE_BLOAT_FORBIDDEN/,
	);
});

test("checkpoints: checkpointSurgery.applyStageEvictionToState and resolveReplayTargetStepId", () => {
	const graph = {
		edges: [
			{ from: "ingest", to: "parallel/left" },
			{ from: "ingest", to: "parallel/right" },
			{ from: "parallel/left", to: "summarize" },
			{ from: "parallel/right", to: "summarize" },
		],
	};
	const nodes = [
		{ id: "ingest" },
		{ id: "parallel/left", branchGroup: "parallel" },
		{ id: "parallel/right", branchGroup: "parallel" },
		{ id: "summarize" },
	];

	const evictedStages = expandTransitiveDownstreamStages(graph, [
		"parallel/right",
	]);
	assert.deepEqual([...evictedStages].sort(), ["parallel/right", "summarize"]);

	const { keysToDeleteFromCompleted, evictedContainerIds } =
		collectEvictedCompletionKeys(evictedStages, nodes);
	assert.equal(evictedContainerIds.has("parallel"), true);
	assert.equal(keysToDeleteFromCompleted.has("parallel"), true);
	assert.equal(keysToDeleteFromCompleted.has("right"), true);
	assert.equal(keysToDeleteFromCompleted.has("parallel/right"), true);
	assert.equal(keysToDeleteFromCompleted.has("summarize"), true);

	const stripped = stripLegacyCompletedOutputs({
		ingest: {
			skipped: false,
			refStepId: "ingest",
			output: { heavyLegacyBlob: [1, 2, 3] },
		},
	});
	assert.deepEqual(stripped, {
		ingest: { skipped: false, refStepId: "ingest" },
	});

	const sourceState: WorkflowStateEntry = {
		id: "exec-1",
		workflowId: "pipe.demo",
		workflowName: "pipe.demo",
		status: "running",
		workflowState: {
			completedStages: {
				ingest: { skipped: false, output: { legacy: true } },
				"parallel/left": { skipped: false, output: { legacyLeft: true } },
				"parallel/right": { skipped: false },
				parallel: { skipped: false },
				summarize: { skipped: false },
			},
			pendingCheckFailures: {
				ingest: { stale: true },
				"parallel/right": { failed: true },
				keepOther: { active: true },
			},
			suspendedChildExecutions: {
				"parallel/right": { childWorkflowId: "w", childExecutionId: "c1" },
			},
			autoResumedStages: {
				ingest: true,
				summarize: true,
			},
		},
		events: [
			{
				id: "e1",
				type: "step-complete",
				name: "ingest",
				from: "ingest",
				stepIndex: 0,
				status: "success",
			},
			{
				id: "e2",
				type: "step-complete",
				name: "parallel",
				from: "parallel",
				stepIndex: 1,
				status: "success",
			},
		] as unknown as WorkflowStateEntry["events"],
		metadata: {
			[RESTART_CHECKPOINT_KEY]: {
				resumeStepIndex: 2,
				workflowState: {
					completedStages: {
						summarize: { skipped: false },
					},
				},
				stepData: {
					ingest: { input: {}, output: { ok: true }, status: "success" },
					parallel: { input: {}, output: { ok: true }, status: "success" },
				},
			},
		},
		createdAt: new Date(),
		updatedAt: new Date(),
	};

	const plan = {
		hydratedCompleted: {
			ingest: { skipped: false },
			"parallel/left": { skipped: false },
		},
		evictedStages,
		evictedContainerIds,
		keysToDeleteFromCompleted,
		hasExplicitStageTarget: false,
	};

	const mutated = checkpointSurgery.applyStageEvictionToState(
		sourceState,
		plan,
	);
	assert.equal(mutated.status, "cancelled");

	const nextWfState = mutated.workflowState as Record<string, unknown>;
	assert.deepEqual(nextWfState.completedStages, {
		ingest: { skipped: false },
		"parallel/left": { skipped: false },
	});
	// Both evicted stages and completed stages are cleaned from stale maps
	assert.deepEqual(nextWfState.pendingCheckFailures, {
		keepOther: { active: true },
	});
	assert.deepEqual(nextWfState.suspendedChildExecutions, {});
	assert.deepEqual(nextWfState.autoResumedStages, {});

	const cpMeta = (mutated.metadata as Record<string, unknown>)[
		RESTART_CHECKPOINT_KEY
	] as Record<string, unknown>;
	assert.deepEqual(cpMeta.workflowState, nextWfState);

	const workflowSteps = [
		{ id: "ingest" },
		{ id: "parallel" },
		{ id: "summarize" },
	];
	const topLevelSteps = [
		{ stepId: "ingest", stageIds: ["ingest"] },
		{
			stepId: "parallel",
			stageIds: ["parallel/left", "parallel/right"],
			containerId: "parallel",
		},
		{ stepId: "summarize", stageIds: ["summarize"] },
	];

	// `ingest` has snapshot + completed; `parallel` has evicted `parallel/right` -> target is `parallel`!
	const targetStepId = checkpointSurgery.resolveReplayTargetStepId(
		mutated,
		workflowSteps,
		topLevelSteps,
		plan,
		"pipe.demo",
	);
	assert.equal(targetStepId, "parallel");

	// Sub-pipeline `::__entry` container target when hasExplicitStageTarget is true
	const subSteps = [
		{ id: "ingest" },
		{ id: "sub::__entry" },
		{ id: "sub/leaf" },
		{ id: "sub::__exit" },
	];
	const subTopLevel = [
		{ stepId: "ingest", stageIds: ["ingest"] },
		{ stepId: "sub::__entry", stageIds: [], containerId: "sub" },
		{ stepId: "sub/leaf", stageIds: ["sub/leaf"], containerId: "sub" },
		{ stepId: "sub::__exit", stageIds: [], containerId: "sub" },
	];
	const stateWithSubSnapshot: WorkflowStateEntry = {
		...mutated,
		metadata: {
			[RESTART_CHECKPOINT_KEY]: {
				stepData: {
					ingest: { input: {}, output: {} },
					"sub::__entry": { input: {}, output: {} },
					"sub/leaf": { input: {}, output: {} },
				},
			},
		},
	};
	const entryTarget = checkpointSurgery.resolveReplayTargetStepId(
		stateWithSubSnapshot,
		subSteps,
		subTopLevel,
		{
			hydratedCompleted: { ingest: { skipped: false } },
			evictedStages: new Set(["sub/leaf"]),
			evictedContainerIds: new Set(["sub"]),
			hasExplicitStageTarget: true,
		},
		"pipe.sub",
	);
	assert.equal(entryTarget, "sub::__entry");
});

test("checkpoints: PlatformWorkflowMemory binds run workflow_execution_id and pruneWorkflowCheckpoints respects retention", async (t) => {
	const dir = tempDir("aqven-wf-mem-");
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const dbUrl = `file:${path.join(dir, "platform.db")}`;
	const client = await createPlatformDb(dbUrl);
	t.after(() => client.close());

	const journal = new Journal(client);
	await journal.registerDefinition({
		hash: "def-wf",
		kind: "probe",
		id: "probe.wf",
		version: "1",
		content: { id: "probe.wf", version: 1 },
	});
	const runId = await journal.startRun({
		probeHash: "def-wf",
		probeId: "probe.wf",
		kind: "smoke",
		datasetRef: "d.json",
		input: { x: 1 },
		resolvedPolicy: { concurrency: "max" } as never,
	});

	const memory = createPlatformWorkflowMemory(client, dbUrl);
	assert.ok(memory instanceof PlatformWorkflowMemory);
	t.after(() => memory.close());

	const oldDate = new Date("2026-01-01T00:00:00.000Z");
	await withScope({ runId }, async () => {
		await memory.setWorkflowState("exec-wf-1", {
			id: "exec-wf-1",
			workflowId: "probe.wf",
			workflowName: "probe.wf",
			status: "completed",
			input: { x: 1 },
			output: { y: 2 },
			createdAt: oldDate,
			updatedAt: oldDate,
		});
	});

	const runRow = await client.execute({
		sql: "SELECT workflow_execution_id FROM runs WHERE run_id = ?",
		args: [runId],
	});
	assert.equal(runRow.rows[0]?.workflow_execution_id, "exec-wf-1");

	const inspection = await inspectDurableReplayState(client, "exec-wf-1");
	assert.equal(inspection.replayable, true);
	assert.equal(inspection.persistedStatus, "completed");

	assert.equal(
		resolveCheckpointRetentionDays(undefined, undefined),
		DEFAULT_CHECKPOINT_RETENTION_DAYS,
	);
	assert.equal(resolveCheckpointRetentionDays("14d", 7), 14);

	// While run is still 'running', retention protects it as non_terminal
	const activePlan = await pruneWorkflowCheckpoints(client, {
		olderThanDays: 7,
		dryRun: true,
		now: new Date("2026-02-01T00:00:00.000Z"),
	});
	assert.equal(activePlan.candidates, 0);
	assert.equal(activePlan.protected.non_terminal, 1);

	// Once terminal and older than cutoff, prune deletes it
	await client.execute({
		sql: "UPDATE runs SET status = 'done', started_at = ?, finished_at = ? WHERE run_id = ?",
		args: [oldDate.toISOString(), oldDate.toISOString(), runId],
	});
	await client.execute({
		sql: "UPDATE voltagent_memory_workflow_states SET updated_at = ? WHERE id = 'exec-wf-1'",
		args: [oldDate.toISOString()],
	});

	const pruned = await pruneWorkflowCheckpoints(client, {
		olderThanDays: 7,
		dryRun: false,
		now: new Date("2026-02-01T00:00:00.000Z"),
	});
	assert.equal(pruned.deleted, 1);
});

test("checkpoints: barrel index exports 100% of legacy checkpoint-dedup, workflow-memory, and checkpoint-retention runtime symbols plus state-surgery", async () => {
	const [legacyDedup, legacyMemory, legacyRetention, barrel] =
		await Promise.all([
			import("../checkpoint-dedup"),
			import("../workflow-memory"),
			import("../checkpoint-retention"),
			import("./index"),
		]);
	const barrelKeys = new Set(Object.keys(barrel));
	for (const mod of [legacyDedup, legacyMemory, legacyRetention]) {
		for (const key of Object.keys(mod)) {
			assert.equal(
				barrelKeys.has(key),
				true,
				`Missing legacy symbol "${key}" in checkpoints/index.ts`,
			);
		}
	}
	for (const required of [
		"CheckpointDedupStorage",
		"createPlatformWorkflowMemory",
		"checkpointSurgery",
		"stripLegacyCompletedOutputs",
		"applyStageEvictionToState",
		"resolveReplayTargetStepId",
		"hasHistoricalSnapshot",
		"expandTransitiveDownstreamStages",
	]) {
		assert.equal(
			barrelKeys.has(required),
			true,
			`Missing required symbol "${required}" in checkpoints/index.ts`,
		);
	}
});
