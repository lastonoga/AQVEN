import assert from "node:assert/strict";
import { test } from "node:test";
import { stableStringify } from "@aqven/core";
import type { Journal } from "@aqven/journal";
import { type CheckContext, metric } from "./components";

function makeCtx<TResult = unknown, TInput = unknown>(
	result: TResult,
	input?: TInput,
): CheckContext<TResult, TInput> {
	return {
		journal: undefined as unknown as Journal,
		runId: "run-metric-test",
		result,
		input: input as TInput,
		items: [],
	};
}

test("metric.scalar supports direct value and count/sum/mean/min/max reductions with honest empty null", async () => {
	const direct = metric.scalar({
		name: "latencyMs",
		unit: "ms",
		polarity: "lower",
		target: { max: 500 },
		primary: true,
		value: ({ result }: CheckContext<{ ms: number }>) => result.ms,
	});
	assert.equal(direct.kind, "scalar");
	assert.equal(direct.unit, "ms");
	assert.equal(direct.polarity, "lower");
	assert.deepEqual(direct.target, { max: 500 });
	assert.equal(direct.primary, true);
	assert.equal(direct.formula, "result.ms");
	assert.equal(direct.desc, undefined);
	assert.equal(
		metric.scalar({
			name: "latencyWithDesc",
			desc: "End-to-end request latency",
			value: ({ result }: CheckContext<{ ms: number }>) => result.ms,
		}).desc,
		"End-to-end request latency",
	);
	assert.equal(await direct.run(makeCtx({ ms: 123 })), 123);

	const scores = [{ s: 10 }, { s: 20 }, { s: 30 }];
	const countM = metric.scalar({
		name: "n",
		items: ({ result }: CheckContext<typeof scores>) => result,
		reduce: "count",
	});
	assert.equal(countM.unit, "count");
	assert.equal(countM.formula, "count(result)");
	assert.equal(await countM.run(makeCtx(scores)), 3);
	assert.equal(await countM.run(makeCtx([])), 0);

	const sumM = metric.scalar({
		name: "sum",
		items: ({ result }: CheckContext<typeof scores>) => result,
		of: (x) => x.s,
		reduce: "sum",
	});
	assert.equal(sumM.formula, "sum(result -> x.s)");
	assert.equal(await sumM.run(makeCtx(scores)), 60);
	assert.equal(await sumM.run(makeCtx([])), 0);

	const meanM = metric.scalar({
		name: "mean",
		items: ({ result }: CheckContext<typeof scores>) => result,
		of: (x) => x.s,
		reduce: "mean",
	});
	assert.equal(await meanM.run(makeCtx(scores)), 20);
	assert.equal(await meanM.run(makeCtx([])), null);

	const minM = metric.scalar({
		name: "min",
		items: ({ result }: CheckContext<typeof scores>) => result,
		of: (x) => x.s,
		reduce: "min",
	});
	const maxM = metric.scalar({
		name: "max",
		items: ({ result }: CheckContext<typeof scores>) => result,
		of: (x) => x.s,
		reduce: "max",
	});
	assert.equal(await minM.run(makeCtx(scores)), 10);
	assert.equal(await maxM.run(makeCtx(scores)), 30);
	assert.equal(await minM.run(makeCtx([])), null);
	assert.equal(await maxM.run(makeCtx([])), null);
});

test("metric.ratio computes honest value: null when denominator is 0 for both numerator/denominator and over/where", async () => {
	const r1 = metric.ratio({
		name: "precision",
		polarity: "higher",
		target: { min: 0.9 },
		numerator: ({ result }: CheckContext<{ ok: number; total: number }>) =>
			result.ok,
		denominator: ({ result }) => result.total,
	});
	assert.equal(r1.kind, "ratio");
	assert.equal(r1.unit, "ratio");
	assert.equal(r1.formula, "(result.ok) / (result.total)");
	assert.deepEqual(await r1.run(makeCtx({ ok: 3, total: 4 })), {
		value: 0.75,
		numerator: 3,
		denominator: 4,
	});
	assert.deepEqual(await r1.run(makeCtx({ ok: 0, total: 0 })), {
		value: null,
		numerator: 0,
		denominator: 0,
	});

	const r2 = metric.ratio({
		name: "keepRate",
		over: ({ result }: CheckContext<Array<{ keep: boolean }>>) => result,
		where: (item) => item.keep,
	});
	assert.equal(r2.formula, "count(result where item.keep) / count(result)");
	assert.deepEqual(
		await r2.run(makeCtx([{ keep: true }, { keep: false }, { keep: true }])),
		{ value: 2 / 3, numerator: 2, denominator: 3 },
	);
	assert.deepEqual(await r2.run(makeCtx([])), {
		value: null,
		numerator: 0,
		denominator: 0,
	});
});

test("metric.distribution counts scalar & multi-label categories and preserves 0-count domain entries", async () => {
	const dist = metric.distribution({
		name: "actions",
		domain: ["keep", "merge", "drop"],
		items: ({ result }: CheckContext<Array<{ action: string }>>) => result,
		by: (x) => x.action,
	});
	assert.equal(dist.kind, "distribution");
	assert.equal(dist.desc, undefined);
	assert.equal(
		dist.formula,
		"group result by x.action · domain [keep, merge, drop]",
	);
	assert.deepEqual(
		await dist.run(makeCtx([{ action: "keep" }, { action: "keep" }])),
		{
			total: 2,
			counts: {
				keep: 2,
				merge: 0,
				drop: 0,
			},
		},
	);

	const multi = metric.distribution({
		name: "tags",
		items: ({ result }: CheckContext<Array<{ tags: string[] }>>) => result,
		by: (x) => x.tags,
	});
	assert.deepEqual(
		await multi.run(makeCtx([{ tags: ["a", "b"] }, { tags: ["b"] }])),
		{
			total: 2,
			counts: { a: 1, b: 2 },
		},
	);
});

test("metric.funnel preserves stage order even after stableStringify", async () => {
	const fnl = metric.funnel({
		name: "pipelineFunnel",
		stages: [
			{
				stage: "zeta_raw_input",
				value: ({ input }: CheckContext<{ out: number }, { raw: number }>) =>
					input.raw,
			},
			{ stage: "alpha_filtered", value: () => 50 },
			{ stage: "beta_final", value: ({ result }) => result.out },
		],
	});
	assert.equal(fnl.kind, "funnel");
	assert.equal(
		fnl.formula,
		"zeta_raw_input: input.raw -> alpha_filtered: 50 -> beta_final: result.out",
	);
	const payload = await fnl.run(makeCtx({ out: 12 }, { raw: 100 }));
	const roundTripped = JSON.parse(stableStringify(payload)) as {
		stages: Array<{ stage: string; value: number }>;
	};
	assert.deepEqual(roundTripped, {
		stages: [
			{ stage: "zeta_raw_input", value: 100 },
			{ stage: "alpha_filtered", value: 50 },
			{ stage: "beta_final", value: 12 },
		],
	});
});

test("metric.stats computes count, sum, mean, min, p50, p95, max, and optional histogram bins", async () => {
	const statsNoBins = metric.stats({
		name: "confidence",
		values: ({ result }: CheckContext<number[]>) => result,
	});
	assert.equal(statsNoBins.kind, "stats");
	assert.equal(statsNoBins.formula, "stats(result): min, p50, mean, p95, max");
	const statsItems = metric.stats({
		name: "itemConfidence",
		items: ({ result }: CheckContext<Array<{ score: number }>>) => result,
		of: (row) => row.score,
	});
	assert.equal(
		statsItems.formula,
		"stats(result -> row.score): min, p50, mean, p95, max",
	);
	const itemsPayload = (await statsItems.run(
		makeCtx([{ score: 2 }, { score: 6 }]),
	)) as { mean: number | null };
	assert.equal(itemsPayload.mean, 4);
	const res1 = (await statsNoBins.run(makeCtx([10, 20, 30, 40, 50]))) as Record<
		string,
		unknown
	>;
	assert.equal(res1.count, 5);
	assert.equal(res1.sum, 150);
	assert.equal(res1.mean, 30);
	assert.equal(res1.min, 10);
	assert.equal(res1.p50, 30);
	assert.equal(res1.p95, 48);
	assert.equal(res1.max, 50);
	assert.equal("bins" in res1, false);

	const statsWithBins = metric.stats({
		name: "durationBins",
		unit: "ms",
		values: ({ result }: CheckContext<number[]>) => result,
		bins: [100, 10, 50],
	});
	const resBins = await statsWithBins.run(makeCtx([0, 10, 20, 50, 120]));
	assert.deepEqual(resBins, {
		count: 5,
		sum: 200,
		mean: 40,
		min: 0,
		p50: 20,
		p95: 106,
		max: 120,
		bins: [
			{ le: 10, count: 2 },
			{ le: 50, count: 2 },
			{ le: 100, count: 0 },
			{ le: "+Inf", count: 1 },
		],
	});

	const emptyBins = await statsWithBins.run(makeCtx([]));
	assert.deepEqual(emptyBins, {
		count: 0,
		sum: 0,
		mean: null,
		min: null,
		p50: null,
		p95: null,
		max: null,
		bins: [
			{ le: 10, count: 0 },
			{ le: 50, count: 0 },
			{ le: 100, count: 0 },
			{ le: "+Inf", count: 0 },
		],
	});

	// Direct callable invocation + .name property in ESM strict mode:
	const directScalar = metric.scalar<{ n: number }>({
		name: "directCallMetric",
		value: ({ result }) => result.n,
	});
	assert.equal(directScalar.name, "directCallMetric");
	assert.equal(await directScalar(makeCtx({ n: 42 })), 42);
	assert.equal(statsWithBins.name, "durationBins");
	assert.deepEqual(await statsWithBins(makeCtx([10])), {
		count: 1,
		sum: 10,
		mean: 10,
		min: 10,
		p50: 10,
		p95: 10,
		max: 10,
		bins: [
			{ le: 10, count: 1 },
			{ le: 50, count: 0 },
			{ le: 100, count: 0 },
			{ le: "+Inf", count: 0 },
		],
	});
});
