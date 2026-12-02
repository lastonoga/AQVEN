import assert from "node:assert/strict";
import { test } from "node:test";
import { withScope } from "@aqven/core";
import {
	type Agent,
	AgentRegistry,
	InMemoryObservabilityAdapter,
	createVoltAgentObservability,
} from "@voltagent/core";
import { z } from "zod";
import { allowedField, withCompleteness } from "./allowed";
import { type CriticLoopResult, buildCriticLoop } from "./critic-loop";
import { promptedEnum } from "./describe";
import { defineInference } from "./inference";
import { createWorkflowChain } from "./workflow";

AgentRegistry.getInstance().setGlobalObservability(
	createVoltAgentObservability({
		storage: new InMemoryObservabilityAdapter({ cleanupIntervalMs: 0 }),
		voltOpsSync: { sampling: { strategy: "never" } },
	} as never),
);

function scriptedInference(outputs: unknown[]) {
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
	const definition = defineInference({
		agent,
		prompt: () => "initial",
		output: z.any(),
	});
	return Object.assign(definition, { calls, callOpts });
}

async function runChain(config: Record<string, unknown>) {
	const { initial, loop, finalize } = buildCriticLoop({
		id: "critic-loop",
		...config,
	} as never);
	let data = await (initial.execute as (context: { data: unknown }) => unknown)(
		{
			data: { text: "start" },
		},
	);
	if (loop) {
		for (let guard = 0; guard < 10; guard += 1) {
			for (const step of loop.steps as Array<{
				execute: (context: { data: unknown }) => unknown;
			}>) {
				data = await step.execute({ data });
			}
			if ((loop.condition as (context: { data: unknown }) => boolean)({ data }))
				break;
			if (guard === 9) throw new Error("test loop did not terminate");
		}
	}
	return (finalize.execute as (context: { data: unknown }) => unknown)({
		data,
	}) as CriticLoopResult<Record<string, unknown>, unknown, unknown>;
}

test("workflow chain exposes andCriticLoop", () => {
	const chain = createWorkflowChain({
		id: "test.critic-loop-registration",
		name: "Critic loop registration",
		input: z.any(),
		result: z.any(),
	});
	assert.equal(typeof chain.andCriticLoop, "function");
});

test("writer-only performs one writer call and returns writer_only", async () => {
	const writer = scriptedInference([{ text: "draft" }]);
	const result = await runChain({
		writer: {
			inference: writer,
			input: ({ data }: { data: unknown }) => data,
			apply: ({ output }: { output: unknown }) => output,
		},
		finalize: ({ state }: { state: unknown }) => state,
	});
	assert.equal(writer.calls.length, 1);
	assert.equal(result.exit.reason, "writer_only");
	assert.equal(result.exit.iterations, 0);
	assert.equal("currentRound" in result, false);
	assert.equal("previousRound" in result, false);
	assert.equal(result.state.text, "draft");
});

test("first critic completion performs no revision", async () => {
	const writer = scriptedInference([{ text: "draft" }]);
	const critic = scriptedInference([{ verdict: "approved", issues: [] }]);
	const result = await runChain({
		writer: {
			inference: writer,
			input: ({ data }: { data: unknown }) => data,
			apply: ({ output }: { output: unknown }) => output,
		},
		critic: {
			inference: critic,
			input: ({ state }: { state: unknown }) => state,
			apply: ({ state, output }: { state: object; output: unknown }) => ({
				...state,
				critic: output,
			}),
			isComplete: ({ output }: { output: { verdict: string } }) =>
				output.verdict === "approved",
		},
		stopAfterCritic: () => null,
		stopAfterWriter: () => null,
		finalize: ({ state }: { state: unknown }) => state,
	});
	assert.equal(writer.calls.length, 1);
	assert.equal(critic.calls.length, 1);
	assert.equal(result.exit.reason, "complete");
	assert.equal(result.exit.iterations, 1);
	assert.equal(result.exit.salvaged, false);
});

test("critic loop result does not duplicate inference inputs or working data", async () => {
	const writer = scriptedInference([{ text: "draft" }]);
	const critic = scriptedInference([{ verdict: "approved", issues: [] }]);
	const result = await runChain({
		writer: {
			inference: writer,
			input: ({ data }: { data: unknown }) => data,
			apply: ({ output }: { output: unknown }) => output,
		},
		critic: {
			inference: critic,
			input: ({ state }: { state: unknown }) => state,
			apply: ({ state, output }: { state: object; output: unknown }) => ({
				...state,
				critic: output,
			}),
			isComplete: () => true,
		},
		stopAfterCritic: () => null,
		stopAfterWriter: () => null,
		finalize: ({ state }: { state: unknown }) => state,
	});
	assert.deepEqual(
		{
			workingData: "data" in result,
			currentStepInput: "input" in result.currentStep,
			currentStepPrompt: "prompt" in result.currentStep,
			historyInputs: result.history.filter((event) => "input" in event).length,
			historyPrompts: result.history.filter((event) => "prompt" in event)
				.length,
		},
		{
			workingData: false,
			currentStepInput: false,
			currentStepPrompt: false,
			historyInputs: 0,
			historyPrompts: 1,
		},
	);
});

test("stopped salvage returns last writer with overrides and currentStep", async () => {
	const writer = scriptedInference([{ text: "draft" }, { text: "revised" }]);
	const critic = scriptedInference([
		{ verdict: "changes_requested", issues: ["x"] },
	]);
	const result = await runChain({
		writer: {
			inference: writer,
			input: ({ data }: { data: unknown }) => data,
			apply: ({ output }: { output: unknown }) => output,
			revisionOverrides: () => ({ prompt: () => "revision override" }),
		},
		critic: {
			inference: critic,
			input: ({ state }: { state: unknown }) => state,
			apply: ({ state, output }: { state: object; output: unknown }) => ({
				...state,
				critic: output,
			}),
			isComplete: ({ output }: { output: { verdict: string } }) =>
				output.verdict === "approved",
		},
		stopAfterCritic: () => null,
		stopAfterWriter: ({
			currentStep,
		}: { currentStep: { iteration: number } }) =>
			currentStep.iteration >= 1 ? { reason: "exhausted" } : null,
		onStopped: "salvage",
		finalize: ({ state }: { state: unknown }) => state,
	});
	assert.match(
		String((writer.callOpts[1] as { system?: string })?.system ?? ""),
		/revision override/,
	);
	assert.equal(result.exit.reason, "stopped");
	assert.equal(result.exit.salvaged, true);
	assert.equal(result.currentStep.iteration, 1);
	assert.equal(result.currentStep.stage, "writer");
	assert.equal((result.currentStep.output as { text: string }).text, "revised");
	assert.equal(result.state.text, "revised");
	assert.equal(result.history.length, 3);
});

test("default stopped policy fails before finalize", async () => {
	const writer = scriptedInference([{ text: "draft" }, { text: "revised" }]);
	const critic = scriptedInference([
		{ verdict: "changes_requested", issues: ["x"] },
	]);
	let finalizeCalls = 0;
	await assert.rejects(
		runChain({
			writer: {
				inference: writer,
				input: ({ data }: { data: unknown }) => data,
				apply: ({ output }: { output: unknown }) => output,
			},
			critic: {
				inference: critic,
				input: ({ state }: { state: unknown }) => state,
				apply: ({ state, output }: { state: object; output: unknown }) => ({
					...state,
					critic: output,
				}),
				isComplete: () => false,
			},
			stopAfterCritic: () => null,
			stopAfterWriter: () => ({ reason: "exhausted", details: ["x"] }),
			finalize: ({ state }: { state: unknown }) => {
				finalizeCalls += 1;
				return state;
			},
		}),
		/exhausted/,
	);
	assert.equal(finalizeCalls, 0);
});

test("automatic history preserves inverted peer roles and delivers prompts in system", async () => {
	const writer = scriptedInference([{ text: "draft" }, { text: "revised" }]);
	const critic = scriptedInference([
		{ verdict: "changes_requested", issues: ["x"] },
		{ verdict: "approved", issues: [] },
	]);
	await runChain({
		maxIterations: 3,
		writer: {
			inference: writer,
			input: ({ data }: { data: unknown }) => data,
			apply: ({ output }: { output: unknown }) => output,
		},
		critic: {
			inference: critic,
			input: ({ state }: { state: unknown }) => state,
			apply: ({ state, output }: { state: object; output: unknown }) => ({
				...state,
				critic: output,
			}),
			isComplete: ({ output }: { output: { verdict: string } }) =>
				output.verdict === "approved",
		},
		finalize: ({ state }: { state: unknown }) => state,
	});
	const critic1Messages = critic.calls[0] as Array<{
		role: string;
		parts: Array<{ text: string }>;
	}>;
	assert.deepEqual(
		critic1Messages.map((message) => message.role),
		["user"],
	);
	assert.equal(
		critic1Messages[0]?.parts[0]?.text,
		'initial\n\n{"text":"draft"}',
	);
	assert.equal((critic.callOpts[0] as { system?: string })?.system, "initial");

	const writer1Messages = writer.calls[1] as Array<{
		role: string;
		parts: Array<{ text: string }>;
	}>;
	assert.deepEqual(
		writer1Messages.map((message) => message.role),
		["user", "assistant", "user"],
	);
	assert.equal(writer1Messages[0]?.parts[0]?.text, "initial");
	assert.equal(writer1Messages[1]?.parts[0]?.text, '{"text":"draft"}');
	assert.equal(
		writer1Messages[2]?.parts[0]?.text,
		'{"verdict":"changes_requested","issues":["x"]}',
	);
	assert.equal((writer.callOpts[1] as { system?: string })?.system, undefined);

	const critic2Messages = critic.calls[1] as Array<{
		role: string;
		parts: Array<{ text: string }>;
	}>;
	assert.deepEqual(
		critic2Messages.map((message) => message.role),
		["user", "assistant", "user"],
	);
	assert.equal(
		critic2Messages[0]?.parts[0]?.text,
		'initial\n\n{"text":"draft"}',
	);
	assert.equal(
		critic2Messages[1]?.parts[0]?.text,
		'{"verdict":"changes_requested","issues":["x"]}',
	);
	assert.equal(critic2Messages[2]?.parts[0]?.text, '{"text":"revised"}');
	assert.equal((critic.callOpts[1] as { system?: string })?.system, "initial");
});

test("a critic-stage stop avoids an unnecessary revision", async () => {
	const writer = scriptedInference([{ text: "draft" }, { text: "revised" }]);
	const critic = scriptedInference([
		{ verdict: "changes_requested", issues: ["x"] },
	]);
	const result = await runChain({
		writer: {
			inference: writer,
			input: ({ data }: { data: unknown }) => data,
			apply: ({ output }: { output: unknown }) => output,
		},
		critic: {
			inference: critic,
			input: ({ state }: { state: unknown }) => state,
			apply: ({ state, output }: { state: object; output: unknown }) => ({
				...state,
				critic: output,
			}),
			isComplete: () => false,
		},
		stopAfterCritic: () => ({ reason: "stalled" }),
		stopAfterWriter: () => null,
		onStopped: "salvage",
		finalize: ({ state }: { state: unknown }) => state,
	});
	assert.equal(writer.calls.length, 1);
	assert.equal(result.currentStep.stage, "critic");
	assert.equal(result.exit.reason, "stopped");
});

test("missing callbacks fail before any provider call", () => {
	const writer = scriptedInference([{ text: "draft" }, { text: "revised" }]);
	const critic = scriptedInference([
		{ verdict: "changes_requested", issues: ["x"] },
	]);
	assert.throws(
		() =>
			buildCriticLoop({
				id: "missing-writer-apply",
				writer: {
					inference: writer,
					input: ({ data }: { data: unknown }) => data,
				},
				critic: {
					inference: critic,
					input: ({ state }: { state: unknown }) => state,
					apply: ({ state, output }: { state: object; output: unknown }) => ({
						...state,
						critic: output,
					}),
					isComplete: () => false,
				},
				stopAfterCritic: () => null,
				stopAfterWriter: () => null,
				finalize: ({ state }: { state: unknown }) => state,
			} as never),
		/writer.apply/,
	);
	assert.equal(writer.calls.length, 0);
	assert.throws(
		() =>
			buildCriticLoop({
				id: "missing-critic-apply",
				writer: {
					inference: writer,
					input: ({ data }: { data: unknown }) => data,
					apply: ({ output }: { output: unknown }) => output,
				},
				critic: {
					inference: critic,
					input: ({ state }: { state: unknown }) => state,
					isComplete: () => false,
				},
				stopAfterCritic: () => null,
				stopAfterWriter: () => null,
				finalize: ({ state }: { state: unknown }) => state,
			} as never),
		/critic.apply/,
	);
	assert.equal(writer.calls.length, 0);
});

test("initial writer and createState expose their actual unavailable context", async () => {
	const writer = defineInference({
		agent: {
			generateText: async () => ({ output: { text: "draft" } }),
		} as unknown as Agent,
		prompt: (input: { text: string }) => input.text,
		output: z.object({ text: z.string() }),
	});
	const observed: {
		writerState?: unknown;
		writerStep?: unknown;
		createState?: unknown;
		createStep?: unknown;
	} = {};
	const { initial } = buildCriticLoop({
		id: "honest-initial-runtime",
		writer: {
			inference: writer,
			input: ({ data, state, currentStep }) => {
				observed.writerState = state;
				observed.writerStep = currentStep;
				return data as { text: string };
			},
			apply: ({ output }) => output,
		},
		createState: ({ state, currentStep, writerOutput }) => {
			observed.createState = state;
			observed.createStep = currentStep;
			return writerOutput;
		},
		finalize: ({ state }) => state,
	});
	await (initial.execute as (context: { data: unknown }) => unknown)({
		data: { text: "start" },
	});
	assert.equal(observed.writerState, undefined);
	assert.equal(observed.writerStep, undefined);
	assert.equal(observed.createState, undefined);
	assert.equal(
		(observed.createStep as { stage?: unknown } | undefined)?.stage,
		"initial",
	);
});

test("typed writer input drives both initial mapping and revision overrides at runtime", async () => {
	const calls: unknown[] = [];
	const callOpts: unknown[] = [];
	const outputs = [{ text: "draft" }, { text: "revised" }];
	const agent = {
		generateText: async (input: unknown, options?: unknown) => {
			calls.push(input);
			callOpts.push(options);
			return { output: outputs[calls.length - 1] };
		},
	} as unknown as Agent;
	const writer = defineInference({
		agent,
		prompt: (input: { query: string }) => `initial:${input.query}`,
		output: z.object({ text: z.string() }),
	});
	const critic = scriptedInference([{ verdict: "changes_requested" }]);
	const result = await runChain({
		writer: {
			inference: writer,
			input: ({ data }: { data: unknown }) => {
				const current = data as { text: string };
				return { query: current.text };
			},
			apply: ({ output }: { output: { text: string } }) => output,
			revisionOverrides: () => ({
				prompt: (input: { query: string }) => `revision:${input.query}`,
			}),
		},
		critic: {
			inference: critic,
			input: ({ state }: { state: unknown }) => state,
			apply: ({ state }: { state: unknown }) => state,
			isComplete: () => false,
		},
		stopAfterCritic: () => null,
		stopAfterWriter: ({
			currentStep,
		}: {
			currentStep: { iteration: number };
		}) => (currentStep.iteration >= 1 ? { reason: "exhausted" } : null),
		onStopped: "salvage",
		finalize: ({ state }: { state: unknown }) => state,
	});
	assert.equal(result.state.text, "revised");
	assert.equal(calls.length, 2);
	assert.match(
		String((callOpts[1] as { system?: string })?.system ?? ""),
		/revision:start/,
	);
});

test("provider failures are not converted into salvage", async () => {
	const agent = {
		generateText: async () => {
			throw new Error("provider failed");
		},
	} as unknown as Agent;
	const writer = defineInference({
		agent,
		prompt: () => "initial",
		output: z.any(),
	});
	await assert.rejects(
		runChain({
			writer: {
				inference: writer,
				input: ({ data }: { data: unknown }) => data,
				apply: ({ output }: { output: unknown }) => output,
			},
			onStopped: "salvage",
			finalize: ({ state }: { state: unknown }) => state,
		}),
		/provider failed/,
	);
});

test("Track B initialOutput skips initial writer LLM, sets producer origin, journals initial-adapt step, and supports finalize TFinal + exit.outcome", async () => {
	const writerCalls: unknown[] = [];
	const writerAgent = {
		generateText: async (input: unknown) => {
			writerCalls.push(input);
			return {
				output: { text: "revised" },
				usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
			};
		},
	} as unknown as Agent;
	const writer = defineInference({
		agent: writerAgent,
		input: z.object({ promptInput: z.string() }),
		prompt: () => "initial",
		output: z.object({ text: z.string() }),
	});
	const critic = scriptedInference([
		{ verdict: "changes_requested", issues: ["fix item"] },
		{ verdict: "approved", issues: [] },
	]);
	const stepsJournaled: Array<{
		stepId: string;
		stepType: string;
		status?: string;
		output?: unknown;
	}> = [];
	const events: Array<{ type: string; payload: unknown }> = [];

	const chain = createWorkflowChain({
		id: "test.track-b",
		name: "Track B",
		input: z.object({ draft: z.string() }),
		result: z.any(),
	}).andCriticLoop({
		id: "review",
		maxIterations: 3,
		initialOutput: ({ data }) => ({ text: data.draft }),
		createState: ({ writerOutput }) => ({
			currentText: writerOutput.text,
			revisions: 0,
		}),
		writer: {
			inference: writer,
			input: ({ data }) => ({ promptInput: data.draft }),
			apply: ({ output }) => ({ currentText: output.text, revisions: 1 }),
		},
		critic: {
			inference: critic,
			input: ({ state }) => ({ draft: state.currentText }),
			apply: ({ state }) => ({ ...state }),
			isComplete: ({ output }) => output.verdict === "approved",
		},
		finalize: ({ state, exit }) => ({
			finalText: state.currentText,
			revisions: state.revisions,
			outcome: exit.outcome,
		}),
	});

	const workflowResult = await withScope(
		{
			runId: "run-track-b",
			policy: {
				concurrency: "sequential",
				concurrencyLimit: 1,
				retry: "none",
				maxRetries: 0,
			},
			journal: {
				startStep: async ({ stepId, stepType }) => {
					const rowId = `row-${stepsJournaled.length + 1}`;
					stepsJournaled.push({ stepId, stepType });
					return rowId;
				},
				finishStep: async (rowId, status, extra) => {
					const idx = Number(rowId.replace("row-", "")) - 1;
					const entry = stepsJournaled[idx];
					if (entry) {
						entry.status = status;
						entry.output = extra?.output;
					}
				},
				emit: async (_runId, type, payload) => {
					events.push({ type, payload });
				},
			},
		},
		() => chain.run({ draft: "pre-merged-draft" }),
	);

	const loopResult = workflowResult.result as CriticLoopResult<
		{ currentText: string; revisions: number },
		{ text: string },
		{ verdict: string; issues: string[] },
		unknown,
		{ finalText: string; revisions: number; outcome: string }
	>;
	assert.equal(loopResult.exit.reason, "complete");
	assert.equal(loopResult.exit.outcome, "approved");
	assert.deepEqual(loopResult.state, {
		finalText: "revised",
		revisions: 1,
		outcome: "approved",
	});
	// Initial writer call skipped (only 1 revision writer call)
	assert.equal(writerCalls.length, 1);
	assert.equal(critic.calls.length, 2);

	// Both actors see strict user/assistant alternation: writer sees draft0 as "assistant", critic sees it as "user"
	const writerRevMessages = writerCalls[0] as Array<{
		role: string;
		parts: Array<{ text: string }>;
	}>;
	assert.deepEqual(
		writerRevMessages.map((m) => m.role),
		["user", "assistant", "user"],
	);
	const initialOutputMessage = writerRevMessages.find((m) =>
		m.parts[0]?.text.includes("pre-merged-draft"),
	);
	assert.equal(initialOutputMessage?.role, "assistant");

	// <id>-initial journaled with stepType: "initial-adapt" and baseline output
	const initialRow = stepsJournaled.find((s) => s.stepId === "review-initial");
	assert.ok(initialRow);
	assert.equal(initialRow.stepType, "initial-adapt");
	assert.equal(initialRow.status, "success");
	assert.match(
		(initialRow.output as { currentStep: { prompt: string; output: unknown } })
			.currentStep.prompt,
		/^initial\n\nInput data format:\n- promptInput \(string\)$/,
	);
	assert.deepEqual(
		(initialRow.output as { currentStep: { output: unknown } }).currentStep
			.output,
		{ text: "pre-merged-draft" },
	);
});

test("exit.outcome maps writer_only, stalled, exhausted, and custom stopped reasons", async () => {
	const writerOnly = await runChain({
		writer: {
			inference: scriptedInference([{ text: "only" }]),
			input: ({ data }: { data: unknown }) => data,
		},
	});
	assert.equal(writerOnly.exit.outcome, "writer_only");

	const stalled = await runChain({
		maxIterations: 5,
		stopOnRepeat: true,
		onStopped: "salvage",
		initialOutput: { text: "same" },
		initialPrompt: "review baseline",
		writer: {
			inference: scriptedInference([{ text: "same" }, { text: "same" }]),
			input: ({ data }: { data: unknown }) => data,
		},
		critic: {
			inference: scriptedInference([{ verdict: "no" }, { verdict: "no" }]),
			input: ({ state }: { state: unknown }) => state,
			isComplete: () => false,
		},
	});
	assert.equal(stalled.exit.outcome, "stalled");

	const exhausted = await runChain({
		maxIterations: 1,
		onStopped: "salvage",
		initialOutput: { text: "v0" },
		initialPrompt: "review baseline",
		writer: {
			inference: scriptedInference([{ text: "v1" }]),
			input: ({ data }: { data: unknown }) => data,
		},
		critic: {
			inference: scriptedInference([{ verdict: "no" }]),
			input: ({ state }: { state: unknown }) => state,
			isComplete: () => false,
		},
	});
	assert.equal(exhausted.exit.outcome, "exhausted");

	const customStopped = await runChain({
		onStopped: "salvage",
		initialOutput: { text: "v0" },
		initialPrompt: "review baseline",
		writer: {
			inference: scriptedInference([]),
			input: ({ data }: { data: unknown }) => data,
		},
		critic: {
			inference: scriptedInference([{ verdict: "abort" }]),
			input: ({ state }: { state: unknown }) => state,
			isComplete: () => false,
		},
		stopAfterCritic: () => ({ reason: "custom_halt" }),
		stopAfterWriter: () => null,
	});
	assert.equal(customStopped.exit.outcome, "stopped");
});

test("Track B initialOutput fails fast on writer schema, allowedSets/withCompleteness, and validate without calling critic or repair", async () => {
	let writerCalls = 0;
	let criticCalls = 0;
	const writerAgent = {
		generateText: async () => {
			writerCalls += 1;
			return { output: { decisions: [] } };
		},
	} as unknown as Agent;
	const criticAgent = {
		generateText: async () => {
			criticCalls += 1;
			return { output: { approved: true } };
		},
	} as unknown as Agent;

	const itemSchema = z
		.object({
			id: allowedField("itemId"),
			score: z.number(),
		})
		.strict();
	const writer = defineInference({
		agent: writerAgent,
		input: z.object({ allowedIds: z.array(z.string()) }),
		prompt: () => "Decide",
		allowedSets: { itemId: (input) => input.allowedIds },
		output: withCompleteness(z.object({ decisions: z.array(itemSchema) }), {
			refs: (output) => output.decisions.map((d) => d.id),
			universe: "itemId",
		}),
		validate: ({ output }) =>
			output.decisions.some((d) => d.score < 0)
				? [{ path: ["decisions"], message: "negative score forbidden" }]
				: [],
	});
	const critic = defineInference({
		agent: criticAgent,
		prompt: () => "Critique",
		output: z.object({ approved: z.boolean() }),
	});

	// 1. Fails Zod / allowedSets / withCompleteness
	await assert.rejects(
		runChain({
			initialOutput: {
				decisions: [{ id: "unknown-id", score: 1 }],
			},
			writer: {
				inference: writer,
				input: () => ({ allowedIds: ["a", "b"] }),
			},
			critic: {
				inference: critic,
				input: ({ state }: { state: unknown }) => state,
				isComplete: () => true,
			},
			maxIterations: 2,
		}),
		/initialOutput failed writer schema validation/,
	);
	assert.equal(criticCalls, 0);
	assert.equal(writerCalls, 0);

	// 2. Fails withCompleteness (missing "b")
	await assert.rejects(
		runChain({
			initialOutput: {
				decisions: [{ id: "a", score: 1 }],
			},
			writer: {
				inference: writer,
				input: () => ({ allowedIds: ["a", "b"] }),
			},
			critic: {
				inference: critic,
				input: ({ state }: { state: unknown }) => state,
				isComplete: () => true,
			},
			maxIterations: 2,
		}),
		/initialOutput failed writer schema validation.*missing decision for: b/,
	);
	assert.equal(criticCalls, 0);
	assert.equal(writerCalls, 0);

	// 3. Fails writer.validate callback
	await assert.rejects(
		runChain({
			initialOutput: {
				decisions: [
					{ id: "a", score: 1 },
					{ id: "b", score: -5 },
				],
			},
			writer: {
				inference: writer,
				input: () => ({ allowedIds: ["a", "b"] }),
			},
			critic: {
				inference: critic,
				input: ({ state }: { state: unknown }) => state,
				isComplete: () => true,
			},
			maxIterations: 2,
		}),
		/initialOutput failed writer schema validation.*negative score forbidden/,
	);
	assert.equal(criticCalls, 0);
	assert.equal(writerCalls, 0);
});

test("Track B writer revision turns preserve renderSchemaFormat, renderPromptedEnums, and allowedSection", async () => {
	const writerCalls: unknown[] = [];
	const writerCallOpts: unknown[] = [];
	const verdictKindEnum = promptedEnum("verdictKind", [
		{ value: "keep", description: "Keep entry" },
		{ value: "drop", description: "Drop entry" },
	]);
	const writer = defineInference({
		agent: {
			generateText: async (input: unknown, options?: unknown) => {
				writerCalls.push(input);
				writerCallOpts.push(options);
				return {
					output: { itemId: "i1", kind: "drop" },
					usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
				};
			},
		} as unknown as Agent,
		input: z.object({ candidates: z.array(z.string()) }),
		prompt: () => "Revise selection",
		allowedSets: { itemId: (input) => input.candidates },
		output: z.object({
			itemId: allowedField("itemId"),
			kind: verdictKindEnum.schema,
		}),
	});
	const critic = scriptedInference([
		{ approved: false, reason: "try drop" },
		{ approved: true, reason: "ok" },
	]);

	// Without initialPrompt: initial history user turn carries writer contract (not duplicated in system)
	const resultNoInitialPrompt = await runChain({
		initialOutput: { itemId: "i1", kind: "keep" },
		maxIterations: 2,
		writer: {
			inference: writer,
			input: () => ({ candidates: ["i1", "i2"] }),
		},
		critic: {
			inference: critic,
			input: ({ state }: { state: unknown }) => state,
			isComplete: ({ output }: { output: { approved: boolean } }) =>
				output.approved,
		},
	});
	const initialEvent = resultNoInitialPrompt.history[0] as {
		prompt: string;
	};
	assert.match(initialEvent.prompt, /Input data format:/);
	assert.match(initialEvent.prompt, /Keep entry/);
	assert.match(initialEvent.prompt, /itemId: i1, i2/);

	const revMessagesNoInitialPrompt = writerCalls[0] as Array<{
		role: string;
		parts: Array<{ text: string }>;
	}>;
	assert.deepEqual(
		revMessagesNoInitialPrompt.map((m) => m.role),
		["user", "assistant", "user"],
	);
	assert.equal((writerCallOpts[0] as { system?: string })?.system, undefined);

	// With custom initialPrompt: shared history stays clean (no trailing user prompt), and writer contract moves to `system`
	writerCalls.length = 0;
	writerCallOpts.length = 0;
	const critic2 = scriptedInference([
		{ approved: false, reason: "try drop" },
		{ approved: true, reason: "ok" },
	]);
	await runChain({
		initialOutput: { itemId: "i1", kind: "keep" },
		initialPrompt: "Producer baseline prompt",
		maxIterations: 2,
		writer: {
			inference: writer,
			input: () => ({ candidates: ["i1", "i2"] }),
		},
		critic: {
			inference: critic2,
			input: ({ state }: { state: unknown }) => state,
			isComplete: ({ output }: { output: { approved: boolean } }) =>
				output.approved,
		},
	});
	const revMessagesWithInitialPrompt = writerCalls[0] as Array<{
		role: string;
		parts: Array<{ text: string }>;
	}>;
	assert.deepEqual(
		revMessagesWithInitialPrompt.map((m) => m.role),
		["user", "assistant", "user"],
	);
	assert.equal(
		revMessagesWithInitialPrompt[0]?.parts[0]?.text,
		"Producer baseline prompt",
	);
	const systemContract =
		(writerCallOpts[0] as { system?: string })?.system ?? "";
	assert.match(systemContract, /Revise selection/);
	assert.match(systemContract, /Input data format:/);
	assert.match(systemContract, /Keep entry/);
	assert.match(systemContract, /itemId: i1, i2/);
});

test("buildCriticLoop attaches platformGraph parentStepId metadata on initial and finalize steps", () => {
	const writer = defineInference({
		agent: {
			generateText: async () => ({ output: { text: "draft" } }),
		} as unknown as Agent,
		prompt: (input: { text: string }) => input.text,
		output: z.object({ text: z.string() }),
	});
	const { initial, finalize } = buildCriticLoop({
		id: "review-loop",
		initialOutput: { text: "seed" },
		writer: {
			inference: writer,
			input: ({ data }: { data: unknown }) => data as { text: string },
		},
	});
	assert.deepEqual(initial.platformGraph, {
		pattern: "critic-initial",
		parentStepId: "review-loop",
	});
	assert.deepEqual(finalize.platformGraph, {
		pattern: "task",
		parentStepId: "review-loop",
	});
});

test("andCriticLoop keeps upstream data out of loop journal payloads while supplying it to every callback", async () => {
	const sentinelPayload = {
		sentinel: "large-upstream-payload",
		summaryKey: "brief-key",
		count: 42,
	};
	let writerCall = 0;
	const writer = defineInference({
		agent: {
			generateText: async () => {
				writerCall += 1;
				return {
					output: { text: writerCall === 1 ? "v1" : "v2" },
					usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
				};
			},
		} as unknown as Agent,
		prompt: (input: { summaryKey: string }) => input.summaryKey,
		output: z.object({ text: z.string() }),
	});
	let criticCall = 0;
	const critic = defineInference({
		agent: {
			generateText: async () => {
				criticCall += 1;
				return {
					output:
						criticCall === 1
							? { approved: false, reason: "revise once" }
							: { approved: true, reason: "ok" },
					usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
				};
			},
		} as unknown as Agent,
		prompt: () => "critique",
		output: z.object({ approved: z.boolean(), reason: z.string() }),
	});
	const seenUpstream: Array<{ hook: string; data: unknown }> = [];
	const journaledSteps: Array<{
		stepId: string;
		input: unknown;
		output: unknown;
	}> = [];
	const journal = {
		startStep: async ({
			stepId,
			input,
		}: {
			stepId: string;
			input?: unknown;
		}) => {
			const entry = { stepId, input, output: undefined as unknown };
			journaledSteps.push(entry);
			return String(journaledSteps.length - 1);
		},
		finishStep: async (
			stepRowId: string,
			_status: "success" | "error" | "skipped",
			options?: { output?: unknown },
		) => {
			const entry = journaledSteps[Number(stepRowId)];
			if (entry) entry.output = options?.output;
		},
	};

	const workflow = createWorkflowChain({
		id: "test.critic-loop-no-data-duplication",
		name: "No data duplication in critic loop",
		input: z.object({
			sentinel: z.string(),
			summaryKey: z.string(),
			count: z.number(),
		}),
		result: z.any(),
	})
		.andCriticLoop({
			id: "review",
			writer: {
				inference: writer,
				input: ({ data }) => {
					seenUpstream.push({ hook: "writer.input", data });
					return { summaryKey: data.summaryKey };
				},
				revisionOverrides: ({ data }) => {
					seenUpstream.push({ hook: "writer.revisionOverrides", data });
					return undefined;
				},
				apply: ({ data, output }) => {
					seenUpstream.push({ hook: "writer.apply", data });
					return { draft: output.text };
				},
			},
			critic: {
				inference: critic,
				input: ({ data, state }) => {
					seenUpstream.push({ hook: "critic.input", data });
					return state;
				},
				apply: ({ data, state, output }) => {
					seenUpstream.push({ hook: "critic.apply", data });
					return {
						...(state as { draft: string }),
						critic: output,
					};
				},
				isComplete: ({ data, output }) => {
					seenUpstream.push({ hook: "critic.isComplete", data });
					return output.approved;
				},
			},
			createState: ({ data, writerOutput }) => {
				seenUpstream.push({ hook: "createState", data });
				return { draft: writerOutput.text };
			},
			stopAfterCritic: ({ data }) => {
				seenUpstream.push({ hook: "stopAfterCritic", data });
				return null;
			},
			stopAfterWriter: ({ data }) => {
				seenUpstream.push({ hook: "stopAfterWriter", data });
				return null;
			},
			finalize: ({ data, state }) => {
				seenUpstream.push({ hook: "finalize", data });
				return state;
			},
		})
		.toWorkflow();

	const execution = await withScope(
		{
			runId: "run-no-dup",
			policy: {
				concurrency: "max",
				concurrencyLimit: 1,
				retry: "none",
				maxRetries: 0,
			},
			journal,
		},
		() => workflow.run(sentinelPayload),
	);
	assert.equal(execution.status, "completed");

	const expectedHooks = [
		"writer.input",
		"createState",
		"critic.input",
		"critic.apply",
		"critic.isComplete",
		"stopAfterCritic",
		"writer.revisionOverrides",
		"writer.input",
		"writer.apply",
		"stopAfterWriter",
		"critic.input",
		"critic.apply",
		"critic.isComplete",
		"finalize",
	];
	assert.deepEqual(
		seenUpstream.map((entry) => entry.hook),
		expectedHooks,
	);
	for (const entry of seenUpstream) {
		assert.deepEqual(entry.data, sentinelPayload, `hook ${entry.hook}`);
	}

	const initialRow = journaledSteps.find(
		(row) => row.stepId === "review-initial",
	);
	assert.ok(initialRow);
	assert.deepEqual(initialRow.input, sentinelPayload);

	for (const row of journaledSteps) {
		if (row.stepId !== "review-initial") {
			assert.equal(
				(JSON.stringify(row.input) ?? "").includes("large-upstream-payload"),
				false,
				`${row.stepId} input must not duplicate upstream data`,
			);
		}
		assert.equal(
			(JSON.stringify(row.output) ?? "").includes("large-upstream-payload"),
			false,
			`${row.stepId} output must not duplicate upstream data`,
		);
	}
});

test("buildCriticLoop resolves upstream data from getStepData checkpoint without re-running initial", async () => {
	const writer = scriptedInference([{ text: "revised" }]);
	const critic = scriptedInference([
		{ approved: false, reason: "revise" },
		{ approved: true, reason: "approved" },
	]);
	const seenData: unknown[] = [];

	const { loop, finalize } = buildCriticLoop({
		id: "replay-loop",
		initialOutput: { text: "initial-draft" },
		maxIterations: 2,
		writer: {
			inference: writer,
			input: ({ data }: { data: unknown }) => {
				seenData.push(data);
				return { promptData: data };
			},
		},
		critic: {
			inference: critic,
			input: ({ data, state }: { data: unknown; state: unknown }) => {
				seenData.push(data);
				return state;
			},
			isComplete: ({
				data,
				output,
			}: { data: unknown; output: { approved: boolean } }) => {
				seenData.push(data);
				return output.approved;
			},
		},
		finalize: ({ data, state }: { data: unknown; state: unknown }) => {
			seenData.push(data);
			return state;
		},
	} as never);

	assert.ok(loop);
	const [criticStep, writerStep] = loop.steps as Array<{
		execute: (context: {
			data: unknown;
			getStepData?: (stepId: string) => { input?: unknown } | undefined;
		}) => Promise<unknown>;
	}>;
	assert.ok(criticStep && writerStep);

	const checkpointData = { sentinel: "from-checkpoint" };
	const getStepData = (stepId: string) =>
		stepId === "replay-loop-initial" ? { input: checkpointData } : undefined;

	let working: unknown = {
		state: { writerOutput: { text: "initial-draft" } },
		history: [
			{
				stage: "initial",
				iteration: 0,
				prompt: "initial prompt",
				output: { text: "initial-draft" },
			},
		],
		currentStep: {
			stage: "initial",
			iteration: 0,
			prompt: "initial prompt",
			output: { text: "initial-draft" },
		},
		exit: null,
	};

	working = await criticStep.execute({ data: working, getStepData });
	working = await writerStep.execute({ data: working, getStepData });
	working = await criticStep.execute({ data: working, getStepData });
	const finalized = await (
		finalize.execute as (context: {
			data: unknown;
			getStepData?: (stepId: string) => { input?: unknown } | undefined;
		}) => Promise<CriticLoopResult<Record<string, unknown>, unknown, unknown>>
	)({ data: working, getStepData });

	assert.equal(finalized.exit.outcome, "approved");
	assert.equal(seenData.length, 6);
	for (const entry of seenData) {
		assert.deepEqual(entry, checkpointData);
	}
});
