import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	aliasField,
	bindMatcher,
	buildMergeResult,
	by,
	embeddingMatcher,
	exactMatcher,
	factoryProvenance,
	hasDeferredMatcher,
	identifierSafeEmbeddingMatcher,
	identifierStemExtractor,
	identifiersExtractor,
	mergeItems,
	surfaceFormsOf,
	withNullish,
} from "./index";

const semanticEmbedder = async (texts: string[]): Promise<number[][]> =>
	texts.map((text) => {
		const lower = text.toLowerCase();
		if (lower.includes("ванна") || lower.includes("гидромассаж")) {
			return [1, 0, 0];
		}
		if (lower.includes("room") || lower.includes("view")) {
			return [0, 1, 0];
		}
		if (
			lower.includes("корпус") ||
			lower.includes("блок") ||
			lower.includes("bldg")
		) {
			return [0, 0, 1];
		}
		return [0.5, 0.5, 0];
	});

describe("v0.1.1 matching fixes & primitives", () => {
	test("H2: single-letter prepositions, articles, and CJK ideographs are never misclassified as letter: designators", () => {
		const ids = identifiersExtractor();
		const stem = identifierStemExtractor();

		// Prepositions & articles in Russian and English:
		assert.deepEqual(ids("Ванна с гидромассажем"), []);
		assert.equal(stem("Ванна с гидромассажем"), "ванна с гидромассажем");
		assert.deepEqual(ids("Гидромассажная ванна"), []);
		assert.equal(stem("Гидромассажная ванна"), "гидромассажная ванна");

		assert.deepEqual(ids("Room with a view"), []);
		assert.equal(stem("Room with a view"), "room with a view");
		assert.deepEqual(ids("View room"), []);
		assert.equal(stem("View room"), "view room");

		// Sentence-initial uppercase prepositions/articles:
		assert.deepEqual(ids("А также открытый бассейн"), []);
		assert.deepEqual(ids("В главном здании"), []);
		assert.deepEqual(ids("A room by the sea"), []);

		// ALL-CAPS headings with interior prepositions/articles:
		assert.deepEqual(ids("ВАННА С ГИДРОМАССАЖЕМ"), []);
		assert.deepEqual(ids("ROOM WITH A VIEW"), []);

		// Preposition following a number with whitespace:
		assert.deepEqual(ids("Комната 2 с балконом"), ["2"]);
		assert.equal(stem("Комната 2 с балконом"), "комната с балконом");

		// Prefix hyphen words ("e-mail", "x-ray"):
		assert.deepEqual(ids("e-mail и wi-fi"), []);
		assert.deepEqual(ids("x-ray cabinet"), []);

		// CJK (Han, Hiragana, Katakana, Hangul) single characters:
		assert.deepEqual(ids("温泉 水 プール"), []);
		assert.deepEqual(ids("「水」 棟"), []);
		assert.deepEqual(ids("가 나 다"), []);
		assert.deepEqual(ids("あ い う"), []);

		// Genuine structural designator contexts:
		assert.deepEqual(ids("Корпус 1А"), ["1а"]);
		assert.deepEqual(ids("№ 2Б"), ["2б"]);
		assert.deepEqual(ids("Building 3B"), ["3b"]);
		assert.deepEqual(ids("Корпус № А"), ["letter:а"]);
		assert.deepEqual(ids("Zone # B"), ["letter:b"]);
		assert.deepEqual(ids("корпус «А»"), ["letter:а"]);
		assert.deepEqual(ids("Zone 'B'"), ["letter:b"]);
		assert.deepEqual(ids("блок-А"), ["letter:а"]);
		assert.deepEqual(ids("Корпус А"), ["letter:а"]);
		assert.deepEqual(ids("Корпус Б"), ["letter:б"]);
		assert.deepEqual(ids("КОРПУС А"), ["letter:а"]);

		// Universal cased Unicode scripts (e.g. Greek single-letter designators):
		assert.deepEqual(ids("Κτίριο Α"), ["letter:α"]);
		assert.deepEqual(ids("Κτίριο Β"), ["letter:β"]);
		assert.equal(stem("Κτίριο Α"), "κτίριο");
		assert.deepEqual(ids("Α αίθουσα"), []);

		// numbersOnly option:
		const numOnlyIds = identifiersExtractor({ numbersOnly: true });
		const numOnlyStem = identifierStemExtractor({ numbersOnly: true });
		assert.deepEqual(numOnlyIds("Корпус А IV 2Б"), ["2б"]);
		assert.equal(numOnlyStem("Корпус А IV 2Б"), "корпус а iv");
	});

	test("C3: byFieldStats skips notApplicable pairs instead of diluting meanScore with 1.0", async () => {
		const items = [
			{ name: "Pool", group: null },
			{ name: "Pool", group: "main" },
			{ name: "Pool", group: "annex" },
		];
		const result = await mergeItems(items, {
			fields: {
				name: { select: (x) => x.name, matcher: exactMatcher() },
				group: {
					select: (x) => x.group,
					matcher: withNullish("skip", exactMatcher()),
				},
			},
		});
		// Pairs (0,1) and (0,2) have group=null -> notApplicable; only pair (1,2) ("main" vs "annex") is applicable (score 0).
		assert.deepEqual(result.stats.byField.group, {
			comparisonCount: 1,
			matchCount: 0,
			meanScore: 0,
			minScore: 0,
			maxScore: 0,
		});
	});

	test("H2: mergeItems and buildMergeResult support configurable groupIdPrefix while keeping default group-0", async () => {
		const defaultRes = await mergeItems(["a", "a"], {
			fields: { v: exactMatcher() },
		});
		assert.equal(defaultRes.matched[0]?.groupId, "group-0");

		const customRes = await mergeItems(["a", "a"], {
			fields: { v: exactMatcher() },
			groupIdPrefix: "cluster",
		});
		assert.equal(customRes.matched[0]?.groupId, "cluster-0");

		const built = buildMergeResult(
			defaultRes.items,
			defaultRes.comparisons,
			"connected",
			["v"],
			{ groupIdPrefix: "component" },
		);
		assert.equal(built.matched[0]?.groupId, "component-0");
	});

	test("H3: withNullish unwraps nested by/withNullish thresholds and exposes threshold on its descriptor", () => {
		const wrapped = withNullish(
			"skip",
			by(
				(item: { name: string }) => item.name,
				embeddingMatcher<string>({ threshold: 0.8 }),
			),
		);
		const desc = factoryProvenance(wrapped);
		assert.equal(desc?.factory, "withNullish");
		assert.equal(desc?.options.nullish, "skip");
		assert.equal(desc?.options.threshold, 0.8);

		const nullResult = wrapped.compare(
			null as unknown as { name: string },
			{ name: "Pool" },
			{ prepared: undefined, values: [] },
		);
		assert.deepEqual(nullResult, {
			score: 1,
			threshold: 0.8,
			passed: true,
			notApplicable: true,
		});
	});

	test("Part B.1: identifierSafeEmbeddingMatcher, surfaceFormsOf, and aliasField", async () => {
		// surfaceFormsOf:
		assert.deepEqual(
			surfaceFormsOf("  Main Pool  ", [
				"main pool",
				"MAIN POOL",
				" Indoor Pool ",
				"",
				"   ",
				null,
				undefined,
			]),
			["Main Pool", "Indoor Pool"],
		);
		assert.deepEqual(surfaceFormsOf(null, ["  Sauna ", "sauna"]), ["Sauna"]);
		assert.deepEqual(surfaceFormsOf("   ", []), []);

		// identifierSafeEmbeddingMatcher matches paraphrases with single-letter prepositions,
		// while vetoing distinct building letters/numbers:
		const idSafe = identifierSafeEmbeddingMatcher({ threshold: 0.8 });
		assert.equal(hasDeferredMatcher(idSafe), true);
		const bound = bindMatcher(idSafe, { embedder: semanticEmbedder });
		const values = [
			"Ванна с гидромассажем",
			"Гидромассажная ванна",
			"Корпус А",
			"Корпус Б",
		];
		const prepared = await bound.prepare?.(values);
		assert.equal(
			bound.compare("Ванна с гидромассажем", "Гидромассажная ванна", {
				prepared,
				values,
			}).passed,
			true,
		);
		assert.equal(
			bound.compare("Корпус А", "Корпус Б", { prepared, values }).passed,
			false,
		);

		// aliasField matches across aliases while preserving per-pair identifier veto:
		interface ServiceItem extends Record<string, unknown> {
			name: string;
			aliases?: string[];
		}
		const items: ServiceItem[] = [
			{ name: "Гидромассажная ванна", aliases: ["Джакузи"] },
			{ name: "Гидромассаж", aliases: ["Ванна с гидромассажем"] },
			{ name: "Корпус 1", aliases: ["Блок А"] },
			{ name: "Корпус 2", aliases: ["Блок Б"] },
		];
		const merged = await mergeItems(
			items,
			{
				fields: {
					name: aliasField<ServiceItem>({
						primary: (item) => item.name,
						aliases: (item) => item.aliases,
					}),
				},
			},
			{ embedder: semanticEmbedder },
		);
		assert.equal(merged.matched.length, 1);
		assert.deepEqual(
			merged.matched[0]?.items.map((x) => x.name),
			["Гидромассажная ванна", "Гидромассаж"],
		);
		assert.equal(merged.unmatched.length, 2);
	});
});
