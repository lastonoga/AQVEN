import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	type ExactMatcherOptions,
	type FieldMatchContext,
	type FieldMatcher,
	allOf,
	anyOf,
	arrayMatcher,
	by,
	canonicalEquals,
	customExtractor,
	customMatcher,
	embeddingMatcher,
	exactMatcher,
	exactSetMatcher,
	extract,
	factoryDescriptorBrand,
	factoryProvenance,
	features,
	fieldExtractorBrand,
	fieldMatcherBrand,
	identifierStemExtractor,
	identifiersExtractor,
	identityExtractor,
	match,
	normalizedMatcher,
	numbersExtractor,
	objectMatcher,
	setMatcher,
	stemExtractor,
	tokensExtractor,
	weighted,
	withNullish,
} from "./index";

const context: FieldMatchContext<unknown, unknown> = {
	prepared: undefined,
	values: [],
};

function fixedMatcher(score: number, threshold: number): FieldMatcher<unknown> {
	return Object.assign(
		{
			compare: () => ({ score, threshold, passed: score >= threshold }),
		},
		{ [fieldMatcherBrand]: true as const },
	);
}

describe("extractor factories", () => {
	test("identity is a branded unknown passthrough and captures no call-time options", () => {
		const extractor = identityExtractor();
		const object = { value: 1 };
		assert.equal(extractor[fieldExtractorBrand], true);
		assert.equal(extractor(object), object);
		assert.equal(extractor(undefined), undefined);
		assert.equal(extractor(null), null);
		assert.equal(extractor(0), 0);
		assert.equal(extractor.length, 1);
	});

	test("stem and numbers reuse Unicode NFKC token semantics independently", () => {
		const stem = stemExtractor();
		const numbers = numbersExtractor();
		const input = "№ １２ Crème—BRÛLÉE 42x １２ café";
		assert.equal(stem[fieldExtractorBrand], true);
		assert.equal(stem(input), "crème brûlée café");
		assert.deepEqual(numbers(input), ["12", "42x"]);
		assert.equal(stem(null), "");
		assert.equal(stem(undefined), "");
		assert.deepEqual(numbers(null), []);
		assert.deepEqual(numbers(undefined), []);
		assert.equal(stem("A1 B2 A1"), "");
		assert.deepEqual(numbers("A1 B2 A1"), ["a1", "b2"]);
	});

	test("tokens are unique normalized words in first-seen order", () => {
		const extractor = tokensExtractor();
		assert.equal(extractor[fieldExtractorBrand], true);
		assert.deepEqual(extractor(" Crème—crème １２ 12 A1 a1 β β "), [
			"crème",
			"12",
			"a1",
			"β",
		]);
		assert.deepEqual(extractor(null), []);
		assert.deepEqual(extractor(undefined), []);
	});

	test("identifiers match uppercase Roman, numeric/alphanumeric and structural single-letter designator semantics", () => {
		const identifiers = identifiersExtractor();
		const stem = identifierStemExtractor();
		const input =
			"IV iv Mix mix DIV div X x A a Я я １２ 42x 42x IX Ix I iV MCMXCIX IIII";
		assert.equal(identifiers[fieldExtractorBrand], true);
		assert.equal(stem[fieldExtractorBrand], true);
		assert.deepEqual(identifiers(input), [
			"4",
			"504",
			"10",
			"letter:a",
			"letter:я",
			"12",
			"42x",
			"9",
			"1",
			"1999",
		]);
		assert.equal(stem(input), "iv mix mix div x a я ix iv iiii");
		assert.deepEqual(identifiers("mix div"), []);
		assert.equal(stem("mix div"), "mix div");
		assert.deepEqual(identifiers("MIX DIV"), ["1009", "504"]);
		assert.equal(stem("MIX DIV"), "");
		assert.deepEqual(
			identifiers("ＩＶ IV"),
			["4"],
			"NFKC precedes case-sensitive Roman detection",
		);
		assert.deepEqual(identifiers(null), []);
		assert.equal(stem(undefined), "");
	});

	test("every built-in extractor exposes a canonical frozen serializable descriptor", () => {
		const factories = [
			["identity", identityExtractor],
			["stem", stemExtractor],
			["numbers", numbersExtractor],
			["tokens", tokensExtractor],
			["identifiers", identifiersExtractor],
			["identifierStem", identifierStemExtractor],
		] as const;
		for (const [factory, create] of factories) {
			const descriptor = create()[factoryDescriptorBrand];
			assert.deepEqual(descriptor, { factory, options: {} });
			assert.equal(
				JSON.stringify(descriptor),
				`{"factory":"${factory}","options":{}}`,
			);
			assert.ok(Object.isFrozen(descriptor));
			assert.ok(Object.isFrozen(descriptor?.options));
		}
	});
});

describe("matcher factories", () => {
	test("exact performs canonical deep JSON equality without legacy coercion or [object Object] bugs", () => {
		const matcher = exactMatcher();
		assert.equal(matcher[fieldMatcherBrand], true);

		assert.deepEqual(matcher.compare("alpha", "alpha", context), {
			score: 1,
			threshold: 1,
			passed: true,
		});
		assert.equal(matcher.compare(1, "1", context).score, 0);
		assert.equal(matcher.compare(false, "false", context).score, 0);
		assert.equal(matcher.compare(null, "", context).score, 0);
		assert.equal(matcher.compare(null, undefined, context).score, 0);
		assert.equal(matcher.compare(null, null, context).score, 0);
		assert.equal(matcher.compare([1, 2], [2, 1], context).score, 0);
		assert.equal(matcher.compare([1, 2], [1, 2], context).score, 1);

		// Plain objects ignore key order & undefined values, and distinct objects never collide.
		assert.equal(
			matcher.compare(
				{ price: 100, nested: { a: 1, b: [true, "x"] }, skipped: undefined },
				{ nested: { b: [true, "x"], a: 1 }, price: 100 },
				context,
			).score,
			1,
		);
		assert.equal(
			matcher.compare({ price: 100 }, { price: 999 }, context).score,
			0,
		);
		assert.equal(
			matcher.compare([{ price: 100 }], [{ price: 999 }], context).score,
			0,
		);
		assert.equal(
			canonicalEquals(
				new Date("2026-01-01T00:00:00Z"),
				new Date("2026-01-01T00:00:00Z"),
			),
			true,
		);
		assert.equal(
			canonicalEquals(
				new Date("2026-01-01T00:00:00Z"),
				new Date("2026-01-02T00:00:00Z"),
			),
			false,
		);
	});

	test("NullishPolicy works uniformly on exact, normalized, and set matchers", () => {
		for (const create of [exactMatcher, normalizedMatcher, setMatcher]) {
			const mismatch = create();
			assert.deepEqual(mismatch.compare(null, null, context), {
				score: 0,
				threshold: mismatch.compare("x", "x", context).threshold,
				passed: false,
			});
			assert.equal(mismatch.compare(null, "a", context).passed, false);

			const bothNull = create({ nullish: "bothNullMatch" });
			assert.equal(bothNull.compare(null, null, context).score, 1);
			assert.equal(bothNull.compare(null, undefined, context).score, 1);
			assert.equal(bothNull.compare(null, "a", context).score, 0);
			assert.equal(bothNull.compare(null, "", context).score, 0);

			const skip = create({ nullish: "skip" });
			assert.deepEqual(skip.compare(null, "a", context), {
				score: 1,
				threshold: skip.compare("x", "x", context).threshold,
				passed: true,
				notApplicable: true,
			});
		}
	});

	test("built-in matcher descriptors preserve effective options and threshold explicitness", () => {
		const exactOptions: ExactMatcherOptions = {
			nullish: "skip",
			threshold: 0.8,
		};
		const exact = exactMatcher(exactOptions);
		const defaultExact = exactMatcher();
		const normalized = normalizedMatcher();
		const set = setMatcher({ threshold: 0.25 });
		exactOptions.nullish = "mismatch";
		exactOptions.threshold = 0;

		assert.deepEqual(exact[factoryDescriptorBrand], {
			factory: "exact",
			options: { nullish: "skip", threshold: 0.8 },
			thresholdExplicit: true,
		});
		assert.deepEqual(defaultExact[factoryDescriptorBrand], {
			factory: "exact",
			options: { threshold: 1 },
			thresholdExplicit: false,
		});
		assert.deepEqual(normalized[factoryDescriptorBrand], {
			factory: "normalized",
			options: { threshold: 1 },
			thresholdExplicit: false,
		});
		assert.deepEqual(set[factoryDescriptorBrand], {
			factory: "set",
			options: { threshold: 0.25 },
			thresholdExplicit: true,
		});
		assert.equal(exact.compare(1, "1", context).score, 0);
		assert.equal(exact.compare("a", "b", context).threshold, 0.8);
		for (const matcher of [exact, defaultExact, normalized, set]) {
			const descriptor = matcher[factoryDescriptorBrand];
			assert.ok(Object.isFrozen(descriptor));
			assert.ok(Object.isFrozen(descriptor?.options));
			assert.deepEqual(Object.getOwnPropertySymbols(descriptor ?? {}), []);
		}
	});

	test("normalized matching uses shared Unicode punctuation/case semantics", () => {
		const matcher = normalizedMatcher();
		assert.deepEqual(
			matcher.compare("  №１２  Crème—BRÛLÉE ", "12 crème brûlée", context),
			{ score: 1, threshold: 1, passed: true },
		);
		assert.equal(matcher.compare("alpha", "beta", context).score, 0);
		assert.equal(matcher.compare(null, undefined, context).score, 0);
		assert.equal(
			normalizedMatcher({ nullish: "bothNullMatch" }).compare(
				null,
				undefined,
				context,
			).score,
			1,
		);
	});

	test("set matching supports Jaccard, overlap, canonical object keys, normalization, and exactSetMatcher", () => {
		const matcher = setMatcher();
		assert.deepEqual(matcher.compare(["a"], ["a", "b"], context), {
			score: 0.5,
			threshold: 0.5,
			passed: true,
		});
		assert.deepEqual(matcher.compare([], [], context), {
			score: 1,
			threshold: 0.5,
			passed: true,
		});
		const third = matcher.compare(["a", "b"], ["b", "c"], context);
		assert.equal(third.score, 1 / 3);
		assert.equal(third.passed, false);
		assert.deepEqual(matcher.compare("not-an-array", [], context), {
			score: 0,
			threshold: 0.5,
			passed: false,
		});
		assert.deepEqual(matcher.compare("foo", "bar", context), {
			score: 0,
			threshold: 0.5,
			passed: false,
		});
		assert.deepEqual(matcher.compare([], "not-an-array", context), {
			score: 0,
			threshold: 0.5,
			passed: false,
		});
		assert.equal(
			setMatcher({ nullish: "skip" }).compare(null, "not-an-array", context)
				.notApplicable,
			true,
		);

		// Date, RegExp, NaN, -0, BigInt, undefined, null, symbol, function keys:
		const d1 = new Date("2026-01-01T00:00:00Z");
		const d2 = new Date("2026-01-01T00:00:00Z");
		const d3 = new Date("2026-01-02T00:00:00Z");
		assert.equal(matcher.compare([d1], [d2], context).score, 1);
		assert.equal(matcher.compare([d1], [d3], context).score, 0);
		assert.equal(
			matcher.compare([new Date(Number.NaN)], [new Date(Number.NaN)], context)
				.score,
			1,
		);
		assert.equal(matcher.compare([/abc/gi], [/abc/gi], context).score, 1);
		assert.equal(matcher.compare([/abc/g], [/abc/i], context).score, 0);
		assert.equal(matcher.compare([Number.NaN], [Number.NaN], context).score, 1);
		assert.equal(matcher.compare([Number.NaN], [null], context).score, 0);
		assert.equal(matcher.compare([-0], [0], context).score, 1);
		assert.equal(matcher.compare([42n], [42n], context).score, 1);
		assert.equal(matcher.compare([42n], [43n], context).score, 0);
		assert.equal(
			matcher.compare([undefined, null], [undefined, null], context).score,
			1,
		);
		assert.equal(matcher.compare([undefined], [null], context).score, 0);
		assert.equal(
			matcher.compare([Symbol.for("k")], [Symbol.for("k")], context).score,
			1,
		);
		const localSymA = Symbol("s");
		const localSymB = Symbol("s");
		assert.equal(matcher.compare([localSymA], [localSymA], context).score, 1);
		assert.equal(matcher.compare([localSymA], [localSymB], context).score, 0);
		const sharedFn = () => 1;
		assert.equal(matcher.compare([sharedFn], [sharedFn], context).score, 1);
		assert.equal(matcher.compare([() => 1], [() => 1], context).score, 0);
		assert.equal(
			matcher.compare(
				[{ when: d1, re: /x/i, n: Number.NaN }],
				[{ n: Number.NaN, re: /x/i, when: d2 }],
				context,
			).score,
			1,
		);

		// No [object Object] collision or string/number coercion collision:
		assert.equal(
			matcher.compare([{ price: 100 }], [{ price: 999 }], context).score,
			0,
		);
		assert.equal(
			matcher.compare(
				[
					{ a: 1, b: 2 },
					{ a: 1, b: 2 },
				],
				[{ b: 2, a: 1 }],
				context,
			).score,
			1,
		);
		assert.equal(matcher.compare([1], ["1"], context).score, 0);

		// Overlap coefficient mode:
		const overlap = setMatcher({ mode: "overlap", threshold: 1 });
		assert.deepEqual(overlap.compare(["a"], ["a", "b", "c"], context), {
			score: 1,
			threshold: 1,
			passed: true,
		});
		assert.equal(
			overlap.compare(["a", "d"], ["a", "b", "c"], context).score,
			0.5,
		);

		// Optional string normalization + deduplication:
		const normalizedSet = setMatcher({ normalize: true, threshold: 1 });
		assert.equal(
			normalizedSet.compare(
				["  Alpha ", "ALPHA", "№ 12"],
				["alpha", "12"],
				context,
			).score,
			1,
		);

		// exactSetMatcher shortcut:
		const exactSet = exactSetMatcher();
		assert.equal(
			exactSet.compare(["a", "b"], ["b", "a"], context).passed,
			true,
		);
		assert.equal(exactSet.compare(["a"], ["a", "b"], context).passed, false);
		assert.equal(exactSet.compare(["a"], ["a", "b"], context).threshold, 1);
	});

	test("customMatcher and customExtractor integrate with factory provenance and prepare hooks", async () => {
		const extractFn = (value: string) => value.trim().toLowerCase();
		const extractPrepareFn = (values: readonly string[]) => new Set(values);
		const extractor = customExtractor({
			name: "prefix-len",
			extract: extractFn,
			prepare: extractPrepareFn,
		});
		assert.equal(extractor[fieldExtractorBrand], true);
		assert.deepEqual(factoryProvenance(extractor), {
			factory: "custom",
			options: {
				name: "prefix-len",
				source: `${extractFn.toString()}\n${extractPrepareFn.toString()}`,
			},
		});
		assert.equal(extractor("  Hi "), "hi");
		assert.deepEqual(await extractor.prepare?.(["hi"]), new Set(["hi"]));

		const extractorSameNameDifferentImpl = customExtractor({
			name: "prefix-len",
			extract: (value: string) => value.trim().toUpperCase(),
		});
		assert.notDeepEqual(
			factoryProvenance(extractor),
			factoryProvenance(extractorSameNameDifferentImpl),
		);

		const scoreFn = (
			left: string,
			right: string,
			ctx: FieldMatchContext<number, string>,
		) => {
			assert.equal(typeof ctx.prepared, "number");
			const max = Math.max(left.length, right.length);
			return max === 0 ? 1 : Math.min(left.length, right.length) / max;
		};
		const matcherPrepareFn = (values: readonly string[]) => values.length;
		const custom = customMatcher<string, number>({
			name: "len-ratio",
			threshold: 0.75,
			nullish: "skip",
			prepare: matcherPrepareFn,
			score: scoreFn,
		});
		assert.deepEqual(factoryProvenance(custom), {
			factory: "custom",
			options: {
				name: "len-ratio",
				threshold: 0.75,
				nullish: "skip",
				source: `${scoreFn.toString()}\n${matcherPrepareFn.toString()}`,
			},
			thresholdExplicit: true,
		});
		const customSameNameDifferentImpl = customMatcher<string, number>({
			name: "len-ratio",
			threshold: 0.75,
			nullish: "skip",
			prepare: matcherPrepareFn,
			score: () => 0.5,
		});
		assert.notDeepEqual(
			factoryProvenance(custom),
			factoryProvenance(customSameNameDifferentImpl),
		);
		for (const desc of [
			factoryProvenance(extractor),
			factoryProvenance(custom),
		]) {
			for (const value of Object.values(desc?.options ?? {})) {
				assert.ok(
					typeof value === "string" ||
						typeof value === "number" ||
						typeof value === "boolean",
				);
			}
		}
		const prepared = (await custom.prepare?.(["abcd", "abc"])) ?? 0;
		assert.deepEqual(
			custom.compare("abcd", "abc", { prepared, values: ["abcd", "abc"] }),
			{ score: 0.75, threshold: 0.75, passed: true },
		);
		assert.deepEqual(
			custom.compare(null as unknown as string, "abc", {
				prepared,
				values: [],
			}),
			{ score: 1, threshold: 0.75, passed: true, notApplicable: true },
		);
	});

	test("match and extract namespaces expose all built-in factories", () => {
		assert.equal(match.exact, exactMatcher);
		assert.equal(match.normalized, normalizedMatcher);
		assert.equal(match.set, setMatcher);
		assert.equal(match.exactSet, exactSetMatcher);
		assert.equal(match.embedding, embeddingMatcher);
		assert.equal(match.custom, customMatcher);
		assert.equal(match.by, by);
		assert.equal(match.features, features);
		assert.equal(match.allOf, allOf);
		assert.equal(match.weighted, weighted);
		assert.equal(match.anyOf, anyOf);
		assert.equal(match.object, objectMatcher);
		assert.equal(match.array, arrayMatcher);
		assert.equal(match.withNullish, withNullish);

		assert.equal(extract.identity, identityExtractor);
		assert.equal(extract.stem, stemExtractor);
		assert.equal(extract.identifierStem, identifierStemExtractor);
		assert.equal(extract.tokens, tokensExtractor);
		assert.equal(extract.numbers, numbersExtractor);
		assert.equal(extract.custom, customExtractor);

		assert.equal(
			match.normalized().compare("Alpha", "alpha", context).passed,
			true,
		);
		assert.equal(extract.stem()("Alpha 2"), "alpha");
	});

	test("factory thresholds are captured independently and comparison needs no options", () => {
		const setOptions = { threshold: 0.25 };
		const lowSet = setMatcher(setOptions);
		const highSet = setMatcher({ threshold: 0.75 });
		const exact = exactMatcher({ threshold: 0.5 });
		const normalizedOptions = { threshold: 0.5 };
		const normalized = normalizedMatcher(normalizedOptions);
		setOptions.threshold = 1;
		normalizedOptions.threshold = 1;

		assert.deepEqual(lowSet[factoryDescriptorBrand]?.options, {
			threshold: 0.25,
		});
		assert.deepEqual(highSet[factoryDescriptorBrand]?.options, {
			threshold: 0.75,
		});
		assert.deepEqual(normalized[factoryDescriptorBrand]?.options, {
			threshold: 0.5,
		});
		assert.deepEqual(lowSet.compare(["a"], ["a", "b"], context), {
			score: 0.5,
			threshold: 0.25,
			passed: true,
		});
		assert.deepEqual(highSet.compare(["a"], ["a", "b"], context), {
			score: 0.5,
			threshold: 0.75,
			passed: false,
		});
		assert.equal(exact.compare("a", "b", context).passed, false);
		assert.equal(normalized.compare("a", "b", context).passed, false);
		assert.equal(normalized.compare("a", "b", context).threshold, 0.5);
		assert.equal(
			fixedMatcher(0.5, 0.5).compare("a", "b", context).passed,
			true,
		);
	});

	for (const [name, factory] of [
		["exact", exactMatcher],
		["normalized", normalizedMatcher],
		["set", setMatcher],
		["embedding", embeddingMatcher],
		[
			"custom",
			(opts: { threshold?: number }) =>
				customMatcher({ name: "c", score: () => 1, ...opts }),
		],
	] as const) {
		test(`${name} rejects non-finite or out-of-range [0, 1] thresholds`, () => {
			assert.throws(() => factory({ threshold: Number.NaN }), /threshold/i);
			assert.throws(
				() => factory({ threshold: Number.POSITIVE_INFINITY }),
				/threshold/i,
			);
			assert.throws(() => factory({ threshold: -0.01 }), /threshold/i);
			assert.throws(() => factory({ threshold: 1.01 }), /threshold/i);
			assert.doesNotThrow(() => factory({ threshold: 0 }));
			assert.doesNotThrow(() => factory({ threshold: 1 }));
		});
	}
});
