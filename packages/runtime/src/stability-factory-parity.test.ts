import assert from "node:assert/strict";
import { test } from "node:test";
import {
	arrayMatcher,
	by,
	embeddingMatcher,
	exactSetMatcher,
	factoryDescriptorBrand,
	features,
	identifierStemExtractor,
	identifiersExtractor,
	numbersExtractor,
	exactMatcher as sharedExactMatcher,
	normalizeText as sharedNormalizeText,
	normalizedMatcher as sharedNormalizedMatcher,
	setMatcher as sharedSetMatcher,
	stemExtractor,
	tokensExtractor,
} from "@aqven/matching";
import { fieldRuleTexts } from "./api/definition";
import { specNeedsEmbedder } from "./api/freshness";
import {
	type Embedder,
	type EmbeddingVectorCache,
	type FieldComparison,
	type StabilityItem,
	cosineKernel,
	deriveFromCompare,
	matchFeatures,
	normalizeText,
	prepareCompareMatcher,
	prepareKernel,
	resolveCompareRules,
	resolveFeatureExtractor,
	resolveFieldRule,
	stabilitySpecDiagnostics,
	toStabilityItem,
} from "./stability";

const sharedContext = { prepared: undefined, values: [] };
const scoreOf = (
	derived: ReturnType<typeof deriveFromCompare>,
	a: StabilityItem,
	b: StabilityItem,
	field: string,
) => derived.fieldScores(a, b).find((entry) => entry.field === field)?.score;

function item(fields: Record<string, unknown>, id = "item"): StabilityItem {
	return { id, fields };
}

test("characterization: top-level and feature exact use canonical structural equality; exactSetMatcher compares order-insensitive sets", () => {
	const strict = deriveFromCompare({ value: "exact" });
	const sameArray = ["1", 1];
	assert.equal(
		scoreOf(strict, item({ value: 1 }), item({ value: "1" }), "value"),
		0,
	);
	assert.equal(
		scoreOf(strict, item({ value: null }), item({ value: "" }), "value"),
		0,
	);
	assert.equal(
		scoreOf(
			strict,
			item({ value: sameArray }),
			item({ value: sameArray }),
			"value",
		),
		1,
	);
	assert.equal(
		scoreOf(
			strict,
			item({ value: ["1", 1] }),
			item({ value: [1, "1"] }),
			"value",
		),
		0,
	);

	const featureSpec = {
		value: {
			extract: (value: unknown) => value,
			rule: "exact" as const,
		},
	};
	assert.equal(matchFeatures(1, "1", featureSpec).score, 0);
	assert.equal(matchFeatures(null, "", featureSpec).score, 0);
	assert.equal(matchFeatures(["1", 1, 1], [1, "1"], featureSpec).score, 0);
	assert.equal(matchFeatures(["1", 1], ["1", 1], featureSpec).score, 1);
	assert.equal(matchFeatures(["1"], "1", featureSpec).score, 0);

	const shared = sharedExactMatcher();
	for (const [left, right] of [
		[1, "1"],
		[null, ""],
		[
			["1", 1],
			["1", 1],
		],
		[
			["1", 1, 1],
			[1, "1"],
		],
	] as const) {
		assert.equal(
			matchFeatures(left, right, featureSpec).score,
			shared.compare(left, right, sharedContext).score,
		);
	}

	const setExact = exactSetMatcher();
	assert.equal(setExact.compare(["1", 2], [2, "1"], sharedContext).score, 1);
	assert.equal(setExact.compare(["1", 2], [2, 1], sharedContext).score, 1 / 3);
	assert.equal(setExact.compare(["1", 2], [2, 1], sharedContext).passed, false);
});

test("characterization: normalization, sets, and every string extractor agree with shared factories", () => {
	const normalized = deriveFromCompare({ value: "normalized" });
	const left = item({ value: " №１２  Crème—BRÛLÉE " });
	const right = item({ value: "12 crème brûlée" });
	assert.equal(normalizeText(" №１２  Crème—BRÛLÉE "), "12 crème brûlée");
	assert.equal(
		normalizeText(" №１２  Crème—BRÛLÉE "),
		sharedNormalizeText(" №１２  Crème—BRÛLÉE "),
	);
	assert.equal(scoreOf(normalized, left, right, "value"), 1);
	assert.equal(
		scoreOf(normalized, left, right, "value"),
		sharedNormalizedMatcher().compare(
			left.fields.value,
			right.fields.value,
			sharedContext,
		).score,
	);

	const sets = deriveFromCompare({ value: "set" });
	const setPairs: Array<[unknown, unknown]> = [
		[["a"], ["a", "b"]],
		[[], []],
		["not-an-array", []],
		[[1, "1"], ["1"]],
	];
	for (const [a, b] of setPairs) {
		assert.equal(
			scoreOf(sets, item({ value: a }), item({ value: b }), "value"),
			sharedSetMatcher().compare(a, b, sharedContext).score,
		);
	}

	const input =
		"IV iv Mix mix DIV div X x A a Я я １２ 42x 42x IX Ix I iV MCMXCIX IIII";
	for (const [name, factory] of [
		["numbers", numbersExtractor],
		["stem", stemExtractor],
		["tokens", tokensExtractor],
		["identifiers", identifiersExtractor],
		["identifierStem", identifierStemExtractor],
	] as const) {
		const resolved = resolveFeatureExtractor(name);
		assert.equal(resolved.name, name);
		assert.deepEqual(resolved.apply(input), factory()(input), name);
	}
	assert.deepEqual(resolveFeatureExtractor("identifiers").apply(input), [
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
	assert.equal(
		resolveFeatureExtractor("identifierStem").apply(input),
		"iv mix mix div x a я ix iv iiii",
	);
	assert.deepEqual(
		resolveFeatureExtractor("identifiers").apply("mix div MIX DIV"),
		["1009", "504"],
	);
});

test("characterization: missing values, whole-item custom functions, and matchFeatures wrappers", () => {
	const derived = deriveFromCompare(
		{
			optional: "normalized",
			composite: {
				type: "features",
				features: { value: { extract: "stem", rule: "normalized" } },
			},
		},
		{ embeddingFields: { optional: () => 0 } },
	);
	const bothMissing = derived.fieldScores(
		item({}, "a"),
		item({ optional: null }, "b"),
	);
	assert.deepEqual(bothMissing, [
		{
			field: "optional",
			type: "normalized",
			threshold: 1,
			score: 1,
			notApplicable: true,
		},
		{
			field: "composite",
			type: "features",
			threshold: 1,
			score: 1,
			notApplicable: true,
		},
	]);
	const oneSided = derived.fieldScores(
		item({}, "a"),
		item({ optional: "x", composite: "x" }, "b"),
	);
	assert.equal(oneSided[0]?.notApplicable, undefined);
	assert.equal(oneSided[0]?.score, 0);
	assert.equal(oneSided[1]?.notApplicable, undefined);

	const a = item({ value: 1, other: "left" }, "raw-a");
	const b = item({ value: 1, other: "right" }, "raw-b");
	a.source = "golden";
	b.source = "run";
	let topLevelSeen: [StabilityItem, StabilityItem] | undefined;
	const topLevel = deriveFromCompare({
		value: (left, right) => {
			topLevelSeen = [left, right];
			return left.source === "golden" && right.source === "run" ? 0.5 : 0;
		},
	});
	assert.equal(topLevel.match(a, b), true, "custom threshold equality passes");
	assert.deepEqual(
		topLevelSeen,
		[a, b],
		"top-level custom rules receive original whole items",
	);

	let featureSeen: [StabilityItem, StabilityItem] | undefined;
	const composite = deriveFromCompare({
		value: {
			type: "features",
			features: {
				custom: {
					extract: () => {
						throw new Error("a custom feature rule bypasses its extractor");
					},
					rule: (left, right) => {
						featureSeen = [left, right];
						return left.fields.other === right.fields.other ? 1 : 0.25;
					},
				},
			},
		},
	});
	assert.equal(composite.match(a, b), false);
	assert.deepEqual(
		featureSeen,
		[a, b],
		"composite custom rules also receive original whole items",
	);

	let wrappedSeen: [StabilityItem, StabilityItem] | undefined;
	const verdict = matchFeatures(" Alpha ", "Beta", {
		custom: {
			extract: "stem",
			rule: (left, right) => {
				wrappedSeen = [left, right];
				return 0.5;
			},
		},
	});
	assert.equal(verdict.match, true);
	assert.deepEqual(wrappedSeen?.[0], {
		id: "alpha",
		fields: { value: " Alpha " },
	});
	assert.deepEqual(wrappedSeen?.[1], { id: "beta", fields: { value: "Beta" } });
});

test("characterization: resolved thresholds and score equality remain the only gates", () => {
	const atEquality = deriveFromCompare({
		set: { type: "set", threshold: 0.5 },
		custom: { type: () => 0.5, threshold: 0.5 },
	});
	const a = item({ set: ["a"] });
	const b = item({ set: ["a", "b"] });
	assert.equal(atEquality.match(a, b), true);
	assert.deepEqual(
		atEquality
			.fieldScores(a, b)
			.map((entry) => [entry.field, entry.score, entry.threshold]),
		[
			["set", 0.5, 0.5],
			["custom", 0.5, 0.5],
		],
	);
	const featureEquality = matchFeatures(["a"], ["a", "b"], {
		set: { extract: (value) => value, rule: "set", threshold: 0.5 },
	});
	assert.equal(featureEquality.score, 0.5);
	assert.equal(featureEquality.match, true);
});

test("characterization: fixed vectors prepare independent per-field and per-(field,feature) extracted batches", async () => {
	const calls: string[][] = [];
	const embedder: Embedder = Object.assign(
		async (texts: string[]) => {
			calls.push([...texts]);
			return texts.map((text) =>
				text === "Alpine" ||
				text === "Alpha" ||
				text === "same" ||
				text === "block"
					? [1, 0]
					: [0, 1],
			);
		},
		{ model: "legacy-fixed-vectors" },
	);
	const compare: Record<string, FieldComparison> = {
		title: "embedding",
		description: "embedding",
		name: {
			type: "features",
			features: {
				stem: { extract: "identifierStem", rule: "embedding" },
				identifiers: { extract: "identifiers", rule: "exact" },
			},
		},
		group: {
			type: "features",
			features: {
				stem: { extract: "identifierStem", rule: "embedding" },
			},
		},
	};
	const a = item(
		{ title: "Alpha", description: "same", name: "Block IV", group: "Block I" },
		"a",
	);
	const b = item(
		{
			title: "Alpine",
			description: "different",
			name: "Block 4",
			group: "Block II",
		},
		"b",
	);
	const c = item(
		{ title: "Beta", description: "same", name: "Block V", group: "Block I" },
		"c",
	);
	const derived = await prepareCompareMatcher(compare, embedder, [a, b, c]);
	assert.deepEqual(calls, [
		["Alpha", "Alpine", "Beta"],
		["same", "different"],
		["block"],
		["block"],
	]);
	assert.deepEqual(
		derived.fieldScores(a, b).map((entry) => [entry.field, entry.score]),
		[
			["title", 1],
			["description", 0],
			["name", 1],
			["group", 1],
		],
	);
	assert.equal(
		derived.match(a, b),
		false,
		"description is an independent veto",
	);
	assert.equal(
		derived.match(a, c),
		false,
		"identifiers are an independent veto",
	);
	await assert.rejects(
		prepareCompareMatcher({ title: "embedding" }, undefined, []),
		/requires aqven\.config/,
	);
});

test("characterization: public cosineKernel remains permissive for empty, zero, and mismatched vectors", () => {
	assert.equal(cosineKernel([], []), 0);
	assert.equal(cosineKernel([0, 0], [1, 0]), 0);
	assert.equal(cosineKernel([1], [1, 0]), 1);
	assert.equal(cosineKernel([1, 0], [1]), 1);
	assert.equal(cosineKernel([1, 2], [1]), 1);
});

test("migration contract: empty preparation makes no embedder call", async () => {
	const calls: string[][] = [];
	await prepareKernel(
		"embedding",
		async (texts) => {
			calls.push([...texts]);
			return [];
		},
		[],
	);
	assert.deepEqual(calls, []);
});

for (const [name, vectors, texts, error] of [
	["zero norm", [[0, 0]], ["value"], /norm/i],
	["empty vector", [[]], ["value"], /non-empty/i],
	["dimension mismatch", [[1, 0], [1]], ["a", "b"], /dimension/i],
	["non-finite entry", [[1, Number.NaN]], ["value"], /finite|numeric/i],
] as const) {
	test(`migration contract: prepared kernels reject ${name}`, async () => {
		await assert.rejects(
			prepareKernel("embedding", async () => vectors as unknown as number[][], [
				...texts,
			]),
			error,
		);
	});
}

test("migration contract: concurrent identical misses share in-flight work even without a DB cache", async () => {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const calls: string[][] = [];
	const embedder: Embedder = Object.assign(
		async (texts: string[]) => {
			calls.push([...texts]);
			await gate;
			return texts.map(() => [1, 0]);
		},
		{ model: "runtime-no-cache-inflight" },
	);
	const first = prepareKernel("embedding", embedder, ["same"]);
	const second = prepareKernel("embedding", embedder, ["same"]);
	release();
	const [a, b] = await Promise.all([first, second]);
	assert.deepEqual(calls, [["same"]]);
	const left = { id: "a", text: "same", fields: {} };
	const right = { id: "b", text: "same", fields: {} };
	assert.equal(a(left, right), 1);
	assert.equal(b(left, right), 1);
});

test("characterization: prepared kernels use itemText and fixed vectors without changing the public cosine adapter", async () => {
	const calls: string[][] = [];
	const embedder: Embedder = async (texts) => {
		calls.push([...texts]);
		return texts.map((text) => (text === "missing" ? [0, 1] : [1, 0]));
	};
	const kernel = await prepareKernel("embedding", embedder, [
		"alpha",
		"alpha",
		"beta",
	]);
	assert.deepEqual(calls, [["alpha", "beta"]]);
	assert.equal(
		kernel(
			{ id: "a", text: "alpha", fields: {} },
			{ id: "b", text: "beta", fields: {} },
		),
		1,
	);
	assert.equal(
		kernel(
			{ id: "a", text: "alpha", fields: {} },
			{ id: "b", text: "unprepared", fields: {} },
		),
		0,
	);
	const golden = toStabilityItem(
		{ name: "Alpha" },
		{ identity: "name" },
		"golden",
	);
	const run = toStabilityItem({ name: "Alpha" }, { identity: "name" }, "run");
	assert.equal(golden.source, "golden");
	assert.equal(run.source, "run");
});

function assertDerivedParity(
	legacy: FieldComparison,
	factory: FieldComparison,
	pairs: ReadonlyArray<readonly [StabilityItem, StabilityItem]>,
): void {
	assert.deepEqual(resolveFieldRule(factory), resolveFieldRule(legacy));
	const legacyDerived = deriveFromCompare({ value: legacy });
	const factoryDerived = deriveFromCompare({ value: factory });
	assert.deepEqual(factoryDerived.fields, legacyDerived.fields);
	for (const [left, right] of pairs) {
		assert.deepEqual(
			factoryDerived.fieldScores(left, right),
			legacyDerived.fieldScores(left, right),
		);
		assert.equal(
			factoryDerived.match(left, right),
			legacyDerived.match(left, right),
		);
		assert.equal(
			factoryDerived.kernel(left, right),
			legacyDerived.kernel(left, right),
		);
	}
}

test("factory parity: strict exact, normalized and set declarations preserve resolved rules and all pair semantics", () => {
	const sharedArray = ["1", 1];
	const pairs: Array<readonly [StabilityItem, StabilityItem]> = [
		[item({ value: 1 }), item({ value: "1" })],
		[item({ value: null }), item({ value: "" })],
		[item({ value: sharedArray }), item({ value: sharedArray })],
		[item({ value: ["1", 1] }), item({ value: [1, "1"] })],
		[
			item({ value: " №１２  Crème—BRÛLÉE " }),
			item({ value: "12 crème brûlée" }),
		],
		[item({ value: ["a"] }), item({ value: ["a", "b"] })],
		[item({}), item({ value: null })],
		[item({}), item({ value: "present" })],
	];
	for (const [legacy, factory] of [
		["exact", { matcher: sharedExactMatcher() }],
		["exact", sharedExactMatcher()],
		["normalized", { matcher: sharedNormalizedMatcher() }],
		["normalized", sharedNormalizedMatcher()],
		["set", { matcher: sharedSetMatcher() }],
		["set", sharedSetMatcher()],
		[
			{ type: "set", threshold: 0.75 },
			{ matcher: sharedSetMatcher({ threshold: 0.75 }) },
		],
	] as const) {
		assertDerivedParity(legacy, factory, pairs);
	}

	const skipNullish = deriveFromCompare({
		value: sharedExactMatcher({ nullish: "skip" }),
	});
	const mismatchNullish = deriveFromCompare({
		value: sharedExactMatcher({ nullish: "mismatch" }),
	});
	const oneSidedSkip = skipNullish.fieldScores(
		item({ value: "alpha" }),
		item({ value: null }),
	)[0];
	assert.equal(oneSidedSkip?.notApplicable, true);
	assert.equal(
		skipNullish.match(item({ value: "alpha" }), item({ value: null })),
		true,
	);
	assert.equal(
		mismatchNullish.match(item({ value: "alpha" }), item({ value: null })),
		false,
	);
	assert.equal(
		mismatchNullish.match(item({}), item({})),
		false,
		"explicit nullish: 'mismatch' treats both-nullish as mismatch",
	);
});

test("factory regression: exact ignores an injected embedding kernel", () => {
	const exact = deriveFromCompare(
		{ value: { matcher: sharedExactMatcher() } },
		{ embeddingFields: { value: () => 0.75 } },
	);
	assert.equal(
		exact.fieldScores(item({ value: "a" }), item({ value: "b" }))[0]?.score,
		0,
	);
	assert.equal(exact.match(item({ value: "a" }), item({ value: "b" })), false);
});

test("factory regression: normalized ignores an injected embedding kernel", () => {
	const normalized = deriveFromCompare(
		{ value: { matcher: sharedNormalizedMatcher() } },
		{ embeddingFields: { value: () => 0 } },
	);
	const left = item({ value: " Alpha " });
	const right = item({ value: "alpha" });
	assert.equal(normalized.fieldScores(left, right)[0]?.score, 1);
	assert.equal(normalized.match(left, right), true);
});

test("factory regression: composite non-embedding features ignore injected kernels", () => {
	const composite = deriveFromCompare(
		{
			value: {
				type: "features",
				features: {
					numbers: {
						extractor: numbersExtractor(),
						matcher: sharedExactMatcher(),
					},
					stem: {
						extractor: stemExtractor(),
						matcher: sharedNormalizedMatcher(),
					},
					tokens: { extractor: tokensExtractor(), matcher: sharedSetMatcher() },
				},
			},
		},
		{
			embeddingFeatures: {
				value: {
					numbers: () => 0.75,
					stem: () => 0,
					tokens: () => 0.75,
				},
			},
		},
	);
	const different = composite.fieldScores(
		item({ value: "Block 1" }),
		item({ value: "Block 2" }),
	)[0];
	assert.deepEqual(
		different?.features?.map((feature) => feature.score),
		[0, 1, 1 / 3],
	);
	const equivalentLeft = item({ value: "Block 1" });
	const equivalentRight = item({ value: "block 1" });
	assert.deepEqual(
		composite
			.fieldScores(equivalentLeft, equivalentRight)[0]
			?.features?.map((feature) => feature.score),
		[1, 1, 1],
	);
	assert.equal(composite.match(equivalentLeft, equivalentRight), true);
});

test("factory regression: embedding uses the supplied kernel and threshold", () => {
	const embedding = deriveFromCompare(
		{ value: { matcher: embeddingMatcher<string>({ threshold: 0.7 }) } },
		{ embeddingFields: { value: () => 0.75 } },
	);
	const score = embedding.fieldScores(
		item({ value: "left" }),
		item({ value: "right" }),
	)[0];
	assert.equal(score?.score, 0.75);
	assert.equal(score?.threshold, 0.7);
	assert.equal(
		embedding.match(item({ value: "left" }), item({ value: "right" })),
		true,
	);
});

test("factory parity: every composite extractor and matcher resolves identically and prepares the same extracted batch", async () => {
	const legacy: FieldComparison = {
		type: "features",
		features: {
			numbers: { extract: "numbers", rule: "exact" },
			stem: { extract: "stem", rule: "normalized" },
			tokens: { extract: "tokens", rule: "set" },
			identifiers: { extract: "identifiers", rule: "exact" },
			identifierStem: { extract: "identifierStem", rule: "embedding" },
		},
	};
	const factory: FieldComparison = {
		type: "features",
		features: {
			numbers: { extractor: numbersExtractor(), matcher: sharedExactMatcher() },
			stem: { extractor: stemExtractor(), matcher: sharedNormalizedMatcher() },
			tokens: { extractor: tokensExtractor(), matcher: sharedSetMatcher() },
			identifiers: {
				extractor: identifiersExtractor(),
				matcher: sharedExactMatcher(),
			},
			identifierStem: {
				extractor: identifierStemExtractor(),
				matcher: embeddingMatcher(),
			},
		},
	};
	assert.deepEqual(resolveFieldRule(factory), resolveFieldRule(legacy));
	const left = item({ value: "Block IV" }, "left");
	const right = item({ value: "Block 4" }, "right");
	const other = item({ value: "Hall A" }, "other");
	const items = [left, right, other];
	const pairs = [
		[left, right],
		[left, other],
		[item({}), item({ value: null })],
		[item({}), right],
	] as const;
	const batches: string[][][] = [[], []];
	const makeEmbedder = (index: number): Embedder =>
		Object.assign(
			async (texts: string[]) => {
				batches[index]?.push([...texts]);
				return texts.map((text) => (text === "block" ? [1, 0] : [0, 1]));
			},
			{ model: `factory-composite-${index}` },
		);
	const [legacyDerived, factoryDerived] = await Promise.all([
		prepareCompareMatcher({ value: legacy }, makeEmbedder(0), items),
		prepareCompareMatcher({ value: factory }, makeEmbedder(1), items),
	]);
	assert.deepEqual(batches[0], [["block", "hall"]]);
	assert.deepEqual(batches[1], batches[0]);
	assert.deepEqual(factoryDerived.fields, legacyDerived.fields);
	for (const [a, b] of pairs) {
		assert.deepEqual(
			factoryDerived.fieldScores(a, b),
			legacyDerived.fieldScores(a, b),
		);
		assert.equal(factoryDerived.match(a, b), legacyDerived.match(a, b));
		assert.equal(factoryDerived.kernel(a, b), legacyDerived.kernel(a, b));
	}
});

test("factory declarations: omitted extractor is identity, custom extraction receives the raw field value, and compare overrides preserve the declaration", () => {
	const seen: unknown[] = [];
	const extractor = (value: unknown) => {
		seen.push(value);
		return String(value ?? "").split(",");
	};
	const set = sharedSetMatcher({ threshold: 0.5 });
	const declaration: FieldComparison = { extractor, matcher: set };
	const derived = deriveFromCompare({ value: declaration });
	const left = item({ value: "a,b,c", other: "whole-item" });
	const right = item({ value: "a,b,z" });
	assert.equal(derived.match(left, right), true);
	assert.deepEqual(seen.slice(-2), ["a,b,c", "a,b,z"]);
	assert.equal(
		deriveFromCompare({ value: { matcher: sharedNormalizedMatcher() } }).match(
			item({ value: " Alpha " }),
			item({ value: "alpha" }),
		),
		true,
	);

	const resolved = resolveCompareRules({
		fields: { value: declaration },
		compare: { value: { threshold: 0.75 } },
	});
	const overridden = resolved?.value;
	assert.ok(
		overridden && typeof overridden === "object" && "matcher" in overridden,
	);
	assert.equal(overridden.matcher, set);
	assert.equal(overridden.extractor, extractor);
	assert.equal(resolveFieldRule(overridden).threshold, 0.75);
	assert.equal(
		deriveFromCompare({ value: overridden }).match(left, right),
		false,
	);
	assert.equal(
		deriveFromCompare({ value: overridden }).kernel(left, right),
		0.5,
	);
	assert.equal(
		"threshold" in declaration,
		false,
		"the spec declaration is not mutated",
	);

	const composite: FieldComparison = {
		type: "features",
		features: { value: { matcher: sharedSetMatcher() } },
	};
	assert.throws(
		() =>
			resolveCompareRules({
				fields: { value: composite },
				compare: { value: { threshold: 0.75 } },
			}),
		/per feature/,
	);
});

test("factory invariants: match is the applicable-field AND and kernel is the applicable-field mean", () => {
	const derived = deriveFromCompare({
		gate: { matcher: sharedExactMatcher() },
		evidence: { matcher: sharedSetMatcher({ threshold: 0.25 }) },
	});
	const left = item({ gate: "same", evidence: ["a"] });
	const disjoint = item({ gate: "same", evidence: ["b"] });
	assert.deepEqual(
		derived.fieldScores(left, disjoint).map((entry) => entry.score),
		[1, 0],
	);
	assert.equal(derived.match(left, disjoint), false);
	assert.equal(derived.kernel(left, disjoint), 0.5);
	const bothMissing = derived.fieldScores(item({}), item({}));
	assert.deepEqual(bothMissing, [
		{
			field: "gate",
			type: "exact",
			threshold: 1,
			score: 1,
			notApplicable: true,
		},
		{
			field: "evidence",
			type: "set",
			threshold: 1,
			score: 1,
			notApplicable: true,
		},
	]);
	assert.equal(derived.match(item({}), item({})), true);
	assert.equal(derived.kernel(item({}), item({})), 1);
});

test("deferred factory embedding: concurrent preparations keep embedder/cache bindings isolated and declarations immutable", async () => {
	const deferred = embeddingMatcher<string>({ threshold: 0.6 });
	const declaration: FieldComparison = { matcher: deferred };
	const declarationJSON = JSON.stringify(deferred[factoryDescriptorBrand]);
	const items = [item({ value: "left" }), item({ value: "right" })];
	const calls: Record<string, string[][]> = { same: [], different: [] };
	const makeEmbedder = (model: "same" | "different"): Embedder =>
		Object.assign(
			async (texts: string[]) => {
				calls[model].push([...texts]);
				await Promise.resolve();
				return texts.map((text) =>
					model === "same" || text === "left" ? [1, 0] : [0, 1],
				);
			},
			{ model: `deferred-${model}` },
		);
	const makeCache = (name: string) => {
		const loads: string[][] = [];
		const stores: string[][] = [];
		const vectors = new Map<string, number[]>();
		const cache: EmbeddingVectorCache = {
			load: async (texts) => {
				loads.push([`${name}:${texts.join(",")}`]);
				return new Map(
					texts.flatMap((text) => {
						const vector = vectors.get(text);
						return vector ? [[text, vector]] : [];
					}),
				);
			},
			store: async (entries) => {
				stores.push(entries.map((entry) => `${name}:${entry.text}`));
				for (const entry of entries) vectors.set(entry.text, entry.vector);
			},
		};
		return { cache, loads, stores };
	};
	const first = makeCache("first");
	const second = makeCache("second");
	const [same, different] = await Promise.all([
		prepareCompareMatcher({ value: declaration }, makeEmbedder("same"), items, {
			cache: first.cache,
		}),
		prepareCompareMatcher(
			{ value: declaration },
			makeEmbedder("different"),
			items,
			{
				cache: second.cache,
			},
		),
	]);
	const [left, right] = items;
	assert.ok(left && right);
	assert.equal(same.fieldScores(left, right)[0]?.score, 1);
	assert.equal(different.fieldScores(left, right)[0]?.score, 0);
	assert.deepEqual(calls, {
		same: [["left", "right"]],
		different: [["left", "right"]],
	});
	assert.deepEqual(first.loads, [["first:left,right"]]);
	assert.deepEqual(second.loads, [["second:left,right"]]);
	assert.deepEqual(first.stores, [["first:left", "first:right"]]);
	assert.deepEqual(second.stores, [["second:left", "second:right"]]);
	assert.equal(
		JSON.stringify(deferred[factoryDescriptorBrand]),
		declarationJSON,
	);
	assert.equal(declaration.matcher, deferred);
});

test("deferred factory embedding: the current cache satisfies preparation without an embedder call; nonembedding and empty preparations make zero calls", async () => {
	const cache: EmbeddingVectorCache = {
		load: async (texts) =>
			new Map(texts.map((text) => [text, text === "left" ? [1, 0] : [0, 1]])),
		store: async () => {
			throw new Error("a fully cached preparation must not store");
		},
	};
	let embedderCalls = 0;
	const derived = await prepareCompareMatcher(
		{ value: { matcher: embeddingMatcher<string>() } },
		async () => {
			embedderCalls += 1;
			throw new Error("cached preparation called the embedder");
		},
		[item({ value: "left" }), item({ value: "right" })],
		{ cache },
	);
	assert.equal(embedderCalls, 0);
	assert.equal(
		derived.fieldScores(item({ value: "left" }), item({ value: "right" }))[0]
			?.score,
		0,
	);
	await prepareCompareMatcher(
		{ value: { matcher: sharedNormalizedMatcher() } },
		async () => {
			embedderCalls += 1;
			return [];
		},
		[item({ value: "x" })],
	);
	await prepareCompareMatcher(
		{ value: { matcher: embeddingMatcher() } },
		async () => {
			embedderCalls += 1;
			return [];
		},
		[],
		{ cache },
	);
	assert.equal(embedderCalls, 0);
});

test("factory-aware API display and availability use resolved declarations; malformed forms fail descriptively", () => {
	assert.deepEqual(
		fieldRuleTexts("value", { matcher: sharedNormalizedMatcher() }),
		fieldRuleTexts("value", "normalized"),
	);
	assert.equal(
		specNeedsEmbedder({
			items: () => [],
			fields: { value: { matcher: embeddingMatcher() } },
		}),
		true,
	);
	assert.equal(
		specNeedsEmbedder({
			items: () => [],
			fields: {
				value: {
					type: "features",
					features: {
						stem: { extractor: stemExtractor(), matcher: embeddingMatcher() },
					},
				},
			},
		}),
		true,
	);
	assert.equal(
		specNeedsEmbedder({
			items: () => [],
			fields: { value: { matcher: sharedExactMatcher() } },
		}),
		false,
	);
	assert.deepEqual(
		stabilitySpecDiagnostics({
			fields: {
				value: {
					type: "features",
					features: {
						stem: { extractor: stemExtractor(), matcher: embeddingMatcher() },
					},
				},
			},
		}).issues,
		[],
	);
	assert.throws(
		() =>
			resolveFieldRule({ matcher: { compare: () => ({ score: 1 }) } } as never),
		/branded FieldMatcher/,
	);
	assert.throws(
		() =>
			resolveFieldRule({
				type: "exact",
				matcher: sharedExactMatcher(),
			} as never),
		/must not mix|mixed/i,
	);
});

test("factory parity: composable features() combinator matches legacy features preparation and verdicts", async () => {
	const legacy: FieldComparison = {
		type: "features",
		features: {
			identifierStem: { extract: "identifierStem", rule: "embedding" },
			identifiers: { extract: "identifiers", rule: "exact" },
		},
	};
	const composable = features({
		identifierStem: by(identifierStemExtractor(), embeddingMatcher()),
		identifiers: by(identifiersExtractor(), sharedExactMatcher()),
	});
	const batches: string[][][] = [[], []];
	const makeEmbedder = (index: number): Embedder =>
		Object.assign(
			async (texts: string[]) => {
				batches[index]?.push([...texts]);
				return texts.map((text) => (text === "block" ? [1, 0] : [0, 1]));
			},
			{ model: `composable-parity-${index}` },
		);
	const a = item({ value: "Block IV" }, "a");
	const b = item({ value: "Block 4" }, "b");
	const c = item({ value: "Hall A" }, "c");
	const [legacyDerived, composableDerived] = await Promise.all([
		prepareCompareMatcher({ value: legacy }, makeEmbedder(0), [a, b, c]),
		prepareCompareMatcher({ value: composable }, makeEmbedder(1), [a, b, c]),
	]);
	assert.deepEqual(batches[0], [["block", "hall"]]);
	assert.deepEqual(batches[1], batches[0]);
	for (const [left, right] of [
		[a, b],
		[a, c],
		[item({}), item({ value: null })],
		[item({}), b],
	] as const) {
		assert.equal(
			composableDerived.match(left, right),
			legacyDerived.match(left, right),
		);
		assert.equal(
			composableDerived.kernel(left, right),
			legacyDerived.kernel(left, right),
		);
	}
});

test("factory select + arrayMatcher(mode='any') projects whole-item fields, batches deferred embeddings across elements, and enforces per-pair numeric veto", async () => {
	const calls: string[][] = [];
	const vectors: Record<string, number[]> = {
		conference: [1, 0, 0],
		salon: [0, 1, 0],
		"music salon": [0.05, 0.99, 0],
		unit: [0, 0, 1],
	};
	const embedder: Embedder = Object.assign(
		async (texts: string[]) => {
			calls.push([...texts]);
			return texts.map((text) => vectors[text] ?? [0.5, 0.5, 0.5]);
		},
		{ model: "select-array-any" },
	);
	const compare: Record<string, FieldComparison> = {
		kind: sharedExactMatcher(),
		name: {
			select: (fields: Record<string, unknown>) => {
				const primary = typeof fields.name === "string" ? [fields.name] : [];
				const aliases = Array.isArray(fields.aliases)
					? fields.aliases.filter((v): v is string => typeof v === "string")
					: [];
				const all = [...new Set([...primary, ...aliases])];
				return all.length > 0 ? all : undefined;
			},
			matcher: arrayMatcher(
				features<string>({
					stem: by(
						stemExtractor<string>(),
						embeddingMatcher({ threshold: 0.85 }),
					),
					numbers: by(numbersExtractor<string>(), exactSetMatcher()),
				}),
				{ mode: "any" },
			),
		},
	};
	assert.equal(resolveFieldRule(compare.name).threshold, 0.85);

	const goldenHall = toStabilityItem(
		{ name: "Conference", kind: "zone", aliases: ["Salon"] },
		{ identity: (f) => `${String(f.name)} ${String(f.kind)}`, fields: compare },
		"golden",
	);
	const runHall = toStabilityItem(
		{ name: "Music salon", kind: "zone" },
		{ identity: (f) => `${String(f.name)} ${String(f.kind)}`, fields: compare },
		"run",
	);
	const unit1 = toStabilityItem(
		{ name: "Unit 1", kind: "zone" },
		{ identity: (f) => `${String(f.name)} ${String(f.kind)}`, fields: compare },
		"golden",
	);
	const unit2 = toStabilityItem(
		{ name: "Unit 2", kind: "zone" },
		{ identity: (f) => `${String(f.name)} ${String(f.kind)}`, fields: compare },
		"run",
	);

	assert.equal(goldenHall.id, "conference zone");
	const derived = await prepareCompareMatcher(compare, embedder, [
		goldenHall,
		runHall,
		unit1,
		unit2,
	]);
	assert.deepEqual(calls, [["conference", "salon", "music salon", "unit"]]);
	assert.equal(derived.match(goldenHall, runHall), true);
	assert.equal(derived.match(unit1, unit2), false);
});
