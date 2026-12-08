import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { stableStringify } from "@aqven/core";
import { createPlatformDb } from "@aqven/db";
import { Journal } from "@aqven/journal";
import type { Client } from "@libsql/client";
import type { WorkflowStateEntry } from "@voltagent/core";
import { LibSQLMemoryAdapter } from "@voltagent/libsql";
import {
	CHECKPOINT_PAYLOADS_TABLE,
	PlatformMemoryAdapter,
	RESTART_CHECKPOINT_KEY,
} from "./checkpoint-dedup";

function tempDbUrl(): string {
	const dir = mkdtempSync(path.join(tmpdir(), "checkpoint-dedup-"));
	return `file:${path.join(dir, "test.db")}`;
}

function big(seed: string, kb = 8): Record<string, unknown> {
	return { seed, blob: `${seed}-`.repeat(kb * 128) };
}

async function seedRun(
	client: Client,
	input: unknown,
): Promise<{ journal: Journal; runId: string }> {
	const journal = new Journal(client);
	await journal.registerDefinition({
		hash: "dedup-hash",
		kind: "probe",
		id: "test.checkpoint-dedup",
		version: "1",
		content: { id: "test.checkpoint-dedup", version: 1 },
	});
	const runId = await journal.startRun({
		probeHash: "dedup-hash",
		probeId: "test.checkpoint-dedup",
		kind: "smoke",
		datasetRef: "d",
		input,
		resolvedPolicy: { concurrency: "max" } as never,
	});
	return { journal, runId };
}

async function seedStep(
	journal: Journal,
	runId: string,
	stepId: string,
	input: unknown,
	output: unknown,
): Promise<string> {
	const rowId = await journal.startStep({
		runId,
		stepId,
		stepType: "func",
		input,
	});
	await journal.finishStep(rowId, "success", { output });
	return rowId;
}

interface StepFixture {
	id: string;
	input: Record<string, unknown>;
	output: Record<string, unknown>;
}

/** Mirrors the core 2.11.1 checkpoint shape: events + restart checkpoint
 * duplicate every step's I/O (the duplication the dedup must eliminate). */
function makeState(
	executionId: string,
	input: unknown,
	steps: StepFixture[],
	status: WorkflowStateEntry["status"] = "running",
): WorkflowStateEntry {
	const stepData: Record<string, unknown> = {};
	const completedStepsData: unknown[] = [];
	const events: unknown[] = [
		{
			id: `ev-start-${executionId}`,
			type: "workflow-start",
			name: "dedup",
			from: "dedup",
			input,
			status: "running",
		},
	];
	steps.forEach((step, index) => {
		stepData[step.id] = {
			input: step.input,
			output: step.output,
			status: "success",
			error: null,
		};
		completedStepsData.push({
			stepId: step.id,
			stepName: step.id,
			stepIndex: index,
			output: step.output,
			status: "success",
		});
		events.push({
			id: `ev-${executionId}-${step.id}`,
			type: "step-complete",
			name: step.id,
			from: step.id,
			input: step.input,
			output: step.output,
			status: "success",
		});
	});
	const last = steps[steps.length - 1];
	if (status === "completed") {
		events.push({
			id: `ev-complete-${executionId}`,
			type: "workflow-complete",
			name: "dedup",
			from: "dedup",
			output: last?.output,
			status: "success",
		});
	}
	return {
		id: executionId,
		workflowId: "test.checkpoint-dedup",
		workflowName: "dedup",
		status,
		input,
		context: [],
		workflowState: {},
		events: events as WorkflowStateEntry["events"],
		output: status === "completed" ? last?.output : undefined,
		metadata: {
			[RESTART_CHECKPOINT_KEY]: {
				resumeStepIndex: steps.length,
				lastCompletedStepIndex: steps.length - 1,
				stepExecutionState: last?.output,
				completedStepsData,
				workflowState: {},
				stepData,
				usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
				eventSequence: events.length,
				checkpointedAt: new Date("2026-11-25T00:00:00.000Z"),
			},
		},
		createdAt: new Date("2026-11-25T00:00:00.000Z"),
		updatedAt: new Date("2026-11-25T00:00:00.000Z"),
	};
}

/** The fidelity contract is the LEGACY adapter's read of the same state:
 * safeStringify + JSON.parse payloads, Date createdAt/updatedAt, null
 * userId/conversationId. Compare against a real raw-adapter round-trip. */
async function legacyRead(
	state: WorkflowStateEntry,
): Promise<WorkflowStateEntry> {
	const adapter = new LibSQLMemoryAdapter({ url: tempDbUrl() });
	await adapter.setWorkflowState(state.id, state);
	const read = await adapter.getWorkflowState(state.id);
	assert.ok(read);
	return read;
}

async function assertFidelity(
	actual: WorkflowStateEntry | null,
	expected: WorkflowStateEntry,
): Promise<void> {
	assert.ok(actual);
	// updateWorkflowState stamps updatedAt=now; align it before comparing.
	const legacy = await legacyRead({ ...expected, updatedAt: actual.updatedAt });
	assert.deepEqual(actual, legacy);
	assert.equal(stableStringify(actual), stableStringify(legacy));
}

async function rowBytes(client: Client, id: string): Promise<number> {
	const row = await client.execute({
		sql: `SELECT COALESCE(SUM(LENGTH(CAST(value AS BLOB))), 0) AS bytes
		      FROM (
		        SELECT input AS value FROM voltagent_memory_workflow_states WHERE id = ?
		        UNION ALL SELECT context FROM voltagent_memory_workflow_states WHERE id = ?
		        UNION ALL SELECT workflow_state FROM voltagent_memory_workflow_states WHERE id = ?
		        UNION ALL SELECT suspension FROM voltagent_memory_workflow_states WHERE id = ?
		        UNION ALL SELECT events FROM voltagent_memory_workflow_states WHERE id = ?
		        UNION ALL SELECT output FROM voltagent_memory_workflow_states WHERE id = ?
		        UNION ALL SELECT metadata FROM voltagent_memory_workflow_states WHERE id = ?
		      )`,
		args: [id, id, id, id, id, id, id],
	});
	return Number(row.rows[0]?.bytes ?? 0);
}

function tokensIn(value: unknown): Record<string, unknown>[] {
	const found: Record<string, unknown>[] = [];
	const walk = (node: unknown): void => {
		if (Array.isArray(node)) {
			for (const item of node) walk(item);
			return;
		}
		if (node !== null && typeof node === "object") {
			const record = node as Record<string, unknown>;
			if (record.$cp === 2) found.push(record);
			for (const item of Object.values(record)) walk(item);
		}
	};
	walk(value);
	return found;
}

test("compact checkpoint references journal I/O and reconstructs byte-identical state", async () => {
	const dbUrl = tempDbUrl();
	const client = await createPlatformDb(dbUrl);
	const input = big("input");
	const { journal, runId } = await seedRun(client, input);
	const steps: StepFixture[] = ["a", "b", "c"].map((id) => ({
		id,
		input: big(`${id}-in`),
		output: big(`${id}-out`),
	}));
	for (const step of steps) {
		await seedStep(journal, runId, step.id, step.input, step.output);
	}
	const state = makeState(runId, input, steps, "completed");

	const writer = new PlatformMemoryAdapter({
		url: dbUrl,
		journalClient: client,
	});
	await writer.setWorkflowState(runId, state);

	// The stored row must be compact: tokens instead of duplicated payloads.
	const raw = await client.execute({
		sql: "SELECT metadata, events FROM voltagent_memory_workflow_states WHERE id = ?",
		args: [runId],
	});
	const storedMeta = JSON.parse(String(raw.rows[0]?.metadata));
	const storedEvents = JSON.parse(String(raw.rows[0]?.events));
	const metaTokens = tokensIn(storedMeta);
	assert.ok(metaTokens.length >= steps.length * 2, "stepData I/O tokenized");
	assert.ok(
		metaTokens.some((token) => token.t === "j"),
		"journal references used for journaled step I/O",
	);
	const eventTokens = tokensIn(storedEvents);
	assert.ok(eventTokens.length > 0, "event I/O tokenized");
	assert.ok(
		eventTokens.some((token) => token.t === "j" && token.k === "ri"),
		"workflow input references run_inputs, not a re-stored copy",
	);
	const compactBytes = await rowBytes(client, runId);
	const legacyBytes = JSON.stringify(state).length;
	assert.ok(
		compactBytes < legacyBytes * 0.05,
		`compact row ${compactBytes}B should be <5% of legacy ${legacyBytes}B`,
	);

	// A NEW adapter instance (cold caches, separate connection) reconstructs.
	const readerClient = await createPlatformDb(dbUrl);
	try {
		const reader = new PlatformMemoryAdapter({
			url: dbUrl,
			journalClient: readerClient,
		});
		const restored = await reader.getWorkflowState(runId);
		await assertFidelity(restored, state);
	} finally {
		readerClient.close();
		client.close();
	}
});

test("payloads absent from the journal are stored once, content-addressed", async () => {
	const dbUrl = tempDbUrl();
	const client = await createPlatformDb(dbUrl);
	const input = { small: true };
	const { journal, runId } = await seedRun(client, input);
	// foreach-style aggregate: item rows exist, the aggregate itself does not.
	const items = [big("item-0"), big("item-1")];
	for (const [index, item] of items.entries()) {
		await seedStep(journal, runId, `loop[${index}]`, item, {
			itemKey: String(index),
			status: "ok",
			output: item,
		});
	}
	const aggregate = items.map((item, index) => ({
		itemKey: String(index),
		status: "ok",
		output: item,
	}));
	const steps: StepFixture[] = [
		{ id: "loop", input: big("loop-in"), output: aggregate as never },
	];
	const state = makeState(runId, input, steps);
	const adapter = new PlatformMemoryAdapter({
		url: dbUrl,
		journalClient: client,
	});
	await adapter.setWorkflowState(runId, state);
	// Rewrite with one more step: the aggregate payload must NOT be duplicated.
	const grown = makeState(runId, input, [
		...steps,
		{ id: "after", input: aggregate as never, output: big("after-out") },
	]);
	await adapter.updateWorkflowState(runId, {
		events: grown.events,
		metadata: grown.metadata,
	});
	const count = await client.execute(
		`SELECT COUNT(*) AS n FROM ${CHECKPOINT_PAYLOADS_TABLE}`,
	);
	const hashes = await client.execute(
		`SELECT hash, COUNT(*) AS n FROM ${CHECKPOINT_PAYLOADS_TABLE} GROUP BY hash HAVING n > 1`,
	);
	assert.equal(hashes.rows.length, 0, "one row per unique hash");
	assert.ok(Number(count.rows[0]?.n) >= 1);
	const restored = await adapter.getWorkflowState(runId);
	await assertFidelity(restored, grown);
	client.close();
});

test("truncated journal payloads resolve through the external step-io file", async () => {
	const dbUrl = tempDbUrl();
	const dir = mkdtempSync(path.join(tmpdir(), "checkpoint-dedup-io-"));
	const previousCwd = process.cwd();
	const client = await createPlatformDb(dbUrl);
	try {
		process.chdir(dir);
		const journal = new Journal(client, {
			stepIoWriter: async ({ runId, stepRowId, kind, payloadJson }) => {
				const rel = `${runId}.steps/${stepRowId}.${kind}.json`;
				const target = path.resolve(
					".aqven",
					"runs",
					"test.checkpoint-dedup",
					rel,
				);
				mkdirSync(path.dirname(target), { recursive: true });
				writeFileSync(target, payloadJson, "utf8");
				return rel;
			},
		});
		const input = { small: true };
		await journal.registerDefinition({
			hash: "dedup-hash",
			kind: "probe",
			id: "test.checkpoint-dedup",
			version: "1",
			content: { id: "test.checkpoint-dedup", version: 1 },
		});
		const runId = await journal.startRun({
			probeHash: "dedup-hash",
			probeId: "test.checkpoint-dedup",
			kind: "smoke",
			datasetRef: "d",
			input,
			resolvedPolicy: { concurrency: "max" } as never,
		});
		const output = big("huge", 400); // > 256 KB cap → marker + file
		const stepInput = big("huge-in", 400);
		const rowId = await journal.startStep({
			runId,
			stepId: "huge",
			stepType: "func",
			input: stepInput,
		});
		await journal.finishStep(rowId, "success", { output });
		const state = makeState(runId, input, [
			{ id: "huge", input: stepInput, output },
		]);
		const adapter = new PlatformMemoryAdapter({
			url: dbUrl,
			journalClient: client,
		});
		await adapter.setWorkflowState(runId, state);
		const raw = await client.execute({
			sql: "SELECT metadata FROM voltagent_memory_workflow_states WHERE id = ?",
			args: [runId],
		});
		const tokens = tokensIn(JSON.parse(String(raw.rows[0]?.metadata)));
		assert.ok(
			tokens.some((token) => token.t === "j" && token.r === rowId),
			"large journaled payload referenced, not re-stored",
		);
		// Cold reader (the resume case): resolution must follow the external
		// file, not the writer's cache or the truncated head.
		const fidelityClient = await createPlatformDb(dbUrl);
		try {
			const coldReader = new PlatformMemoryAdapter({
				url: dbUrl,
				journalClient: fidelityClient,
			});
			await assertFidelity(await coldReader.getWorkflowState(runId), state);
		} finally {
			fidelityClient.close();
		}
		// Deleting the external body must fail loudly — proves resolution
		// reads the file, not the truncated head.
		rmSync(path.resolve(".aqven", "runs", "test.checkpoint-dedup"), {
			recursive: true,
			force: true,
		});
		const coldClient = await createPlatformDb(dbUrl);
		try {
			const cold = new PlatformMemoryAdapter({
				url: dbUrl,
				journalClient: coldClient,
			});
			await assert.rejects(
				cold.getWorkflowState(runId),
				/hash mismatch|missing/,
			);
		} finally {
			coldClient.close();
		}
	} finally {
		process.chdir(previousCwd);
		client.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("legacy full-format rows remain readable unchanged (backward compat)", async () => {
	const dbUrl = tempDbUrl();
	const client = await createPlatformDb(dbUrl);
	const input = big("legacy-input");
	const { journal, runId } = await seedRun(client, input);
	const steps: StepFixture[] = [
		{ id: "a", input: big("legacy-a-in"), output: big("legacy-a-out") },
	];
	for (const step of steps) {
		await seedStep(journal, runId, step.id, step.input, step.output);
	}
	const state = makeState(runId, input, steps, "completed");
	const legacy = new LibSQLMemoryAdapter({ url: dbUrl });
	await legacy.setWorkflowState(runId, state);
	const platform = new PlatformMemoryAdapter({
		url: dbUrl,
		journalClient: client,
	});
	const restored = await platform.getWorkflowState(runId);
	await assertFidelity(restored, state);
	const payloads = await client.execute(
		`SELECT COUNT(*) AS n FROM ${CHECKPOINT_PAYLOADS_TABLE}`,
	);
	assert.equal(Number(payloads.rows[0]?.n), 0, "legacy read stores nothing");
	client.close();
});

test("updateWorkflowState merges compact fields without re-reading payloads", async () => {
	const dbUrl = tempDbUrl();
	const client = await createPlatformDb(dbUrl);
	const input = big("merge-input");
	const { journal, runId } = await seedRun(client, input);
	const stepA: StepFixture = {
		id: "a",
		input: big("merge-a-in"),
		output: big("merge-a-out"),
	};
	await seedStep(journal, runId, "a", stepA.input, stepA.output);
	const running = makeState(runId, input, [stepA]);
	const adapter = new PlatformMemoryAdapter({
		url: dbUrl,
		journalClient: client,
	});
	await adapter.setWorkflowState(runId, running);

	const stepB: StepFixture = {
		id: "b",
		input: stepA.output,
		output: big("merge-b-out"),
	};
	await seedStep(journal, runId, "b", stepB.input, stepB.output);
	const completed = makeState(runId, input, [stepA, stepB], "completed");
	// Core's completion update: whole-field replacement, input untouched.
	await adapter.updateWorkflowState(runId, {
		status: "completed",
		events: completed.events,
		output: completed.output,
		metadata: completed.metadata,
	});
	const restored = await adapter.getWorkflowState(runId);
	await assertFidelity(restored, completed);
	client.close();
});

test("a corrupted journal reference or payload store fails loudly, never silently", async () => {
	const dbUrl = tempDbUrl();
	const client = await createPlatformDb(dbUrl);
	const input = { small: true };
	const { journal, runId } = await seedRun(client, input);
	const step: StepFixture = {
		id: "a",
		input: big("tamper-in"),
		output: big("tamper-out"),
	};
	const rowId = await seedStep(journal, runId, "a", step.input, step.output);
	// Non-journaled payload → store token.
	const extra: StepFixture = {
		id: "raw",
		input: big("raw-in"),
		output: big("raw-out"),
	};
	const state = makeState(runId, input, [step, extra]);
	const adapter = new PlatformMemoryAdapter({
		url: dbUrl,
		journalClient: client,
	});
	await adapter.setWorkflowState(runId, state);

	// Cold readers: the writer's cache holds what IT wrote; verification must
	// catch external corruption on any fresh process (the resume case).
	const cold = async () => {
		const coldClient = await createPlatformDb(dbUrl);
		const reader = new PlatformMemoryAdapter({
			url: dbUrl,
			journalClient: coldClient,
		});
		return { reader, close: () => coldClient.close() };
	};
	await client.execute({
		sql: "UPDATE steps SET output_json = ? WHERE step_row_id = ?",
		args: [JSON.stringify({ tampered: true }), rowId],
	});
	const first = await cold();
	await assert.rejects(first.reader.getWorkflowState(runId), /hash mismatch/);
	first.close();
	await client.execute({
		sql: "UPDATE steps SET output_json = ? WHERE step_row_id = ?",
		args: [stableStringify(step.output), rowId],
	});
	await client.execute(
		`UPDATE ${CHECKPOINT_PAYLOADS_TABLE} SET payload = '{"tampered":true}'`,
	);
	const second = await cold();
	await assert.rejects(second.reader.getWorkflowState(runId), /hash mismatch/);
	second.close();
	await client.execute(`DELETE FROM ${CHECKPOINT_PAYLOADS_TABLE}`);
	const third = await cold();
	await assert.rejects(third.reader.getWorkflowState(runId), /missing/);
	third.close();
	client.close();
});

test("small payloads stay inline; per-step rewrite stays small as steps grow", async () => {
	const dbUrl = tempDbUrl();
	const client = await createPlatformDb(dbUrl);
	const input = { value: 1 };
	const { journal, runId } = await seedRun(client, input);
	const adapter = new PlatformMemoryAdapter({
		url: dbUrl,
		journalClient: client,
	});
	const small = makeState(runId, input, [
		{ id: "tiny", input: { value: 1 }, output: { value: 2 } },
	]);
	await adapter.setWorkflowState(runId, small);
	const rawSmall = await client.execute({
		sql: "SELECT metadata FROM voltagent_memory_workflow_states WHERE id = ?",
		args: [runId],
	});
	assert.equal(
		tokensIn(JSON.parse(String(rawSmall.rows[0]?.metadata))).length,
		0,
	);
	await assertFidelity(await adapter.getWorkflowState(runId), small);

	// 20 steps × ~50 KB: the legacy row would be megabytes and rewritten in
	// full every step; the compact row must stay token-sized.
	const steps: StepFixture[] = [];
	for (let index = 0; index < 20; index += 1) {
		const step: StepFixture = {
			id: `s${index}`,
			input: big(`s${index}-in`, 50),
			output: big(`s${index}-out`, 50),
		};
		await seedStep(journal, runId, step.id, step.input, step.output);
		steps.push(step);
		const checkpoint = makeState(runId, input, steps);
		await adapter.updateWorkflowState(runId, {
			events: checkpoint.events,
			metadata: checkpoint.metadata,
		});
	}
	const compactBytes = await rowBytes(client, runId);
	const legacyBytes = JSON.stringify(makeState(runId, input, steps)).length;
	assert.ok(legacyBytes > 2_000_000, `legacy shape ${legacyBytes}B`);
	assert.ok(
		compactBytes < 64_000,
		`compact row ${compactBytes}B must stay token-sized`,
	);
	const restored = await adapter.getWorkflowState(runId);
	await assertFidelity(restored, makeState(runId, input, steps));
	client.close();
});

test("RC3 & RC6: write path avoids eager resolveCache/inlineJson bloat, getExecutionStatus skips hydration, and releaseExecution drops per-run caches", async () => {
	const dbUrl = tempDbUrl();
	const client = await createPlatformDb(dbUrl);
	const input = big("rc3-input", 12);
	const { journal, runId } = await seedRun(client, input);
	const stepOut = big("rc3-step-out", 16);
	const stepIn = big("rc3-step-in", 16);
	await seedStep(journal, runId, "s1", stepIn, stepOut);
	const running = makeState(
		runId,
		input,
		[{ id: "s1", input: stepIn, output: stepOut }],
		"running",
	);
	const adapter = new PlatformMemoryAdapter({
		url: dbUrl,
		journalClient: client,
	});
	await adapter.setWorkflowState(runId, running);

	const internals = adapter as unknown as {
		runs: Map<string, unknown>;
		hashCache: WeakMap<object, { hash: string; inlineJson?: string }>;
		resolveCache: Map<string, unknown>;
	};
	assert.equal(
		internals.resolveCache.size,
		0,
		"forward checkpoint writes must not populate resolveCache",
	);
	assert.equal(
		internals.hashCache.get(stepOut)?.inlineJson,
		undefined,
		"large snapshot objects must not pin serialized JSON in hashCache",
	);
	assert.equal(await adapter.getExecutionStatus(runId), "running");
	assert.equal(await adapter.getExecutionStatus("missing-exec-id"), null);

	// Corrupt underlying payload rows to prove getExecutionStatus never hydrates tokens.
	await client.execute({
		sql: "UPDATE steps SET output_json = ? WHERE run_id = ?",
		args: ['{"corrupted":true}', runId],
	});
	await adapter.updateWorkflowState(runId, { status: "completed" });
	assert.equal(
		await adapter.getExecutionStatus(runId, { requireInput: true }),
		"completed",
		"getExecutionStatus reads raw status + input presence without hydrating corrupted step tokens",
	);
	assert.equal(internals.resolveCache.size, 0);

	assert.equal(internals.runs.has(runId), true);
	adapter.releaseExecution(runId);
	assert.equal(internals.runs.has(runId), false);
	client.close();
});

test("multi-wave suspended checkpoints compact suspension, event.metadata.suspension, and workflowState.completedStages + shrink oversized legacy rows", async () => {
	const dbUrl = tempDbUrl();
	const client = await createPlatformDb(dbUrl);
	const input = big("wave-input", 48);
	const { journal, runId } = await seedRun(client, input);

	const step1: StepFixture = {
		id: "site.collect",
		input: big("collect-in", 48),
		output: big("collect-out", 64),
	};
	const step2: StepFixture = {
		id: "zone.extract-batched",
		input: step1.output,
		output: big("extract-out", 48),
	};
	const step3: StepFixture = {
		id: "zone.prepare",
		input: step2.output,
		output: big("prepare-out", 48),
	};
	for (const s of [step1, step2, step3]) {
		await seedStep(journal, runId, s.id, s.input, s.output);
	}

	const base = makeState(runId, input, [step1, step2, step3], "suspended");
	const completedStages = {
		"site.collect": { skipped: false, output: step1.output },
		"zone.extract-batched": { skipped: false, output: step2.output },
		"zone.prepare": { skipped: false, output: step3.output },
	};
	const checkpointSnapshot = {
		...(base.metadata?.[RESTART_CHECKPOINT_KEY] as Record<string, unknown>),
		workflowState: { completedStages },
	};
	const suspensionMetadata = {
		suspendedAt: "2026-12-08T10:00:00.000Z",
		reason: "waiting_batch",
		stepIndex: 2,
		lastEventSequence: 5,
		checkpoint: checkpointSnapshot,
		suspendData: {
			reasonCode: "waiting_batch",
			stageId: "zone.prepare",
			waveIndex: 2,
			largeContext: big("suspend-ctx", 16),
		},
	};
	const suspendedEvents = [
		...(base.events ?? []),
		{
			id: `ev-susp-1-${runId}`,
			type: "workflow-suspended",
			name: "zone.extract-batched",
			from: "zone.extract-batched",
			input: step1.output,
			status: "suspended",
			timestamp: "2026-12-08T09:50:00.000Z",
			stepIndex: 1,
			metadata: {
				reason: "waiting_batch",
				suspendData: suspensionMetadata.suspendData,
				suspension: suspensionMetadata,
			},
		},
		{
			id: `ev-susp-2-${runId}`,
			type: "workflow-suspended",
			name: "zone.prepare",
			from: "zone.prepare",
			input: step2.output,
			status: "suspended",
			timestamp: "2026-12-08T10:00:00.000Z",
			stepIndex: 2,
			metadata: {
				reason: "waiting_batch",
				suspendData: suspensionMetadata.suspendData,
				suspension: suspensionMetadata,
			},
		},
	];
	const suspendedState: WorkflowStateEntry = {
		...base,
		workflowState: { completedStages },
		suspension:
			suspensionMetadata as unknown as WorkflowStateEntry["suspension"],
		events: suspendedEvents as unknown as WorkflowStateEntry["events"],
		metadata: {
			[RESTART_CHECKPOINT_KEY]: checkpointSnapshot,
		},
	};

	// 1. Write via raw legacy adapter to simulate an oversized pre-fix row (>1 MB),
	//    then prove compactExecutionStateIfOversized shrinks it <24 KB with 100% fidelity!
	const legacy = new LibSQLMemoryAdapter({ url: dbUrl });
	await legacy.setWorkflowState(runId, suspendedState);
	const rawOversizedBytes = await rowBytes(client, runId);
	assert.ok(
		rawOversizedBytes > 1_000_000,
		`expected uncompacted multi-wave row >1MB, got ${rawOversizedBytes}B`,
	);

	const adapter = new PlatformMemoryAdapter({
		url: dbUrl,
		journalClient: client,
	});
	const shrunk = await adapter.compactExecutionStateIfOversized(runId, 64_000);
	assert.equal(shrunk, true);
	const shrunkBytes = await rowBytes(client, runId);
	assert.ok(
		shrunkBytes < 24_000,
		`expected compacted multi-wave row <24KB, got ${shrunkBytes}B`,
	);
	assert.equal(
		await adapter.compactExecutionStateIfOversized(runId, 64_000),
		false,
		"already-compact row is skipped without re-hydrating",
	);

	const coldClient = await createPlatformDb(dbUrl);
	try {
		const coldReader = new PlatformMemoryAdapter({
			url: dbUrl,
			journalClient: coldClient,
		});
		const restored = await coldReader.getWorkflowState(runId);
		const { checkpoint: _prunedEventCp, ...expectedEventSusp } =
			suspensionMetadata;
		const expectedPrunedEvents = suspendedEvents.map((ev) => {
			const meta = (ev as { metadata?: Record<string, unknown> }).metadata;
			if (!meta || !("suspension" in meta)) return ev;
			return {
				...ev,
				metadata: {
					...meta,
					suspension: expectedEventSusp,
				},
			};
		});
		await assertFidelity(restored, {
			...suspendedState,
			events: expectedPrunedEvents as unknown as WorkflowStateEntry["events"],
		});
		const lastRestoredEvent = restored?.events?.[
			restored.events.length - 1
		] as unknown as {
			metadata?: { suspension?: Record<string, unknown> };
		};
		assert.equal(
			lastRestoredEvent?.metadata?.suspension?.checkpoint,
			undefined,
			"historical event.metadata.suspension.checkpoint is pruned while top-level state.suspension.checkpoint stays intact",
		);
		const wfOut = (
			restored?.workflowState as Record<
				string,
				Record<string, { output?: unknown }>
			>
		)?.completedStages?.["site.collect"]?.output;
		const suspOut = (
			(restored?.suspension as unknown as Record<string, unknown>)
				?.checkpoint as Record<
				string,
				Record<string, Record<string, { output?: unknown }>>
			>
		)?.workflowState?.completedStages?.["site.collect"]?.output;
		assert.ok(wfOut !== undefined);
		assert.strictEqual(
			wfOut,
			suspOut,
			"repeated token occurrences across workflowState and suspension share one resolved JS object reference instead of duplicating N copies in V8 heap",
		);

		// Deterministic runtime guards reject inline base64 data URIs and >512 KB bloat in workflowState
		await assert.rejects(
			coldReader.setWorkflowState("bad-inline-media", {
				...base,
				id: "bad-inline-media",
				workflowState: {
					preview: `data:image/png;base64,${"A".repeat(6000)}`,
				},
			}),
			/WORKFLOW_STATE_INLINE_MEDIA_FORBIDDEN/,
		);
		await assert.rejects(
			coldReader.setWorkflowState("bad-oversized-state", {
				...base,
				id: "bad-oversized-state",
				workflowState: {
					hugeDump: "x".repeat(600 * 1024),
				},
			}),
			/WORKFLOW_STATE_BLOAT_FORBIDDEN/,
		);
		await coldReader.close();
	} finally {
		coldClient.close();
		await adapter.close();
		client.close();
	}
});
