import { z } from "zod";
import { PatternConfigError } from "./errors";

/**
 * Variant C: allowed-set as a field marker on the output schema.
 *
 * The output schema is static; a field declares itself dynamic via
 * allowedField("name"). The inference spec provides the values selector by
 * name; defineInference resolves marked fields into z.enum(values) per call
 * (resolveAllowedSets rebuilds the schema graph, preserving strict/check/min).
 *
 *   // schema.ts
 *   itemId: allowedField("itemId"),
 *   // inference.ts
 *   allowedSets: { itemId: (input) => input.items.map((item) => item.itemId) },
 */

/** JSON Schema metadata key emitted by allowedField via Zod's global registry. */
export const ALLOWED_FIELD_META_KEY = "x-allowed-set";

const MARKER = ALLOWED_FIELD_META_KEY;

/** Marks a schema field as resolved from an allowed-set selector by name. */
export function allowedField(name: string) {
	return z.string().meta({ [MARKER]: name });
}

type AnyZod = z.ZodType & {
	_zod: {
		def: Record<string, unknown> & {
			type?: string;
			checks?: unknown[];
			catchall?: { _zod?: { def?: { type?: string } } };
			element?: unknown;
			innerType?: unknown;
			options?: unknown[];
		};
	};
};

function isZodObject(node: unknown): node is z.ZodObject & AnyZod {
	return node instanceof z.ZodObject;
}

function isStrictObject(node: AnyZod): boolean {
	const catchall = node._zod.def.catchall;
	return catchall?._zod?.def?.type === "never";
}

function preserveChecksAndMeta<T extends z.ZodType>(
	source: unknown,
	target: T,
	options?: { dropAllowedMarker?: boolean },
): T {
	let result: z.ZodType = target;
	const checks = (source as AnyZod | undefined)?._zod?.def?.checks;
	if (Array.isArray(checks) && checks.length > 0) {
		result = result.check(...(checks as never[]));
	}
	const meta = z.core.globalRegistry.get(source as z.ZodType);
	if (meta) {
		const filtered = options?.dropAllowedMarker
			? Object.fromEntries(
					Object.entries(meta).filter(([key]) => key !== MARKER),
				)
			: meta;
		if (Object.keys(filtered).length > 0) {
			result = result.meta(filtered);
		}
	}
	return result as T;
}

function resolveNode(node: unknown, sets: Record<string, z.ZodType>): unknown {
	if (!node || typeof node !== "object") return node;

	// Marker: substitute with the computed enum (meta lives in the registry).
	const marker = z.core.globalRegistry.get(node as z.ZodType)?.[MARKER];
	if (typeof marker === "string") {
		const replacement = sets[marker];
		if (!replacement) {
			throw new PatternConfigError(
				`No allowed set provided for marked field "${marker}"`,
			);
		}
		return preserveChecksAndMeta(node, replacement, {
			dropAllowedMarker: true,
		});
	}

	if (isZodObject(node)) {
		const shape = Object.fromEntries(
			Object.entries(node.shape).map(([key, child]) => [
				key,
				resolveNode(child, sets),
			]),
		);
		let resolved: z.ZodObject = z.object(shape as Record<string, z.ZodType>);
		if (isStrictObject(node)) {
			resolved = resolved.strict() as z.ZodObject;
		}
		return preserveChecksAndMeta(node, resolved);
	}

	if (node instanceof z.ZodArray) {
		const element = resolveNode(node.element, sets) as z.ZodType;
		return preserveChecksAndMeta(node, z.array(element));
	}

	// Pipes (z.preprocess/z.transform): resolve both sides so markers on either
	// pre- or post-pipe schemas are substituted while transforms stay untouched.
	if (node instanceof z.ZodPipe) {
		const pipe = node as z.ZodPipe;
		const resolvedIn = resolveNode(pipe.def.in, sets) as z.ZodType;
		const resolvedOut = resolveNode(pipe.def.out, sets) as z.ZodType;
		return preserveChecksAndMeta(node, z.pipe(resolvedIn, resolvedOut));
	}

	if (node instanceof z.ZodOptional) {
		return preserveChecksAndMeta(
			node,
			z.optional(resolveNode(node.unwrap(), sets) as z.ZodType),
		);
	}
	if (node instanceof z.ZodNullable) {
		return preserveChecksAndMeta(
			node,
			z.nullable(resolveNode(node.unwrap(), sets) as z.ZodType),
		);
	}
	if (node instanceof z.ZodDefault) {
		const inner = resolveNode(node.unwrap(), sets) as z.ZodType;
		const resolved =
			inner instanceof z.ZodType
				? z._default(
						inner,
						(node as unknown as { _zod: { def: { defaultValue: unknown } } })
							._zod.def.defaultValue,
					)
				: inner;
		return preserveChecksAndMeta(node, resolved);
	}
	if (node instanceof z.ZodCatch) {
		const inner = resolveNode(node.unwrap(), sets) as z.ZodType;
		return preserveChecksAndMeta(
			node,
			z.catch(inner, node.def.catchValue as never),
		);
	}
	if (node instanceof z.ZodReadonly) {
		const inner = resolveNode(node.unwrap(), sets) as z.ZodType;
		return preserveChecksAndMeta(node, z.readonly(inner));
	}
	// DiscriminatedUnion extends ZodUnion in Zod v4, so check it first.
	if (node instanceof z.ZodDiscriminatedUnion) {
		const def = node.def;
		const options = def.options.map(
			(option) => resolveNode(option, sets) as z.ZodType,
		);
		return preserveChecksAndMeta(
			node,
			z.discriminatedUnion(
				def.discriminator,
				options as unknown as Parameters<typeof z.discriminatedUnion>[1],
			),
		);
	}
	if (node instanceof z.ZodUnion) {
		const options = (node as unknown as { options: unknown[] }).options.map(
			(option) => resolveNode(option, sets) as z.ZodType,
		);
		return preserveChecksAndMeta(
			node,
			z.union(options as [z.ZodType, z.ZodType, ...z.ZodType[]]),
		);
	}
	if (node instanceof z.ZodRecord) {
		const def = node.def;
		const keyType = resolveNode(
			def.keyType,
			sets,
		) as unknown as z.core.$ZodRecordKey;
		const valueType = resolveNode(def.valueType, sets) as z.ZodType;
		return preserveChecksAndMeta(node, z.record(keyType, valueType));
	}
	if (node instanceof z.ZodTuple) {
		const def = node.def;
		const items = def.items.map((item) => resolveNode(item, sets) as z.ZodType);
		const rest = def.rest ? (resolveNode(def.rest, sets) as z.ZodType) : null;
		return preserveChecksAndMeta(
			node,
			rest
				? z.tuple(items as [z.ZodType, ...z.ZodType[]], rest)
				: z.tuple(items as [z.ZodType, ...z.ZodType[]]),
		);
	}
	if (node instanceof z.ZodIntersection) {
		const def = node.def;
		const left = resolveNode(def.left, sets) as z.ZodType;
		const right = resolveNode(def.right, sets) as z.ZodType;
		return preserveChecksAndMeta(node, z.intersection(left, right));
	}

	return node;
}

function childNodesOf(node: unknown): unknown[] {
	if (node instanceof z.ZodObject) {
		return Object.values(node.shape);
	}
	if (node instanceof z.ZodArray) {
		return [node.element];
	}
	if (
		node instanceof z.ZodOptional ||
		node instanceof z.ZodNullable ||
		node instanceof z.ZodDefault ||
		node instanceof z.ZodCatch ||
		node instanceof z.ZodReadonly
	) {
		return [node.unwrap()];
	}
	if (node instanceof z.ZodPipe) {
		const pipe = node as z.ZodPipe;
		return [pipe.def.in, pipe.def.out];
	}
	if (node instanceof z.ZodDiscriminatedUnion || node instanceof z.ZodUnion) {
		return (node as unknown as { options: unknown[] }).options;
	}
	if (node instanceof z.ZodRecord) {
		return [node.def.keyType, node.def.valueType];
	}
	if (node instanceof z.ZodTuple) {
		const def = node.def;
		return def.rest ? [...def.items, def.rest] : [...def.items];
	}
	if (node instanceof z.ZodIntersection) {
		return [node.def.left, node.def.right];
	}
	return [];
}

/** Substitute every allowedField-marked node with its computed schema. */
export function resolveAllowedSets<T extends z.ZodType>(
	schema: T,
	sets: Record<string, z.ZodType>,
): T {
	const markers = collectAllowedMarkers(schema);
	for (const name of Object.keys(sets)) {
		if (!markers.includes(name)) {
			throw new PatternConfigError(
				`Allowed set "${name}" is declared but no allowedField("${name}") marker exists in the output schema — dead declaration or wrong field name.`,
			);
		}
	}
	return resolveNode(schema, sets) as T;
}

/** Names of all allowedField markers in a schema (for static validation). */
export function collectAllowedMarkers(schema: unknown): string[] {
	const markers: string[] = [];
	const walk = (node: unknown): void => {
		if (!node || typeof node !== "object") return;
		if (isWithCompleteness(node)) {
			walk(node.schema);
			return;
		}
		const marker = z.core.globalRegistry.get(node as z.ZodType)?.[MARKER];
		if (typeof marker === "string") markers.push(marker);
		for (const child of childNodesOf(node)) {
			walk(child);
		}
	};
	walk(schema);
	return markers;
}

/**
 * Completeness wrapper: schema template with an allowed-field marker plus a
 * completeness check resolved at call time from the enum's values
 * (universe = the allowed set itself, so no input dependency in the schema).
 */
export interface WithCompleteness<T extends z.ZodType> {
	__kind: "completeness";
	schema: T;
	refs: (output: z.infer<T>) => string[];
	/** Name of the allowed set whose enum is the universe. */
	universe: string;
}

export function withCompleteness<T extends z.ZodType>(
	schema: T,
	completeness: {
		refs: (output: z.infer<T>) => string[];
		universe: string;
	},
): WithCompleteness<T> {
	return { __kind: "completeness", schema, ...completeness };
}

export function isWithCompleteness(
	value: unknown,
): value is WithCompleteness<z.ZodType> {
	return (
		!!value &&
		typeof value === "object" &&
		(value as { __kind?: unknown }).__kind === "completeness"
	);
}

/** Enum values out of a resolved allowed-set schema (for completeness). */
export function allowedValuesOf(schema: z.ZodType): string[] {
	const json = z.toJSONSchema(schema);
	return Array.isArray(json.enum) ? json.enum.map(String) : [];
}
