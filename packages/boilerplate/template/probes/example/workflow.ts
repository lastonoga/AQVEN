/** Workflow: pure prepared items in, structured decisions + incident clusters out. */
import { defineWorkflow } from "@aqven/patterns";
import * as R from "remeda";
import { classifyItems } from "./inferences";
import {
	type Priority,
	exampleConfigSchema,
	exampleInputSchema,
	exampleResultSchema,
} from "./schema";

const PRIORITY_RANK: Record<Priority, number> = {
	urgent: 3,
	normal: 2,
	low: 1,
};

export const exampleWorkflow = defineWorkflow({
	id: "example.classify",
	name: "Support Ticket Triage & Incident Clustering",
	input: exampleInputSchema,
	result: exampleResultSchema,
	config: exampleConfigSchema,
	inferences: { classifyItems },
	build: (deps, { chain, config }) =>
		chain
			.andAgent({
				id: "classify-tickets",
				inference: deps.classifyItems,
				map: (llmOutput, { initialInput }) => ({
					universe: initialInput.items.map((item) => item.id),
					records: llmOutput.decisions,
				}),
			})
			.andThen({
				id: "rollup-incidents",
				pattern: "reduce",
				execute: async ({ data }) => {
					const grouped = R.groupBy(
						data.records,
						(record) => record.incidentGroup,
					);
					const clusters = Object.entries(grouped).map(([group, members]) => {
						const top =
							R.firstBy(members, [
								(m) => PRIORITY_RANK[m.priority],
								"desc",
							]) ?? members[0];
						return {
							incidentGroup: group,
							queue: top.queue,
							highestPriority: top.priority,
							ticketIds: members.map((m) => m.itemId),
						};
					});
					return {
						universe: data.universe,
						records: data.records,
						clusters,
						labelThreshold: config.labelThreshold,
					};
				},
			}),
});
