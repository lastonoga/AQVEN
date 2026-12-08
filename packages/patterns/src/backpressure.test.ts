import assert from "node:assert/strict";
import { test } from "node:test";
import { resolvePolicy, withScope } from "@aqven/core";
import {
	AgentRegistry,
	InMemoryObservabilityAdapter,
	createVoltAgentObservability,
} from "@voltagent/core";
import { z } from "zod";
import { batch } from "./batch";
import { resolveForEachConcurrency } from "./step";
import { createWorkflowChain } from "./workflow";

AgentRegistry.getInstance().setGlobalObservability(
	createVoltAgentObservability({
		storage: new InMemoryObservabilityAdapter({ cleanupIntervalMs: 0 }),
		voltOpsSync: { sampling: { strategy: "never" } },
	} as never),
);

const DEFAULT_POLICY = resolvePolicy({});

test("Scope.waitForBackpressure gates map() materialization before allocating item buffers", async () => {
	const items = Array.from({ length: 10 }, (_, idx) => `item-${idx}`);
	const mappedIndices: number[] = [];
	const executedIndices: number[] = [];

	let gateCalls = 0;
	let releaseBackpressure: (() => void) | undefined;
	const backpressureReached = new Promise<void>((resolve) => {
		const waitForBackpressure = async () => {
			gateCalls += 1;
			if (gateCalls <= 2) return;
			if (gateCalls === 3) {
				resolve();
				await new Promise<void>((unblock) => {
					releaseBackpressure = unblock;
				});
			}
		};
		void waitForBackpressure;
	});
	void backpressureReached;

	let notifyThirdGate!: () => void;
	const thirdGateBlocked = new Promise<void>((resolve) => {
		notifyThirdGate = resolve;
	});

	let blocked = true;
	const gateWaiters: Array<() => void> = [];
	const waitForBackpressure = async () => {
		gateCalls += 1;
		if (gateCalls <= 2 || !blocked) {
			return;
		}
		if (gateCalls === 3) {
			notifyThirdGate();
		}
		await new Promise<void>((resolve) => {
			gateWaiters.push(resolve);
		});
	};

	const chain = createWorkflowChain({
		id: "test.backpressure.map",
		name: "Backpressure Map Gate",
		input: z.object({ items: z.array(z.string()) }),
		result: z.array(z.string()),
	}).andForEach({
		id: "fanout",
		items: ({ data }) => data.items,
		map: (_ctx, item, index) => {
			mappedIndices.push(index);
			return {
				label: item,
				heavyBuffer: Buffer.alloc(1024, index),
			};
		},
		step: {
			id: "consume",
			execute: async ({ data }) => {
				const idx = Number(data.label.replace("item-", ""));
				executedIndices.push(idx);
				return `${data.label}:${data.heavyBuffer.byteLength}`;
			},
		},
	});

	const runPromise = withScope(
		{
			runId: "run-bp-1",
			policy: DEFAULT_POLICY,
			waitForBackpressure,
		},
		() => chain.run({ items }),
	);

	await thirdGateBlocked;
	// Give pending microtasks a turn to prove items 2..9 cannot materialize map()
	await new Promise((resolve) => setTimeout(resolve, 15));

	assert.deepEqual(
		mappedIndices,
		[0, 1],
		"map() must only materialize the 2 admitted items while backpressure blocks",
	);
	for (let idx = 3; idx < 10; idx += 1) {
		assert.equal(
			mappedIndices.includes(idx),
			false,
			`item index ${idx} must not materialize map() before backpressure releases`,
		);
	}

	blocked = false;
	while (gateWaiters.length > 0) {
		gateWaiters.shift()?.();
	}

	const outcome = await runPromise;
	assert.equal(mappedIndices.length, 10);
	assert.equal(executedIndices.length, 10);
	assert.deepEqual(
		outcome.result,
		items.map((item) => `${item}:1024`),
	);
});

test("Scope.maxInFlightWindow bounds active andForEach concurrency while preserving standalone fallback", async () => {
	assert.equal(
		resolveForEachConcurrency(undefined),
		64,
		"standalone call outside Scope keeps default max ceiling (64)",
	);
	assert.equal(
		withScope(
			{ runId: "r-win", policy: DEFAULT_POLICY, maxInFlightWindow: 3 },
			() => resolveForEachConcurrency(undefined),
		),
		3,
		"runtime Scope.maxInFlightWindow bounds default concurrency",
	);
	assert.equal(
		withScope(
			{
				runId: "r-seq",
				policy: resolvePolicy({ cli: { concurrency: "sequential" } }),
				maxInFlightWindow: 8,
			},
			() => resolveForEachConcurrency(undefined),
		),
		1,
		"explicit non-max CLI/probe policy overrides maxInFlightWindow",
	);

	let active = 0;
	let peakActive = 0;
	const chain = createWorkflowChain({
		id: "test.window.bound",
		name: "Window Bound",
		input: z.object({ items: z.array(z.number()) }),
		result: z.array(z.number()),
	}).andForEach({
		id: "work",
		items: ({ data }) => data.items,
		step: {
			id: "slot",
			execute: async ({ data }) => {
				active += 1;
				peakActive = Math.max(peakActive, active);
				await new Promise((resolve) => setTimeout(resolve, 10));
				active -= 1;
				return data * 2;
			},
		},
	});

	const res = await withScope(
		{
			runId: "run-window-3",
			policy: DEFAULT_POLICY,
			maxInFlightWindow: 3,
		},
		() => chain.run({ items: [1, 2, 3, 4, 5, 6, 7, 8, 9] }),
	);

	assert.equal(
		peakActive,
		3,
		"active concurrent items must be capped at maxInFlightWindow=3",
	);
	assert.deepEqual(res.result, [2, 4, 6, 8, 10, 12, 14, 16, 18]);
});

test("andForEach and batch clear packed.__data and packed.__item references immediately after item completion", async () => {
	const dataWeakRefs: Array<WeakRef<{ payload: Uint8Array }>> = [];
	let holdSlowItem!: () => void;
	const slowItemReady = new Promise<void>((resolve) => {
		void resolve;
	});
	void slowItemReady;

	let markItem0Done!: () => void;
	const item0Done = new Promise<void>((resolve) => {
		markItem0Done = resolve;
	});

	const slowGate = new Promise<void>((resolve) => {
		holdSlowItem = resolve;
	});

	const chain = createWorkflowChain({
		id: "test.buffer.release",
		name: "Buffer Release",
		input: z.object({ count: z.number() }),
		result: z.any(),
	}).andForEach({
		id: "release-check",
		concurrency: 2,
		items: ({ data }) =>
			Array.from({ length: data.count }, (_, idx) => ({
				id: `k-${idx}`,
				rawBytes: new Uint8Array(2048),
			})),
		map: (_ctx, item) => {
			const mapped = { payload: new Uint8Array(item.rawBytes.length) };
			dataWeakRefs.push(new WeakRef(mapped));
			return mapped;
		},
		step: {
			id: "process",
			execute: async ({ data }) => {
				const size = data.payload.byteLength;
				if (dataWeakRefs.length === 1) {
					queueMicrotask(() => markItem0Done());
					return size;
				}
				await slowGate;
				return size;
			},
		},
	});

	// Inspect the underlying instrumented step's PackedItem handling directly as well
	const rawSteps = (
		chain as unknown as {
			steps: Array<{
				map: (
					ctx: unknown,
					item: unknown,
					index: number,
				) => Promise<Record<string, unknown>>;
				step: {
					execute: (ctx: {
						data: Record<string, unknown>;
						state: Record<string, unknown>;
					}) => Promise<unknown>;
				};
			}>;
		}
	).steps;
	const foreachStep = rawSteps[0];
	assert.ok(foreachStep, "foreach step must be registered");

	const sampleItem = { id: "direct-0", rawBytes: new Uint8Array(512) };
	const packed = await foreachStep.map({ data: { count: 1 } }, sampleItem, 0);
	assert.ok(packed.__data !== undefined, "packed.__data populated by map()");
	assert.equal(packed.__item, sampleItem, "packed.__item populated by map()");

	const directOut = await foreachStep.step.execute({
		data: packed,
		state: {},
	});
	assert.equal(directOut, 512);
	assert.equal(
		packed.__data,
		undefined,
		"packed.__data must be cleared to undefined as soon as the item settles",
	);
	assert.equal(
		packed.__item,
		undefined,
		"packed.__item must be cleared to undefined as soon as the item settles",
	);

	// Also verify batch() helper clears its packed carrier fields
	const batchConfig = batch({
		id: "batch-clear",
		items: (d: { list: Array<{ key: string }> }) => d.list,
		itemKey: (x) => x.key,
		run: async ({ item }) => item.key.toUpperCase(),
	});
	assert.equal(batchConfig.kind, "foreach");
	const batchPacked = await batchConfig.map(
		{ data: { list: [{ key: "a" }] } },
		{ key: "a" },
		0,
	);
	const batchOut = await batchConfig.step.execute({ data: batchPacked });
	assert.deepEqual(batchOut, { itemKey: "a", status: "ok", output: "A" });
	assert.equal(batchPacked.item, undefined);
	assert.equal(batchPacked.data, undefined);

	// Run full chain execution to completion
	dataWeakRefs.length = 0;
	const runPromise = chain.run({ count: 2 });
	await item0Done;
	holdSlowItem();
	const chainRes = await runPromise;
	assert.deepEqual(chainRes.result, [2048, 2048]);
});
