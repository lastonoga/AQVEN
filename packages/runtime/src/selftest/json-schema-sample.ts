/**
 * Minimal valid sample from a JSON Schema (subset covering zod→JSON-schema
 * output). Used by the selftest mock model: it must return output the
 * step's schema accepts, otherwise the probe test fails for the wrong reason.
 */
export function sampleFromJsonSchema(schema: unknown): unknown {
	if (!schema || typeof schema !== "object") return null;
	const node = schema as Record<string, unknown>;

	if (node.const !== undefined) return node.const;
	if (Array.isArray(node.enum) && node.enum.length > 0) return node.enum[0];
	if (Array.isArray(node.anyOf) && node.anyOf.length > 0) {
		return sampleFromJsonSchema(node.anyOf[0]);
	}
	if (Array.isArray(node.oneOf) && node.oneOf.length > 0) {
		return sampleFromJsonSchema(node.oneOf[0]);
	}
	if (Array.isArray(node.allOf) && node.allOf.length > 0) {
		return Object.assign(
			{},
			...node.allOf.map((part) => sampleFromJsonSchema(part)),
		);
	}

	const type = Array.isArray(node.type)
		? node.type.find((entry) => entry !== "null")
		: node.type;

	switch (type) {
		case "string":
			return typeof node.minLength === "number" && node.minLength > 1
				? "x".repeat(Math.min(node.minLength, 32))
				: "x";
		case "number":
		case "integer": {
			const minimum = typeof node.minimum === "number" ? node.minimum : 0;
			const maximum = typeof node.maximum === "number" ? node.maximum : 1;
			return type === "integer" ? Math.ceil(minimum) : (minimum + maximum) / 2;
		}
		case "boolean":
			return true;
		case "null":
			return null;
		case "array": {
			const minItems = typeof node.minItems === "number" ? node.minItems : 0;
			const itemSchema = node.items;
			// Enum-keyed arrays (e.g. one decision per zoneId from an allowed
			// set): emit one element per enum value so completeness validators
			// (one decision per zone, count == zones count) pass on mock output.
			// Emit the FULL enum, not a slice — a cap undercovers completeness
			// (withCompleteness/exactlyCovers) for any universe larger than it.
			const itemObject =
				itemSchema && typeof itemSchema === "object"
					? (itemSchema as Record<string, unknown>)
					: undefined;
			const enumEntry = itemObject?.properties
				? Object.entries(itemObject.properties as Record<string, unknown>).find(
						([, value]) =>
							value &&
							typeof value === "object" &&
							Array.isArray((value as { enum?: unknown }).enum),
					)
				: undefined;
			if (enumEntry) {
				const [enumKey, enumSchema] = enumEntry as [
					string,
					{ enum: unknown[] },
				];
				return enumSchema.enum.map((value) => {
					const element = sampleFromJsonSchema(itemSchema) as Record<
						string,
						unknown
					>;
					return { ...element, [enumKey]: value };
				});
			}
			const item = sampleFromJsonSchema(itemSchema);
			return Array.from({ length: Math.min(minItems, 2) }, () => item);
		}
		default: {
			if (node.properties && typeof node.properties === "object") {
				const required = new Set(
					Array.isArray(node.required) ? node.required.map(String) : [],
				);
				const out: Record<string, unknown> = {};
				for (const [key, child] of Object.entries(
					node.properties as Record<string, unknown>,
				)) {
					// Optional fields are sampled too: stricter than required, keeps
					// the output honest for superRefine validators.
					void required;
					out[key] = sampleFromJsonSchema(child);
				}
				return out;
			}
			return {};
		}
	}
}
