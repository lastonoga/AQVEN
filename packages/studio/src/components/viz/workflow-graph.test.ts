import assert from "node:assert/strict";
import { test } from "node:test";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { WorkflowGraph, type WorkflowNode } from "./workflow-graph";

/* tsx's standalone node transform is classic JSX; Vite uses automatic JSX. */
Object.assign(globalThis, { React });

const steps = (count: number): WorkflowNode[] =>
	Array.from({ length: count }, (_, index) => ({
		id: `step-${index + 1}`,
		pattern: "test",
	}));

function sequence(html: string): string[] {
	return [...html.matchAll(/data-workflow-(?:node|terminal)="([^"]+)"/g)].map(
		(match) => match[1]?.replaceAll("&gt;", ">") ?? "",
	);
}

function edges(html: string): string[] {
	return [...html.matchAll(/data-workflow-edge="([^"]+)"/g)].map(
		(match) => match[1]?.replaceAll("&gt;", ">") ?? "",
	);
}

for (const count of [1, 2, 8, 17]) {
	test(`graph renders a true ${count}-node sequence followed by one terminal`, () => {
		const input = steps(count);
		const html = renderToStaticMarkup(
			createElement(WorkflowGraph, { steps: input }),
		);
		assert.deepEqual(sequence(html), [...input.map((step) => step.id), "end"]);
		const chain = [...input.map((step) => step.id), "end"];
		assert.deepEqual(
			edges(html),
			chain.slice(1).map((to, index) => `${chain[index]}->${to}`),
		);
	});
}

test("foreach nesting remains attached inline before next sibling without adding a second terminal", () => {
	const html = renderToStaticMarkup(
		createElement(WorkflowGraph, {
			steps: [
				{
					id: "parent",
					pattern: "foreach",
					children: [{ id: "child", pattern: "test" }],
				},
				{ id: "next", pattern: "test" },
			],
		}),
	);
	assert.match(html, /data-workflow-foreach="parent"/);
	assert.match(html, /data-workflow-node="child"/);
	assert.match(html, /foreach: parent \(per item\)/);
	assert.match(html, /foreach, 1 step/);
	assert.equal((html.match(/data-workflow-terminal="end"/g) ?? []).length, 1);
	assert.deepEqual(edges(html), ["parent->next", "next->end"]);
	const parentIdx = html.indexOf('data-workflow-node="parent"');
	const childIdx = html.indexOf('data-workflow-node="child"');
	const nextIdx = html.indexOf('data-workflow-node="next"');
	const endIdx = html.indexOf('data-workflow-terminal="end"');
	assert.ok(parentIdx < childIdx && childIdx < nextIdx && nextIdx < endIdx);
});

test("parallel subgraphs render branches side-by-side without sibling edges and support trailing result node", () => {
	const html = renderToStaticMarkup(
		createElement(WorkflowGraph, {
			steps: [
				{ id: "prepare", pattern: "func" },
				{
					id: "fanout",
					pattern: "diverge",
					children: [
						{ id: "branch-a", pattern: "task", llm: true },
						{ id: "branch-b", pattern: "task", llm: true },
						{ id: "fanout-result", pattern: "reduce" },
					],
				},
				{ id: "after", pattern: "func" },
			],
		}),
	);
	assert.match(html, /parallel: fanout/);
	assert.match(html, /diverge, 3 steps/);
	assert.doesNotMatch(html, /data-workflow-foreach="fanout"[\s\S]*foreach/);
	const allEdges = edges(html);
	assert.ok(!allEdges.includes("branch-a->branch-b"));
	assert.ok(allEdges.includes("fanout->fanout-result"));
	assert.ok(allEdges.includes("prepare->fanout"));
	assert.ok(allEdges.includes("fanout->after"));
	assert.ok(allEdges.includes("after->end"));
	const fanoutSubIdx = html.indexOf('data-workflow-foreach="fanout"');
	const afterIdx = html.indexOf('data-workflow-node="after"');
	const endIdx = html.indexOf('data-workflow-terminal="end"');
	assert.ok(fanoutSubIdx < afterIdx && afterIdx < endIdx);
});

test("critic-loop and merge subgraphs use honest pattern labels and sequential loop iterations", () => {
	const html = renderToStaticMarkup(
		createElement(WorkflowGraph, {
			steps: [
				{
					id: "review",
					pattern: "critic-loop",
					children: [
						{ id: "review-initial", pattern: "func" },
						{ id: "review-writer", pattern: "agent", llm: true },
						{ id: "review-critic", pattern: "agent", llm: true },
						{ id: "review-finalize", pattern: "func" },
					],
				},
				{
					id: "join",
					pattern: "converge",
					children: [{ id: "join-prepare", pattern: "func" }],
				},
			],
		}),
	);
	assert.match(html, /loop: review/);
	assert.match(html, /loop iterations/);
	assert.match(html, /critic-loop, 4 steps/);
	assert.match(html, /merge: join/);
	assert.match(html, /converge, 1 step/);
	assert.deepEqual(edges(html), [
		"review-initial->review-writer",
		"review-writer->review-critic",
		"review-critic->review-finalize",
		"review->join",
		"join->end",
	]);
});

test("terminal is presentation-only and real nodes remain buttons", () => {
	const html = renderToStaticMarkup(
		createElement(WorkflowGraph, { steps: steps(1) }),
	);
	assert.match(html, /<button[^>]+data-workflow-node="step-1"/);
	assert.doesNotMatch(html, /<button[^>]+data-workflow-terminal=/);
	assert.match(html, /data-workflow-terminal="end"/);
});
