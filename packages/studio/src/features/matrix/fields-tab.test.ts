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
