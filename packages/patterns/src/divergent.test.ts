import assert from "node:assert/strict";
import { test } from "node:test";
import { currentScope, withScope } from "@aqven/core";
import {
	type Agent,
	AgentRegistry,
	InMemoryObservabilityAdapter,
	InMemoryStorageAdapter,
	Memory,
	createVoltAgentObservability,
} from "@voltagent/core";
import type { UIMessage } from "ai";
import { z } from "zod";
import {
	type DivergentConfig,
	type DivergentResult,
	buildDivergent,
} from "./divergent";
import { PatternExecutionError } from "./errors";
import {
	type InferenceDefinition,
	type InferenceRunOptions,
	defineInference,
} from "./inference";
import { createWorkflowChain } from "./workflow";

AgentRegistry.getInstance().setGlobalObservability(
	createVoltAgentObservability({
		storage: new InMemoryObservabilityAdapter({ cleanupIntervalMs: 0 }),
		voltOpsSync: { sampling: { strategy: "never" } },
	} as never),
);

const POLICY = {
	concurrency: "max",
	concurrencyLimit: 32,
	retry: "none",
	maxRetries: 0,
} as const;

type Run<I> = (
	input: I,
	options?: InferenceRunOptions,
) => unknown | Promise<unknown>;

function fakeInference<I, O>(output: z.ZodType<O>, run: Run<I>) {
	const calls: Array<{ input: I; options?: InferenceRunOptions }> = [];
	const definition: InferenceDefinition<I, O> = {
		agent: {} as Agent,
		prompt: () => "unused",
		output,
		run: async (input, options) => {
			calls.push({ input, options });
			return (await run(input, options)) as O;
		},
		runDetailed: async () => {
			throw new Error("runDetailed is not used by this test double");
		},
		withOverrides: () => {
			throw new Error("withOverrides is not used by this test double");
		},
	};
	return Object.assign(definition, { calls });
}

function chain(id: string) {
	return createWorkflowChain({
		id,
		name: id,
		input: z.any(),
		result: z.any(),
	});
}

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

async function bounded<T>(promise: Promise<T>, label: string): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => reject(new Error(`timed out: ${label}`)), 500);
	});
	try {
		return await Promise.race([promise, timeout]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

function messages(id: string): UIMessage[] {
	return [
		{
			id,
			role: "user",
			parts: [{ type: "text", text: `history-${id}` }],
		},
	];
}

test("workflow chain exposes andDivergent", () => {
	assert.equal(
		typeof chain("test.divergent-registration").andDivergent,
		"function",
	);
});

test("native execution starts writers concurrently and returns declaration-order heterogeneous variants", async () => {
	const leftGate = deferred();
	const rightGate = deferred();
	const bothStarted = deferred();
	const rightFinished = deferred();
	const started: string[] = [];
	const completed: string[] = [];
	const start = (id: string) => {
		started.push(id);
		if (started.length === 2) bothStarted.resolve();
	};
	const left = fakeInference(
		z.object({ text: z.string() }),
		async (_input: { value: string }) => {
			start("left");
			await leftGate.promise;
			completed.push("left");
			return { text: "left-output" };
		},
	);
	const right = fakeInference(
		z.object({ count: z.number() }),
		async (_input: { length: number }) => {
			start("right");
			await rightGate.promise;
			completed.push("right");
			rightFinished.resolve();
			return { count: 2 };
		},
	);
	const config = {
		id: "fanout",
		writers: [
			{
				id: "left",
				inference: left,
				input: ({ data }) => ({ value: data.value }),
			},
			{
				id: "right",
				inference: right,
				input: ({ data }) => ({ length: data.value.length }),
			},
		],
	} satisfies DivergentConfig<{ value: string }>;
	const workflow = chain("test.divergent-native")
		.andDivergent(config)
		.toWorkflow();
	const largePayload = "payload-marker".repeat(2_000);
	const pending = workflow.run({ value: largePayload });
	let execution: { status: string; result?: unknown } | undefined;
	try {
		await bounded(
			bothStarted.promise,
			"both writers start before either gate opens",
		);
		assert.deepEqual(started.sort(), ["left", "right"]);
		rightGate.resolve();
		await bounded(rightFinished.promise, "right writer finishes first");
		assert.deepEqual(completed, ["right"]);
		leftGate.resolve();
		execution = await pending;
	} finally {
		leftGate.resolve();
		rightGate.resolve();
		await pending;
	}

	assert.equal(execution?.status, "completed");
	const result = execution?.result as DivergentResult<{ value: string }>;
	assert.deepEqual(result, {
		input: { value: largePayload },
		variants: [
			{ writerId: "left", output: { text: "left-output" } },
			{ writerId: "right", output: { count: 2 } },
		],
		errors: [],
	});
	assert.deepEqual(completed, ["right", "left"]);
	const serialized = JSON.stringify(result);
	assert.equal(serialized.split(largePayload).length - 1, 1);
	assert.equal(serialized.includes("history-"), false);
	for (const variant of result.variants) {
		assert.deepEqual(Object.keys(variant), ["writerId", "output"]);
	}
});

test("writers receive independent inputs and runOptions; messages stay isolated and take precedence", async () => {
	const leftRuns: Array<{ input: unknown; options?: InferenceRunOptions }> = [];
	const rightRuns: Array<{ input: unknown; options?: InferenceRunOptions }> =
		[];
	const leftAgentCalls: Array<{ input: unknown; options: unknown }> = [];
	const rightAgentCalls: Array<{ input: unknown; options: unknown }> = [];
	const leftDefinition = defineInference({
		agent: {
			generateText: async (input: unknown, options: unknown) => {
				leftAgentCalls.push({ input, options });
				return { output: { text: "left" } };
			},
		} as unknown as Agent,
		prompt: (input: { value: string }) => `default-left:${input.value}`,
		output: z.object({ text: z.string() }),
	});
	const rightDefinition = defineInference({
		agent: {
			generateText: async (input: unknown, options: unknown) => {
				rightAgentCalls.push({ input, options });
				return { output: { count: 5 } };
			},
		} as unknown as Agent,
		prompt: (input: { length: number }) => `default-right:${input.length}`,
		output: z.object({ count: z.number() }),
	});
	const leftRun = leftDefinition.run;
	leftDefinition.run = async (input, options) => {
		leftRuns.push({ input, options });
		return leftRun(input, options);
	};
	const rightRun = rightDefinition.run;
	rightDefinition.run = async (input, options) => {
		rightRuns.push({ input, options });
		return rightRun(input, options);
	};
	const leftMessages = messages("left");
	const rightMessages = messages("right");
	const leftOptions: InferenceRunOptions = {
		messages: leftMessages,
		promptOverride: "must-not-replace-left-messages",
		callOptions: { temperature: 0.1 },
	};
	const rightOptions: InferenceRunOptions = {
		messages: rightMessages,
		promptOverride: "must-not-replace-right-messages",
		callOptions: { temperature: 0.9 },
	};
	const workflow = chain("test.divergent-options")
		.andDivergent({
			id: "fanout",
			writers: [
				{
					id: "left",
					inference: leftDefinition,
					input: ({ data }: { data: { value: string } }) => ({
						value: data.value.toUpperCase(),
					}),
					runOptions: () => leftOptions,
				},
				{
					id: "right",
					inference: rightDefinition,
					input: ({ data }: { data: { value: string } }) => ({
						length: data.value.length,
					}),
					runOptions: () => rightOptions,
				},
			],
		})
		.toWorkflow();

	const execution = await workflow.run({ value: "hello" });
	assert.equal(execution.status, "completed");
	assert.deepEqual(
		leftRuns.map((call) => call.input),
		[{ value: "HELLO" }],
	);
	assert.deepEqual(
		rightRuns.map((call) => call.input),
		[{ length: 5 }],
	);
	assert.equal(leftRuns[0]?.options, leftOptions);
	assert.equal(rightRuns[0]?.options, rightOptions);
	assert.equal(leftAgentCalls[0]?.input, leftMessages);
	assert.equal(rightAgentCalls[0]?.input, rightMessages);
	assert.notEqual(leftAgentCalls[0]?.input, rightAgentCalls[0]?.input);
	const leftCallOptions = leftAgentCalls[0]?.options as {
		temperature?: number;
		output?: unknown;
	};
	const rightCallOptions = rightAgentCalls[0]?.options as {
		temperature?: number;
		output?: unknown;
	};
	assert.equal(leftCallOptions.temperature, 0.1);
	assert.equal(rightCallOptions.temperature, 0.9);
	assert.ok(leftCallOptions.output);
	assert.ok(rightCallOptions.output);
	const serialized = JSON.stringify(execution.result);
	assert.equal(serialized.includes("history-left"), false);
	assert.equal(serialized.includes("history-right"), false);
});

test("collect preserves successful variants and ordinary errors in writer declaration order", async () => {
	const ok = fakeInference(z.object({ ok: z.boolean() }), async () => ({
		ok: true,
	}));
	const failure = fakeInference(z.string(), async () => {
		throw new Error("ordinary failure");
	});
	const workflow = chain("test.divergent-collect")
		.andDivergent({
			id: "fanout",
			containment: "collect",
			writers: [
				{ id: "ok", inference: ok, input: () => ({}) },
				{ id: "failure", inference: failure, input: () => ({}) },
			],
		})
		.toWorkflow();
	const execution = await workflow.run({ source: "kept" });
	assert.equal(execution.status, "completed");
	assert.deepEqual(execution.result, {
		input: { source: "kept" },
		variants: [{ writerId: "ok", output: { ok: true } }],
		errors: [{ writerId: "failure", error: "ordinary failure" }],
	});
});

test("all-fail collect returns no variants and useful plain messages for non-Error and undefined output", async () => {
	const nonError = fakeInference(z.string(), async () => {
		throw "non-Error failure";
	});
	const undefinedOutput = fakeInference(z.string(), async () => undefined);
	const workflow = chain("test.divergent-all-fail")
		.andDivergent({
			id: "fanout",
			containment: "collect",
			writers: [
				{ id: "non-error", inference: nonError, input: () => ({}) },
				{ id: "undefined", inference: undefinedOutput, input: () => ({}) },
			],
		})
		.toWorkflow();
	const execution = await workflow.run({ source: "kept" });
	assert.equal(execution.status, "completed");
	const result = execution.result as DivergentResult<unknown>;
	assert.deepEqual(result.variants, []);
	assert.equal(result.errors.length, 2);
	assert.deepEqual(result.errors[0], {
		writerId: "non-error",
		error: "non-Error failure",
	});
	assert.equal(result.errors[1]?.writerId, "undefined");
	assert.match(result.errors[1]?.error ?? "", /undefined output/);
});

test("default fail waits for siblings, fails in the result finalizer, and exposes no partial envelope", async () => {
	const siblingGate = deferred();
	const siblingStarted = deferred();
	const firstFailed = deferred();
	let siblingFinished = false;
	let downstreamCalls = 0;
	const stepStarts: string[] = [];
	const stepFinishes: Array<{ stepRowId: string; status: string }> = [];
	const journal = {
		startStep: async ({ stepId }: { stepId: string }) => {
			stepStarts.push(stepId);
			return `row-${stepId}`;
		},
		finishStep: async (stepRowId: string, status: string) => {
			stepFinishes.push({ stepRowId, status });
		},
	};
	const failure = fakeInference(z.string(), async () => {
		firstFailed.resolve();
		throw new Error("fail-fast-must-not-win");
	});
	const sibling = fakeInference(z.string(), async () => {
		siblingStarted.resolve();
		await siblingGate.promise;
		siblingFinished = true;
		return "finished";
	});
	const workflow = chain("test.divergent-fail")
		.andDivergent({
			id: "fanout",
			writers: [
				{ id: "failure", inference: failure, input: () => ({}) },
				{ id: "sibling", inference: sibling, input: () => ({}) },
			],
		})
		.andThen({
			id: "after",
			execute: async ({ data }: { data: unknown }) => {
				downstreamCalls += 1;
				return data;
			},
		})
		.toWorkflow();
	let settled = false;
	const pending = withScope(
		{ runId: "run-fail", policy: POLICY, journal },
		() => workflow.run({}),
	);
	void pending.then(() => {
		settled = true;
	});
	let execution: { status: string; result?: unknown } | undefined;
	try {
		await bounded(firstFailed.promise, "first writer failure");
		await bounded(siblingStarted.promise, "sibling start");
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(
			settled,
			false,
			"native andAll must wait for the pending sibling",
		);
		siblingGate.resolve();
		execution = await pending;
	} finally {
		siblingGate.resolve();
		await pending;
	}
	assert.equal(siblingFinished, true);
	assert.equal(execution?.status, "error");
	assert.equal(execution?.result, null);
	assert.equal(downstreamCalls, 0);
	assert.equal(stepStarts.includes("fanout-result"), true);
	assert.deepEqual(
		stepFinishes.find((row) => row.stepRowId === "row-fanout-result"),
		{ stepRowId: "row-fanout-result", status: "error" },
	);
	assert.equal(stepStarts.includes("after"), false);
});

test("collect and fail both propagate workflow control-flow errors unchanged", async (t) => {
	for (const containment of ["fail", "collect"] as const) {
		for (const message of [
			"WORKFLOW_SUSPENDED",
			"WORKFLOW_CANCELLED",
		] as const) {
			await t.test(`${containment}: ${message}`, async () => {
				const controlError = new Error(message);
				let downstreamCalls = 0;
				const control = fakeInference(z.string(), async () => {
					throw controlError;
				});
				const sibling = fakeInference(z.string(), async () => "ok");
				const workflow = chain(`test.divergent-${containment}-${message}`)
					.andDivergent({
						id: "fanout",
						containment,
						writers: [
							{ id: "control", inference: control, input: () => ({}) },
							{ id: "sibling", inference: sibling, input: () => ({}) },
						],
					})
					.andThen({
						id: "after",
						execute: async ({ data }: { data: unknown }) => {
							downstreamCalls += 1;
							return data;
						},
					})
					.toWorkflow();
				const execution = await workflow.run({});
				assert.equal(
					execution.status,
					message === "WORKFLOW_SUSPENDED" ? "suspended" : "cancelled",
				);
				assert.equal(execution.result, null);
				assert.equal(downstreamCalls, 0);
				assert.equal(sibling.calls.length, 1);
			});
		}
	}
});

test("outer workflow retries cannot rerun successful writers in a failed fanout", async () => {
	const successful = fakeInference(z.string(), async () => "one-call");
	const failing = fakeInference(z.string(), async () => {
		throw new Error("terminal writer failure");
	});
	const workflow = chain("test.divergent-retry")
		.andDivergent({
			id: "fanout",
			writers: [
				{ id: "successful", inference: successful, input: () => ({}) },
				{ id: "failing", inference: failing, input: () => ({}) },
			],
		})
		.toWorkflow();
	const execution = await workflow.run(
		{},
		{ retryConfig: { attempts: 2, delayMs: 0 } },
	);
	assert.equal(execution.status, "error");
	assert.equal(successful.calls.length, 1);
	assert.equal(failing.calls.length, 1);
});

test("writer scopes retain their own stage, itemKey and step row under reverse completion", async () => {
	const leftGate = deferred();
	const rightGate = deferred();
	const bothScopes = deferred();
	const rightStepFinished = deferred();
	const scopes: Array<{
		writer: string;
		stage?: string;
		itemKey?: string;
		stepRowId?: string;
	}> = [];
	const finishes: string[] = [];
	const journal = {
		startStep: async ({ stepId }: { stepId: string }) => `row-${stepId}`,
		finishStep: async (stepRowId: string) => {
			finishes.push(stepRowId);
			if (stepRowId === "row-fanout-right") rightStepFinished.resolve();
		},
	};
	const record = (writer: string) => {
		const scope = currentScope();
		scopes.push({
			writer,
			stage: scope?.stage,
			itemKey: scope?.itemKey,
			stepRowId: scope?.stepRowId,
		});
		if (scopes.length === 2) bothScopes.resolve();
	};
	const left = fakeInference(z.string(), async () => {
		record("left");
		await leftGate.promise;
		return "left";
	});
	const right = fakeInference(z.string(), async () => {
		record("right");
		await rightGate.promise;
		return "right";
	});
	const workflow = chain("test.divergent-scopes")
		.andDivergent({
			id: "fanout",
			writers: [
				{ id: "left", inference: left, input: () => ({}) },
				{ id: "right", inference: right, input: () => ({}) },
			],
		})
		.toWorkflow();
	const pending = withScope(
		{
			runId: "run-scopes",
			policy: POLICY,
			journal,
			stage: "outer-stage",
			itemKey: "outer-item",
		},
		() => workflow.run({}),
	);
	try {
		await bounded(bothScopes.promise, "both writer scopes");
		rightGate.resolve();
		await bounded(rightStepFinished.promise, "right step finish");
		leftGate.resolve();
	} finally {
		leftGate.resolve();
		rightGate.resolve();
	}
	const execution = await pending;
	assert.equal(execution.status, "completed");
	assert.deepEqual(scopes, [
		{
			writer: "left",
			stage: "fanout-left",
			itemKey: "left",
			stepRowId: "row-fanout-left",
		},
		{
			writer: "right",
			stage: "fanout-right",
			itemKey: "right",
			stepRowId: "row-fanout-right",
		},
	]);
	assert.ok(
		finishes.indexOf("row-fanout-right") < finishes.indexOf("row-fanout-left"),
	);
});

test("contained writer failures remain in errors while their containment step rows succeed", async () => {
	const stepFinishes: Array<{ stepRowId: string; status: string }> = [];
	const journal = {
		startStep: async ({ stepId }: { stepId: string }) => `row-${stepId}`,
		finishStep: async (stepRowId: string, status: string) => {
			stepFinishes.push({ stepRowId, status });
		},
	};
	const failure = fakeInference(z.string(), async () => {
		throw new Error("contained-attempt-failure");
	});
	const ok = fakeInference(z.string(), async () => "ok");
	const workflow = chain("test.divergent-contained-journal")
		.andDivergent({
			id: "fanout",
			containment: "collect",
			writers: [
				{ id: "failure", inference: failure, input: () => ({}) },
				{ id: "ok", inference: ok, input: () => ({}) },
			],
		})
		.toWorkflow();
	const execution = await withScope(
		{ runId: "run-contained", policy: POLICY, journal },
		() => workflow.run({}),
	);
	assert.equal(execution.status, "completed");
	assert.deepEqual(execution.result.errors, [
		{ writerId: "failure", error: "contained-attempt-failure" },
	]);
	assert.deepEqual(
		stepFinishes.find((row) => row.stepRowId === "row-fanout-failure"),
		{ stepRowId: "row-fanout-failure", status: "success" },
	);
});

test("invalid configs fail before mapper/provider calls and do not partially append the chain", async () => {
	let mapperCalls = 0;
	let providerCalls = 0;
	let afterCalls = 0;
	const inference = fakeInference(z.string(), async () => {
		providerCalls += 1;
		return "unexpected";
	});
	const writer = (id: string) => ({
		id,
		inference,
		input: () => {
			mapperCalls += 1;
			return {};
		},
	});
	const invalid = [
		{ config: { id: " ", writers: [writer("a"), writer("b")] }, error: /id/i },
		{ config: { id: "fanout", writers: [writer("a")] }, error: /at least 2/ },
		{
			config: { id: "fanout", writers: [writer("a"), writer(" ")] },
			error: /nonblank|non-blank/i,
		},
		{
			config: { id: "fanout", writers: [writer("same"), writer("same")] },
			error: /unique/i,
		},
		{
			config: {
				id: "fanout",
				writers: [writer("a"), { ...writer("b"), inference: undefined }],
			},
			error: /inference/i,
		},
		{
			config: {
				id: "fanout",
				writers: [writer("a"), { ...writer("b"), input: undefined }],
			},
			error: /input/i,
		},
		{
			config: {
				id: "fanout",
				containment: "invalid",
				writers: [writer("a"), writer("b")],
			},
			error: /containment/i,
		},
	];
	const underTest = chain("test.divergent-validation");
	for (const entry of invalid) {
		assert.throws(
			() => underTest.andDivergent(entry.config as never),
			entry.error,
		);
	}
	const workflow = underTest
		.andThen({
			id: "after",
			execute: async ({ data }: { data: unknown }) => {
				afterCalls += 1;
				return data;
			},
		})
		.toWorkflow();
	const execution = await workflow.run({ untouched: true });
	assert.equal(execution.status, "completed");
	assert.deepEqual(execution.result, { untouched: true });
	assert.equal(afterCalls, 1);
	assert.equal(mapperCalls, 0);
	assert.equal(providerCalls, 0);
});

test("result step requires the recorded divergence input/output, not closure or initial data", async () => {
	const left = fakeInference(z.string(), async () => "left");
	const right = fakeInference(z.string(), async () => "right");
	const { result } = buildDivergent({
		id: "fanout",
		containment: "collect",
		writers: [
			{ id: "left", inference: left, input: () => ({}) },
			{ id: "right", inference: right, input: () => ({}) },
		],
	});
	const execute = result.execute as (context: {
		data: unknown;
		getStepData?: (
			id: string,
		) => { input: unknown; output: unknown } | undefined;
	}) => Promise<unknown>;
	await assert.rejects(
		execute({ data: [], getStepData: () => undefined }),
		/recorded.*fanout/i,
	);
	const reconstructed = await execute({
		data: [],
		getStepData: (id) => {
			assert.equal(id, "fanout");
			return {
				// Native fallback can corrupt this field; groupInput is authoritative.
				input: { value: "corrupt-native-fallback" },
				output: [
					{
						writerId: "left",
						status: "ok",
						output: "left",
						groupInput: { value: "preceding-input" },
					},
					{
						writerId: "right",
						status: "error",
						error: "recorded failure",
					},
				],
			};
		},
	});
	assert.deepEqual(reconstructed, {
		input: { value: "preceding-input" },
		variants: [{ writerId: "left", output: "left" }],
		errors: [{ writerId: "right", error: "recorded failure" }],
	});
});

async function replayFixture(
	id: string,
	options: {
		run?: { checkpointInterval: number; disableCheckpointing?: boolean };
		firstWriterFailure?: boolean;
	} = {},
) {
	const memory = new Memory({ storage: new InMemoryStorageAdapter() });
	const calls = { seed: 0, after: 0 };
	const left = fakeInference(z.object({ text: z.string() }), async () => {
		if (options.firstWriterFailure) throw new Error("left failure");
		return { text: "left" };
	});
	const right = fakeInference(z.object({ count: z.number() }), async () => ({
		count: 2,
	}));
	const workflow = createWorkflowChain({
		id,
		name: id,
		input: z.object({ value: z.number() }),
		result: z.any(),
		memory,
	})
		.andThen({
			id: "seed",
			execute: async ({ data }: { data: { value: number } }) => {
				calls.seed += 1;
				return data;
			},
		})
		.andDivergent({
			id: "fanout",
			containment: options.firstWriterFailure ? "collect" : "fail",
			writers: [
				{ id: "left", inference: left, input: () => ({}) },
				{ id: "right", inference: right, input: () => ({}) },
			],
		})
		.andThen({
			id: "after",
			execute: async ({ data }: { data: DivergentResult<unknown> }) => {
				calls.after += 1;
				return {
					variants: data.variants.length,
					errors: data.errors,
					input: data.input,
				};
			},
		})
		.toWorkflow();
	const original = await workflow.run(
		{ value: 7 },
		{
			executionId: `${id}-source`,
			...(options.run ?? { checkpointInterval: 1 }),
		},
	);
	assert.equal(original.status, "completed");
	assert.deepEqual(original.result, {
		variants: options.firstWriterFailure ? 1 : 2,
		errors: options.firstWriterFailure
			? [{ writerId: "left", error: "left failure" }]
			: [],
		input: { value: 7 },
	});
	assert.deepEqual(
		{
			seed: calls.seed,
			after: calls.after,
			left: left.calls.length,
			right: right.calls.length,
		},
		{ seed: 1, after: 1, left: 1, right: 1 },
	);
	return { workflow, original, calls, left, right };
}

test("replay from result reuses the recorded aggregate with zero writer calls", async () => {
	const { workflow, original, calls, left, right } = await replayFixture(
		"test.divergent-result-replay",
	);
	const replay = await workflow.timeTravel({
		executionId: original.executionId,
		stepId: "fanout-result",
	});
	assert.equal(replay.status, "completed");
	assert.deepEqual(replay.result, original.result);
	assert.deepEqual(
		{
			seed: calls.seed,
			after: calls.after,
			left: left.calls.length,
			right: right.calls.length,
		},
		{ seed: 1, after: 2, left: 1, right: 1 },
	);
});

test("replay from divergence is group-atomic and reruns every writer", async () => {
	const { workflow, original, calls, left, right } = await replayFixture(
		"test.divergent-group-replay",
	);
	const replay = await workflow.timeTravel({
		executionId: original.executionId,
		stepId: "fanout",
	});
	assert.equal(replay.status, "completed");
	assert.deepEqual(replay.result, original.result);
	assert.deepEqual(
		{
			seed: calls.seed,
			after: calls.after,
			left: left.calls.length,
			right: right.calls.length,
		},
		{ seed: 1, after: 2, left: 2, right: 2 },
	);
});

test("control flow outranks an ordinary sibling failure in either writer order", async (t) => {
	for (const message of ["WORKFLOW_SUSPENDED", "WORKFLOW_CANCELLED"] as const) {
		for (const controlFirst of [false, true]) {
			await t.test(`${message}, controlFirst=${controlFirst}`, async () => {
				const bothStarted = deferred();
				const ordinaryGate = deferred();
				const controlGate = deferred();
				const ordinaryFinished = deferred();
				const started: string[] = [];
				const completed: string[] = [];
				let downstreamCalls = 0;
				const start = (id: string) => {
					started.push(id);
					if (started.length === 2) bothStarted.resolve();
				};
				const ordinary = fakeInference(z.string(), async () => {
					start("ordinary");
					await ordinaryGate.promise;
					completed.push("ordinary");
					ordinaryFinished.resolve();
					throw new Error("ordinary sibling failure");
				});
				const control = fakeInference(z.string(), async () => {
					start("control");
					await controlGate.promise;
					completed.push("control");
					throw new Error(message);
				});
				const ordinaryWriter = {
					id: "ordinary",
					inference: ordinary,
					input: () => ({}),
				};
				const controlWriter = {
					id: "control",
					inference: control,
					input: () => ({}),
				};
				const workflow = chain(
					`test.divergent-priority-${message}-${controlFirst}`,
				)
					.andDivergent({
						id: "fanout",
						containment: "fail",
						writers: controlFirst
							? [controlWriter, ordinaryWriter]
							: [ordinaryWriter, controlWriter],
					})
					.andThen({
						id: "after",
						execute: async ({ data }: { data: unknown }) => {
							downstreamCalls += 1;
							return data;
						},
					})
					.toWorkflow();
				let settled = false;
				const pending = workflow.run(
					{},
					{ retryConfig: { attempts: 2, delayMs: 0 } },
				);
				void pending.then(() => {
					settled = true;
				});
				let execution: { status: string; result?: unknown } | undefined;
				try {
					await bounded(bothStarted.promise, "both priority writers started");
					ordinaryGate.resolve();
					await bounded(ordinaryFinished.promise, "ordinary sibling failed");
					await new Promise<void>((resolve) => setImmediate(resolve));
					assert.equal(settled, false, "control sibling must settle first");
					controlGate.resolve();
					execution = await pending;
				} finally {
					ordinaryGate.resolve();
					controlGate.resolve();
					await pending;
				}
				assert.equal(
					execution?.status,
					message === "WORKFLOW_SUSPENDED" ? "suspended" : "cancelled",
				);
				assert.equal(execution?.result, null);
				assert.deepEqual(completed.sort(), ["control", "ordinary"]);
				assert.equal(ordinary.calls.length, 1);
				assert.equal(control.calls.length, 1);
				assert.equal(downstreamCalls, 0);
			});
		}
	}
});

test("suspend then resume reruns the whole group despite an earlier ordinary failure", async () => {
	const memory = new Memory({ storage: new InMemoryStorageAdapter() });
	let ordinaryAttempts = 0;
	let controlAttempts = 0;
	const ordinary = fakeInference(z.string(), async () => {
		ordinaryAttempts += 1;
		if (ordinaryAttempts === 1) throw new Error("first-pass ordinary error");
		return "ordinary-resumed";
	});
	const control = fakeInference(z.string(), async () => {
		controlAttempts += 1;
		if (controlAttempts === 1) throw new Error("WORKFLOW_SUSPENDED");
		return "control-resumed";
	});
	const workflow = createWorkflowChain({
		id: "test.divergent-suspend-resume",
		name: "Divergent suspend resume",
		input: z.object({ value: z.string() }),
		result: z.any(),
		memory,
	})
		.andDivergent({
			id: "fanout",
			containment: "fail",
			writers: [
				{ id: "ordinary", inference: ordinary, input: () => ({}) },
				{ id: "control", inference: control, input: () => ({}) },
			],
		})
		.toWorkflow();
	const suspended = await workflow.run({ value: "durable-input" });
	assert.equal(suspended.status, "suspended");
	assert.equal(suspended.result, null);
	assert.deepEqual([ordinary.calls.length, control.calls.length], [1, 1]);

	assert.ok(suspended.suspension);
	const resumed = await workflow.run(
		{ value: "durable-input" },
		{
			executionId: suspended.executionId,
			resumeFrom: {
				executionId: suspended.executionId,
				checkpoint: suspended.suspension.checkpoint,
				resumeStepIndex: suspended.suspension.suspendedStepIndex,
				lastEventSequence: suspended.suspension.lastEventSequence,
			},
		},
	);
	assert.equal(resumed.status, "completed");
	assert.deepEqual(resumed.result, {
		input: { value: "durable-input" },
		variants: [
			{ writerId: "ordinary", output: "ordinary-resumed" },
			{ writerId: "control", output: "control-resumed" },
		],
		errors: [],
	});
	assert.deepEqual([ordinary.calls.length, control.calls.length], [2, 2]);
});

test("fail finalizer preserves the original ordinary error class and cause on the live path", async () => {
	class WriterFailure extends Error {
		constructor(message: string, cause: unknown) {
			super(message, { cause });
			this.name = "WriterFailure";
		}
	}
	const cause = new Error("root cause");
	const original = new WriterFailure("writer failed with identity", cause);
	const failure = fakeInference(z.string(), async () => {
		throw original;
	});
	const sibling = fakeInference(z.string(), async () => "ok");
	const finishes: Array<{ stepRowId: string; status: string }> = [];
	const journal = {
		startStep: async ({ stepId }: { stepId: string }) => `row-${stepId}`,
		finishStep: async (stepRowId: string, status: string) => {
			finishes.push({ stepRowId, status });
		},
	};
	const workflow = chain("test.divergent-error-identity")
		.andDivergent({
			id: "fanout",
			writers: [
				{ id: "failure", inference: failure, input: () => ({}) },
				{ id: "sibling", inference: sibling, input: () => ({}) },
			],
		})
		.toWorkflow();
	const execution = await withScope(
		{ runId: "run-error-identity", policy: POLICY, journal },
		() => workflow.run({}),
	);
	assert.equal(execution.status, "error");
	assert.equal(execution.error, original);
	assert.ok(execution.error instanceof WriterFailure);
	assert.equal((execution.error as WriterFailure).cause, cause);
	assert.deepEqual(
		finishes.find((row) => row.stepRowId === "row-fanout-result"),
		{ stepRowId: "row-fanout-result", status: "error" },
	);
});

test("fail finalizer reconstructs a plain Error when replay lacks the live side channel", async () => {
	const left = fakeInference(z.string(), async () => "left");
	const right = fakeInference(z.string(), async () => "right");
	const { result } = buildDivergent({
		id: "fanout",
		containment: "fail",
		writers: [
			{ id: "left", inference: left, input: () => ({}) },
			{ id: "right", inference: right, input: () => ({}) },
		],
	});
	const execute = result.execute as (context: {
		data: unknown;
		getStepData: (id: string) => { input: unknown; output: unknown };
	}) => Promise<unknown>;
	await assert.rejects(
		execute({
			data: [],
			getStepData: () => ({
				input: { value: "ignored" },
				output: [
					{
						writerId: "left",
						status: "error",
						error: "recorded ordinary failure",
						groupInput: { value: "recorded" },
					},
					{ writerId: "right", status: "ok", output: "right" },
				],
			}),
		}),
		(error: unknown) => {
			assert.ok(error instanceof Error);
			assert.equal(error.message, "recorded ordinary failure");
			return true;
		},
	);
});

test("valid JSON null, false, zero and nested collections round-trip unchanged", async () => {
	const values = [null, false, 0, { nested: [null, false, 0, { text: "ok" }] }];
	const workflow = chain("test.divergent-valid-json")
		.andDivergent({
			id: "fanout",
			containment: "collect",
			writers: values.map((value, index) => ({
				id: `writer-${index}`,
				inference: fakeInference(z.any(), async () => value),
				input: () => ({}),
			})) as never,
		})
		.toWorkflow();
	const execution = await workflow.run({
		input: { nested: [null, false, 0, { text: "unchanged" }] },
	});
	assert.equal(execution.status, "completed");
	assert.deepEqual(execution.result, {
		input: { input: { nested: [null, false, 0, { text: "unchanged" }] } },
		variants: values.map((output, index) => ({
			writerId: `writer-${index}`,
			output,
		})),
		errors: [],
	});
});

test("non-durable writer values are contained in collect and fail in the finalizer in fail mode", async (t) => {
	const invalidOutputs: Array<[string, () => unknown]> = [
		["BigInt", () => 1n],
		[
			"circular",
			() => {
				const value: { self?: unknown } = {};
				value.self = value;
				return value;
			},
		],
		["NaN", () => Number.NaN],
		["Infinity", () => Number.POSITIVE_INFINITY],
		["symbol", () => Symbol("lost")],
		["function", () => () => "lost"],
		["nested undefined", () => ({ nested: [{ lost: undefined }] })],
		["non-JSON object", () => new Date(0)],
		[
			"non-enumerable toJSON",
			() => {
				const value = { text: "otherwise valid" };
				Object.defineProperty(value, "toJSON", {
					value: () => 1n,
					enumerable: false,
				});
				return value;
			},
		],
		[
			"inherited non-enumerable array toJSON",
			() => {
				const value = [null, false, 0];
				const prototype = Object.create(Array.prototype) as object;
				Object.defineProperty(prototype, "toJSON", {
					value: () => 1n,
					enumerable: false,
				});
				Object.setPrototypeOf(value, prototype);
				return value;
			},
		],
	];
	for (const containment of ["collect", "fail"] as const) {
		for (const [label, makeValue] of invalidOutputs) {
			await t.test(`${containment}: ${label}`, async () => {
				const good = fakeInference(z.object({ ok: z.boolean() }), async () => ({
					ok: true,
				}));
				const invalid = fakeInference(z.any(), async () => makeValue());
				const expectedError = label.includes("toJSON")
					? /custom toJSON/
					: /JSON-durable/;
				let downstreamCalls = 0;
				const workflow = chain(
					`test.divergent-json-${containment}-${label.replaceAll(" ", "-")}`,
				)
					.andDivergent({
						id: "fanout",
						containment,
						writers: [
							{ id: "good", inference: good, input: () => ({}) },
							{ id: "invalid", inference: invalid, input: () => ({}) },
						],
					})
					.andThen({
						id: "after",
						execute: async ({ data }: { data: unknown }) => {
							downstreamCalls += 1;
							return data;
						},
					})
					.toWorkflow();
				const execution = await workflow.run({ source: "valid" });
				if (containment === "collect") {
					assert.equal(execution.status, "completed");
					const result = execution.result as DivergentResult<unknown>;
					assert.deepEqual(result.variants, [
						{ writerId: "good", output: { ok: true } },
					]);
					assert.equal(result.errors.length, 1);
					assert.equal(result.errors[0]?.writerId, "invalid");
					assert.match(result.errors[0]?.error ?? "", expectedError);
					assert.doesNotThrow(() => JSON.stringify(result));
				} else {
					assert.equal(execution.status, "error");
					assert.equal(execution.result, null);
					assert.ok(execution.error instanceof Error);
					assert.match((execution.error as Error).message, expectedError);
				}
				assert.equal(downstreamCalls, containment === "collect" ? 1 : 0);
			});
		}
	}
});

test("invalid shared divergence input fails without becoming a collect result or writer error", async () => {
	const left = fakeInference(z.string(), async () => "left");
	const right = fakeInference(z.string(), async () => "right");
	const config = {
		id: "fanout",
		containment: "collect",
		writers: [
			{ id: "left", inference: left, input: () => ({}) },
			{ id: "right", inference: right, input: () => ({}) },
		],
	} satisfies DivergentConfig<unknown>;
	const execution = await chain("test.divergent-invalid-input")
		.andDivergent(config)
		.toWorkflow()
		.run({ durable: 1n });
	assert.equal(execution.status, "error");
	assert.equal(execution.result, null);
	assert.ok(execution.error instanceof Error);
	assert.match(
		(execution.error as Error).message,
		/andDivergent input.*JSON-durable/,
	);
	assert.doesNotMatch((execution.error as Error).message, /writer/);

	const { result } = buildDivergent(config);
	const circular: { self?: unknown } = {};
	circular.self = circular;
	const execute = result.execute as (context: {
		data: unknown;
		getStepData: (id: string) => { input: unknown; output: unknown };
	}) => Promise<unknown>;
	await assert.rejects(
		execute({
			data: [],
			getStepData: () => ({
				input: { value: "unreliable" },
				output: [
					{
						writerId: "left",
						status: "ok",
						output: "left",
						groupInput: circular,
					},
					{ writerId: "right", status: "ok", output: "right" },
				],
			}),
		}),
		/andDivergent input.*JSON-durable/,
	);
});

test("hostile circular null-prototype throws use the total constant fallback", async () => {
	const hostile = Object.create(null) as { self?: unknown };
	hostile.self = hostile;
	const failure = fakeInference(z.string(), async () => {
		throw hostile;
	});
	const good = fakeInference(z.object({ ok: z.boolean() }), async () => ({
		ok: true,
	}));
	const workflow = chain("test.divergent-hostile-error")
		.andDivergent({
			id: "fanout",
			containment: "collect",
			writers: [
				{ id: "failure", inference: failure, input: () => ({}) },
				{ id: "good", inference: good, input: () => ({}) },
			],
		})
		.toWorkflow();
	const execution = await workflow.run({ source: "kept" });
	assert.equal(execution.status, "completed");
	assert.deepEqual(execution.result, {
		input: { source: "kept" },
		variants: [{ writerId: "good", output: { ok: true } }],
		errors: [{ writerId: "failure", error: "[unprintable thrown value]" }],
	});
	assert.doesNotThrow(() => JSON.stringify(execution.result));
});

test("defineDivergentWriter preserves declarations and correlates mapper input with inference", async () => {
	const { defineDivergentWriter } = await import("./divergent");
	const declareWriter = defineDivergentWriter<{ value: string }>();
	const textInference = fakeInference(
		z.object({ text: z.string() }),
		async (_input: { value: string }) => ({ text: "text" }),
	);
	const countInference = fakeInference(
		z.object({ count: z.number() }),
		async (_input: { length: number }) => ({ count: 1 }),
	);
	const textDeclaration = {
		id: "text",
		inference: textInference,
		input: ({ data }: { data: Readonly<{ value: string }> }) => ({
			value: data.value,
		}),
	};
	const textWriter = declareWriter(textDeclaration);
	assert.equal(textWriter, textDeclaration);
	const countWriter = declareWriter({
		id: "count",
		inference: countInference,
		input: ({ data }) => ({ length: data.value.length }),
	});
	declareWriter({
		id: "wrong-mapper",
		inference: textInference,
		// @ts-expect-error mapper output must match the inference input
		input: () => ({ length: 123 }),
	});
	const typedConfig = {
		id: "fanout",
		writers: [textWriter, countWriter],
	} satisfies DivergentConfig<{ value: string }>;
	const execution = await chain("test.divergent-writer-helper")
		.andDivergent(typedConfig)
		.toWorkflow()
		.run({ value: "abc" });
	assert.equal(execution.status, "completed");
	assert.deepEqual(execution.result.variants, [
		{ writerId: "text", output: { text: "text" } },
		{ writerId: "count", output: { count: 1 } },
	]);
});

test("result replay keeps input with disabled and sparse checkpointing", async (t) => {
	for (const [label, run] of [
		["disabled", { checkpointInterval: 1, disableCheckpointing: true }],
		["sparse", { checkpointInterval: 99 }],
	] as const) {
		await t.test(label, async () => {
			const { workflow, original, calls, left, right } = await replayFixture(
				`test.divergent-${label}-result-replay`,
				{ run },
			);
			const replay = await workflow.timeTravel({
				executionId: original.executionId,
				stepId: "fanout-result",
			});
			assert.equal(replay.status, "completed");
			assert.deepEqual(replay.result, original.result);
			assert.deepEqual(
				{
					seed: calls.seed,
					after: calls.after,
					left: left.calls.length,
					right: right.calls.length,
				},
				{ seed: 1, after: 2, left: 1, right: 1 },
			);
		});
	}
});

test("divergence replay reruns every writer once with disabled and sparse checkpointing", async (t) => {
	for (const [label, run] of [
		["disabled", { checkpointInterval: 1, disableCheckpointing: true }],
		["sparse", { checkpointInterval: 99 }],
	] as const) {
		await t.test(label, async () => {
			const { workflow, original, calls, left, right } = await replayFixture(
				`test.divergent-${label}-group-replay`,
				{ run },
			);
			const replay = await workflow.timeTravel({
				executionId: original.executionId,
				stepId: "fanout",
			});
			assert.equal(replay.status, "completed");
			assert.deepEqual(replay.result, original.result);
			assert.deepEqual(
				{
					seed: calls.seed,
					after: calls.after,
					left: left.calls.length,
					right: right.calls.length,
				},
				{ seed: 1, after: 2, left: 2, right: 2 },
			);
		});
	}
});

test("collect result replay restores input when the first writer failed", async () => {
	const { workflow, original, calls, left, right } = await replayFixture(
		"test.divergent-collect-first-error-replay",
		{
			run: { checkpointInterval: 1, disableCheckpointing: true },
			firstWriterFailure: true,
		},
	);
	const replay = await workflow.timeTravel({
		executionId: original.executionId,
		stepId: "fanout-result",
	});
	assert.equal(replay.status, "completed");
	assert.deepEqual(replay.result, original.result);
	assert.deepEqual(
		{
			seed: calls.seed,
			after: calls.after,
			left: left.calls.length,
			right: right.calls.length,
		},
		{ seed: 1, after: 2, left: 1, right: 1 },
	);
});

test("control-flow traps become contained string errors with the good sibling retained", async (t) => {
	const proxy = new Proxy(
		{},
		{
			getPrototypeOf: () => {
				throw new Error("getPrototypeOf trap");
			},
		},
	);
	const throwingMessage = new Error("placeholder");
	Object.defineProperty(throwingMessage, "message", {
		get: () => {
			throw new Error("message getter trap");
		},
	});
	for (const [label, thrown] of [
		["proxy", proxy],
		["throwing message", throwingMessage],
	] as const) {
		await t.test(label, async () => {
			const failure = fakeInference(z.string(), async () => {
				throw thrown;
			});
			const good = fakeInference(z.object({ ok: z.boolean() }), async () => ({
				ok: true,
			}));
			const workflow = chain(`test.divergent-control-trap-${label}`)
				.andDivergent({
					id: "fanout",
					containment: "collect",
					writers: [
						{ id: "failure", inference: failure, input: () => ({}) },
						{ id: "good", inference: good, input: () => ({}) },
					],
				})
				.toWorkflow();
			const execution = await workflow.run({ source: "kept" });
			assert.equal(execution.status, "completed");
			const result = execution.result as DivergentResult<unknown>;
			assert.deepEqual(result.variants, [
				{ writerId: "good", output: { ok: true } },
			]);
			assert.equal(result.errors.length, 1);
			assert.equal(result.errors[0]?.writerId, "failure");
			assert.equal(typeof result.errors[0]?.error, "string");
			assert.doesNotThrow(() => JSON.stringify(result));
		});
	}
});

test("error formatting always returns durable strings for hostile Error and proxy values", async () => {
	const numericMessage = new Error("placeholder");
	Object.defineProperty(numericMessage, "message", { value: 1n });
	const structuredMessage = new Error("placeholder");
	Object.defineProperty(structuredMessage, "message", {
		value: { structured: true },
	});
	const throwingMessage = new Error("placeholder");
	Object.defineProperty(throwingMessage, "message", {
		get: () => {
			throw new Error("message getter trap");
		},
		enumerable: true,
	});
	const proxy = new Proxy(
		{},
		{
			getPrototypeOf: () => {
				throw new Error("formatter getPrototypeOf trap");
			},
		},
	);
	const thrown = [
		["numeric", numericMessage],
		["structured", structuredMessage],
		["getter", throwingMessage],
		["proxy", proxy],
		["string", "ordinary string unchanged"],
	] as const;
	const good = fakeInference(z.object({ ok: z.boolean() }), async () => ({
		ok: true,
	}));
	const workflow = chain("test.divergent-total-error-formatting")
		.andDivergent({
			id: "fanout",
			containment: "collect",
			writers: [
				...thrown.map(([id, value]) => ({
					id,
					inference: fakeInference(z.string(), async () => {
						throw value;
					}),
					input: () => ({}),
				})),
				{ id: "good", inference: good, input: () => ({}) },
			] as never,
		})
		.toWorkflow();
	const execution = await workflow.run({ source: "kept" });
	assert.equal(execution.status, "completed");
	const result = execution.result as DivergentResult<unknown>;
	assert.deepEqual(result.variants, [
		{ writerId: "good", output: { ok: true } },
	]);
	assert.deepEqual(
		result.errors.map(({ writerId, error }) => ({ writerId, error })),
		[
			{ writerId: "numeric", error: "{}" },
			{ writerId: "structured", error: "{}" },
			{ writerId: "getter", error: "[unprintable thrown value]" },
			{ writerId: "proxy", error: "{}" },
			{ writerId: "string", error: "ordinary string unchanged" },
		],
	);
	for (const failure of result.errors) {
		assert.equal(typeof failure.error, "string");
	}
	assert.doesNotThrow(() => JSON.stringify(result));
});

test("fail finalizer converts values unsafe for native rethrow into PatternExecutionError", async (t) => {
	await t.test("hostile null-prototype original", async () => {
		const hostile = Object.create(null) as { self?: unknown };
		hostile.self = hostile;
		const failure = fakeInference(z.string(), async () => {
			throw hostile;
		});
		const sibling = fakeInference(z.string(), async () => "ok");
		const workflow = chain("test.divergent-unsafe-hostile-rethrow")
			.andDivergent({
				id: "fanout",
				containment: "fail",
				writers: [
					{ id: "failure", inference: failure, input: () => ({}) },
					{ id: "sibling", inference: sibling, input: () => ({}) },
				],
			})
			.toWorkflow();
		const execution = await workflow.run({});
		assert.equal(execution.status, "error");
		assert.equal(execution.result, null);
		assert.ok(execution.error instanceof PatternExecutionError);
		assert.notEqual(execution.error, hostile);
		assert.equal(
			Object.getPrototypeOf(execution.error),
			PatternExecutionError.prototype,
		);
		assert.equal(
			(execution.error as Error).message,
			"[unprintable thrown value]",
		);
	});

	await t.test("proxy getPrototypeOf safety probe", async () => {
		const trap = new Error("native safety probe trap");
		const proxy = new Proxy(
			{},
			{
				getPrototypeOf: () => {
					throw trap;
				},
			},
		);
		const failure = fakeInference(z.string(), async () => {
			throw proxy;
		});
		const sibling = fakeInference(z.string(), async () => "ok");
		const workflow = chain("test.divergent-unsafe-proxy-rethrow")
			.andDivergent({
				id: "fanout",
				containment: "fail",
				writers: [
					{ id: "failure", inference: failure, input: () => ({}) },
					{ id: "sibling", inference: sibling, input: () => ({}) },
				],
			})
			.toWorkflow();
		const execution = await workflow.run({});
		assert.equal(execution.status, "error");
		assert.ok(execution.error instanceof PatternExecutionError);
		assert.notEqual(execution.error, proxy);
		assert.notEqual(execution.error, trap);
		assert.equal(
			Object.getPrototypeOf(execution.error),
			PatternExecutionError.prototype,
		);
		assert.equal((execution.error as Error).message, "{}");
	});
});
