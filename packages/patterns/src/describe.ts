import { z } from "zod";
import { PatternConfigError } from "./errors";

/**
 * promptedEnum — first-class enum declaration pairing literal values with
 * human descriptions, generating both a Zod schema (union of described literals)
 * and an auto-appended prompt section.
 * The schema carries an `x-prompted-enum` JSON Schema marker so `defineInference`
 * automatically appends all promptedEnums from input/output schemas to the end
 * of the prompt without manual duplication in prompt templates.
 */

export interface PromptedEnumEntry<V extends string = string> {
	value: V;
	/** Value description included in both the JSON Schema and the rendered prompt. */
	description: string;
}

export interface PromptedEnum<V extends string = string> {
	name: string;
	entries: PromptedEnumEntry<V>[];
	schema: z.ZodType<V>;
	values: V[];
	format: () => string;
}

const MARKER = "x-prompted-enum";

export function promptedEnum<V extends string>(
	name: string,
	entries: PromptedEnumEntry<V>[],
): PromptedEnum<V> {
	if (entries.length === 0) {
		throw new PatternConfigError("promptedEnum requires at least one entry");
	}
	const schema = z
		.union(
			entries.map((entry) =>
				z.literal(entry.value).describe(entry.description),
			) as unknown as [z.ZodType<V>, z.ZodType<V>, ...z.ZodType<V>[]],
		)
		.meta({ [MARKER]: name });
	return {
		name,
		entries,
		schema: schema as unknown as z.ZodType<V>,
		values: entries.map((entry) => entry.value),
		format: () =>
			entries
				.map((entry) => `- ${entry.value} — ${entry.description}`)
				.join("\n"),
	};
}

/** Collect all promptedEnums referenced by the given schemas (deduped). */
export function collectPromptedEnums(
	...schemas: Array<z.ZodType | undefined>
): PromptedEnum[] {
	const found = new Map<string, { const?: unknown; description?: unknown }[]>();
	const walk = (node: unknown): void => {
		if (!node || typeof node !== "object") return;
		const record = node as Record<string, unknown>;
		const name = record[MARKER];
		if (typeof name === "string" && Array.isArray(record.anyOf)) {
			found.set(
				name,
				record.anyOf as { const?: unknown; description?: unknown }[],
			);
		}
		for (const value of Object.values(record)) {
			if (value && typeof value === "object") walk(value);
		}
	};
	for (const schema of schemas) {
		if (!schema) continue;
		try {
			walk(z.toJSONSchema(schema));
		} catch {
			// schema may be unrepresentable; enum sections are best-effort
		}
	}
	return [...found.entries()].map(([name, branches]) => ({
		name,
		entries: branches.map((branch) => ({
			value: String(branch.const),
			description: String(branch.description ?? ""),
		})),
		schema: z.never(),
		values: branches.map((branch) => String(branch.const)),
		format: () =>
			branches
				.map(
					(branch) =>
						`- ${String(branch.const)}${branch.description ? ` — ${String(branch.description)}` : ""}`,
				)
				.join("\n"),
	}));
}

/** The auto-appended prompt section for the collected enums. */
export function renderPromptedEnums(enums: PromptedEnum[]): string {
	if (enums.length === 0) return "";
	return `\n\nEnums and values:\n${enums
		.map((entry) => `${entry.name}:\n${entry.format()}`)
		.join("\n")}`;
}

/**
 * Render a "format of the input data" section from a zod schema (via JSON
 * Schema; field .describe() annotations land in `description`). Objects list
 * fields with types and descriptions; enums/unions list values with their
 * per-value descriptions; arrays describe their items.
 */
export function renderSchemaFormat(schema: z.ZodType): string {
	return renderNode(z.toJSONSchema(schema), 0).trim();
}

function typeLabel(node: Record<string, unknown>): string {
	if (Array.isArray(node.anyOf)) return "enum";
	if (node.enum) return "enum";
	if (node.type === "array") return "array";
	return typeof node.type === "string" ? node.type : "object";
}

function renderNode(node: Record<string, unknown>, depth: number): string {
	const indent = "  ".repeat(depth);
	const lines: string[] = [];

	if (Array.isArray(node.anyOf)) {
		for (const branch of node.anyOf as Record<string, unknown>[]) {
			const value = branch.const ?? branch.title ?? "?";
			const description = branch.description;
			lines.push(
				`${indent}- ${String(value)}${description ? ` — ${String(description)}` : ""}`,
			);
		}
		return lines.join("\n");
	}
	if (Array.isArray(node.enum)) {
		for (const value of node.enum) {
			lines.push(`${indent}- ${String(value)}`);
		}
		return lines.join("\n");
	}

	switch (node.type) {
		case "object": {
			const properties =
				(node.properties as Record<string, Record<string, unknown>>) ?? {};
			for (const [key, child] of Object.entries(properties)) {
				const description = child.description
					? `: ${String(child.description)}`
					: "";
				lines.push(`${indent}- ${key} (${typeLabel(child)})${description}`);
				if (child.type === "object" || child.type === "array" || child.anyOf) {
					lines.push(renderNode(child, depth + 1));
				}
			}
			return lines.join("\n");
		}
		case "array": {
			lines.push(`${indent}items:`);
			if (node.items && typeof node.items === "object") {
				lines.push(
					renderNode(node.items as Record<string, unknown>, depth + 1),
				);
			}
			return lines.join("\n");
		}
		default:
			return "";
	}
}
