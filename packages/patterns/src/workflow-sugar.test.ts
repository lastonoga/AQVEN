import assert from "node:assert/strict";
import { test } from "node:test";
import { withScope } from "@aqven/core";
import {
	embeddingMatcher,
	normalizedMatcher,
	stemExtractor,
} from "@aqven/matching";
import {
	type Agent,
	AgentRegistry,
	InMemoryObservabilityAdapter,
	createVoltAgentObservability,
} from "@voltagent/core";
import { z } from "zod";
import { applyPartition } from "./apply-partition";
import { defineWorkflow } from "./define-workflow";
import {
	allowedField,
	buildDivergent,
	exactCoverage,
	prepareJsonItems,
} from "./index";
import {
	type InferenceSpec,
	defineAgent,
	defineInference,
	definePrompt,
} from "./inference";
import { buildMerge } from "./merge";
import { createWorkflowChain } from "./workflow";

AgentRegistry.getInstance().setGlobalObservability(
	createVoltAgentObservability({
		storage: new InMemoryObservabilityAdapter({ cleanupIntervalMs: 0 }),
		voltOpsSync: { sampling: { strategy: "never" } },
	} as never),
);

const POLICY = {
	concurrency: "sequential",
	concurrencyLimit: 1,
	retry: "none",
	maxRetries: 0,
} as const;

function mockAgent(outputs: unknown[]) {
	const calls: unknown[] = [];
	const callOpts: unknown[] = [];
	const agent = {
		generateText: async (input: unknown, options?: unknown) => {
			calls.push(input);
			callOpts.push(options);
			return {
				output: outputs[calls.length - 1],
				usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
			};
		},
	} as unknown as Agent;
	return { agent, calls, callOpts };
}

test("defineWorkflow infers deps from inferences and chain exposes initialInput, steps, and emit", async () => {
	const inputSchema = z.object({
		dataset: z.string(),
		items: z.array(z.string()),
	});
	const resultSchema = z.object({
		dataset: z.string(),
		writerIds: z.array(z.string()),
		mergedCount: z.number(),
		finalText: z.string(),
	});
	const writerOutSchema = z.object({ text: z.string() });
	const criticOutSchema = z.object({ approved: z.boolean() });

	const writerA = mockAgent([{ text: "Alpha" }]);
	const writerB = mockAgent([{ text: "Alpha" }]);
	const terminal = mockAgent([{ text: "Draft" }, { text: "Revised" }]);
	const critic = mockAgent([{ approved: false }, { approved: true }]);

	const proposeA: InferenceSpec<{ items: string[] }, { text: string }> = {
		agent: writerA.agent,
		prompt: (i) => `propose-a:${i.items.join(",")}`,
		output: writerOutSchema,
	};
	const proposeB: InferenceSpec<{ items: string[] }, { text: string }> = {
		agent: writerB.agent,
		prompt: (i) => `propose-b:${i.items.join(",")}`,
		output: writerOutSchema,
	};
	const writeTerminal: InferenceSpec<
		{ candidates: string[] },
		{ text: string }
	> = {
		agent: terminal.agent,
		prompt: (i) => `terminal:${i.candidates.join(",")}`,
		output: writerOutSchema,
	};
	const critique: InferenceSpec<{ draft: string }, { approved: boolean }> = {
		agent: critic.agent,
		prompt: (i) => `critic-rubric:${i.draft}`,
		output: criticOutSchema,
	};

	// Zero explicit generics, zero manual `interface Deps`!
	const workflow = defineWorkflow({
		id: "test.sugar",
		name: "Sugar Test",
		input: inputSchema,
		result: resultSchema,
		inferences: { proposeA, proposeB, writeTerminal, critique },
		build: (deps, { chain }) =>
			chain
				.andDivergent({
					id: "diverge",
					input: ({ data }) => ({ items: data.items }),
					writers: (w) => [
						w({ id: "a", inference: deps.proposeA }),
						w({ id: "b", inference: deps.proposeB }),
					],
				})
				.andThen({
					id: "flatten",
					execute: ({ data }) => data.variants.map((v) => v.output.text),
				})
				.andMerge({
					id: "converge",
					fields: {
						stem: {
							extractor: stemExtractor(),
							matcher: embeddingMatcher({ threshold: 0.9 }),
						},
						norm: { matcher: normalizedMatcher() },
					},
					output: (res) => ({
						candidates: [
							...res.matched.map((g) => g.items[0] as string),
							...res.unmatched.map((u) => u.item),
						],
					}),
				})
				.andCriticLoop({
					id: "review",
					maxIterations: 3,
					stopOnRepeat: true,
					writer: {
						inference: deps.writeTerminal,
						input: ({ data }) => ({ candidates: data.candidates }),
					},
					critic: {
						inference: deps.critique,
						input: ({ state }) => ({ draft: state.writerOutput.text }),
						isComplete: ({ output }) => output.approved,
					},
				})
				.andThen({
					id: "collect",
					execute: async ({ data, initialInput, steps, emit }) => {
						await emit("custom_audit", {
							count: steps.converge.candidates.length,
						});
						return {
							dataset: initialInput.dataset,
							writerIds: steps.diverge.variants.map((v) => v.writerId),
							mergedCount: steps.converge.candidates.length,
							finalText: data.state.writerOutput.text,
						};
					},
				}),
	});

	const embedCalls: string[][] = [];
	const embedder = async (texts: string[]) => {
		embedCalls.push([...texts]);
		return texts.map(() => [1, 0]);
	};
	const materialized = {
		proposeA: defineInference(proposeA),
		proposeB: defineInference(proposeB),
		writeTerminal: defineInference(writeTerminal),
		critique: defineInference(critique),
	};
	const events: Array<{ type: string; payload: unknown }> = [];
	const built = workflow.build(materialized, {
		chain: createWorkflowChain(
			{
				id: "test.sugar",
				name: "Sugar Test",
				input: inputSchema,
				result: resultSchema,
			},
			{ embedder },
		) as never,
		resources: { embedder },
		config: {},
	}) as { run: (input: unknown) => Promise<{ result: unknown }> };

	const runResult = await withScope(
		{
			runId: "run-sugar",
			policy: POLICY,
			journal: {
				startStep: async () => "step",
				finishStep: async () => {},
				emit: async (_runId, type, payload) => {
					events.push({ type, payload });
				},
			},
		},
		() => built.run({ dataset: "ds-1", items: ["x", "y"] }),
	);

	assert.deepEqual(runResult.result, {
		dataset: "ds-1",
		writerIds: ["a", "b"],
		mergedCount: 1,
		finalText: "Revised",
	});
	assert.equal(
		embedCalls.length,
		1,
		"deferred embeddingMatcher bound automatically",
	);
	assert.deepEqual(
		events.find((e) => e.type === "custom_audit"),
		{ type: "custom_audit", payload: { count: 1 } },
	);
	// Critic received its own prompt cleanly via `system` without appending a trailing user turn!
	const criticFirstCall = critic.calls[0] as Array<{
		role: string;
		parts: Array<{ text: string }>;
	}>;
	assert.deepEqual(
		criticFirstCall.map((m) => m.role),
		["user"],
	);
	assert.match(criticFirstCall[0]?.parts[0]?.text ?? "", /"text":"Draft"/);
	assert.match(
		String((critic.callOpts[0] as { system?: string })?.system ?? ""),
		/critic-rubric:Draft/,
	);
});

test("applyPartition supports 3-way keep/merge/drop without reviews", () => {
	const result = applyPartition({
		items: [
			{ id: "1", name: "Pool" },
			{ id: "2", name: "Swimming Pool" },
			{ id: "3", name: "Noise" },
		],
		idOf: (item) => item.id,
		decisions: {
			merges: [{ ids: ["1", "2"], name: "Pool" }],
			keeps: [],
			drops: [{ id: "3", reason: "noise" }],
		},
		idsOf: (m) => m.ids,
		idOfDecision: {
			keep: (k: { id: string }) => k.id,
			drop: (d) => d.id,
		},
		onMerge: (members, m) => ({ id: members[0].id, name: m.name }),
		onKeep: (item) => item,
		onDrop: (item, d) => ({ id: item.id, reason: d.reason }),
	});
	assert.deepEqual(result.kept, [{ id: "1", name: "Pool" }]);
	assert.deepEqual(result.dropped, [{ id: "3", reason: "noise" }]);
	assert.deepEqual(result.needsReview, []);
	assert.equal(result.status, "complete");
});

test("defineWorkflow config schema merges project config with per-probe overrides and strips unknown keys", async () => {
	const wf = defineWorkflow({
		id: "test.config",
		input: z.object({ x: z.number() }),
		result: z.object({ total: z.number(), tag: z.string() }),
		config: z.object({
			multiplier: z.number().default(2),
			tag: z.string().default("base"),
		}),
		inferences: {},
		build: (_deps, { chain, config }) =>
			chain.andThen({
				id: "compute",
				execute: ({ data }) => ({
					total: data.x * config.multiplier,
					tag: config.tag,
				}),
			}),
	});

	const chainDefaults = wf.build({} as never, {
		chain: createWorkflowChain({
			id: "test.config",
			name: "Config test",
			input: z.object({ x: z.number() }),
			result: z.object({ total: z.number(), tag: z.string() }),
		}) as never,
	}) as { run: (input: { x: number }) => Promise<{ result: unknown }> };
	const chainOverridden = wf.build({} as never, {
		chain: createWorkflowChain({
			id: "test.config",
			name: "Config test",
			input: z.object({ x: z.number() }),
			result: z.object({ total: z.number(), tag: z.string() }),
		}) as never,
		config: {
			unrelatedProjectKey: 123,
			multiplier: 3,
			probes: {
				"test.config": { tag: "probe-specific" },
				"other.probe": { multiplier: 99 },
			},
		},
	}) as { run: (input: { x: number }) => Promise<{ result: unknown }> };

	await Promise.all([
		chainDefaults.run({ x: 5 }).then((res) => {
			assert.deepEqual(res.result, { total: 10, tag: "base" });
		}),
		chainOverridden.run({ x: 5 }).then((res) => {
			assert.deepEqual(res.result, { total: 15, tag: "probe-specific" });
		}),
	]);
});

test("chain.andAgent (object & positional), andTap, andGuardrail, andMap, andWorkflow, andForEach({ map }) all journal steps and preserve Steps types", async () => {
	const stepsLog: Array<{
		stepRowId: string;
		stepId: string;
		stepType: string;
		parentStepRowId?: string;
		status?: string;
	}> = [];
	const attemptScopes: Array<{ stage?: string; stepRowId?: string }> = [];

	const makeRecordingAgent = (outputs: unknown[]) => {
		let idx = 0;
		return {
			id: "mock-agent",
			name: "mock-agent",
			generateText: async () => {
				const scope = (await import("@aqven/core")).currentScope();
				attemptScopes.push({
					stage: scope?.stage,
					stepRowId: scope?.stepRowId,
				});
				const output = outputs[idx];
				idx += 1;
				return {
					output,
					usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
				};
			},
		} as unknown as Agent;
	};

	const agentA = makeRecordingAgent([{ label: "classified" }]);
	const agentB = makeRecordingAgent([{ score: 42 }]);
	const agentSub = makeRecordingAgent([{ summary: "sub-ok" }]);

	const infObj = defineInference({
		agent: agentA,
		input: z.object({ text: z.string() }),
		prompt: definePrompt({
			template: "Classify {{text}}",
			vars: { text: (i: { text: string }) => i.text },
		}),
		output: z.object({ label: z.string() }),
	});
	const subInf = defineInference({
		agent: defineAgent({
			name: "sub-agent",
			model: "openai/gpt-4o-mini",
			instructions: "Summarize.",
		}),
		input: z.object({ value: z.string() }),
		prompt: { template: "Summarize {{value}}" },
		output: z.object({ summary: z.string() }),
	});

	const subDefinedWorkflow = defineWorkflow({
		id: "sub-flow",
		name: "Sub Flow",
		input: z.object({ value: z.string() }),
		result: z.object({ summary: z.string() }),
		inferences: { subInf },
		build: (deps, { chain }) =>
			chain.andAgent({
				id: "sub-classify",
				inference: deps.subInf,
			}),
	});

	let tapSawLabel = "";
	const chain = createWorkflowChain({
		id: "test.instrumented-all",
		name: "Instrumented All",
		input: z.object({ text: z.string(), items: z.array(z.string()) }),
		result: z.any(),
	})
		.andAgent({
			id: "obj-agent",
			inference: infObj,
			input: ({ data }) => ({ text: data.text }),
			map: (out, { initialInput }) => ({
				label: out.label,
				sourceText: initialInput.text,
			}),
		})
		.andTap({
			id: "tap-step",
			execute: ({ data, steps }) => {
				tapSawLabel = `${data.label}:${steps["obj-agent"].sourceText}`;
			},
		})
		.andGuardrail({
			id: "guard-step",
			outputGuardrails: [],
		})
		.andMap({
			id: "map-step",
			map: {
				value: {
					source: "fn",
					fn: ({ data }) => `${data.label}:${data.sourceText}`,
				},
			},
		})
		.andWorkflow(subDefinedWorkflow, {
			agent: () => agentSub,
		})
		.andAgent(
			({ data, steps }) =>
				`Score ${data.summary} for ${steps["obj-agent"].label}`,
			agentB,
			{
				id: "pos-agent",
				schema: z.object({ score: z.number() }),
			},
			(out, { steps }) => ({
				score: out.score,
				subSummary: steps["sub-flow"].summary,
				objLabel: steps["obj-agent"].label,
			}),
		)
		.andForEach({
			id: "batch-items",
			items: ({ initialInput }) => initialInput.items,
			concurrency: 2,
			map: async ({ data }, item, index) => ({
				item,
				index,
				score: data.score,
			}),
			step: {
				id: "batch-item",
				execute: async ({ data }) => `${data.item}#${data.index}:${data.score}`,
			},
		})
		.andThen({
			id: "final",
			execute: ({ data, steps }) => ({
				batch: data,
				score: steps["pos-agent"].score,
				mapped: steps["map-step"].value,
				sub: steps["sub-flow"].summary,
				obj: steps["obj-agent"].label,
			}),
		});

	const journal = {
		startStep: async (entry: {
			stepId: string;
			stepType: string;
			parentStepRowId?: string;
		}) => {
			const rowId = `row-${stepsLog.length + 1}`;
			stepsLog.push({
				stepRowId: rowId,
				stepId: entry.stepId,
				stepType: entry.stepType,
				parentStepRowId: entry.parentStepRowId,
			});
			return rowId;
		},
		finishStep: async (rowId: string, status: string) => {
			const row = stepsLog.find((s) => s.stepRowId === rowId);
			if (row) row.status = status;
		},
	};

	const result = await withScope(
		{ runId: "run-instrumented", policy: POLICY, journal },
		() => chain.run({ text: "hello", items: ["a", "b"] }),
	);

	assert.equal(result.status, "completed");
	assert.equal(tapSawLabel, "classified:hello");
	assert.deepEqual(result.result, {
		batch: ["a#0:42", "b#1:42"],
		score: 42,
		mapped: "classified:hello",
		sub: "sub-ok",
		obj: "classified",
	});

	// Every step has a journaled row with status "success"
	const byId = new Map(stepsLog.map((s) => [s.stepId, s]));
	assert.equal(byId.get("obj-agent")?.stepType, "agent");
	assert.equal(byId.get("tap-step")?.stepType, "tap");
	assert.equal(byId.get("guard-step")?.stepType, "guardrail");
	assert.equal(byId.get("map-step")?.stepType, "map");
	assert.equal(byId.get("sub-flow")?.stepType, "workflow");
	assert.equal(byId.get("sub-classify")?.stepType, "agent");
	assert.equal(byId.get("pos-agent")?.stepType, "agent");
	assert.equal(byId.get("final")?.stepType, "func");
	assert.ok(stepsLog.every((s) => s.status === "success"));

	// Sub-workflow child step inherits parentStepRowId from sub-flow row!
	assert.equal(
		byId.get("sub-classify")?.parentStepRowId,
		byId.get("sub-flow")?.stepRowId,
	);

	// All 3 agent calls ran inside a valid stepRowId (no unassigned attempts!)
	assert.equal(attemptScopes.length, 3);
	assert.equal(attemptScopes[0]?.stepRowId, byId.get("obj-agent")?.stepRowId);
	assert.equal(
		attemptScopes[1]?.stepRowId,
		byId.get("sub-classify")?.stepRowId,
	);
	assert.equal(attemptScopes[2]?.stepRowId, byId.get("pos-agent")?.stepRowId);
});

test("instrumentLoop increments iteration once per multi-step andDoUntil round", async () => {
	const stepRows: Array<{
		stepId: string;
		stepType: string;
		itemKey?: string;
	}> = [];
	const scopeSnapshots: Array<{ stage?: string; itemKey?: string }> = [];

	const chain = createWorkflowChain({
		id: "test.loop-iterations",
		name: "Loop iterations",
		input: z.object({ count: z.number() }),
		result: z.object({ count: z.number() }),
	}).andDoUntil({
		id: "refine",
		steps: [
			{
				id: "critic",
				execute: async ({ data }) => {
					const scope = (await import("@aqven/core")).currentScope();
					scopeSnapshots.push({
						stage: scope?.stage,
						itemKey: scope?.itemKey,
					});
					return { count: data.count };
				},
			},
			{
				id: "writer",
				execute: async ({ data }) => {
					const scope = (await import("@aqven/core")).currentScope();
					scopeSnapshots.push({
						stage: scope?.stage,
						itemKey: scope?.itemKey,
					});
					return { count: data.count + 1 };
				},
			},
		],
		condition: ({ data }) => data.count >= 2,
	});

	const journal = {
		startStep: async (entry: { stepId: string; stepType: string }) => {
			const scope = (await import("@aqven/core")).currentScope();
			stepRows.push({
				stepId: entry.stepId,
				stepType: entry.stepType,
				itemKey: scope?.itemKey,
			});
			return `row-${stepRows.length}`;
		},
		finishStep: async () => {},
	};

	const res = await withScope(
		{ runId: "run-loop-iter", policy: POLICY, journal },
		() => chain.run({ count: 0 }),
	);
	assert.deepEqual(res.result, { count: 2 });
	assert.deepEqual(
		stepRows.map((row) => ({
			stepId: row.stepId,
			itemKey: row.itemKey,
		})),
		[
			{ stepId: "refine[1].critic", itemKey: "1" },
			{ stepId: "refine[1].writer", itemKey: "1" },
			{ stepId: "refine[2].critic", itemKey: "2" },
			{ stepId: "refine[2].writer", itemKey: "2" },
		],
	);
	assert.deepEqual(scopeSnapshots, [
		{ stage: "refine", itemKey: "1" },
		{ stage: "refine", itemKey: "1" },
		{ stage: "refine", itemKey: "2" },
		{ stage: "refine", itemKey: "2" },
	]);
});

test("platformGraph metadata is attached on merge-prepare, divergent-result, critic-initial/finalize, and andAgent({ id, inference })", () => {
	const { prepare } = buildMerge({
		id: "dedup",
		fields: {
			stem: {
				extractor: stemExtractor(),
				matcher: embeddingMatcher({ threshold: 0.9 }),
			},
		},
	});
	assert.deepEqual(prepare?.platformGraph, {
		pattern: "embed",
		parentStepId: "dedup",
	});

	const infA = defineInference({
		agent: mockAgent([{ ok: true }]).agent,
		prompt: () => "a",
		output: z.object({ ok: z.boolean() }),
	});
	const infB = defineInference({
		agent: mockAgent([{ ok: true }]).agent,
		prompt: () => "b",
		output: z.object({ ok: z.boolean() }),
	});
	const { result: divResult } = buildDivergent({
		id: "fanout",
		input: () => ({}),
		writers: [
			{ id: "w1", inference: infA },
			{ id: "w2", inference: infB },
		],
	});
	assert.deepEqual(divResult.platformGraph, {
		pattern: "task",
		parentStepId: "fanout",
	});

	const agentWithMeta = defineInference({
		id: "classify-inf",
		agent: {
			id: "classifier-agent",
			name: "classifier-agent",
			model: "openai/gpt-4o-mini",
			generateText: async () => ({ output: { id: "a" } }),
		} as unknown as Agent,
		input: z.object({ text: z.string(), ids: z.array(z.string()) }),
		prompt: definePrompt<{ text: string; ids: string[] }>({
			template: "Classify {{text}}",
		}),
		allowedSets: { id: (input) => input.ids },
		validators: [exactCoverage("id", (out) => [out.id])],
		output: z.object({ id: allowedField("id") }),
	});

	const chain = createWorkflowChain({
		id: "test.platform-graph",
		name: "Platform Graph",
		input: z.object({ text: z.string(), ids: z.array(z.string()) }),
		result: z.any(),
	})
		.andAgent({
			id: "classify-step",
			inference: agentWithMeta,
		})
		.andMerge({
			id: "merge-step",
			items: () => [],
			fields: {
				stem: {
					extractor: stemExtractor(),
					matcher: embeddingMatcher({ threshold: 0.9 }),
				},
			},
		})
		.andCriticLoop({
			id: "critic-step",
			initialOutput: { id: "a" },
			maxIterations: 1,
			writer: {
				inference: agentWithMeta,
				input: () => ({ text: "t", ids: ["a"] }),
			},
			critic: {
				inference: infA,
				input: () => ({}),
				isComplete: () => true,
			},
		}) as unknown as {
		steps: Array<{ id?: string; platformGraph?: Record<string, unknown> }>;
	};

	const agentStep = chain.steps.find((s) => s.id === "classify-step");
	assert.ok(agentStep?.platformGraph);
	assert.equal(agentStep.platformGraph.pattern, "agent");
	assert.equal(agentStep.platformGraph.llm, true);
	const infMeta = agentStep.platformGraph.inference as Record<string, unknown>;
	assert.deepEqual(infMeta.agent, {
		name: "classifier-agent",
		model: "openai/gpt-4o-mini",
	});
	assert.deepEqual(infMeta.prompt, {
		template: "Classify {{text}}",
		vars: [],
	});
	assert.deepEqual(infMeta.allowedSets, ["id"]);
	assert.deepEqual(infMeta.validators, [
		{ kind: "exactCoverage", universe: "id" },
	]);
	assert.equal((infMeta.inputSchema as { type?: string }).type, "object");
	assert.equal((infMeta.outputSchema as { type?: string }).type, "object");

	const prepareStep = chain.steps.find((s) => s.id === "merge-step-prepare");
	assert.deepEqual(prepareStep?.platformGraph, {
		pattern: "embed",
		parentStepId: "merge-step",
	});
	const initialStep = chain.steps.find((s) => s.id === "critic-step-initial");
	assert.deepEqual(initialStep?.platformGraph, {
		pattern: "critic-initial",
		parentStepId: "critic-step",
	});
	const finalizeStep = chain.steps.find((s) => s.id === "critic-step-finalize");
	assert.deepEqual(finalizeStep?.platformGraph, {
		pattern: "task",
		parentStepId: "critic-step",
	});
});

test("prepareJsonItems supports typed TDataset without unsafe casts", async () => {
	const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const path = await import("node:path");
	const dir = await mkdtemp(path.join(tmpdir(), "aqven-dataset-"));
	try {
		const datasetPath = path.join(dir, "data.json");
		await writeFile(
			datasetPath,
			JSON.stringify({ entries: [{ id: "e1" }, { id: "e2" }, { id: "e3" }] }),
			"utf8",
		);
		const prepareInput = prepareJsonItems<{ entries: Array<{ id: string }> }>({
			select: (dataset) => dataset.entries,
		});
		const loaded = await prepareInput({ datasetPath, limit: 2 });
		assert.deepEqual(loaded, { items: [{ id: "e1" }, { id: "e2" }] });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
