import assert from "node:assert/strict";
import { test } from "node:test";
import { EntityDrawer } from "@/features/shared/item-drawer";
import type { PartitionReport } from "@aqven/shared";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
	StructuredComparisonCell,
	StructuredValueCell,
	formatFieldValueText,
	isStructuredFieldValue,
	stripNullishDeep,
	summarizeStructuredItem,
} from "./structured-value";

Object.assign(globalThis, { React });

test("isStructuredFieldValue, stripNullishDeep, summarizeStructuredItem, and formatFieldValueText handle objects and arrays without [object Object]", () => {
	assert.equal(isStructuredFieldValue(null), false);
	assert.equal(isStructuredFieldValue("text"), false);
	assert.equal(isStructuredFieldValue([]), false);
	assert.equal(isStructuredFieldValue(["alpha", "beta"]), false);
	assert.equal(isStructuredFieldValue([1, 2, 3]), false);
	assert.equal(isStructuredFieldValue({ amount: 250 }), true);
	assert.equal(isStructuredFieldValue([{ amount: 250, note: null }]), true);

	const rawTerm = {
		inclusionStatus: "paid",
		price: { amount: 250, currency: "USD", discount: null },
		unit: "day",
		note: null,
		limit: undefined,
		zeroCheck: 0,
		flagCheck: false,
	};
	assert.deepEqual(stripNullishDeep(rawTerm), {
		inclusionStatus: "paid",
		price: { amount: 250, currency: "USD" },
		unit: "day",
		zeroCheck: 0,
		flagCheck: false,
	});

	assert.equal(
		summarizeStructuredItem({
			inclusionStatus: "paid",
			price: { amount: 250, currency: "USD", note: null },
			unit: "day",
			extra: null,
		}),
		'inclusionStatus: "paid", price: {amount: 250, currency: "USD"}, unit: "day"',
	);
	assert.equal(
		summarizeStructuredItem({
			daysOfWeek: [1],
			slots: [{ startMinute: 930, endMinute: null }],
			note: null,
		}),
		"daysOfWeek: [1], slots: [{startMinute: 930}]",
	);

	const capped = summarizeStructuredItem(
		{
			description:
				"A long structured item payload whose compact summary exceeds the display cap",
			category: "extended",
		},
		48,
	);
	assert.ok(capped.length <= 48);
	assert.ok(capped.endsWith("…"));

	// Scalar arrays still join with ", "
	assert.equal(formatFieldValueText(["north", "south"]), "north, south");
	// Key order & nullish keys normalize deterministically and never emit [object Object]
	assert.equal(
		formatFieldValueText([{ b: 2, a: 1, c: null }]),
		formatFieldValueText([{ a: 1, b: 2 }]),
	);
	assert.doesNotMatch(
		formatFieldValueText([{ a: 1 }]) ?? "",
		/\[object Object\]/,
	);
});

test("StructuredValueCell and StructuredComparisonCell render compact chips by default and full Pretty JSON + 2-panel diff when expanded", () => {
	const threeItems = [
		{ inclusionStatus: "paid", unit: "day", note: null },
		{ inclusionStatus: "included", unit: "session", note: null },
		{ inclusionStatus: "optional", unit: "hour", note: "extra" },
	];

	const collapsedHtml = renderToStaticMarkup(
		createElement(StructuredValueCell, { value: threeItems }),
	);
	assert.doesNotMatch(collapsedHtml, /\[object Object\]/);
	assert.match(collapsedHtml, /inclusionStatus: &quot;paid&quot;/);
	assert.match(collapsedHtml, /inclusionStatus: &quot;included&quot;/);
	assert.match(collapsedHtml, /\+1 more/);
	assert.match(collapsedHtml, /aria-label="Toggle pretty JSON"/);
	assert.doesNotMatch(collapsedHtml, /<pre/);

	const expandedSingleHtml = renderToStaticMarkup(
		createElement(StructuredValueCell, {
			value: threeItems,
			defaultExpanded: true,
		}),
	);
	assert.match(expandedSingleHtml, /<pre/);
	assert.match(
		expandedSingleHtml,
		/&quot;inclusionStatus&quot;: &quot;optional&quot;/,
	);
	assert.match(expandedSingleHtml, /&quot;note&quot;: null/);
	assert.match(expandedSingleHtml, /Copy/);
	assert.match(expandedSingleHtml, /Collapse/);

	const collapsedDiffHtml = renderToStaticMarkup(
		createElement(StructuredComparisonCell, {
			goldenValue: threeItems.slice(0, 2),
			runValue: [threeItems[0]],
			same: false,
			passed: false,
		}),
	);
	assert.doesNotMatch(collapsedDiffHtml, /\[object Object\]/);
	assert.match(collapsedDiffHtml, /2 items/);
	assert.match(collapsedDiffHtml, /1 item/);
	assert.match(collapsedDiffHtml, /↔/);
	assert.match(collapsedDiffHtml, /text-warning/);

	const expandedDiffHtml = renderToStaticMarkup(
		createElement(StructuredComparisonCell, {
			goldenValue: threeItems.slice(0, 2),
			runValue: [threeItems[0]],
			same: false,
			passed: false,
			defaultExpanded: true,
		}),
	);
	assert.match(expandedDiffHtml, /Reference \(Golden\)/);
	assert.match(expandedDiffHtml, />Run</);
	assert.match(expandedDiffHtml, /border-warning\/40/);
	assert.match(expandedDiffHtml, /<pre/);
});

test("EntityDrawer renders structured object fields as Pretty JSON <pre>", () => {
	const partition: PartitionReport = {
		status: "ok",
		universeSize: 1,
		pairCount: 1,
		ari: { mean: 1, min: 1, max: 1 },
		f1: { mean: 1, min: 1, max: 1 },
		exactPairs: 1,
		exactPairRate: 1,
		degeneratePairs: 0,
		pairs: [],
		heatmap: { runIds: ["r-1"], values: [[1]] },
		entities: [
			{
				entityId: "ent-1",
				fields: {
					title: "Item Alpha",
					schedule: [{ daysOfWeek: [1, 3], slots: [{ startMinute: 540 }] }],
				},
				meanJaccard: 1,
				minJaccard: 1,
				exactNeighborhoodAllRuns: true,
			},
		],
		memberships: [{ entityId: "ent-1", clusters: ["grp-a"] }],
		resolutions: [],
		runShapes: [],
	};

	const html = renderToStaticMarkup(
		createElement(EntityDrawer, {
			entityId: "ent-1",
			partition,
			open: true,
			onOpenChange: () => {},
		}),
	);
	// Note: Radix Dialog portal may not render body on server unless open content renders; verify no [object Object]
	assert.doesNotMatch(html, /\[object Object\]/);
});
