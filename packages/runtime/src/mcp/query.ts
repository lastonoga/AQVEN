/**
 * Pure, domain-agnostic JSON path traversal, filtering, projection, and
 * bounded content slicing for AQVEN MCP tools.
 */

import { invalidArgument } from "../journal-read/errors";

export type ChunkEncoding = "base64" | "utf8";

type PathSegment =
	| { kind: "key"; key: string }
	| { kind: "index"; index: number }
	| { kind: "wildcard" };

/** Parse dot/bracket path expressions such as `decisions[*].action` or `groups[0].items`. */
export function parseJsonPath(expr: string): PathSegment[] {
	const trimmed = expr.trim().replace(/^\$\.?/, "");
	if (!trimmed) return [];
	const segments: PathSegment[] = [];
	const tokenRe = /([^.[\]]+)|\[(\*|\d+)\]/g;
	let consumed = 0;
	for (const match of trimmed.matchAll(tokenRe)) {
		const idx = match.index ?? 0;
		const between = trimmed.slice(consumed, idx);
		if (between && between !== ".") {
			throw invalidArgument(
				`Invalid jsonPath syntax near "${between}" in "${expr}"`,
			);
		}
		consumed = idx + match[0].length;
		if (match[1] !== undefined) {
			segments.push({ kind: "key", key: match[1] });
		} else if (match[2] === "*") {
			segments.push({ kind: "wildcard" });
		} else if (match[2] !== undefined) {
			segments.push({ kind: "index", index: Number(match[2]) });
		}
	}
	if (consumed !== trimmed.length) {
		throw invalidArgument(`Invalid trailing jsonPath syntax in "${expr}"`);
	}
	return segments;
}

/** Traverse a JSON value along a parsed path. Wildcards flatten one level. */
export function extractJsonPath(root: unknown, expr: string): unknown {
	const segments = parseJsonPath(expr);
	if (segments.length === 0) return root;

	const walk = (current: unknown, pos: number): unknown => {
		if (pos >= segments.length) return current;
		if (current === null || current === undefined) return undefined;
		const seg = segments[pos];
		if (seg.kind === "wildcard") {
			if (Array.isArray(current)) {
				const out: unknown[] = [];
				for (const item of current) {
					const sub = walk(item, pos + 1);
					if (sub !== undefined) out.push(sub);
				}
				return out;
			}
			if (typeof current === "object") {
				const out: unknown[] = [];
				for (const val of Object.values(current as Record<string, unknown>)) {
					const sub = walk(val, pos + 1);
					if (sub !== undefined) out.push(sub);
				}
				return out;
			}
			return undefined;
		}
		if (seg.kind === "index") {
			if (!Array.isArray(current)) return undefined;
			return walk(current[seg.index], pos + 1);
		}
		if (typeof current === "object" && !Array.isArray(current)) {
			return walk((current as Record<string, unknown>)[seg.key], pos + 1);
		}
		return undefined;
	};

	return walk(root, 0);
}

/** Project a subset of keys from an object (preserving non-objects untouched). */
export function projectFields(
	value: unknown,
	fields: readonly string[] | undefined,
): unknown {
	if (!fields || fields.length === 0) return value;
	if (!value || typeof value !== "object" || Array.isArray(value)) return value;
	const obj = value as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	for (const f of fields) {
		if (f.includes(".") || f.includes("[")) {
			const v = extractJsonPath(obj, f);
			if (v !== undefined) out[f] = v;
		} else if (Object.prototype.hasOwnProperty.call(obj, f)) {
			out[f] = obj[f];
		}
	}
	return out;
}

function matchesSubstring(value: unknown, needleLower: string): boolean {
	if (value === null || value === undefined) return false;
	if (typeof value === "string")
		return value.toLowerCase().includes(needleLower);
	if (typeof value === "number" || typeof value === "boolean") {
		return String(value).toLowerCase().includes(needleLower);
	}
	try {
		return JSON.stringify(value).toLowerCase().includes(needleLower);
	} catch {
		return false;
	}
}

export interface JsonQueryOptions {
	jsonPath?: string;
	match?: string;
	fields?: readonly string[];
	limit: number;
	offset: number;
}

export interface JsonQueryResult {
	total: number;
	items: unknown[];
	hasMore: boolean;
}

/**
 * Extract, filter, project, and paginate records from an arbitrary JSON payload.
 * Works uniformly on arrays, objects containing arrays, or scalar values.
 */
export function queryJsonValue(
	root: unknown,
	options: JsonQueryOptions,
): JsonQueryResult {
	const extracted = options.jsonPath
		? extractJsonPath(root, options.jsonPath)
		: root;
	if (extracted === undefined) {
		return { total: 0, items: [], hasMore: false };
	}

	const needle = options.match?.trim().toLowerCase();

	if (Array.isArray(extracted)) {
		const filtered = needle
			? extracted.filter((item) => matchesSubstring(item, needle))
			: extracted;
		const total = filtered.length;
		const slice = filtered
			.slice(options.offset, options.offset + options.limit)
			.map((item) => projectFields(item, options.fields));
		return {
			total,
			items: slice,
			hasMore: options.offset + slice.length < total,
		};
	}

	if (extracted && typeof extracted === "object") {
		if (needle && !matchesSubstring(extracted, needle)) {
			return { total: 0, items: [], hasMore: false };
		}
		// If no jsonPath was supplied and match IS supplied on a root object with array fields,
		// surface matching elements from array properties with their property key attached.
		if (!options.jsonPath && needle) {
			const obj = extracted as Record<string, unknown>;
			const arrayHits: unknown[] = [];
			for (const [k, v] of Object.entries(obj)) {
				if (Array.isArray(v)) {
					for (let idx = 0; idx < v.length; idx++) {
						if (matchesSubstring(v[idx], needle)) {
							arrayHits.push({
								path: `${k}[${idx}]`,
								value: projectFields(v[idx], options.fields),
							});
						}
					}
				}
			}
			if (arrayHits.length > 0) {
				const total = arrayHits.length;
				const slice = arrayHits.slice(
					options.offset,
					options.offset + options.limit,
				);
				return {
					total,
					items: slice,
					hasMore: options.offset + slice.length < total,
				};
			}
		}
		const projected = projectFields(extracted, options.fields);
		const items = options.offset === 0 ? [projected] : [];
		return { total: 1, items, hasMore: false };
	}

	if (needle && !matchesSubstring(extracted, needle)) {
		return { total: 0, items: [], hasMore: false };
	}
	const items = options.offset === 0 ? [extracted] : [];
	return { total: 1, items, hasMore: false };
}

/** Slice a byte buffer into a bounded base64 or UTF-8 chunk descriptor. */
export function sliceContentBytes(
	bytes: Buffer,
	offset: number,
	limit: number,
	encoding: ChunkEncoding = "base64",
) {
	if (offset > bytes.length) {
		throw invalidArgument(
			`offset ${offset} exceeds content length ${bytes.length}`,
		);
	}
	const slice = bytes.subarray(offset, offset + limit);
	const nextOffset =
		offset + slice.length < bytes.length ? offset + slice.length : null;
	const data =
		encoding === "utf8"
			? new TextDecoder("utf-8", { fatal: false }).decode(slice)
			: slice.toString("base64");
	return {
		dto: {
			offset,
			length: slice.length,
			totalBytes: bytes.length,
			encoding,
			data,
			nextOffset,
		},
		page: {
			limit,
			returned: slice.length,
			hasMore: nextOffset !== null,
			...(offset > 0 ? { offset } : {}),
		},
	};
}
