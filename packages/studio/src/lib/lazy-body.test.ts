import assert from "node:assert/strict";
import { test } from "node:test";
import { LlmMessageTrace } from "@/features/run/llm-message-trace";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LazyJsonViewer } from "./lazy-body";

function renderHtml(node: React.ReactElement): string {
	return renderToStaticMarkup(node).replace(/<!-- -->/g, "");
}

test("LazyJsonViewer with LazyBodyRef and defaultOpen={false} renders click-to-load badge without fetching", () => {
	const originalFetch = globalThis.fetch;
	let fetchCalls = 0;
	globalThis.fetch = (() => {
		fetchCalls += 1;
		throw new Error("fetch must not be called while collapsed");
	}) as typeof fetch;

	try {
		const html = renderHtml(
			React.createElement(LazyJsonViewer, {
				data: {
					__blob: {
						href: "/api/runs/run-1/steps/row-1/io",
						sizeBytes: 12_345,
						field: "inputJson",
					},
				},
				title: "input_json",
				defaultOpen: false,
			}),
		);
		assert.equal(fetchCalls, 0);
		assert.ok(html.includes("input_json"));
		assert.ok(html.includes("12.1 KB"));
		assert.ok(html.includes("click to load"));
		assert.ok(!html.includes("Loading"));
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("LlmMessageTrace with LazyBodyRef and defaultOpen={false} renders collapsed header without fetching", () => {
	const originalFetch = globalThis.fetch;
	let fetchCalls = 0;
	globalThis.fetch = (() => {
		fetchCalls += 1;
		throw new Error("fetch must not be called while collapsed");
	}) as typeof fetch;

	try {
		const html = renderHtml(
			React.createElement(LlmMessageTrace, {
				data: {
					__blob: {
						href: "/api/runs/run-1/attempts/att-1/bodies",
						sizeBytes: 245_760,
						field: "modelMessages",
					},
				},
				output: {
					__blob: {
						href: "/api/runs/run-1/attempts/att-1/bodies",
						sizeBytes: 4_096,
						field: "parsedJson",
					},
				},
				rawOutput: {
					__blob: {
						href: "/api/runs/run-1/attempts/att-1/bodies",
						sizeBytes: 4_200,
						field: "rawJson",
					},
				},
				defaultOpen: false,
			}),
		);
		assert.equal(fetchCalls, 0);
		assert.ok(html.includes("Messages"));
		assert.ok(!html.includes("Model input"));
		assert.ok(html.includes("240.0 KB"));
		assert.ok(html.includes("click to load"));
		assert.ok(!html.includes("Loading"));
	} finally {
		globalThis.fetch = originalFetch;
	}
});
