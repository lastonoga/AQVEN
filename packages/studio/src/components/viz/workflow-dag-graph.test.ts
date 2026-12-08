import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { StepContract } from "@aqven/shared";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
	type DagCardEdge,
	type DagCardNode,
	WorkflowDagGraph,
	allowedSetKeysOf,
	computeDagLayout,
	probePipelineToDag,
} from "./workflow-dag-graph";

Object.assign(globalThis, { React });

describe("computeDagLayout — Sugiyama virtual lane routing & port separation", () => {
	it("routes multi-column skip-edges in a dedicated virtual lane without slicing intermediate cards", () => {
		const nodes: DagCardNode[] = [
			{ id: "zone.prepare", title: "zone.prepare", badge: "probe" },
			{ id: "zone.images", title: "zone.images", badge: "probe" },
			{
				id: "service.extract-batched",
				title: "service.extract-batched",
				badge: "probe",
			},
			{ id: "service.prepare", title: "service.prepare", badge: "probe" },
			{ id: "assemble-card", title: "assemble-card", badge: "transform" },
		];
		const edges: DagCardEdge[] = [
			{ from: "zone.prepare", to: "zone.images" },
			{ from: "zone.prepare", to: "service.extract-batched" },
			{ from: "service.extract-batched", to: "service.prepare" },
			{ from: "zone.images", to: "assemble-card" },
			{ from: "service.prepare", to: "assemble-card" },
		];

		const layout = computeDagLayout({ nodes, edges });
		const rImages = layout.nodeRects.get("zone.images");
		const rExtract = layout.nodeRects.get("service.extract-batched");
		const rPrepare = layout.nodeRects.get("service.prepare");
		const rAssemble = layout.nodeRects.get("assemble-card");

		assert.ok(rImages && rExtract && rPrepare && rAssemble);
		assert.equal(rPrepare.y, rExtract.y);
		assert.ok(rImages.y + rImages.h < rPrepare.y);

		const skipRoute = layout.edgeRoutes.find(
			(r) => r.edge.from === "zone.images" && r.edge.to === "assemble-card",
		);
		assert.ok(skipRoute);
		const yCoords = [...skipRoute.d.matchAll(/[MLC]\s+[\d.]+\s+([\d.]+)/g)].map(
			(m) => Number(m[1]),
		);
		assert.ok(yCoords.length >= 2);
		assert.ok(Math.min(...yCoords) < rPrepare.y);

		const fanIn = layout.edgeRoutes.filter(
			(r) => r.edge.to === "assemble-card",
		);
		assert.equal(fanIn.length, 2);
		assert.notEqual(fanIn[0]?.yEnd, fanIn[1]?.yEnd);
		for (const route of fanIn) {
			assert.ok(route.xTip < rAssemble.x);
		}
	});
});

describe("probePipelineToDag — inline nested sub-workflow containers", () => {
	const mkStep = (
		partial: Pick<StepContract, "id" | "pattern"> & Partial<StepContract>,
	): StepContract => ({
		purpose: partial.id,
		inputSchema: null,
		outputSchema: null,
		...partial,
	});

	it("expands diverge (with -result), converge (with -prepare), critic-loop (with revise arc), and batch inline inside parent group frames", () => {
		const steps: StepContract[] = [
			mkStep({ id: "pre-pass", pattern: "adapt" }),
			mkStep({
				id: "zone-divergent",
				pattern: "diverge",
				llm: true,
				children: [
					mkStep({
						id: "zone-divergent-glm",
						pattern: "agent",
						llm: true,
						agent: "zone-prepare",
						allowedSets: ["evidenceId"],
					}),
					mkStep({
						id: "zone-divergent-deepseek",
						pattern: "agent",
						llm: true,
						agent: "zone-prepare-deepseek",
						allowedSets: ["evidenceId"],
					}),
					mkStep({ id: "zone-divergent-result", pattern: "task" }),
				],
			}),
			mkStep({
				id: "converge",
				pattern: "converge",
				children: [mkStep({ id: "converge-prepare", pattern: "embed" })],
			}),
			mkStep({
				id: "critic-loop",
				pattern: "critic-loop",
				llm: true,
				children: [
					mkStep({ id: "critic-loop-initial", pattern: "critic-initial" }),
					mkStep({
						id: "critic",
						pattern: "agent",
						llm: true,
						agent: "zone-prepare-critic",
						allowedSets: ["zoneId"],
					}),
					mkStep({
						id: "writer",
						pattern: "agent",
						llm: true,
						agent: "zone-prepare",
						allowedSets: ["zoneId"],
					}),
					mkStep({ id: "critic-loop-finalize", pattern: "task" }),
				],
			}),
			mkStep({
				id: "extract",
				pattern: "batch",
				llm: true,
				agent: "service-extractor",
				children: [mkStep({ id: "extract-item", pattern: "func" })],
			}),
			mkStep({ id: "collect", pattern: "reduce" }),
		];

		const dag = probePipelineToDag(steps);

		// Every single real execution step (including zone-divergent-result, converge-prepare, critic/writer, extract-item) is on the main canvas
		assert.deepEqual(
			dag.nodes.map((n) => n.id),
			[
				"pre-pass",
				"zone-divergent-glm",
				"zone-divergent-deepseek",
				"zone-divergent-result",
				"converge-prepare",
				"converge",
				"critic-loop-initial",
				"critic",
				"writer",
				"critic-loop-finalize",
				"extract-item",
				"collect",
			],
		);

		// All 4 composite parents are rendered as inline group containers (never duplicated as fake sequential steps)
		assert.deepEqual(
			dag.groups.map((g) => g.title),
			["zone-divergent", "converge", "critic-loop", "extract"],
		);

		// Parallel branches fan out from pre-pass and join into zone-divergent-result, which wires into converge-prepare -> converge
		assert.ok(
			dag.edges.some(
				(e) => e.from === "pre-pass" && e.to === "zone-divergent-glm",
			),
		);
		assert.ok(
			dag.edges.some(
				(e) => e.from === "pre-pass" && e.to === "zone-divergent-deepseek",
			),
		);
		assert.ok(
			dag.edges.some(
				(e) =>
					e.from === "zone-divergent-glm" && e.to === "zone-divergent-result",
			),
		);
		assert.ok(
			dag.edges.some(
				(e) =>
					e.from === "zone-divergent-deepseek" &&
					e.to === "zone-divergent-result",
			),
		);
		assert.ok(
			dag.edges.some(
				(e) =>
					e.from === "zone-divergent-result" && e.to === "converge-prepare",
			),
		);
		assert.ok(
			dag.edges.some(
				(e) => e.from === "converge-prepare" && e.to === "converge",
			),
		);

		// Critic-loop revise loopback arc is present right on the main canvas and enclosed inside the critic-loop group box
		const loopEdge = dag.edges.find((e) => e.loopback);
		assert.ok(loopEdge);
		assert.equal(loopEdge.from, "writer");
		assert.equal(loopEdge.to, "critic");
		assert.equal(loopEdge.label, "revise");

		const layout = computeDagLayout({
			nodes: dag.nodes,
			edges: dag.edges,
			groups: dag.groups,
		});
		const criticGroupRect = [...layout.groupRects.values()].find(
			(g) => g.group.title === "critic-loop",
		);
		const loopRoute = layout.edgeRoutes.find((r) => r.edge.loopback);
		assert.ok(criticGroupRect && loopRoute?.labelPos);
		assert.ok(criticGroupRect.y >= 16);
		assert.ok(
			criticGroupRect.y + criticGroupRect.h > loopRoute.labelPos.y,
			"critic-loop group box encloses its revise loopback arc",
		);

		// No two top-level sibling group rectangles overlap horizontally
		const groupList = [...layout.groupRects.values()].sort((a, b) => a.x - b.x);
		for (let i = 1; i < groupList.length; i++) {
			const prev = groupList[i - 1];
			const curr = groupList[i];
			if (prev && curr) {
				assert.ok(
					prev.x + prev.w < curr.x,
					`Group ${prev.group.title} must not overlap ${curr.group.title}`,
				);
			}
		}

		const html = renderToStaticMarkup(
			createElement(WorkflowDagGraph, {
				nodes: dag.nodes,
				edges: dag.edges,
				groups: dag.groups,
				selectedNodeId: "critic-loop",
			}),
		);
		assert.ok(html.includes('data-probe-step-group="zone-divergent"'));
		assert.ok(html.includes('data-probe-step-group="critic-loop"'));
		assert.ok(html.includes('data-probe-step-node="zone-divergent-result"'));
		assert.ok(html.includes('data-probe-step-node="converge-prepare"'));
		assert.ok(html.includes("set:evidenceId"));
		assert.ok(!html.includes("allowed:0"));
	});

	it("allowedSetKeysOf handles both string[] and Record<string, string[]>", () => {
		assert.deepEqual(allowedSetKeysOf(["zoneId", "evidenceId"]), [
			"zoneId",
			"evidenceId",
		]);
		assert.deepEqual(
			allowedSetKeysOf({ zoneId: ["z1", "z2"] } as unknown as string[]),
			["zoneId"],
		);
		assert.deepEqual(allowedSetKeysOf(undefined), []);
	});
});
