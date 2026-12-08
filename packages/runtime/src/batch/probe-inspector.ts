/**
 * Static `$0` ProbeDefinition batch eligibility inspection (tools, custom
 * message builders, model IDs/provider pins, and Zod multimodal schemas).
 */
import { AQVEN_AGENT_META_KEY, type AqvenAgentMeta } from "@aqven/patterns";
import {
	extractRequestedModelId,
	isLanguageModelInstance,
	resolveProviderRouteKey,
} from "../model-spec";
import type { ProbeDefinition } from "../runtime";
import {
	type ExtractedMediaField,
	inspectZodMediaFields,
} from "./media-inspector";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasNonEmptyArray(value: unknown): boolean {
	return Array.isArray(value) && value.length > 0;
}

export interface ExtractedModelRoute {
	readonly modelId?: string;
	readonly providerPin?: string;
}

export interface StageProbeInspection {
	readonly inferenceCount: number;
	readonly hasTools: boolean;
	readonly hasCustomMessages: boolean;
	readonly models: string[];
	readonly modelRoutes: ExtractedModelRoute[];
	readonly mediaFields: ExtractedMediaField[];
}

export function agentDeclaresTools(agent: unknown): boolean {
	if (!agent || typeof agent !== "object") return false;
	const meta = (agent as Record<symbol, unknown>)[AQVEN_AGENT_META_KEY] as
		| AqvenAgentMeta
		| undefined;
	if (meta?.hasToolsOrSubAgents === true) return true;

	const rec = agent as Record<string, unknown>;
	if (typeof rec.tools === "function" || hasNonEmptyArray(rec.tools)) {
		return true;
	}
	if (hasNonEmptyArray(rec.toolkits)) return true;
	if (hasNonEmptyArray(rec.subAgents)) return true;
	if (rec.mcp !== undefined && rec.mcp !== null) return true;

	if (typeof (rec as { getTools?: unknown }).getTools === "function") {
		try {
			const liveTools = (rec as { getTools: () => unknown }).getTools();
			if (hasNonEmptyArray(liveTools)) return true;
		} catch {
			// Ignore runtime-only getters during static pre-flight inspection
		}
	}
	if (typeof (rec as { getSubAgents?: unknown }).getSubAgents === "function") {
		try {
			const liveSubAgents = (
				rec as { getSubAgents: () => unknown }
			).getSubAgents();
			if (hasNonEmptyArray(liveSubAgents)) return true;
		} catch {
			// Ignore runtime-only getters during static pre-flight inspection
		}
	}

	return false;
}

function extractPrimaryModelCandidate(rawModel: unknown): {
	innerModel: unknown;
	entryProviderOptions?: unknown;
} {
	if (Array.isArray(rawModel)) {
		const first =
			rawModel.find(
				(entry) =>
					isPlainRecord(entry) &&
					(entry as { enabled?: unknown }).enabled !== false,
			) ?? rawModel[0];
		if (isPlainRecord(first) && "model" in first) {
			return {
				innerModel: first.model,
				entryProviderOptions: first.providerOptions,
			};
		}
		return { innerModel: first };
	}
	return { innerModel: rawModel };
}

export function inspectProbeForBatch(
	probe: ProbeDefinition,
): StageProbeInspection {
	const workflowInferences = isPlainRecord(probe.workflow?.inferences)
		? probe.workflow.inferences
		: {};
	const directInferences = isPlainRecord(probe.inferences)
		? probe.inferences
		: {};
	const allInferences: Record<string, unknown> = {
		...workflowInferences,
		...directInferences,
	};

	const inferenceEntries = Object.values(allInferences).filter(isPlainRecord);
	let hasTools = false;
	let hasCustomMessages = false;
	const models: string[] = [];
	const seenModels = new Set<string>();
	const modelRoutes: ExtractedModelRoute[] = [];
	const mediaFields: ExtractedMediaField[] = [];
	const seenMedia = new Set<string>();

	const addMediaFromSchema = (schema: unknown) => {
		for (const field of inspectZodMediaFields(schema)) {
			const key = `${field.path}::${field.mediaType}::${field.source}`;
			if (!seenMedia.has(key)) {
				seenMedia.add(key);
				mediaFields.push(field);
			}
		}
	};

	addMediaFromSchema(probe.workflow?.input);
	addMediaFromSchema((probe as { input?: unknown }).input);

	for (const inf of inferenceEntries) {
		if (
			typeof inf.tools === "function" ||
			hasNonEmptyArray(inf.tools) ||
			(inf.mcp !== undefined && inf.mcp !== null) ||
			(isPlainRecord(inf.callOptions) &&
				hasNonEmptyArray(inf.callOptions.tools)) ||
			agentDeclaresTools(inf.agent)
		) {
			hasTools = true;
		}

		if (typeof inf.messages === "function") {
			hasCustomMessages = true;
		}

		addMediaFromSchema(inf.input);

		const agentRec = isPlainRecord(inf.agent) ? inf.agent : undefined;
		const rawModel = inf.model ?? agentRec?.model;
		const modelId = extractRequestedModelId(rawModel);
		if (modelId && !seenModels.has(modelId)) {
			seenModels.add(modelId);
			models.push(modelId);
		}

		const { innerModel, entryProviderOptions } =
			extractPrimaryModelCandidate(rawModel);
		const callProviderOptions = isPlainRecord(inf.callOptions)
			? inf.callOptions.providerOptions
			: undefined;
		const providerPin = resolveProviderRouteKey({
			modelSettings: isLanguageModelInstance(innerModel)
				? innerModel.settings
				: undefined,
			providerOptions:
				callProviderOptions ??
				entryProviderOptions ??
				agentRec?.providerOptions,
			rawModelProvider: isLanguageModelInstance(innerModel)
				? innerModel.provider
				: undefined,
			modelLabel: modelId,
		});

		if (modelId !== undefined || providerPin !== undefined) {
			modelRoutes.push({
				...(modelId !== undefined ? { modelId } : {}),
				...(providerPin !== undefined ? { providerPin } : {}),
			});
		}
	}

	return {
		inferenceCount: inferenceEntries.length,
		hasTools,
		hasCustomMessages,
		models,
		modelRoutes,
		mediaFields,
	};
}
