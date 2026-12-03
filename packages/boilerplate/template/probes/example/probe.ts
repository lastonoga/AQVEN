/** Probe: prepareInput + workflow + typed stability, partition & Golden evaluation. */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { exactMatcher, normalizedMatcher } from "@aqven/matching";
import { prepareJsonItems } from "@aqven/patterns";
import { check, defineProbe, metric } from "@aqven/runtime";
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
			check.setCover<ExampleResult>({
				name: "ticket-id-conservation",
				mode: "bijection",
				expected: ({ result }) => result.universe,
				observed: ({ result }) => result.records.map((r) => r.itemId),
			}),
			check.everyItem<ExampleResult, ExampleResult["records"][number]>({
				name: "nonempty-incident-clusters",
				items: ({ result }) => result.records,
				key: (r) => r.itemId,
				where: (r) => r.incidentGroup.trim().length > 0,
			}),
			check.attempts({ maxFailed: 0, maxRunaway: 0 }),
		],
		metrics: [
			metric.errorRate(),
			metric.scalar<ExampleResult>({
				name: "urgent-tickets",
				primary: true,
				value: ({ result }) =>
					result.records.filter((r) => r.priority === "urgent").length,
			}),
			metric.scalar<ExampleResult>({
				name: "incident-clusters",
				value: ({ result }) => result.clusters.length,
			}),
			metric.distribution<ExampleResult, ExampleResult["records"][number]>({
				name: "priority-distribution",
				items: ({ result }) => result.records,
				by: (r) => r.priority,
				domain: priorityEnum.values,
			}),
		],
	},
});
