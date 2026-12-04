import { createHash } from "node:crypto";

/** Deterministic JSON: object keys sorted recursively without shadow allocations. */
export function stableStringify(value: unknown): string {
	if (
		value === undefined ||
		typeof value === "function" ||
		typeof value === "symbol"
	) {
		return JSON.stringify(value);
	}
	const chunks: string[] = [];
	writeCanonical(value, chunks);
	return chunks.join("");
}

function writeBinaryDescriptor(bytes: Uint8Array, chunks: string[]): void {
	const sha256 = createHash("sha256").update(bytes).digest("hex");
	chunks.push(
		`{"__binary":{"byteLength":${bytes.byteLength},"sha256":${JSON.stringify(sha256)}}}`,
	);
}

function writeCanonical(value: unknown, chunks: string[]): void {
	if (value === null) {
		chunks.push("null");
		return;
	}
	const kind = typeof value;
	if (kind === "string") {
		chunks.push(JSON.stringify(value));
		return;
	}
	if (kind === "number") {
		chunks.push(Number.isFinite(value) ? String(value) : "null");
		return;
	}
	if (kind === "boolean") {
		chunks.push(value ? "true" : "false");
		return;
	}
	if (Array.isArray(value)) {
		chunks.push("[");
		for (let i = 0; i < value.length; i += 1) {
			if (i > 0) chunks.push(",");
			const item = value[i];
			if (
				item === undefined ||
				typeof item === "function" ||
				typeof item === "symbol"
			) {
				chunks.push("null");
			} else {
				writeCanonical(item, chunks);
			}
		}
		chunks.push("]");
		return;
	}
	if (value instanceof URL) {
		chunks.push(JSON.stringify(value.toString()));
		return;
	}
	if (value instanceof Date) {
		chunks.push(JSON.stringify(value.toISOString()));
		return;
	}
	if (value instanceof ArrayBuffer) {
		writeBinaryDescriptor(new Uint8Array(value), chunks);
		return;
	}
	if (ArrayBuffer.isView(value)) {
		writeBinaryDescriptor(
			new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
			chunks,
		);
		return;
	}
	if (kind === "object") {
		const source = value as Record<string, unknown>;
		const keys = Object.keys(source).sort();
		chunks.push("{");
		let first = true;
		for (let i = 0; i < keys.length; i += 1) {
			const key = keys[i] as string;
			const item = source[key];
			if (
				item === undefined ||
				typeof item === "function" ||
				typeof item === "symbol"
			) {
				continue;
			}
			if (!first) chunks.push(",");
			first = false;
			chunks.push(`${JSON.stringify(key)}:`);
			writeCanonical(item, chunks);
		}
		chunks.push("}");
		return;
	}
	chunks.push(JSON.stringify(value));
}

export function contentHash(value: unknown): string {
	return createHash("sha256").update(stableStringify(value)).digest("hex");
}
