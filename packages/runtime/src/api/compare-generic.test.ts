import assert from "node:assert/strict";
import { test } from "node:test";
import type { Client } from "@libsql/client";
import { compareOf } from "./compare";
import type { ApiContext } from "./context";
import { type RunRecord, deriveHeadline } from "./journal";

type Metric = { name: string; value: unknown };

function run(id: string, metrics: Metric[]): RunRecord {
	return {
		id,
		probeId: "test.compare",
		probeHash: "same-hash",
		kind: "full",
		status: "done",
		datasetRef: "dataset",
		matrixId: null,
		variant: null,
		modelRequested: null,
		startedAt: "2026-11-27T10:00:00.000Z",
		finishedAt: "2026-11-27T10:00:01.000Z",
		error: null,
		attempts: { ok: 0, total: 0 },
		costUsd: 0,
		tokensIn: 0,
		tokensOut: 0,
		metrics,
		checks: [],
		headline: deriveHeadline(metrics),
		coverage: null,
		golden: null,
		goldenComputedAt: null,
	};
}

async function compare(metricsA: Metric[], metricsB: Metric[]) {
	const client = {
		execute: async () => ({ rows: [] }),
		close: () => undefined,
	} as unknown as Client;
	const ctx: ApiContext = {
		client,
		probes: new Map(),
		probeErrors: [],
		config: undefined,
		probeDir: "",
		dbUrl: "",
	};
	const result = await compareOf(ctx, "run-a", "run-b", [
		run("run-a", metricsA),
		run("run-b", metricsB),
	]);
	assert.ok(result);
	return result;
}

test("compare does not expose nested stored JSON as legal query metrics", async () => {
	const nested = (acceptedRecords: number): Metric[] => [
		{
			name: "workflow-result",
			value: { payload: { summaries: [{ acceptedRecords }] } },
		},
	];
	const result = await compare(nested(91), nested(90));
	assert.deepEqual(
		result.metricsAB.map((metric) => metric.name),
		["infrastructure.cost", "infrastructure.durationS"],
	);
});

test("compare represents a metric missing on one side as unavailable, never zero", async () => {
	const result = await compare([{ name: "onlyA", value: 5 }], []);
	assert.deepEqual(
		result.metricsAB.find((metric) => metric.name === "onlyA"),
		{ name: "onlyA", a: 5, b: null, delta: null },
	);
});

test("compare keeps literal dotted keys and nested paths as distinct identities", async () => {
	const result = await compare(
		[
			{ name: "a.b", value: 5 },
			{ name: "a", value: { b: 2 } },
		],
		[
			{ name: "a.b", value: 5 },
			{ name: "a", value: { b: 3 } },
		],
	);
	assert.deepEqual(
		result.metricsAB.find((metric) => metric.name === "a\\.b"),
		{ name: "a\\.b", a: 5, b: 5, delta: 0 },
	);
	assert.deepEqual(
		result.metricsAB.find((metric) => metric.name === "a.b"),
		{ name: "a.b", a: 2, b: 3, delta: 1 },
	);
});

test("user cost/duration metrics coexist with namespaced infrastructure rows", async () => {
	const result = await compare(
		[
			{ name: "cost", value: 5 },
			{ name: "durationS", value: 7 },
		],
		[
			{ name: "cost", value: 6 },
			{ name: "durationS", value: 8 },
		],
	);
	assert.deepEqual(
		result.metricsAB.map((metric) => metric.name),
		["cost", "durationS", "infrastructure.cost", "infrastructure.durationS"],
	);
	assert.deepEqual(
		result.metricsAB.slice(2).map((metric) => metric.origin),
		["infrastructure", "infrastructure"],
	);
	assert.equal(new Set(result.metricsAB.map((metric) => metric.name)).size, 4);
});

test("compare verdict does not hide a value change when headline sources differ", async () => {
	const result = await compare(
		[{ name: "old-result", value: { acceptedRecords: 91 } }],
		[{ name: "workflow-result", value: { acceptedRecords: 90 } }],
	);
	const sentence = result.verdict.sentence;
	assert.ok(!sentence.includes("unchanged"), sentence);
	assert.ok(sentence.includes("Accepted records 91"), sentence);
	assert.ok(sentence.includes("Accepted records 90"), sentence);
	assert.ok(sentence.includes("old-result.acceptedRecords"), sentence);
	assert.ok(sentence.includes("workflow-result.acceptedRecords"), sentence);
});
