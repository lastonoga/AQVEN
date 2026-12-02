/**
 * Shared agent declarations for the project.
 * Declare model, instructions, explicit temperature, reasoning effort, and
 * provider pinning/routing in one place; clone variants via `.with(...)`.
 */
import { defineAgent } from "@aqven/patterns";
import { pinOpenRouter, routeOpenRouter } from "./providers";

export const MODEL_ID = "deepseek/deepseek-v4.1-flash-1017";
export const PROVIDER_ID = "deepinfra/fp8";

export const exampleAgent = defineAgent({
	name: "support-triage",
	model: MODEL_ID,
	instructions:
		"Triage incoming SaaS support tickets with accurate severity priority, team queue, and shared root-cause incidentGroup slugs. Structured JSON output only.",
	providerOptions: pinOpenRouter(PROVIDER_ID, { reasoningEffort: "none" }),
	callDefaults: { temperature: 0 },
});

export const exampleStrictAgent = exampleAgent.with({
	name: "support-triage-strict",
	providerOptions: pinOpenRouter(PROVIDER_ID, { reasoningEffort: "low" }),
});

export const exampleProdAgent = exampleAgent.with({
	name: "support-triage-prod",
	providerOptions: routeOpenRouter({
		order: [PROVIDER_ID],
		quantizations: ["bf16", "fp8"],
		reasoningEffort: "none",
	}),
});
