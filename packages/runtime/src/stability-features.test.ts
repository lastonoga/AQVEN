import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type Embedder,
	type StabilityItem,
	computeStability,
	deriveFromCompare,
	matchFeatures,
	normalizeText,
	prepareCompareMatcher,
	resolveCompareRules,
	resolveFeatureExtractor,
	resolveFieldRule,
	stabilitySpecDiagnostics,
	toStabilityItem,
} from "./stability";

/**
 * Feature-based matching (owner 2026-11-24: «embedding, который поддерживает
 * feature-based matching… generic, чтобы настраивать по-разному для любых
 * задач»). Fellegi–Sunter per-attribute comparators: a field decomposes into
 * extracted features, each with its own rule+threshold; match is an AND-gate
 * (every feature must pass — numeric discriminators are a VETO, not an
 * additive signal), field score = min of feature scores.
 */

const nameFeatures = {
	type: "features" as const,
	features: {
		stem: { extract: "stem" as const, rule: "embedding" as const },
		numbers: { extract: "numbers" as const, rule: "exact" as const },
	},
};

const item = (
	name: string | undefined,
	extra: Record<string, unknown> = {},
): StabilityItem =>
	toStabilityItem(
		{ ...(name === undefined ? {} : { name }), ...extra },
		{ fields: { name: nameFeatures } },
	);

test("normalizeText: № folds to a space BEFORE NFKC (№1 = № 1 = 1); буквенное No1 untouched (domain)", () => {
	assert.equal(normalizeText("№1"), "1");
	assert.equal(normalizeText("№ 1"), "1");
	assert.equal(normalizeText("1"), "1");
	assert.equal(normalizeText("Корпус № 2"), "корпус 2");
	// Буквенное «No1» — доменное написание, не маркер номера.
	assert.equal(normalizeText("No1"), "no1");
	assert.notEqual(normalizeText("No1"), normalizeText("№1"));
});

test("feature extractors: numbers / stem / tokens are generic text projections", () => {
	const numbers = resolveFeatureExtractor("numbers").apply;
	assert.deepEqual(numbers("Корпус № 2А"), ["2а"]);
	assert.deepEqual(numbers("Корпус № 1"), ["1"]);
	assert.deepEqual(numbers("Бассейн"), []);
	const stem = resolveFeatureExtractor("stem").apply;
	assert.equal(stem("Столовая корпуса № 2"), "столовая корпуса");
	assert.equal(stem("Бассейн"), "бассейн");
	const tokens = resolveFeatureExtractor("tokens").apply;
	assert.deepEqual(tokens("Корпус № 2"), ["корпус", "2"]);
});

test("feature extractors: generic Unicode letters and Roman identifiers are opt-in", () => {
	const identifiers = resolveFeatureExtractor("identifiers").apply;
	const stem = resolveFeatureExtractor("identifierStem").apply;
	assert.deepEqual(identifiers("Block 2A"), ["2a"]);
	assert.deepEqual(identifiers("Block A"), ["letter:a"]);
	assert.deepEqual(identifiers("Block «Α»"), ["letter:α"]);
	assert.deepEqual(identifiers("Block I"), ["1"]);
	assert.deepEqual(identifiers("Block IV"), ["4"]);
	assert.deepEqual(identifiers("Block Ⅳ"), ["4"]);
	assert.deepEqual(identifiers("Hall mix"), []);
	assert.deepEqual(identifiers("Hall div"), []);
	assert.deepEqual(identifiers("Hall civ"), []);
	assert.deepEqual(identifiers("Ванна с гидромассажем"), []);
	assert.equal(stem("Hall mix"), "hall mix");
	assert.equal(stem("Block A"), "block");
	assert.equal(stem("Block IV"), "block");
	// Existing numbers/stem projections remain backward compatible.
	assert.deepEqual(resolveFeatureExtractor("numbers").apply("Block I"), []);
	assert.equal(resolveFeatureExtractor("stem").apply("Block I"), "block i");
});

test("feature matcher: generic identifier forms veto only different siblings", () => {
	const features = {
		stem: { extract: "identifierStem" as const, rule: "embedding" as const },
		identifiers: { extract: "identifiers" as const, rule: "exact" as const },
	};
	const options = { embeddingFeatures: { stem: () => 1 } };
	const separate = [
		["Block A", "Block B"],
		["Block «Α»", "Block «Β»"],
		["Block I", "Block II"],
	];
	for (const [left, right] of separate) {
		assert.equal(
			matchFeatures(left, right, features, options).match,
			false,
			`${left} vs ${right}`,
		);
	}
	const equivalent = [
		["Block I", "Block 1"],
		["Block IV", "Block 4"],
		["Block A", "Block #a"],
	];
	for (const [left, right] of equivalent) {
		assert.equal(
			matchFeatures(left, right, features, options).match,
			true,
			`${left} vs ${right}`,
		);
	}
});

test("resolveFieldRule: composite resolves every feature with mechanism defaults", () => {
	const resolved = resolveFieldRule(nameFeatures);
	assert.equal(resolved.type, "features");
	assert.equal(resolved.features?.length, 2);
	const byFeature = new Map(
		(resolved.features ?? []).map((feature) => [feature.feature, feature]),
	);
	assert.equal(byFeature.get("stem")?.threshold, 0.85); // embedding default
	assert.equal(byFeature.get("numbers")?.threshold, 1); // exact gate
	// Composite threshold is the min feature threshold (display/presence).
	assert.equal(resolved.threshold, 0.85);
});

test("deriveFromCompare features: numeric discriminator VETOES a match the stem alone would pass", () => {
	const derived = deriveFromCompare(
		{ name: nameFeatures },
		{
			// Measured qwen3-embedding-8b behaviour: numbered brothers cosine
			// 0.966–0.974 ≥ 0.85 — the plain embedding field glued them.
			embeddingFeatures: { name: { stem: () => 0.97 } },
		},
	);
	assert.equal(derived.match(item("Корпус № 1"), item("Корпус № 2")), false);
	assert.equal(derived.match(item("Корпус № 3"), item("Корпус № 2")), false);
	// Same numbers AND same stem → match.
	assert.equal(derived.match(item("Корпус № 1"), item("Корпус № 1")), true);
	// No numeric discriminators on either side → the stem decides.
	assert.equal(
		derived.match(item("Служба приёма"), item("Отдел приёма")),
		true,
	);
});

test("deriveFromCompare features: field score is the MIN of feature scores (kernel)", () => {
	const derived = deriveFromCompare(
		{ name: nameFeatures },
		{ embeddingFeatures: { name: { stem: () => 0.9 } } },
	);
	// numbers vetoed (0) → min(0.9, 0) = 0
	assert.equal(derived.kernel(item("Корпус № 1"), item("Корпус № 2")), 0);
	// both pass → min(0.9, 1) = 0.9
	assert.equal(derived.kernel(item("Корпус № 1"), item("Корпус № 1")), 0.9);
	const scores = derived.fieldScores(item("Корпус № 1"), item("Корпус № 2"));
	const entry = scores[0];
	assert.equal(entry?.type, "features");
	assert.equal(entry?.score, 0);
	assert.deepEqual(
		entry?.features?.map((feature) => [feature.feature, feature.score]),
		[
			["stem", 0.9],
			["numbers", 0],
		],
	);
});

test("deriveFromCompare features: both-missing field is n/a; one-sided missing stays applicable", () => {
	const derived = deriveFromCompare(
		{ name: nameFeatures },
		{ embeddingFeatures: { name: { stem: () => 0.9 } } },
	);
	const bothMissing = derived.fieldScores(item(undefined), item(undefined));
	assert.equal(bothMissing[0]?.notApplicable, true);
	assert.equal(derived.match(item(undefined), item(undefined)), true);
	// One-sided missing: numbers [] vs ["1"] → exact fails → veto.
	assert.equal(derived.match(item(undefined), item("Корпус № 1")), false);
});

test("deriveFromCompare features: custom extractor function escape hatch + set feature rule", () => {
	const derived = deriveFromCompare({
		name: {
			type: "features",
			features: {
				tags: {
					extract: (value: unknown) =>
						String(value ?? "")
							.split(",")
							.map((part) => part.trim()),
					rule: "set",
					threshold: 0.5,
				},
			},
		},
	});
	assert.equal(
		derived.match(item("a, b, c"), item("a, b, z")),
		true, // Jaccard {a,b,c}∩{a,b,z} = 2/4 = 0.5
	);
	assert.equal(derived.match(item("a, b, c"), item("z")), false);
});

test("prepareCompareMatcher: composite embedding feature batches EXTRACTED stems, not raw values", async () => {
	const batches: string[][] = [];
	const embedder: Embedder = async (texts) => {
		batches.push([...texts]);
		return texts.map(() => [1, 0]);
	};
	const items = [item("Корпус № 1"), item("Корпус № 2")];
	const derived = await prepareCompareMatcher(
		{ name: nameFeatures },
		embedder,
		items,
	);
	// One batch over unique extracted stems: «корпус», never the raw names.
	assert.deepEqual(batches, [["корпус"]]);
	// Stem cosine 1 ≥ 0.85 but numbers 1 ≠ 2 → veto.
	const [first, second] = items;
	assert.ok(first && second);
	assert.equal(derived.match(first, second), false);
	assert.equal(derived.match(first, first), true);
});

test("prepareCompareMatcher: composite embedding feature requires an embedder", async () => {
	await assert.rejects(
		prepareCompareMatcher({ name: nameFeatures }, undefined, [item("a")]),
		/embedder/,
	);
});

test("matchFeatures: exported reusable feature matcher (workflow-callable, same source as the field comparator)", () => {
	const spec = {
		stem: { extract: "stem" as const, rule: "embedding" as const },
		numbers: { extract: "numbers" as const, rule: "exact" as const },
	};
	const options = {
		embeddingFeatures: { stem: () => 0.97 },
		embeddingThreshold: 0.92,
	};
	const brothers = matchFeatures("Корпус № 1", "Корпус № 2", spec, options);
	assert.equal(brothers.match, false, "numbers veto at stem cosine 0.97");
	assert.equal(brothers.score, 0); // min признаковых
	assert.deepEqual(
		brothers.perFeature.map((feature) => [feature.feature, feature.score]),
		[
			["stem", 0.97],
			["numbers", 0],
		],
	);
	const paraphrase = matchFeatures(
		"Служба приёма",
		"Отдел приёма",
		spec,
		options,
	);
	assert.equal(paraphrase.match, true);
	assert.equal(paraphrase.score, 0.97);
	// Порог механизма по умолчанию (embedding 0.85), override через spec.
	const defaulted = matchFeatures(
		"Бассейн",
		"Бассейн",
		{ stem: { extract: "stem", rule: "embedding" } },
		{ embeddingFeatures: { stem: () => 0.86 } },
	);
	assert.equal(defaulted.match, true);
	assert.equal(defaulted.perFeature[0]?.threshold, 0.85);
});

test("matchFeatures: custom extractor fn and set rule work without StabilityItems", () => {
	const verdict = matchFeatures("a, b, c", "a, b, z", {
		tags: {
			extract: (value: unknown) =>
				String(value ?? "")
					.split(",")
					.map((part) => part.trim()),
			rule: "set",
			threshold: 0.5,
		},
	});
	assert.equal(verdict.match, true); // Jaccard 2/4 = 0.5
	assert.equal(verdict.perFeature[0]?.score, 0.5);
	assert.ok((verdict.perFeature[0]?.extract.length ?? 0) > 0);
});

test("computeStability: composite field drives presence through the derived matcher", () => {
	const derived = deriveFromCompare(
		{ name: nameFeatures },
		{ embeddingFeatures: { name: { stem: () => 0.97 } } },
	);
	const report = computeStability(
		[
			{
				runId: "r1",
				status: "done",
				result: { names: ["Корпус № 1", "Корпус № 2"] },
			},
			{
				runId: "r2",
				status: "done",
				result: { names: ["Корпус № 1", "Корпус № 2"] },
			},
		],
		{
			items: (result) =>
				(result as { names: string[] }).names.map((name) => ({ name })),
			fields: { name: nameFeatures },
			derived,
		},
	);
	// Братья НЕ склеиваются: две сущности, обе stable.
	assert.equal(report.itemsTotal, 2);
	assert.equal(report.stableCount, 2);
	assert.equal(report.passAtM, 1);
	assert.equal(report.fieldPresence?.[0]?.rate, 1);
});

test("resolveCompareRules: backward-compatible forms preserved; threshold override on composite is rejected", () => {
	const resolved = resolveCompareRules({
		fields: {
			gate: "exact",
			rule: { type: "embedding", threshold: 0.9 },
			composite: nameFeatures,
		},
		compare: { rule: { threshold: 0.95 } },
	});
	assert.equal(resolved?.gate, "exact");
	assert.deepEqual(resolved?.rule, { type: "embedding", threshold: 0.95 });
	// Composite declaration is carried through unchanged.
	assert.equal(resolved?.composite, nameFeatures);
	assert.throws(
		() =>
			resolveCompareRules({
				fields: { composite: nameFeatures },
				compare: { composite: { threshold: 0.7 } },
			}),
		/per feature/,
	);
});

test("stabilitySpecDiagnostics: composite declarations are validated", () => {
	const ok = stabilitySpecDiagnostics({ fields: { name: nameFeatures } });
	assert.deepEqual(ok.issues, []);
	const empty = stabilitySpecDiagnostics({
		fields: { name: { type: "features", features: {} } },
	});
	assert.equal(empty.issues.length, 1);
	assert.match(empty.issues[0] ?? "", /features/);
	const badExtractor = stabilitySpecDiagnostics({
		fields: {
			name: {
				type: "features",
				features: {
					// Невалидная ссылка на extractor (runtime-уровень: validate
					// ловит то, что типы отсекают).
					stem: { extract: "magic", rule: "embedding" },
				},
			} as unknown as import("./stability").FieldComparison,
		},
	});
	assert.equal(badExtractor.issues.length, 1);
	assert.match(badExtractor.issues[0] ?? "", /unknown extractor/);
	const customExtractorOk = stabilitySpecDiagnostics({
		fields: {
			name: {
				type: "features",
				features: {
					mine: { extract: (value: unknown) => value, rule: "exact" },
				},
			},
		},
	});
	assert.deepEqual(customExtractorOk.issues, []);
});
