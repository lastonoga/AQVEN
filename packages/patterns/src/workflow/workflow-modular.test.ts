import assert from "node:assert/strict";
import { test } from "node:test";
import { resolvePolicy, withScope } from "@aqven/core";
import {
	AgentRegistry,
	InMemoryObservabilityAdapter,
	createVoltAgentObservability,
} from "@voltagent/core";
import { z } from "zod";
import { defineWorkflow } from "../define-workflow";
import * as legacyWorkflow from "../workflow";
import * as modularWorkflow from "./index";

AgentRegistry.getInstance().setGlobalObservability(
	createVoltAgentObservability({
		storage: new InMemoryObservabilityAdapter({ cleanupIntervalMs: 0 }),
		voltOpsSync: { sampling: { strategy: "never" } },
	} as never),
);

const DEFAULT_POLICY = resolvePolicy({});

type AssertAssignable<_A extends _B, _B> = true;
const _sampleInputSchema = z.object({ label: z.string() });
const _sampleResultSchema = z.object({ ok: z.boolean() });
const _modularBuiltWorkflow = modularWorkflow
	.createWorkflowChain({
		id: "parity-check",
		name: "parity-check",
		input: _sampleInputSchema,
		result: _sampleResultSchema,
	})
	.andThen({
		id: "step-a",
		execute: ({ data }) => ({ ok: data.label.length > 0 }),
	})
	.toWorkflow();
const _legacyBuiltWorkflow = legacyWorkflow
	.createWorkflowChain({
		id: "parity-check",
		name: "parity-check",
		input: _sampleInputSchema,
		result: _sampleResultSchema,
	})
	.andThen({
		id: "step-a",
		execute: ({ data }) => ({ ok: data.label.length > 0 }),
	})
	.toWorkflow();
void _modularBuiltWorkflow;
void _legacyBuiltWorkflow;

type _WorkflowTypeParity = [
	AssertAssignable<
		modularWorkflow.SubWorkflowOptions<{ a: number }>,
		legacyWorkflow.SubWorkflowOptions<{ a: number }>
	>,
	AssertAssignable<
		legacyWorkflow.SubWorkflowOptions<{ a: number }>,
		modularWorkflow.SubWorkflowOptions<{ a: number }>
	>,
	AssertAssignable<typeof _modularBuiltWorkflow, typeof _legacyBuiltWorkflow>,
	AssertAssignable<typeof _legacyBuiltWorkflow, typeof _modularBuiltWorkflow>,
];
const _workflowParityOk: _WorkflowTypeParity = [true, true, true, true];
void _workflowParityOk;

test("workflow/index barrel exports 100% of values exported by ../workflow", () => {
	assert.deepEqual(
		Object.keys(modularWorkflow).sort(),
		Object.keys(legacyWorkflow).sort(),
	);
});

test("createWorkflowChain preserves typed steps, initialInput, and collect containment helpers", async () => {
	const inputSchema = z.object({
		prefix: z.string(),
		values: z.array(z.number()),
	});
	const resultSchema = z.object({
		prefix: z.string(),
		doubled: z.array(z.number()),
		firstValid: z.number(),
	});

	const wf = modularWorkflow
		.createWorkflowChain({
			id: "modular-chain-types",
			name: "modular-chain-types",
			input: inputSchema,
			result: resultSchema,
		})
		.andThen({
			id: "prepare",
			execute: ({ data }) => data.values,
		})
		.andForEach({
			id: "double-each",
			items: ({ data }) => data,
			containment: "collect",
			concurrency: 2,
			step: {
				id: "double-item",
				execute: ({ data }) => {
					if (data < 0) {
						throw new Error("negative value rejected");
					}
					return data * 2;
				},
			},
		})
		.andThen({
			id: "summarize",
			execute: ({ data, initialInput, steps }) => {
				const preparedCount: number = steps.prepare.length;
				assert.equal(preparedCount, 3);
				const okValues = modularWorkflow.successfulOutputs(data);
				const firstValid = modularWorkflow.requireSingleSuccess(data, "double");
				return {
					prefix: initialInput.prefix,
					doubled: okValues,
					firstValid,
				};
			},
		})
		.toWorkflow();

	const outcome = await withScope(
		{ runId: "run-modular-1", policy: DEFAULT_POLICY },
		() => wf.run({ prefix: "batch", values: [3, -1, 5] }),
	);
	assert.equal(outcome.status, "completed");
	assert.deepEqual(outcome.result, {
		prefix: "batch",
		doubled: [6, 10],
		firstValid: 6,
	});
});

test("andForEach pull-backpressure gates map() item materialization via Scope.waitForBackpressure", async () => {
	const items = ["a", "b", "c", "d", "e"];
	const mappedOrder: string[] = [];
	let gateCalls = 0;
	let unblockGate!: () => void;
	let notifyBlocked!: () => void;
	const blockedOnThird = new Promise<void>((resolve) => {
		notifyBlocked = resolve;
	});

	const waitForBackpressure = async () => {
		gateCalls += 1;
		if (gateCalls <= 2) return;
		if (gateCalls === 3) {
			notifyBlocked();
			await new Promise<void>((resolve) => {
				unblockGate = resolve;
			});
		}
	};

	const wf = modularWorkflow
		.createWorkflowChain({
			id: "modular-backpressure",
			name: "modular-backpressure",
			input: z.array(z.string()),
			result: z.array(z.string()),
		})
		.andForEach({
			id: "gated-foreach",
			items: ({ data }) => data,
			concurrency: 2,
			map: (_ctx, item) => {
				mappedOrder.push(item);
				return item.toUpperCase();
			},
			step: {
				id: "echo",
				execute: async ({ data }) => data,
			},
		})
		.toWorkflow();

	const runPromise = withScope(
		{
			runId: "run-modular-bp",
			policy: DEFAULT_POLICY,
			waitForBackpressure,
		},
		() => wf.run(items),
	);

	await blockedOnThird;
	assert.deepEqual(
		mappedOrder,
		["a", "b"],
		"items beyond gate capacity must not run map() while backpressure is active",
	);

	unblockGate();
	const outcome = await runPromise;
	assert.equal(outcome.status, "completed");
	assert.deepEqual(outcome.result, ["A", "B", "C", "D", "E"]);
});

test("andWorkflow propagates durable sub-workflow HITL suspension and validates suspendSchema", async () => {
	const suspendPayloadSchema = z
		.object({
			reviewId: z.string(),
			itemCount: z.number(),
		})
		.strict();

	const childWorkflow = defineWorkflow({
		id: "modular-child-hitl",
		input: z.object({ count: z.number() }),
		result: z.object({ approved: z.boolean() }),
		suspendSchema: suspendPayloadSchema,
		inferences: {},
		build: (_deps, { chain }) =>
			chain.andThen({
				id: "gate",
				execute: async ({ data, suspend }) => {
					if (data.count > 0) {
						return await suspend("Manual approval required", {
							reviewId: "rev-1",
							itemCount: data.count,
						});
					}
					return { approved: true };
				},
			}),
	});

	const parentWorkflow = modularWorkflow
		.createWorkflowChain({
			id: "modular-parent-hitl",
			name: "modular-parent-hitl",
			input: z.object({ count: z.number() }),
			result: z.object({ approved: z.boolean() }),
			suspendSchema: suspendPayloadSchema,
		})
		.andWorkflow(childWorkflow)
		.toWorkflow();

	const outcome = await withScope(
		{ runId: "run-modular-hitl", policy: DEFAULT_POLICY },
		() =>
			parentWorkflow.run(
				{ count: 4 },
				{
					suspendController: (
						parentWorkflow as unknown as {
							createSuspendController: () => ReturnType<
								typeof import("../step").createStepSuspendController
							>;
						}
					).createSuspendController(),
				},
			),
	);

	assert.equal(outcome.status, "suspended");
	assert.equal(outcome.suspension?.reason, "Manual approval required");
	assert.deepEqual(outcome.suspension?.suspendData, {
		reviewId: "rev-1",
		itemCount: 4,
	});
});
