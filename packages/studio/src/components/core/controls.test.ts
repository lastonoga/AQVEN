import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
	ALL_QUERY_PER_PAGE,
	Pagination,
	normalizePageSizeOptions,
	resolveQueryPerPage,
	slicePage,
} from "./controls";

test("normalizePageSizeOptions preserves custom initial page sizes in ascending order and keeps 'all' at the end", () => {
	assert.deepEqual(normalizePageSizeOptions(undefined, 20), [
		10,
		20,
		50,
		100,
		"all",
	]);
	assert.deepEqual(normalizePageSizeOptions(undefined, 6), [
		6,
		10,
		20,
		50,
		100,
		"all",
	]);
	assert.deepEqual(normalizePageSizeOptions([20, 50, 100, 250, "all"], "all"), [
		20,
		50,
		100,
		250,
		"all",
	]);
});

test("slicePage slices paginated items with clamped page bounds and returns all items when pageSize is 'all'", () => {
	const items = Array.from({ length: 45 }, (_, i) => `item-${i + 1}`);
	assert.deepEqual(slicePage(items, 1, 20).length, 20);
	assert.deepEqual(slicePage(items, 3, 20), [
		"item-41",
		"item-42",
		"item-43",
		"item-44",
		"item-45",
	]);
	// Out-of-range page after filtering clamps to last non-empty page
	assert.deepEqual(slicePage(items, 99, 20).length, 5);
	assert.deepEqual(slicePage(items, 2, "all").length, 45);
});

test("resolveQueryPerPage expands 'all' to ALL_QUERY_PER_PAGE and preserves numeric page sizes", () => {
	assert.equal(resolveQueryPerPage(20), 20);
	assert.equal(resolveQueryPerPage("all"), ALL_QUERY_PER_PAGE);
});

test("Pagination renders xs page-size Select trigger when onPageSizeChange is provided and collapses to 1 page on 'all'", () => {
	const numericMarkup = renderToStaticMarkup(
		React.createElement(Pagination, {
			page: 1,
			perPage: 20,
			pageSize: 20,
			total: 150,
			onPage: () => {},
			onPageSizeChange: () => {},
		}),
	);
	assert.ok(numericMarkup.includes('data-slot="select-trigger"'));
	assert.ok(numericMarkup.includes('data-size="xs"'));
	assert.ok(numericMarkup.includes("20 / page"));
	assert.ok(numericMarkup.includes("150 total"));
	assert.ok(numericMarkup.includes(">8<"));

	const allMarkup = renderToStaticMarkup(
		React.createElement(Pagination, {
			page: 1,
			perPage: 150,
			pageSize: "all",
			total: 150,
			onPage: () => {},
			onPageSizeChange: () => {},
		}),
	);
	assert.ok(allMarkup.includes(">All<"));
	assert.ok(!allMarkup.includes(">8<"));
});
