/** Schemas of this probe (single source of truth; types via z.infer). */
import {
	allowedField,
	nonBlankString,
	promptedEnum,
} from "@aqven/patterns";
import { z } from "zod";
import { exampleItemSchema } from "../../schemas/index";

export const priorityEnum = promptedEnum("priority", [
	{
		value: "urgent",
		description:
			"Production outage, authentication lockout, or payment/checkout failure blocking customers.",
	},
	{
		value: "normal",
		description:
			"Functional bug or workflow degradation with an available workaround or limited blast radius.",
	},
	{
		value: "low",
		description:
			"Visual polish, cosmetic feedback, or non-blocking feature request.",
	},
]);
export type Priority = z.infer<typeof priorityEnum.schema>;

export const queueEnum = promptedEnum("queue", [
	{
		value: "payments",
		description: "Payment processing, Stripe webhooks, and checkout activation.",
	},
	{
		value: "identity",
		description: "SSO, SAML, OAuth, session tokens, and workspace access.",
	},
	{
		value: "billing",
		description: "Invoices, tax/VAT formatting, receipts, and plan documents.",
	},
	{
		value: "platform",
		description: "Data imports, batch jobs, API limits, and background workers.",
	},
	{
		value: "product",
		description: "UI components, theming, navigation, and UX enhancements.",
	},
]);
export type Queue = z.infer<typeof queueEnum.schema>;

export const recordDecisionSchema = z
	.object({
		itemId: allowedField("itemId"),
		rationale: nonBlankString,
		priority: priorityEnum.schema,
		queue: queueEnum.schema,
		incidentGroup: nonBlankString,
		label: nonBlankString,
	})
	.strict();
export type RecordDecision = z.infer<typeof recordDecisionSchema>;

export const batchClassifyInputSchema = z.object({
	items: z.array(exampleItemSchema),
});
export type BatchClassifyInput = z.infer<typeof batchClassifyInputSchema>;

export const batchClassifyOutputSchema = z
	.object({
		decisions: z.array(recordDecisionSchema),
	})
	.strict();
export type BatchClassifyOutput = z.infer<typeof batchClassifyOutputSchema>;

export const incidentClusterSummarySchema = z
	.object({
		incidentGroup: z.string(),
		queue: queueEnum.schema,
		highestPriority: priorityEnum.schema,
		ticketIds: z.array(z.string()),
	})
	.strict();

export const exampleConfigSchema = z
	.object({
		labelThreshold: z.number().min(0).max(1).default(0.6),
	})
	.strict();
export type ExampleConfig = z.infer<typeof exampleConfigSchema>;

export const exampleInputSchema = batchClassifyInputSchema;
export type ExampleInput = z.infer<typeof exampleInputSchema>;

export const exampleResultSchema = z
	.object({
		universe: z.array(z.string()),
		records: z.array(recordDecisionSchema),
		clusters: z.array(incidentClusterSummarySchema),
		labelThreshold: z.number().min(0).max(1),
	})
	.strict();
export type ExampleResult = z.infer<typeof exampleResultSchema>;
