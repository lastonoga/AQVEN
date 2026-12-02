import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	type FieldMatchContext,
	allOf,
	anyOf,
	arrayMatcher,
	bindMatcher,
	by,
	customMatcher,
	embeddingMatcher,
	exactMatcher,
	exactSetMatcher,
	factoryProvenance,
	features,
	hasDeferredMatcher,
	identifierStemExtractor,
	maxWeightBipartiteMatch,
	normalizedMatcher,
	numbersExtractor,
	objectMatcher,
	stemExtractor,
	weighted,
	withNullish,
} from "./index";

const emptyContext: FieldMatchContext<unknown, unknown> = {
	prepared: undefined,
	values: [],
};

describe("matching combinators", () => {
	test("by supports dot-paths, selectors, and FieldExtractor prepare hooks", async () => {
		const pathMatcher = by<{ meta: { title: string } }>(
			"meta.title",
			normalizedMatcher(),
		);
		assert.equal(
			pathMatcher.compare(
				{ meta: { title: "Alpha" } },
				{ meta: { title: " alpha " } },
				emptyContext as never,
			).passed,
			true,
		);
		assert.equal(
			pathMatcher.compare(
				{ meta: { title: "Alpha" } },
				{} as { meta: { title: string } },
				emptyContext as never,
			).passed,
			false,
		);

		const stemEmbedding = by(stemExtractor(), embeddingMatcher(), {
			name: "stem-embed",
		});
		assert.equal(hasDeferredMatcher(stemEmbedding), true);
		const bound = bindMatcher(stemEmbedding, {
			embedder: async (texts: string[]) => texts.map(() => [1, 0]),
		});
		assert.equal(hasDeferredMatcher(bound), false);
		const prepared = await bound.prepare?.(["Block 1", "Block 2"]);
		assert.equal(
			bound.compare("Block 1", "Block 2", {
				prepared,
				values: ["Block 1", "Block 2"],
			}).passed,
			true,
		);
		assert.equal(factoryProvenance(stemEmbedding)?.factory, "by");
	});

	test("features / allOf compares sub-features, skips notApplicable, and returns compareDetailed", () => {
		const matcher = allOf<{
			name: string;
			code: string;
			group?: string | null;
		}>({
			name: by("name", normalizedMatcher()),
			code: by("code", exactMatcher()),
			group: by("group", withNullish("skip", exactMatcher())),
		});

		const skippedMatch = matcher.compareDetailed?.(
			{ name: "Alpha", code: "A1", group: null },
			{ name: "alpha", code: "A1", group: "G1" },
			emptyContext as never,
		);
		assert.ok(skippedMatch);
		assert.equal(skippedMatch.passed, true);
		assert.equal(skippedMatch.score, 1);
		assert.equal(skippedMatch.notApplicable, undefined);
		assert.equal(skippedMatch.features?.group?.notApplicable, true);
		assert.equal(skippedMatch.features?.name?.passed, true);

		// Threshold invariant when one feature passes (0.7 >= 0.6) and another fails (0.8 < 0.9):
		const mixed = features({
			a: customMatcher({ name: "a", threshold: 0.6, score: () => 0.7 }),
			b: customMatcher({ name: "b", threshold: 0.9, score: () => 0.8 }),
		});
		const mixedResult = mixed.compare("x", "y", emptyContext as never);
		assert.equal(mixedResult.passed, false);
		assert.equal(mixedResult.score, 0.7);
		assert.equal(mixedResult.score >= mixedResult.threshold, false);

		// All features notApplicable -> combinator is notApplicable:
		const allSkip = features({
			g1: withNullish("skip", exactMatcher()),
			g2: withNullish("skip", exactMatcher()),
		});
		const allSkipResult = allSkip.compare(null, "val", emptyContext as never);
		assert.equal(allSkipResult.notApplicable, true);
		assert.equal(allSkipResult.passed, true);
	});

	test("weighted normalizes over applicable weights and returns notApplicable if total applicable weight is 0", () => {
		const w = weighted<{ a: string | null; b: string | null }>(
			{
				a: {
					weight: 3,
					matcher: by("a", withNullish("skip", exactMatcher())),
				},
				b: {
					weight: 1,
					matcher: by("b", withNullish("skip", exactMatcher())),
				},
			},
			{ threshold: 0.8 },
		);

		// Only `b` is applicable (score = 1, weight = 1) -> normalized score = 1 / 1 = 1.0:
		const partial = w.compareDetailed?.(
			{ a: null, b: "same" },
			{ a: "x", b: "same" },
			emptyContext as never,
		);
		assert.ok(partial);
		assert.equal(partial.score, 1);
		assert.equal(partial.passed, true);
		assert.equal(partial.notApplicable, undefined);

		// Both applicable: a=0 (w=3), b=1 (w=1) -> 1/4 = 0.25:
		const both = w.compare(
			{ a: "x", b: "same" },
			{ a: "y", b: "same" },
			emptyContext as never,
		);
		assert.equal(both.score, 0.25);
		assert.equal(both.passed, false);

		// Both skipped -> notApplicable: true:
		const none = w.compare(
			{ a: null, b: null },
			{ a: "x", b: "y" },
			emptyContext as never,
		);
		assert.equal(none.notApplicable, true);

		// Array form works identically:
		const arrW = weighted<string>(
			[
				{ name: "exact", weight: 2, matcher: exactMatcher() },
				{ name: "norm", weight: 2, matcher: normalizedMatcher() },
			],
			{ threshold: 0.5 },
		);
		assert.equal(
			arrW.compare("Alpha", "alpha", emptyContext as never).score,
			0.5,
		);
		assert.equal(
			arrW.compare("Alpha", "alpha", emptyContext as never).passed,
			true,
		);
	});

	test("anyOf takes max over applicable branches and ignores notApplicable branches", () => {
		const matcher = anyOf<{ id?: string | null; name: string }>([
			by("id", withNullish("skip", exactMatcher())),
			by("name", normalizedMatcher()),
		]);

		// id is skipped (notApplicable) and name fails -> overall MUST fail!
		const miss = matcher.compare(
			{ id: null, name: "Alpha" },
			{ id: "1", name: "Beta" },
			emptyContext as never,
		);
		assert.equal(miss.passed, false);
		assert.equal(miss.score, 0);

		// id matches -> passes even if name differs:
		const hitId = matcher.compare(
			{ id: "42", name: "Alpha" },
			{ id: "42", name: "Beta" },
			emptyContext as never,
		);
		assert.equal(hitId.passed, true);
		assert.equal(hitId.score, 1);
	});

	test("objectMatcher compares nested objects and batches child preparations", async () => {
		const calls: string[][] = [];
		const matcher = objectMatcher<{ title: string; count: number }>({
			title: embeddingMatcher<string>({
				threshold: 0.9,
				embedder: async (texts: string[]) => {
					calls.push([...texts]);
					return texts.map((t: string) =>
						t.startsWith("A") ? [1, 0] : [0, 1],
					);
				},
			}),
			count: exactMatcher<number>(),
		});
		const items = [
			{ title: "A1", count: 5 },
			{ title: "A2", count: 5 },
			{ title: "B1", count: 5 },
		];
		const prepared = await matcher.prepare?.(items);
		assert.ok(prepared);
		assert.deepEqual(calls, [["A1", "A2", "B1"]]);
		assert.equal(
			matcher.compare(items[0], items[1], { prepared, values: items }).passed,
			true,
		);
		assert.equal(
			matcher.compare(items[0], items[2], { prepared, values: items }).passed,
			false,
		);
		assert.equal(
			matcher.compare(
				items[0],
				"not-an-object" as unknown as (typeof items)[number],
				{ prepared, values: items },
			).passed,
			false,
		);
	});

	test("maxWeightBipartiteMatch solves optimal assignment including rectangular and floating-point weights", () => {
		// Greedy would pick (0,0)=0.9 and (1,1)=0.1 => 1.0, while optimal is (0,1)=0.8 + (1,0)=0.8 => 1.6
		const total = maxWeightBipartiteMatch([
			[0.9, 0.8],
			[0.8, 0.1],
		]);
		assert.ok(Math.abs(total - 1.6) < 1e-12);

		// Rectangular 2x3
		const rect = maxWeightBipartiteMatch([
			[0.2, 1.0, 0.1],
			[0.9, 0.3, 0.0],
		]);
		assert.ok(Math.abs(rect - 1.9) < 1e-12);
	});

	test("arrayMatcher supports bipartite, any, all, ordered modes and batches nested embeddings once", async () => {
		const calls: string[][] = [];
		const embedder = async (texts: string[]): Promise<number[][]> => {
			calls.push([...texts]);
			return texts.map((t) => (t.startsWith("wifi") ? [1, 0] : [0, 1]));
		};
		const itemMatcher = objectMatcher<{ label: string; fee: number }>({
			label: embeddingMatcher<string>({ threshold: 0.9 }),
			fee: exactMatcher<number>(),
		});
		const deferredArr = arrayMatcher(itemMatcher, {
			mode: "bipartite",
			threshold: 0.5,
		});
		assert.equal(hasDeferredMatcher(deferredArr), true);

		const boundArr = bindMatcher(deferredArr, { embedder });
		assert.equal(hasDeferredMatcher(boundArr), false);

		const left = [
			{ label: "wifi free", fee: 0 },
			{ label: "parking", fee: 500 },
		];
		const right = [
			{ label: "parking lot", fee: 500 },
			{ label: "wifi access", fee: 0 },
		];
		const prepared = await boundArr.prepare?.([left, right]);
		// All unique labels across all nested elements batched into ONE embedder call:
		assert.deepEqual(calls, [
			["wifi free", "parking", "parking lot", "wifi access"],
		]);
		const bipartiteRes = boundArr.compare(left, right, {
			prepared,
			values: [left, right],
		});
		assert.equal(bipartiteRes.score, 1);
		assert.equal(bipartiteRes.passed, true);

		// Multiset: bipartite preserves cardinality (unlike setMatcher):
		const multiset = arrayMatcher(exactMatcher(), {
			mode: "bipartite",
			threshold: 0.8,
		});
		assert.equal(
			multiset.compare(["a", "a"], ["a"], emptyContext as never).score,
			0.5,
		);
		assert.equal(
			multiset.compare(["a", "a"], ["a"], emptyContext as never).passed,
			false,
		);

		// Mode "any":
		const anyArr = arrayMatcher(normalizedMatcher(), { mode: "any" });
		assert.equal(
			anyArr.compare(["Foo", "Bar"], ["Baz", "bar"], emptyContext as never)
				.passed,
			true,
		);
		assert.equal(
			anyArr.compare(["Foo"], ["Baz"], emptyContext as never).passed,
			false,
		);

		// Mode "all":
		const allArr = arrayMatcher(normalizedMatcher(), { mode: "all" });
		assert.equal(
			allArr.compare(["A", "a"], ["a"], emptyContext as never).passed,
			true,
		);
		assert.equal(
			allArr.compare(["A", "B"], ["a"], emptyContext as never).passed,
			false,
		);

		// Mode "ordered":
		const orderedArr = arrayMatcher(exactMatcher(), { mode: "ordered" });
		assert.equal(
			orderedArr.compare(["a", "b"], ["a", "b"], emptyContext as never).passed,
			true,
		);
		assert.equal(
			orderedArr.compare(["a", "b"], ["b", "a"], emptyContext as never).score,
			0,
		);
		assert.equal(
			orderedArr.compare(["a", "b"], ["a", "b", "c"], emptyContext as never)
				.score,
			2 / 3,
		);
	});

	test("withNullish overrides nullish handling and preserves deferred binding", () => {
		const deferred = withNullish(
			"bothNullMatch",
			embeddingMatcher<string>({ threshold: 0.9 }),
		);
		assert.equal(hasDeferredMatcher(deferred), true);
		const bound = bindMatcher(deferred, {
			embedder: async (texts: string[]) => texts.map(() => [1, 0]),
		});
		assert.equal(hasDeferredMatcher(bound), false);
		assert.deepEqual(
			bound.compare(null as unknown as string, undefined as unknown as string, {
				prepared: { texts: [], vectors: new Map() },
				values: [],
			}),
			{ score: 1, threshold: 0.9, passed: true },
		);
	});

	test("complex nested rule combining features, by, numbersExtractor, and arrayMatcher", async () => {
		const calls: string[][] = [];
		const zoneMatcher = features<{ name: string; aliases: string[] }>({
			stem: by(
				"name",
				by(stemExtractor(), embeddingMatcher({ threshold: 0.9 })),
			),
			numbers: by("name", by(numbersExtractor(), exactSetMatcher())),
			aliases: by(
				"aliases",
				arrayMatcher(normalizedMatcher(), { mode: "any" }),
			),
		});
		const bound = bindMatcher(zoneMatcher, {
			embedder: async (texts: string[]) => {
				calls.push([...texts]);
				return texts.map(() => [1, 0]);
			},
		});
		const items = [
			{ name: "Building 2", aliases: ["Main Wing"] },
			{ name: "Bldg 2", aliases: ["main wing", "Annex"] },
			{ name: "Building 3", aliases: ["Main Wing"] },
		];
		const prepared = await bound.prepare?.(items);
		assert.ok(prepared);
		assert.equal(calls.length, 1);
		assert.equal(
			bound.compare(items[0], items[1], { prepared, values: items }).passed,
			true,
		);
		assert.equal(
			bound.compare(items[0], items[2], { prepared, values: items }).passed,
			false,
		);
	});

	test("by and normalizeFeatureEntry preserve extractor FactoryDescriptor without collapsing to accessor", () => {
		const byStem = by(stemExtractor(), embeddingMatcher());
		const byIdentifierStem = by(identifierStemExtractor(), embeddingMatcher());
		assert.notDeepEqual(
			factoryProvenance(byStem),
			factoryProvenance(byIdentifierStem),
		);
		assert.equal(factoryProvenance(byStem)?.options.target, "stem");
		assert.equal(
			factoryProvenance(byIdentifierStem)?.options.target,
			"identifierStem",
		);
		assert.deepEqual(factoryProvenance(byStem)?.entries, [
			{ key: "extractor", descriptor: { factory: "stem", options: {} } },
		]);
		assert.deepEqual(factoryProvenance(byIdentifierStem)?.entries, [
			{
				key: "extractor",
				descriptor: { factory: "identifierStem", options: {} },
			},
		]);

		// Even when options.name is supplied, swapping extractors yields distinct descriptors:
		const namedStem = by(stemExtractor(), embeddingMatcher(), { name: "f" });
		const namedIdStem = by(identifierStemExtractor(), embeddingMatcher(), {
			name: "f",
		});
		assert.notDeepEqual(
			factoryProvenance(namedStem),
			factoryProvenance(namedIdStem),
		);

		// Inside features({ stem: by(..., embeddingMatcher()) }):
		const featStem = features({
			stem: by(stemExtractor(), embeddingMatcher()),
		});
		const featIdStem = features({
			stem: by(identifierStemExtractor(), embeddingMatcher()),
		});
		assert.notDeepEqual(
			factoryProvenance(featStem),
			factoryProvenance(featIdStem),
		);

		// Via normalizeFeatureEntry rule object { extractor, matcher } and { select, extractor, matcher }:
		const ruleStem = features({
			stem: {
				extractor: stemExtractor(),
				matcher: embeddingMatcher(),
			},
		});
		const ruleIdStem = features({
			stem: {
				extractor: identifierStemExtractor(),
				matcher: embeddingMatcher(),
			},
		});
		assert.notDeepEqual(
			factoryProvenance(ruleStem),
			factoryProvenance(ruleIdStem),
		);

		const selectStem = features<{ title: string }>({
			stem: {
				select: (item) => item.title,
				extractor: stemExtractor(),
				matcher: embeddingMatcher(),
			},
		});
		const selectIdStem = features<{ title: string }>({
			stem: {
				select: (item) => item.title,
				extractor: identifierStemExtractor(),
				matcher: embeddingMatcher(),
			},
		});
		assert.notDeepEqual(
			factoryProvenance(selectStem),
			factoryProvenance(selectIdStem),
		);

		// Preserved across deferred binding too:
		const boundStem = bindMatcher(featStem, {
			embedder: async (texts: string[]) => texts.map(() => [1, 0]),
		});
		const boundIdStem = bindMatcher(featIdStem, {
			embedder: async (texts: string[]) => texts.map(() => [1, 0]),
		});
		assert.notDeepEqual(
			factoryProvenance(boundStem),
			factoryProvenance(boundIdStem),
		);
	});

	test("arrayMatcher ordered and bipartite exclude notApplicable pairs from the denominator", () => {
		const skipExact = exactMatcher<string | null>({ nullish: "skip" });
		const orderedSkip = arrayMatcher(skipExact, { mode: "ordered" });
		const bipartiteSkip = arrayMatcher(skipExact, { mode: "bipartite" });

		// [null, "a"] vs [null, "a"]: element 0 is notApplicable -> denominator is 1, score 1.0 (not 0.5)
		const orderedPartial = orderedSkip.compareDetailed?.(
			[null, "a"],
			[null, "a"],
			emptyContext as never,
		);
		assert.deepEqual(orderedPartial, {
			score: 1,
			threshold: 1,
			passed: true,
		});

		const bipartitePartial = bipartiteSkip.compareDetailed?.(
			[null, "a"],
			[null, "a"],
			emptyContext as never,
		);
		assert.deepEqual(bipartitePartial, {
			score: 1,
			threshold: 0.5,
			passed: true,
		});

		// All pairs notApplicable with equal lengths -> notApplicable: true
		const orderedAllSkip = orderedSkip.compareDetailed?.(
			[null, null],
			[null, null],
			emptyContext as never,
		);
		assert.deepEqual(orderedAllSkip, {
			score: 1,
			threshold: 1,
			passed: true,
			notApplicable: true,
		});

		const bipartiteAllSkip = bipartiteSkip.compareDetailed?.(
			[null, null],
			[null, null],
			emptyContext as never,
		);
		assert.deepEqual(bipartiteAllSkip, {
			score: 1,
			threshold: 0.5,
			passed: true,
			notApplicable: true,
		});

		// Unequal lengths preserve unpaired trailing elements in the denominator
		assert.equal(
			orderedSkip.compare([null, "a", "b"], [null, "a"], emptyContext as never)
				.score,
			0.5,
		);
		assert.equal(
			orderedSkip.compare([null], [null, "b"], emptyContext as never).score,
			0,
		);
		assert.equal(
			bipartiteSkip.compare(
				[null, "a"],
				[null, "a", "b"],
				emptyContext as never,
			).score,
			0.5,
		);

		// maxWeightBipartiteMatch rowAssignments exposes 1-to-1 optimal pairs
		const assignments: number[] = [];
		const weight = maxWeightBipartiteMatch(
			[
				[0.9, 0.8],
				[0.8, 0.1],
			],
			assignments,
		);
		assert.ok(Math.abs(weight - 1.6) < 1e-12);
		assert.deepEqual(assignments, [1, 0]);
	});
});
