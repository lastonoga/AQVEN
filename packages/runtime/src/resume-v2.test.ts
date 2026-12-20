import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { createPlatformDb } from "@aqven/db";
import {
	defineAgent,
	defineInference,
	definePrompt,
	defineWorkflow,
	successfulOutputs,
} from "@aqven/patterns";
import { type Client, createClient } from "@libsql/client";
import { Memory, createWorkflowChain } from "@voltagent/core";
import { z } from "zod";
import { PlatformMemoryAdapter } from "./checkpoint-dedup";
import { coverage, defineProbe, errorRate } from "./index";
import { type ProbeDefinition, createProbeRuntime } from "./runtime";
import { createMockModel } from "./selftest/mock-model";
import { makeCrashProbe } from "./test-support/runtime-crash-child";

function tempDbUrl(): string {
	const dir = mkdtempSync(path.join(tmpdir(), "platform-resume-v2-"));
	return `file:${path.join(dir, "test.db")}`;
}

function linearProbe(calls: string[] = []): ProbeDefinition {
	return {
		id: "test.resume-v2-linear",
		version: 1,
		build: () =>
			createWorkflowChain({
				id: "test.resume-v2-linear",
				name: "Durable linear probe",
				input: z.object({ value: z.number() }),
				result: z.any(),
			})
				.andThen({
					id: "a",
					execute: async ({ data }) => {
						calls.push("a");
						return { value: data.value + 1 };
					},
				})
				.andThen({
					id: "b",
					execute: async ({ data }) => {
						calls.push("b");
						return { value: data.value * 2 };
					},
				})
				.andThen({
					id: "c",
					execute: async ({ data }) => {
						calls.push("c");
						return { value: data.value + 3 };
					},
				}) as never,
	};
}

test("durable foundation: a normal run persists replayable workflow state and run lineage", async () => {
	const dbUrl = tempDbUrl();
	const runtime = await createProbeRuntime({ dbUrl });
	const summary = await runtime.runProbe(linearProbe(), {
		datasetRef: "d",
		input: { value: 2 },
		kind: "smoke",
	});
	assert.equal(summary.status, "done", summary.error);
	assert.equal(summary.runId.length > 0, true);
	await runtime.close();

	const client = await createPlatformDb(dbUrl);
	try {
		const run = await client.execute({
			sql: "SELECT workflow_execution_id, resumed_from, replay_from_step FROM runs WHERE run_id = ?",
			args: [summary.runId],
		});
		assert.equal(run.rows[0]?.workflow_execution_id, summary.runId);
		assert.equal(run.rows[0]?.resumed_from, null);
		assert.equal(run.rows[0]?.replay_from_step, null);
	} finally {
		client.close();
	}

	// A new Memory instance proves that replay state is not process-local.
	const readClient = await createPlatformDb(dbUrl);
	try {
		const memory = workflowMemoryFor(dbUrl, readClient);
		const state = await memory.getWorkflowState(summary.runId);
		assert.equal(state?.status, "completed");
		assert.deepEqual(state?.input, { value: 2 });
		assert.deepEqual(state?.output, { value: 9 });
		assert.deepEqual(
			state?.events
				?.filter((event) => event.type === "step-complete")
				.map((event) => event.name),
			["a", "b", "c"],
		);
	} finally {
		readClient.close();
	}
});

test("durable foundation: close removes this runtime's VoltAgent process listeners", async () => {
	const events = ["SIGINT", "SIGTERM", "unhandledRejection"] as const;
	const baseline = new Map(
		events.map((event) => [event, process.listenerCount(event)]),
	);
	const dbUrl = tempDbUrl();
	for (let index = 0; index < 12; index += 1) {
		const runtime = await createProbeRuntime({ dbUrl });
		await runtime.close();
	}
	for (const event of events) {
		assert.equal(process.listenerCount(event), baseline.get(event), event);
	}
});

test("durable foundation: an existing runs table gains lineage columns idempotently", async () => {
	const dbUrl = tempDbUrl();
	const oldClient = createClient({ url: dbUrl });
	await oldClient.execute(`
		CREATE TABLE runs (
			run_id TEXT PRIMARY KEY,
			probe_hash TEXT NOT NULL,
			probe_id TEXT NOT NULL,
			kind TEXT NOT NULL,
			status TEXT NOT NULL,
			dataset_ref TEXT NOT NULL,
			input_hash TEXT NOT NULL,
			matrix_id TEXT,
			variant_json TEXT,
			model_requested TEXT,
			resolved_policy_json TEXT NOT NULL,
			stats_json TEXT,
			error TEXT,
			git_sha TEXT,
			started_at TEXT NOT NULL,
			finished_at TEXT
		)
	`);
	oldClient.close();

	const client = await createPlatformDb(dbUrl);
	try {
		const columns = await client.execute("PRAGMA table_info(runs)");
		const names = new Set(columns.rows.map((row) => String(row.name)));
		assert.equal(names.has("workflow_execution_id"), true);
		assert.equal(names.has("resumed_from"), true);
		assert.equal(names.has("replay_from_step"), true);
		assert.equal(names.has("restart_claim_pid"), true);
		assert.equal(names.has("restart_claimed_at"), true);
		assert.equal(names.has("restart_claim_token"), true);
		const indexes = await client.execute("PRAGMA index_list(runs)");
		assert.equal(
			indexes.rows.some(
				(row) =>
					row.name === "idx_runs_workflow_execution" &&
					Number(row.unique) === 1,
			),
			true,
		);
	} finally {
		client.close();
	}

	// A second open runs every micro-migration again and must not fail.
	const reopened = await createPlatformDb(dbUrl);
	reopened.close();
});

test("resumeProbe replays from a top-level step through the common finalize path", async () => {
	const dbUrl = tempDbUrl();
	const calls: string[] = [];
	const probe: ProbeDefinition = {
		...linearProbe(calls),
		evaluate: async ({ journal, runId, result }) => {
			await journal.setMetric(runId, "final_value", result);
			await journal.addCheck(runId, "has_result", "passed", result);
		},
	};
	const runtime1 = await createProbeRuntime({ dbUrl });
	const source = await runtime1.runProbe(probe, {
		datasetRef: "d",
		input: { value: 2 },
		kind: "smoke",
	});
	await runtime1.close();
	assert.equal(source.status, "done", source.error);

	const client = await createPlatformDb(dbUrl);
	const originalArtifact = await client.execute({
		sql: "SELECT json FROM artifacts WHERE run_id = ? AND name = 'result'",
		args: [source.runId],
	});
	client.close();

	const runtime2 = await createProbeRuntime({ dbUrl });
	const replay = await runtime2.resumeProbe(probe, {
		runId: source.runId,
		stepId: "b",
		inputData: { value: 10 },
	});
	await runtime2.close();
	assert.equal(replay.status, "done", replay.error);
	assert.notEqual(replay.runId, source.runId);
	assert.deepEqual(calls, ["a", "b", "c", "b", "c"]);

	const verified = await createPlatformDb(dbUrl);
	try {
		const lineage = await verified.execute({
			sql: "SELECT workflow_execution_id, resumed_from, replay_from_step FROM runs WHERE run_id = ?",
			args: [replay.runId],
		});
		assert.equal(lineage.rows[0]?.resumed_from, source.runId);
		assert.equal(lineage.rows[0]?.replay_from_step, "b");
		assert.notEqual(lineage.rows[0]?.workflow_execution_id, replay.runId);
		const replayState = await workflowMemoryFor(
			dbUrl,
			verified,
		).getWorkflowState(String(lineage.rows[0]?.workflow_execution_id));
		assert.equal(replayState?.status, "completed");
		assert.deepEqual(replayState?.output, { value: 23 });
		const result = await verified.execute({
			sql: "SELECT json FROM artifacts WHERE run_id = ? AND name = 'result'",
			args: [replay.runId],
		});
		assert.deepEqual(JSON.parse(String(result.rows[0]?.json)), { value: 23 });
		const metric = await verified.execute({
			sql: "SELECT value_json FROM metrics WHERE run_id = ? AND name = 'final_value'",
			args: [replay.runId],
		});
		assert.deepEqual(JSON.parse(String(metric.rows[0]?.value_json)), {
			value: 23,
		});
		const input = await verified.execute({
			sql: "SELECT input_json FROM run_inputs WHERE run_id = ?",
			args: [replay.runId],
		});
		assert.deepEqual(JSON.parse(String(input.rows[0]?.input_json)), {
			value: 2,
		});
		const replayAudit = await verified.execute({
			sql: "SELECT json FROM artifacts WHERE run_id = ? AND name = 'replay'",
			args: [replay.runId],
		});
		assert.deepEqual(JSON.parse(String(replayAudit.rows[0]?.json)), {
			sourceRunId: source.runId,
			sourceExecutionId: source.runId,
			stepId: "b",
			inputData: { value: 10 },
		});
		const unchanged = await verified.execute({
			sql: "SELECT json FROM artifacts WHERE run_id = ? AND name = 'result'",
			args: [source.runId],
		});
		assert.equal(
			String(unchanged.rows[0]?.json),
			String(originalArtifact.rows[0]?.json),
		);
	} finally {
		verified.close();
	}
});

test("resumeProbe stops on probe_hash mismatch before executing any step", async () => {
	const dbUrl = tempDbUrl();
	const calls: string[] = [];
	const sourceProbe = linearProbe(calls);
	const runtime1 = await createProbeRuntime({ dbUrl });
	const source = await runtime1.runProbe(sourceProbe, {
		datasetRef: "d",
		input: { value: 2 },
		kind: "smoke",
	});
	await runtime1.close();

	const runtime2 = await createProbeRuntime({ dbUrl });
	await assert.rejects(
		runtime2.resumeProbe(
			{ ...sourceProbe, version: 2 },
			{
				runId: source.runId,
				stepId: "b",
			},
		),
		/probe_hash mismatch/,
	);
	await runtime2.close();
	assert.deepEqual(calls, ["a", "b", "c"]);
	const client = await createPlatformDb(dbUrl);
	const runs = await client.execute("SELECT COUNT(*) AS count FROM runs");
	client.close();
	assert.equal(Number(runs.rows[0]?.count), 1);
});

test("resumeProbe rejects an unknown step before creating a new run", async () => {
	const dbUrl = tempDbUrl();
	const calls: string[] = [];
	const probe = linearProbe(calls);
	const runtime1 = await createProbeRuntime({ dbUrl });
	const source = await runtime1.runProbe(probe, {
		datasetRef: "d",
		input: { value: 2 },
		kind: "smoke",
	});
	await runtime1.close();

	const runtime2 = await createProbeRuntime({ dbUrl });
	await assert.rejects(
		runtime2.resumeProbe(probe, { runId: source.runId, stepId: "nope" }),
		/Step 'nope' not found/,
	);
	await runtime2.close();
	assert.deepEqual(calls, ["a", "b", "c"]);
	const client = await createPlatformDb(dbUrl);
	const runs = await client.execute("SELECT COUNT(*) AS count FROM runs");
	client.close();
	assert.equal(Number(runs.rows[0]?.count), 1);
});

test("resumeProbe rejects runs without durable lineage as not replayable", async () => {
	const dbUrl = tempDbUrl();
	const calls: string[] = [];
	const probe = linearProbe(calls);
	const runtime1 = await createProbeRuntime({ dbUrl });
	const source = await runtime1.runProbe(probe, {
		datasetRef: "d",
		input: { value: 2 },
		kind: "smoke",
	});
	await runtime1.close();
	const client = await createPlatformDb(dbUrl);
	await client.execute({
		sql: "UPDATE runs SET workflow_execution_id = NULL WHERE run_id = ?",
		args: [source.runId],
	});
	client.close();

	const runtime2 = await createProbeRuntime({ dbUrl });
	await assert.rejects(
		runtime2.resumeProbe(probe, { runId: source.runId, stepId: "b" }),
		/run is not replayable/,
	);
	await runtime2.close();
	assert.deepEqual(calls, ["a", "b", "c"]);
});

test("resumeProbe rejects a running run and directs crash recovery to restart", async () => {
	const dbUrl = tempDbUrl();
	const calls: string[] = [];
	const probe = linearProbe(calls);
	const runtime1 = await createProbeRuntime({ dbUrl });
	const source = await runtime1.runProbe(probe, {
		datasetRef: "d",
		input: { value: 2 },
		kind: "smoke",
	});
	await runtime1.close();
	const client = await createPlatformDb(dbUrl);
	await client.execute({
		sql: "UPDATE runs SET status = 'running' WHERE run_id = ?",
		args: [source.runId],
	});
	client.close();

	const runtime2 = await createProbeRuntime({ dbUrl });
	await assert.rejects(
		runtime2.resumeProbe(probe, { runId: source.runId, stepId: "b" }),
		/running.*restart/,
	);
	await runtime2.close();
	assert.deepEqual(calls, ["a", "b", "c"]);
});

test("second-chance batch replay keeps recovered items and retries only terminal failures", async () => {
	const dbUrl = tempDbUrl();
	const recoveredSource = "doc:alpha";
	const terminalSource = "doc:beta";
	const healthySource = "doc:gamma";

	const batchSchema = z.object({ id: z.string(), sourceId: z.string() });
	const inputSchema = z.object({ batches: z.array(batchSchema) });
	const mentionSchema = z.object({
		service: z.string(),
		evidence: z.array(z.object({ sourceId: z.string(), quote: z.string() })),
	});
	const inferOutSchema = z
		.object({ mentions: z.array(mentionSchema) })
		.strict();
	const batchOutSchema = z.object({
		batchId: z.string(),
		candidates: z.array(mentionSchema),
	});
	const batchItemSchema = z.object({
		itemKey: z.string(),
		status: z.enum(["ok", "error"]),
		output: batchOutSchema.optional(),
		error: z.string().optional(),
	});
	const resultSchema = z.object({
		batchResults: z.array(batchItemSchema),
		candidates: z.array(mentionSchema),
		sourceCoverage: z.object({ pages: z.object({ processed: z.number() }) }),
	});

	const extractInf = defineInference({
		agent: defineAgent({
			name: "test-extractor",
			model: "openai/gpt-4o-mini",
			instructions: "Extract mentions.",
		}),
		input: batchSchema,
		output: inferOutSchema,
		prompt: definePrompt({
			template: "Extract from {{sourceId}}",
			vars: { sourceId: (b: { sourceId: string }) => b.sourceId },
		}),
	});

	const wf = defineWorkflow({
		id: "test.second-chance-replay",
		name: "Second Chance Replay",
		input: inputSchema,
		result: resultSchema,
		inferences: { extractInf },
		build: (deps, { chain }) => {
			const runBatch = async (b: { id: string; sourceId: string }) => {
				const out = await deps.extractInf.run(b);
				return { batchId: b.id, candidates: out.mentions };
			};
			return chain
				.andForEach({
					id: "define",
					pattern: "batch",
					items: ({ data }) => data.batches,
					itemKey: (b) => b.id,
					containment: "collect",
					step: {
						id: "define-item",
						execute: async ({ data: b }) => runBatch(b),
					},
				})
				.andForEach({
					id: "define-retry",
					pattern: "batch",
					items: ({ data }) => data.filter((item) => item.status !== "ok"),
					itemKey: (item) => item.itemKey,
					containment: "collect",
					concurrency: 1,
					step: {
						id: "define-retry-item",
						execute: async ({ data: failed, initialInput }) => {
							const batch = initialInput.batches.find(
								(c) => c.id === failed.itemKey,
							);
							if (!batch) throw new Error(`batch not found: ${failed.itemKey}`);
							return runBatch(batch);
						},
					},
				})
				.andThen({
					id: "merge-results",
					pattern: "reduce",
					execute: async ({ data: retryResults, getStepData }) => {
						const retryInput = getStepData?.("define-retry")?.input;
						if (!Array.isArray(retryInput)) {
							throw new Error("define-retry produced no batch input");
						}
						const firstPass = retryInput as Array<
							z.infer<typeof batchItemSchema>
						>;
						const retryByKey = new Map(
							retryResults.map((item) => [item.itemKey, item]),
						);
						return firstPass.map((item) => {
							if (item.status === "ok") return item;
							const retried = retryByKey.get(item.itemKey);
							if (retried?.status === "ok" && retried.output) {
								return {
									itemKey: item.itemKey,
									status: "ok" as const,
									output: retried.output,
								};
							}
							return {
								itemKey: item.itemKey,
								status: "error" as const,
								error: retried?.error ?? item.error,
							};
						});
					},
				})
				.andThen({
					id: "collect-definitions",
					pattern: "reduce",
					execute: async ({ data }) => {
						const successful = successfulOutputs(data);
						return {
							batchResults: data,
							candidates: successful.flatMap((o) => o.candidates),
							sourceCoverage: { pages: { processed: data.length } },
						};
					},
				});
		},
	});

	const serviceDefinitionsProbe = defineProbe({
		version: 1,
		description: "Synthetic second-chance batch replay fixture.",
		workflow: wf,
		prepareInput: async () => ({
			batches: [
				{ id: "batch-0000", sourceId: recoveredSource },
				{ id: "batch-0001", sourceId: terminalSource },
				{ id: "batch-0002", sourceId: healthySource },
			],
		}),
		resume: {
			stepId: "define-retry",
			inputData: (original, originalInput) => {
				const batchResults = original.batchResults;
				const planned = originalInput.batches;
				const invalid = (reason: string) =>
					new Error(`Invalid terminal envelope: ${reason}`);
				if (!Array.isArray(batchResults)) throw invalid("batchResults missing");
				if (!Array.isArray(planned))
					throw invalid("original input has no batches");
				if (batchResults.length !== planned.length) {
					throw invalid(
						`expected ${planned.length} ordered items, got ${batchResults.length}`,
					);
				}
				for (const [index, value] of batchResults.entries()) {
					const item = value as Record<string, unknown> | undefined;
					const expected = planned[index]?.id;
					if (!item || typeof item !== "object" || Array.isArray(item)) {
						throw invalid(`item ${index} is not an object`);
					}
					if (item.itemKey !== expected) {
						throw invalid(`item ${index} mismatch`);
					}
					if (item.status !== "ok" && item.status !== "error") {
						throw invalid(`item ${String(expected)} unknown status`);
					}
					if (item.status === "ok") {
						const output = item.output as Record<string, unknown> | undefined;
						if (
							!output ||
							typeof output !== "object" ||
							Array.isArray(output) ||
							output.batchId !== item.itemKey
						) {
							throw invalid(`ok item ${String(expected)} missing output`);
						}
					}
				}
				return batchResults;
			},
		},
		evaluate: {
			checks: [coverage()],
			metrics: [
				errorRate(),
				{
					name: "candidates",
					primary: true,
					run: ({ items }) =>
						items
							.filter((i) => i.status === "ok")
							.reduce(
								(acc, i) =>
									acc +
									((i.output as { candidates?: unknown[] } | undefined)
										?.candidates?.length ?? 0),
								0,
							),
				},
			],
		},
	});

	type ServiceResult = {
		batchResults: Array<{
			itemKey: string;
			status: "ok" | "error";
			output?: unknown;
		}>;
		candidates: Array<{ service: string }>;
		sourceCoverage: { pages: { processed: number } };
	};
	const sourceCalls: string[] = [];
	let recoveredAttempts = 0;
	const successfulModelFactory = (calls: string[]) => (modelId: string) => {
		const base = createMockModel({ modelId });
		return {
			...base,
			doGenerate: async (options: unknown) => {
				const payload = JSON.stringify(options);
				const source = [recoveredSource, terminalSource, healthySource].find(
					(token) => payload.includes(token),
				);
				calls.push(source ?? "unknown");
				if (!source) throw new Error("test fixture: unknown source");
				const generated = await base.doGenerate(options as never);
				return {
					...generated,
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								mentions: [
									{
										service: `service:${source}`,
										evidence: [{ sourceId: source, quote: "deterministic" }],
									},
								],
							}),
						},
					],
				};
			},
		} as never;
	};
	const sourceRuntime = await createProbeRuntime({
		dbUrl,
		modelFactory: (modelId) => {
			const base = createMockModel({ modelId });
			return {
				...base,
				doGenerate: async (options: unknown) => {
					const payload = JSON.stringify(options);
					const source = [recoveredSource, terminalSource, healthySource].find(
						(token) => payload.includes(token),
					);
					sourceCalls.push(source ?? "unknown");
					if (payload.includes(terminalSource)) {
						throw { message: "terminal batch failure", isRetryable: false };
					}
					if (payload.includes(recoveredSource)) {
						recoveredAttempts += 1;
						if (recoveredAttempts === 1) {
							throw { message: "first-pass failure", isRetryable: false };
						}
					}
					if (!source) throw new Error("test fixture: unknown source");
					const generated = await base.doGenerate(options as never);
					return {
						...generated,
						content: [
							{
								type: "text" as const,
								text: JSON.stringify({
									mentions: [
										{
											service: `service:${source}`,
											evidence: [{ sourceId: source, quote: "deterministic" }],
										},
									],
								}),
							},
						],
					};
				},
			} as never;
		},
	});
	const source = await sourceRuntime.runProbe(serviceDefinitionsProbe, {
		datasetRef: "synthetic-smoke",
		limit: 3,
		kind: "smoke",
	});
	const original = (await sourceRuntime.journal.getArtifact(
		source.runId,
		"result",
	)) as ServiceResult;
	await sourceRuntime.close();
	assert.deepEqual(
		original.batchResults.map((item) => [item.itemKey, item.status]),
		[
			["batch-0000", "ok"],
			["batch-0001", "error"],
			["batch-0002", "ok"],
		],
	);
	assert.equal(recoveredAttempts, 2, "second chance must recover batch-0000");
	const sourceInputClient = await createPlatformDb(dbUrl);
	const sourceInputRow = await sourceInputClient.execute({
		sql: "SELECT input_json FROM run_inputs WHERE run_id = ?",
		args: [source.runId],
	});
	sourceInputClient.close();
	const plannedInput = JSON.parse(String(sourceInputRow.rows[0]?.input_json));
	for (const [name, batchResults] of [
		["missing", original.batchResults.slice(0, 2)],
		[
			"phantom",
			original.batchResults.map((item, index) =>
				index === 1 ? { ...item, itemKey: "batch-9999" } : item,
			),
		],
		[
			"duplicate",
			[
				original.batchResults[0],
				original.batchResults[0],
				original.batchResults[2],
			],
		],
		[
			"reordered",
			[
				original.batchResults[1],
				original.batchResults[0],
				original.batchResults[2],
			],
		],
		[
			"ok-without-output",
			original.batchResults.map((item, index) =>
				index === 0 ? { itemKey: item.itemKey, status: "ok" } : item,
			),
		],
	] as const) {
		assert.throws(
			() =>
				serviceDefinitionsProbe.resume?.inputData?.(
					{ batchResults },
					plannedInput,
				),
			/terminal envelope/,
			name,
		);
	}
	const phantomResults = original.batchResults.map((item, index) =>
		index === 1 ? { ...item, itemKey: "batch-9999" } : item,
	);
	const corruptionClient = await createPlatformDb(dbUrl);
	await corruptionClient.execute({
		sql: "UPDATE artifacts SET json = ? WHERE run_id = ? AND name = 'result'",
		args: [
			JSON.stringify({ ...original, batchResults: phantomResults }),
			source.runId,
		],
	});
	corruptionClient.close();
	const rejectedRuntime = await createProbeRuntime({
		dbUrl,
		modelFactory: successfulModelFactory([]),
	});
	await assert.rejects(
		rejectedRuntime.resumeProbe(serviceDefinitionsProbe, {
			runId: source.runId,
			stepId: "define-retry",
			useProbeDefaultInput: true,
		}),
		/terminal envelope/,
	);
	await rejectedRuntime.close();
	const restoreClient = await createPlatformDb(dbUrl);
	await restoreClient.execute({
		sql: "UPDATE artifacts SET json = ? WHERE run_id = ? AND name = 'result'",
		args: [JSON.stringify(original), source.runId],
	});
	restoreClient.close();
	const rejectedRunCount = await createPlatformDb(dbUrl);
	const rejectedRuns = await rejectedRunCount.execute(
		"SELECT COUNT(*) AS count FROM runs",
	);
	rejectedRunCount.close();
	assert.equal(Number(rejectedRuns.rows[0]?.count), 1);

	const replayCalls: string[] = [];
	const replayRuntime = await createProbeRuntime({
		dbUrl,
		modelFactory: successfulModelFactory(replayCalls),
	});
	const replay = await replayRuntime.resumeProbe(serviceDefinitionsProbe, {
		runId: source.runId,
		stepId: "define-retry",
		useProbeDefaultInput: true,
	});
	const merged = (await replayRuntime.journal.getArtifact(
		replay.runId,
		"result",
	)) as ServiceResult;
	await replayRuntime.close();

	assert.deepEqual(
		merged.batchResults.map((item) => [item.itemKey, item.status]),
		[
			["batch-0000", "ok"],
			["batch-0001", "ok"],
			["batch-0002", "ok"],
		],
	);
	assert.equal(replay.status, "done", replay.error);
	assert.equal(
		sourceCalls.filter((call) => call === recoveredSource).length,
		2,
		"recovered item must not be recomputed by replay",
	);
	assert.equal(
		sourceCalls.filter((call) => call === healthySource).length,
		1,
		"healthy first-pass item must not be recomputed by replay",
	);
	assert.deepEqual(replayCalls, [terminalSource]);
	assert.deepEqual(
		merged.candidates.map((candidate) => candidate.service),
		[
			`service:${recoveredSource}`,
			`service:${terminalSource}`,
			`service:${healthySource}`,
		],
	);

	const allOkCalls: string[] = [];
	const allOkRuntime = await createProbeRuntime({
		dbUrl,
		modelFactory: successfulModelFactory(allOkCalls),
	});
	const allOk = await allOkRuntime.resumeProbe(serviceDefinitionsProbe, {
		runId: replay.runId,
		stepId: "define-retry",
		useProbeDefaultInput: true,
	});
	const allOkResult = (await allOkRuntime.journal.getArtifact(
		allOk.runId,
		"result",
	)) as ServiceResult;
	await allOkRuntime.close();
	assert.equal(allOk.status, "done", allOk.error);
	assert.deepEqual(allOkCalls, []);
	assert.deepEqual(allOkResult.batchResults, merged.batchResults);

	const finalized = await createPlatformDb(dbUrl);
	try {
		const metrics = await finalized.execute({
			sql: "SELECT name, value_json FROM metrics WHERE run_id = ?",
			args: [replay.runId],
		});
		const metricByName = new Map(
			metrics.rows.map((row) => [
				String(row.name),
				JSON.parse(String(row.value_json)) as unknown,
			]),
		);
		assert.equal(metricByName.get("candidates"), 3);
		assert.deepEqual(metricByName.get("errorRate"), {
			value: 0,
			total: 3,
			failed: 0,
		});
		const coverage = await finalized.execute({
			sql: "SELECT details_json FROM checks WHERE run_id = ? AND name = 'coverage'",
			args: [replay.runId],
		});
		assert.deepEqual(JSON.parse(String(coverage.rows[0]?.details_json)), {
			total: 3,
			succeeded: 3,
			failed: 0,
			failedItems: [],
		});
	} finally {
		finalized.close();
	}

	// Negative control: without the terminal envelope override, VoltAgent uses
	// define-retry's historical input and recomputes the recovered item too.
	const noOverrideCalls: string[] = [];
	const noOverrideRuntime = await createProbeRuntime({
		dbUrl,
		modelFactory: successfulModelFactory(noOverrideCalls),
	});
	const noOverride = await noOverrideRuntime.resumeProbe(
		serviceDefinitionsProbe,
		{ runId: source.runId, stepId: "define-retry" },
	);
	await noOverrideRuntime.close();
	assert.equal(noOverride.status, "done", noOverride.error);
	assert.deepEqual(noOverrideCalls, [recoveredSource, terminalSource]);

	// Intentional old/new difference when the terminal item still fails: old
	// merge reconstructs batches from successful outputs only (processed=2),
	// while full workflow collect retains the planned failed batch (processed=3).
	const failingModelFactory = (modelId: string) => {
		const delegate = successfulModelFactory([])(modelId) as {
			doGenerate: (options: unknown) => Promise<unknown>;
		};
		return {
			...delegate,
			doGenerate: async (options: unknown) => {
				if (JSON.stringify(options).includes(terminalSource)) {
					throw { message: "still terminal", isRetryable: false };
				}
				return delegate.doGenerate(options);
			},
		} as never;
	};
	const traceFailureRuntime = await createProbeRuntime({
		dbUrl,
		modelFactory: failingModelFactory,
	});
	const traceFailure = await traceFailureRuntime.resumeProbe(
		serviceDefinitionsProbe,
		{
			runId: source.runId,
			stepId: "define-retry",
			inputData: original.batchResults,
		},
	);
	const traceMergedFailure = (await traceFailureRuntime.journal.getArtifact(
		traceFailure.runId,
		"result",
	)) as ServiceResult;
	await traceFailureRuntime.close();
	assert.equal(traceFailure.status, "error");
	assert.deepEqual(
		traceMergedFailure.batchResults.map((item) => [item.itemKey, item.status]),
		[
			["batch-0000", "ok"],
			["batch-0001", "error"],
			["batch-0002", "ok"],
		],
	);
	assert.deepEqual(traceMergedFailure.candidates, original.candidates);
	// Shadow measurement before removing result merge: legacy processed=2.
	assert.equal(traceMergedFailure.sourceCoverage.pages.processed, 3);
});

test("restartProbe adopts a completed durable execution after a journal finalize crash", async () => {
	for (const journalStatus of ["running", "evaluating"]) {
		const dbUrl = tempDbUrl();
		const calls: string[] = [];
		const probe = linearProbe(calls);
		const runtime1 = await createProbeRuntime({ dbUrl });
		const source = await runtime1.runProbe(probe, {
			datasetRef: "d",
			input: { value: 2 },
			kind: "smoke",
		});
		await runtime1.close();
		const client = await createPlatformDb(dbUrl);
		await client.execute({
			sql: "UPDATE runs SET status = ? WHERE run_id = ?",
			args: [journalStatus, source.runId],
		});
		client.close();

		const runtime2 = await createProbeRuntime({ dbUrl });
		const recovered = await runtime2.restartProbe(probe, {
			runId: source.runId,
		});
		const result = await runtime2.journal.getArtifact(source.runId, "result");
		await runtime2.close();
		assert.equal(recovered.status, "done", recovered.error);
		assert.equal(recovered.runId, source.runId);
		assert.deepEqual(result, { value: 9 });
		assert.deepEqual(calls, ["a", "b", "c"], journalStatus);
	}
});

test("restartProbe recovers a SIGKILLed/aborted run and closes orphaned rows", async () => {
	const dbUrl = tempDbUrl();
	const dir = path.dirname(dbUrl.slice("file:".length));
	const callsPath = path.join(dir, "calls.txt");
	const bStartedPath = path.join(dir, "b-started");
	const recoverPath = path.join(dir, "recover");
	writeFileSync(callsPath, "", "utf8");
	const fixture = path.resolve(
		"packages/runtime/src/test-support/runtime-crash-child.ts",
	);
	const tsxPreflight = path.resolve("node_modules/tsx/dist/preflight.cjs");
	const tsxLoader = pathToFileURL(
		path.resolve("node_modules/tsx/dist/loader.mjs"),
	).href;
	const child = spawn(
		process.execPath,
		[
			"--conditions=@aqven/source",
			"--require",
			tsxPreflight,
			"--import",
			tsxLoader,
			fixture,
			dbUrl,
			callsPath,
			bStartedPath,
			recoverPath,
		],
		{ cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] },
	);
	let childStderr = "";
	child.stderr.on("data", (chunk) => {
		childStderr += String(chunk);
	});
	let sourceId: string | undefined;
	try {
		const deadline = Date.now() + 10_000;
		while (!existsSync(bStartedPath)) {
			if (Date.now() > deadline) {
				throw new Error(`child did not reach step b: ${childStderr}`);
			}
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		const crashed = await createPlatformDb(dbUrl);
		const run = await crashed.execute("SELECT run_id, status FROM runs");
		sourceId = String(run.rows[0]?.run_id);
		assert.equal(run.rows[0]?.status, "running");
		await crashed.execute({
			sql: `INSERT INTO attempts (attempt_id, run_id, step_row_id, attempt_seq, status)
			      SELECT 'orphan-attempt', run_id,
			             (SELECT step_row_id FROM steps WHERE run_id = ? AND status = 'running'),
			             1, 'running' FROM runs WHERE run_id = ?`,
			args: [sourceId, sourceId],
		});
		crashed.close();
		child.kill("SIGKILL");
		await once(child, "exit");
		const aborted = await createPlatformDb(dbUrl);
		await aborted.execute({
			sql: "UPDATE runs SET status = 'aborted' WHERE run_id = ?",
			args: [sourceId],
		});
		aborted.close();
		writeFileSync(recoverPath, "restart", "utf8");

		const runtime = await createProbeRuntime({ dbUrl });
		const restarted = await runtime
			.restartProbe(makeCrashProbe({ callsPath, bStartedPath, recoverPath }), {
				runId: sourceId,
			})
			.finally(() => runtime.close());
		assert.equal(restarted.status, "done", restarted.error);
		assert.equal(restarted.runId, sourceId);
		assert.deepEqual(readFileSync(callsPath, "utf8").trim().split("\n"), [
			"a",
			"b",
			"b",
			"c",
		]);

		const verified = await createPlatformDb(dbUrl);
		try {
			const runs = await verified.execute(
				"SELECT run_id, status, workflow_execution_id, resumed_from FROM runs",
			);
			assert.equal(runs.rows.length, 1);
			assert.equal(runs.rows[0]?.status, "done");
			assert.equal(runs.rows[0]?.workflow_execution_id, sourceId);
			assert.equal(runs.rows[0]?.resumed_from, null);
			const artifact = await verified.execute({
				sql: "SELECT json FROM artifacts WHERE run_id = ? AND name = 'result'",
				args: [sourceId],
			});
			assert.deepEqual(JSON.parse(String(artifact.rows[0]?.json)), {
				value: 4,
			});
			const steps = await verified.execute(
				"SELECT step_id, status FROM steps ORDER BY started_at, rowid",
			);
			assert.deepEqual(
				steps.rows.map((row) => [row.step_id, row.status]),
				[
					["a", "success"],
					["b", "error"],
					["b", "success"],
					["c", "success"],
				],
			);
			const runningAttempts = await verified.execute(
				"SELECT COUNT(*) AS count FROM attempts WHERE status = 'running'",
			);
			assert.equal(Number(runningAttempts.rows[0]?.count), 0);
			const interruptedAttempts = await verified.execute(
				"SELECT status FROM attempts WHERE attempt_id = 'orphan-attempt'",
			);
			assert.deepEqual(
				interruptedAttempts.rows.map((row) => row.status),
				["error"],
			);
		} finally {
			verified.close();
		}
	} finally {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill("SIGKILL");
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

test("restart of a crashed replay preserves restored pre-target steps", async () => {
	const dbUrl = tempDbUrl();
	const dir = path.dirname(dbUrl.slice("file:".length));
	const callsPath = path.join(dir, "calls.txt");
	const bStartedPath = path.join(dir, "replay-b-started");
	const recoverPath = path.join(dir, "recover-replay");
	const armReplayCrash = path.join(dir, "arm-replay-crash");
	writeFileSync(callsPath, "", "utf8");
	const fixtureOptions = {
		callsPath,
		bStartedPath,
		recoverPath,
		blockOnlyWhenPathExists: armReplayCrash,
	};
	const originalRuntime = await createProbeRuntime({ dbUrl });
	const source = await originalRuntime.runProbe(
		makeCrashProbe(fixtureOptions),
		{
			datasetRef: "crash-fixture",
			input: { datasetPath: "unused" },
			kind: "smoke",
		},
	);
	await originalRuntime.close();
	assert.equal(source.status, "done", source.error);
	writeFileSync(armReplayCrash, "armed", "utf8");

	const fixture = path.resolve(
		"packages/runtime/src/test-support/runtime-crash-child.ts",
	);
	const child = spawn(process.execPath, [
		"--conditions=@aqven/source",
		"--require",
		path.resolve("node_modules/tsx/dist/preflight.cjs"),
		"--import",
		pathToFileURL(path.resolve("node_modules/tsx/dist/loader.mjs")).href,
		fixture,
		dbUrl,
		callsPath,
		bStartedPath,
		recoverPath,
		armReplayCrash,
		"replay",
		source.runId,
	]);
	let childStderr = "";
	child.stderr.on("data", (chunk) => {
		childStderr += String(chunk);
	});
	try {
		const deadline = Date.now() + 10_000;
		while (!existsSync(bStartedPath)) {
			if (Date.now() > deadline) {
				throw new Error(`replay child did not reach target b: ${childStderr}`);
			}
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		const crashed = await createPlatformDb(dbUrl);
		const replayRow = await crashed.execute({
			sql: "SELECT run_id, status FROM runs WHERE resumed_from = ?",
			args: [source.runId],
		});
		const replayRunId = String(replayRow.rows[0]?.run_id);
		assert.equal(replayRow.rows[0]?.status, "running");
		crashed.close();
		child.kill("SIGKILL");
		await once(child, "exit");
		writeFileSync(recoverPath, "restart", "utf8");

		const runtime = await createProbeRuntime({ dbUrl });
		const restarted = await runtime
			.restartProbe(makeCrashProbe(fixtureOptions), { runId: replayRunId })
			.finally(() => runtime.close());
		assert.equal(restarted.status, "done", restarted.error);
		assert.equal(restarted.runId, replayRunId);
		assert.deepEqual(readFileSync(callsPath, "utf8").trim().split("\n"), [
			"a",
			"b",
			"c",
			"b",
			"b",
			"c",
		]);
		const verified = await createPlatformDb(dbUrl);
		const result = await verified.execute({
			sql: "SELECT json FROM artifacts WHERE run_id = ? AND name = 'result'",
			args: [replayRunId],
		});
		assert.deepEqual(JSON.parse(String(result.rows[0]?.json)), { value: 22 });
		verified.close();
	} finally {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill("SIGKILL");
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

test("restartProbe allows only one concurrent claimant and releases the lease", async () => {
	const dbUrl = tempDbUrl();
	const dir = path.dirname(dbUrl.slice("file:".length));
	const crashed = await seedCrashedRun(dbUrl);
	const fixtureOptions = {
		callsPath: crashed.callsPath,
		bStartedPath: crashed.bStartedPath,
		recoverPath: crashed.recoverPath,
	};
	const client = await createPlatformDb(dbUrl);
	await client.execute({
		sql: `UPDATE runs SET restart_claim_pid = ?, restart_claimed_at = ?,
		      restart_claim_token = 'dead-owner' WHERE run_id = ?`,
		args: [crashed.deadPid, new Date().toISOString(), crashed.sourceId],
	});
	client.close();
	const runtime1 = await createProbeRuntime({ dbUrl });
	const runtime2 = await createProbeRuntime({ dbUrl });
	rmSync(crashed.bStartedPath, { force: true });
	try {
		const contenders = Promise.allSettled([
			runtime1.restartProbe(makeCrashProbe(fixtureOptions), {
				runId: crashed.sourceId,
			}),
			runtime2.restartProbe(makeCrashProbe(fixtureOptions), {
				runId: crashed.sourceId,
			}),
		]);
		const deadline = Date.now() + 10_000;
		while (!existsSync(crashed.bStartedPath)) {
			if (Date.now() > deadline) throw new Error("no restart reached step b");
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		writeFileSync(crashed.recoverPath, "restart", "utf8");
		const results = await contenders;
		const winner = results.find(
			(result) =>
				result.status === "fulfilled" && result.value.status === "done",
		);
		const loser = results.find((result) => result.status === "rejected");
		assert.equal(winner !== undefined, true, JSON.stringify(results));
		assert.match(
			String((loser as PromiseRejectedResult | undefined)?.reason),
			/already in progress/,
		);
		assert.deepEqual(
			readFileSync(crashed.callsPath, "utf8").trim().split("\n"),
			["a", "b", "b", "c"],
		);
		const verified = await createPlatformDb(dbUrl);
		const claim = await verified.execute({
			sql: "SELECT restart_claim_pid, restart_claimed_at, restart_claim_token FROM runs WHERE run_id = ?",
			args: [crashed.sourceId],
		});
		assert.equal(claim.rows[0]?.restart_claim_pid, null);
		assert.equal(claim.rows[0]?.restart_claimed_at, null);
		assert.equal(claim.rows[0]?.restart_claim_token, null);
		verified.close();
	} finally {
		await runtime1.close();
		await runtime2.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("restartProbe rejects a live claim and permits a heartbeat-expired steal", async () => {
	const dbUrl = tempDbUrl();
	const dir = path.dirname(dbUrl.slice("file:".length));
	const calls: string[] = [];
	const probe = linearProbe(calls);
	const runtime1 = await createProbeRuntime({ dbUrl });
	const source = await runtime1.runProbe(probe, {
		datasetRef: "d",
		input: { value: 2 },
		kind: "smoke",
	});
	await runtime1.close();
	const client = await createPlatformDb(dbUrl);
	await client.execute({
		sql: `UPDATE runs SET status = 'running', restart_claim_pid = ?,
		      restart_claimed_at = ?, restart_claim_token = 'live-owner'
		      WHERE run_id = ?`,
		args: [process.pid, new Date().toISOString(), source.runId],
	});
	client.close();

	const runtime2 = await createProbeRuntime({ dbUrl });
	try {
		await assert.rejects(
			runtime2.restartProbe(probe, { runId: source.runId }),
			/already in progress/,
		);
		const expired = await createPlatformDb(dbUrl);
		await expired.execute({
			sql: "UPDATE runs SET restart_claimed_at = ? WHERE run_id = ?",
			args: [new Date(Date.now() - 16 * 60_000).toISOString(), source.runId],
		});
		expired.close();
		const recovered = await runtime2.restartProbe(probe, {
			runId: source.runId,
		});
		assert.equal(recovered.status, "done", recovered.error);
		assert.deepEqual(calls, ["a", "b", "c"]);
		const verified = await createPlatformDb(dbUrl);
		const claim = await verified.execute({
			sql: "SELECT restart_claim_token FROM runs WHERE run_id = ?",
			args: [source.runId],
		});
		assert.equal(claim.rows[0]?.restart_claim_token, null);
		verified.close();
	} finally {
		await runtime2.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("CLI resume uses the probe-owned default trace target without result merge", async () => {
	mkdirSync(path.resolve(".aqven"), { recursive: true });
	const dir = mkdtempSync(path.resolve(".aqven", "cli-resume-v2-"));
	const probesDir = path.join(dir, "probes");
	const probeDir = path.join(probesDir, "cli-replay");
	mkdirSync(probeDir, { recursive: true });
	writeFileSync(
		path.join(probeDir, "probe.ts"),
		`import { createWorkflowChain } from "@voltagent/core";
import { z } from "zod";
export const probe = {
  id: "test.cli-replay",
  version: 1,
  resume: { stepId: "b" },
  build: () => createWorkflowChain({
    id: "test.cli-replay",
    name: "CLI replay",
    input: z.object({ datasetPath: z.string(), limit: z.number().optional() }),
    result: z.any(),
  })
    .andThen({ id: "a", execute: async () => ({ value: 1 }) })
    .andThen({ id: "b", execute: async ({ data }) => ({ value: data.value + 1 }) })
    .andThen({ id: "c", execute: async ({ data }) => ({ value: data.value * 2 }) }),
};
`,
		"utf8",
	);
	const tsx = path.resolve("node_modules/tsx/dist/cli.mjs");
	const cli = path.resolve("packages/runtime/src/cli.ts");
	const invoke = (args: string[]) =>
		spawnSync(
			process.execPath,
			[tsx, "--conditions=@aqven/source", cli, ...args],
			{
				cwd: dir,
				env: { ...process.env, PROBE_DIR: probesDir },
				encoding: "utf8",
				timeout: 20_000,
			},
		);
	try {
		const run = invoke([
			"run",
			"test.cli-replay",
			"--dataset",
			"unused",
			"--smoke",
			"1",
		]);
		assert.equal(
			run.status,
			0,
			`run failed: ${run.error?.message ?? ""}\n${run.stdout}\n${run.stderr}`,
		);
		const sourceId = /run ([0-9a-f-]{36}) probe=/.exec(run.stdout)?.[1];
		assert.ok(sourceId, run.stdout);

		const resumed = invoke(["resume", sourceId]);
		assert.equal(
			resumed.status,
			0,
			`resume failed: ${resumed.error?.message ?? ""}\n${resumed.stdout}\n${resumed.stderr}`,
		);
		assert.match(resumed.stdout, /resumedFrom=/);
		assert.match(resumed.stdout, /step=b/);

		const client = await createPlatformDb(
			`file:${path.join(dir, ".aqven", "platform.db")}`,
		);
		try {
			const runs = await client.execute(
				"SELECT run_id, resumed_from, replay_from_step FROM runs ORDER BY started_at",
			);
			assert.equal(runs.rows.length, 2);
			assert.equal(runs.rows[1]?.resumed_from, sourceId);
			assert.equal(runs.rows[1]?.replay_from_step, "b");
			const replayId = String(runs.rows[1]?.run_id);
			const result = await client.execute({
				sql: "SELECT json FROM artifacts WHERE run_id = ? AND name = 'result'",
				args: [replayId],
			});
			assert.deepEqual(JSON.parse(String(result.rows[0]?.json)), { value: 4 });
		} finally {
			client.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("run UI renders replay lineage without presenting restored steps as new", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "platform-resume-ui-"));
	mkdirSync(path.join(dir, ".aqven"), { recursive: true });
	const dbUrl = `file:${path.join(dir, ".aqven", "platform.db")}`;
	const callsPath = path.join(dir, "calls.txt");
	const bStartedPath = path.join(dir, "b-started");
	const recoverPath = path.join(dir, "recover");
	writeFileSync(callsPath, "", "utf8");
	writeFileSync(recoverPath, "allow", "utf8");
	const fixtureOptions = { callsPath, bStartedPath, recoverPath };
	const runtime1 = await createProbeRuntime({ dbUrl });
	const source = await runtime1.runProbe(makeCrashProbe(fixtureOptions), {
		datasetRef: "crash-fixture",
		input: { datasetPath: "unused" },
		kind: "smoke",
	});
	await runtime1.close();
	const runtime2 = await createProbeRuntime({ dbUrl });
	const replay = await runtime2.resumeProbe(makeCrashProbe(fixtureOptions), {
		runId: source.runId,
		stepId: "b",
		inputData: { value: 10 },
	});
	await runtime2.close();
	assert.equal(replay.status, "done", replay.error);
	const client = await createPlatformDb(dbUrl);
	const replayRow = await client.execute({
		sql: "SELECT workflow_execution_id FROM runs WHERE run_id = ?",
		args: [replay.runId],
	});
	const executionId = String(replayRow.rows[0]?.workflow_execution_id);
	const replaySteps = await client.execute({
		sql: "SELECT step_id FROM steps WHERE run_id = ? ORDER BY rowid",
		args: [replay.runId],
	});
	assert.deepEqual(
		replaySteps.rows.map((row) => row.step_id),
		["b", "c"],
	);
	client.close();

	const port = await availablePort();
	const previousCwd = process.cwd();
	const previousProbeDir = process.env.PROBE_DIR;
	const { startUiServer } = await import("./ui");
	let ui: { close: () => void } | undefined;
	try {
		process.chdir(dir);
		process.env.PROBE_DIR = path.join(
			previousCwd,
			"packages/boilerplate/template/probes",
		);
		ui = await startUiServer({ port });
		const response = await fetch(
			`http://localhost:${port}/runs/${replay.runId}`,
		);
		const html = await response.text();
		assert.equal(response.status, 200, html);
		assert.match(html, /workflow execution/);
		assert.match(html, /resumed from/);
		assert.match(html, /replay from step/);
		assert.match(html, /restored history/);
		assert.ok(html.includes(executionId));
		assert.ok(html.includes(source.runId));
		assert.doesNotMatch(html, /<span class="mono">a<\/span>/);
	} finally {
		ui?.close();
		process.chdir(previousCwd);
		if (previousProbeDir === undefined) {
			Reflect.deleteProperty(process.env, "PROBE_DIR");
		} else process.env.PROBE_DIR = previousProbeDir;
		rmSync(dir, { recursive: true, force: true });
	}
});

async function availablePort(): Promise<number> {
	const server = createNetServer();
	server.listen(0);
	await once(server, "listening");
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	const closed = once(server, "close");
	server.close();
	await closed;
	return port;
}

async function seedCrashedRun(dbUrl: string) {
	const dir = path.dirname(dbUrl.slice("file:".length));
	const callsPath = path.join(dir, "calls.txt");
	const bStartedPath = path.join(dir, "b-started");
	const recoverPath = path.join(dir, "recover");
	writeFileSync(callsPath, "", "utf8");
	const fixture = path.resolve(
		"packages/runtime/src/test-support/runtime-crash-child.ts",
	);
	const child = spawn(process.execPath, [
		"--conditions=@aqven/source",
		"--require",
		path.resolve("node_modules/tsx/dist/preflight.cjs"),
		"--import",
		pathToFileURL(path.resolve("node_modules/tsx/dist/loader.mjs")).href,
		fixture,
		dbUrl,
		callsPath,
		bStartedPath,
		recoverPath,
	]);
	try {
		const deadline = Date.now() + 10_000;
		while (!existsSync(bStartedPath)) {
			if (Date.now() > deadline) throw new Error("child did not reach step b");
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		const client = await createPlatformDb(dbUrl);
		const run = await client.execute("SELECT run_id, status FROM runs");
		const sourceId = String(run.rows[0]?.run_id);
		client.close();
		child.kill("SIGKILL");
		await once(child, "exit");
		return {
			sourceId,
			deadPid: child.pid as number,
			callsPath,
			bStartedPath,
			recoverPath,
		};
	} finally {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill("SIGKILL");
		}
	}
}

function workflowMemoryFor(dbUrl: string, journalClient: Client): Memory {
	return new Memory({
		storage: new PlatformMemoryAdapter({ url: dbUrl, journalClient }),
	});
}
