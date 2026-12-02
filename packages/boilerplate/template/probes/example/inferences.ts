/** Declarative inference specs (1-arg defineInference + .with() cloning). */
import { defineInference, withCompleteness } from "@aqven/patterns";
import { exampleAgent, exampleStrictAgent } from "../../agents/index";
import { examplePrompt } from "./prompt";
import { batchClassifyInputSchema, batchClassifyOutputSchema } from "./schema";

export const classifyItems = defineInference({
	agent: exampleAgent,
	input: batchClassifyInputSchema,
	prompt: examplePrompt,
	allowedSets: {
		itemId: (input) => input.items.map((item) => item.id),
	},
	output: withCompleteness(batchClassifyOutputSchema, {
		universe: "itemId",
		refs: (output) => output.decisions.map((decision) => decision.itemId),
	}),
});

export const classifyItemsStrict = classifyItems.with({
	agent: exampleStrictAgent,
});
