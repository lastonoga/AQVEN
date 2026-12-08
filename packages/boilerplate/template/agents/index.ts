/**
 * Shared agent declarations for the project.
 * Pass typed AI SDK `LanguageModel` instances directly; clone variants via `.with(...)`.
 */
import { defineAgent } from "@aqven/patterns";
import { pinnedOpenRouterModel, routedOpenRouterModel } from "./providers";

export const MODEL_ID = "deepseek/deepseek-v4.1-flash-1017";
export const PROVIDER_ID = "deepinfra/fp8";

export const exampleAgent = defineAgent({
	name: "support-triage",
	model: pinnedOpenRouterModel(MODEL_ID, PROVIDER_ID, {
		reasoningEffort: "none",
	}),
	instructions:
		"Triage incoming SaaS support tickets with accurate severity priority, team queue, and shared root-cause incidentGroup slugs. Structured JSON output only.",
	callDefaults: { temperature: 0 },
});

export const exampleStrictAgent = exampleAgent.with({
	name: "support-triage-strict",
	model: pinnedOpenRouterModel(MODEL_ID, PROVIDER_ID, {
		reasoningEffort: "low",
	}),
});

export const exampleProdAgent = exampleAgent.with({
	name: "support-triage-prod",
	model: routedOpenRouterModel(MODEL_ID, {
		order: [PROVIDER_ID],
		quantizations: ["bf16", "fp8"],
		reasoningEffort: "none",
	}),
});
