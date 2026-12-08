import assert from "node:assert/strict";
import test from "node:test";
import { statusMeta } from "@/lib/tones";
import { computePipelineDagColumns } from "./pipeline-dag-graph";

test("computePipelineDagColumns places sequential chains and parallel branches in exact topological columns", () => {
	const layout = computePipelineDagColumns({
		nodes: [
			{
				id: "site.collect",
				kind: "probe",
				label: "site.collect",
				dependsOn: [],
			},
			{
				id: "zone.extract",
				kind: "probe",
				label: "zone.extract",
				dependsOn: ["site.collect"],
			},
			{
				id: "zone.group",
				kind: "probe",
				label: "zone.group",
				dependsOn: ["zone.extract"],
			},
			{
				id: "zone.images",
				kind: "probe",
				label: "zone.images",
				branchGroup: "enrich",
				branchKey: "images",
				dependsOn: ["zone.group"],
			},
			{
				id: "service.extract",
				kind: "probe",
				label: "service.extract",
				branchGroup: "enrich",
				branchKey: "services",
				dependsOn: ["zone.group"],
			},
			{
				id: "service.prepare",
				kind: "probe",
				label: "service.prepare",
				branchGroup: "enrich",
				branchKey: "services",
				dependsOn: ["service.extract"],
			},
			{
				id: "assemble",
				kind: "step",
				label: "assemble",
				dependsOn: ["zone.images", "service.prepare"],
			},
		],
		edges: [],
	});

	assert.deepEqual(
		layout.columns.map((col) => col.map((n) => n.id)),
		[
			["site.collect"],
			["zone.extract"],
			["zone.group"],
			["zone.images", "service.extract"],
			["service.prepare"],
			["assemble"],
		],
	);
});

test("statusMeta resolves suspended, pipelineRun, and pipelineStage tones from @aqven/db/enums without dropping unknowns", () => {
	assert.equal(statusMeta("run", "suspended").tone, "warning");
	assert.equal(statusMeta("step", "suspended").tone, "warning");
	assert.equal(statusMeta("pipelineRun", "suspended").tone, "warning");
	assert.equal(statusMeta("pipelineStage", "blocked").tone, "error");
	assert.equal(
		statusMeta("pipelineStage", "future_unknown_state").tone,
		"neutral",
	);
	assert.equal(
		statusMeta("pipelineStage", "future_unknown_state").label,
		"future_unknown_state",
	);
});
