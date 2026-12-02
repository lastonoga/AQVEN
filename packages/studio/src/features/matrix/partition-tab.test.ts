import assert from "node:assert/strict";
import { test } from "node:test";
import { entityRepSquares } from "@/features/shared/item-drawer";
import { MATRIX_REPORT } from "@/mocks/fixtures";
import type { PartitionReport, StabilityReport } from "@aqven/shared";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PartitionTab } from "./partition-tab";

test("PartitionTab and EntityDrawer derive rep numbers from heatmap.runIds when Rep 1 errored", () => {
	const basePartition = MATRIX_REPORT.partitionReport;
	assert.ok(basePartition && basePartition.status === "ok");

	const r1 = {
		...MATRIX_REPORT.runs[0],
		runId: "run-err-1",
		rep: 1,
		status: "error" as const,
	};
	const r2 = {
		...MATRIX_REPORT.runs[1],
		runId: "run-done-2",
		rep: 2,
		status: "done" as const,
	};
	const r3 = {
		...MATRIX_REPORT.runs[2],
		runId: "run-done-3",
		rep: 3,
		status: "done" as const,
	};

	const partition: PartitionReport = {
		...basePartition,
		heatmap: {
			runIds: [r2.runId, r3.runId],
			values: [
				[1, 0.5],
				[0.5, 1],
			],
		},
		pairs: [
			{
				aRunId: r2.runId,
				bRunId: r3.runId,
				ari: 0.5,
				f1: 0.6,
				intersectionSize: 2,
				degenerate: false,
			},
		],
		entities: [
			{
				entityId: "entity-alpha",
				fields: { name: "entity-alpha", kind: "unit", group: "grp-a" },
				meanJaccard: 0.5,
				minJaccard: 0.5,
				exactNeighborhoodAllRuns: false,
			},
		],
		memberships: [
			{
				entityId: "entity-alpha",
				fields: { name: "entity-alpha", kind: "unit", group: "grp-a" },
				clusters: ["grp-a", "grp-b"],
			},
			{
				entityId: "entity-beta",
				fields: { name: "entity-beta", kind: "unit", group: "grp-a" },
				clusters: ["grp-a", null],
			},
		],
		resolutions: [],
		runShapes: [
			{ runId: r2.runId, itemCount: 2, clusterCount: 1, degenerate: false },
			{ runId: r3.runId, itemCount: 1, clusterCount: 1, degenerate: false },
		],
	};

	const report: StabilityReport = {
		...MATRIX_REPORT,
		runs: [r1, r2, r3],
		partitionReport: partition,
	};

	const html = renderToStaticMarkup(
		React.createElement(PartitionTab, { report }),
	);
	assert.ok(html.includes("Rep 2: present in group grp-a"));
	assert.ok(html.includes("Rep 3: absent in group grp-a"));
	assert.ok(html.includes('Rep 3: absent"'));
	assert.ok(!html.includes("Rep 1: present"));

	const { reps } = entityRepSquares(
		partition.memberships[0],
		partition,
		report.runs,
	);
	assert.deepEqual(
		reps.map((r) => ({ n: r.n, group: r.group })),
		[
			{ n: 2, group: "grp-a" },
			{ n: 3, group: "grp-b" },
		],
	);
});
