/**
 * Static `$0` Zod v4 / JSON Schema 2020-12 multimodal media field extraction
 * and per-transport modality/stager capability evaluation.
 */
import { CONTENT_META_KEY, isWithCompleteness } from "@aqven/patterns";
import type { PipelineStageMediaFieldReport } from "@aqven/shared";
import { z } from "zod";
import type { BatchTransport } from "./types";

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
