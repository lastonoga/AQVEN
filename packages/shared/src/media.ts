import type { ContentKind } from "@aqven/db/enums";

export const CONTENT_META_KEY = "x-content" as const;

export interface ContentObjectFieldMap {
	/** Field holding URL or workspace/dataset-relative path (e.g. "path", "url"). */
	src: string;
	/** Optional dynamic MIME field on the object (e.g. "mediaType"). */
	mediaType?: string;
	/** Optional start/end seconds fields for clipped video/audio segments. */
	startSec?: string;
	endSec?: string;
	/** Optional 1-based page number field for PDFs. */
	page?: string;
	/** Optional human label / ID field (e.g. "imageId", "caption"). */
	label?: string;
}

export interface ContentDescriptor {
	kind: ContentKind;
	mediaType: string;
	source?: "uri" | "path" | "base64" | "inline" | "object";
	language?: string;
	timeFragment?: boolean;
	fields?: ContentObjectFieldMap;
}

export interface MediaBlobRef {
	__media: {
		sha256: string;
		mediaType: string;
		sizeBytes: number;
		href: string;
		filename?: string;
	};
}

export function isMediaBlobRef(value: unknown): value is MediaBlobRef {
	if (!value || typeof value !== "object") return false;
	const media = (value as { __media?: unknown }).__media;
	return (
		!!media &&
		typeof media === "object" &&
		typeof (media as { sha256?: unknown }).sha256 === "string" &&
		typeof (media as { mediaType?: unknown }).mediaType === "string" &&
		typeof (media as { sizeBytes?: unknown }).sizeBytes === "number" &&
		typeof (media as { href?: unknown }).href === "string"
	);
}

export function contentKindFromMediaType(
	mediaType: string,
): ContentKind | undefined {
	const normalized = mediaType.trim().toLowerCase();
	if (normalized.startsWith("image/")) return "image";
	if (normalized.startsWith("video/")) return "video";
	if (normalized.startsWith("audio/")) return "audio";
	if (normalized === "application/pdf") return "pdf";
	if (normalized === "text/markdown" || normalized === "text/x-markdown") {
		return "markdown";
	}
	if (normalized === "text/code" || normalized.startsWith("text/x-")) {
		return "code";
	}
	if (normalized.startsWith("text/")) return "text";
	return undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function unwrapNullableSchemaNode(
	node: Record<string, unknown>,
): Record<string, unknown> {
	const branches = Array.isArray(node.anyOf)
		? node.anyOf
		: Array.isArray(node.oneOf)
			? node.oneOf
			: null;
	if (!branches) return node;
	const nonNull = branches.filter(
		(b): b is Record<string, unknown> => isPlainObject(b) && b.type !== "null",
	);
	if (nonNull.length === 1) {
		const merged: Record<string, unknown> = { ...nonNull[0] };
		for (const k of [
			"contentMediaType",
			"mediaType",
			"contentEncoding",
			"format",
			CONTENT_META_KEY,
			"description",
		]) {
			if (merged[k] === undefined && node[k] !== undefined) {
				merged[k] = node[k];
			}
		}
		return merged;
	}
	return node;
}

/** Extract a serializable ContentDescriptor from a JSON Schema 2020-12 node. */
export function extractContentDescriptor(
	jsonSchemaNode: unknown,
): ContentDescriptor | undefined {
	if (!isPlainObject(jsonSchemaNode)) return undefined;
	const node = unwrapNullableSchemaNode(jsonSchemaNode);
	const rawMediaType =
		typeof node.contentMediaType === "string"
			? node.contentMediaType
			: typeof node.mediaType === "string"
				? node.mediaType
				: undefined;
	if (!rawMediaType) return undefined;
	const kind = contentKindFromMediaType(rawMediaType);
	if (!kind) return undefined;

	const xContent = isPlainObject(node[CONTENT_META_KEY])
		? node[CONTENT_META_KEY]
		: undefined;
	const fields = isPlainObject(xContent?.fields)
		? (xContent.fields as unknown as ContentObjectFieldMap)
		: undefined;
	const encoding =
		typeof node.contentEncoding === "string" ? node.contentEncoding : undefined;
	const format = typeof node.format === "string" ? node.format : undefined;

	let source: ContentDescriptor["source"];
	if (fields && typeof fields.src === "string") {
		source = "object";
	} else if (encoding === "base64") {
		source = "base64";
	} else if (format === "uri") {
		source = "uri";
	} else if (format === "uri-reference") {
		source = "path";
	} else if (kind === "markdown" || kind === "code" || kind === "text") {
		source = "inline";
	}

	const language =
		typeof xContent?.language === "string"
			? xContent.language
			: rawMediaType.startsWith("text/x-") && rawMediaType !== "text/x-markdown"
				? rawMediaType.slice("text/x-".length)
				: undefined;
	const timeFragment = xContent?.timeFragment === true ? true : undefined;

	return {
		kind,
		mediaType: rawMediaType,
		...(source ? { source } : {}),
		...(language ? { language } : {}),
		...(timeFragment ? { timeFragment } : {}),
		...(fields ? { fields } : {}),
	};
}

function derefSchemaNode(
	node: unknown,
	root: Record<string, unknown>,
): Record<string, unknown> | undefined {
	if (!isPlainObject(node)) return undefined;
	if (typeof node.$ref === "string" && node.$ref.startsWith("#/$defs/")) {
		const defName = node.$ref.slice("#/$defs/".length);
		const defs = isPlainObject(root.$defs) ? root.$defs : undefined;
		if (defs && isPlainObject(defs[defName])) {
			return defs[defName] as Record<string, unknown>;
		}
	}
	return unwrapNullableSchemaNode(node);
}

/** Resolve a JSON Schema node at a nested JSON value path (keys / array indices). */
export function resolveSchemaNodeAtPath(
	rootJsonSchema: unknown,
	path: readonly (string | number)[],
): unknown {
	if (!isPlainObject(rootJsonSchema)) return undefined;
	let current: Record<string, unknown> | undefined = derefSchemaNode(
		rootJsonSchema,
		rootJsonSchema,
	);
	for (const segment of path) {
		if (!current) return undefined;
		if (typeof segment === "number") {
			if (
				Array.isArray(current.prefixItems) &&
				segment < current.prefixItems.length
			) {
				current = derefSchemaNode(current.prefixItems[segment], rootJsonSchema);
			} else if (current.items !== undefined) {
				current = derefSchemaNode(current.items, rootJsonSchema);
			} else {
				return undefined;
			}
			continue;
		}
		const props = isPlainObject(current.properties)
			? current.properties
			: undefined;
		if (props && segment in props) {
			current = derefSchemaNode(props[segment], rootJsonSchema);
			continue;
		}
		const branches = Array.isArray(current.anyOf)
			? current.anyOf
			: Array.isArray(current.oneOf)
				? current.oneOf
				: null;
		if (branches) {
			let matched: Record<string, unknown> | undefined;
			for (const b of branches) {
				const resolved = derefSchemaNode(b, rootJsonSchema);
				if (
					resolved &&
					isPlainObject(resolved.properties) &&
					segment in resolved.properties
				) {
					matched = derefSchemaNode(
						resolved.properties[segment],
						rootJsonSchema,
					);
					break;
				}
			}
			current = matched;
			continue;
		}
		return undefined;
	}
	return current;
}

/** Walk a JSON Schema and collect leaf property ContentDescriptors by property name.
 *  Properties that appear multiple times with conflicting descriptors map to `"conflict"`. */
export function collectLeafContentDescriptors(
	rootJsonSchema: unknown,
): Map<string, ContentDescriptor | "conflict"> {
	const out = new Map<string, ContentDescriptor | "conflict">();
	if (!isPlainObject(rootJsonSchema)) return out;
	const visited = new Set<unknown>();

	const visit = (raw: unknown) => {
		if (!isPlainObject(raw) || visited.has(raw)) return;
		visited.add(raw);
		const node = derefSchemaNode(raw, rootJsonSchema);
		if (!node) return;
		if (isPlainObject(node.properties)) {
			for (const [propName, propSchema] of Object.entries(node.properties)) {
				const desc = extractContentDescriptor(
					derefSchemaNode(propSchema, rootJsonSchema) ?? propSchema,
				);
				if (desc) {
					const existing = out.get(propName);
					if (!existing) {
						out.set(propName, desc);
					} else if (
						existing !== "conflict" &&
						(existing.kind !== desc.kind ||
							existing.mediaType !== desc.mediaType)
					) {
						out.set(propName, "conflict");
					}
				}
				visit(propSchema);
			}
		}
		if (node.items !== undefined) visit(node.items);
		if (Array.isArray(node.prefixItems)) {
			for (const item of node.prefixItems) visit(item);
		}
		for (const unionKey of ["anyOf", "oneOf", "allOf"] as const) {
			if (Array.isArray(node[unionKey])) {
				for (const branch of node[unionKey] as unknown[]) visit(branch);
			}
		}
	};

	visit(rootJsonSchema);
	return out;
}
