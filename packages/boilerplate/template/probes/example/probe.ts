/** Probe: prepareInput + workflow + typed stability, partition & Golden evaluation. */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { exactMatcher, normalizedMatcher } from "@aqven/matching";
import { prepareJsonItems } from "@aqven/patterns";
import {
	defineProbe,
	errorRate,
	exactCoverCheck,
	fail,
	pass,
} from "@aqven/runtime";
import * as R from "remeda";
import type { ExampleItem } from "../../schemas/index";
import {
	type ExampleResult,
	type Priority,
	type Queue,
	priorityEnum,
	queueEnum,
} from "./schema";
import { exampleWorkflow } from "./workflow";

const goldenAbsPath = fileURLToPath(
	new URL("../../datasets/golden/example-golden.json", import.meta.url),
);
const goldenRel = path.relative(process.cwd(), goldenAbsPath);
const goldenFile =
	goldenRel && !goldenRel.startsWith("..") ? goldenRel : goldenAbsPath;

export const probe = defineProbe({
	// `id` defaults to `workflow.id` ("example.classify") when omitted.
	version: 1,
	description:
		"Triage support tickets by priority and queue, and partition related tickets into root-cause incident clusters.",
	workflow: exampleWorkflow,
	prepareInput: prepareJsonItems<{ items: ExampleItem[] }, ExampleItem>({
		select: (dataset) => dataset.items,
	}),
	stability: {
		items: (result) =>
			result.records.map((record) => ({
				kind: "ticket" as const,
				itemId: record.itemId,
				priority: record.priority,
				queue: record.queue,
				incidentGroup: record.incidentGroup,
				label: record.label,
			})),
		identity: "itemId",
		fields: {
			kind: exactMatcher(),
			itemId: exactMatcher(),
			priority: exactMatcher(),
			queue: exactMatcher(),
			incidentGroup: normalizedMatcher(),
			label: normalizedMatcher({ threshold: 0.5 }),
		},
		partition: {
			of: "ticket",
			clusterBy: "incidentGroup",
		},
	},
	golden: {
		file: goldenFile,
		adapt: (
			payload: {
				itemId?: string;
				priority?: Priority;
				queue?: Queue;
				incidentGroup?: string;
				label?: string;
			},
			itemKey,
		) => ({
			kind: "ticket" as const,
			itemId: payload.itemId ?? itemKey,
			priority: priorityEnum.schema.safeParse(payload.priority).success
				? (payload.priority as Priority)
				: "normal",
			queue: queueEnum.schema.safeParse(payload.queue).success
				? (payload.queue as Queue)
				: "platform",
			incidentGroup: payload.incidentGroup ?? "unassigned",
			label: payload.label ?? itemKey,
		}),
	},
	evaluate: {
		checks: [
			exactCoverCheck<ExampleResult>({
				name: "ticket-id-conservation",
				universe: ({ result }) => result.universe,
				refs: ({ result }) => result.records.map((record) => record.itemId),
			}),
			{
				name: "nonempty-incident-clusters",
				run: ({ result }) => {
					const invalid = result.records
						.filter((record) => record.incidentGroup.trim().length === 0)
						.map((record) => record.itemId);
					return invalid.length === 0 ? pass() : fail({ invalid });
				},
			},
		],
		metrics: [
			errorRate(),
			{
				name: "urgent-tickets",
				primary: true,
				run: ({ result }) =>
					result.records.filter((record) => record.priority === "urgent")
						.length,
			},
			{
				name: "incident-clusters",
				run: ({ result }) => result.clusters.length,
			},
			{
				name: "priority-counts",
				run: ({ result }) =>
					R.countBy(result.records, (record) => record.priority),
			},
		],
	},
});
