/** Prompt: template + typed variable selectors (checked via ExtractVariableNames). */
import { definePrompt } from "@aqven/patterns";
import type { BatchClassifyInput } from "./schema";

export const examplePrompt = definePrompt({
	template: [
		"Triage every incoming support ticket in {{items}}.",
		"Assign priority and routing queue, group tickets sharing the same underlying root cause under one concise kebab-case `incidentGroup` slug, and write a short root-cause `label`.",
	].join("\n\n"),
	vars: {
		items: (input: BatchClassifyInput) => input.items,
	},
});
