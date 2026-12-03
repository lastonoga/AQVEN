import assert from "node:assert/strict";
import { test } from "node:test";
import { MATRIX_REPORT } from "@/mocks/fixtures";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { buildByItemRows } from "./field-rows";
import { FieldsTab, updateFieldsSearchParams } from "./fields-tab";

Object.assign(globalThis, { React });

test("updateFieldsSearchParams clears pinned entity and syncs q when typing or clearing search", () => {
	const initial = new URLSearchParams(
		"tab=fields&view=raw&mode=golden&field=name&entity=entity-1&q=Alpha",
	);
	const typed = updateFieldsSearchParams(initial, { q: "Beta", entity: null });
	assert.equal(typed.get("entity"), null);
	assert.equal(typed.get("q"), "Beta");
	assert.equal(typed.get("field"), "name");
	assert.equal(typed.get("view"), "raw");

	const cleared = updateFieldsSearchParams(typed, { q: null, entity: null });
	assert.equal(cleared.get("entity"), null);
	assert.equal(cleared.get("q"), null);

	const switchedField = updateFieldsSearchParams(initial, {
		field: null,
		entity: null,
	});
	assert.equal(switchedField.get("field"), null);
	assert.equal(switchedField.get("entity"), null);
});

test("FieldsTab filters cleanly after entity pin is cleared via updateFieldsSearchParams", () => {
	const firstByItem = MATRIX_REPORT.fieldsData.byItem[0];
	const secondByItem = MATRIX_REPORT.fieldsData.byItem[1];
	assert.ok(firstByItem && secondByItem);

	const pinnedRows = buildByItemRows({
		byItem: MATRIX_REPORT.fieldsData.byItem,
		memberships: MATRIX_REPORT.partitionReport?.memberships ?? [],
		runs: MATRIX_REPORT.runs,
		doneRunIds: MATRIX_REPORT.partitionReport?.heatmap.runIds,
		field: "all",
		fieldNames: MATRIX_REPORT.matchingRules.gates.map((g) => g.field),
		search: firstByItem.name,
		entityId: firstByItem.entityId,
	});
	assert.equal(pinnedRows.length, 1);

	const html = renderToStaticMarkup(
		createElement(
			MemoryRouter,
			{
				initialEntries: [
					`/probes/test/matrices/m1?tab=fields&entity=${encodeURIComponent(firstByItem.entityId)}&q=${encodeURIComponent(firstByItem.name)}`,
				],
			},
			createElement(FieldsTab, { report: MATRIX_REPORT }),
		),
	);
	assert.match(html, new RegExp(firstByItem.name));

	const cleared = updateFieldsSearchParams(
		new URLSearchParams(
			`tab=fields&entity=${encodeURIComponent(firstByItem.entityId)}&q=${encodeURIComponent(firstByItem.name)}`,
		),
		{ q: null, entity: null },
	);
	const allRows = buildByItemRows({
		byItem: MATRIX_REPORT.fieldsData.byItem,
		memberships: MATRIX_REPORT.partitionReport?.memberships ?? [],
		runs: MATRIX_REPORT.runs,
		doneRunIds: MATRIX_REPORT.partitionReport?.heatmap.runIds,
		field: "all",
		fieldNames: MATRIX_REPORT.matchingRules.gates.map((g) => g.field),
		search: cleared.get("q") ?? "",
		entityId: cleared.get("entity") ?? "",
	});
	assert.equal(allRows.length, MATRIX_REPORT.fieldsData.byItem.length);
});

test("FieldsTab renders non-partitioned schemas (memberships = []), gi.fields[f], MediaValue, and Intra-run splits", () => {
	const customReport = {
		...MATRIX_REPORT,
		partitionReport: null,
		matchingRules: {
			identity: "imageId",
			comparison: "AND(imageId, action)",
			partition: null,
			gates: [
				{
					field: "imageId",
					type: "exact",
					threshold: 1,
					rule: "exact",
					method: "exact",
					content: {
						kind: "image" as const,
						mediaType: "image/png",
						source: "path" as const,
					},
				},
				{
					field: "action",
					type: "exact",
					threshold: 1,
					rule: "exact",
					method: "exact",
				},
			],
		},
		golden: {
			bound: true,
			kind: "file" as const,
			target: "datasets/golden-images.json",
			items: [
				{
					id: "img-01",
					name: "frames/01.png",
					fields: { imageId: "frames/01.png", action: "keep" },
				},
			],
		},
		intraRunSplits: [
			{
				entityId: "img-01",
				text: "frames/01.png",
				runsWithDuplicates: 2,
				totalRuns: 3,
				examples: [
					{ runId: "r-1", values: ["frames/01.png", "frames/01-dup.png"] },
				],
			},
		],
		runs: MATRIX_REPORT.runs.slice(0, 2).map((r, i) => ({
			...r,
			runId: `r-${i + 1}`,
			rep: i + 1,
			status: "done" as const,
		})),
		repeatsPlanned: 2,
		fieldsData: {
			byItem: [
				{
					entityId: "img-01",
					name: "frames/01.png",
					state: "stable" as const,
					present: 2,
					cells: [
						{
							rep: 1,
							value: "frames/01.png",
							fields: { imageId: "frames/01.png", action: "keep" },
						},
						{
							rep: 2,
							value: "frames/01.png",
							fields: { imageId: "frames/01.png", action: "drop" },
						},
					],
				},
			],
			rawValues: [
				{
					goldenId: "img-01",
					name: "frames/01.png",
					cells: [
						{
							rep: 1,
							value: "frames/01.png",
							passedFraction: 1,
							golden: {
								imageId: { score: 1, passed: true },
								action: { score: 1, passed: true },
							},
							candidate: {
								value: "frames/01.png",
								fields: { imageId: "frames/01.png", action: "keep" },
							},
						},
						{
							rep: 2,
							value: null,
							passedFraction: 0.5,
							golden: {
								imageId: { score: 1, passed: true },
								action: { score: 0, passed: false },
							},
							candidate: {
								value: "frames/01.png",
								fields: { imageId: "frames/01.png", action: "drop" },
							},
						},
					],
				},
			],
			betweenValues: {
				action: [
					{
						value: "keep",
						cells: [
							{ rep: 1, value: "keep" },
							{ rep: 2, value: null },
						],
					},
				],
			},
			constantFields: [],
			runOnlyValues: [],
		},
	};

	// 1. By item on non-identity field `action` never hides table when cell.fields is persisted
	const byItemActionHtml = renderToStaticMarkup(
		createElement(
			MemoryRouter,
			{ initialEntries: ["/matrix/m1?tab=fields&view=byItem&field=action"] },
			createElement(FieldsTab, { report: customReport }),
		),
	);
	assert.doesNotMatch(byItemActionHtml, /values not persisted/);
	assert.match(byItemActionHtml, /keep/);
	assert.match(byItemActionHtml, /drop/);
	assert.match(byItemActionHtml, /Intra-run duplicate splits/);
	assert.match(byItemActionHtml, /\/api\/media\/file\?path=frames%2F01\.png/);

	// 2. Vs golden on non-identity field `action` reads gi.fields.action and candidate.fields.action
	const vsGoldenActionHtml = renderToStaticMarkup(
		createElement(
			MemoryRouter,
			{
				initialEntries: [
					"/matrix/m1?tab=fields&view=raw&mode=golden&field=action",
				],
			},
			createElement(FieldsTab, { report: customReport }),
		),
	);
	assert.doesNotMatch(vsGoldenActionHtml, /values not persisted/);
	assert.doesNotMatch(vsGoldenActionHtml, /comparison not persisted/);
	assert.match(vsGoldenActionHtml, /keep/);
	assert.match(vsGoldenActionHtml, /drop/);
});
