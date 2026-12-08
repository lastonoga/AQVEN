import { jsonSchema, zodSchema } from "ai";
import type { z } from "zod";
import { ALLOWED_FIELD_META_KEY } from "../allowed";

const STRIPPED_SCHEMA_META_KEYS = new Set([
	"contentMediaType",
	"contentEncoding",
	"x-content",
	"x-prompted-enum",
	ALLOWED_FIELD_META_KEY,
]);

const SCHEMA_MAP_CONTAINER_KEYS = new Set([
	"properties",
	"$defs",
	"definitions",
	"dependentSchemas",
	"patternProperties",
]);

/** Recursively strip UI/annotation-only keywords (`contentMediaType`,
 * `contentEncoding`, `x-content`, `x-prompted-enum`, `x-allowed-set`, and
 * `format: "uri-reference"` / content-annotated `format: "uri"`) before sending
 * a JSON Schema to strict structured-output LLM providers. */
export function sanitizeProviderJsonSchema(
	node: unknown,
	insideMapContainer = false,
): unknown {
	if (Array.isArray(node)) {
		return node.map((entry) => sanitizeProviderJsonSchema(entry, false));
	}
	if (!node || typeof node !== "object") return node;
	const record = node as Record<string, unknown>;
	const hasContentAnnotation =
		!insideMapContainer &&
		("contentMediaType" in record || "x-content" in record);
	const sanitized: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(record)) {
		if (!insideMapContainer) {
			if (STRIPPED_SCHEMA_META_KEYS.has(key)) continue;
			if (
				key === "format" &&
				(value === "uri-reference" || (value === "uri" && hasContentAnnotation))
			) {
				continue;
			}
		}
		sanitized[key] = sanitizeProviderJsonSchema(
			value,
			!insideMapContainer && SCHEMA_MAP_CONTAINER_KEYS.has(key),
		);
	}
	return sanitized;
}

export function buildProviderOutputSchema(
	schemaWithValidators: z.ZodType<unknown>,
) {
	try {
		const rawJsonSchema = zodSchema(schemaWithValidators).jsonSchema;
		const cleanJsonSchema = sanitizeProviderJsonSchema(rawJsonSchema);
		return jsonSchema(cleanJsonSchema as Parameters<typeof jsonSchema>[0]);
	} catch {
		return schemaWithValidators;
	}
}
