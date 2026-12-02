import assert from "node:assert/strict";
import { test } from "node:test";
import { RUN_KINDS } from "@aqven/db/enums";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EntityHeader } from "../src/components/core/entity-header";
import { StatusBadge } from "../src/components/core/status-badge";

function renderHeader(status: string, kind?: string) {
	return renderToStaticMarkup(
		createElement(EntityHeader, { title: "Run test", status, kind }),
	).replace(/<!-- -->/g, "");
}

function titleStatusGroup(html: string) {
	const match = html.match(
		/<div data-slot="entity-title-status"[^>]*>([\s\S]*?)<\/div>/,
	);
	assert.ok(match, "title has one explicit status group");
	return match[1];
}

function badgeDomains(html: string) {
	return [...html.matchAll(/data-domain="([^"]+)"/g)].map((match) => match[1]);
}

test("terminal smoke kind is immediately beside status, with no duplicate", () => {
	const group = titleStatusGroup(renderHeader("done", "smoke"));
	assert.deepEqual(badgeDomains(group), ["run", "runKind"]);
	assert.ok(group.includes("Done") && group.includes("Smoke"));

	const statusStart = group.indexOf('data-domain="run"');
	const statusEnd = group.indexOf("</span>", statusStart) + "</span>".length;
	assert.match(
		group.slice(statusEnd),
		/^<span(?=[^>]*data-domain="runKind")[^>]*>/,
		"kind badge is the next sibling after the terminal status badge",
	);
});

test("running smoke keeps the same status-then-kind order", () => {
	const group = titleStatusGroup(renderHeader("running", "smoke"));
	assert.deepEqual(badgeDomains(group), ["run", "runKind"]);
	assert.ok(group.includes("Running") && group.includes("Smoke"));
});

test("every run kind from the enum renders as a known, visible badge", () => {
	const expected = {
		smoke: { label: "Smoke", tone: "warning" },
		full: { label: "Full", tone: "neutral" },
	} as const;
	for (const kind of RUN_KINDS) {
		const group = titleStatusGroup(renderHeader("done", kind));
		assert.ok(group.includes(`data-domain="runKind"`));
		assert.ok(group.includes(`data-tone="${expected[kind].tone}"`));
		assert.ok(group.includes(expected[kind].label));
		assert.ok(!group.includes("data-unknown="));
	}
});

test("unknown run kind stays visible as a neutral raw-value badge", () => {
	const html = renderToStaticMarkup(
		createElement(StatusBadge, { domain: "runKind", value: "future_kind" }),
	).replace(/<!-- -->/g, "");
	assert.ok(html.includes('data-domain="runKind"'));
	assert.ok(html.includes('data-tone="neutral"'));
	assert.ok(html.includes('data-unknown="true"'));
	assert.ok(html.includes("future_kind"));
});

test("headers without a kind keep their existing single status badge", () => {
	const group = titleStatusGroup(renderHeader("done"));
	assert.deepEqual(badgeDomains(group), ["run"]);
});
