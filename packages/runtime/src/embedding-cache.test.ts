/**
 * Write-through embedding cache (owner WRITE-perf, 25.11.2026).
 *
 * The invariant under test: a recompute of an already-computed report makes
 * NO embedder call — the vectors were persisted by the first computation
 * (run finalize hook / first derive) and are reused. Every test asserts the
 * fault (extra embedder spend / wrong reuse), not the happy path.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createPlatformDb } from "@aqven/db";
import type { Client } from "@libsql/client";
import {
	type EmbeddingAdapterLike,
	createDbEmbeddingCache,
	embedderIdentityKey,
	resolveEmbedder,
} from "./embedding-cache";
import { recomputeStabilityReport } from "./lifecycle";
import { deriveRunGoldenComparison } from "./run-golden";
import type { ProbeDefinition } from "./runtime";
import {
	type EmbeddingVectorCache,
	type StabilitySpec,
	prepareKernel,
} from "./stability";

function spyEmbedder(model: string, calls: string[][]) {
	return Object.assign(
		async (texts: string[]): Promise<number[][]> => {
			calls.push(texts);
			return texts.map((text) => [text.length, text.startsWith("a") ? 1 : 0]);
		},
		{ model },
	);
}

const SPEC: StabilitySpec = {
	items: (result) =>
		(result as { names: string[] }).names.map((name) => ({ name })),
	identity: "name",
	fields: { name: { type: "embedding", threshold: 0.8 } },
};

function probe(): ProbeDefinition {
	return {
		id: "probe.golden",
		version: 1,
		sourceHash: "probe-golden-source-v1",
		golden: { set: "gold" },
		stability: SPEC,
	};
}

async function seed(
	client: Client,
	options: { result?: unknown; goldenNames?: string[]; matrixId?: string } = {},
): Promise<void> {
	await client.execute(
		"INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('hash-golden', 'probe', 'probe.golden', '1', '{}')",
	);
	await client.execute({
		sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
		      model_requested, resolved_policy_json, matrix_id)
		      VALUES ('run-g1', 'hash-golden', 'probe.golden', 'full', 'done', 'dataset', 'input', 'model-v1', '{}', ?)`,
		args: [options.matrixId ?? null],
	});
	await client.execute({
		sql: "INSERT INTO artifacts (run_id, name, json) VALUES ('run-g1', 'result', ?)",
		args: [JSON.stringify(options.result ?? { names: ["alpha"] })],
	});
	await client.execute(
		"INSERT INTO golden_sets (golden_id, name, version, status) VALUES ('golden-v1', 'gold', 1, 'approved')",
	);
	for (const [index, name] of (options.goldenNames ?? ["alpha"]).entries()) {
		await client.execute({
			sql: "INSERT INTO golden_items (golden_id, item_key, payload_json) VALUES ('golden-v1', ?, ?)",
			args: [`item-${index}`, JSON.stringify({ name })],
		});
	}
}

const probes = () =>
	new Map([["probe.golden", { definition: probe() }]] as const);

test("recompute reuses persisted embeddings: the second derive makes ZERO embedder calls", async () => {
	const client = await createPlatformDb(":memory:");
	const calls: string[][] = [];
	try {
		await seed(client);
		const embedder = spyEmbedder("embed-v1", calls);
		const first = await deriveRunGoldenComparison({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: probes(),
			embedder,
		});
		assert.equal(first.status, "ok");
		assert.ok(calls.length >= 1, "the first computation pays the embedder");
		const paidCalls = calls.length;
		const stored = (
			await client.execute("SELECT COUNT(*) AS n FROM embedding_cache")
		).rows[0];
		assert.ok(Number(stored?.n) > 0, "vectors are persisted at write time");

		// Forced recompute (the API/CLI recompute path): same inputs, the
		// persisted vectors must serve it without any embedder call.
		const second = await deriveRunGoldenComparison({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: probes(),
			embedder,
			recompute: true,
		});
		assert.equal(second.status, "ok");
		assert.equal(
			calls.length,
			paidCalls,
			"recompute must NOT call the embedder for already-seen texts",
		);
		if (first.status === "ok" && second.status === "ok") {
			assert.deepEqual(
				JSON.parse(JSON.stringify(second.comparison)),
				JSON.parse(JSON.stringify(first.comparison)),
				"cached recompute is byte-identical (deterministic, no embedder jitter)",
			);
			assert.equal(
				second.fingerprint,
				first.fingerprint,
				"the cache never changes the fingerprint formula",
			);
		}
	} finally {
		client.close();
	}
});

test("matrix recompute reuses persisted embeddings: second recomputeStabilityReport makes ZERO embedder calls", async () => {
	const client = await createPlatformDb(":memory:");
	const calls: string[][] = [];
	try {
		await seed(client, { matrixId: "matrix-1" });
		// second rep of the matrix (distinct run, same result shape)
		await client.execute(
			`INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
			  model_requested, resolved_policy_json, matrix_id)
			  VALUES ('run-g2', 'hash-golden', 'probe.golden', 'full', 'done', 'dataset', 'input', 'model-v1', '{}', 'matrix-1')`,
		);
		await client.execute(
			"INSERT INTO artifacts (run_id, name, json) VALUES ('run-g2', 'result', '{\"names\":[\"alpha\"]}')",
		);
		const embedder = spyEmbedder("embed-v1", calls);
		const config = { resources: { embedder } };
		const ctx = { client, probes: probes(), config };
		const first = await recomputeStabilityReport("matrix-1", ctx);
		assert.ok(calls.length >= 1, "first matrix computation pays the embedder");
		const paidCalls = calls.length;
		const firstJson = JSON.stringify(first.payload);
		const second = await recomputeStabilityReport("matrix-1", ctx);
		assert.equal(
			calls.length,
			paidCalls,
			"matrix recompute must NOT call the embedder for already-seen texts",
		);
		assert.equal(
			JSON.stringify(second.payload),
			firstJson,
			"cached matrix payload is byte-identical",
		);
		assert.equal(second.fingerprint, first.fingerprint);
	} finally {
		client.close();
	}
});

test("cache is keyed by embedder identity: a different model never reuses vectors", async () => {
	const client = await createPlatformDb(":memory:");
	const callsA: string[][] = [];
	const callsB: string[][] = [];
	try {
		await seed(client);
		const a = spyEmbedder("model-a", callsA);
		const b = spyEmbedder("model-b", callsB);
		assert.notEqual(
			embedderIdentityKey(a),
			embedderIdentityKey(b),
			"identity includes the model label",
		);
		await deriveRunGoldenComparison({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: probes(),
			embedder: a,
		});
		assert.ok(callsA.length >= 1);
		await deriveRunGoldenComparison({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: probes(),
			embedder: b,
			recompute: true,
		});
		assert.ok(
			callsB.length >= 1,
			"a different model must re-embed, never reuse another model's vectors",
		);
	} finally {
		client.close();
	}
});

test("changed run text embeds ONLY the new text; cached texts are not re-embedded", async () => {
	const client = await createPlatformDb(":memory:");
	const calls: string[][] = [];
	try {
		await seed(client);
		const embedder = spyEmbedder("embed-v1", calls);
		await deriveRunGoldenComparison({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: probes(),
			embedder,
		});
		const paidTexts = calls.flat();
		assert.ok(paidTexts.includes("alpha"));
		await client.execute(
			"UPDATE artifacts SET json = '{\"names\":[\"beta\"]}' WHERE run_id = 'run-g1' AND name = 'result'",
		);
		await deriveRunGoldenComparison({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: probes(),
			embedder,
			recompute: true,
		});
		const newTexts = calls.slice(1).flat();
		assert.ok(newTexts.includes("beta"), "the new text is embedded");
		assert.ok(
			!newTexts.includes("alpha"),
			"the cached golden text is NOT re-embedded",
		);
	} finally {
		client.close();
	}
});

test("pre-migration DB without the cache table degrades to direct embedder calls", async () => {
	const client = await createPlatformDb(":memory:");
	const calls: string[][] = [];
	try {
		await seed(client);
		await client.execute("DROP TABLE embedding_cache");
		const embedder = spyEmbedder("embed-v1", calls);
		const first = await deriveRunGoldenComparison({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: probes(),
			embedder,
		});
		assert.equal(first.status, "ok", "correctness never depends on the cache");
		const second = await deriveRunGoldenComparison({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: probes(),
			embedder,
			recompute: true,
		});
		assert.equal(second.status, "ok");
		assert.ok(calls.length >= 2, "without the table every derive embeds");
	} finally {
		client.close();
	}
});

/* ---------- parallel-reps race (owner @101): atomic lookup/write ---------- */

interface Deferred<T> {
	promise: Promise<T>;
	resolve: (value: T) => void;
}

function deferred<T = void>(): Deferred<T> {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

test("race: two concurrent misses of the SAME text share ONE embedder call (mutant: no dedup goes red)", async () => {
	// Controlled cache: both loads are gated so they provably MISS before
	// either derive stores — the exact parallel-rep finalize race.
	const loadGates = [deferred(), deferred()];
	let loadCount = 0;
	const stored = new Map<string, number[]>();
	const cache: EmbeddingVectorCache = {
		load: async (texts) => {
			const gate = loadGates[loadCount];
			loadCount += 1;
			await gate?.promise;
			return new Map(
				texts
					.filter((text) => stored.has(text))
					.map((text) => [text, stored.get(text) as number[]]),
			);
		},
		store: async (entries) => {
			for (const entry of entries) stored.set(entry.text, entry.vector);
		},
	};
	const entered = deferred();
	const release = deferred();
	const calls: string[][] = [];
	const embedder = Object.assign(
		async (texts: string[]): Promise<number[][]> => {
			calls.push(texts);
			entered.resolve();
			await release.promise;
			return texts.map((text) => [text.length, 1]);
		},
		{ model: "race-embed-unit" },
	);
	const a = prepareKernel("embedding", embedder, ["alpha", "beta"], cache);
	const b = prepareKernel("embedding", embedder, ["alpha", "beta"], cache);
	loadGates[0]?.resolve(); // derive A: load misses → registers in-flight → embeds
	await entered.promise; // A is INSIDE the embedder; the batch is registered
	loadGates[1]?.resolve(); // derive B: load misses → must AWAIT A, not re-embed
	release.resolve();
	const [ka, kb] = await Promise.all([a, b]);
	assert.equal(
		calls.length,
		1,
		"two concurrent misses of the same texts → ONE embedder call",
	);
	assert.deepEqual(calls[0], ["alpha", "beta"]);
	const item = (text: string) => ({ id: text, text, fields: {} });
	assert.ok(Math.abs(ka(item("alpha"), item("alpha")) - 1) < 1e-9);
	assert.ok(
		Math.abs(kb(item("alpha"), item("alpha")) - 1) < 1e-9,
		"the waiting derive reuses the SAME vectors (no jitter, no second batch)",
	);
	assert.equal(
		ka(item("alpha"), item("beta")),
		kb(item("alpha"), item("beta")),
		"both kernels are built from identical vectors",
	);
});

test("race integration: two concurrent matrix derives (parallel reps) pay the embedder ONCE", async () => {
	const client = await createPlatformDb(":memory:");
	const calls: string[][] = [];
	const entered = deferred();
	const release = deferred();
	const bothLoadsDone = deferred();
	try {
		await seed(client, { matrixId: "matrix-race" });
		await client.execute(
			`INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
			  model_requested, resolved_policy_json, matrix_id)
			  VALUES ('run-g2', 'hash-golden', 'probe.golden', 'full', 'done', 'dataset', 'input', 'model-v1', '{}', 'matrix-race')`,
		);
		await client.execute(
			"INSERT INTO artifacts (run_id, name, json) VALUES ('run-g2', 'result', '{\"names\":[\"alpha\"]}')",
		);
		// Readiness: count COMPLETED embedding_cache loads (both derives miss
		// while the embedder is gated) — explicit condition, no sleeps.
		const originalExecute = client.execute.bind(client);
		let cacheLoadsDone = 0;
		(client as { execute: unknown }).execute = (statement: unknown) => {
			const result = originalExecute(statement as never);
			const sql =
				typeof statement === "object" && statement !== null
					? String((statement as { sql?: unknown }).sql ?? "")
					: "";
			if (sql.includes("FROM embedding_cache")) {
				void result
					.then(() => {
						cacheLoadsDone += 1;
						if (cacheLoadsDone === 2) bothLoadsDone.resolve();
					})
					.catch(() => {});
			}
			return result;
		};
		const embedder = Object.assign(
			async (texts: string[]): Promise<number[][]> => {
				calls.push(texts);
				entered.resolve();
				await release.promise;
				return texts.map((text) => [text.length, text.startsWith("a") ? 1 : 0]);
			},
			{ model: "race-embed-int" },
		);
		const ctx = {
			client,
			probes: probes(),
			config: { resources: { embedder } },
		};
		// Two reps finalize at once → two concurrent derives of the matrix.
		const p1 = recomputeStabilityReport("matrix-race", ctx);
		const p2 = recomputeStabilityReport("matrix-race", ctx);
		await entered.promise;
		await bothLoadsDone.promise;
		release.resolve();
		const [r1, r2] = await Promise.all([p1, p2]);
		assert.equal(
			calls.length,
			1,
			"parallel rep derives must NOT duplicate embedder calls for the same names",
		);
		assert.equal(
			JSON.stringify(r1.payload),
			JSON.stringify(r2.payload),
			"both derives persist the identical report (first-stored vectors win)",
		);
	} finally {
		client.close();
	}
});

test("cache load/store round-trip is scoped to the embedder and text", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		const embedder = spyEmbedder("embed-v1", []);
		const cache = createDbEmbeddingCache(client, embedder);
		await cache.store([
			{ text: "alpha", vector: [1, 0] },
			{ text: "beta", vector: [0, 1] },
		]);
		const hit = await cache.load(["alpha", "beta", "gamma"]);
		assert.deepEqual(hit.get("alpha"), [1, 0]);
		assert.deepEqual(hit.get("beta"), [0, 1]);
		assert.equal(hit.has("gamma"), false, "unseen text is an honest miss");
		// a different embedder identity sees nothing
		const other = createDbEmbeddingCache(client, spyEmbedder("embed-v2", []));
		const otherHit = await other.load(["alpha"]);
		assert.equal(otherHit.size, 0, "vectors never cross embedder identities");
	} finally {
		client.close();
	}
});

test("EmbeddingAdapterLike wraps AiSdkEmbeddingAdapter shape preserving model, identity, and batching", async () => {
	const batchCalls: string[][] = [];
	const singleCalls: string[] = [];
	let dimensions: number | undefined;
	const adapter: EmbeddingAdapterLike = {
		embed: async (text) => {
			singleCalls.push(text);
			dimensions = 2;
			return [text.length, 1];
		},
		embedBatch: async (texts) => {
			batchCalls.push(texts);
			dimensions = 2;
			return texts.map((text) => [text.length, text.startsWith("a") ? 1 : 0]);
		},
		getDimensions: () => dimensions,
		getModelName: () => "qwen/qwen3-embedding-8b",
	};

	const keyBefore = embedderIdentityKey(adapter);
	const wrapped = resolveEmbedder(adapter);
	assert.equal(wrapped.model, "qwen/qwen3-embedding-8b");
	assert.ok(
		typeof wrapped.identity === "string" && wrapped.identity.length > 0,
	);
	assert.equal(
		embedderIdentityKey(wrapped),
		keyBefore,
		"adapter and wrapped embedder share the exact same cache identity",
	);

	assert.deepEqual(await wrapped([]), []);
	assert.equal(batchCalls.length, 0);

	const vectors = await wrapped(["alpha", "beta"]);
	assert.equal(batchCalls.length, 1, "prefers embedBatch when available");
	assert.equal(singleCalls.length, 0);
	assert.deepEqual(vectors, [
		[5, 1],
		[4, 0],
	]);
	assert.equal(
		embedderIdentityKey(adapter),
		keyBefore,
		"cache identity stays stable when getDimensions() becomes known after first call",
	);

	const otherAdapter: EmbeddingAdapterLike = {
		...adapter,
		getModelName: () => "openai/text-embedding-3-small",
	};
	assert.notEqual(
		embedderIdentityKey(otherAdapter),
		keyBefore,
		"different adapter model produces a distinct identity key",
	);

	// Fallback to single-item embed() when embedBatch is omitted
	const singleOnlyCalls: string[] = [];
	const singleOnly: EmbeddingAdapterLike = {
		embed: async (text) => {
			singleOnlyCalls.push(text);
			return [text.length, 0];
		},
		getDimensions: () => 2,
		getModelName: () => "single-only-model",
	};
	const singleWrapped = resolveEmbedder(singleOnly);
	assert.deepEqual(await singleWrapped(["x", "yy"]), [
		[1, 0],
		[2, 0],
	]);
	assert.deepEqual(singleOnlyCalls, ["x", "yy"]);
});

test("createDbEmbeddingCache works directly with EmbeddingAdapterLike and resolved embedder", async () => {
	const client = await createPlatformDb(":memory:");
	const batchCalls: string[][] = [];
	try {
		await seed(client);
		const adapter: EmbeddingAdapterLike = {
			embed: async (text) => [text.length, 1],
			embedBatch: async (texts) => {
				batchCalls.push(texts);
				return texts.map((text) => [text.length, text.startsWith("a") ? 1 : 0]);
			},
			getDimensions: () => 2,
			getModelName: () => "adapter-embed-v1",
		};
		const wrapped = resolveEmbedder(adapter);

		const first = await deriveRunGoldenComparison({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: probes(),
			embedder: wrapped,
		});
		assert.equal(first.status, "ok");
		assert.equal(batchCalls.length, 1);

		// Recompute reuses vectors cached under adapter's identity
		const second = await deriveRunGoldenComparison({
			client,
			runId: "run-g1",
			probeId: "probe.golden",
			probes: probes(),
			embedder: wrapped,
			recompute: true,
		});
		assert.equal(second.status, "ok");
		assert.equal(batchCalls.length, 1, "recompute makes zero adapter calls");

		// Direct createDbEmbeddingCache(client, adapter) reads the exact same cache entries
		const directCache = createDbEmbeddingCache(client, adapter);
		const cached = await directCache.load(["alpha"]);
		assert.deepEqual(cached.get("alpha"), [5, 1]);
	} finally {
		client.close();
	}
});
