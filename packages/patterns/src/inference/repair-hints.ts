import { z } from "zod";
import { isWithCompleteness } from "../allowed";
import { isRecord } from "./agent";
import {
	type RepairIssue,
	type RepairSchemaContext,
	UNICODE_TOKEN_SHAPE,
	arrayEntryOfPath,
	discriminatorFieldOf,
	resolveAllowedFieldAtPath,
	resolveArrayItemSchemaNode,
	uniqueKeyFieldOf,
} from "./repair-ast";

export {
	UNICODE_MARKER_SHAPE,
	UNICODE_TOKEN_SHAPE,
	arrayEntryOfPath,
	closedEnumValuesOfSchemaProp,
	discriminatorFieldOf,
	resolveAllowedFieldAtPath,
	resolveArrayItemSchemaNode,
	uniqueKeyFieldOf,
	type RepairIssue,
	type RepairSchemaContext,
} from "./repair-ast";

export const REPAIR_RAW_OUTPUT_CAP = 8 * 1024;
export const REPAIR_ISSUES_CHAR_BUDGET = 32 * 1024;

function extractIssueAllowedValues(
	shape: Record<string, unknown>,
): string[] | undefined {
	if (Array.isArray(shape.values) && shape.values.length > 0) {
		return shape.values.map(String);
	}
	if (Array.isArray(shape.errors)) {
		const collected: string[] = [];
		for (const branch of shape.errors) {
			if (!Array.isArray(branch)) continue;
			for (const sub of branch) {
				if (isRecord(sub) && Array.isArray(sub.values)) {
					for (const val of sub.values) collected.push(String(val));
				}
			}
		}
		if (collected.length > 0) return [...new Set(collected)];
	}
	return undefined;
}

export function repairIssuesOf(
	error: unknown,
	errorClass: "schema_validation" | "parse",
	fallbackMessage: string,
): RepairIssue[] {
	let current = error;
	for (let depth = 0; depth < 8 && isRecord(current); depth += 1) {
		if (Array.isArray(current.issues)) {
			return current.issues.map((issue) => {
				const shape = isRecord(issue) ? issue : {};
				const allowedValues = extractIssueAllowedValues(shape);
				return {
					code: typeof shape.code === "string" ? shape.code : errorClass,
					path:
						Array.isArray(shape.path) && shape.path.length > 0
							? shape.path.map(String).join(".")
							: "$",
					message: String(shape.message ?? fallbackMessage),
					...(allowedValues ? { allowedValues } : {}),
				};
			});
		}
		current = current.cause;
	}
	return [{ code: errorClass, path: "$", message: fallbackMessage }];
}

/**
 * Derive a language-agnostic structural hint for intra-array cross-reference
 * failures (e.g. an entry pointing at a dropped/rejected/non-existent sibling)
 * purely from schema metadata and sibling entry shapes.
 */
export function referenceHintOf(
	issue: RepairIssue,
	root: unknown,
	itemSchemaByPath: (
		arrayPath: readonly string[],
	) => Record<string, unknown> | undefined,
): string | undefined {
	const location = arrayEntryOfPath(root, issue.path);
	if (!location) return undefined;
	const rawEntry = location.entries[location.index];
	if (!isRecord(rawEntry)) return undefined;
	const rawRefValue = rawEntry[location.field];
	if (
		typeof rawRefValue !== "string" ||
		rawRefValue.length === 0 ||
		!UNICODE_TOKEN_SHAPE.test(rawRefValue)
	) {
		return undefined;
	}
	const entries = location.entries.filter(isRecord);
	if (entries.length === 0) return undefined;

	const itemSchema = itemSchemaByPath(location.arrayPath);
	const initialExclude = new Set([location.field]);
	for (const key of Object.keys(rawEntry)) {
		if (
			resolveAllowedFieldAtPath(
				itemSchema?.__rawTemplateSchema,
				[...location.arrayPath, String(location.index), key].join("."),
			) !== undefined
		) {
			initialExclude.add(key);
		}
	}
	const disc = discriminatorFieldOf(entries, initialExclude, itemSchema);
	if (!disc) return undefined;
	const markerField = disc.field;

	const keyExclude = new Set([location.field, markerField]);
	const idField = uniqueKeyFieldOf(
		entries,
		keyExclude,
		rawRefValue,
		itemSchema,
	);
	if (!idField) return undefined;

	const markerOf = (entry: Record<string, unknown>): string | undefined => {
		const value = entry[markerField];
		return typeof value === "string" ? value : undefined;
	};

	const selfMarker = markerOf(rawEntry);
	const targetEntry = entries.find((entry) => entry[idField] === rawRefValue);

	// Confirm structurally that `location.field` acts as a sibling reference:
	// either `rawRefValue` matches an entry's unique key, or other sibling variants
	// omit `location.field` while the error message names `rawRefValue`.
	const hasNonReferencingSibling = entries.some(
		(entry) =>
			entry !== rawEntry &&
			(entry[location.field] === undefined || entry[location.field] === null) &&
			markerOf(entry) !== selfMarker,
	);
	const messageTokens: string[] =
		issue.message.match(/[\p{L}\p{N}_.:-]+/gu) ?? [];
	if (
		!targetEntry &&
		!(hasNonReferencingSibling && messageTokens.includes(String(rawRefValue)))
	) {
		return undefined;
	}

	const referencingMarkers = new Set<string>();
	if (selfMarker !== undefined) referencingMarkers.add(selfMarker);
	for (const entry of entries) {
		const refVal = entry[location.field];
		const m = markerOf(entry);
		if (refVal !== undefined && refVal !== null && m !== undefined) {
			referencingMarkers.add(m);
		}
	}

	const rejectedMarker = targetEntry ? markerOf(targetEntry) : undefined;
	const selfId = rawEntry[idField];

	const alternatives = entries.filter((entry) => {
		if (entry[idField] === selfId) return false;
		const m = markerOf(entry);
		if (m === undefined) return false;
		if (referencingMarkers.has(m)) return false;
		if (rejectedMarker !== undefined && m === rejectedMarker) return false;
		return true;
	});

	const validMarkers = [
		...new Set(
			alternatives
				.map(markerOf)
				.filter((val): val is string => val !== undefined),
		),
	];
	const ids = [
		...new Set(
			alternatives
				.map((entry) => entry[idField])
				.filter((value): value is string => typeof value === "string"),
		),
	];

	const lines: string[] = [
		`Requirement: ${location.field} of entry [${location.index}] must reference a valid entry in the same array${validMarkers.length > 0 ? ` (${markerField}=${validMarkers.join("/")})` : ""}.`,
	];
	lines.push(
		targetEntry
			? `Target ${rawRefValue} currently has ${markerField}=${String(rejectedMarker)} (rejected target state).`
			: `Target ${rawRefValue} is absent from the array entries.`,
	);
	lines.push(
		ids.length > 0
			? `Valid targets (${markerField}=${validMarkers.join("/")}): ${ids.join(", ")}.`
			: "No valid targets exist in the array.",
	);
	if (validMarkers.length > 0) {
		lines.push(
			`If no suitable target exists, switch ${markerField} of this entry to ${validMarkers[0]}.`,
		);
		let common: Set<string> | undefined;
		for (const entry of alternatives) {
			const keys = new Set(Object.keys(entry));
			common =
				common === undefined
					? keys
					: new Set([...common].filter((key) => keys.has(key)));
		}
		const missing = [...(common ?? [])].filter(
			(key) =>
				!(key in rawEntry) &&
				key !== idField &&
				key !== markerField &&
				key !== location.field,
		);
		if (missing.length > 0) {
			lines.push(
				`When switching ${markerField}, also populate the retention entry fields: ${missing.join(", ")}.`,
			);
		}
	} else {
		const fallbackSchemaMarker = disc.schemaValues?.find(
			(val) => !referencingMarkers.has(val) && val !== rejectedMarker,
		);
		lines.push(
			fallbackSchemaMarker
				? `If no suitable target exists, switch this entry's marker to a retention marker (${markerField}=${fallbackSchemaMarker}).`
				: "If no suitable target exists, switch this entry's marker to a retention marker.",
		);
	}
	return lines.join("\n");
}

export function completenessHintOf(
	root: unknown,
	schemaCtx?: RepairSchemaContext,
): string | undefined {
	if (!schemaCtx || !isWithCompleteness(schemaCtx.rawOutputSpec)) {
		return undefined;
	}
	const expected = schemaCtx.rawAllowedSets?.[schemaCtx.rawOutputSpec.universe];
	if (!expected || expected.length === 0) return undefined;
	let observed: string[];
	try {
		observed = schemaCtx.rawOutputSpec.refs(root as never).map(String);
	} catch {
		return undefined;
	}
	const expectedSet = new Set(expected);
	const counts = new Map<string, number>();
	for (const id of observed) counts.set(id, (counts.get(id) ?? 0) + 1);
	const missing = expected.filter((id) => !counts.has(id));
	const duplicates = [...counts.entries()]
		.filter(([, count]) => count > 1)
		.map(([id]) => id);
	const unknown = [...counts.keys()].filter((id) => !expectedSet.has(id));
	if (missing.length === 0 && duplicates.length === 0 && unknown.length === 0) {
		return undefined;
	}
	const parts: string[] = [
		`Completeness (${schemaCtx.rawOutputSpec.universe}): expected exact 1-to-1 cover of ${expected.length} IDs.`,
	];
	if (missing.length > 0) parts.push(`Missing IDs: ${missing.join(", ")}.`);
	if (duplicates.length > 0) {
		parts.push(`Duplicate IDs: ${duplicates.join(", ")}.`);
	}
	if (unknown.length > 0) parts.push(`Unknown IDs: ${unknown.join(", ")}.`);
	return parts.join(" ");
}

/** Hints keyed by issue identity; unparseable raw output yields schema/allowed hints only. */
export function repairHintsOf(
	issues: RepairIssue[],
	rawOutput?: string,
	schemaCtx?: RepairSchemaContext,
): { byIssue: Map<RepairIssue, string>; summaryHint?: string } {
	const byIssue = new Map<RepairIssue, string>();

	let root: unknown;
	let hasParsedRoot = false;
	if (rawOutput !== undefined) {
		try {
			const parsed: unknown = JSON.parse(rawOutput);
			if (isRecord(parsed) || Array.isArray(parsed)) {
				root = parsed;
				hasParsedRoot = true;
			}
		} catch {
			// unparseable raw output (parse error class)
		}
	}

	let cachedJsonSchema: Record<string, unknown> | null | undefined;
	const getRootJsonSchema = (): Record<string, unknown> | undefined => {
		if (cachedJsonSchema !== undefined) return cachedJsonSchema ?? undefined;
		if (!schemaCtx?.resolvedSchema) {
			cachedJsonSchema = null;
			return undefined;
		}
		try {
			const js = z.toJSONSchema(schemaCtx.resolvedSchema);
			cachedJsonSchema = isRecord(js) ? js : null;
		} catch {
			cachedJsonSchema = null;
		}
		return cachedJsonSchema ?? undefined;
	};

	const summaryHint = hasParsedRoot
		? completenessHintOf(root, schemaCtx)
		: undefined;

	for (const issue of issues) {
		const hintLines: string[] = [];

		// 1. Structural allowedField / closed literal union hints from schema metadata:
		const allowedSetName = resolveAllowedFieldAtPath(
			schemaCtx?.rawOutputSpec,
			issue.path,
		);
		const allowedSetValues = allowedSetName
			? schemaCtx?.rawAllowedSets?.[allowedSetName]
			: undefined;
		if (allowedSetValues && allowedSetValues.length > 0) {
			hintLines.push(
				`Allowed values for ${allowedSetName}: ${allowedSetValues.join(", ")}.`,
			);
		} else if (
			issue.allowedValues &&
			issue.allowedValues.length > 0 &&
			issue.code === "invalid_union"
		) {
			hintLines.push(`Allowed options: ${issue.allowedValues.join(", ")}.`);
		}

		// 2. Structural intra-array reference target hints:
		if (hasParsedRoot) {
			const refHint = referenceHintOf(issue, root, (arrayPath) => {
				const node = resolveArrayItemSchemaNode(getRootJsonSchema(), arrayPath);
				return node
					? { ...node, __rawTemplateSchema: schemaCtx?.rawOutputSpec }
					: schemaCtx?.rawOutputSpec
						? { __rawTemplateSchema: schemaCtx.rawOutputSpec }
						: undefined;
			});
			if (refHint !== undefined) hintLines.push(refHint);
		}

		if (hintLines.length > 0) {
			byIssue.set(issue, hintLines.join("\n"));
		}
	}
	return { byIssue, ...(summaryHint ? { summaryHint } : {}) };
}

export function buildRepairFeedback(input: {
	errorClass: "schema_validation" | "parse";
	issues: RepairIssue[];
	rawOutput?: string;
	schemaCtx?: RepairSchemaContext;
}): string {
	const counts = new Map<string, number>();
	for (const issue of input.issues) {
		counts.set(issue.code, (counts.get(issue.code) ?? 0) + 1);
	}
	const { byIssue: hints, summaryHint } = repairHintsOf(
		input.issues,
		input.rawOutput,
		input.schemaCtx,
	);
	// Identical hint lines across multiple issues are emitted once to prevent prompt bloat.
	const seenHintLines = new Set<string>();
	const renderedGroups: string[] = [];
	let usedChars = 0;
	let omittedIssues = 0;

	for (const [code, count] of counts.entries()) {
		const codeIssues = input.issues.filter((issue) => issue.code === code);
		const renderedLines: string[] = [];
		for (const issue of codeIssues) {
			const base = `  - ${issue.path}: ${issue.message}`;
			const hint = hints.get(issue);
			let formatted = base;
			if (hint !== undefined) {
				const fresh = hint
					.split("\n")
					.filter((line) => {
						if (seenHintLines.has(line)) return false;
						seenHintLines.add(line);
						return true;
					})
					.join("\n    ");
				if (fresh) formatted = `${base}\n    → ${fresh}`;
			}
			if (
				usedChars + formatted.length > REPAIR_ISSUES_CHAR_BUDGET &&
				renderedLines.length > 0
			) {
				omittedIssues += 1;
				continue;
			}
			usedChars += formatted.length + 1;
			renderedLines.push(formatted);
		}
		renderedGroups.push(
			`- ${code} (count: ${count})${renderedLines.length > 0 ? `\n${renderedLines.join("\n")}` : ""}`,
		);
	}
	if (omittedIssues > 0) {
		renderedGroups.push(
			`... (+${omittedIssues} more issues omitted due to prompt character budget)`,
		);
	}
	const issueSection = renderedGroups.join("\n");
	const summaryLine = summaryHint ? `\n${summaryHint}` : "";
	const raw = input.rawOutput ?? "<raw output unavailable>";
	const truncated = raw.length > REPAIR_RAW_OUTPUT_CAP;
	const rawCapped = raw.slice(0, REPAIR_RAW_OUTPUT_CAP);
	return `\n\n## Repair feedback\nPrevious output was rejected by the validator (${input.errorClass}). Return the CORRECTED FULL object, not a patch or explanation.\nFix ONLY the listed validation errors with minimal edits: keep every other entry and field byte-for-byte identical to the previous output; do not rewrite them.\nValidation issues: total ${input.issues.length} (grouped by code):${summaryLine}\n${issueSection}\n\nRaw previous output${truncated ? ` (truncated to ${REPAIR_RAW_OUTPUT_CAP} chars)` : ""}:\n<previous_output>\n${rawCapped}\n</previous_output>`;
}
