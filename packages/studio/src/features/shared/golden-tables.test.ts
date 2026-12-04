import assert from "node:assert/strict";
import test from "node:test";
import { GoldenTab } from "@/features/run/golden-tab";
import { GLOSSARY } from "@/lib/glossary";
import type { GoldenItem, RunDetail, RunGoldenReport } from "@aqven/shared";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
	ConfusionMatricesSection,
	GoldenItemsTable,
	GoldenRulesBanner,
	GoldenStatCards,
	RunOnlyTable,
	computeGoldenPrecisionAndF1,
	deriveConfusionMatrices,
	deriveGoldenItemFieldKeys,
	formatGoldenFieldValue,
	getGoldenItemFieldText,
	shortFieldGateLabel,
} from "./golden-tables";

Object.assign(globalThis, { React });

test("deriveGoldenItemFieldKeys extracts probe-declared fields dynamically without hardcoded kind/group", () => {
	const imageItems: GoldenItem[] = [
		{
			id: "image index 00 png",
			name: "image:index-00.png",
			kind: "",
			group: "Лечение",
			fields: {
				imageId: "image:index-00.png",
				action: "zone",
				group: "Лечение",
				zone: "Отделение оксигенобаротерапии",
			},
		},
		{
			id: "image index 02 png",
			name: "image:index-02.png",
			kind: "",
			group: "",
			fields: {
				imageId: "image:index-02.png",
				action: "drop",
			},
		},
	];

	// `imageId` duplicates `name` across all rows, while `action`, `group`, `zone` are kept dynamically
	const keys = deriveGoldenItemFieldKeys(imageItems);
	assert.deepEqual(keys, ["action", "group", "zone"]);
	assert.equal(
		getGoldenItemFieldText(imageItems[0], "zone"),
		"Отделение оксигенобаротерапии",
	);
	assert.equal(getGoldenItemFieldText(imageItems[1], "group"), "—");
	assert.equal(
		formatGoldenFieldValue(["Бассейн с гидромассажем"]),
		"Бассейн с гидромассажем",
	);
});

test("deriveGoldenItemFieldKeys preserves single field when only name exists", () => {
	const nameOnlyItems: GoldenItem[] = [
		{
			id: "vodolechebnitsa",
			name: "Водолечебница",
			kind: "",
			group: "",
			fields: { name: "Водолечебница" },
		},
	];
	assert.deepEqual(deriveGoldenItemFieldKeys(nameOnlyItems), ["name"]);
});

test("GoldenStatCards computes Precision, F1, and Near-misses vs Unlinked extras", () => {
	const report: RunGoldenReport = {
		reportState: "fresh",
		totals: {
			golden: 10,
			matched: 8,
			missing: 2,
			runItems: 10,
			runOnlyClusters: 2,
			runOnlyLinked: 1,
		},
		fields: [
			{
				field: "title",
				type: "embedding",
				threshold: 0.85,
				passed: 8,
				total: 10,
				missing: 2,
				missingGoldenIds: [],
			},
		],
		rows: [],
		runOnly: [],
		partition: {
			clusterBy: "department",
			universeSize: 8,
			ari: 0.9,
			f1: 0.92,
			degenerate: false,
			runClusters: 3,
			goldenClusters: 3,
			moved: [],
			missing: [],
		},
	};
	const stats = computeGoldenPrecisionAndF1(report.totals);
	assert.equal(stats.precision, 0.8);
	assert.ok(stats.f1 != null && Math.abs(stats.f1 - 0.8) < 1e-9);
	assert.equal(stats.unlinked, 1);

	const html = renderToStaticMarkup(createElement(GoldenStatCards, { report }));
	assert.match(html, /Precision/);
	assert.match(html, /80\.0%/);
	assert.match(html, /8 of 10 run items matched/);
	assert.match(html, /0\.800/);
	assert.match(html, /1 near-misses · 1 unlinked extras/);
	assert.match(html, /10 run vs 10 reference/);
	assert.doesNotMatch(html, /fields: title/);
	assert.match(html, /Moved \(department\)/);
	assert.ok(GLOSSARY.missingFromRun.tip.includes("reference − matched"));
	assert.ok(GLOSSARY.runOnly.tip.includes("near-misses + unlinked extras"));
	assert.ok(GLOSSARY.movedCluster.tip.includes("cluster"));
});

test("GoldenRulesBanner renders single-line scope strip, shortFieldGateLabel stays <= 18 chars, and GoldenTab collapses 0/0 empty sections", () => {
	const nonPartitionedReport: RunGoldenReport = {
		reportState: "fresh",
		resolvedIdentity: "itemId",
		identitySource: "stability.identity(item.itemId)",
		totals: {
			golden: 20,
			matched: 18,
			missing: 2,
			runItems: 19,
			runOnlyClusters: 1,
			runOnlyLinked: 1,
		},
		fields: [
			{
				field: "itemId",
				type: "exact",
				threshold: 1,
				rule: "exact",
				passed: 19,
				total: 20,
				missing: 1,
				missingGoldenIds: ["g-1"],
			},
			{
				field: "label",
				type: "embedding",
				threshold: 0.85,
				method: "cosine",
				rule: "embedding cosine ≥ 0.85 (nullish skipped)",
				passed: 18,
				total: 20,
				missing: 2,
				missingGoldenIds: ["g-1", "g-2"],
			},
		],
		rows: [],
		runOnly: [],
		partition: null,
	};

	assert.equal(
		shortFieldGateLabel({
			type: "features",
			threshold: 0.85,
			rule: "element.stem (stem) embedding ≥ 0.85, element.numbers (numbers) set Jaccard ≥ 1 (array elements, mode=any, ≥ 0.85)",
			method: "AND-gate over extracted features",
		}),
		"features ≥ 0.85",
	);
	assert.ok(
		shortFieldGateLabel({
			type: "embedding",
			threshold: 0.85,
			method: "cosine",
		}).length <= 18,
	);

	const bannerHtml = renderToStaticMarkup(
		createElement(GoldenRulesBanner, { report: nonPartitionedReport }),
	).replace(/<!-- -->/g, "");
	assert.match(bannerHtml, /Matched 1-to-1 across 2 fields:/);
	assert.match(bannerHtml, /itemId/);
	assert.match(bannerHtml, /label/);
	assert.match(bannerHtml, /≥ 0\.85/);
	assert.match(bannerHtml, /20 reference · 19 run items/);
	assert.match(bannerHtml, /How scoring works/);
	assert.doesNotMatch(bannerHtml, /How metrics are calculated/);

	const cardsHtml = renderToStaticMarkup(
		createElement(GoldenStatCards, { report: nonPartitionedReport }),
	);
	assert.doesNotMatch(cardsHtml, /Moved \(/);
	assert.doesNotMatch(cardsHtml, /cluster comparison not computed/);

	const stubRun = {
		golden: { bound: true, kind: "file", target: "ref.json" },
		goldenReport: {
			...nonPartitionedReport,
			totals: {
				golden: 20,
				matched: 20,
				missing: 0,
				runItems: 20,
				runOnlyClusters: 0,
				runOnlyLinked: 0,
			},
		},
	} as unknown as RunDetail;
	const tabHtml = renderToStaticMarkup(
		createElement(GoldenTab, { run: stubRun, onRecompute: () => {} }),
	).replace(/<!-- -->/g, "");
	assert.match(tabHtml, /Matched 1-to-1 across 2 fields:/);
	assert.match(
		tabHtml,
		/0 missing reference items · 0 unmatched run-only items/,
	);
	assert.doesNotMatch(tabHtml, /Moved \(cluster\)/);
});

test("ConfusionMatricesSection derives Reference x Run matrix and RunOnlyTable shows xCount + all nearestOf", () => {
	const report: RunGoldenReport = {
		reportState: "fresh",
		totals: {
			golden: 3,
			matched: 2,
			missing: 1,
			runItems: 3,
			runOnlyClusters: 1,
			runOnlyLinked: 1,
		},
		fields: [
			{
				field: "itemId",
				type: "exact",
				threshold: 1,
				passed: 3,
				total: 3,
				missing: 0,
				missingGoldenIds: [],
			},
			{
				field: "verdict",
				type: "exact",
				threshold: 1,
				passed: 2,
				total: 3,
				missing: 1,
				missingGoldenIds: ["i-3"],
			},
		],
		rows: [
			{
				goldenId: "i-1",
				goldenText: "i-1",
				matched: true,
				candidateText: "i-1",
				goldenFields: { itemId: "i-1", verdict: "accept" },
				candidateFields: { itemId: "i-1", verdict: "accept" },
			},
			{
				goldenId: "i-2",
				goldenText: "i-2",
				matched: true,
				candidateText: "i-2",
				goldenFields: { itemId: "i-2", verdict: "reject" },
				candidateFields: { itemId: "i-2", verdict: "reject" },
			},
			{
				goldenId: "i-3",
				goldenText: "i-3",
				matched: false,
				candidateText: "i-3",
				goldenFields: { itemId: "i-3", verdict: "accept" },
				candidateFields: { itemId: "i-3", verdict: "reject" },
			},
		],
		runOnly: [
			{
				text: "Extra candidate",
				count: 3,
				nearestOf: [
					{
						goldenId: "g-1",
						goldenText: "First reference",
						score: 0.81,
						failedFields: [
							{ field: "title", score: 0.81, threshold: 0.85, passed: false },
						],
					},
					{
						goldenId: "g-2",
						goldenText: "Second reference",
						score: 0.79,
						failedFields: [
							{ field: "title", score: 0.79, threshold: 0.85, passed: false },
						],
					},
				],
			},
		],
		partition: null,
	};

	const cms = deriveConfusionMatrices(report);
	assert.equal(cms.length, 1);
	assert.equal(cms[0]?.field, "verdict");
	assert.deepEqual(cms[0]?.labels, ["accept", "reject"]);
	assert.deepEqual(cms[0]?.matrix, [
		[1, 1],
		[0, 1],
	]);

	const cmHtml = renderToStaticMarkup(
		createElement(ConfusionMatricesSection, { report }),
	);
	assert.match(cmHtml, /Confusion matrix/);
	assert.match(cmHtml, /verdict/);

	const roHtml = renderToStaticMarkup(
		createElement(RunOnlyTable, {
			rows: report.runOnly.map((r) => ({
				value: r.text,
				count: r.count,
				nearestOf: r.nearestOf,
			})),
			threshold: 0.85,
		}),
	);
	assert.match(roHtml, /×3/);
	assert.match(roHtml, /First reference/);
	assert.match(roHtml, /Second reference/);
});

test("GoldenItemsTable keeps >12 exact field values filterable via Select instead of dropping the filter", () => {
	const rows = Array.from({ length: 15 }, (_, idx) => ({
		goldenId: `item-${idx}`,
		goldenText: `Item ${idx}`,
		matched: true,
		candidateText: `Item ${idx}`,
		goldenFields: { itemId: `Item ${idx}`, category: `cat-${idx}` },
		candidateFields: { itemId: `Item ${idx}`, category: `cat-${idx}` },
		fieldScores: [
			{ field: "itemId", score: 1, threshold: 1, passed: true },
			{ field: "category", score: 1, threshold: 1, passed: true },
		],
	}));
	const report: RunGoldenReport = {
		reportState: "fresh",
		totals: {
			golden: 15,
			matched: 15,
			missing: 0,
			runItems: 15,
			runOnlyClusters: 0,
			runOnlyLinked: 0,
		},
		fields: [
			{
				field: "itemId",
				type: "exact",
				threshold: 1,
				passed: 15,
				total: 15,
				missing: 0,
				missingGoldenIds: [],
			},
			{
				field: "category",
				type: "exact",
				threshold: 1,
				passed: 15,
				total: 15,
				missing: 0,
				missingGoldenIds: [],
			},
		],
		rows,
		runOnly: [],
		partition: null,
	};
	const html = renderToStaticMarkup(
		createElement(GoldenItemsTable, { items: [], report }),
	);
	assert.match(html, /Filter by category/);
	assert.doesNotMatch(html, /zone on group-only/);
});

test("GoldenItemsTable renders structured arrays of objects as compact chips + {…} toggle without [object Object]", () => {
	const standaloneItems: GoldenItem[] = [
		{
			id: "svc-1",
			name: "Aquapark access",
			fields: {
				kind: "leisure_event",
				zones: ["Pool Hall", "Spa Wing"],
				terms: [
					{
						inclusionStatus: "paid",
						price: { amount: 250, currency: "USD" },
						unit: "day",
						note: null,
					},
				],
			},
		},
	];
	const standaloneHtml = renderToStaticMarkup(
		createElement(GoldenItemsTable, { items: standaloneItems }),
	);
	assert.doesNotMatch(standaloneHtml, /\[object Object\]/);
	assert.match(standaloneHtml, /Pool Hall, Spa Wing/);
	assert.match(standaloneHtml, /inclusionStatus: &quot;paid&quot;/);
	assert.match(standaloneHtml, /aria-label="Toggle pretty JSON"/);

	const comparisonReport: RunGoldenReport = {
		reportState: "fresh",
		totals: {
			golden: 2,
			matched: 1,
			missing: 1,
			runItems: 2,
			runOnlyClusters: 1,
			runOnlyLinked: 1,
		},
		fields: [
			{
				field: "kind",
				type: "exact",
				threshold: 1,
				passed: 2,
				total: 2,
				missing: 0,
				missingGoldenIds: [],
			},
			{
				field: "terms",
				type: "features",
				threshold: 0.85,
				passed: 1,
				total: 2,
				missing: 1,
				missingGoldenIds: ["svc-2"],
			},
		],
		rows: [
			{
				goldenId: "svc-1",
				goldenText: "Aquapark access",
				matched: true,
				candidateText: "Aquapark access",
				goldenFields: {
					kind: "leisure_event",
					terms: [{ inclusionStatus: "paid", unit: "day" }],
				},
				candidateFields: {
					kind: "leisure_event",
					terms: [{ inclusionStatus: "paid", unit: "day", note: null }],
				},
				fieldScores: [
					{ field: "kind", score: 1, threshold: 1, passed: true },
					{ field: "terms", score: 1, threshold: 0.85, passed: true },
				],
			},
			{
				goldenId: "svc-2",
				goldenText: "Evening concert",
				matched: false,
				candidateText: "Evening concert",
				goldenFields: {
					kind: "leisure_event",
					terms: [
						{ inclusionStatus: "included", unit: "visit" },
						{ inclusionStatus: "paid", unit: "guest" },
					],
				},
				candidateFields: {
					kind: "leisure_event",
					terms: [{ inclusionStatus: "paid", unit: "visit", note: null }],
				},
				fieldScores: [
					{ field: "kind", score: 1, threshold: 1, passed: true },
					{ field: "terms", score: 0.5, threshold: 0.85, passed: false },
				],
			},
		],
		runOnly: [],
		partition: null,
	};

	const reportHtml = renderToStaticMarkup(
		createElement(GoldenItemsTable, { items: [], report: comparisonReport }),
	);
	assert.doesNotMatch(reportHtml, /\[object Object\]/);
	assert.match(reportHtml, /2 items/);
	assert.match(reportHtml, /1 item/);
	assert.match(reportHtml, /aria-label="Toggle pretty JSON"/);
});
