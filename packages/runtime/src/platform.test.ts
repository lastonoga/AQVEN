import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { resolvePolicy } from "@aqven/core";
import { createPlatformDb } from "@aqven/db";
import {
	batch,
	defineInference,
	exactlyCovers,
	createWorkflowChain as instrumentedChain,
	platformStep,
} from "@aqven/patterns";
import { createWorkflowChain } from "@voltagent/core";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import { serializeWorkflowGraph } from "./graph";
import {
	type ProbeDefinition,
	SmokeGateError,
	createProbeRuntime,
} from "./runtime";

function tempDbUrl(): string {
	const dir = mkdtempSync(path.join(tmpdir(), "platform-test-"));
	return `file:${path.join(dir, "test.db")}`;
}

const USAGE = {
	inputTokens: {
		total: 10,
		noCache: 10,
		cacheRead: undefined,
		cacheWrite: undefined,
	},
	outputTokens: { total: 5, text: 5, reasoning: undefined },
};

function okModel(text: string) {
	return new MockLanguageModelV3({
		provider: "mock",
		modelId: "mock-model-v1",
		doGenerate: async () => ({
			content: [{ type: "text" as const, text }],
			finishReason: { unified: "stop" as const, raw: "stop" },
			usage: USAGE,
			warnings: [],
		}),
	});
}

function makeEchoProbe(
	model: unknown,
	overrides: Partial<ProbeDefinition> = {},
): ProbeDefinition {
	return {
		id: "test.echo",
		version: 1,
		build: ({ agent }) => {
			const llm = agent({
				name: "echo-agent",
				instructions: "echo",
				model: model as string,
			});
			return createWorkflowChain({
				id: "test.echo",
				name: "Test Echo",
				input: z.object({ items: z.array(z.string()) }),
				result: z.any(),
			}).andForEach(
				batch({
					id: "echo",
					items: (data: { items: string[] }) => data.items,
					itemKey: (item) => item,
					run: async ({ item }) => {
						const result = await llm.generateText(`echo: ${item}`);
						return result.text;
					},
				}) as never,
			) as never;
		},
		...overrides,
	};
}

async function dbRows(dbUrl: string, sql: string, args: unknown[] = []) {
	const client = await createPlatformDb(dbUrl);
	try {
		const result = await client.execute({
			sql,
			args: args as never[],
		});
		return result.rows;
	} finally {
		client.close();
	}
}

test("happy path: every LLM call is journaled with request and raw response", async () => {
	const dbUrl = tempDbUrl();
	const runtime = await createProbeRuntime({ dbUrl });
	const summary = await runtime.runProbe(makeEchoProbe(okModel("hello")), {
		datasetRef: "test-dataset",
		input: { items: ["a", "b", "c"] },
		kind: "smoke",
	});
	await runtime.close();

	assert.equal(summary.status, "done", summary.error);

	const attempts = await dbRows(
		dbUrl,
		"SELECT item_key, stage, status, raw_output, model_messages, usage_json, model_observed FROM attempts WHERE run_id = ? ORDER BY attempt_seq",
		[summary.runId],
	);
	assert.equal(attempts.length, 3);
	for (const [index, row] of attempts.entries()) {
		assert.equal(row.status, "ok");
		assert.equal(row.stage, "echo");
		assert.equal(row.raw_output, "hello");
		assert.ok(row.model_messages, "modelMessages must be journaled");
		assert.equal(row.model_observed, "mock-model-v1");
		const usage = JSON.parse(String(row.usage_json));
		assert.equal(usage.inputTokens, 10);
		assert.ok(["a", "b", "c"].includes(String(row.item_key)));
		void index;
	}

	const runs = await dbRows(dbUrl, "SELECT status FROM runs WHERE run_id = ?", [
		summary.runId,
	]);
	assert.equal(runs[0]?.status, "done");

	const artifacts = await dbRows(
		dbUrl,
		"SELECT json FROM artifacts WHERE run_id = ? AND name = 'result'",
		[summary.runId],
	);
	assert.equal(artifacts.length, 1);

	const definitions = await dbRows(
		dbUrl,
		"SELECT kind, graph_json FROM definitions WHERE id = 'test.echo'",
	);
	assert.equal(definitions.length, 1);
	const graph = JSON.parse(String(definitions[0]?.graph_json));
	assert.equal(graph.id, "test.echo");
	assert.equal(graph.nodes[0].id, "echo");
	assert.equal(graph.nodes[0].pattern, "batch");

	const steps = await dbRows(
		dbUrl,
		"SELECT step_id, status FROM steps WHERE run_id = ? ORDER BY step_id",
		[summary.runId],
	);
	assert.deepEqual(
		steps.map((row) => [row.step_id, row.status]),
		[
			["echo[a]", "success"],
			["echo[b]", "success"],
			["echo[c]", "success"],
		],
	);
});

test("UI-launched runs journal their unique process marker before execution", async () => {
	const dbUrl = tempDbUrl();
	const previous = process.env.AQVEN_UI_LAUNCH_ID;
	process.env.AQVEN_UI_LAUNCH_ID = "launch-runtime-test";
	const runtime = await createProbeRuntime({ dbUrl });
	let runId: string | undefined;
	try {
		const summary = await runtime.runProbe(makeEchoProbe(okModel("hello")), {
			datasetRef: "test-dataset",
			input: { items: ["a"] },
			kind: "smoke",
		});
		runId = summary.runId;
	} finally {
		await runtime.close();
		if (previous === undefined)
			Reflect.deleteProperty(process.env, "AQVEN_UI_LAUNCH_ID");
		else process.env.AQVEN_UI_LAUNCH_ID = previous;
	}
	const events = await dbRows(
		dbUrl,
		"SELECT payload_json FROM run_events WHERE run_id = ? AND type = 'ui_process_launch'",
		[runId],
	);
	assert.equal(events.length, 1);
	assert.deepEqual(JSON.parse(String(events[0]?.payload_json)), {
		launchId: "launch-runtime-test",
		pid: process.pid,
	});
});

test("schema repair: invalid cover is re-asked with feedback and the run completes", async () => {
	const dbUrl = tempDbUrl();
	let calls = 0;
	const outputSchema = z
		.object({
			decisions: z.array(z.object({ candidateId: z.string() })),
		})
		.check(
			exactlyCovers(
				(output) => output.decisions.map((decision) => decision.candidateId),
				() => ["a", "b"],
			),
		);
	const model = new MockLanguageModelV3({
		provider: "mock",
		modelId: "mock-model-v1",
		doGenerate: async (call) => {
			calls += 1;
			const isRepair = JSON.stringify(call.prompt).includes(
				"Previous output was rejected by the validator",
			);
			const output = isRepair
				? { decisions: [{ candidateId: "a" }, { candidateId: "b" }] }
				: { decisions: [{ candidateId: "a" }, { candidateId: "a" }] };
			return {
				content: [{ type: "text" as const, text: JSON.stringify(output) }],
				finishReason: { unified: "stop" as const, raw: "stop" },
				usage: USAGE,
				warnings: [],
			};
		},
	});
	const probe: ProbeDefinition = {
		id: "test.schema-repair",
		version: 1,
		build: ({ agent }) => {
			const inference = defineInference({
				agent: agent({
					name: "repair-agent",
					instructions: "repair",
					model: model as never,
				}),
				prompt: () => "Return one decision per candidate",
				output: outputSchema,
			});
			return createWorkflowChain({
				id: "test.schema-repair",
				name: "Test Schema Repair",
				input: z.object({}),
				result: z.any(),
			}).andThen(
				platformStep({
					id: "infer",
					run: async () => inference.run({}),
				}) as never,
			) as never;
		},
	};
	const runtime = await createProbeRuntime({ dbUrl });
	const summary = await runtime.runProbe(probe, {
		datasetRef: "test-dataset",
		input: {},
		kind: "smoke",
	});
	await runtime.close();

	assert.equal(summary.status, "done", summary.error);
	assert.equal(calls, 2);
	const retryEvents = await dbRows(
		dbUrl,
		"SELECT payload_json FROM run_events WHERE run_id = ? AND type = 'llm_retry'",
		[summary.runId],
	);
	assert.equal(retryEvents.length, 1);
	const payload = JSON.parse(String(retryEvents[0]?.payload_json));
	assert.equal(payload.class, "schema_validation");
	assert.equal(payload.details.repair, true);
	assert.equal(payload.details.round, 1);
	assert.equal(payload.details.issuesCount, 2);
	const attempts = await dbRows(
		dbUrl,
		"SELECT raw_output, usage_json FROM attempts WHERE run_id = ? ORDER BY attempt_seq",
		[summary.runId],
	);
	assert.equal(attempts.length, 2);
	assert.match(String(attempts[0]?.raw_output), /"candidateId":"a"/);
	assert.match(String(attempts[1]?.raw_output), /"candidateId":"b"/);
	assert.deepEqual(
		attempts.map((row) => JSON.parse(String(row.usage_json)).inputTokens),
		[10, 10],
	);
});

test("retry: failed attempt is a separate row, never silently lost", async () => {
	const dbUrl = tempDbUrl();
	let calls = 0;
	const model = new MockLanguageModelV3({
		provider: "mock",
		modelId: "mock-model-v1",
		doGenerate: async () => {
			calls += 1;
			if (calls === 1) throw new Error("provider exploded");
			return {
				content: [{ type: "text" as const, text: "recovered" }],
				finishReason: { unified: "stop" as const, raw: "stop" },
				usage: USAGE,
				warnings: [],
			};
		},
	});
	const runtime = await createProbeRuntime({ dbUrl });
	const summary = await runtime.runProbe(makeEchoProbe(model), {
		datasetRef: "test-dataset",
		input: { items: ["only"] },
		kind: "smoke",
	});
	await runtime.close();

	assert.equal(summary.status, "done", summary.error);
	// Ретрай принадлежит платформе (model-слой): сбойный вызов — событие
	// llm_retry, успешный итог — одна ok-попытка. Строки "retried" были
	// VoltAgent-уровнем, который молча проглатывал ретраи (2026-11-20).
	const retryEvents = await dbRows(
		dbUrl,
		"SELECT payload_json FROM run_events WHERE run_id = ? AND type = 'llm_retry'",
		[summary.runId],
	);
	assert.equal(retryEvents.length, 1);
	const payload = JSON.parse(String(retryEvents[0]?.payload_json));
	assert.match(payload.message, /provider exploded/);
	assert.equal(payload.attempt, 1);
	const attempts = await dbRows(
		dbUrl,
		"SELECT status, raw_output FROM attempts WHERE run_id = ? ORDER BY attempt_seq",
		[summary.runId],
	);
	assert.equal(attempts.length, 1);
	assert.equal(attempts[0]?.status, "ok");
	assert.equal(attempts[0]?.raw_output, "recovered");
});

test("smoke gate: full run is blocked until a done smoke exists", async () => {
	const dbUrl = tempDbUrl();
	const runtime = await createProbeRuntime({ dbUrl });
	const probe = makeEchoProbe(okModel("hi"));

	await assert.rejects(
		runtime.runProbe(probe, {
			datasetRef: "d",
			input: { items: ["x"] },
			kind: "full",
		}),
		(error: unknown) => error instanceof SmokeGateError,
	);

	const smoke = await runtime.runProbe(probe, {
		datasetRef: "d",
		input: { items: ["x"] },
		kind: "smoke",
	});
	assert.equal(smoke.status, "done", smoke.error);

	const full = await runtime.runProbe(probe, {
		datasetRef: "d",
		input: { items: ["x"] },
		kind: "full",
	});
	assert.equal(full.status, "done", full.error);
	await runtime.close();
});

test("artifacts are append-only: duplicate name in one run throws", async () => {
	const dbUrl = tempDbUrl();
	const client = await createPlatformDb(dbUrl);
	const { Journal } = await import("@aqven/journal");
	const journal = new Journal(client);
	await journal.registerDefinition({
		hash: "h1",
		kind: "probe",
		id: "p",
		version: "1",
		content: {},
	});
	const runId = await journal.startRun({
		probeHash: "h1",
		probeId: "p",
		kind: "smoke",
		datasetRef: "d",
		input: {},
		resolvedPolicy: {},
	});
	await journal.addArtifact(runId, "result", { a: 1 });
	await assert.rejects(journal.addArtifact(runId, "result", { a: 2 }));
	client.close();
});

test("graph serializer: nested parallel steps become children", () => {
	const chain = createWorkflowChain({
		id: "g",
		name: "Graph Test",
		input: z.object({}),
		result: z.any(),
	})
		.andThen({ id: "first", execute: async ({ data }) => data })
		.andAll({
			id: "parallel",
			steps: [
				{
					id: "left",
					execute: async ({ data }: { data: unknown }) => data,
				} as never,
				{
					id: "right",
					execute: async ({ data }: { data: unknown }) => data,
				} as never,
			],
		} as never);
	const graph = serializeWorkflowGraph(chain as never);
	assert.deepEqual(
		graph.nodes.map((node) => node.id),
		["first", "parallel"],
	);
	assert.equal(graph.nodes[1]?.type, "parallel-all");
	assert.deepEqual(
		graph.nodes[1]?.children?.map((node) => node.id),
		["left", "right"],
	);
});

test("platformStep single mode: andThen-compiled, scope journaled, errors contained when collect", async () => {
	const dbUrl = tempDbUrl();
	const probe: ProbeDefinition = {
		id: "test.single",
		version: 1,
		build: ({ agent }) => {
			const llm = agent({
				name: "single-agent",
				instructions: "single",
				model: okModel("fine") as never,
			});
			return createWorkflowChain({
				id: "test.single",
				name: "Test Single",
				input: z.object({ prompt: z.string() }),
				result: z.any(),
			}).andThen(
				platformStep<
					{ prompt: string },
					{ prompt: string },
					{ answer: string }
				>({
					id: "ask",
					pattern: "judge",
					containment: "collect",
					run: async ({ data }) => {
						const result = await llm.generateText(data.prompt);
						return { answer: result.text };
					},
				}) as never,
			) as never;
		},
	};
	const runtime = await createProbeRuntime({ dbUrl });
	const summary = await runtime.runProbe(probe, {
		datasetRef: "d",
		input: { prompt: "ping" },
		kind: "smoke",
	});
	await runtime.close();

	assert.equal(summary.status, "done", summary.error);
	const attempts = await dbRows(
		dbUrl,
		"SELECT stage, status, raw_output FROM attempts WHERE run_id = ?",
		[summary.runId],
	);
	assert.equal(attempts.length, 1);
	assert.equal(attempts[0]?.stage, "ask");
	assert.equal(attempts[0]?.raw_output, "fine");
});

test("policy resolution: CLI > probe > default(max)", () => {
	assert.equal(
		resolvePolicy({
			cli: { concurrency: "manual:3" },
			probe: { concurrency: "safe" },
		}).concurrencyLimit,
		3,
	);
	assert.equal(
		resolvePolicy({ probe: { concurrency: "safe" } }).concurrencyLimit,
		8,
	);
	assert.equal(resolvePolicy({}).concurrencyLimit, 64);
	assert.equal(resolvePolicy({}).maxRetries, 3);
});

test("prepareInput: runner prepares pure workflow input; workflow never sees the dataset path", async () => {
	const dbUrl = tempDbUrl();
	const dir = mkdtempSync(path.join(tmpdir(), "platform-ds-"));
	const datasetFile = path.join(dir, "ds.json");
	writeFileSync(datasetFile, JSON.stringify({ items: ["x", "y", "z"] }));

	const probe = makeEchoProbe(okModel("hello"), {
		id: "test.prepare",
		prepareInput: async (ref) => {
			const dataset = JSON.parse(readFileSync(ref.datasetPath, "utf8")) as {
				items: string[];
			};
			// The smoke limit is a PREPARATION concern, not a workflow one.
			return {
				items:
					ref.limit === undefined
						? dataset.items
						: dataset.items.slice(0, ref.limit),
			};
		},
	});

	const runtime = await createProbeRuntime({ dbUrl });
	const summary = await runtime.runProbe(probe, {
		datasetRef: datasetFile,
		limit: 2,
		kind: "smoke",
	});
	await runtime.close();
	assert.equal(summary.status, "done", summary.error);

	// The limit was applied during preparation: 2 attempts, not 3.
	const attempts = await dbRows(
		dbUrl,
		"SELECT item_key FROM attempts WHERE run_id = ?",
		[summary.runId],
	);
	assert.equal(attempts.length, 2);

	// The journaled run input is the PREPARED pure data — no datasetPath.
	const inputs = await dbRows(
		dbUrl,
		"SELECT input_json FROM run_inputs WHERE run_id = ?",
		[summary.runId],
	);
	const journaled = JSON.parse(String(inputs[0]?.input_json));
	assert.deepEqual(journaled, { items: ["x", "y"] });
	assert.ok(!("datasetPath" in journaled));
});

test("prepareInput: legacy probes without it still receive { datasetPath, limit }", async () => {
	const dbUrl = tempDbUrl();
	const runtime = await createProbeRuntime({ dbUrl });
	const summary = await runtime.runProbe(makeEchoProbe(okModel("hello")), {
		datasetRef: "test-dataset",
		input: { items: ["a"] },
		kind: "smoke",
	});
	await runtime.close();
	assert.equal(summary.status, "done", summary.error);

	const inputs = await dbRows(
		dbUrl,
		"SELECT input_json FROM run_inputs WHERE run_id = ?",
		[summary.runId],
	);
	assert.deepEqual(JSON.parse(String(inputs[0]?.input_json)), {
		items: ["a"],
	});
});

test("attempt timeout: a stalled LLM call fails (retryable), never hangs the run", async () => {
	const dbUrl = tempDbUrl();
	// Модель, которая никогда не отвечает (зависший сокет из продакшна).
	const hangingModel = new MockLanguageModelV3({
		provider: "mock",
		modelId: "hanging-model",
		doGenerate: () => new Promise<never>(() => {}),
	});
	const probe = makeEchoProbe(hangingModel, {
		id: "test.timeout",
		build: ({ agent }) => {
			const llm = agent({
				name: "timeout-agent",
				instructions: "echo",
				model: hangingModel as unknown as string,
				attemptTimeoutMs: 50,
				maxRetries: 0, // мгновенный фейл: проверяем сам таймаут, не ретраи
			});
			return createWorkflowChain({
				id: "test.timeout",
				name: "Test Timeout",
				input: z.object({ items: z.array(z.string()) }),
				result: z.any(),
			}).andForEach(
				batch({
					id: "echo",
					items: (data: { items: string[] }) => data.items,
					itemKey: (item) => item,
					run: async ({ item }) => {
						const result = await llm.generateText(`echo: ${item}`);
						return result.text;
					},
				}) as never,
			) as never;
		},
	});
	const runtime = await createProbeRuntime({ dbUrl });
	const started = Date.now();
	const summary = await runtime.runProbe(probe, {
		datasetRef: "test-dataset",
		input: { items: ["a"] },
		kind: "smoke",
	});
	await runtime.close();
	// Без таймаута этот ран никогда бы не завершился.
	assert.ok(Date.now() - started < 10_000, "run must fail fast, not hang");
	assert.notEqual(summary.status, "running");
	const attempts = await dbRows(
		dbUrl,
		"SELECT status, error FROM attempts WHERE run_id = ?",
		[summary.runId],
	);
	assert.ok(attempts.length > 0);
	assert.ok(
		attempts.some((row) => String(row.error).includes("timed out after 50ms")),
		`attempt error must name the timeout, got: ${JSON.stringify(attempts)}`,
	);
});

test("null workflow result: run fails with failed-step details, evaluate never runs", async () => {
	const dbUrl = tempDbUrl();
	// Workflow, который резолвится с null result (инцидент 2026-11-20:
	// evaluate раньше крашился и маскировал реальную ошибку шага).
	const probe: ProbeDefinition = {
		id: "test.null-result",
		version: 1,
		build: () =>
			createWorkflowChain({
				id: "test.null-result",
				name: "Test Null Result",
				input: z.object({ items: z.array(z.string()) }),
				result: z.any(),
			}).andThen({
				id: "nothing",
				execute: async () => null,
			}) as never,
		evaluate: async () => {
			throw new Error("evaluate must not run on null result");
		},
	};
	const runtime = await createProbeRuntime({ dbUrl });
	const summary = await runtime.runProbe(probe, {
		datasetRef: "test-dataset",
		input: { items: ["a"] },
		kind: "smoke",
	});
	await runtime.close();
	assert.equal(summary.status, "error");
	assert.match(
		summary.error ?? "",
		/workflow produced no result/,
		`run error must name the null result, got: ${summary.error}`,
	);
	assert.ok(
		!(summary.error ?? "").includes("evaluate must not run"),
		"evaluate must be skipped on null result",
	);
});

test("step io over the DB cap: full payload goes to a file, DB keeps a linked marker", async () => {
	const dbUrl = tempDbUrl();
	const big = "x".repeat(300 * 1024); // 300KB > 256KB кап
	const probe: ProbeDefinition = {
		id: "test.big-step-io",
		version: 1,
		build: () =>
			instrumentedChain({
				id: "test.big-step-io",
				name: "Test Big Step IO",
				input: z.object({ items: z.array(z.string()) }),
				result: z.any(),
			}).andThen({
				id: "big",
				execute: async () => ({ blob: big }),
			}) as never,
	};
	const runtime = await createProbeRuntime({ dbUrl });
	const summary = await runtime.runProbe(probe, {
		datasetRef: "test-dataset",
		input: { items: ["a"] },
		kind: "smoke",
	});
	await runtime.close();
	assert.equal(summary.status, "done", summary.error);

	const steps = await dbRows(
		dbUrl,
		"SELECT output_json FROM steps WHERE run_id = ? AND step_id = 'big'",
		[summary.runId],
	);
	const marker = JSON.parse(String(steps[0]?.output_json));
	assert.equal(marker.truncated, true, "marker must flag truncation");
	assert.ok(marker.file, "marker must link the full-payload file");
	assert.ok(marker.head.length <= 4 * 1024);

	// File on disk is authoritative: full zstd-compressed payload, byte-for-byte identical once decoded.
	const { readFileSync, existsSync } = await import("node:fs");
	const { isZstdFrame, readStepIoTextFromCandidates } = await import(
		"./step-io-file"
	);
	const filePath = path.resolve(
		".aqven/runs",
		"test.big-step-io",
		String(marker.file),
	);
	assert.ok(existsSync(filePath), `full-payload file must exist: ${filePath}`);
	assert.ok(
		isZstdFrame(readFileSync(filePath)),
		"new external step I/O file must be Zstandard-compressed on disk",
	);
	const decodedText = await readStepIoTextFromCandidates([filePath]);
	assert.ok(decodedText !== null);
	const full = JSON.parse(decodedText);
	assert.equal(full.blob.length, big.length);
});

test("error registry end-to-end: 500s retry (journaled 'retried' with typed details), then success", async () => {
	const dbUrl = tempDbUrl();
	let calls = 0;
	const flakyModel = new MockLanguageModelV3({
		provider: "mock",
		modelId: "flaky-model",
		doGenerate: async () => {
			calls += 1;
			if (calls <= 2) {
				throw {
					name: "APICallError",
					message: "Upstream error from DeepInfra: Internal server error",
					statusCode: 500,
					responseBody: '{"error":{"message":"upstream OOM"}}',
					isRetryable: true,
				};
			}
			return {
				content: [{ type: "text" as const, text: "recovered" }],
				finishReason: { unified: "stop" as const, raw: "stop" },
				usage: USAGE,
				warnings: [],
			};
		},
	});
	const runtime = await createProbeRuntime({ dbUrl });
	const summary = await runtime.runProbe(makeEchoProbe(flakyModel), {
		datasetRef: "test-dataset",
		input: { items: ["a", "b", "c"] },
		kind: "smoke",
	});
	await runtime.close();
	assert.equal(summary.status, "done", summary.error);

	const retryEvents = await dbRows(
		dbUrl,
		"SELECT payload_json FROM run_events WHERE run_id = ? AND type = 'llm_retry' ORDER BY created_at",
		[summary.runId],
	);
	assert.ok(
		retryEvents.length >= 2,
		`two failed calls must journal llm_retry events, got: ${JSON.stringify(retryEvents.length)}`,
	);
	const details = JSON.parse(String(retryEvents[0]?.payload_json));
	assert.equal(details.class, "upstream_error");
	assert.equal(details.retryable, true);
	assert.equal(details.statusCode, 500);
	assert.ok(
		details.responseBody.includes("upstream OOM"),
		"full body for debugging",
	);
});

test("aggressive retries HTTP 200 network and unknown failures with a bounded budget", async () => {
	const dbUrl = tempDbUrl();
	let calls = 0;
	const flakyModel = new MockLanguageModelV3({
		provider: "mock",
		modelId: "http-200-failures",
		doGenerate: async () => {
			calls += 1;
			if (calls === 1) {
				throw {
					name: "APICallError",
					message: "Failed to process successful response",
					statusCode: 200,
					isRetryable: false,
				};
			}
			if (calls === 2) {
				throw {
					name: "APICallError",
					message: "Forbidden",
					statusCode: 200,
					isRetryable: false,
				};
			}
			return {
				content: [{ type: "text" as const, text: "recovered" }],
				finishReason: { unified: "stop" as const, raw: "stop" },
				usage: USAGE,
				warnings: [],
			};
		},
	});
	const runtime = await createProbeRuntime({ dbUrl });
	const summary = await runtime.runProbe(
		makeEchoProbe(flakyModel, {
			defaultPolicy: { retry: "aggressive" },
		}),
		{
			datasetRef: "test-dataset",
			input: { items: ["a"] },
			kind: "smoke",
		},
	);
	await runtime.close();
	assert.equal(summary.status, "done", summary.error);
	assert.equal(calls, 3);
	const retryEvents = await dbRows(
		dbUrl,
		"SELECT payload_json FROM run_events WHERE run_id = ? AND type = 'llm_retry' ORDER BY created_at",
		[summary.runId],
	);
	assert.deepEqual(
		retryEvents.map((row) => JSON.parse(String(row.payload_json)).class),
		["network", "unknown"],
	);
	for (const event of retryEvents) {
		const details = JSON.parse(String(event.payload_json));
		assert.equal(details.retryable, true);
		assert.equal(details.retryBudget, "bounded");
	}
});

test("aggressive retry keeps trying rate limits until success", async () => {
	const dbUrl = tempDbUrl();
	let calls = 0;
	const overloadedModel = new MockLanguageModelV3({
		provider: "mock",
		modelId: "overloaded-model",
		doGenerate: async () => {
			calls += 1;
			if (calls <= 7) {
				throw {
					name: "APICallError",
					message: "DeepInfra is temporarily rate-limited upstream",
					statusCode: 429,
					responseHeaders: { "retry-after": "0.001" },
					responseBody: '{"error":{"message":"engine_overloaded"}}',
					isRetryable: true,
				};
			}
			return {
				content: [{ type: "text" as const, text: "recovered" }],
				finishReason: { unified: "stop" as const, raw: "stop" },
				usage: USAGE,
				warnings: [],
			};
		},
	});
	const runtime = await createProbeRuntime({
		dbUrl,
		llmQueue: {
			defaultLimit: { capacity: 1 },
			baseCooldownMs: 1,
		} as never,
	});
	const summary = await runtime.runProbe(
		makeEchoProbe(overloadedModel, {
			defaultPolicy: { retry: "aggressive" },
		}),
		{
			datasetRef: "test-dataset",
			input: { items: ["a"] },
			kind: "smoke",
		},
	);
	await runtime.close();
	assert.equal(summary.status, "done", summary.error);
	assert.equal(
		calls,
		8,
		"seven 429 responses must not exhaust aggressive retry",
	);
	assert.equal(
		(summary as { rateLimitedRetries?: number }).rateLimitedRetries,
		7,
		"recovered 429s must remain visible to adaptive scheduling",
	);
	const retryEvents = await dbRows(
		dbUrl,
		"SELECT payload_json FROM run_events WHERE run_id = ? AND type = 'llm_retry' ORDER BY created_at",
		[summary.runId],
	);
	assert.equal(retryEvents.length, 7);
	for (const event of retryEvents) {
		const details = JSON.parse(String(event.payload_json));
		assert.equal(details.class, "rate_limited");
		assert.equal(details.retryBudget, "until_success");
	}
});
