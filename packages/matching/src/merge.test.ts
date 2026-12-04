import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	type FieldExtractor,
	type FieldMatchContext,
	type FieldMatcher,
	type IndexedItem,
	type MergeLogic,
	type MergeResult,
	type MergeStrategy,
	buildMergeResult,
	by,
	embeddingMatcher,
	exactMatcher,
	features,
	fieldExtractorBrand,
	fieldMatcherBrand,
	identityExtractor,
	mergeComponents,
	mergeItems,
	normalizedMatcher,
	numbersExtractor,
	pickRepresentatives,
	setMatcher,
	stemExtractor,
	withNullish,
} from "./index";

function fixedMatcher<Extracted = unknown>(
	score: (left: Extracted, right: Extracted) => number,
	threshold = 0.5,
): FieldMatcher<Extracted> {
	return Object.assign(
		{
			compare: (left: Extracted, right: Extracted) => {
				const value = score(left, right);
				return { score: value, threshold, passed: value >= threshold };
			},
		},
		{ [fieldMatcherBrand]: true as const },
	);
}

function customResult(
	items: MergeResult<string>["items"],
): MergeResult<string> {
	const left = items[0];
	const right = items[1];
	assert.ok(left && right);
	const comparison: MergeResult<string>["comparisons"][number] = {
		left,
		right,
		match: true,
		score: 0.25,
		fields: {
			custom: {
				leftValue: left.item,
				rightValue: right.item,
				leftExtracted: `left:${left.item}`,
				rightExtracted: `right:${right.item}`,
				score: 0.25,
				threshold: 0.25,
				passed: true,
			},
		},
	};
	return {
		items,
		comparisons: [comparison],
		matched: [
			{
				groupId: "custom-group",
				items: [right.item, left.item],
				relations: [comparison],
			},
		],
		unmatched: [],
		stats: {
			inputCount: 2,
			matchedItemCount: 2,
			unmatchedItemCount: 0,
			matchedGroupCount: 1,
			comparisonCount: 1,
			byField: {
				custom: {
					comparisonCount: 1,
					matchCount: 1,
					meanScore: 0.25,
					minScore: 0.25,
					maxScore: 0.25,
				},
			},
		},
	};
}

describe("mergeItems field engine", () => {
	test("empty and singleton inputs retain configured fields with safe zero aggregates", async () => {
		for (const items of [[], ["only"]]) {
			const result = await mergeItems(items, {
				fields: { value: { matcher: normalizedMatcher() } },
			});
			assert.equal(result.items.length, items.length);
			assert.deepEqual(result.comparisons, []);
			assert.deepEqual(result.matched, []);
			assert.equal(result.unmatched.length, items.length);
			assert.deepEqual(result.stats, {
				inputCount: items.length,
				matchedItemCount: 0,
				unmatchedItemCount: items.length,
				matchedGroupCount: 0,
				comparisonCount: 0,
				byField: {
					value: {
						comparisonCount: 0,
						matchCount: 0,
						meanScore: 0,
						minScore: 0,
						maxScore: 0,
					},
				},
			});
		}
	});

	test("empty fields and ambiguous logic are rejected, never treated as a hidden match", async () => {
		await assert.rejects(
			mergeItems(["a"], { fields: {} }),
			/at least one field/i,
		);
		await assert.rejects(mergeItems([], { fields: {} }), /at least one field/i);
		await assert.rejects(
			mergeItems(["a"], {} as never),
			/exactly one|fields|strategy/i,
		);
		await assert.rejects(
			mergeItems(["a"], {
				fields: { value: { matcher: exactMatcher() } },
				strategy: (items: readonly IndexedItem<string>[]) =>
					customResult(items),
			} as unknown as MergeLogic<string>),
			/exactly one/i,
		);
	});

	test("all prepare hooks are validated before any selector, extractor or provider call", async () => {
		for (const hook of ["matcher", "extractor"] as const) {
			let providerCalls = 0;
			let selectorCalls = 0;
			let extractorCalls = 0;
			const embedder = async (texts: string[]): Promise<number[][]> => {
				providerCalls += 1;
				return texts.map(() => [1, 0]);
			};
			const validEmbedding = {
				select: (item: string) => {
					selectorCalls += 1;
					return item;
				},
				extractor: (value: string) => {
					extractorCalls += 1;
					return value;
				},
				matcher: embeddingMatcher<string>({ embedder }),
			};
			const malformed =
				hook === "matcher"
					? {
							matcher: {
								...normalizedMatcher<string>(),
								prepare: "not-a-function",
							},
						}
					: {
							extractor: Object.assign(
								(value: string) => {
									extractorCalls += 1;
									return value;
								},
								{ prepare: "not-a-function" },
							),
							matcher: normalizedMatcher<string>(),
						};
			await assert.rejects(
				mergeItems(["a", "b"], {
					fields: { validEmbedding, malformed },
				} as never),
				/prepare.*function/i,
			);
			assert.deepEqual(
				{ providerCalls, selectorCalls, extractorCalls },
				{ providerCalls: 0, selectorCalls: 0, extractorCalls: 0 },
			);
		}
	});

	test("non-finite or internally inconsistent matcher results are rejected", async () => {
		for (const invalid of [
			{ score: Number.NaN, threshold: 1, passed: false },
			{ score: 1, threshold: 1, passed: false },
		]) {
			const matcher: FieldMatcher<unknown> = Object.assign(
				{ compare: () => invalid },
				{ [fieldMatcherBrand]: true as const },
			);
			await assert.rejects(
				mergeItems(["a", "b"], { fields: { value: { matcher } } }),
				/finite|inconsistent/i,
			);
		}
	});

	test("disconnected pairs remain unmatched and preserve both raw and extracted values", async () => {
		const items = [
			{ generatedId: "same-id", label: "Alpha 1" },
			{ generatedId: "same-id", label: "Beta 2" },
		];
		const result = await mergeItems(items, {
			fields: {
				label: {
					select: (item) => item.label,
					extractor: stemExtractor(),
					matcher: normalizedMatcher(),
				},
			},
		});
		assert.deepEqual(
			result.items.map(({ index, writerId }) => ({ index, writerId })),
			[
				{ index: 0, writerId: "0" },
				{ index: 1, writerId: "1" },
			],
		);
		assert.equal(result.comparisons.length, 1);
		const comparison = result.comparisons[0];
		assert.ok(comparison);
		assert.equal(comparison.match, false);
		assert.equal(comparison.score, 0);
		assert.deepEqual(comparison.fields.label, {
			leftValue: "Alpha 1",
			rightValue: "Beta 2",
			leftExtracted: "alpha",
			rightExtracted: "beta",
			score: 0,
			threshold: 1,
			passed: false,
		});
		assert.equal(result.unmatched.length, 2);
		assert.equal(result.stats.byField.label?.comparisonCount, 1);
	});

	test("model-generated IDs are not semantic keys; only declared fields drive matches", async () => {
		const items = [
			{ generatedId: "different-a", label: "Alpha" },
			{ generatedId: "different-b", label: "alpha" },
			{ generatedId: "different-a", label: "Different" },
		];
		const result = await mergeItems(items, {
			fields: {
				label: {
					select: (item) => item.label,
					matcher: normalizedMatcher(),
				},
			},
		});
		assert.deepEqual(
			result.matched.map((group) => group.items.map((item) => item.label)),
			[["Alpha", "alpha"]],
		);
		assert.deepEqual(
			result.unmatched.map(({ item }) => item.label),
			["Different"],
		);
	});

	test("standalone current Item[] works directly and after an ordinary transformation", async () => {
		interface CurrentItem {
			label: string;
		}
		const workflowInput: CurrentItem[] = [
			{ label: " Alpha " },
			{ label: "alpha" },
			{ label: "Beta" },
		];
		const afterOrdinaryStep = await Promise.resolve(
			workflowInput.map((item) => ({ label: item.label.toUpperCase() })),
		);
		for (const current of [workflowInput, afterOrdinaryStep]) {
			const result = await mergeItems(current, {
				fields: {
					label: {
						select: (item) => item.label,
						matcher: normalizedMatcher(),
					},
				},
			});
			assert.equal(result.items.length, 3);
			assert.equal(
				result.items.every(({ item }) => !("writerId" in item)),
				true,
			);
			assert.deepEqual(
				result.items.map(({ writerId }) => writerId),
				["0", "1", "2"],
				"writer IDs are generated diagnostics, not required item input",
			);
			assert.deepEqual(result.matched[0]?.items, current.slice(0, 2));
			assert.deepEqual(
				result.unmatched.map(({ index }) => index),
				[2],
			);
			assert.equal(result.comparisons.length, 3);
			assert.equal(result.stats.inputCount, 3);
			assert.equal(result.stats.matchedItemCount, 2);
			assert.equal(result.stats.unmatchedItemCount, 1);
		}
	});

	test("AND gates fields, overall score is the minimum, and stats count each field independently", async () => {
		const result = await mergeItems(
			[
				{ name: "same", values: ["a"] },
				{ name: "SAME", values: ["a", "b"] },
				{ name: "same", values: ["x", "y"] },
			],
			{
				fields: {
					name: {
						select: (item) => item.name,
						matcher: normalizedMatcher(),
					},
					values: {
						select: (item) => item.values,
						matcher: setMatcher(),
					},
				},
			},
		);
		assert.deepEqual(
			result.comparisons.map((comparison) => ({
				match: comparison.match,
				score: comparison.score,
			})),
			[
				{ match: true, score: 0.5 },
				{ match: false, score: 0 },
				{ match: false, score: 0 },
			],
		);
		assert.equal(result.stats.byField.name?.matchCount, 3);
		assert.equal(result.stats.byField.values?.matchCount, 1);
		assert.equal(result.stats.byField.values?.meanScore, 0.5 / 3);
		assert.equal(result.matched.length, 1);
		assert.deepEqual(
			result.matched[0]?.items.map((item) => item.values),
			[["a"], ["a", "b"]],
		);
	});

	test("a fully connected component retains all three relations and exact aggregates", async () => {
		const result = await mergeItems(["Alpha", "alpha", " ALPHA "], {
			fields: { value: { matcher: normalizedMatcher() } },
		});
		assert.equal(result.comparisons.length, 3);
		assert.equal(result.matched.length, 1);
		assert.equal(result.matched[0]?.relations.length, 3);
		assert.deepEqual(result.unmatched, []);
		assert.deepEqual(result.stats, {
			inputCount: 3,
			matchedItemCount: 3,
			unmatchedItemCount: 0,
			matchedGroupCount: 1,
			comparisonCount: 3,
			byField: {
				value: {
					comparisonCount: 3,
					matchCount: 3,
					meanScore: 1,
					minScore: 1,
					maxScore: 1,
				},
			},
		});
	});

	test("transitive match edges form one component but retain only its matching relations", async () => {
		const result = await mergeItems([["a"], ["a", "b"], ["b"]], {
			fields: {
				value: { extractor: identityExtractor(), matcher: setMatcher() },
			},
		});
		assert.equal(result.comparisons.length, 3);
		assert.deepEqual(
			result.comparisons.map(({ match }) => match),
			[true, false, true],
		);
		assert.equal(result.matched.length, 1);
		const group = result.matched[0];
		assert.ok(group);
		assert.equal(group.groupId, "group-0");
		assert.deepEqual(group.items, [["a"], ["a", "b"], ["b"]]);
		assert.deepEqual(
			group.relations.map(({ left, right }) => [left.index, right.index]),
			[
				[0, 1],
				[1, 2],
			],
		);
		assert.deepEqual(result.unmatched, []);
		assert.equal(result.stats.matchedItemCount, 3);
	});

	test("optional and union-shaped values preserve missing raw/extracted properties", async () => {
		type UnionItem =
			| { kind: "text"; value?: string | null }
			| { kind: "other"; count: number };
		const items: UnionItem[] = [
			{ kind: "text" },
			{ kind: "other", count: 1 },
			{ kind: "text", value: null },
			{ kind: "text", value: "present" },
		];
		const result = await mergeItems(items, {
			fields: {
				value: {
					select: (item) => (item.kind === "text" ? item.value : undefined),
					extractor: identityExtractor(),
					matcher: normalizedMatcher({ nullish: "bothNullMatch" }),
				},
			},
		});
		const first = result.comparisons[0];
		assert.ok(first);
		assert.equal(
			first.match,
			true,
			"nullish values match when nullish: bothNullMatch is configured",
		);
		assert.ok(first.fields.value);
		assert.equal(Object.hasOwn(first.fields.value, "leftValue"), true);
		assert.equal(Object.hasOwn(first.fields.value, "leftExtracted"), true);
		assert.equal(first.fields.value.leftValue, undefined);
		assert.equal(first.fields.value.rightValue, undefined);
		assert.equal(first.fields.value.leftExtracted, undefined);
		assert.equal(first.fields.value.rightExtracted, undefined);
		assert.equal(result.matched[0]?.items.length, 3);
		assert.equal(result.unmatched[0]?.index, 3);
	});

	test("primitive and structured items use canonical exact equality by default", async () => {
		const result = await mergeItems(["Alpha", "alpha", 1, "1"], {
			fields: { value: { matcher: exactMatcher() } },
		});
		assert.equal(result.comparisons.length, 6);
		assert.equal(result.matched.length, 0);
		assert.deepEqual(
			result.unmatched.map(({ item }) => item),
			["Alpha", "alpha", 1, "1"],
		);

		const objResult = await mergeItems(
			[
				{ a: 1, b: 2 },
				{ b: 2, a: 1 },
				{ a: 1, b: 9 },
			],
			{ fields: { value: exactMatcher() } },
		);
		assert.deepEqual(
			objResult.matched.map((group) => group.items),
			[
				[
					{ a: 1, b: 2 },
					{ b: 2, a: 1 },
				],
			],
		);
	});

	test("more than 200 items retain every item and every unordered comparison", async () => {
		const items = Array.from({ length: 205 }, (_, index) => index);
		const result = await mergeItems(items, {
			fields: { value: { matcher: exactMatcher() } },
		});
		const pairCount = (205 * 204) / 2;
		assert.equal(result.items.length, 205);
		assert.equal(
			result.comparisons.length,
			pairCount,
			"no comparison cap is allowed",
		);
		assert.equal(result.stats.comparisonCount, pairCount);
		assert.equal(result.stats.byField.value?.comparisonCount, pairCount);
		assert.equal(result.unmatched.length, 205);
		const last = result.comparisons.at(-1);
		assert.equal(last?.left.index, 203);
		assert.equal(last?.right.index, 204);
		assert.equal(last?.fields.value?.leftValue, 203);
		assert.equal(last?.fields.value?.rightValue, 204);
	});

	test("extractor preparation receives all unique extracted values and supplies comparison context", async () => {
		interface Preparation {
			readonly seen: readonly string[];
		}
		const calls: string[][] = [];
		const extractor: FieldExtractor<string, string, Preparation> =
			Object.assign((value: string) => value.toLowerCase(), {
				[fieldExtractorBrand]: true as const,
				prepare: (values: readonly string[]): Preparation => {
					calls.push([...values]);
					return { seen: values };
				},
			});
		const matcher: FieldMatcher<string, Preparation> = Object.assign(
			{
				compare: (
					left: string,
					right: string,
					context: FieldMatchContext<Preparation, string>,
				) => {
					assert.deepEqual(context.prepared.seen, calls[0]);
					const score = left === right ? 1 : 0;
					return { score, threshold: 1, passed: score === 1 };
				},
			},
			{ [fieldMatcherBrand]: true as const },
		);
		const result = await mergeItems(["A", "a", "B"], {
			fields: { value: { extractor, matcher } },
		});
		assert.deepEqual(calls, [["a", "b"]]);
		assert.deepEqual(result.matched[0]?.items, ["A", "a"]);
	});

	test("numbers extraction and custom scores remain generic over item values", async () => {
		const result = await mergeItems(["Room 2", "Room 02", "Room 3"], {
			fields: {
				numbers: {
					extractor: numbersExtractor(),
					matcher: setMatcher({ threshold: 1 }),
				},
				custom: {
					extractor: stemExtractor(),
					matcher: fixedMatcher((left, right) => (left === right ? 0.75 : 0)),
				},
			},
		});
		assert.deepEqual(result.comparisons[0]?.fields.numbers, {
			leftValue: "Room 2",
			rightValue: "Room 02",
			leftExtracted: ["2"],
			rightExtracted: ["02"],
			score: 0,
			threshold: 1,
			passed: false,
		});
		assert.equal(result.comparisons[0]?.fields.custom?.score, 0.75);
		assert.equal(result.comparisons[0]?.match, false);
	});
});

describe("mergeItems strategy boundary and embedding isolation", () => {
	test("sync and async custom strategies receive indexed items and preserve complete results", async () => {
		for (const asyncStrategy of [false, true]) {
			let received: MergeResult<string>["items"] | undefined;
			let returned: MergeResult<string> | undefined;
			const strategy: MergeStrategy<string> = (items) => {
				received = items;
				const result = customResult(items);
				returned = result;
				return asyncStrategy ? Promise.resolve(result) : result;
			};
			const result = await mergeItems(["left", "right"], { strategy });
			assert.ok(received);
			assert.deepEqual(
				received.map(({ index, writerId }) => ({ index, writerId })),
				[
					{ index: 0, writerId: "0" },
					{ index: 1, writerId: "1" },
				],
			);
			assert.ok(returned);
			assert.equal(
				result,
				returned,
				"the strategy result is preserved, not rebuilt",
			);
			assert.equal(result.matched[0]?.groupId, "custom-group");
			assert.deepEqual(result.matched[0]?.items, ["right", "left"]);
			assert.equal(result.stats.comparisonCount, 1);
		}
	});

	for (const omitted of [
		"items",
		"comparisons",
		"matched",
		"unmatched",
		"stats",
	] as const) {
		test(`custom strategy omitting ${omitted} is rejected rather than repaired`, async () => {
			const strategy: MergeStrategy<string> = (items) => {
				const complete = customResult(items);
				const malformed: Partial<MergeResult<string>> = { ...complete };
				delete malformed[omitted];
				return malformed as MergeResult<string>;
			};
			await assert.rejects(
				mergeItems(["left", "right"], { strategy }),
				new RegExp(omitted, "i"),
			);
		});
	}

	test("custom strategy omitting a raw comparison value is rejected", async () => {
		const strategy: MergeStrategy<string> = (items) => {
			const result = customResult(items);
			const comparison = result.comparisons[0];
			const field = comparison?.fields.custom;
			assert.ok(comparison && field);
			comparison.fields.custom = Object.fromEntries(
				Object.entries(field).filter(([key]) => key !== "leftValue"),
			) as typeof field;
			return result;
		};
		await assert.rejects(
			mergeItems(["left", "right"], { strategy }),
			/leftValue/i,
		);
	});

	test("custom comparison-field unions require exact per-field stats", async () => {
		const indexed: MergeResult<string>["items"] = [
			{ index: 0, writerId: "0", item: "left" },
			{ index: 1, writerId: "1", item: "right" },
		];
		const base = customResult(indexed);
		const comparison = base.comparisons[0];
		assert.ok(comparison);
		const field = comparison.fields.custom;
		assert.ok(field);
		const extraComparison = { ...comparison, fields: { extra: field } };
		const group = base.matched[0];
		assert.ok(group);
		const complete: MergeResult<string> = {
			...base,
			comparisons: [comparison, extraComparison],
			matched: [{ ...group, relations: [comparison, extraComparison] }],
			stats: {
				...base.stats,
				comparisonCount: 2,
				byField: {
					custom: {
						comparisonCount: 1,
						matchCount: 1,
						meanScore: 0.25,
						minScore: 0.25,
						maxScore: 0.25,
					},
					extra: {
						comparisonCount: 1,
						matchCount: 1,
						meanScore: 0.25,
						minScore: 0.25,
						maxScore: 0.25,
					},
				},
			},
		};
		const result = await mergeItems(["left", "right"], {
			strategy: () => complete,
		});
		assert.equal(result.stats.comparisonCount, 2);
		const customStats = complete.stats.byField.custom;
		assert.ok(customStats);
		await assert.rejects(
			mergeItems(["left", "right"], {
				strategy: () => ({
					...complete,
					stats: {
						...complete.stats,
						byField: { custom: customStats },
					},
				}),
			}),
			/byField/i,
		);
	});

	test("custom strategy with mathematically wrong stats is rejected", async () => {
		const strategy: MergeStrategy<string> = (items) => {
			const result = customResult(items);
			return {
				...result,
				stats: { ...result.stats, comparisonCount: 0 },
			};
		};
		await assert.rejects(
			mergeItems(["left", "right"], { strategy }),
			/comparisonCount/i,
		);
	});

	test("empty embedding fields and non-embedding/custom-only logic make no embedder calls", async () => {
		let calls = 0;
		const embedder = async (texts: string[]): Promise<number[][]> => {
			calls += 1;
			return texts.map(() => [1, 0]);
		};
		for (const items of [[], [null, undefined]]) {
			const result = await mergeItems(items, {
				fields: { value: { matcher: embeddingMatcher({ embedder }) } },
			});
			assert.equal(result.stats.comparisonCount, items.length === 0 ? 0 : 1);
		}
		await mergeItems([1, 2], {
			fields: { value: { matcher: exactMatcher() } },
		});
		await mergeItems(["A", "a"], {
			fields: { value: { matcher: normalizedMatcher() } },
		});
		await mergeItems([["a"], ["a", "b"]], {
			fields: { value: { matcher: setMatcher() } },
		});
		await mergeItems(["left", "right"], {
			strategy: (items) => customResult(items),
		});
		assert.equal(calls, 0);
	});

	test("bare FieldMatcher, recursive resources binding, and notApplicable skip work in mergeItems", async () => {
		const embedderCalls: string[][] = [];
		const embedder = async (texts: string[]): Promise<number[][]> => {
			embedderCalls.push([...texts]);
			return texts.map((text) => (text.startsWith("alpha") ? [1, 0] : [0, 1]));
		};
		const deferredRule = features<{ name: string; tag?: string | null }>({
			name: by("name", embeddingMatcher<string>({ threshold: 0.9 })),
			tag: by("tag", withNullish("skip", exactMatcher())),
		});

		const items = [
			{ name: "alpha one", tag: null },
			{ name: "alpha two", tag: "v1" },
			{ name: "beta", tag: "v1" },
		];
		await assert.rejects(
			mergeItems(items, { fields: { item: deferredRule } }),
			/embedder|bound/i,
		);

		const result = await mergeItems(
			items,
			{ fields: { item: deferredRule } },
			{ embedder },
		);
		assert.equal(embedderCalls.length, 1);
		assert.deepEqual(
			result.matched.map((group) => group.items.map((x) => x.name)),
			[["alpha one", "alpha two"]],
		);
		assert.deepEqual(
			result.unmatched.map((u) => u.item.name),
			["beta"],
		);
	});

	test("clustering supports complete linkage and bounded cluster sizes", async () => {
		// 0~1 (0.95), 1~2 (0.88), 0!~2 (0.2) — chaining edge 1~2 must not join {0,1,2} in complete mode.
		const items = ["a", "b", "c", "d"];
		const pairScores = new Map<string, number>([
			["a:b", 0.95],
			["b:c", 0.88],
			["a:c", 0.2],
			["c:d", 0.92],
		]);
		const simMatcher = fixedMatcher<string>((left, right) => {
			const key = left < right ? `${left}:${right}` : `${right}:${left}`;
			return pairScores.get(key) ?? 0;
		}, 0.8);

		const connected = await mergeItems(items, {
			fields: { value: simMatcher },
			clustering: "connected",
		});
		assert.deepEqual(mergeComponents(connected), [["a", "b", "c", "d"]]);

		const complete = await mergeItems(items, {
			fields: { value: simMatcher },
			clustering: "complete",
		});
		assert.deepEqual(mergeComponents(complete), [
			["a", "b"],
			["c", "d"],
		]);

		const bounded = await mergeItems(items, {
			fields: { value: simMatcher },
			clustering: { mode: "bounded", maxSize: 2 },
		});
		assert.deepEqual(mergeComponents(bounded), [
			["a", "b"],
			["c", "d"],
		]);
		assert.deepEqual(pickRepresentatives(bounded), ["a", "c"]);
		assert.deepEqual(
			pickRepresentatives(bounded, (group) => group.join("+")),
			["a+b", "c+d"],
		);

		await assert.rejects(
			mergeItems(items, {
				fields: { value: simMatcher },
				clustering: { mode: "bounded", maxSize: 0 },
			}),
			/clustering/i,
		);
	});

	test("buildMergeResult constructs valid MergeResult for custom clustering strategies", async () => {
		const result = await mergeItems(["x1", "x2", "y1"], {
			strategy: (indexed) => {
				const comparisons = [
					{
						left: indexed[0],
						right: indexed[1],
						match: true,
						score: 0.9,
						fields: {
							custom: {
								leftValue: indexed[0].item,
								rightValue: indexed[1].item,
								leftExtracted: indexed[0].item,
								rightExtracted: indexed[1].item,
								score: 0.9,
								threshold: 0.8,
								passed: true,
							},
						},
					},
				];
				return buildMergeResult(indexed, comparisons, () => [[0, 1]]);
			},
		});
		assert.deepEqual(mergeComponents(result), [["x1", "x2"], ["y1"]]);
		assert.equal(result.stats.matchedGroupCount, 1);
		assert.equal(result.stats.byField.custom?.matchCount, 1);
	});

	test("comparisons store compact ItemRef handles without O(N^2) item cloning", async () => {
		const bigPayload = "x".repeat(10_000);
		const items = Array.from({ length: 50 }, (_, index) => ({
			name: `zone-${index}`,
			evidence: bigPayload,
		}));
		const result = await mergeItems(items, {
			fields: {
				name: {
					select: (item) => item.name,
					matcher: exactMatcher(),
				},
			},
		});
		assert.equal(result.comparisons.length, (50 * 49) / 2);
		for (const comparison of result.comparisons) {
			assert.deepEqual(Object.keys(comparison.left).sort(), [
				"index",
				"writerId",
			]);
			assert.deepEqual(Object.keys(comparison.right).sort(), [
				"index",
				"writerId",
			]);
		}
		const serializedBytes = Buffer.byteLength(JSON.stringify(result), "utf8");
		assert.ok(
			serializedBytes < 2_000_000,
			`expected compact serialized MergeResult (<2MB), got ${serializedBytes} bytes`,
		);
	});

	test("includeComparisons: false streams pairs with identical matched, unmatched, and stats while omitting comparisons", async () => {
		const embedder = async (texts: string[]): Promise<number[][]> =>
			texts.map((text, index) => {
				const group = Number(text.split("-")[1] ?? index) % 7;
				return [Math.cos(group), Math.sin(group), ((index % 5) + 1) * 0.02];
			});

		const items = Array.from({ length: 40 }, (_, index) => ({
			id: `item-${index}`,
			name: `entity-${index % 7}`,
			tag: index % 6 === 0 ? null : `tag-${index % 3}`,
		}));

		for (const clustering of [
			"connected",
			"complete",
			{ mode: "bounded", maxSize: 3 },
		] as const) {
			const baseLogic = {
				clustering,
				groupIdPrefix: "grp",
				fields: {
					name: {
						select: (item: (typeof items)[number]) => item.name,
						matcher: embeddingMatcher<string>({ embedder, threshold: 0.95 }),
					},
					tag: {
						select: (item: (typeof items)[number]) => item.tag,
						matcher: withNullish("skip", exactMatcher()),
					},
				},
			};

			const full = await mergeItems(items, {
				...baseLogic,
				includeComparisons: true,
			});
			const streamed = await mergeItems(items, {
				...baseLogic,
				includeComparisons: false,
			});

			assert.equal(full.comparisons.length, (40 * 39) / 2);
			assert.deepEqual(streamed.comparisons, []);
			assert.deepEqual(streamed.items, full.items);
			assert.deepEqual(streamed.matched, full.matched);
			assert.deepEqual(streamed.unmatched, full.unmatched);
			assert.deepEqual(streamed.stats, full.stats);
		}

		const emptyStreamed = await mergeItems([] as string[], {
			fields: { value: exactMatcher() },
			includeComparisons: false,
		});
		assert.equal(Object.is(emptyStreamed.stats.comparisonCount, 0), true);
		assert.deepEqual(emptyStreamed.comparisons, []);
	});
});
