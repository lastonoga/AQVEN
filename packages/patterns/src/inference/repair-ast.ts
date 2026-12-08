import { z } from "zod";
import { ALLOWED_FIELD_META_KEY, isWithCompleteness } from "../allowed";
import { isRecord } from "./agent";

/** Single-token Unicode identifier shape (letters, numbers, `_`, `.`, `:`, `-`). */
export const UNICODE_TOKEN_SHAPE = /^[\p{L}\p{N}_.:-]+$/u;
export const UNICODE_MARKER_SHAPE = /^[\p{L}\p{N}_-]+$/u;
export const MARKER_VALUE_LENGTH_CAP = 32;
export const MARKER_VOCABULARY_CAP = 12;
export const ID_VALUE_LENGTH_CAP = 96;

export interface RepairIssue {
	code: string;
	path: string;
	message: string;
	allowedValues?: readonly string[];
}

export interface RepairSchemaContext {
	rawOutputSpec?: unknown;
	resolvedSchema?: z.ZodType<unknown>;
	rawAllowedSets?: Record<string, string[]>;
}

/** Resolve an issue path like "decisions.98.mergeInto" to its array entry. */
export function arrayEntryOfPath(
	root: unknown,
	path: string,
):
	| {
			entries: unknown[];
			arrayPath: string[];
			index: number;
			field: string;
	  }
	| undefined {
	const segments = path.split(".");
	let current: unknown = root;
	let found:
		| { entries: unknown[]; arrayPath: string[]; index: number }
		| undefined;
	for (const [segIdx, segment] of segments.entries()) {
		if (Array.isArray(current) && /^\d+$/.test(segment)) {
			found = {
				entries: current,
				arrayPath: segments.slice(0, segIdx),
				index: Number(segment),
			};
			current = current[Number(segment)];
			continue;
		}
		if (!isRecord(current)) return undefined;
		current = current[segment];
	}
	const field = segments[segments.length - 1] ?? "";
	if (!found || /^\d+$/.test(field)) return undefined;
	return { ...found, field };
}

export function resolveArrayItemSchemaNode(
	rootJsonSchema: Record<string, unknown> | undefined,
	arrayPath: readonly string[],
): Record<string, unknown> | undefined {
	if (!rootJsonSchema) return undefined;
	let current: Record<string, unknown> | undefined = rootJsonSchema;
	for (const segment of arrayPath) {
		if (!current) return undefined;
		const props: Record<string, unknown> | undefined = isRecord(
			current.properties,
		)
			? current.properties
			: undefined;
		const next: unknown = props?.[segment];
		if (!isRecord(next)) return undefined;
		current = next;
	}
	if (!current) return undefined;
	return isRecord(current.items) ? current.items : undefined;
}

export function closedEnumValuesOfSchemaProp(
	prop: Record<string, unknown>,
): string[] | undefined {
	if (Array.isArray(prop.enum) && prop.enum.length > 0) {
		return prop.enum.map(String);
	}
	if (Array.isArray(prop.anyOf) && prop.anyOf.length > 0) {
		const consts = prop.anyOf.flatMap((branch) =>
			isRecord(branch) && typeof branch.const === "string"
				? [branch.const]
				: [],
		);
		if (consts.length === prop.anyOf.length) return consts;
	}
	return undefined;
}

export function resolveAllowedFieldAtPath(
	templateSchema: unknown,
	path: string,
): string | undefined {
	if (!templateSchema || typeof templateSchema !== "object") return undefined;
	const unwrappedRoot = isWithCompleteness(templateSchema)
		? templateSchema.schema
		: templateSchema;
	const segments = path === "$" ? [] : path.split(".");
	let current: unknown = unwrappedRoot;
	for (const segment of segments) {
		if (!current || typeof current !== "object") return undefined;
		while (
			current instanceof z.ZodOptional ||
			current instanceof z.ZodNullable ||
			current instanceof z.ZodDefault ||
			current instanceof z.ZodReadonly
		) {
			current = current.unwrap();
		}
		if (/^\d+$/.test(segment)) {
			if (current instanceof z.ZodArray) {
				current = current.element;
				continue;
			}
			return undefined;
		}
		if (current instanceof z.ZodObject) {
			current = (current.shape as Record<string, unknown>)[segment];
			continue;
		}
		return undefined;
	}
	if (!current || typeof current !== "object") return undefined;
	while (
		current instanceof z.ZodOptional ||
		current instanceof z.ZodNullable ||
		current instanceof z.ZodDefault ||
		current instanceof z.ZodReadonly
	) {
		current = current.unwrap();
	}
	const meta = z.core.globalRegistry.get(current as z.ZodType);
	const marker = meta?.[ALLOWED_FIELD_META_KEY];
	return typeof marker === "string" ? marker : undefined;
}

/**
 * Identify the array's closed-vocabulary discriminator field structurally from
 * the item JSON Schema (enum / literal union) or low-cardinality Unicode token
 * statistics, without any language-specific field-name dictionary.
 */
export function discriminatorFieldOf(
	entries: Record<string, unknown>[],
	exclude: Set<string>,
	itemSchema: Record<string, unknown> | undefined,
): { field: string; schemaValues?: string[] } | undefined {
	const schemaProps = isRecord(itemSchema?.properties)
		? (itemSchema.properties as Record<string, unknown>)
		: undefined;
	if (schemaProps) {
		const enumCandidates: Array<{
			field: string;
			schemaValues: string[];
			prompted: boolean;
		}> = [];
		for (const [key, rawProp] of Object.entries(schemaProps)) {
			if (exclude.has(key) || !isRecord(rawProp)) continue;
			const enumVals = closedEnumValuesOfSchemaProp(rawProp);
			if (
				enumVals &&
				enumVals.length >= 2 &&
				enumVals.length <= MARKER_VOCABULARY_CAP &&
				enumVals.every(
					(val) =>
						UNICODE_MARKER_SHAPE.test(val) &&
						val.length <= MARKER_VALUE_LENGTH_CAP,
				)
			) {
				enumCandidates.push({
					field: key,
					schemaValues: enumVals,
					prompted: typeof rawProp["x-prompted-enum"] === "string",
				});
			}
		}
		const best = enumCandidates.find((c) => c.prompted) ?? enumCandidates[0];
		if (best) {
			return { field: best.field, schemaValues: best.schemaValues };
		}
	}

	const stats = new Map<
		string,
		{ count: number; values: Set<string>; shaped: boolean }
	>();
	for (const entry of entries) {
		for (const [key, value] of Object.entries(entry)) {
			if (exclude.has(key) || typeof value !== "string") continue;
			const stat = stats.get(key) ?? {
				count: 0,
				values: new Set<string>(),
				shaped: true,
			};
			stat.count += 1;
			stat.values.add(value);
			if (
				!UNICODE_MARKER_SHAPE.test(value) ||
				value.length > MARKER_VALUE_LENGTH_CAP
			) {
				stat.shaped = false;
			}
			stats.set(key, stat);
		}
	}
	const candidate = [...stats.entries()].find(
		([, stat]) =>
			stat.shaped &&
			stat.values.size <= MARKER_VOCABULARY_CAP &&
			stat.count >= Math.ceil(entries.length / 2),
	)?.[0];
	return candidate ? { field: candidate } : undefined;
}

/**
 * Identify the array's unique node-ID field structurally (single-token Unicode
 * strings unique across entries, excluding closed enums and the failing field).
 */
export function uniqueKeyFieldOf(
	entries: Record<string, unknown>[],
	exclude: Set<string>,
	rawRefValue: string,
	itemSchema: Record<string, unknown> | undefined,
): string | undefined {
	const schemaProps = isRecord(itemSchema?.properties)
		? (itemSchema.properties as Record<string, unknown>)
		: undefined;
	const candidateKeys = schemaProps
		? Object.keys(schemaProps)
		: [...new Set(entries.flatMap((entry) => Object.keys(entry)))];

	const validKeyFields: string[] = [];
	for (const key of candidateKeys) {
		if (exclude.has(key)) continue;
		const prop = schemaProps?.[key];
		if (isRecord(prop) && typeof prop["x-prompted-enum"] === "string") continue;
		const values: string[] = [];
		let allSingleToken = true;
		for (const entry of entries) {
			const val = entry[key];
			if (
				typeof val !== "string" ||
				val.length === 0 ||
				val.length > ID_VALUE_LENGTH_CAP ||
				!UNICODE_TOKEN_SHAPE.test(val)
			) {
				allSingleToken = false;
				break;
			}
			values.push(val);
		}
		if (!allSingleToken || values.length === 0) continue;
		if (new Set(values).size !== values.length) continue;
		if (values.includes(rawRefValue)) return key;
		validKeyFields.push(key);
	}
	return validKeyFields[0];
}
