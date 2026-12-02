import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Drawer } from "./drawer";
import { HIGHLIGHT_LIMIT, INITIAL_CHUNK, JsonViewer } from "./json-viewer";

function renderHtml(node: React.ReactElement): string {
	return renderToStaticMarkup(node).replace(/<!-- -->/g, "");
}

test("JsonViewer renders highlighted spans for small JSON (<= 50 KB) when open", () => {
	const html = renderHtml(
		React.createElement(JsonViewer, {
			data: { hello: "world", count: 42, ok: true, empty: null },
			title: "Small payload",
			defaultOpen: true,
		}),
	);
	assert.ok(html.includes("Small payload"));
	assert.ok(html.includes("chars, pretty, full"));
	assert.ok(html.includes('class="text-accent"'));
	assert.ok(html.includes('class="text-success"'));
	assert.ok(html.includes('class="text-warning"'));
	assert.ok(html.includes('class="text-info"'));
	assert.ok(!html.includes("Show +150k"));
	assert.ok(!html.includes("Download .json"));
});

test("JsonViewer does NOT serialize payload while collapsed and shows structural hint", () => {
	let serialized = false;
	const guarded = {
		a: 1,
		b: 2,
		toJSON() {
			serialized = true;
			return { a: 1, b: 2 };
		},
	};
	const html = renderHtml(
		React.createElement(JsonViewer, {
			data: guarded,
			title: "Guarded",
			defaultOpen: false,
		}),
	);
	assert.equal(serialized, false);
	assert.ok(html.includes("{3 keys}"));
	assert.ok(!html.includes("<pre"));

	const arrHtml = renderHtml(
		React.createElement(JsonViewer, {
			data: [1, 2, 3],
			defaultOpen: false,
		}),
	);
	assert.ok(arrHtml.includes("[3 items]"));

	const strHtml = renderHtml(
		React.createElement(JsonViewer, {
			data: "hello",
			defaultOpen: false,
		}),
	);
	assert.ok(strHtml.includes("string (5 chars)"));

	const nullHtml = renderHtml(
		React.createElement(JsonViewer, {
			data: null,
			defaultOpen: false,
		}),
	);
	assert.ok(nullHtml.includes(">null<"));
});

test("JsonViewer renders plain paginated <pre> without highlight spans for > 50 KB JSON", () => {
	const largeText = "A".repeat(HIGHLIGHT_LIMIT + 10_000);
	const data = { payload: largeText };
	const fullJson = JSON.stringify(data, null, 2);
	const html = renderHtml(
		React.createElement(JsonViewer, {
			data,
			title: "Huge payload",
			defaultOpen: true,
		}),
	);

	assert.ok(html.includes("Huge payload"));
	assert.ok(!html.includes('class="text-accent"'));
	assert.ok(!html.includes('class="text-success"'));
	assert.ok(
		html.includes(
			`Showing ${INITIAL_CHUNK.toLocaleString("en-US")} of ${fullJson.length.toLocaleString("en-US")} chars`,
		),
	);
	assert.ok(html.includes("Show +150k"));
	assert.ok(html.includes("Show all"));
	assert.ok(html.includes("Download .json"));
	// Only the initial 50k chunk is rendered inside <pre>
	assert.ok(!html.includes(largeText));
});

test("Drawer applies wider responsive max-width classes for level 1 and level 2 and preserves overrides", () => {
	const el1 = Drawer({
		open: true,
		onOpenChange: () => {},
		title: "Step",
		children: React.createElement("div", null, "body"),
	}) as React.ReactElement<{
		children: React.ReactNode[];
	}>;
	const sheetChildren1 = React.Children.toArray(el1.props.children) as Array<
		React.ReactElement<{ className?: string }>
	>;
	const content1 = sheetChildren1.find((c) => c?.props?.className);
	assert.ok(content1?.props.className?.includes("w-full"));
	assert.ok(content1?.props.className?.includes("sm:max-w-[min(920px,92vw)]"));

	const el2 = Drawer({
		open: true,
		onOpenChange: () => {},
		title: "Attempt",
		level: 2,
		children: React.createElement("div", null, "body"),
	}) as React.ReactElement<{
		children: React.ReactNode[];
	}>;
	const sheetChildren2 = React.Children.toArray(el2.props.children) as Array<
		React.ReactElement<{ className?: string }>
	>;
	const content2 = sheetChildren2.find((c) => c?.props?.className);
	assert.ok(content2?.props.className?.includes("w-full"));
	assert.ok(content2?.props.className?.includes("sm:max-w-[min(820px,88vw)]"));

	const elOverride = Drawer({
		open: true,
		onOpenChange: () => {},
		title: "Custom",
		className: "sm:max-w-[640px]",
		children: React.createElement("div", null, "body"),
	}) as React.ReactElement<{
		children: React.ReactNode[];
	}>;
	const sheetChildrenOverride = React.Children.toArray(
		elOverride.props.children,
	) as Array<React.ReactElement<{ className?: string }>>;
	const contentOverride = sheetChildrenOverride.find(
		(c) => c?.props?.className,
	);
	assert.ok(contentOverride?.props.className?.includes("sm:max-w-[640px]"));
	assert.ok(
		!contentOverride?.props.className?.includes("sm:max-w-[min(920px,92vw)]"),
	);
});
