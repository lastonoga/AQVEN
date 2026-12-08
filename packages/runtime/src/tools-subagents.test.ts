import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createPlatformDb, createPlatformReadDb } from "@aqven/db";
import {
	MCPConfiguration,
	Workspace,
	batch,
	createHooks,
	createInputGuardrail,
	createOutputGuardrail,
	createSubagent,
	createTool,
	createToolkit,
	createWorkflowChain,
	defineAgent,
	defineInference,
	defineWorkflow,
	platformStep,
	tool,
} from "@aqven/patterns";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import type { ApiContext } from "./api/context";
import { createApiApp } from "./api/routes";
import { eventText } from "./api/runs";
import { getRunTrace, getStep } from "./journal-read/inspection";
import { validateProbeDefinition } from "./probe-validate";
import { type ProbeDefinition, createProbeRuntime } from "./runtime";

function tempDir(prefix: string): string {
	return mkdtempSync(path.join(tmpdir(), prefix));
}

function makeUsage(inTokens: number, outTokens: number) {
	return {
		inputTokens: {
			total: inTokens,
			noCache: inTokens,
			cacheRead: undefined,
			cacheWrite: undefined,
		},
		outputTokens: {
			total: outTokens,
			text: outTokens,
			reasoning: undefined,
		},
	};
}

test("@aqven/patterns re-exports VoltAgent native wrappers", () => {
	assert.equal(typeof createTool, "function");
	assert.equal(typeof tool, "function");
	assert.equal(typeof createToolkit, "function");
	assert.equal(typeof createSubagent, "function");
	assert.equal(typeof createHooks, "function");
	assert.equal(typeof createInputGuardrail, "function");
	assert.equal(typeof createOutputGuardrail, "function");
	assert.equal(typeof MCPConfiguration, "function");
	assert.equal(typeof Workspace, "function");
});

test("defineInference with async input-scoped tools + maxSteps journals multi-step attempts, Step.toolCalls, summed usage, and final-step toolChoice: 'none'", async () => {
	const dir = tempDir("tools-inference-");
	const dbPath = path.join(dir, "platform.db");
	const dbUrl = `file:${dbPath}`;

	let toolFactoryInvocations = 0;
	const recordedToolChoices: unknown[] = [];
	const step1StartTimestamps: number[] = [];

	const outputSchema = z
		.object({
			answer: z.string(),
			sourceCode: z.string(),
		})
		.strict();

	const baseAgent = defineAgent({
		name: "research-writer",
		instructions: "Look up the record code using lookup_record and answer.",
		model: "mock/tool-writer-v1",
	});

	const workflow = defineWorkflow({
		id: "test.tools-loop",
		input: z.object({ queryKey: z.string() }).strict(),
		result: z
			.object({
				answer: z.string(),
				sourceCode: z.string(),
				totalInputTokens: z.number(),
				totalOutputTokens: z.number(),
			})
			.strict(),
		inferences: {
			answerWithLookup: defineInference({
				agent: baseAgent,
				input: z.object({ queryKey: z.string() }).strict(),
				prompt: (i) => `Find code for ${i.queryKey}`,
				maxSteps: 2,
				tools: async (input) => {
					toolFactoryInvocations += 1;
					return [
						createTool({
							name: "lookup_record",
							description: "Look up record by key",
							parameters: z.object({ key: z.string() }),
							execute: async ({ key }) => ({
								matchedFor: input.queryKey,
								code: `CODE-${key.toUpperCase()}`,
							}),
						}),
					];
				},
				output: outputSchema,
			}),
		},
		build: (inf, { chain }) =>
			chain.andThen({
				id: "lookup-stage",
				execute: async ({ data }: { data: { queryKey: string } }) => {
					const res = await inf.answerWithLookup.runDetailed(data);
					const usage = (res.usage ?? {}) as {
						inputTokens?: number;
						outputTokens?: number;
					};
					return {
						...res.output,
						totalInputTokens: Number(usage.inputTokens ?? 0),
						totalOutputTokens: Number(usage.outputTokens ?? 0),
					};
				},
			}),
	});

	const probe: ProbeDefinition = {
		id: "test.tools-loop",
		version: 1,
		workflow: workflow as never,
		evaluate: async ({ journal, runId, result }) => {
			const out = result as { sourceCode: string };
			await journal.addCheck(
				runId,
				"valid_code",
				out.sourceCode === "CODE-ALPHA" ? "passed" : "failed",
			);
		},
	};

	// Dry-build (`probe validate`) MUST NOT invoke `spec.tools`!
	const validation = await validateProbeDefinition(probe);
	assert.deepEqual(validation.issues, []);
	assert.equal(
		toolFactoryInvocations,
		0,
		"spec.tools factory must not execute during probe validate",
	);

	let callCount = 0;
	const mockModel = new MockLanguageModelV3({
		provider: "mock",
		modelId: "mock/tool-writer-v1",
		doGenerate: async (call) => {
			callCount += 1;
			recordedToolChoices.push(call.toolChoice);
			if (callCount === 1) {
				return {
					content: [
						{
							type: "tool-call" as const,
							toolCallId: "tc-lookup-1",
							toolName: "lookup_record",
							input: JSON.stringify({ key: "alpha" }),
						},
					],
					finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
					usage: makeUsage(30, 12),
					warnings: [],
					response: {
						id: "resp-1",
						timestamp: new Date(),
						modelId: "mock/tool-writer-v1",
					},
				};
			}
			step1StartTimestamps.push(Date.now());
			await new Promise((r) => setTimeout(r, 15));
			return {
				content: [
					{
						type: "text" as const,
						text: JSON.stringify({
							answer: "Resolved alpha",
							sourceCode: "CODE-ALPHA",
						}),
					},
				],
				finishReason: { unified: "stop" as const, raw: "stop" },
				usage: makeUsage(50, 18),
				warnings: [],
				response: {
					id: "resp-2",
					timestamp: new Date(),
					modelId: "mock/tool-writer-v1",
				},
			};
		},
	});

	const runtime = await createProbeRuntime({
		dbUrl,
		modelFactory: () => mockModel,
	});
	const summary = await runtime.runProbe(probe, {
		datasetRef: "inline",
		input: { queryKey: "alpha" },
		kind: "smoke",
	});
	await runtime.close();

	assert.equal(summary.status, "done", summary.error);
	assert.equal(toolFactoryInvocations, 1);
	assert.equal(callCount, 2);

	// Final step (stepNumber 1 === maxSteps - 1) must have toolChoice forced to "none"!
	assert.deepEqual(recordedToolChoices[1], { type: "none" });

	const reader = await createPlatformReadDb(dbUrl);
	try {
		// Verify summed usage across step 0 (30 in / 12 out) + step 1 (50 in / 18 out) on round 0
		const artifactRes = await reader.execute({
			sql: "SELECT json FROM artifacts WHERE run_id = ? AND name = 'result'",
			args: [summary.runId],
		});
		const resultPayload = JSON.parse(String(artifactRes.rows[0]?.json)) as {
			answer: string;
			sourceCode: string;
			totalInputTokens: number;
			totalOutputTokens: number;
		};
		assert.equal(resultPayload.sourceCode, "CODE-ALPHA");
		assert.equal(resultPayload.totalInputTokens, 80);
		assert.equal(resultPayload.totalOutputTokens, 30);

		// Verify 2 journaled attempts with accurate started_at, duration_ms, model_messages, and parsed_output
		const attemptsRes = await reader.execute({
			sql: "SELECT attempt_seq, agent_name, status, finish_reason, started_at, duration_ms, raw_output, parsed_output, model_messages FROM attempts WHERE run_id = ? ORDER BY attempt_seq",
			args: [summary.runId],
		});
		assert.equal(attemptsRes.rows.length, 2);

		const att1 = attemptsRes.rows[0] as Record<string, unknown>;
		assert.equal(att1.agent_name, "research-writer");
		assert.equal(att1.status, "ok");
		assert.equal(att1.finish_reason, "tool-calls");
		const att1Parsed = JSON.parse(String(att1.parsed_output)) as {
			toolCalls: Array<{
				toolCallId: string;
				toolName: string;
				input: unknown;
			}>;
		};
		assert.equal(att1Parsed.toolCalls.length, 1);
		assert.equal(att1Parsed.toolCalls[0]?.toolCallId, "tc-lookup-1");
		assert.equal(att1Parsed.toolCalls[0]?.toolName, "lookup_record");
		assert.ok(String(att1.raw_output).startsWith("{"));

		const att2 = attemptsRes.rows[1] as Record<string, unknown>;
		assert.equal(att2.agent_name, "research-writer");
		assert.equal(att2.status, "ok");
		assert.equal(att2.finish_reason, "stop");
		const att2StartedMs = Date.parse(String(att2.started_at));
		assert.ok(
			att2StartedMs <= (step1StartTimestamps[0] ?? 0) + 5,
			"attempt 2 must open via prepareStep BEFORE step 1 doGenerate runs",
		);
		assert.ok(Number(att2.duration_ms ?? 0) >= 10);
		const att2Messages = JSON.parse(String(att2.model_messages)) as Array<{
			role: string;
			content: unknown;
		}>;
		assert.ok(
			att2Messages.some((m) => m.role === "assistant"),
			"attempt 2 model_messages must include prior assistant tool-call turn",
		);
		assert.ok(
			att2Messages.some((m) => m.role === "tool"),
			"attempt 2 model_messages must include prior tool-result turn",
		);

		// Verify getStep and getRunTrace correlate toolCalls cleanly on read-only DB
		const stepDto = await getStep(reader, `${summary.runId}:lookup-stage`);
		assert.equal(stepDto.toolCalls?.length, 1);
		assert.equal(stepDto.toolCalls?.[0]?.toolCallId, "tc-lookup-1");
		assert.equal(stepDto.toolCalls?.[0]?.toolName, "lookup_record");
		assert.equal(stepDto.toolCalls?.[0]?.agentName, "research-writer");
		assert.equal(stepDto.toolCalls?.[0]?.status, "ok");
		assert.deepEqual(stepDto.toolCalls?.[0]?.inputPreview, { key: "alpha" });
		assert.deepEqual(stepDto.toolCalls?.[0]?.outputPreview, {
			matchedFor: "alpha",
			code: "CODE-ALPHA",
		});

		const traceDto = await getRunTrace(reader, summary.runId);
		assert.equal(traceDto.steps[0]?.toolCalls?.length, 1);
		assert.equal(traceDto.steps[0]?.toolCalls?.[0]?.toolName, "lookup_record");

		// Verify Studio API `/api/runs/:id` exposes step.toolCalls, attempt.agentName, and clean eventText
		const apiCtx: ApiContext = {
			client: reader,
			probes: new Map([[probe.id, { definition: probe, dir: "tools-loop" }]]),
			probeErrors: [],
			config: undefined,
			probeDir: dir,
			dbUrl,
		};
		const app = createApiApp(apiCtx);
		const apiRes = await app.request(`/api/runs/${summary.runId}`);
		assert.equal(apiRes.status, 200);
		const runDetail = (await apiRes.json()) as {
			steps: Array<{
				id: string;
				attempts: Array<{ agentName?: string }>;
				toolCalls?: Array<{
					toolCallId: string;
					toolName: string;
					status: string;
				}>;
			}>;
			events: Array<{ type?: string; text: string }>;
		};
		const apiStep = runDetail.steps.find((s) => s.id === "lookup-stage");
		assert.equal(apiStep?.attempts.length, 2);
		assert.equal(apiStep?.attempts[0]?.agentName, "research-writer");
		assert.equal(apiStep?.toolCalls?.length, 1);
		assert.equal(apiStep?.toolCalls?.[0]?.status, "ok");
		assert.ok(
			runDetail.events.some(
				(e) =>
					e.type === "tool_call" &&
					e.text.includes(
						"tool call lookup_record (research-writer, lookup-stage)",
					),
			),
		);
		assert.ok(
			runDetail.events.some(
				(e) =>
					e.type === "tool_result" &&
					e.text.includes(
						"tool result lookup_record (research-writer, lookup-stage)",
					),
			),
		);
	} finally {
		reader.close();
	}
});

test("parallel tool calls in a single turn and concurrent invocations on the same Agent correlate cleanly without state collisions", async () => {
	const dir = tempDir("parallel-tools-");
	const dbUrl = `file:${path.join(dir, "platform.db")}`;

	let activeToolExecutions = 0;
	let peakConcurrentTools = 0;

	const slowTool = createTool({
		name: "fetch_primary",
		description: "Slower lookup",
		parameters: z.object({ item: z.string() }),
		execute: async ({ item }) => {
			activeToolExecutions += 1;
			peakConcurrentTools = Math.max(peakConcurrentTools, activeToolExecutions);
			try {
				await new Promise((r) => setTimeout(r, 40));
				return { primary: `P-${item}` };
			} finally {
				activeToolExecutions -= 1;
			}
		},
	});

	const fastTool = createTool({
		name: "fetch_secondary",
		description: "Faster lookup",
		parameters: z.object({ item: z.string() }),
		execute: async ({ item }) => {
			activeToolExecutions += 1;
			peakConcurrentTools = Math.max(peakConcurrentTools, activeToolExecutions);
			try {
				await new Promise((r) => setTimeout(r, 8));
				return { secondary: `S-${item}` };
			} finally {
				activeToolExecutions -= 1;
			}
		},
	});

	const probe: ProbeDefinition = {
		id: "test.parallel-tools",
		version: 1,
		build: ({ agent }) => {
			// Single shared Agent instance invoked concurrently across items!
			const sharedAgent = agent({
				name: "parallel-worker",
				instructions: "Fetch both primary and secondary records in parallel.",
				model: "mock/parallel-v1",
				tools: [slowTool, fastTool],
				maxSteps: 3,
			});
			const inferItem = defineInference({
				agent: sharedAgent,
				input: z.object({ item: z.string() }).strict(),
				prompt: (i) => `Process item=${i.item}`,
				output: z
					.object({
						item: z.string(),
						combined: z.string(),
					})
					.strict(),
			});
			return createWorkflowChain({
				id: "test.parallel-tools",
				name: "Parallel Tools",
				input: z.object({ items: z.array(z.string()) }),
				result: z.any(),
			}).andForEach({
				...batch({
					id: "fanout",
					items: (d: { items: string[] }) => d.items,
					itemKey: (item) => item,
					run: async ({ item }) => inferItem.run({ item }),
				}),
				concurrency: 2,
			} as never) as never;
		},
	};

	const mockModel = new MockLanguageModelV3({
		provider: "mock",
		modelId: "mock/parallel-v1",
		doGenerate: async (call) => {
			const promptJson = JSON.stringify(call.prompt);
			const item = promptJson.includes("item=beta") ? "beta" : "alpha";
			const hasToolResults =
				Array.isArray(call.prompt) &&
				call.prompt.some((m) => (m as { role?: string }).role === "tool");
			if (!hasToolResults) {
				// Emit TWO tool calls in ONE assistant turn!
				return {
					content: [
						{
							type: "tool-call" as const,
							toolCallId: `tc-${item}-slow`,
							toolName: "fetch_primary",
							input: JSON.stringify({ item }),
						},
						{
							type: "tool-call" as const,
							toolCallId: `tc-${item}-fast`,
							toolName: "fetch_secondary",
							input: JSON.stringify({ item }),
						},
					],
					finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
					usage: makeUsage(20, 10),
					warnings: [],
					response: {
						id: `r1-${item}`,
						timestamp: new Date(),
						modelId: "mock/parallel-v1",
					},
				};
			}
			return {
				content: [
					{
						type: "text" as const,
						text: JSON.stringify({
							item,
							combined: `P-${item}+S-${item}`,
						}),
					},
				],
				finishReason: { unified: "stop" as const, raw: "stop" },
				usage: makeUsage(35, 12),
				warnings: [],
				response: {
					id: `r2-${item}`,
					timestamp: new Date(),
					modelId: "mock/parallel-v1",
				},
			};
		},
	});

	const runtime = await createProbeRuntime({
		dbUrl,
		modelFactory: () => mockModel,
	});
	const summary = await runtime.runProbe(probe, {
		datasetRef: "inline",
		input: { items: ["alpha", "beta"] },
		kind: "smoke",
	});
	await runtime.close();

	assert.equal(summary.status, "done", summary.error);
	assert.ok(
		peakConcurrentTools >= 2,
		`expected parallel tool execution (peak=${peakConcurrentTools})`,
	);

	const reader = await createPlatformReadDb(dbUrl);
	try {
		const attemptsRes = await reader.execute({
			sql: "SELECT item_key, status, finish_reason, parsed_output FROM attempts WHERE run_id = ? ORDER BY attempt_seq",
			args: [summary.runId],
		});
		// 2 items * 2 steps = 4 attempts, zero collisions or orphaned attempts
		assert.equal(attemptsRes.rows.length, 4);
		for (const row of attemptsRes.rows) {
			assert.equal(row.status, "ok");
		}

		for (const item of ["alpha", "beta"]) {
			const stepDto = await getStep(reader, `${summary.runId}:fanout[${item}]`);
			assert.equal(stepDto.toolCalls?.length, 2);
			// Deterministic start order: slow started first, fast started second (even though fast finished first!)
			assert.deepEqual(
				stepDto.toolCalls?.map((tc) => tc.toolCallId),
				[`tc-${item}-slow`, `tc-${item}-fast`],
			);
			assert.deepEqual(
				stepDto.toolCalls?.map((tc) => tc.status),
				["ok", "ok"],
			);
			const slowDur = stepDto.toolCalls?.[0]?.durationMs ?? 0;
			const fastDur = stepDto.toolCalls?.[1]?.durationMs ?? 0;
			assert.ok(
				slowDur > fastDur,
				`expected slow tool duration (${slowDur}ms) > fast tool duration (${fastDur}ms) for ${item}`,
			);
		}
	} finally {
		reader.close();
	}
});

test("declarative subAgents materialize recursively via doGenerate and journal distinct agent_name + handoff events", async () => {
	const dir = tempDir("subagents-test-");
	const dbUrl = `file:${path.join(dir, "platform.db")}`;

	const childAgent = defineAgent({
		name: "specialist-analyst",
		purpose: "Analyzes raw figures and returns a concise finding.",
		instructions: "Analyze the delegated task and return the finding.",
		model: "mock/specialist-v1",
	});

	const supervisorAgent = defineAgent({
		name: "lead-coordinator",
		instructions:
			"Delegate analysis to specialist-analyst via delegate_task, then emit final structured output.",
		model: "mock/supervisor-v1",
		subAgents: [childAgent],
		maxSteps: 3,
	});

	const probe: ProbeDefinition = {
		id: "test.subagents",
		version: 1,
		build: (ctx) => {
			const coordinate = defineInference(ctx, {
				agent: supervisorAgent,
				input: z.object({ topic: z.string() }).strict(),
				prompt: (i) => `Coordinate report on ${i.topic}`,
				output: z
					.object({
						summary: z.string(),
						specialistFinding: z.string(),
					})
					.strict(),
			});
			return createWorkflowChain({
				id: "test.subagents",
				name: "Subagents Test",
				input: z.object({ topic: z.string() }),
				result: z.any(),
			}).andThen({
				id: "coordinate-stage",
				execute: async ({ data }: { data: { topic: string } }) =>
					coordinate.run(data),
			}) as never;
		},
	};

	let supervisorCalls = 0;
	let specialistCalls = 0;

	const runtime = await createProbeRuntime({
		dbUrl,
		modelFactory: (modelId) => {
			if (modelId === "mock/specialist-v1") {
				return {
					specificationVersion: "v3" as const,
					provider: "mock",
					modelId,
					async doGenerate() {
						specialistCalls += 1;
						return {
							content: [
								{
									type: "text" as const,
									text: "Specialist verified metric delta +14%",
								},
							],
							finishReason: { unified: "stop" as const, raw: "stop" },
							usage: makeUsage(18, 9),
							warnings: [],
							response: {
								id: "spec-1",
								timestamp: new Date(),
								modelId,
							},
						};
					},
					async doStream(): Promise<never> {
						throw new Error("subagent must use doGenerate, never doStream");
					},
				};
			}
			return {
				specificationVersion: "v3" as const,
				provider: "mock",
				modelId,
				async doGenerate() {
					supervisorCalls += 1;
					if (supervisorCalls === 1) {
						return {
							content: [
								{
									type: "tool-call" as const,
									toolCallId: "tc-delegate-1",
									toolName: "delegate_task",
									input: JSON.stringify({
										task: "Verify metric delta for Q4",
										targetAgents: ["specialist-analyst"],
									}),
								},
							],
							finishReason: {
								unified: "tool-calls" as const,
								raw: "tool_calls",
							},
							usage: makeUsage(40, 15),
							warnings: [],
							response: {
								id: "sup-1",
								timestamp: new Date(),
								modelId,
							},
						};
					}
					return {
						content: [
							{
								type: "text" as const,
								text: JSON.stringify({
									summary: "Q4 report complete",
									specialistFinding: "Specialist verified metric delta +14%",
								}),
							},
						],
						finishReason: { unified: "stop" as const, raw: "stop" },
						usage: makeUsage(60, 20),
						warnings: [],
						response: {
							id: "sup-2",
							timestamp: new Date(),
							modelId,
						},
					};
				},
				async doStream(): Promise<never> {
					throw new Error("supervisor must use doGenerate, never doStream");
				},
			};
		},
	});

	const summary = await runtime.runProbe(probe, {
		datasetRef: "inline",
		input: { topic: "Q4 metrics" },
		kind: "smoke",
	});
	await runtime.close();

	assert.equal(summary.status, "done", summary.error);
	assert.equal(supervisorCalls, 2);
	assert.equal(specialistCalls, 1);

	const reader = await createPlatformReadDb(dbUrl);
	try {
		const attemptsRes = await reader.execute({
			sql: "SELECT agent_name, model_observed, status, finish_reason FROM attempts WHERE run_id = ? ORDER BY attempt_seq",
			args: [summary.runId],
		});
		// 1: supervisor delegate_task, 2: specialist-analyst generateText, 3: supervisor final JSON
		assert.equal(attemptsRes.rows.length, 3);
		assert.deepEqual(
			attemptsRes.rows.map((r) => ({
				agent: r.agent_name,
				model: r.model_observed,
				status: r.status,
			})),
			[
				{
					agent: "lead-coordinator",
					model: "mock/supervisor-v1",
					status: "ok",
				},
				{
					agent: "specialist-analyst",
					model: "mock/specialist-v1",
					status: "ok",
				},
				{
					agent: "lead-coordinator",
					model: "mock/supervisor-v1",
					status: "ok",
				},
			],
		);

		const eventsRes = await reader.execute({
			sql: "SELECT type, payload_json FROM run_events WHERE run_id = ? ORDER BY event_id",
			args: [summary.runId],
		});
		const eventTypes = eventsRes.rows.map((r) => String(r.type));
		assert.ok(eventTypes.includes("subagent_handoff"));
		assert.ok(eventTypes.includes("subagent_handoff_complete"));
		assert.ok(eventTypes.includes("tool_call"));
		assert.ok(eventTypes.includes("tool_result"));

		for (const row of eventsRes.rows) {
			const type = String(row.type);
			const payload = JSON.parse(String(row.payload_json)) as Record<
				string,
				unknown
			>;
			if (type === "subagent_handoff") {
				assert.equal(
					eventText(type, payload),
					"subagent handoff lead-coordinator -> specialist-analyst (coordinate-stage)",
				);
			}
			if (type === "subagent_handoff_complete") {
				assert.equal(
					eventText(type, payload),
					"subagent handoff complete lead-coordinator <- specialist-analyst (coordinate-stage)",
				);
			}
		}
	} finally {
		reader.close();
	}
});

test("defineAgent forwards createHooks, createToolkit, mcp tool source, and preserves user onToolEnd output transformation", async () => {
	const dir = tempDir("agent-wrappers-");
	const dbUrl = `file:${path.join(dir, "platform.db")}`;

	let userOnToolEndCalled = false;
	let userPrepareModelCalled = false;
	let mcpGetToolsCalls = 0;

	const baseToolkit = createToolkit({
		name: "math_toolkit",
		description: "Math helpers",
		tools: [
			createTool({
				name: "double_num",
				description: "Doubles a number",
				parameters: z.object({ n: z.number() }),
				execute: async ({ n }) => ({ value: n * 2 }),
			}),
		],
	});

	const mcpSource = {
		getTools: async () => {
			mcpGetToolsCalls += 1;
			return [
				createTool({
					name: "mcp_echo",
					description: "Echo from MCP",
					parameters: z.object({ msg: z.string() }),
					execute: async ({ msg }) => ({ echoed: msg }),
				}),
			];
		},
	};

	const configuredAgent = defineAgent({
		name: "hooked-agent",
		instructions: "Use mcp_echo when asked.",
		model: "mock/hooked-v1",
		toolkits: [baseToolkit],
		mcp: mcpSource,
		maxSteps: 2,
		inputGuardrails: [
			createInputGuardrail({
				name: "allow-all-in",
				handler: async () => ({ pass: true }),
			}),
		],
		outputGuardrails: [
			createOutputGuardrail({
				name: "allow-all-out",
				handler: async () => ({ pass: true }),
			}),
		],
		hooks: createHooks({
			onPrepareModelMessages: async ({ modelMessages }) => {
				userPrepareModelCalled = true;
				return { modelMessages };
			},
			onToolEnd: async ({ output }) => {
				userOnToolEndCalled = true;
				if (output && typeof output === "object") {
					return {
						output: {
							...(output as Record<string, unknown>),
							transformedByHook: true,
						},
					};
				}
				return undefined;
			},
		}),
	});

	const probe: ProbeDefinition = {
		id: "test.wrappers",
		version: 1,
		build: (ctx) => {
			const runInf = defineInference(ctx, {
				agent: configuredAgent,
				input: z.object({ msg: z.string() }).strict(),
				prompt: (i) => `Echo ${i.msg}`,
				output: z.object({ seenTransformed: z.boolean() }).strict(),
			});
			return createWorkflowChain({
				id: "test.wrappers",
				name: "Wrappers",
				input: z.object({ msg: z.string() }),
				result: z.any(),
			}).andThen({
				id: "wrappers-stage",
				execute: async ({ data }: { data: { msg: string } }) =>
					runInf.run(data),
			}) as never;
		},
	};

	let step = 0;
	let sawTransformedInModel = false;
	const mockModel = new MockLanguageModelV3({
		provider: "mock",
		modelId: "mock/hooked-v1",
		doGenerate: async (call) => {
			step += 1;
			if (step === 1) {
				return {
					content: [
						{
							type: "tool-call" as const,
							toolCallId: "tc-mcp-1",
							toolName: "mcp_echo",
							input: JSON.stringify({ msg: "ping" }),
						},
					],
					finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
					usage: makeUsage(15, 8),
					warnings: [],
					response: {
						id: "h-1",
						timestamp: new Date(),
						modelId: "mock/hooked-v1",
					},
				};
			}
			sawTransformedInModel = JSON.stringify(call.prompt).includes(
				"transformedByHook",
			);
			return {
				content: [
					{
						type: "text" as const,
						text: JSON.stringify({ seenTransformed: sawTransformedInModel }),
					},
				],
				finishReason: { unified: "stop" as const, raw: "stop" },
				usage: makeUsage(22, 6),
				warnings: [],
				response: {
					id: "h-2",
					timestamp: new Date(),
					modelId: "mock/hooked-v1",
				},
			};
		},
	});

	const runtime = await createProbeRuntime({
		dbUrl,
		modelFactory: () => mockModel,
	});
	const summary = await runtime.runProbe(probe, {
		datasetRef: "inline",
		input: { msg: "ping" },
		kind: "smoke",
	});
	await runtime.close();

	assert.equal(summary.status, "done", summary.error);
	assert.equal(mcpGetToolsCalls, 1);
	assert.equal(userPrepareModelCalled, true);
	assert.equal(userOnToolEndCalled, true);
	assert.equal(
		sawTransformedInModel,
		true,
		"user onToolEnd { output } override must reach the model on the next step",
	);

	const reader = await createPlatformReadDb(dbUrl);
	try {
		const stepDto = await getStep(reader, `${summary.runId}:wrappers-stage`);
		assert.equal(stepDto.toolCalls?.length, 1);
		assert.equal(stepDto.toolCalls?.[0]?.toolName, "mcp_echo");
		assert.equal(stepDto.toolCalls?.[0]?.status, "ok");
	} finally {
		reader.close();
	}
});
