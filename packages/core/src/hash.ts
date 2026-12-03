import { createHash } from "node:crypto";

/** Deterministic JSON: object keys sorted recursively. */
export function stableStringify(value: unknown): string {
	return JSON.stringify(canonicalize(value));
}

function canonicalize(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonicalize);
	if (value instanceof URL) return value.toString();
	if (value instanceof Date) return value.toISOString();
	if (value instanceof ArrayBuffer) {
		const bytes = new Uint8Array(value);
		return {
			__binary: {
				byteLength: bytes.byteLength,
				sha256: createHash("sha256").update(bytes).digest("hex"),
			},
		};
	}
	if (ArrayBuffer.isView(value)) {
		const bytes = new Uint8Array(
			value.buffer,
			value.byteOffset,
			value.byteLength,
		);
		return {
			__binary: {
				byteLength: bytes.byteLength,
				sha256: createHash("sha256").update(bytes).digest("hex"),
			},
		};
	}
	if (value && typeof value === "object") {
		const source = value as Record<string, unknown>;
		const entries: Array<readonly [string, unknown]> = [];
		for (const key of Object.keys(source).sort()) {
			const item = source[key];
			if (item !== undefined) entries.push([key, canonicalize(item)]);
		}
		return Object.fromEntries(entries);
	}
	return value;
}

export function contentHash(value: unknown): string {
	return createHash("sha256").update(stableStringify(value)).digest("hex");
}
