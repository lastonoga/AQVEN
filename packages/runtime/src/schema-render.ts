import { ALLOWED_FIELD_META_KEY } from "@aqven/patterns";
import { z } from "zod";

/**
 * Server-rendered JSON Schema documentation. Zod is converted with the
 * platform's existing Zod 4 dependency; persisted definition snapshots are
 * already JSON Schema and take the same path without a second parser.
 */
export interface RenderSchemaOptions {
	/** Runtime values for allowedField markers, keyed by the declared set name. */
	allowedSets?: Readonly<Record<string, readonly unknown[]>>;
	/** Number of enum/allowed values shown before a native details disclosure. */
	valuePreviewLimit?: number;
	/** Guard for recursive or hostile schemas; the raw schema remains available. */
	maxDepth?: number;
	/** Nested objects are initially expanded through this depth. */
	expandedDepth?: number;
}

type SchemaNode = Record<string, unknown>;

interface NormalizedNode {
	node: SchemaNode;
	nullable: boolean;
}

interface RenderContext {
	root: SchemaNode;
	allowedSets: Readonly<Record<string, readonly unknown[]>>;
	valuePreviewLimit: number;
	maxDepth: number;
	expandedDepth: number;
}

const DEFAULT_VALUE_PREVIEW_LIMIT = 8;
const DEFAULT_MAX_DEPTH = 16;
const DEFAULT_EXPANDED_DEPTH = 2;

function esc(value: unknown): string {
	return String(value ?? "")
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

function recordOf(value: unknown): SchemaNode | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as SchemaNode)
		: undefined;
}

function schemaValue(value: unknown): string {
	if (typeof value === "string") return value;
	if (value === undefined) return "undefined";
	try {
		return JSON.stringify(value) ?? String(value);
	} catch {
		return String(value);
	}
}

function badge(
	label: string,
	tone: "neutral" | "info" | "warning" = "neutral",
): string {
	return `<span class="du-badge du-badge-xs du-badge-${tone} schema-constraint">${esc(label)}</span>`;
}

function allowedSetName(node: SchemaNode): string | undefined {
	const marker = node[ALLOWED_FIELD_META_KEY];
	return typeof marker === "string" && marker ? marker : undefined;
}

function isNullSchema(node: SchemaNode): boolean {
	return node.type === "null" || node.const === null;
}

/** Fold JSON Schema's two nullable encodings into a human badge. */
function normalizeNullability(node: SchemaNode): NormalizedNode {
	if (Array.isArray(node.type) && node.type.includes("null")) {
		const types = node.type.filter((type) => type !== "null");
		return {
			node: {
				...node,
				type: types.length === 1 ? types[0] : types,
			},
			nullable: true,
		};
	}
	for (const key of ["anyOf", "oneOf"] as const) {
		const variants = node[key];
		if (!Array.isArray(variants)) continue;
		const records = variants.map(recordOf);
		const nonNull = records.filter(
			(variant): variant is SchemaNode => !!variant && !isNullSchema(variant),
		);
		if (nonNull.length === records.filter(Boolean).length) continue;
		if (nonNull.length === 0) continue;
		if (nonNull.length === 1) {
			const { [key]: _union, ...base } = node;
			return {
				node: { ...base, ...nonNull[0] },
				nullable: true,
			};
		}
		return {
			node: { ...node, [key]: nonNull },
			nullable: true,
		};
	}
	return { node, nullable: false };
}

function unionOf(node: SchemaNode):
	| {
			key: "anyOf" | "oneOf";
			variants: SchemaNode[];
	  }
	| undefined {
	for (const key of ["oneOf", "anyOf"] as const) {
		if (!Array.isArray(node[key])) continue;
		return {
			key,
			variants: node[key].map(recordOf).filter((v): v is SchemaNode => !!v),
		};
	}
	return undefined;
}

function typeLabel(node: SchemaNode, depth = 0): string {
	if (node.$ref !== undefined) return "reference";
	if (node.const !== undefined) return "const";
	const union = unionOf(node);
	if (union) return union.key === "oneOf" ? "one of" : "any of";
	const explicit = Array.isArray(node.type)
		? node.type.filter((type) => type !== "null").join(" | ")
		: typeof node.type === "string"
			? node.type
			: "";
	const type =
		explicit ||
		(recordOf(node.properties) ? "object" : "") ||
		(node.items !== undefined ? "array" : "") ||
		(Array.isArray(node.enum) ? "enum" : "") ||
		"any";
	if (type === "array" && depth < 3) {
		const items = recordOf(node.items);
		return `array<${items ? typeLabel(items, depth + 1) : "any"}>`;
	}
	return type;
}

function numberConstraint(
	node: SchemaNode,
	key: string,
	exclusiveKey: string,
): string[] {
	const value = node[key];
	if (typeof value !== "number" && typeof value !== "string") {
		if (typeof node[exclusiveKey] === "number") {
			return [
				`${exclusiveKey === "exclusiveMinimum" ? ">" : "<"} ${schemaValue(node[exclusiveKey])}`,
			];
		}
		return [];
	}
	if (node[exclusiveKey] === true) {
		return [`${key === "minimum" ? ">" : "<"} ${schemaValue(value)}`];
	}
	return [
		`${key === "minimum" ? "min" : "max"} ${schemaValue(value)}`,
		...(typeof node[exclusiveKey] === "number"
			? [
					`${exclusiveKey === "exclusiveMinimum" ? ">" : "<"} ${schemaValue(node[exclusiveKey])}`,
				]
			: []),
	];
}

function constraintsOf(node: SchemaNode, nullable: boolean): string[] {
	const constraints: string[] = [];
	if (nullable) constraints.push("nullable");
	const allowedSet = allowedSetName(node);
	if (allowedSet) constraints.push(`allowed set: ${allowedSet}`);
	if (Array.isArray(node.enum)) constraints.push(`enum · ${node.enum.length}`);
	if (node.const !== undefined)
		constraints.push(`const ${schemaValue(node.const)}`);
	const union = unionOf(node);
	if (union) constraints.push(`${union.key} · ${union.variants.length}`);
	const discriminator = discriminatorOf(node);
	if (discriminator) constraints.push(`discriminated: ${discriminator}`);
	constraints.push(...numberConstraint(node, "minimum", "exclusiveMinimum"));
	constraints.push(...numberConstraint(node, "maximum", "exclusiveMaximum"));
	for (const [key, label] of [
		["multipleOf", "multiple of"],
		["minLength", "min length"],
		["maxLength", "max length"],
		["minItems", "min items"],
		["maxItems", "max items"],
		["minProperties", "min properties"],
		["maxProperties", "max properties"],
	] as const) {
		if (node[key] !== undefined)
			constraints.push(`${label} ${schemaValue(node[key])}`);
	}
	if (typeof node.pattern === "string")
		constraints.push(`regex: ${node.pattern}`);
	if (typeof node.format === "string")
		constraints.push(`format: ${node.format}`);
	if (node.uniqueItems === true) constraints.push("unique items");
	if (node.additionalProperties === false) constraints.push("no extra fields");
	if (node.default !== undefined)
		constraints.push(`default ${schemaValue(node.default)}`);
	if (node.deprecated === true) constraints.push("deprecated");
	return constraints;
}

function constraintBadges(
	node: SchemaNode,
	nullable: boolean,
	required?: boolean,
): string {
	const badges = [
		...(required === undefined
			? []
			: [
					badge(
						required ? "required" : "optional",
						required ? "info" : "neutral",
					),
				]),
		...constraintsOf(node, nullable).map((constraint) =>
			badge(
				constraint,
				constraint === "deprecated"
					? "warning"
					: constraint.startsWith("allowed set:")
						? "info"
						: "neutral",
			),
		),
	];
	return badges.length
		? `<span class="schema-constraints">${badges.join("")}</span>`
		: '<span class="schema-muted">—</span>';
}

function descriptionHtml(node: SchemaNode): string {
	const title = typeof node.title === "string" ? node.title : "";
	const description =
		typeof node.description === "string" ? node.description : "";
	if (!title && !description) return '<span class="schema-muted">—</span>';
	return `${title ? `<strong class="schema-title">${esc(title)}</strong>` : ""}${title && description ? " " : ""}${description ? `<span>${esc(description)}</span>` : ""}`;
}

function valueChip(value: unknown): string {
	return `<code class="schema-value">${esc(schemaValue(value))}</code>`;
}

function valueList(values: readonly unknown[], limit: number): string {
	if (values.length === 0) return '<span class="schema-muted">0 values</span>';
	const preview = values.slice(0, limit).map(valueChip).join("");
	const remainder = values.slice(limit);
	return `<span class="schema-value-list">${preview}${remainder.length ? `<details class="schema-values-more"><summary>+${remainder.length} more</summary><span class="schema-value-list">${remainder.map(valueChip).join("")}</span></details>` : ""}</span>`;
}

function valuesHtml(node: SchemaNode, ctx: RenderContext): string {
	const groups: string[] = [];
	if (Array.isArray(node.enum)) {
		groups.push(
			`<div class="schema-values"><span class="schema-values-label">Values</span>${valueList(node.enum, ctx.valuePreviewLimit)}</div>`,
		);
	}
	const allowedSet = allowedSetName(node);
	if (allowedSet && Object.hasOwn(ctx.allowedSets, allowedSet)) {
		const values = ctx.allowedSets[allowedSet] ?? [];
		groups.push(
			`<div class="schema-values schema-allowed-values"><span class="schema-values-label">Allowed set · ${esc(allowedSet)}</span>${valueList(values, ctx.valuePreviewLimit)}</div>`,
		);
	}
	return groups.join("");
}

function pointerValue(root: SchemaNode, ref: string): SchemaNode | undefined {
	if (!ref.startsWith("#/")) return undefined;
	let current: unknown = root;
	for (const part of ref
		.slice(2)
		.split("/")
		.map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))) {
		const record = recordOf(current);
		if (!record || !Object.hasOwn(record, part)) return undefined;
		current = record[part];
	}
	return recordOf(current);
}

function refName(ref: string): string {
	return ref.split("/").at(-1) || ref;
}

function resolveReference(
	node: SchemaNode,
	ctx: RenderContext,
	activeRefs: ReadonlySet<string>,
): { node: SchemaNode; activeRefs: ReadonlySet<string> } {
	const ref = typeof node.$ref === "string" ? node.$ref : undefined;
	if (!ref || activeRefs.has(ref)) return { node, activeRefs };
	const target = pointerValue(ctx.root, ref);
	return target
		? { node: target, activeRefs: new Set([...activeRefs, ref]) }
		: { node, activeRefs };
}

function discriminatorOf(node: SchemaNode): string | undefined {
	const explicit = recordOf(node.discriminator)?.propertyName;
	if (typeof explicit === "string") return explicit;
	const union = unionOf(node);
	if (!union || union.variants.length < 2) return undefined;
	const variantProperties = union.variants.map((variant) =>
		recordOf(variant.properties),
	);
	if (variantProperties.some((properties) => !properties)) return undefined;
	const [first, ...rest] = variantProperties as SchemaNode[];
	return Object.keys(first).find((name) => {
		const firstValue = recordOf(first[name]);
		return (
			firstValue?.const !== undefined &&
			rest.every((properties) => {
				const candidate = recordOf(properties?.[name]);
				return candidate?.const !== undefined;
			})
		);
	});
}

function hasNestedStructure(node: SchemaNode): boolean {
	const properties = recordOf(node.properties);
	return (
		(!!properties && Object.keys(properties).length > 0) ||
		node.items !== undefined ||
		!!unionOf(node) ||
		!!recordOf(node.additionalProperties)
	);
}

function renderNode(
	input: SchemaNode,
	ctx: RenderContext,
	depth: number,
	activeRefs: ReadonlySet<string>,
): string {
	const ref = typeof input.$ref === "string" ? input.$ref : undefined;
	if (ref) {
		if (activeRefs.has(ref)) {
			return `<div class="schema-recursive"><code>${esc(refName(ref))}</code>${badge("recursive reference")}</div>`;
		}
		const target = pointerValue(ctx.root, ref);
		if (!target) {
			return `<div class="schema-recursive"><code>${esc(ref)}</code>${badge("external reference")}</div>`;
		}
		return renderNode(target, ctx, depth, new Set([...activeRefs, ref]));
	}
	if (depth > ctx.maxDepth) {
		return `<div class="schema-depth-limit">${badge("nesting limit", "warning")}<span>See raw schema for the remaining structure.</span></div>`;
	}
	const { node, nullable } = normalizeNullability(input);
	return `<div class="schema-node" data-schema-type="${esc(typeLabel(node))}"><div class="schema-node-meta"><code class="schema-type">${esc(typeLabel(node))}</code>${constraintBadges(node, nullable)}</div>${node.title || node.description ? `<div class="schema-description">${descriptionHtml(node)}</div>` : ""}${valuesHtml(node, ctx)}${renderChildren(node, ctx, depth, activeRefs)}${renderNestedNonObject(node, ctx, depth, activeRefs)}</div>`;
}

function renderChildren(
	node: SchemaNode,
	ctx: RenderContext,
	depth: number,
	activeRefs: ReadonlySet<string>,
): string {
	const properties = recordOf(node.properties);
	const parts: string[] = [];
	if (properties) {
		const required = new Set(
			Array.isArray(node.required)
				? node.required.filter((key): key is string => typeof key === "string")
				: [],
		);
		const rows = Object.entries(properties)
			.map(([name, childValue]) => {
				const child = resolveReference(
					recordOf(childValue) ?? {},
					ctx,
					activeRefs,
				);
				const normalized = normalizeNullability(child.node);
				const nested = hasNestedStructure(normalized.node)
					? `<tr class="schema-field-children"><td colspan="4"><details class="schema-nested"${depth < ctx.expandedDepth ? " open" : ""}><summary>Structure of <code>${esc(name)}</code></summary>${renderChildren(normalized.node, ctx, depth + 1, child.activeRefs)}${renderNestedNonObject(normalized.node, ctx, depth + 1, child.activeRefs)}</details></td></tr>`
					: "";
				return `<tr class="schema-field" data-schema-field="${esc(name)}"><th scope="row"><code class="schema-field-name">${esc(name)}</code></th><td><code class="schema-type">${esc(typeLabel(normalized.node))}</code></td><td>${constraintBadges(normalized.node, normalized.nullable, required.has(name))}</td><td class="schema-field-description">${descriptionHtml(normalized.node)}${valuesHtml(normalized.node, ctx)}</td></tr>${nested}`;
			})
			.join("");
		parts.push(
			`<div class="schema-table-wrap"><table class="du-table du-table-sm schema-table"><thead><tr><th>Field</th><th>Type</th><th>Constraints</th><th>Description</th></tr></thead><tbody>${rows || '<tr><td colspan="4" class="schema-muted">No declared fields</td></tr>'}</tbody></table></div>`,
		);
	}
	const additional = recordOf(node.additionalProperties);
	if (additional) {
		parts.push(
			`<details class="schema-nested"><summary>Additional property values</summary>${renderNode(additional, ctx, depth + 1, activeRefs)}</details>`,
		);
	}
	return parts.join("");
}

/** Array items and unions sit outside an object's property table. */
function renderNestedNonObject(
	node: SchemaNode,
	ctx: RenderContext,
	depth: number,
	activeRefs: ReadonlySet<string>,
): string {
	const parts: string[] = [];
	const items = recordOf(node.items);
	if (items) {
		parts.push(
			`<div class="schema-array-items"><div class="schema-subheading">Array items</div>${renderNode(items, ctx, depth, activeRefs)}</div>`,
		);
	}
	const union = unionOf(node);
	if (union) {
		parts.push(
			`<ol class="schema-variants">${union.variants
				.map(
					(variant, index) =>
						`<li><div class="schema-subheading">Option ${index + 1}</div>${renderNode(variant, ctx, depth, activeRefs)}</li>`,
				)
				.join("")}</ol>`,
		);
	}
	return parts.join("");
}

function toJsonSchema(schema: unknown): SchemaNode | undefined {
	if (schema instanceof z.ZodType) {
		return recordOf(
			z.toJSONSchema(schema, {
				unrepresentable: "any",
			}),
		);
	}
	return recordOf(schema);
}

/**
 * Render a Zod or persisted JSON Schema as a recursive field table.
 * Raw JSON is deliberately owned by the caller so it can keep the UI's raw/tree
 * preference and truncation controls.
 */
export function renderSchema(
	schema: unknown,
	opts: RenderSchemaOptions = {},
): string {
	const envelope = schema instanceof z.ZodType ? undefined : recordOf(schema);
	const wrapped =
		envelope?.completeness === true && envelope.schema !== undefined
			? envelope.schema
			: schema;
	let jsonSchema: SchemaNode | undefined;
	let conversionError = "";
	try {
		jsonSchema = toJsonSchema(wrapped);
	} catch (error) {
		conversionError = error instanceof Error ? error.message : String(error);
	}
	if (!jsonSchema) {
		return `<div class="schema-render schema-render-empty" role="note">${badge("structure unavailable", "warning")}<span>${esc(conversionError || "The recorded value is not a JSON Schema. See raw schema.")}</span></div>`;
	}
	const valuePreviewLimit = Math.max(
		1,
		Math.floor(opts.valuePreviewLimit ?? DEFAULT_VALUE_PREVIEW_LIMIT),
	);
	const ctx: RenderContext = {
		root: jsonSchema,
		allowedSets: opts.allowedSets ?? {},
		valuePreviewLimit,
		maxDepth: Math.max(1, Math.floor(opts.maxDepth ?? DEFAULT_MAX_DEPTH)),
		expandedDepth: Math.max(
			0,
			Math.floor(opts.expandedDepth ?? DEFAULT_EXPANDED_DEPTH),
		),
	};
	const completeness =
		envelope?.completeness === true
			? `<div class="schema-envelope">${badge("complete coverage", "info")}${typeof envelope.universe === "string" ? `<span>allowed set: <code>${esc(envelope.universe)}</code></span>` : ""}</div>`
			: "";
	return `<div class="schema-render">${completeness}${renderNode(jsonSchema, ctx, 0, new Set())}</div>`;
}
