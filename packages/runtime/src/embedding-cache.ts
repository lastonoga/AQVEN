/**
 * Persisted embedding vectors (owner WRITE-perf, 25.11.2026).
 *
 * The first computation of a report (run finalize hook / first derive) pays
 * the embedder and writes the vectors here; every later derive — recompute
 * via API/CLI, hook re-runs — reuses them, so a recompute makes NO embedder
 * call for already-seen texts (owner: "there must be zero embedding calls
 * during recompute"). Side effect: reports become deterministic across recomputes
 * (the hosted embedder jitters ~1e-4 between identical batches — pitfall
 * embeddings--api-jitter-flips-near-threshold-matches).
 *
 * Storage format:
 * - New writes store Zstandard-compressed IEEE-754 little-endian Float64 BLOBs
 *   (bit-for-bit identical `number[]` round-trip with ~3.5x–5x less SQLite space
 *   than ASCII `JSON.stringify`).
 * - Reads transparently decode BOTH legacy UTF-8 JSON arrays (`storage = 'text'`)
 *   and binary Float64 / zstd(Float64) BLOBs (`storage = 'blob'`), using
 *   `CAST(vector_json AS BLOB)` + `typeof(vector_json)` so `@libsql/client`
 *   never attempts UTF-8 string decoding on binary BLOB cells.
 */
import {
	constants as zlibConstants,
	zstdCompressSync,
	zstdDecompressSync,
} from "node:zlib";
import { contentHash } from "@aqven/core";
import {
	type Embedder,
	type EmbedderInput,
	type EmbeddingAdapterLike,
	type EmbeddingVectorCache,
	embedderIdentityKey,
	isEmbeddingAdapterLike,
	resolveEmbedder,
} from "@aqven/matching";
import type { Client } from "@libsql/client";
import { isZstdFrame } from "./step-io-file";

export type {
	Embedder,
	EmbedderInput,
	EmbeddingAdapterLike,
	EmbeddingVectorCache,
};
export { embedderIdentityKey, isEmbeddingAdapterLike, resolveEmbedder };

const CHUNK = 400;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

function isNoSuchTable(error: unknown): boolean {
	return error instanceof Error && /no such table/i.test(error.message);
}

function toBuffer(value: unknown): Buffer | null {
	if (Buffer.isBuffer(value)) return value;
	if (value instanceof ArrayBuffer) return Buffer.from(value);
	if (ArrayBuffer.isView(value)) {
		return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
	}
	if (typeof value === "string") return Buffer.from(value, "utf8");
	return null;
}

export function encodeEmbeddingVectorBlob(
	vector: readonly number[],
	level = 3,
): Uint8Array {
	const raw = Buffer.allocUnsafe(vector.length * 8);
	for (let i = 0; i < vector.length; i += 1) {
		raw.writeDoubleLE(vector[i] as number, i * 8);
	}
	const compressed = zstdCompressSync(raw, {
		params: {
			[zlibConstants.ZSTD_c_compressionLevel]: level,
		},
	});
	return new Uint8Array(
		compressed.buffer,
		compressed.byteOffset,
		compressed.byteLength,
	);
}

export function decodeEmbeddingVectorCell(
	rawValue: unknown,
	storageType?: unknown,
): number[] | null {
	if (rawValue === null || rawValue === undefined) return null;
	const storage = typeof storageType === "string" ? storageType : undefined;

	if (storage === "blob") {
		const buf = toBuffer(rawValue);
		if (!buf) return null;
		let rawBytes: Buffer;
		try {
			rawBytes = isZstdFrame(buf) ? zstdDecompressSync(buf) : buf;
		} catch {
			return null;
		}
		if (rawBytes.byteLength % 8 !== 0) return null;
		const len = rawBytes.byteLength / 8;
		const out = new Array<number>(len);
		for (let i = 0; i < len; i += 1) {
			const val = rawBytes.readDoubleLE(i * 8);
			if (typeof val !== "number" || Number.isNaN(val)) return null;
			out[i] = val;
		}
		return out;
	}

	let jsonText: string;
	if (typeof rawValue === "string") {
		jsonText = rawValue;
	} else {
		const buf = toBuffer(rawValue);
		if (!buf) return null;
		try {
			jsonText = UTF8_DECODER.decode(buf);
		} catch {
			return null;
		}
	}
	try {
		const parsed = JSON.parse(jsonText) as unknown;
		if (
			!Array.isArray(parsed) ||
			parsed.some((value) => typeof value !== "number")
		) {
			return null;
		}
		return parsed as number[];
	} catch {
		return null;
	}
}

export function createDbEmbeddingCache(
	client: Client,
	embedder: Embedder | EmbeddingAdapterLike,
): EmbeddingVectorCache {
	const embedderKey = embedderIdentityKey(embedder);
	return {
		async load(texts: string[]): Promise<Map<string, number[]>> {
			const out = new Map<string, number[]>();
			if (texts.length === 0) return out;
			const byHash = new Map<string, string[]>();
			for (const text of texts) {
				const hash = contentHash(text);
				byHash.set(hash, [...(byHash.get(hash) ?? []), text]);
			}
			const hashes = [...byHash.keys()];
			try {
				for (let i = 0; i < hashes.length; i += CHUNK) {
					const chunk = hashes.slice(i, i + CHUNK);
					const rows = await client.execute({
						sql: `SELECT text_hash,
						             CAST(vector_json AS BLOB) AS vector_raw,
						             typeof(vector_json) AS vector_storage
						      FROM embedding_cache
						      WHERE embedder_key = ? AND text_hash IN (${chunk.map(() => "?").join(",")})`,
						args: [embedderKey, ...chunk],
					});
					for (const row of rows.rows) {
						const vector = decodeEmbeddingVectorCell(
							row.vector_raw,
							row.vector_storage,
						);
						if (!vector) continue; // malformed entry → honest miss, re-embed
						for (const text of byHash.get(String(row.text_hash)) ?? []) {
							out.set(text, vector);
						}
					}
				}
			} catch (error) {
				if (isNoSuchTable(error)) return out;
				throw error;
			}
			return out;
		},
		async store(
			entries: ReadonlyArray<{ text: string; vector: number[] }>,
		): Promise<void> {
			if (entries.length === 0) return;
			try {
				await client.batch(
					entries.map((entry) => ({
						sql: `INSERT OR IGNORE INTO embedding_cache (embedder_key, text_hash, vector_json)
						      VALUES (?, ?, ?)`,
						args: [
							embedderKey,
							contentHash(entry.text),
							encodeEmbeddingVectorBlob(entry.vector),
						],
					})),
					"write",
				);
			} catch (error) {
				if (isNoSuchTable(error)) return;
				throw error;
			}
		},
	};
}
