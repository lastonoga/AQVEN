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
 * Identity: the cache key hashes the embedder's model label AND its source
 * (toString) — a different model or implementation never reuses vectors.
 * The fingerprint formula is untouched: the cache sits BELOW the resolved
 * embedder, inside the prepare* batch calls, so embeddingModel /
 * embeddingImplementation inputs stay byte-identical.
 *
 * Degradation: on a pre-migration DB without the table the cache is a no-op
 * (load → miss, store → skip) — correctness never depends on it.
 */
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

export type {
	Embedder,
	EmbedderInput,
	EmbeddingAdapterLike,
	EmbeddingVectorCache,
};
export { embedderIdentityKey, isEmbeddingAdapterLike, resolveEmbedder };

const CHUNK = 400;

function isNoSuchTable(error: unknown): boolean {
	return error instanceof Error && /no such table/i.test(error.message);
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
						sql: `SELECT text_hash, vector_json FROM embedding_cache
						      WHERE embedder_key = ? AND text_hash IN (${chunk.map(() => "?").join(",")})`,
						args: [embedderKey, ...chunk],
					});
					for (const row of rows.rows) {
						let vector: unknown;
						try {
							vector = JSON.parse(String(row.vector_json));
						} catch {
							continue; // malformed entry → honest miss, re-embed
						}
						if (
							!Array.isArray(vector) ||
							vector.some((value) => typeof value !== "number")
						) {
							continue;
						}
						for (const text of byHash.get(String(row.text_hash)) ?? []) {
							out.set(text, vector as number[]);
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
							JSON.stringify(entry.vector),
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
