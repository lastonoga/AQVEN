import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { resolvePolicy, stableStringify } from "@aqven/core";
import { createPlatformDb } from "@aqven/db";
import { Journal } from "@aqven/journal";
import {
	type Embedder,
	by,
	embeddingMatcher,
	normalizedMatcher,
} from "@aqven/matching";
import {
	type CheckContext,
	check,
	createBoundMetric,
	evaluateProbe,
	metric,
	skip,
} from "./components";
import { probeContractSnapshot } from "./contract-snapshot";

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

test("metric.violationRate converts built-in and custom checks into continuous ratios", async () => {
	type Row = {
		id: string;
		kind: "paid" | "free";
		price: number | null;
		parentId: string | null;
		quote: string | null;
		cluster: string;
		label: string;
	};

	const rows: Row[] = [
		{
			id: "r1",
			kind: "paid",
			price: 20,
			parentId: "p1",
			quote: "warm mineral pool",
			cluster: "c1",
			label: "Pool",
		},
		{
			id: "r2",
			kind: "paid",
			price: null,
			parentId: "p999",
			quote: "invented helicopter",
			cluster: "c1",
			label: "Spa",
		},
		{
			id: "r3",
			kind: "free",
			price: null,
			parentId: null,
			quote: null,
			cluster: "c2",
			label: "Park",
		},
	];

	// 1. implication: uses applicable (2 paid rows, 1 failed -> 1/2)
	const impCheck = check.implication<Row[], Row>({
		name: "paid-price",
		items: ({ result }) => result,
		when: (r) => r.kind === "paid",
		// biome-ignore lint/suspicious/noThenProperty: implication consequent predicate
		then: (r) => r.price !== null,
	});
	const impRate = metric.violationRate(impCheck);
	assert.equal(impRate.name, "paid-price-violation-rate");
	assert.equal(impRate.kind, "ratio");
	assert.equal(impRate.unit, "ratio");
	assert.equal(impRate.polarity, "lower");
	assert.deepEqual(impRate.target, { max: 0 });
	assert.equal(impRate.desc, 'Violation rate of check "paid-price"');
	assert.ok(impRate.formula?.startsWith("violations("));
	assert.deepEqual(await impRate.run(makeCtx(rows)), {
		value: 0.5,
		numerator: 1,
		denominator: 2,
	});

	// 2. groundedQuote: uses checked (2 non-null quotes, 1 failed -> 1/2)
	const gqCheck = check.groundedQuote<Row[], Row>({
		name: "quote-check",
		items: ({ result }) => result,
		quote: (r) => r.quote,
		sourceText: () => "Guests loved the warm mineral pool in winter.",
	});
	const gqRate = metric.violationRate({
		name: "ungrounded-rate",
		check: gqCheck,
	});
	assert.equal(gqRate.name, "ungrounded-rate");
	assert.deepEqual(await gqRate.run(makeCtx(rows)), {
		value: 0.5,
		numerator: 1,
		denominator: 2,
	});

	// 3. foreignKey: uses checkedRefs (2 non-null refs, 1 missing -> 1/2)
	const fkCheck = check.foreignKey<Row[], Row, { id: string }, string>({
		name: "parent-fk",
		from: ({ result }) => result,
		ref: (r) => r.parentId,
		to: () => [{ id: "p1" }],
		toKey: (p) => p.id,
	});
	assert.deepEqual(await metric.violationRate(fkCheck).run(makeCtx(rows)), {
		value: 0.5,
		numerator: 1,
		denominator: 2,
	});

	// 4. uniqueBy: uses duplicates.length / total (1 duplicate cluster key / 3 items)
	const uniqCheck = check.uniqueBy<Row[], Row, string>({
		name: "uniq-cluster",
		items: ({ result }) => result,
		key: (r) => r.cluster,
	});
	assert.deepEqual(await metric.violationRate(uniqCheck).run(makeCtx(rows)), {
		value: 1 / 3,
		numerator: 1,
		denominator: 3,
	});

	// 5. functionalDependency: uses violations.length / total (1 conflicting cluster / 3 items)
	const fdCheck = check.functionalDependency<Row[], Row, string, string>({
		name: "cluster-label",
		items: ({ result }) => result,
		determinant: (r) => r.cluster,
		dependent: (r) => r.label,
	});
	assert.deepEqual(await metric.violationRate(fdCheck).run(makeCtx(rows)), {
		value: 1 / 3,
		numerator: 1,
		denominator: 3,
	});

	// 6. everyItem: uses failed / total (2 null prices / 3 items)
	const everyCheck = check.everyItem<Row[], Row>({
		name: "has-price",
		items: ({ result }) => result,
		key: (r) => r.id,
		where: (r) => r.price !== null,
	});
	assert.deepEqual(await metric.violationRate(everyCheck).run(makeCtx(rows)), {
		value: 2 / 3,
		numerator: 2,
		denominator: 3,
	});

	// 7. Skipped custom check -> { value: null, numerator: 0, denominator: 0 }
	const skippedRate = metric.violationRate(() => skip("not applicable"));
	assert.deepEqual(await skippedRate.run(makeCtx(null)), {
		value: null,
		numerator: 0,
		denominator: 0,
	});
});

test("metric.redundancy detects exact, key, normalized/embedding matcher, and null-subsumed duplicates within groups", async () => {
	type Item = {
		id: string;
		day: string;
		title: string;
		time: string | null;
		tags: string[];
	};

	// 1. nullSubsumes across selected fields (even when sparse item precedes fuller item!)
	const subMetric = metric.redundancy<Item[], Item>({
		name: "schedule-redundancy",
		items: ({ result }) => result,
		groupBy: (x) => x.day,
		nullSubsumes: ["title", "time", "tags"],
	});
	assert.equal(subMetric.polarity, "lower");
	assert.deepEqual(subMetric.target, { max: 0 });

	const schedule: Item[] = [
		// Sparse duplicate appears BEFORE fuller sibling on Monday:
		{ id: "1", day: "Mon", title: "Morning Yoga", time: null, tags: [] },
		{
			id: "2",
			day: "Mon",
			title: "Morning Yoga",
			time: "08:00",
			tags: ["wellness"],
		},
		// Same title on Tuesday is in a different group -> NOT redundant:
		{ id: "3", day: "Tue", title: "Morning Yoga", time: null, tags: [] },
		// Distinct time on Monday -> NOT subsumed:
		{
			id: "4",
			day: "Mon",
			title: "Morning Yoga",
			time: "18:00",
			tags: ["wellness"],
		},
	];
	assert.deepEqual(await subMetric.run(makeCtx(schedule)), {
		value: 1 / 4,
		numerator: 1,
		denominator: 4,
	});

	// 2. Deferred embeddingMatcher bound via CheckContext.embedder
	const mockEmbedder: Embedder = Object.assign(
		async (texts: string[]) =>
			texts.map((t) => {
				const lower = t.toLowerCase();
				if (lower.includes("piano") || lower.includes("рояль")) {
					return [1, 0, 0];
				}
				return [0, 1, 0];
			}),
		{ identity: "test-mock-embedder" },
	);

	const embRedundancy = metric.redundancy<
		Array<{ title: string }>,
		{ title: string }
	>({
		name: "semantic-redundancy",
		items: ({ result }) => result,
		matcher: by("title", embeddingMatcher({ threshold: 0.9 })),
	});

	// Missing ctx.embedder throws a clear error
	await assert.rejects(
		async () =>
			await embRedundancy.run(
				makeCtx([{ title: "Evening piano" }, { title: "Вечер рояля" }]),
			),
		/requires an embedder/,
	);

	// Supplying ctx.embedder resolves deferred matcher and catches semantic near-duplicate
	const ctxWithEmbedder: CheckContext<Array<{ title: string }>> = {
		...makeCtx([
			{ title: "Evening piano recital" },
			{ title: "Вечер рояля в холле" },
			{ title: "Archery tournament" },
		]),
		embedder: mockEmbedder,
	};
	assert.deepEqual(await embRedundancy.run(ctxWithEmbedder), {
		value: 1 / 3,
		numerator: 1,
		denominator: 3,
	});

	// Sync normalizedMatcher + empty list handling
	const syncRedundancy = metric.redundancy<
		Array<{ title: string }>,
		{ title: string }
	>({
		name: "norm-redundancy",
		items: ({ result }) => result,
		matcher: by("title", normalizedMatcher()),
	});
	assert.deepEqual(await syncRedundancy.run(makeCtx([])), {
		value: null,
		numerator: 0,
		denominator: 0,
	});
});

test("metric.fieldEcho flags echoed numbers and morphological word stems across scripts", async () => {
	type Card = {
		title: string;
		price: number | null;
		note: string | null;
	};

	const echo = metric.fieldEcho<Card[], Card>({
		name: "note-echo",
		items: ({ result }) => result,
		target: (c) => c.note,
		sources: (c) => [c.title, c.price],
	});
	assert.equal(echo.polarity, "lower");
	assert.deepEqual(echo.target, { max: 0 });

	const cards: Card[] = [
		// 1. Echoes numeric price 1500 -> flagged
		{ title: "Guided Hike", price: 1500, note: "Costs 1500 per person" },
		// 2. Cyrillic morphological inflection ("Концерт" -> "концерты", "билет" -> "билеты") -> 2/2 >= 0.5 -> flagged
		{ title: "Концерт и билет", price: null, note: "Концерты, билеты!" },
		// 3. Genuine complementary note -> NOT flagged
		{
			title: "Thermal Pool",
			price: 800,
			note: "Bring a swim cap and rubber slippers",
		},
		// 4. Null / blank notes excluded from denominator
		{ title: "Sauna", price: 500, note: null },
		{ title: "Gym", price: null, note: "   " },
	];

	assert.deepEqual(await echo.run(makeCtx(cards)), {
		value: 2 / 3,
		numerator: 2,
		denominator: 3,
	});

	// With includeNumbers: false, numeric-only echo is not flagged
	const wordsOnlyEcho = metric.fieldEcho<Card[], Card>({
		name: "note-word-echo",
		items: ({ result }) => result,
		target: (c) => c.note,
		sources: (c) => [c.title, c.price],
		includeNumbers: false,
	});
	assert.deepEqual(await wordsOnlyEcho.run(makeCtx([cards[0] as Card])), {
		value: 0,
		numerator: 0,
		denominator: 1,
	});
});

test("metric.fillRate and metric.verbosity handle strings, collections, and Unicode words/chars/bytes", async () => {
	type Entry = {
		summary: string | null;
		tags: string[];
	};
	const entries: Entry[] = [
		{ summary: "Hello world 2026!", tags: ["a"] },
		{ summary: "Привет мир 🌟", tags: [] },
		{ summary: "   ", tags: [] },
		{ summary: null, tags: ["b"] },
	];

	const summaryFill = metric.fillRate<Entry[], Entry>({
		name: "summary-fill",
		items: ({ result }) => result,
		of: (e) => e.summary,
	});
	const tagsFill = metric.fillRate<Entry[], Entry>({
		name: "tags-fill",
		items: ({ result }) => result,
		of: (e) => e.tags,
	});
	assert.deepEqual(await summaryFill.run(makeCtx(entries)), {
		value: 2 / 4,
		numerator: 2,
		denominator: 4,
	});
	assert.deepEqual(await tagsFill.run(makeCtx(entries)), {
		value: 2 / 4,
		numerator: 2,
		denominator: 4,
	});

	// verbosity: words, chars (codepoints), bytes (UTF-8)
	const wordVerb = metric.verbosity<Entry[], Entry>({
		name: "summary-words",
		items: ({ result }) => result,
		text: (e) => e.summary,
	});
	assert.equal(wordVerb.kind, "stats");
	assert.equal(wordVerb.unit, "words");
	// Non-null strings: "Hello world 2026!" (3 words), "Привет мир 🌟" (2 words), "   " (0 words)
	const wordStats = (await wordVerb.run(makeCtx(entries))) as {
		count: number;
		sum: number;
		min: number;
		max: number;
	};
	assert.equal(wordStats.count, 3);
	assert.equal(wordStats.sum, 5);
	assert.equal(wordStats.min, 0);
	assert.equal(wordStats.max, 3);

	const charVerb = metric.verbosity<string[], string>({
		name: "emoji-chars",
		items: ({ result }) => result,
		text: (s) => s,
		measure: "chars",
	});
	const byteVerb = metric.verbosity<string[], string>({
		name: "emoji-bytes",
		items: ({ result }) => result,
		text: (s) => s,
		measure: "bytes",
	});
	// "🌟" is 1 Unicode codepoint (2 UTF-16 code units, 4 UTF-8 bytes)
	assert.equal(
		((await charVerb.run(makeCtx(["🌟"]))) as { max: number }).max,
		1,
	);
	assert.equal(
		((await byteVerb.run(makeCtx(["🌟"]))) as { max: number }).max,
		4,
	);
});

test("metric.degeneration catches n-gram repetition loops and character/zlib runaways", async () => {
	const deg = metric.degeneration<
		Array<{ text: string | null }>,
		{ text: string | null }
	>({
		name: "text-degeneration",
		items: ({ result }) => result,
		text: (x) => x.text,
	});
	assert.equal(deg.polarity, "lower");
	assert.deepEqual(deg.target, { max: 0 });

	const samples = [
		// 1. Clean varied prose -> ok
		{
			text: "Guests can reserve morning tennis courts at the reception desk before nine o'clock.",
		},
		// 2. 3-gram repetition loop (< 96 bytes, caught by rep-3 >= 0.35)
		{
			text: "очень хороший номер очень хороший номер очень хороший номер очень хороший номер",
		},
		// 3. Single-token / punctuation stutter (< 6 word tokens, >= 96 bytes, caught by zlib ratio)
		{
			text: "а".repeat(160),
		},
		// 4. Null/blank ignored in denominator
		{ text: null },
		{ text: "  " },
	];

	assert.deepEqual(await deg.run(makeCtx(samples)), {
		value: 2 / 3,
		numerator: 2,
		denominator: 3,
	});
});

test("metric.categoryEntropy measures collapse (0) vs uniform balance (1) and handles small domains", async () => {
	type Item = { cat: string | null };
	const ent = metric.categoryEntropy<Item[], Item>({
		name: "cat-entropy",
		domain: ["alpha", "beta", "gamma"],
		items: ({ result }) => result,
		by: (x) => x.cat,
	});
	assert.equal(ent.kind, "scalar");
	assert.equal(ent.unit, "ratio");
	assert.equal(ent.polarity, "higher");

	// Collapse onto 1 label with K=3 domain -> strictly 0 (not -0)
	const collapsed = await ent.run(
		makeCtx([{ cat: "alpha" }, { cat: "alpha" }, { cat: "alpha" }]),
	);
	assert.equal(Object.is(collapsed, 0), true);

	// Uniform across all 3 domain labels -> 1
	const uniform = (await ent.run(
		makeCtx([
			{ cat: "alpha" },
			{ cat: "beta" },
			{ cat: "gamma" },
			{ cat: "alpha" },
			{ cat: "beta" },
			{ cat: "gamma" },
		]),
	)) as number;
	assert.ok(Math.abs(uniform - 1) < 1e-12);

	// Without domain, single observed category (K=1) or empty -> null
	const noDomain = metric.categoryEntropy<Item[], Item>({
		name: "observed-entropy",
		items: ({ result }) => result,
		by: (x) => x.cat,
	});
	assert.equal(await noDomain.run(makeCtx([{ cat: "only" }])), null);
	assert.equal(await noDomain.run(makeCtx([])), null);
});

test("metric.quoteGrounding and metric.retryRate work end-to-end with Journal and contract snapshots", async () => {
	type Quoted = { quote: string | null; src: string };
	const qg = metric.quoteGrounding<Quoted[], Quoted>({
		name: "quote-grounding",
		items: ({ result }) => result,
		quote: (q) => q.quote,
		sourceText: (q) => q.src,
	});
	assert.equal(qg.polarity, "higher");
	assert.deepEqual(qg.target, { min: 1 });
	assert.deepEqual(
		await qg.run(
			makeCtx([
				{
					quote: "«fresh mountain air»",
					src: "Enjoy fresh mountain air daily.",
				},
				{ quote: "", src: "Enjoy fresh mountain air daily." },
				{ quote: null, src: "Ignored because quote is null" },
			]),
		),
		{
			value: 0.5,
			numerator: 1,
			denominator: 2,
		},
	);

	// retryRate: graceful null on missing journal, accurate count on real DB journal
	const rr = metric.retryRate();
	assert.equal(rr.name, "retry-rate");
	assert.equal(rr.polarity, "lower");
	assert.deepEqual(rr.target, { max: 0 });
	assert.deepEqual(await rr.run(makeCtx(null)), {
		value: null,
		numerator: 0,
		denominator: 0,
	});

	const dir = mkdtempSync(path.join(tmpdir(), "metric-retry-rate-"));
	const client = await createPlatformDb(`file:${path.join(dir, "test.db")}`);
	try {
		const journal = new Journal(client);
		await journal.registerDefinition({
			hash: "h-rr",
			kind: "probe",
			id: "p-rr",
			version: "1",
			content: {},
		});
		const runId = await journal.startRun({
			probeHash: "h-rr",
			probeId: "p-rr",
			kind: "smoke",
			datasetRef: "ds",
			input: {},
			resolvedPolicy: resolvePolicy({}),
		});
		const a1 = await journal.startAttempt({ runId });
		await journal.completeAttempt(a1, {
			rawOutput: "{}",
			finishReason: "stop",
		});
		const a2 = await journal.startAttempt({ runId });
		await journal.completeAttempt(a2, {
			rawOutput: "{}",
			finishReason: "stop",
		});
		await journal.emit(runId, "llm_retry", { attempt: 1 });

		// Also verify evaluateProbe forwards embedder and records checks + metrics
		const mNamespace = createBoundMetric<Quoted[]>();
		const evalFn = evaluateProbe<Quoted[]>({
			checks: [
				check.groundedQuote({
					name: "gq-check",
					items: ({ result }) => result,
					quote: (q) => q.quote,
					sourceText: (q) => q.src,
				}),
			],
			metrics: [
				rr,
				mNamespace.quoteGrounding({
					name: "gq-metric",
					items: ({ result }) => result,
					quote: (q) => q.quote,
					sourceText: (q) => q.src,
				}),
			],
		});

		await evalFn({
			journal,
			runId,
			result: [{ quote: "fresh air", src: "Enjoy fresh air!" }],
		});

		const rrPayload = await rr.run({
			journal,
			runId,
			result: null,
			input: null,
			items: [],
		});
		assert.deepEqual(rrPayload, {
			value: 0.5,
			numerator: 1,
			denominator: 2,
		});

		const snap = probeContractSnapshot({
			id: "test.quality-metrics-snap",
			version: 1,
			evaluate: evalFn,
		});
		assert.ok(snap);
		assert.equal(snap.checks[0]?.name, "gq-check");
		assert.equal(snap.metrics[0]?.name, "retry-rate");
		assert.equal(snap.metrics[0]?.polarity, "lower");
		assert.deepEqual(snap.metrics[0]?.target, { max: 0 });
		assert.equal(snap.metrics[1]?.name, "gq-metric");
		assert.equal(snap.metrics[1]?.polarity, "higher");
		assert.deepEqual(snap.metrics[1]?.target, { min: 1 });
	} finally {
		client.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
