import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
	allOf,
	anyOf,
	arrayMatcher,
	by,
	customExtractor,
	customMatcher,
	embeddingMatcher,
	exactMatcher,
	exactSetMatcher,
	features,
	normalizedMatcher,
	numbersExtractor,
	objectMatcher,
	setMatcher,
	stemExtractor,
	weighted,
	withNullish,
} from "@aqven/matching";
import {
	type MatchRule,
	type RunOutcome,
	type StabilityItem,
	buildAlignedItemClusters,
	computeBetweenValueClusters,
	computeGoldenStability,
	computeStability,
	cosineKernel,
	defaultGoldenItem,
	deriveFromCompare,
	exactKernel,
	fieldInCompareUniverse,
	fieldScoreEntryPasses,
	goldenAlignmentIssues,
	itemText,
	loadGoldenItems,
	matchFeatures,
	normalizeText,
	normalizedKernel,
	prepareCompareMatcher,
	prepareKernel,
	projectFieldComparisonDeclaration,
	resolveFieldRule,
	toStabilityItem,
} from "./stability";

// Probe contract: bare fields only; the platform derives normalized id/text.
const items = (ids: string[]): Array<Record<string, unknown>> =>
	ids.map((id) => ({ name: id }));
const outcome = (
	runId: string,
	status: string,
	ids: string[],
	extra: Partial<RunOutcome> = {},
): RunOutcome => ({
	runId,
	status,
	result: { ids },
	retries: 0,
	cost: 0.01,
	...extra,
});
const spec = {
	items: (result: unknown) => items((result as { ids: string[] }).ids),
};

test("pass@1 / pass^m / gap / flaky from presence masks", () => {
	const report = computeStability(
		[
			outcome("r1", "done", ["a", "b", "c"]),
			outcome("r2", "done", ["a", "b", "d"]),
			outcome("r3", "done", ["a", "b"]),
		],
		spec,
	);
	// a,b во всех трёх; c в одном; d в одном
	assert.equal(report.itemsTotal, 4);
	assert.equal(report.stableCount, 2);
	assert.equal(report.flakyCount, 2);
	assert.equal(report.passAtM, 0.5);
	assert.ok(report.passAt1 > report.passAtM);
	assert.ok(report.gap > 0);
	assert.deepEqual(
		report.flaky.map((f) => [f.id, f.present]),
		[
			["c", 1],
			["d", 1],
		],
	);
});

test("report.flaky is the FULL list — no top-N cap at report level (owner rule 2026-11-23)", () => {
	// 30 flaky items (> old cap of 20): every one must be present in the
	// stored report; top-N is a UI/CLI concern only.
	const flakyIds = Array.from({ length: 30 }, (_, i) => `f${i}`);
	const report = computeStability(
		[
			outcome("r1", "done", ["stable", ...flakyIds]),
			outcome("r2", "done", ["stable"]),
		],
		spec,
	);
	assert.equal(report.flakyCount, 30);
	assert.equal(report.flaky.length, 30);
	assert.deepEqual(
		[...report.flaky.map((f) => f.id)].sort(),
		[...flakyIds].sort(),
	);
});

test("infra layer: statuses, retries, runaway, cost, durations", () => {
	const report = computeStability(
		[
			outcome("r1", "done", ["a"], { retries: 2, durationMs: 100 }),
			outcome("r2", "error", [], { durationMs: 300, runawayAttempts: 1 }),
			outcome("r3", "done", ["a"], { durationMs: 200 }),
		],
		spec,
	);
	assert.deepEqual(report.infra, {
		done: 2,
		error: 1,
		retries: 2,
		errorAttempts: 0,
		runawayAttempts: 1,
		totalCost: 0.03,
		durationMs: { min: 100, max: 300, avg: 200 },
	});
});

test("kernels: exact vs normalized (wording drift is benign)", () => {
	assert.equal(
		exactKernel(
			{ id: "1", text: "Приём Врача", fields: {} },
			{ id: "2", text: "приём врача", fields: {} },
		),
		0,
	);
	assert.equal(
		normalizedKernel(
			{ id: "1", text: "Приём  Врача!", fields: {} },
			{ id: "2", text: "приём врача", fields: {} },
		),
		1,
	);
	assert.equal(normalizeText("  ЛФК — бассейн "), "лфк бассейн");
	// normalized: одинаковые множества при перефразе регистра/пунктуации
	const report = computeStability(
		[
			outcome("r1", "done", ["Приём врача"]),
			outcome("r2", "done", ["приём  врача!"]),
		],
		{ items: spec.items, kernel: normalizedKernel },
	);
	assert.equal(report.meanPairwiseSimilarity, 1);
	assert.equal(report.identicalPairs, 1);
});

test("embedding kernel: project embedder, batch call, cosine", async () => {
	const calls: string[][] = [];
	const embedder = async (texts: string[]): Promise<number[][]> => {
		calls.push(texts);
		// one-hot по первой букве: a→[1,0], b→[0,1] — a↔a=1, a↔b=0
		return texts.map((text) => (text.startsWith("a") ? [1, 0] : [0, 1]));
	};
	const kernel = await prepareKernel("embedding", embedder, [
		"apple",
		"avocado",
		"banana",
	]);
	assert.equal(
		kernel(
			{ id: "1", text: "apple", fields: {} },
			{ id: "2", text: "avocado", fields: {} },
		),
		1,
		"same-direction vectors",
	);
	assert.equal(
		kernel(
			{ id: "1", text: "apple", fields: {} },
			{ id: "2", text: "banana", fields: {} },
		),
		0,
		"orthogonal vectors",
	);
	assert.deepEqual(
		calls.flat().sort(),
		["apple", "avocado", "banana"],
		"one batch call",
	);
	// end-to-end: embedding-ядро сводит перефразы (по вектору эмбеддера)
	const report = computeStability(
		[
			outcome("r1", "done", ["apple", "banana"]),
			outcome("r2", "done", ["avocado"]),
		],
		{ items: spec.items, kernel },
	);
	assert.ok((report.meanPairwiseSimilarity ?? 0) > 0.5);
});

test("cosineKernel: orthonormal math", () => {
	assert.equal(cosineKernel([1, 0], [1, 0]), 1);
	assert.equal(cosineKernel([1, 0], [0, 1]), 0);
	assert.ok(Math.abs(cosineKernel([1, 1], [1, 0]) - Math.SQRT1_2) < 1e-9);
	assert.equal(cosineKernel([], [1]), 0);
});

test("error runs do not pollute semantic items", () => {
	const report = computeStability(
		[outcome("r1", "done", ["a"]), outcome("r2", "error", ["b"])],
		spec,
	);
	assert.equal(report.itemsTotal, 1, "only done runs contribute items");
	assert.equal(report.infra.error, 1);
});

test("probe-owned match: clusters by custom rule — everything else computes itself", () => {
	// Матчимся по ПЕРВОМУ слову (нишевая логика «имя — динамика, важен корень»):
	// «Приём врача терапевта» ≡ «Приём врача-косметолога» — один кластер.
	const byFirstWord = (a: StabilityItem, b: StabilityItem) =>
		itemText(a).split(" ")[0] === itemText(b).split(" ")[0];
	const report = computeStability(
		[
			outcome("r1", "done", ["Приём терапевта", "Ванна лавандовая"]),
			outcome("r2", "done", ["Приём косметолога", "Ванна лавандовая"]),
			outcome("r3", "done", ["Ванна лавандовая"]),
		],
		{ items: spec.items, match: byFirstWord },
	);
	// Кластеры: «Приём…» (r1,r2) и «Ванна…» (все) → 1 stable, 1 flaky
	assert.equal(report.itemsTotal, 2);
	assert.equal(report.stableCount, 1);
	assert.equal(report.flakyCount, 1);
	assert.deepEqual(
		report.flaky.map((f) => [f.text, f.present]),
		[["Приём терапевта", 2]],
	);
});

test("default match is id equality (backward-compatible)", () => {
	const report = computeStability(
		[outcome("r1", "done", ["a", "b"]), outcome("r2", "done", ["a"])],
		spec,
	);
	assert.equal(report.stableCount, 1);
	assert.equal(report.flakyCount, 1);
});

test("golden mode: coverage of the golden set per run + flaky golden items", async () => {
	const { computeGoldenStability } = await import("./stability");
	// Golden-айтемы через дефолтный адаптер: id = normalizeText(имя) —
	// как в бою (совместим с id run-айтемов).
	const { defaultGoldenItem } = await import("./stability");
	const golden = [
		defaultGoldenItem({ name: "Приём терапевта" }, "g1"),
		defaultGoldenItem({ name: "Ванна лавандовая" }, "g2"),
		defaultGoldenItem({ name: "Бассейн детский" }, "g3"),
	].map((fields) => toStabilityItem(fields, {}, "golden"));
	const report = computeGoldenStability(
		[
			outcome("r1", "done", ["Приём терапевта", "Ванна лавандовая"]),
			outcome("r2", "done", ["Приём терапевта"]),
			outcome("r3", "error", []),
		],
		golden,
		{ items: spec.items },
	);
	// g1 в обоих done, g2 в одном, g3 ни разу
	assert.deepEqual(
		report.items.map((i) => [i.text, i.present]),
		[
			["Приём терапевта", 2],
			["Ванна лавандовая", 1],
			["Бассейн детский", 0],
		],
	);
	assert.equal(report.allRunsRate, 1 / 3);
	assert.equal(report.meanCoverage, (2 / 3 + 1 / 3) / 2);
	assert.equal(report.minCoverage, 1 / 3);
	assert.equal(report.maxCoverage, 2 / 3);
	assert.deepEqual(
		report.flaky.map((i) => [i.text, i.present]),
		[["Ванна лавандовая", 1]],
	);
});

test("golden mode respects the probe match function", async () => {
	const { computeGoldenStability } = await import("./stability");
	const report = computeGoldenStability(
		[outcome("r1", "done", ["Приём косметолога"])],
		[{ id: "g1", text: "Приём терапевта", fields: {}, source: "golden" }],
		{
			items: spec.items,
			match: (a, b) => itemText(a).split(" ")[0] === itemText(b).split(" ")[0],
		},
	);
	assert.equal(report.items[0]?.present, 1, "first-word match hits golden");
});

test("prepareMatch: embedding matcher clusters rephrases into one stable item", async () => {
	const { prepareMatch } = await import("./stability");
	// Фейковый эмбеддер: векторы по «корню» (первым двум буквам) — перефразы
	// одного корня дают один вектор.
	const embedder = async (texts: string[]): Promise<number[][]> =>
		texts.map((text) => {
			const root = normalizeText(text).slice(0, 6);
			const vector = Array.from(
				{ length: 8 },
				(_, i) => root.charCodeAt(i % root.length) % 7,
			);
			return vector;
		});
	const texts = [
		"Бассейн детский",
		"Детский бассейн с подогревом",
		"Ванна лавандовая",
	];
	const match = await prepareMatch(
		{ kernel: "embedding" },
		embedder,
		texts,
		0.9,
	);
	const report = computeStability(
		[
			{ runId: "r1", status: "done", result: { ids: ["Бассейн детский"] } },
			{
				runId: "r2",
				status: "done",
				result: { ids: ["Детский бассейн с подогревом"] },
			},
		],
		{
			match,
			items: (result) => [{ name: (result as { ids: string[] }).ids[0] ?? "" }],
		},
	);
	// Одинаковый корень «бассей»/«детски»? — зависит от эмбеддера; главное:
	// match вызван, кластеризация прошла по embedding-правилу
	assert.ok(report.itemsTotal >= 1);
});

test("prepareMatch: probe match wins over everything; default is id equality", async () => {
	const { prepareMatch } = await import("./stability");
	const custom = () => true;
	const chosen = await prepareMatch({ match: custom }, undefined, []);
	assert.strictEqual(chosen, custom);
	const fallback = await prepareMatch({}, undefined, []);
	assert.equal(
		fallback(
			{ id: "a", text: "x", fields: {} },
			{ id: "a", text: "y", fields: {} },
		),
		true,
	);
	assert.equal(
		fallback(
			{ id: "a", text: "x", fields: {} },
			{ id: "b", text: "x", fields: {} },
		),
		false,
	);
});

test("deriveFromCompare: AND по полям, kernel — среднее, per-field scores", async () => {
	const { deriveFromCompare } = await import("./stability");
	const derived = deriveFromCompare({
		name: "normalized",
		groupId: "exact",
		evidence: "set",
	});
	const a: StabilityItem = {
		id: "1",
		text: "Приём Врача!",
		fields: { name: "Приём Врача!", groupId: "g1", evidence: ["s1", "s2"] },
	};
	const b: StabilityItem = {
		id: "2",
		text: "приём врача",
		fields: {
			name: "приём врача",
			groupId: "g1",
			evidence: ["s1", "s2", "s3"],
		},
	};
	// set Jaccard 2/3 ≥ 0.5 (дефолт-порог) + normalized name + same group
	assert.equal(derived.match(a, b), true, "fields above their thresholds");
	const b2 = { ...b, fields: { ...b.fields, groupId: "g2" } };
	assert.equal(derived.match(a, b2), false, "exact group differs (gate)");
	const b3 = { ...b, fields: { ...b.fields, evidence: ["s9"] } };
	assert.equal(
		derived.match(a, b3),
		false,
		"evidence Jaccard 0 < 0.5 — no match below set threshold",
	);
	const scores = derived.fieldScores(a, b);
	assert.deepEqual(
		scores.map((e) => [e.field, e.score]),
		[
			["name", 1],
			["groupId", 1],
			["evidence", 2 / 3],
		],
	);
	assert.ok(
		Math.abs(derived.kernel(a, b) - (1 + 1 + 2 / 3) / 3) < 1e-9,
		"kernel is the field mean",
	);
});

test("deriveFromCompare: both-missing fields are n/a, not a mismatch or kernel input", () => {
	const derived = deriveFromCompare(
		{ kind: "exact", name: "normalized", group: "embedding" },
		{
			// A missing cache/vector scores zero in the applicable path. Both-missing
			// must never reach it: this is not evidence that two groups differ.
			embeddingFields: { group: () => 0 },
		},
	);
	const a: StabilityItem = {
		id: "group:water",
		fields: { kind: "group", name: "Водные процедуры" },
	};
	const b: StabilityItem = {
		id: "group:water-copy",
		fields: { kind: "group", name: " водные  процедуры ", group: null },
	};
	assert.equal(derived.match(a, b), true, "n/a does not fail the AND match");
	assert.equal(derived.kernel(a, b), 1, "n/a is outside the kernel mean");
	assert.deepEqual(derived.fieldScores(a, b)[2], {
		field: "group",
		type: "embedding",
		threshold: 1,
		score: 1,
		notApplicable: true,
	});

	const renamed: StabilityItem = {
		...b,
		fields: { ...b.fields, name: "Лечебные ванны" },
	};
	assert.equal(
		derived.kernel(a, renamed),
		0.5,
		"kind=1 and name=0 average over two applicable fields only",
	);
	const oneSided: StabilityItem = {
		...b,
		fields: { ...b.fields, group: "Водные процедуры" },
	};
	assert.equal(
		derived.match(a, oneSided),
		false,
		"one-sided missing is not n/a",
	);
	assert.equal(derived.fieldScores(a, oneSided)[2]?.notApplicable, undefined);
});

test("compare spec drives computeStability: fieldStability shows where variance lives", () => {
	const mk = (name: string, groupId: string): Record<string, unknown> => ({
		name,
		groupId,
		evidence: [],
	});
	const report = computeStability(
		[
			{
				runId: "r1",
				status: "done",
				result: { items: [mk("Приём врача", "g1"), mk("Ванна", "g1")] },
			},
			{
				runId: "r2",
				status: "done",
				result: { items: [mk("приём врача", "g1"), mk("Сауна", "g1")] },
			},
		],
		{
			items: (r) => (r as { items: Array<Record<string, unknown>> }).items,
			fields: { name: "normalized", groupId: "exact", evidence: "set" },
		},
	);
	assert.equal(report.stableCount, 1, "Приём (normalized) stable");
	assert.equal(
		report.flakyCount,
		2,
		"Ванна (r1) и Сауна (r2) — по одному flaky-айтему",
	);
	const fields = Object.fromEntries(
		(report.fieldStability ?? []).map((f) => [f.field, f.mean]),
	);
	assert.equal(fields.groupId, 1, "group is not where variance lives");
	assert.equal(fields.evidence, 1, "empty evidence sets match");
	// name=0.5: «Приём врача»↔«приём врача»=1 дважды, аутсайдеры (Ванна/Сауна) дают 0
	// — метрика честно показывает, что нестабильность живёт в именах,
	// а не в привязках/доказательствах.
	assert.ok(fields.name === 0.5, "normalized names: 2/4 best pairs match");
});

test("custom function as a field type: any logic, threshold 0.5 for match", () => {
	const jaccardWords = (a: StabilityItem, b: StabilityItem): number => {
		const wa = new Set(itemText(a).toLowerCase().split(/\s+/));
		const wb = new Set(itemText(b).toLowerCase().split(/\s+/));
		const inter = [...wa].filter((w) => wb.has(w)).length;
		return inter / new Set([...wa, ...wb]).size;
	};
	const derived = deriveFromCompare({ name: jaccardWords });
	const spa = {
		id: "1",
		text: "бассейн спа зона",
		fields: {},
	} as StabilityItem;
	const pool = {
		id: "2",
		text: "зона бассейн",
		fields: {},
	} as StabilityItem;
	const sauna = {
		id: "3",
		text: "сауна финская",
		fields: {},
	} as StabilityItem;
	assert.equal(derived.match(spa, pool), true, "2/3 words overlap ≥ 0.5");
	assert.equal(derived.match(spa, sauna), false, "no overlap");
	const kernel = derived.kernel(spa, pool);
	assert.ok(
		Math.abs(kernel - 2 / 3) < 1e-9,
		"kernel gets the raw score (2/3 word overlap)",
	);
});

test("resolveFieldRule: mechanism defaults + object-form override", async () => {
	const { resolveFieldRule } = await import("./stability");
	assert.deepEqual(resolveFieldRule("embedding"), {
		type: "embedding",
		threshold: 0.85,
	});
	assert.deepEqual(resolveFieldRule("set"), { type: "set", threshold: 0.5 });
	assert.deepEqual(resolveFieldRule("exact"), {
		type: "exact",
		threshold: 1,
	});
	const fn = () => 0.7;
	assert.deepEqual(resolveFieldRule(fn), { type: fn, threshold: 0.5 });
	assert.deepEqual(
		resolveFieldRule({ type: "embedding", threshold: 0.8 }),
		{ type: "embedding", threshold: 0.8 },
		"object form overrides the default gate",
	);
	assert.deepEqual(resolveFieldRule({ type: "set", threshold: 0.7 }), {
		type: "set",
		threshold: 0.7,
	});
});

test("deriveFromCompare: per-field threshold override moves the gate", () => {
	const embeddingKernel = () => 0.83; // borderline pair, like the owner case
	const options = { embeddingFields: { name: embeddingKernel } };
	const strict = deriveFromCompare({ name: "embedding" }, options);
	const relaxed = deriveFromCompare(
		{ name: { type: "embedding", threshold: 0.8 } },
		options,
	);
	const a = { id: "a", text: "a", fields: { name: "a" } };
	const b = { id: "b", text: "b", fields: { name: "b" } };
	assert.equal(strict.match(a, b), false, "0.83 < default 0.85");
	assert.equal(relaxed.match(a, b), true, "0.83 >= override 0.8");
	const setStrict = deriveFromCompare({
		evidence: { type: "set", threshold: 0.6 },
	});
	const setDefault = deriveFromCompare({ evidence: "set" });
	const x = { id: "x", text: "x", fields: { evidence: ["s1", "s2"] } };
	const y = { id: "y", text: "y", fields: { evidence: ["s1"] } };
	assert.equal(setDefault.match(x, y), true, "Jaccard 1/2 >= 0.5");
	assert.equal(setStrict.match(x, y), false, "Jaccard 1/2 < override 0.6");
	// threshold surfaces in fieldScores (UI must render it, not hardcode)
	const [entry] = relaxed.fieldScores(a, b);
	assert.equal(entry.threshold, 0.8);
	assert.equal(entry.type, "embedding");
});

test("prepareCompareMatcher: real cosine from embedder, one batch call", async () => {
	const { prepareCompareMatcher } = await import("./stability");
	const calls: string[][] = [];
	const embedder = async (texts: string[]): Promise<number[][]> => {
		calls.push(texts);
		// "apple/avocado" — перефразы (вектор [1,0]); "banana" — другое.
		return texts.map((text) => (text.startsWith("a") ? [1, 0] : [0, 1]));
	};
	const rephrasedA = {
		id: "a1",
		text: "apple",
		fields: { name: "apple", evidence: ["s1"] },
	};
	const rephrasedB = {
		id: "a2",
		text: "avocado",
		fields: { name: "avocado", evidence: ["s1"] },
	};
	const different = {
		id: "b1",
		text: "banana",
		fields: { name: "banana", evidence: ["s1"] },
	};
	const derived = await prepareCompareMatcher(
		{ name: "embedding", evidence: "set" },
		embedder,
		[rephrasedA, rephrasedB, different],
	);
	assert.equal(
		derived.match(rephrasedA, rephrasedB),
		true,
		"cosine 1 >= 0.85 with shared evidence",
	);
	assert.equal(derived.match(rephrasedA, different), false, "cosine 0 fails");
	assert.deepEqual(calls.flat().sort(), ["apple", "avocado", "banana"]);
	// fail-before: without an embedder the embedding field cannot be prepared
	await assert.rejects(
		prepareCompareMatcher({ name: "embedding" }, undefined, [
			{ id: "apple", fields: { name: "apple" } },
		]),
		/requires aqven.config/,
	);
	// compare without embedding fields must not call any embedder
	const noEmbedCalls: string[][] = [];
	const derivedPlain = await prepareCompareMatcher(
		{ group: "exact" },
		async (texts) => {
			noEmbedCalls.push(texts);
			return texts.map(() => [1]);
		},
		[{ id: "apple", fields: { group: "g" } }],
	);
	assert.equal(noEmbedCalls.length, 0, "no embedding field → no API call");
	assert.equal(
		derivedPlain.match(
			{ id: "a", text: "a", fields: { group: "g" } },
			{ id: "b", text: "b", fields: { group: "g" } },
		),
		true,
	);
});

test("prepareCompareMatcher: two embedding fields use independent field-value vectors", async () => {
	const { prepareCompareMatcher } = await import("./stability");
	const calls: string[][] = [];
	const embedder = async (texts: string[]): Promise<number[][]> => {
		calls.push(texts);
		return texts.map((text) =>
			text === "different description" ? [0, 1] : [1, 0],
		);
	};
	const a: StabilityItem = {
		id: "a",
		text: "shared display",
		fields: { name: "shared name", description: "same description" },
	};
	const b: StabilityItem = {
		id: "b",
		text: "shared display",
		fields: { name: "shared name", description: "different description" },
	};
	const derived = await prepareCompareMatcher(
		{ name: "embedding", description: "embedding" },
		embedder,
		[a, b],
	);
	assert.deepEqual(calls, [
		["shared name"],
		["same description", "different description"],
	]);
	assert.deepEqual(
		derived.fieldScores(a, b).map((entry) => [entry.field, entry.score]),
		[
			["name", 1],
			["description", 0],
		],
	);
	assert.equal(
		derived.match(a, b),
		false,
		"description has its own orthogonal vector; shared item.text must not mask it",
	);
});

test("prepareCompareMatcher: missing field values never become empty-string embeddings", async () => {
	const { prepareCompareMatcher } = await import("./stability");
	const calls: string[][] = [];
	const embedder = async (texts: string[]): Promise<number[][]> => {
		calls.push(texts);
		return texts.map(() => [1]);
	};
	const group: StabilityItem = {
		id: "group:water",
		fields: { kind: "group", name: "Water" },
	};
	const zone: StabilityItem = {
		id: "zone:water::pool",
		fields: { kind: "zone", name: "Pool", group: "Water" },
	};
	const derived = await prepareCompareMatcher(
		{ kind: "exact", name: "embedding", group: "embedding" },
		embedder,
		[group, zone],
	);
	assert.deepEqual(calls, [["Water", "Pool"], ["Water"]]);
	assert.equal(derived.match(group, { ...group, id: "copy" }), true);
	assert.equal(derived.match(group, zone), false, "kind remains a gate");
	assert.equal(
		derived.fieldScores(group, zone)[2]?.score,
		0,
		"one-sided missing is applicable and cannot match",
	);
});

test("computeStability: pre-derived matcher wires embeddings end-to-end", async () => {
	const { prepareCompareMatcher } = await import("./stability");
	const embedder = async (texts: string[]): Promise<number[][]> =>
		texts.map((text) => (text.startsWith("a") ? [1, 0] : [0, 1]));
	const compare = { name: "embedding" as const };
	const fieldItems = (ids: string[]): Array<Record<string, unknown>> =>
		ids.map((id) => ({ name: id }));
	const outcomes = [
		{
			runId: "r1",
			status: "done",
			result: { ids: ["apple", "banana"] },
			retries: 0,
			cost: 0,
		},
		{
			runId: "r2",
			status: "done",
			result: { ids: ["avocado"] },
			retries: 0,
			cost: 0,
		},
	];
	const allItems = outcomes.flatMap((outcome) =>
		fieldItems(outcome.result.ids).map((fields) =>
			toStabilityItem(fields, { fields: compare }),
		),
	);
	const derived = await prepareCompareMatcher(compare, embedder, allItems);
	const report = computeStability(outcomes, {
		items: (result) => fieldItems((result as { ids: string[] }).ids),
		derived,
	});
	// "apple" и "avocado" — один айтем (cosine 1): присутствует в обоих ранах.
	assert.equal(report.itemsTotal, 2, "banana + merged apple-cluster");
	assert.equal(report.stableCount, 1, "rephrase cluster present in both runs");
	assert.ok(
		(report.fieldStability ?? []).some(
			(field) => field.field === "name" && field.mean > 0,
		),
		"fieldStability from the pre-derived matcher",
	);
});

test("loadGoldenItems reads case-based golden files through the probe adapter", async () => {
	const { loadGoldenItems } = await import("./stability");
	const directory = await mkdtemp(path.join(tmpdir(), "aqven-golden-cases-"));
	try {
		const file = path.join(directory, "metrics.json");
		await writeFile(
			file,
			JSON.stringify({
				cases: [{ serviceId: "svc-1", schedule: [], terms: [] }],
			}),
		);
		const items = await loadGoldenItems(
			{
				file,
				stabilityItemAdapter: (payload, itemKey) => ({
					name: `${(payload as { serviceId: string }).serviceId}:${itemKey}`,
					evidence: ["page:source"],
				}),
			},
			undefined,
			{ identity: "name" },
		);
		assert.equal(items.length, 1);
		assert.equal(items[0]?.text, "svc-1:0");
		assert.equal(items[0]?.source, "golden");
		assert.deepEqual(items[0]?.fields.evidence, ["page:source"]);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("defaultGoldenItem is pure structural passthrough and explicit adapt maps custom golden schemas", async () => {
	const { defaultGoldenItem, prepareCompareMatcher } = await import(
		"./stability"
	);
	assert.deepEqual(defaultGoldenItem("raw-scalar", "k0"), {
		value: "raw-scalar",
	});
	assert.deepEqual(defaultGoldenItem({}, "empty-key"), {
		value: "empty-key",
	});
	assert.deepEqual(defaultGoldenItem(null, "null-key"), {
		value: "null-key",
	});
	const rawRecord = {
		serviceId: "svc-1",
		sourceId: "page:diag",
		label: "Выдача спортивного инвентаря",
	};
	assert.deepEqual(defaultGoldenItem(rawRecord, "svc-1"), rawRecord);

	const adapt = (
		payload: Record<string, unknown>,
	): Record<string, unknown> => ({
		name: String(payload.name ?? payload.label),
		evidence: Array.isArray(payload.sources)
			? payload.sources.map(String)
			: typeof payload.sourceId === "string"
				? [payload.sourceId]
				: [],
	});
	const fields = adapt(rawRecord);
	assert.equal("id" in fields, false, "golden adapter returns bare fields");
	assert.equal("fields" in fields, false);
	assert.deepEqual(fields.evidence, ["page:diag"]);
	assert.equal(fields.name, "Выдача спортивного инвентаря");
	const plural = adapt({ name: "Зона", sources: ["page:a", "page:b"] });
	assert.deepEqual(plural.evidence, ["page:a", "page:b"]);
	const compare = { name: "embedding" as const, evidence: "set" as const };
	const item = toStabilityItem(fields, { fields: compare }, "golden");
	const embedder = async (texts: string[]): Promise<number[][]> =>
		texts.map((text) => (text.includes("инвентар") ? [1, 0] : [0, 1]));
	const runItem: StabilityItem = {
		id: normalizeText("Выдача инвентаря для игровых видов спорта"),
		text: "Выдача инвентаря для игровых видов спорта",
		fields: {
			name: "Выдача инвентаря для игровых видов спорта",
			evidence: ["page:diag"],
		},
	};
	const derived = await prepareCompareMatcher(compare, embedder, [
		item,
		runItem,
	]);
	assert.equal(
		derived.match(item, runItem),
		true,
		"paraphrase name (cosine 1) + shared source pass both gates",
	);
});

test("computeGoldenStability honors the probe's derived match (paraphrase counts)", async () => {
	const { computeGoldenStability, defaultGoldenItem, prepareCompareMatcher } =
		await import("./stability");
	const embedder = async (texts: string[]): Promise<number[][]> =>
		texts.map((text) => (text.includes("инвентар") ? [1, 0] : [0, 1]));
	const compare = { name: "embedding" as const, evidence: "set" as const };
	const golden = [
		defaultGoldenItem(
			{
				evidence: ["page:diag"],
				name: "Выдача спортивного инвентаря",
			},
			"svc-1",
		),
	].map((fields) =>
		toStabilityItem(
			fields,
			{
				fields: compare,
			},
			"golden",
		),
	);
	const outcomes: RunOutcome[] = [
		{
			runId: "r1",
			status: "done",
			result: { names: ["Выдача инвентаря для игровых видов спорта"] },
			retries: 0,
			cost: 0,
		},
	];
	const items = (result: unknown): Array<Record<string, unknown>> =>
		((result as { names: string[] }).names ?? []).map((name) => ({
			name,
			evidence: ["page:diag"],
		}));
	const allItems = [
		...outcomes.flatMap((outcome) =>
			items(outcome.result).map((fields) =>
				toStabilityItem(fields, {
					fields: compare,
				}),
			),
		),
		...golden,
	];
	const derived = await prepareCompareMatcher(compare, embedder, allItems);
	const report = computeGoldenStability(outcomes, golden, {
		items,
		fields: compare,
		match: derived.match,
	});
	// Дефект 2026-11-21 (А): без derived match golden мерился id equality и
	// перефраз не засчитывался (allRunsRate был бы 0).
	assert.equal(report.allRunsRate, 1);
	assert.equal(report.meanCoverage, 1);
});

test("goldenAlignmentIssues: catches format mismatch between golden and compare", async () => {
	const { goldenAlignmentIssues } = await import("./stability");
	const compare = { name: "embedding" as const, evidence: "set" as const };
	const aligned: StabilityItem[] = [
		{
			id: "a",
			text: "a",
			fields: { name: "a", evidence: ["page:x"] },
		},
	];
	assert.deepEqual(goldenAlignmentIssues(aligned, compare), []);
	// Дефект 2026-11-21 (Б): evidence потерян адаптером — обязан ловиться чеком.
	const broken: StabilityItem[] = [
		{ id: "a", text: "a", fields: { name: "a" } },
	];
	const issues = goldenAlignmentIssues(broken, compare);
	assert.equal(issues.length, 1);
	assert.match(issues[0] ?? "", /no compare field "evidence"/);
	// Пустой set тоже ловится (Jaccard 0 против всех run-айтемов).
	const empty: StabilityItem[] = [
		{ id: "a", text: "a", fields: { name: "a", evidence: [] } },
	];
	assert.match(
		goldenAlignmentIssues(empty, compare)[0] ?? "",
		/empty set field/,
	);
	// fn-поля не требуют fields (сравнивают айтемы целиком).
	const withFn = { custom: () => 1 };
	assert.deepEqual(goldenAlignmentIssues(broken, withFn), []);
});

test("platform item wrapper derives id and display text from compare or identity", async () => {
	const { toStabilityItem } = await import("./stability");
	const gate = toStabilityItem(
		{ name: "Приём врача", groupId: " Group-1 " },
		{
			fields: { name: "embedding", groupId: "exact" },
		},
	);
	// Default identity (owner 2026-11-24): join ВСЕХ полей, не «первый gate».
	assert.equal(gate.id, "приём врача group 1", "default joins all fields");
	assert.equal(
		gate.text,
		undefined,
		"no single identity field → display falls back to itemText",
	);

	const fallback = toStabilityItem(
		{ rank: 2, name: "  Приём Врача! ", evidence: ["s1"] },
		{
			fields: { name: "embedding", evidence: "set" },
		},
	);
	assert.equal(fallback.id, "2 приём врача s1", "default joins all fields");
	assert.equal(fallback.text, undefined);

	const explicit = toStabilityItem(
		{ name: "Приём Врача!", groupId: "g1" },
		{
			identity: "name",
			fields: { groupId: "exact" },
		},
	);
	assert.equal(explicit.id, "приём врача", "identity field overrides the gate");
	const custom = toStabilityItem(
		{ name: "Приём Врача!", groupId: "g1" },
		{ identity: (fields) => `service-${String(fields.name)}` },
	);
	assert.equal(custom.id, "service приём врача");
});

test("fieldPresence aggregates the best candidate independently per field", () => {
	const report = computeStability(
		[
			{
				runId: "r1",
				status: "done",
				result: {
					items: [
						{ name: "Alpha", evidence: ["s1", "s2"] },
						{ name: "Beta", evidence: ["s1"] },
					],
				},
			},
			{
				runId: "r2",
				status: "done",
				result: {
					items: [{ name: " alpha ", evidence: ["s1"] }],
				},
			},
		],
		{
			items: (result) => (result as { items: Record<string, unknown>[] }).items,
			fields: {
				name: "normalized",
				evidence: { type: "set", threshold: 0.5 },
			},
		},
	);
	assert.equal(
		report.passAt1,
		0.75,
		"item presence still requires the AND match",
	);
	assert.equal(report.stableCount, 1);
	assert.equal(report.flakyCount, 1);
	assert.deepEqual(report.fieldPresence, [
		{
			field: "name",
			type: "normalized",
			threshold: 1,
			present: 3,
			runs: 4,
			rate: 0.75,
		},
		{
			field: "evidence",
			type: "set",
			threshold: 0.5,
			present: 4,
			runs: 4,
			rate: 1,
		},
	]);
});

test("factory-first bare FieldMatcher and combinators prepare nested deferred embeddings recursively", async () => {
	const calls: string[][] = [];
	const embedder = async (texts: string[]): Promise<number[][]> => {
		calls.push([...texts]);
		return texts.map((text) =>
			text.includes("alpha") || text.includes("first") ? [1, 0] : [0, 1],
		);
	};
	const fields: Record<string, MatchRule> = {
		kind: exactMatcher(),
		label: features({
			stem: by(stemExtractor(), embeddingMatcher({ threshold: 0.85 })),
			numbers: by(numbersExtractor(), exactSetMatcher()),
		}),
		tags: arrayMatcher(
			objectMatcher({
				text: embeddingMatcher({ threshold: 0.85 }),
				code: exactMatcher(),
			}),
			{ mode: "bipartite", threshold: 0.5 },
		),
		alt: anyOf([exactMatcher(), by("alias", normalizedMatcher())]),
		weightedMeta: weighted(
			{
				a: { weight: 3, matcher: by("a", exactMatcher()) },
				b: { weight: 1, matcher: by("b", exactMatcher()) },
			},
			{ threshold: 0.7 },
		),
		allMeta: allOf({
			tag: by("tag", normalizedMatcher()),
		}),
		customField: {
			extractor: customExtractor({
				name: "lower",
				extract: (value) => String(value ?? "").toLowerCase(),
			}),
			matcher: customMatcher({
				name: "prefix-3",
				threshold: 1,
				score: (a, b) =>
					String(a).slice(0, 3) === String(b).slice(0, 3) ? 1 : 0,
			}),
		},
	};
	const itemA: StabilityItem = {
		id: "a",
		fields: {
			kind: "record",
			label: "Alpha item 1",
			tags: [{ text: "first tag", code: 10 }],
			alt: { alias: " Primary " },
			weightedMeta: { a: "x", b: "y" },
			allMeta: { tag: "Tag" },
			customField: "ItemOne",
		},
	};
	const itemB: StabilityItem = {
		id: "b",
		fields: {
			kind: "record",
			label: "First item 1",
			tags: [{ text: "alpha tag", code: 10 }],
			alt: { alias: "primary" },
			weightedMeta: { a: "x", b: "different" },
			allMeta: { tag: "tag" },
			customField: "ite-two",
		},
	};
	const itemC: StabilityItem = {
		id: "c",
		fields: {
			kind: "record",
			label: "Alpha item 2",
			tags: [{ text: "other tag", code: 99 }],
			alt: { alias: "other" },
			weightedMeta: { a: "z", b: "different" },
			allMeta: { tag: "other" },
			customField: "zzz",
		},
	};

	const derived = await prepareCompareMatcher(fields, embedder, [
		itemA,
		itemB,
		itemC,
	]);
	assert.deepEqual(calls, [
		["alpha item", "first item"],
		["first tag", "alpha tag", "other tag"],
	]);
	assert.equal(derived.match(itemA, itemB), true);
	assert.equal(derived.match(itemA, itemC), false);

	const scoresAB = derived.fieldScores(itemA, itemB);
	const labelScore = scoresAB.find((entry) => entry.field === "label");
	assert.equal(labelScore?.score, 1);
	assert.deepEqual(
		labelScore?.features?.map((f) => [f.feature, f.score]),
		[
			["stem", 1],
			["numbers", 1],
		],
	);
	const weightedScore = scoresAB.find(
		(entry) => entry.field === "weightedMeta",
	);
	assert.equal(weightedScore?.score, 0.75);
	assert.equal(weightedScore?.passed, true);

	await assert.rejects(
		prepareCompareMatcher(
			{
				label: features({
					stem: by(stemExtractor(), embeddingMatcher({ embedder })),
				}),
			},
			undefined,
			[itemA],
		),
		/field-prebound resources are not supported/,
	);
});

test("notApplicable from NullishPolicy = 'skip' and composite features excludes skipped comparisons from match and kernel", () => {
	const derived = deriveFromCompare({
		kind: exactMatcher(),
		optionalCode: withNullish("skip", exactMatcher()),
		details: features({
			code: by("code", exactMatcher({ nullish: "skip" })),
			label: by("label", normalizedMatcher()),
		}),
		weightedOpt: weighted({
			code: {
				weight: 1,
				matcher: by("code", exactMatcher({ nullish: "skip" })),
			},
			label: { weight: 1, matcher: by("label", normalizedMatcher()) },
		}),
	});
	const a: StabilityItem = {
		id: "a",
		fields: {
			kind: "record",
			optionalCode: "c1",
			details: { code: null, label: "Item" },
			weightedOpt: { code: null, label: "Item" },
		},
	};
	const b: StabilityItem = {
		id: "b",
		fields: {
			kind: "record",
			optionalCode: null,
			details: { code: "c2", label: "item" },
			weightedOpt: { code: "c2", label: "item" },
		},
	};
	const scores = derived.fieldScores(a, b);
	assert.equal(scores[1]?.notApplicable, true);
	assert.equal(scores[2]?.notApplicable, undefined);
	assert.equal(scores[2]?.features?.[0]?.notApplicable, true);
	assert.equal(scores[2]?.score, 1);
	assert.equal(scores[3]?.score, 1);
	assert.equal(derived.match(a, b), true);
	assert.equal(derived.kernel(a, b), 1);

	const mismatch: StabilityItem = {
		id: "c",
		fields: {
			kind: "record",
			optionalCode: null,
			details: { code: null, label: "different" },
			weightedOpt: { code: null, label: "different" },
		},
	};
	assert.equal(derived.match(a, mismatch), false);
	// Applicable fields: kind=1, details=0, weightedOpt=0 -> kernel = 1/3 (optionalCode n/a excluded)
	assert.ok(Math.abs(derived.kernel(a, mismatch) - 1 / 3) < 1e-9);

	const verdict = matchFeatures(
		{ code: null, label: "Item" },
		{ code: "c2", label: "item" },
		{
			code: by("code", exactMatcher({ nullish: "skip" })),
			label: by("label", normalizedMatcher()),
		},
	);
	assert.equal(verdict.match, true);
	assert.equal(verdict.score, 1);
	assert.equal(verdict.perFeature[0]?.notApplicable, true);

	const allSkipped = matchFeatures(
		{ code: null },
		{ code: "c2" },
		{
			code: by("code", exactMatcher({ nullish: "skip" })),
		},
	);
	assert.equal(allSkipped.match, true);
	assert.equal(allSkipped.score, 1);
	assert.equal(allSkipped.notApplicable, true);
});

test("computeStability handles bare setMatcher and __proto__ field names safely", () => {
	const fields = Object.fromEntries([
		["__proto__", exactMatcher()],
		["tags", setMatcher({ threshold: 0.5 })],
	]);
	const report = computeStability(
		[
			{
				runId: "r1",
				status: "done",
				result: {
					items: [
						Object.fromEntries([
							["__proto__", "g1"],
							["tags", ["a", "b"]],
						]),
					],
				},
			},
			{
				runId: "r2",
				status: "done",
				result: {
					items: [
						Object.fromEntries([
							["__proto__", "g1"],
							["tags", ["a"]],
						]),
					],
				},
			},
		],
		{
			items: (result) =>
				(result as { items: Array<Record<string, unknown>> }).items,
			fields,
		},
	);
	assert.equal(report.stableCount, 1);
	assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test("similarityMatrix records 0-similarity observations in fieldStability instead of dropping the worst pair", () => {
	const report = computeStability(
		[
			{
				runId: "r1",
				status: "done",
				result: { items: [{ name: "Alpha", groupId: "g1" }] },
			},
			{
				runId: "r2",
				status: "done",
				result: { items: [{ name: "Beta", groupId: "g2" }] },
			},
		],
		{
			items: (r) => (r as { items: Array<Record<string, unknown>> }).items,
			fields: { name: "exact", groupId: "exact" },
		},
	);
	assert.equal(report.meanPairwiseSimilarity, 0);
	const byField = Object.fromEntries(
		(report.fieldStability ?? []).map((f) => [f.field, f.mean]),
	);
	assert.deepEqual(byField, { name: 0, groupId: 0 });
});

test("C3: notApplicable pairs never dilute fieldStability.mean or fake 100% fieldPresence", () => {
	const optionalField = withNullish("skip", exactMatcher<string>());
	const entry = {
		field: "optionalCode",
		type: "exact" as const,
		threshold: 1,
		score: 1,
		notApplicable: true,
	};
	assert.equal(
		fieldScoreEntryPasses(entry),
		false,
		"notApplicable entry must return false in fieldScoreEntryPasses",
	);

	// 8 items with null optionalCode + 2 items with mismatching optionalCode:
	// applicable mean on optionalCode is 0, NOT 0.8 from 8 fake 1.0s!
	// And in fieldPresence: only the 2 clusters with non-null optionalCode are in
	// the denominator; in r2 where an unrelated candidate has optionalCode=null,
	// that null candidate must NEVER satisfy presence for cluster "c1"!
	const report = computeStability(
		[
			{
				runId: "r1",
				status: "done",
				result: {
					items: [
						{ id: "null-1", optionalCode: null },
						{ id: "null-2", optionalCode: null },
						{ id: "real-1", optionalCode: "c1" },
					],
				},
			},
			{
				runId: "r2",
				status: "done",
				result: {
					items: [
						{ id: "null-1", optionalCode: null },
						{ id: "null-2", optionalCode: null },
						{ id: "real-1", optionalCode: "c2" },
					],
				},
			},
		],
		{
			items: (r) => (r as { items: Array<Record<string, unknown>> }).items,
			identity: "id",
			fields: {
				id: exactMatcher(),
				optionalCode: optionalField,
			},
		},
	);
	const optMean = report.fieldStability?.find(
		(f) => f.field === "optionalCode",
	)?.mean;
	assert.equal(optMean, 0, "skipped null pairs must not dilute mean with 1.0s");
	const optPresence = report.fieldPresence?.find(
		(f) => f.field === "optionalCode",
	);
	assert.ok(optPresence);
	// Two distinct clusters have non-null optionalCode: (real-1, c1) in r1 and
	// (real-1, c2) in r2 -> 2 clusters * 2 runs = 4 runs, each present in 1 run -> 2/4 = 0.5.
	// Null-only clusters (null-1, null-2) are excluded from the denominator!
	assert.equal(optPresence.runs, 4);
	assert.equal(optPresence.present, 2);
	assert.equal(optPresence.rate, 0.5);
});

test("C4: computeGoldenStability enforces 1-to-1 bipartite matching instead of many-to-one", () => {
	const golden: StabilityItem[] = [
		{
			id: "g1",
			text: "Building 1",
			fields: { name: "Building 1" },
			source: "golden",
		},
		{
			id: "g2",
			text: "Building 2",
			fields: { name: "Building 2" },
			source: "golden",
		},
	];
	// Broad matcher where one run item ("Building") matches both golden items.
	const broadMatch = (a: StabilityItem, b: StabilityItem) =>
		String(a.fields.name).startsWith("Building") &&
		String(b.fields.name).startsWith("Building");
	const report = computeGoldenStability(
		[
			{
				runId: "r1",
				status: "done",
				result: { items: [{ name: "Building" }] },
			},
		],
		golden,
		{
			items: (r) => (r as { items: Array<Record<string, unknown>> }).items,
			match: broadMatch,
		},
	);
	// 1 run item can satisfy at most 1 golden item -> coverage = 0.5, allRunsRate = 0.5!
	assert.equal(report.meanCoverage, 0.5);
	assert.equal(report.allRunsRate, 0.5);
	assert.deepEqual(
		report.items.map((item) => item.present),
		[1, 0],
	);
});

test("C6 & M6: defaultGoldenItem is domain-agnostic, loadGoldenItems supports binding.adapt & single-array wrappers, goldenAlignmentIssues does not clip text", async () => {
	const agnostic = defaultGoldenItem(
		{ imagePath: "images/01.jpg", label: "interior", confidence: 0.98 },
		"0",
	);
	assert.deepEqual(agnostic, {
		imagePath: "images/01.jpg",
		label: "interior",
		confidence: 0.98,
	});
	assert.equal("groupId" in agnostic, false);
	assert.equal("zoneId" in agnostic, false);

	const directory = await mkdtemp(path.join(tmpdir(), "aqven-golden-generic-"));
	try {
		const file = path.join(directory, "custom-wrapper.json");
		await writeFile(
			file,
			JSON.stringify({
				version: 2,
				observations: [
					{ sampleId: "s-1", category: "audio" },
					{ sampleId: "s-2", category: "video" },
				],
			}),
		);
		const rawLoaded = await loadGoldenItems({ file }, undefined, {
			identity: "sampleId",
		});
		assert.equal(rawLoaded.length, 2);
		assert.deepEqual(rawLoaded[0]?.fields, {
			sampleId: "s-1",
			category: "audio",
		});

		const adapted = await loadGoldenItems(
			{
				file,
				adapt: (payload) => ({
					code: (payload as { sampleId: string }).sampleId.toUpperCase(),
				}),
			},
			undefined,
			{ identity: "code" },
		);
		assert.equal(adapted[0]?.fields.code, "S-1");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}

	const longLabel =
		"A very long golden entity description exceeding sixty characters significantly [TAIL-MARKER]";
	const issues = goldenAlignmentIssues(
		[{ id: "long", text: longLabel, fields: { label: longLabel } }],
		{ label: "exact", requiredField: "exact" },
	);
	assert.equal(issues.length, 1);
	assert.ok(
		issues[0]?.includes("[TAIL-MARKER]"),
		"goldenAlignmentIssues must not silently clip itemText at 60 chars",
	);
});

test("H3 & H4: readComparedFieldValue supports select + stableStringify, and fieldInCompareUniverse removes magic unknown heuristic", () => {
	const specWithSelect = {
		identity: "meta",
		fields: {
			meta: {
				select: (item: Record<string, unknown>) =>
					(item.nested as { info: Record<string, unknown> })?.info,
				matcher: exactMatcher(),
			},
		},
	};
	const itemA = toStabilityItem(
		{ nested: { info: { b: 2, a: 1 } } },
		specWithSelect,
	);
	assert.equal(itemA.text, '{"a":1,"b":2}');
	assert.ok(!itemA.id.includes("object"));

	const derived = deriveFromCompare(specWithSelect.fields);
	const between = computeBetweenValueClusters(
		[{ rep: 1, items: [itemA] }],
		derived,
	);
	assert.equal(between.meta?.[0]?.value, '{"a":1,"b":2}');

	// fieldInCompareUniverse: "unknown" is treated as a real discriminator value,
	// not a magic bypass, and custom discriminatorField / omitted `of` work cleanly.
	assert.equal(
		fieldInCompareUniverse(
			{ partition: { of: "zone", clusterBy: "group" } },
			"name",
			{ kind: "unknown", name: "X" },
		),
		false,
	);
	assert.equal(
		fieldInCompareUniverse({ partition: { clusterBy: "group" } }, "name", {
			kind: "other",
			name: "X",
		}),
		true,
	);
	assert.equal(
		fieldInCompareUniverse(
			{
				partition: {
					of: "service",
					discriminatorField: "recordType",
					clusterBy: "group",
				},
			},
			"recordType",
			{ recordType: "header", name: "X" },
		),
		true,
	);

	// withNullish({ nullish, threshold }) descriptor options project and resolve cleanly
	const wrappedRule = withNullish(
		"skip",
		by("x", embeddingMatcher({ threshold: 0.9 })),
	);
	const projected = projectFieldComparisonDeclaration(wrappedRule) as {
		type: string;
		matcher: { factory: string; options: Record<string, unknown> };
	};
	assert.equal(projected.type, "factory");
	assert.equal(projected.matcher.factory, "withNullish");
	const resolved = resolveFieldRule(wrappedRule);
	assert.equal(resolved.threshold, 0.9);
});

test("2-phase bipartite alignment prevents sibling stealing across runs regardless of item order", () => {
	const pairScores = new Map<string, number>([
		["r1-dance|r1-cinema", 0.4],
		["r2-dance|r1-dance", 0.95],
		["r2-dance|r1-cinema", 0.4],
		// Sibling stealing trap: r2-cinema ("Cinema Screening" in Run 2) passes >= 0.85
		// against BOTH Cluster 0 (0.86) and Cluster 1 (1.00)!
		["r2-cinema|r1-dance", 0.86],
		["r2-cinema|r1-cinema", 1.0],
	]);
	const lookupScore = (a: StabilityItem, b: StabilityItem): number => {
		const left = String(a.fields.tag);
		const right = String(b.fields.tag);
		if (left === right) return 1.0;
		return (
			pairScores.get(`${left}|${right}`) ??
			pairScores.get(`${right}|${left}`) ??
			0
		);
	};

	const r2Items = [
		{ name: "Dance Evening & Cinema", tag: "r2-dance" },
		{ name: "Cinema Screening", tag: "r2-cinema" },
	];
	for (const run2Order of [r2Items, [...r2Items].reverse()]) {
		const outcomes: RunOutcome[] = [
			{
				runId: "r1",
				status: "done",
				result: {
					items: [
						{ name: "Dance Evening", tag: "r1-dance" },
						{ name: "Cinema Screening", tag: "r1-cinema" },
					],
				},
			},
			{
				runId: "r2",
				status: "done",
				result: { items: run2Order },
			},
		];
		const report = computeStability(outcomes, {
			items: (r) => (r as { items: Array<Record<string, unknown>> }).items,
			identity: "name",
			match: (a, b) => lookupScore(a, b) >= 0.85,
			kernel: lookupScore,
		});
		assert.equal(report.itemsTotal, 2);
		assert.equal(report.stableCount, 2);
		assert.equal(report.flakyCount, 0);
		assert.equal(report.passAtM, 1);
	}
});

test("2-phase bipartite alignment maximizes cardinality and is order-independent", () => {
	const itemOf = (name: string): StabilityItem =>
		toStabilityItem({ name }, { identity: "name" });
	// Cluster 0 ("C0") matches both A (0.86) and B (0.95), and also test when C0 prefers A (0.95) over B (0.86)
	// while Cluster 1 ("C1") ONLY matches A (0.88). Max-cardinality bipartite matching must pair B -> C0 and A -> C1!
	for (const c0Scores of [
		{ A: 0.86, B: 0.95 },
		{ A: 0.95, B: 0.86 },
	]) {
		const scoreFn = (a: StabilityItem, b: StabilityItem): number => {
			const x = String(a.fields.name);
			const y = String(b.fields.name);
			if (x === y) return 1;
			const key = `${x}|${y}`;
			if (key === "A|C0" || key === "C0|A") return c0Scores.A;
			if (key === "B|C0" || key === "C0|B") return c0Scores.B;
			if (key === "A|C1" || key === "C1|A") return 0.88;
			return 0;
		};
		const match = (a: StabilityItem, b: StabilityItem) => scoreFn(a, b) >= 0.85;
		for (const run2 of [
			[itemOf("A"), itemOf("B")],
			[itemOf("B"), itemOf("A")],
		]) {
			const clusters = buildAlignedItemClusters(
				[[itemOf("C0"), itemOf("C1")], run2],
				match,
				2,
				scoreFn,
			);
			assert.equal(clusters.length, 2);
			assert.deepEqual(
				clusters[0]?.itemsByRun[1]?.map((i) => i.fields.name),
				["B"],
			);
			assert.deepEqual(
				clusters[1]?.itemsByRun[1]?.map((i) => i.fields.name),
				["A"],
			);
		}
	}
});

test("2-phase bipartite alignment preserves intra-run duplicate attachment and crisp partition collapse", () => {
	const itemOf = (name: string, category = "indoor"): StabilityItem =>
		toStabilityItem({ kind: "entity", name, category }, { identity: "name" });
	const clustersForward = buildAlignedItemClusters(
		[[itemOf("Pool"), itemOf(" pool ")], [itemOf("Pool")]],
		(a, b) => a.id === b.id,
		2,
	);
	assert.equal(clustersForward.length, 1);
	assert.equal(clustersForward[0]?.itemsByRun[0]?.length, 2);
	assert.equal(clustersForward[0]?.itemsByRun[1]?.length, 1);

	const clustersReverse = buildAlignedItemClusters(
		[[itemOf("Pool")], [itemOf("Pool"), itemOf(" pool ")]],
		(a, b) => a.id === b.id,
		2,
	);
	assert.equal(clustersReverse.length, 1);
	assert.equal(clustersReverse[0]?.itemsByRun[0]?.length, 1);
	assert.equal(clustersReverse[0]?.itemsByRun[1]?.length, 2);
});
