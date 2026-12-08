/**
 * Pre-flight Zod media schema inspection and provider-agnostic batch readiness
 * analysis for AQVEN `PipelineDefinition`s (`$0`, zero network/LLM calls).
 */
import {
	AQVEN_AGENT_META_KEY,
	type AqvenAgentMeta,
	CONTENT_META_KEY,
	isWithCompleteness,
} from "@aqven/patterns";
import type {
	BatchStageMode,
	PipelineBatchReadinessReport,
	PipelineStageBatchReadiness,
	PipelineStageMediaFieldReport,
} from "@aqven/shared";
import { z } from "zod";
import type {
	AqvenBatchConfig,
	BatchRouteRule,
	BatchTransport,
} from "./batch-types";
import type { AqvenConfig } from "./config";
import {
	extractRequestedModelId,
	isLanguageModelInstance,
	nonEmptyString,
	resolveProviderRouteKey,
} from "./model-spec";
import type { InternalStageOp, PipelineDefinition } from "./pipeline";
import type { ProbeDefinition } from "./runtime";

export type ExtractedMediaSource =
	| "uri"
	| "path"
	| "base64"
	| "inline"
	| "object";

export interface ExtractedMediaField {
	readonly path: string;
	readonly mediaType: string;
	readonly source: ExtractedMediaSource;
}

const VALID_MEDIA_SOURCES = new Set<ExtractedMediaSource>([
	"uri",
	"path",
	"base64",
	"inline",
	"object",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFormattedTextMime(mediaType: string): boolean {
	const normalized = mediaType.trim().toLowerCase();
	return (
		normalized === "text/markdown" ||
		normalized === "text/x-markdown" ||
		normalized === "text/code" ||
		normalized === "text/plain" ||
		normalized.startsWith("text/x-")
	);
}

function decodeJsonPointerSegment(segment: string): string {
	return segment.replace(/~1/g, "/").replace(/~0/g, "~");
}

function resolveJsonSchemaRef(
	ref: string,
	root: Record<string, unknown>,
): { target: Record<string, unknown>; defKey?: string } | undefined {
	if (ref === "#") return { target: root };
	if (!ref.startsWith("#/")) return undefined;
	const segments = ref
		.slice(2)
		.split("/")
		.map((part) => decodeJsonPointerSegment(part));
	let current: unknown = root;
	for (const segment of segments) {
		if (!isPlainRecord(current) || !(segment in current)) {
			return undefined;
		}
		current = current[segment];
	}
	if (!isPlainRecord(current)) return undefined;
	const defKey =
		segments.length === 2 &&
		(segments[0] === "$defs" || segments[0] === "definitions")
			? `${segments[0]}.${segments[1]}`
			: undefined;
	return { target: current, ...(defKey ? { defKey } : {}) };
}

function extractMediaFromJsonSchemaNode(
	node: Record<string, unknown>,
	currentPath: string,
): ExtractedMediaField | undefined {
	const xContent = isPlainRecord(node[CONTENT_META_KEY])
		? node[CONTENT_META_KEY]
		: undefined;
	const rawMediaType =
		typeof node.contentMediaType === "string"
			? node.contentMediaType.trim()
			: typeof xContent?.mediaType === "string"
				? xContent.mediaType.trim()
				: undefined;

	const hasXContent = xContent !== undefined;
	if (!rawMediaType && !hasXContent) return undefined;

	const mediaType = rawMediaType || "application/octet-stream";
	if (isFormattedTextMime(mediaType)) return undefined;

	const rawXSource =
		typeof xContent?.source === "string" ? xContent.source.trim() : undefined;
	const hasObjectFields = isPlainRecord(xContent?.fields);

	let source: ExtractedMediaSource;
	if (
		rawXSource &&
		VALID_MEDIA_SOURCES.has(rawXSource as ExtractedMediaSource)
	) {
		source = rawXSource as ExtractedMediaSource;
	} else if (hasObjectFields) {
		source = "object";
	} else if (node.contentEncoding === "base64") {
		source = "base64";
	} else if (node.format === "uri") {
		source = "uri";
	} else if (node.format === "uri-reference") {
		source = "path";
	} else {
		source = "inline";
	}

	return {
		path: currentPath || "$",
		mediaType,
		source,
	};
}

function walkJsonSchemaForMedia(
	rawNode: unknown,
	root: Record<string, unknown>,
	currentPath: string,
	activeRefs: ReadonlySet<string>,
	visitedDefs: Set<string>,
	seen: Set<string>,
	out: ExtractedMediaField[],
): void {
	if (!isPlainRecord(rawNode)) return;

	let node = rawNode;
	let nextActiveRefs = activeRefs;

	if (typeof rawNode.$ref === "string") {
		const ref = rawNode.$ref;
		if (activeRefs.has(ref)) return;
		const resolved = resolveJsonSchemaRef(ref, root);
		if (!resolved) return;
		if (resolved.defKey) visitedDefs.add(resolved.defKey);
		const nextSet = new Set(activeRefs);
		nextSet.add(ref);
		nextActiveRefs = nextSet;
		// Merge sibling annotations on the $ref wrapper over the target $def node
		const { $ref: _ignoredRef, ...siblingAnnotations } = rawNode;
		node =
			Object.keys(siblingAnnotations).length > 0
				? { ...resolved.target, ...siblingAnnotations }
				: resolved.target;
	}

	const extracted = extractMediaFromJsonSchemaNode(node, currentPath);
	if (extracted) {
		const dedupKey = `${extracted.path}::${extracted.mediaType}::${extracted.source}`;
		if (!seen.has(dedupKey)) {
			seen.add(dedupKey);
			out.push(extracted);
		}
	}

	if (isPlainRecord(node.properties)) {
		for (const [propKey, propSchema] of Object.entries(node.properties)) {
			const childPath = currentPath ? `${currentPath}.${propKey}` : propKey;
			walkJsonSchemaForMedia(
				propSchema,
				root,
				childPath,
				nextActiveRefs,
				visitedDefs,
				seen,
				out,
			);
		}
	}

	if (Array.isArray(node.prefixItems)) {
		for (const [index, itemSchema] of node.prefixItems.entries()) {
			const childPath = currentPath
				? `${currentPath}[${index}]`
				: `$[${index}]`;
			walkJsonSchemaForMedia(
				itemSchema,
				root,
				childPath,
				nextActiveRefs,
				visitedDefs,
				seen,
				out,
			);
		}
	}

	if (Array.isArray(node.items)) {
		for (const [index, itemSchema] of node.items.entries()) {
			const childPath = currentPath
				? `${currentPath}[${index}]`
				: `$[${index}]`;
			walkJsonSchemaForMedia(
				itemSchema,
				root,
				childPath,
				nextActiveRefs,
				visitedDefs,
				seen,
				out,
			);
		}
	} else if (isPlainRecord(node.items)) {
		const childPath = currentPath ? `${currentPath}[]` : "$[]";
		walkJsonSchemaForMedia(
			node.items,
			root,
			childPath,
			nextActiveRefs,
			visitedDefs,
			seen,
			out,
		);
	}

	if (isPlainRecord(node.additionalProperties)) {
		const childPath = currentPath ? `${currentPath}.*` : "$.*";
		walkJsonSchemaForMedia(
			node.additionalProperties,
			root,
			childPath,
			nextActiveRefs,
			visitedDefs,
			seen,
			out,
		);
	}

	for (const combinator of ["anyOf", "oneOf", "allOf"] as const) {
		const branches = node[combinator];
		if (Array.isArray(branches)) {
			for (const branch of branches) {
				walkJsonSchemaForMedia(
					branch,
					root,
					currentPath,
					nextActiveRefs,
					visitedDefs,
					seen,
					out,
				);
			}
		}
	}
}

function walkZodAstFallback(
	rawSchema: unknown,
	currentPath: string,
	visited: Set<unknown>,
	seen: Set<string>,
	out: ExtractedMediaField[],
): void {
	const unwrapped = isWithCompleteness(rawSchema)
		? rawSchema.schema
		: rawSchema;
	if (!(unwrapped instanceof z.ZodType) || visited.has(unwrapped)) return;
	visited.add(unwrapped);

	const metaFn = (unwrapped as { meta?: () => unknown }).meta;
	const meta =
		typeof metaFn === "function" ? metaFn.call(unwrapped) : undefined;
	if (isPlainRecord(meta)) {
		const extracted = extractMediaFromJsonSchemaNode(meta, currentPath);
		if (extracted) {
			const dedupKey = `${extracted.path}::${extracted.mediaType}::${extracted.source}`;
			if (!seen.has(dedupKey)) {
				seen.add(dedupKey);
				out.push(extracted);
			}
		}
	}

	if (unwrapped instanceof z.ZodObject) {
		for (const [propKey, child] of Object.entries(unwrapped.shape)) {
			const nextPath = currentPath ? `${currentPath}.${propKey}` : propKey;
			walkZodAstFallback(child, nextPath, visited, seen, out);
		}
		return;
	}
	if (unwrapped instanceof z.ZodArray) {
		const nextPath = currentPath ? `${currentPath}[]` : "$[]";
		walkZodAstFallback(unwrapped.element, nextPath, visited, seen, out);
		return;
	}
	if (
		unwrapped instanceof z.ZodOptional ||
		unwrapped instanceof z.ZodNullable ||
		unwrapped instanceof z.ZodDefault ||
		unwrapped instanceof z.ZodCatch ||
		unwrapped instanceof z.ZodReadonly
	) {
		walkZodAstFallback(unwrapped.unwrap(), currentPath, visited, seen, out);
		return;
	}
	if (unwrapped instanceof z.ZodPipe) {
		walkZodAstFallback(unwrapped.def.in, currentPath, visited, seen, out);
		walkZodAstFallback(unwrapped.def.out, currentPath, visited, seen, out);
		return;
	}
	if (
		unwrapped instanceof z.ZodUnion ||
		unwrapped instanceof z.ZodDiscriminatedUnion
	) {
		const options = (unwrapped as unknown as { options?: unknown[] }).options;
		if (Array.isArray(options)) {
			for (const opt of options) {
				walkZodAstFallback(opt, currentPath, visited, seen, out);
			}
		}
		return;
	}
	if (unwrapped instanceof z.ZodTuple) {
		for (const [idx, item] of unwrapped.def.items.entries()) {
			const nextPath = currentPath ? `${currentPath}[${idx}]` : `$[${idx}]`;
			walkZodAstFallback(item, nextPath, visited, seen, out);
		}
		if (unwrapped.def.rest) {
			const nextPath = currentPath ? `${currentPath}[]` : "$[]";
			walkZodAstFallback(unwrapped.def.rest, nextPath, visited, seen, out);
		}
		return;
	}
	if (unwrapped instanceof z.ZodRecord) {
		const nextPath = currentPath ? `${currentPath}.*` : "$.*";
		walkZodAstFallback(unwrapped.def.valueType, nextPath, visited, seen, out);
		return;
	}
	if (unwrapped instanceof z.ZodIntersection) {
		walkZodAstFallback(unwrapped.def.left, currentPath, visited, seen, out);
		walkZodAstFallback(unwrapped.def.right, currentPath, visited, seen, out);
	}
}

/**
 * Inspect a Zod v4 schema (or JSON Schema 2020-12 object) and extract every
 * binary/multimodal media field (`mediaUrl`, `mediaPath`, `mediaBase64`,
 * `withContent`, `contentMediaType`, `x-content`), ignoring pure text
 * annotations (`text/markdown`, `text/code`, `text/plain`).
 */
export function inspectZodMediaFields(schema: unknown): ExtractedMediaField[] {
	if (!schema) return [];
	const candidate = isWithCompleteness(schema) ? schema.schema : schema;
	const out: ExtractedMediaField[] = [];
	const seen = new Set<string>();

	let jsonSchemaRoot: Record<string, unknown> | undefined;
	if (candidate instanceof z.ZodType) {
		try {
			const converted = z.toJSONSchema(candidate, {
				unrepresentable: "any",
			});
			if (isPlainRecord(converted)) {
				jsonSchemaRoot = converted;
			}
		} catch {
			walkZodAstFallback(candidate, "", new Set(), seen, out);
			return out;
		}
	} else if (isPlainRecord(candidate)) {
		jsonSchemaRoot = candidate;
	}

	if (!jsonSchemaRoot) return out;

	const visitedDefs = new Set<string>();
	walkJsonSchemaForMedia(
		jsonSchemaRoot,
		jsonSchemaRoot,
		"",
		new Set(),
		visitedDefs,
		seen,
		out,
	);

	// Inspect any unreferenced $defs / definitions in standalone JSON Schemas
	for (const containerKey of ["$defs", "definitions"] as const) {
		const defs = jsonSchemaRoot[containerKey];
		if (!isPlainRecord(defs)) continue;
		for (const [defName, defNode] of Object.entries(defs)) {
			const defRefKey = `${containerKey}.${defName}`;
			if (visitedDefs.has(defRefKey)) continue;
			const pointer = `#/${containerKey}/${defName
				.replace(/~/g, "~0")
				.replace(/\//g, "~1")}`;
			walkJsonSchemaForMedia(
				defNode,
				jsonSchemaRoot,
				defRefKey,
				new Set([pointer]),
				visitedDefs,
				seen,
				out,
			);
		}
	}

	return out;
}

/**
 * Evaluate a single discovered media field against a `BatchTransport`'s
 * modality & delivery capabilities and whether `batch.stageMedia` is configured.
 */
export function evaluateMediaFieldOnTransport(
	field: ExtractedMediaField,
	transport: Pick<BatchTransport, "id" | "capabilities">,
	hasMediaStager: boolean,
): PipelineStageMediaFieldReport {
	const mime = field.mediaType.trim().toLowerCase();
	const caps = transport.capabilities;

	let modalityLabel: "image" | "video" | "audio" | "file";
	let urlCap: boolean;
	let inlineCap: boolean;

	if (mime.startsWith("image/")) {
		modalityLabel = "image";
		urlCap = caps.imageUrls;
		inlineCap = caps.inlineBase64Images;
	} else if (mime.startsWith("video/")) {
		modalityLabel = "video";
		urlCap = caps.videoUrls;
		inlineCap = caps.inlineVideo;
	} else if (mime.startsWith("audio/")) {
		modalityLabel = "audio";
		urlCap = caps.audioUrls;
		inlineCap = caps.inlineAudio;
	} else {
		modalityLabel = "file";
		urlCap = caps.fileUrls;
		inlineCap = caps.inlineBase64Files;
	}

	if (field.source === "uri") {
		if (urlCap) {
			return {
				path: field.path,
				mediaType: field.mediaType,
				source: field.source,
				supportedInBatch: true,
				requiresMediaStager: false,
			};
		}
		const reason = inlineCap
			? `Transport "${transport.id}" does not accept external ${modalityLabel} URLs in batch mode (${field.path}: ${field.mediaType}); pass inline payloads via mediaBase64()/mediaPath() or let onUnsupportedMedia="fallback_sync" route this stage via sync queue.`
			: `Transport "${transport.id}" does not support ${modalityLabel} inputs (${field.mediaType}) in batch mode (${field.path}); let onUnsupportedMedia="fallback_sync" route this stage via sync queue.`;
		return {
			path: field.path,
			mediaType: field.mediaType,
			source: field.source,
			supportedInBatch: false,
			requiresMediaStager: false,
			reason,
		};
	}

	// Non-URI delivery: "base64" | "path" | "inline" | "object"
	if (inlineCap) {
		return {
			path: field.path,
			mediaType: field.mediaType,
			source: field.source,
			supportedInBatch: true,
			requiresMediaStager: false,
		};
	}

	if (urlCap && hasMediaStager) {
		return {
			path: field.path,
			mediaType: field.mediaType,
			source: field.source,
			supportedInBatch: true,
			requiresMediaStager: true,
		};
	}

	if (urlCap && !hasMediaStager) {
		return {
			path: field.path,
			mediaType: field.mediaType,
			source: field.source,
			supportedInBatch: false,
			requiresMediaStager: true,
			reason: `Transport "${transport.id}" requires https:// ${modalityLabel} URLs in batch mode (${field.path}: ${field.mediaType}, source="${field.source}"); configure batch.stageMedia in aqven.config.ts, use mediaUrl(), or let onUnsupportedMedia="fallback_sync" route this stage via sync queue.`,
		};
	}

	return {
		path: field.path,
		mediaType: field.mediaType,
		source: field.source,
		supportedInBatch: false,
		requiresMediaStager: false,
		reason: `Transport "${transport.id}" does not support ${modalityLabel} inputs (${field.mediaType}) in batch mode (${field.path}); let onUnsupportedMedia="fallback_sync" route this stage via sync queue.`,
	};
}

interface ExtractedModelRoute {
	readonly modelId?: string;
	readonly providerPin?: string;
}

interface StageProbeInspection {
	readonly inferenceCount: number;
	readonly hasTools: boolean;
	readonly hasCustomMessages: boolean;
	readonly models: string[];
	readonly modelRoutes: ExtractedModelRoute[];
	readonly mediaFields: ExtractedMediaField[];
}

function hasNonEmptyArray(value: unknown): boolean {
	return Array.isArray(value) && value.length > 0;
}

function agentDeclaresTools(agent: unknown): boolean {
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

function inspectProbeForBatch(probe: ProbeDefinition): StageProbeInspection {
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

	// Inspect workflow-level and probe-level input schemas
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

function lookupTransportByKeyOrId(
	transports: Readonly<Record<string, BatchTransport>>,
	key: string,
): BatchTransport | undefined {
	if (Object.hasOwn(transports, key)) {
		return transports[key];
	}
	return Object.values(transports).find((transport) => transport.id === key);
}

function matchBatchRouteRule(
	routes: Readonly<Record<string, BatchRouteRule>> | undefined,
	route: ExtractedModelRoute,
): { matchedKey: string; rule: BatchRouteRule } | undefined {
	if (!routes) return undefined;
	const candidates: string[] = [];
	if (route.providerPin && route.modelId) {
		candidates.push(`${route.providerPin}|${route.modelId}`);
	}
	if (route.modelId) {
		candidates.push(route.modelId);
	}
	if (route.providerPin) {
		candidates.push(route.providerPin);
	}
	candidates.push("*");

	for (const key of candidates) {
		if (Object.hasOwn(routes, key) && routes[key]) {
			return { matchedKey: key, rule: routes[key] as BatchRouteRule };
		}
	}
	return undefined;
}

function resolveStageTransport(
	batchConfig: AqvenBatchConfig | undefined,
	defaultTransport: BatchTransport | undefined,
	modelRoutes: readonly ExtractedModelRoute[],
):
	| { kind: "ok"; transport: BatchTransport; matchedRule?: BatchRouteRule }
	| { kind: "no_config" }
	| { kind: "route_disabled"; routeKey: string }
	| { kind: "unknown_transport"; transportKey: string; routeKey: string } {
	const transports = batchConfig?.transports ?? {};
	if (Object.keys(transports).length === 0) {
		return { kind: "no_config" };
	}

	const probeRoutes =
		modelRoutes.length > 0 ? modelRoutes : ([{}] as ExtractedModelRoute[]);

	for (const modelRoute of probeRoutes) {
		const matched = matchBatchRouteRule(batchConfig?.routes, modelRoute);
		if (!matched) continue;
		if (matched.rule.enabled === false) {
			return { kind: "route_disabled", routeKey: matched.matchedKey };
		}
		if (nonEmptyString(matched.rule.transport)) {
			const explicitKey = matched.rule.transport as string;
			const resolved = lookupTransportByKeyOrId(transports, explicitKey);
			if (!resolved) {
				return {
					kind: "unknown_transport",
					transportKey: explicitKey,
					routeKey: matched.matchedKey,
				};
			}
			return {
				kind: "ok",
				transport: resolved,
				matchedRule: matched.rule,
			};
		}
		if (defaultTransport) {
			return {
				kind: "ok",
				transport: defaultTransport,
				matchedRule: matched.rule,
			};
		}
	}

	if (defaultTransport) {
		return { kind: "ok", transport: defaultTransport };
	}
	return { kind: "no_config" };
}

/**
 * Statically verify whether every stage of a `PipelineDefinition` is ready for
 * asynchronous batch execution under `config?.batch`, classifying each stage's
 * `BatchStageMode` and checking all Zod multimodal fields against transport
 * capabilities and `batch.stageMedia`.
 */
export function validatePipelineBatchReadiness(
	pipeline: PipelineDefinition,
	config?: AqvenConfig,
): PipelineBatchReadinessReport {
	const batchConfig = config?.batch;
	const transports = batchConfig?.transports ?? {};
	const transportEntries = Object.entries(transports);
	const batchConfigured = transportEntries.length > 0;
	const hasMediaStager = typeof batchConfig?.stageMedia === "function";
	const strictUnsupportedMedia = batchConfig?.onUnsupportedMedia === "error";

	const topLevelIssues: PipelineBatchReadinessReport["issues"] = [];

	if (
		batchConfig?.minBatchSize !== undefined &&
		(!Number.isInteger(batchConfig.minBatchSize) ||
			batchConfig.minBatchSize < 2)
	) {
		topLevelIssues.push({
			severity: "error",
			code: "batch-invalid-min-batch-size",
			message: `batch.minBatchSize (${String(batchConfig.minBatchSize)}) must be an integer >= 2; a single request must never be routed to async batch.`,
		});
	}

	let defaultTransport: BatchTransport | undefined;
	if (!batchConfigured) {
		topLevelIssues.push({
			severity: "error",
			code: "batch-not-configured",
			message:
				"No batch transports are registered in aqven.config.ts (batch.transports); configure at least one BatchTransport before running in batch mode.",
		});
	} else if (nonEmptyString(batchConfig?.defaultTransport)) {
		const key = batchConfig?.defaultTransport as string;
		const found = lookupTransportByKeyOrId(transports, key);
		if (!found) {
			topLevelIssues.push({
				severity: "error",
				code: "batch-unknown-default-transport",
				message: `batch.defaultTransport "${key}" does not match any entry in batch.transports (${Object.keys(transports).join(", ")}).`,
			});
		} else {
			defaultTransport = found;
		}
	} else {
		defaultTransport = transportEntries[0]?.[1];
	}

	const defaultTransportId = defaultTransport ? defaultTransport.id : null;
	const stages: PipelineStageBatchReadiness[] = [];

	const evaluateProbeStage = (
		stageId: string,
		probe: ProbeDefinition,
		explicitBatchDisabled: boolean,
	): PipelineStageBatchReadiness => {
		const inspected = inspectProbeForBatch(probe);
		const stageIssues: PipelineStageBatchReadiness["issues"] = [];

		if (inspected.inferenceCount === 0) {
			return {
				stageId,
				probeId: probe.id,
				mode: "non_llm_step",
				transportId: null,
				models: [],
				hasTools: false,
				mediaFields: [],
				issues: [],
			};
		}

		if (explicitBatchDisabled) {
			const mediaFields: PipelineStageMediaFieldReport[] =
				inspected.mediaFields.map((field) =>
					defaultTransport
						? evaluateMediaFieldOnTransport(
								field,
								defaultTransport,
								hasMediaStager,
							)
						: {
								path: field.path,
								mediaType: field.mediaType,
								source: field.source,
								supportedInBatch: false,
								requiresMediaStager: false,
							},
				);
			return {
				stageId,
				probeId: probe.id,
				mode: "sync_disabled",
				transportId: null,
				models: inspected.models,
				hasTools: inspected.hasTools,
				mediaFields,
				issues: [],
			};
		}

		if (inspected.hasTools) {
			const mediaFields: PipelineStageMediaFieldReport[] =
				inspected.mediaFields.map((field) =>
					defaultTransport
						? evaluateMediaFieldOnTransport(
								field,
								defaultTransport,
								hasMediaStager,
							)
						: {
								path: field.path,
								mediaType: field.mediaType,
								source: field.source,
								supportedInBatch: false,
								requiresMediaStager: false,
							},
				);
			return {
				stageId,
				probeId: probe.id,
				mode: "sync_tools",
				transportId: null,
				models: inspected.models,
				hasTools: true,
				mediaFields,
				issues: [],
			};
		}

		const transportResolution = resolveStageTransport(
			batchConfig,
			defaultTransport,
			inspected.modelRoutes,
		);

		if (transportResolution.kind !== "ok") {
			const untargetedMedia: PipelineStageMediaFieldReport[] =
				inspected.mediaFields.map((field) => ({
					path: field.path,
					mediaType: field.mediaType,
					source: field.source,
					supportedInBatch: false,
					requiresMediaStager: false,
				}));

			if (transportResolution.kind === "no_config") {
				stageIssues.push({
					severity: "error",
					code: "batch-no-transport",
					message: `Stage "${stageId}" has no configured BatchTransport; register batch.transports in aqven.config.ts.`,
				});
			} else if (transportResolution.kind === "unknown_transport") {
				stageIssues.push({
					severity: "error",
					code: "batch-unknown-route-transport",
					message: `Stage "${stageId}" matched batch.routes["${transportResolution.routeKey}"] referencing unknown transport "${transportResolution.transportKey}".`,
				});
			} else {
				stageIssues.push({
					severity: strictUnsupportedMedia ? "error" : "warning",
					code: "batch-route-disabled",
					message: `Stage "${stageId}" disables batch execution via batch.routes["${transportResolution.routeKey}"].enabled=false and will execute on the sync queue.`,
				});
			}

			return {
				stageId,
				probeId: probe.id,
				mode: "sync_no_transport",
				transportId: null,
				models: inspected.models,
				hasTools: false,
				mediaFields: untargetedMedia,
				issues: stageIssues,
			};
		}

		const transport = transportResolution.transport;
		const evaluatedMedia = inspected.mediaFields.map((field) =>
			evaluateMediaFieldOnTransport(field, transport, hasMediaStager),
		);

		if (!transport.capabilities.structuredOutputs) {
			stageIssues.push({
				severity: "error",
				code: "batch-structured-outputs-unsupported",
				message: `Transport "${transport.id}" has capabilities.structuredOutputs=false, but AQVEN defineInference schemas on stage "${stageId}" require structured JSON outputs.`,
			});
		}

		if (typeof transport.supportsModel === "function") {
			for (const route of inspected.modelRoutes) {
				if (!route.modelId) continue;
				const matched = matchBatchRouteRule(batchConfig?.routes, route);
				const effectiveModelId = matched?.rule.batchModelId ?? route.modelId;
				const effectivePin = matched?.rule.providerPin ?? route.providerPin;
				const supportResult = transport.supportsModel(
					effectiveModelId,
					effectivePin,
				);
				if (typeof supportResult === "boolean") {
					if (!supportResult) {
						stageIssues.push({
							severity: "error",
							code: "batch-unsupported-model",
							message: `Transport "${transport.id}" does not support model "${effectiveModelId}"${effectivePin ? ` (provider "${effectivePin}")` : ""} on stage "${stageId}".`,
						});
					}
				} else if (
					supportResult &&
					typeof (supportResult as { catch?: unknown }).catch === "function"
				) {
					(supportResult as Promise<boolean>).catch(() => {});
				}
			}
		}

		if (inspected.hasCustomMessages && evaluatedMedia.length === 0) {
			stageIssues.push({
				severity: "warning",
				code: "batch-untyped-custom-messages",
				message: `Stage "${stageId}" defines a custom multimodal inference.messages builder without Zod media schema annotations (mediaUrl, mediaPath, mediaBase64, withContent).`,
			});
		}

		const unsupportedMedia = evaluatedMedia.filter((f) => !f.supportedInBatch);
		let mode: BatchStageMode = "batch";

		if (unsupportedMedia.length > 0) {
			mode = "sync_unsupported_media";
			const details =
				unsupportedMedia.length > 1 &&
				unsupportedMedia.every((f) => f.requiresMediaStager)
					? `Transport "${transport.id}" requires https:// URLs in batch mode (${unsupportedMedia.map((f) => `${f.path}: ${f.mediaType}, source="${f.source}"`).join(", ")}); configure batch.stageMedia in aqven.config.ts, use mediaUrl(), or let onUnsupportedMedia="fallback_sync" route this stage via sync queue.`
					: unsupportedMedia
							.map(
								(f) =>
									f.reason ??
									`${f.path} (${f.mediaType}, source="${f.source}") is unsupported on transport "${transport.id}"`,
							)
							.join(" ");
			if (strictUnsupportedMedia) {
				stageIssues.push({
					severity: "error",
					code: "batch-unsupported-media",
					message: `Stage "${stageId}" uses batch-incompatible media under onUnsupportedMedia="error": ${details}`,
				});
			} else {
				stageIssues.push({
					severity: "warning",
					code: "batch-media-sync-fallback",
					message: `Stage "${stageId}" will fall back to the sync queue (onUnsupportedMedia="fallback_sync"): ${details}`,
				});
			}
		}

		return {
			stageId,
			probeId: probe.id,
			mode,
			transportId: transport.id,
			models: inspected.models,
			hasTools: false,
			mediaFields: evaluatedMedia,
			issues: stageIssues,
		};
	};

	const walkOps = (
		ops: readonly InternalStageOp[],
		prefix = "",
		inheritedBatchDisabled = false,
	): void => {
		for (const op of ops) {
			const stageId = prefix ? `${prefix}/${op.id}` : op.id;
			const opBatchDisabled =
				inheritedBatchDisabled || (op as { batch?: unknown }).batch === false;

			if (op.op === "step") {
				stages.push({
					stageId,
					mode: "non_llm_step",
					transportId: null,
					models: [],
					hasTools: false,
					mediaFields: [],
					issues: [],
				});
				continue;
			}

			if (op.op === "probe") {
				stages.push(evaluateProbeStage(stageId, op.probe, opBatchDisabled));
				continue;
			}

			if (op.op === "pipeline") {
				if (op.pipeline.stages.length === 0) {
					stages.push({
						stageId,
						mode: opBatchDisabled ? "sync_disabled" : "non_llm_step",
						transportId: null,
						models: [],
						hasTools: false,
						mediaFields: [],
						issues: [],
					});
				} else {
					walkOps(op.pipeline.stages, stageId, opBatchDisabled);
				}
				continue;
			}

			if (op.op === "all") {
				for (const branchOps of Object.values(op.branches)) {
					if (branchOps.length === 0) continue;
					walkOps(branchOps, prefix, opBatchDisabled);
				}
			}
		}
	};

	walkOps(pipeline.stages);

	const combinedIssues: PipelineBatchReadinessReport["issues"] = [
		...topLevelIssues,
		...stages.flatMap((stage) =>
			stage.issues.map((issue) => ({
				stageId: stage.stageId,
				severity: issue.severity,
				code: issue.code,
				message: issue.message,
			})),
		),
	];

	const hasError = combinedIssues.some((issue) => issue.severity === "error");

	return {
		pipelineId: pipeline.id,
		ready: batchConfigured && !hasError,
		batchConfigured,
		defaultTransportId,
		stages,
		issues: combinedIssues,
	};
}
