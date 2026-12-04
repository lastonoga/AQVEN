import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { contentHash } from "@aqven/core";
import {
	type AiSdkEmbeddingModelLike,
	type DeferredEmbeddingMatcher,
	type Embedder,
	type EmbeddingAdapterLike,
	type EmbeddingVectorCache,
	bindEmbeddingMatcher,
	cosineSimilarity,
	deferredEmbeddingMatcherBrand,
	embedderIdentityKey,
	embeddingMatcher,
	factoryDescriptorBrand,
	isAiSdkEmbeddingModelLike,
	prepareEmbeddingVectors,
	resolveEmbedder,
} from "./index";

function deferred<T = void>(): {
	promise: Promise<T>;
	resolve: (value: T) => void;
	reject: (error: unknown) => void;
} {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function vectorEmbedder(
	calls: string[][],
	vector: (text: string, index: number) => number[],
	model = "test-model",
): Embedder {
	return Object.assign(
		async (texts: string[]): Promise<number[][]> => {
			calls.push([...texts]);
			return texts.map(vector);
		},
		{ model },
	);
}

describe("embedding preparation", () => {
	test("empty input performs no cache or embedder work", async () => {
		let cacheCalls = 0;
		let embedderCalls = 0;
		const cache: EmbeddingVectorCache = {
			load: async () => {
				cacheCalls += 1;
				throw new Error("cache must not be called");
			},
			store: async () => {
				cacheCalls += 1;
				throw new Error("cache must not be called");
			},
		};
		const prepared = await prepareEmbeddingVectors([], {
			embedder: async () => {
				embedderCalls += 1;
				throw new Error("embedder must not be called");
			},
			cache,
		});
		assert.equal(prepared.vectors.size, 0);
		assert.deepEqual(prepared.texts, []);
		assert.equal(cacheCalls, 0);
		assert.equal(embedderCalls, 0);
	});

	test("empty and whitespace-only strings are filtered before cache or embedder in prepareEmbeddingVectors", async () => {
		const loads: string[][] = [];
		const calls: string[][] = [];
		const cache: EmbeddingVectorCache = {
			load: async (texts) => {
				loads.push([...texts]);
				return new Map();
			},
			store: async () => {},
		};
		const embedder = vectorEmbedder(calls, () => [1, 0]);

		const onlyEmpty = await prepareEmbeddingVectors(["", "   ", "\t\n"], {
			embedder,
			cache,
		});
		assert.deepEqual(onlyEmpty.texts, []);
		assert.equal(onlyEmpty.vectors.size, 0);
		assert.deepEqual(loads, []);
		assert.deepEqual(calls, []);

		const mixed = await prepareEmbeddingVectors(
			["", "alpha", "   ", "alpha", "\n", "beta"],
			{ embedder, cache },
		);
		assert.deepEqual(loads, [["alpha", "beta"]]);
		assert.deepEqual(calls, [["alpha", "beta"]]);
		assert.deepEqual(mixed.texts, ["alpha", "beta"]);
	});

	test("first-seen dedup, cache misses, stores and realignment are exact", async () => {
		const calls: string[][] = [];
		const stores: Array<ReadonlyArray<{ text: string; vector: number[] }>> = [];
		const loads: string[][] = [];
		const cache: EmbeddingVectorCache = {
			load: async (texts) => {
				loads.push([...texts]);
				return new Map([["beta", [0, 2]]]);
			},
			store: async (entries) => {
				stores.push(
					entries.map((entry) => ({ ...entry, vector: [...entry.vector] })),
				);
			},
		};
		const prepared = await prepareEmbeddingVectors(
			["beta", "alpha", "beta", "gamma", "alpha"],
			{
				embedder: vectorEmbedder(calls, (text) => [text.length, 1]),
				cache,
			},
		);
		assert.deepEqual(loads, [["beta", "alpha", "gamma"]]);
		// Duplicate calls would make this assertion fail even if the final map looked correct.
		assert.deepEqual(calls, [["alpha", "gamma"]]);
		assert.deepEqual(stores, [
			[
				{ text: "alpha", vector: [5, 1] },
				{ text: "gamma", vector: [5, 1] },
			],
		]);
		assert.deepEqual(prepared.texts, ["beta", "alpha", "gamma"]);
		assert.deepEqual([...prepared.vectors.keys()], ["beta", "alpha", "gamma"]);
		assert.deepEqual(prepared.vectors.get("beta"), [0, 2]);
		assert.deepEqual(prepared.vectors.get("alpha"), [5, 1]);
		assert.deepEqual(prepared.vectors.get("gamma"), [5, 1]);
	});

	for (const [name, vectors] of [
		["non-numeric", [[1, "bad"]]],
		["NaN", [[1, Number.NaN]]],
		["infinite", [[1, Number.POSITIVE_INFINITY]]],
		["zero norm", [[0, 0]]],
		["empty vector", [[]]],
	] as const) {
		test(`rejects ${name} vectors instead of comparing them`, async () => {
			const embedder: Embedder = async () => vectors as unknown as number[][];
			await assert.rejects(
				prepareEmbeddingVectors(["value"], { embedder }),
				/vector|norm|finite|numeric/i,
			);
		});
	}

	test("rejects wrong batch length and inconsistent dimensions", async () => {
		await assert.rejects(
			prepareEmbeddingVectors(["a", "b"], {
				embedder: async () => [[1, 0]],
			}),
			/returned 1 vectors for 2 texts/i,
		);
		await assert.rejects(
			prepareEmbeddingVectors(["a", "b"], {
				embedder: async () => [[1, 0], [1]],
			}),
			/dimension/i,
		);
		await assert.rejects(
			prepareEmbeddingVectors(["cached", "fresh"], {
				embedder: async () => [[1, 0, 0]],
				cache: {
					load: async () => new Map([["cached", [1, 0]]]),
					store: async () => {},
				},
			}),
			/dimension/i,
		);
	});

	test("malformed cached vectors fail honestly without a hidden re-embed", async () => {
		let calls = 0;
		await assert.rejects(
			prepareEmbeddingVectors(["cached"], {
				embedder: async () => {
					calls += 1;
					return [[1, 0]];
				},
				cache: {
					load: async () => new Map([["cached", [0, 0]]]),
					store: async () => {},
				},
			}),
			/norm/i,
		);
		assert.equal(calls, 0);
	});

	test("a present-but-undefined cache entry is malformed, not an honest miss", async () => {
		let calls = 0;
		const cached = new Map<string, number[]>();
		cached.set("cached", undefined as unknown as number[]);
		await assert.rejects(
			prepareEmbeddingVectors(["cached"], {
				embedder: async () => {
					calls += 1;
					return [[1, 0]];
				},
				cache: {
					load: async () => cached,
					store: async () => {},
				},
			}),
			/vector/i,
		);
		assert.equal(calls, 0);
	});

	test("a cached/fresh dimension conflict is rejected before any store", async () => {
		let stores = 0;
		await assert.rejects(
			prepareEmbeddingVectors(["cached", "fresh"], {
				embedder: async () => [[1, 0, 0]],
				cache: {
					load: async () => new Map([["cached", [1, 0]]]),
					store: async () => {
						stores += 1;
					},
				},
			}),
			/dimension/i,
		);
		assert.equal(
			stores,
			0,
			"an invalid combined batch must not poison the cache",
		);
	});

	test("a failed batch cleans in-flight state so the next call can succeed", async () => {
		let attempt = 0;
		const embedder: Embedder = async (texts) => {
			attempt += 1;
			if (attempt === 1) throw new Error("intentional batch failure");
			return texts.map(() => [1, 0]);
		};
		const options = { embedder };
		await assert.rejects(
			prepareEmbeddingVectors(["retry-me"], options),
			/intentional batch failure/,
		);
		const retry = await prepareEmbeddingVectors(["retry-me"], options);
		assert.deepEqual(retry.vectors.get("retry-me"), [1, 0]);
		assert.equal(attempt, 2, "a rejected in-flight promise must not be reused");
	});

	test("concurrent identical misses share one call even without a cache", async () => {
		const entered = deferred();
		const release = deferred();
		const calls: string[][] = [];
		const embedder = Object.assign(
			async (texts: string[]): Promise<number[][]> => {
				calls.push([...texts]);
				entered.resolve();
				await release.promise;
				return texts.map(() => [1, 0]);
			},
			{ model: "concurrent-model" },
		);
		const first = prepareEmbeddingVectors(["same", "same"], { embedder });
		await entered.promise;
		const second = prepareEmbeddingVectors(["same"], { embedder });
		release.resolve();
		const [a, b] = await Promise.all([first, second]);
		assert.equal(calls.length, 1, "an in-flight lookup miss must be shared");
		assert.deepEqual(calls[0], ["same"]);
		assert.equal(a.vectors.get("same"), b.vectors.get("same"));
	});

	test("identity includes both model label and implementation source", () => {
		const a = vectorEmbedder([], () => [1, 0], "model-a");
		const same = a;
		const otherModel = vectorEmbedder([], () => [1, 0], "model-b");
		const otherSource = Object.assign(
			async (texts: string[]): Promise<number[][]> => texts.map(() => [0, 1]),
			{ model: "model-a" },
		);
		assert.equal(embedderIdentityKey(a), embedderIdentityKey(same));
		assert.notEqual(embedderIdentityKey(a), embedderIdentityKey(otherModel));
		assert.notEqual(embedderIdentityKey(a), embedderIdentityKey(otherSource));
	});
});

describe("embedding matcher", () => {
	test("prepares unique non-null strings and compares through prepared vectors", async () => {
		const calls: string[][] = [];
		const matcher = embeddingMatcher({
			embedder: vectorEmbedder(calls, (text) => [text.length, text.length]),
			threshold: 0.5,
		});
		assert.ok(matcher.prepare);
		const prepared = await matcher.prepare([
			"alpha",
			null,
			"alpha",
			undefined,
			7,
		]);
		assert.deepEqual(calls, [["alpha", "7"]]);
		const context = { prepared, values: ["alpha", null, undefined, 7] };
		const identical = matcher.compare("alpha", "alpha", context);
		assert.ok(Math.abs(identical.score - 1) < 1e-12);
		assert.equal(identical.threshold, 0.5);
		assert.equal(identical.passed, true);
		// Missing values are a real zero-score outcome, not a self-match.
		assert.deepEqual(matcher.compare(null, null, context), {
			score: 0,
			threshold: 0.5,
			passed: false,
		});
		assert.equal(matcher.compare(undefined, "alpha", context).score, 0);
		assert.equal(matcher.compare("unprepared", "alpha", context).score, 0);
	});

	test("embedder, cache and threshold options are captured independently", async () => {
		const firstCalls: string[][] = [];
		const secondCalls: string[][] = [];
		const first = vectorEmbedder(firstCalls, () => [1, 0], "first");
		const second = vectorEmbedder(secondCalls, () => [0, 1], "second");
		const firstCache: EmbeddingVectorCache = {
			load: async () => new Map(),
			store: async () => {},
		};
		const secondCache: EmbeddingVectorCache = {
			load: async () => {
				throw new Error("replacement cache must not be used");
			},
			store: async () => {},
		};
		const options = {
			embedder: first,
			cache: firstCache,
			threshold: 0.85,
		};
		const matcher = embeddingMatcher(options);
		const descriptorJSON = JSON.stringify(matcher[factoryDescriptorBrand]);
		assert.deepEqual(matcher[factoryDescriptorBrand], {
			factory: "embedding",
			options: { threshold: 0.85 },
			thresholdExplicit: true,
		});
		assert.ok(Object.isFrozen(matcher[factoryDescriptorBrand]));
		assert.ok(Object.isFrozen(matcher[factoryDescriptorBrand]?.options));
		assert.ok(!descriptorJSON.includes("embedder"));
		assert.ok(!descriptorJSON.includes("cache"));
		assert.ok(!descriptorJSON.includes("first-model"));
		options.embedder = second;
		options.cache = secondCache;
		options.threshold = 0;
		assert.equal(
			JSON.stringify(matcher[factoryDescriptorBrand]),
			descriptorJSON,
		);
		assert.ok(matcher.prepare);
		const prepared = await matcher.prepare(["same"]);
		const result = matcher.compare("same", "same", {
			prepared,
			values: ["same"],
		});
		assert.deepEqual(firstCalls, [["same"]]);
		assert.deepEqual(secondCalls, []);
		assert.equal(result.threshold, 0.85);
		assert.equal(result.passed, true);
	});

	test("default threshold is .85 and cosine uses all dimensions", async () => {
		const matcher = embeddingMatcher({
			embedder: async () => [
				[1, 0],
				[1, 1],
			],
		});
		assert.deepEqual(matcher[factoryDescriptorBrand], {
			factory: "embedding",
			options: { threshold: 0.85 },
			thresholdExplicit: false,
		});
		assert.ok(matcher.prepare);
		const prepared = await matcher.prepare(["a", "b"]);
		const result = matcher.compare("a", "b", { prepared, values: ["a", "b"] });
		assert.equal(result.score, 1 / Math.sqrt(2));
		assert.equal(result.threshold, 0.85);
		assert.equal(result.passed, false);
		assert.equal(cosineSimilarity([1, 0], [1, 1]), 1 / Math.sqrt(2));
		assert.throws(() => cosineSimilarity([1], [1, 0]), /dimension/i);
		assert.throws(() => cosineSimilarity([0, 0], [1, 0]), /norm/i);
	});

	test("deferred declaration is resource-free, serializable and honestly unusable before binding", async () => {
		const deferred = embeddingMatcher<string>();
		assert.equal(deferred[deferredEmbeddingMatcherBrand], true);
		assert.deepEqual(deferred[factoryDescriptorBrand], {
			factory: "embedding",
			options: { threshold: 0.85 },
			thresholdExplicit: false,
		});
		assert.equal(
			JSON.stringify(deferred[factoryDescriptorBrand]),
			'{"factory":"embedding","options":{"threshold":0.85},"thresholdExplicit":false}',
		);
		assert.ok(deferred.prepare);
		await assert.rejects(async () => {
			await deferred.prepare?.(["unbound"]);
		}, /bind|deferred/i);
		assert.throws(
			() =>
				deferred.compare("unbound", "unbound", {
					prepared: { texts: [], vectors: new Map() },
					values: ["unbound"],
				}),
			/bind|deferred/i,
		);
		assert.throws(
			() =>
				bindEmbeddingMatcher(deferred, {} as unknown as { embedder: Embedder }),
			/embedder/i,
		);
		assert.deepEqual(deferred[factoryDescriptorBrand]?.options, {
			threshold: 0.85,
		});
		const bound = bindEmbeddingMatcher(deferred, {
			embedder: async (texts) => texts.map(() => [1, 0]),
		});
		assert.deepEqual(
			bound[factoryDescriptorBrand],
			deferred[factoryDescriptorBrand],
		);
		assert.equal(deferredEmbeddingMatcherBrand in bound, false);
	});

	test("each binding is fresh, captures effective resources and never mutates its declaration", async () => {
		const declarationOptions = { threshold: 0.9 };
		const deferred = embeddingMatcher<string>(declarationOptions);
		const declarationJSON = JSON.stringify(deferred[factoryDescriptorBrand]);
		declarationOptions.threshold = 0.1;
		const firstCalls: string[][] = [];
		const secondCalls: string[][] = [];
		const firstEmbedder = vectorEmbedder(firstCalls, () => [1, 0], "first");
		const secondEmbedder = vectorEmbedder(secondCalls, () => [0, 1], "second");
		const firstCache: EmbeddingVectorCache = {
			load: async () => new Map(),
			store: async () => {},
		};
		const secondCache: EmbeddingVectorCache = {
			load: async () => new Map([["cached", [0, 1]]]),
			store: async () => {},
		};
		const first = bindEmbeddingMatcher(deferred, {
			embedder: firstEmbedder,
			cache: firstCache,
		});
		const second = bindEmbeddingMatcher(deferred, {
			embedder: secondEmbedder,
			cache: secondCache,
		});
		assert.notEqual(first, second);
		assert.notEqual(first.compare, second.compare);
		assert.deepEqual(first[factoryDescriptorBrand], {
			factory: "embedding",
			options: { threshold: 0.9 },
			thresholdExplicit: true,
		});
		assert.deepEqual(
			second[factoryDescriptorBrand],
			first[factoryDescriptorBrand],
		);
		assert.equal(
			JSON.stringify(deferred[factoryDescriptorBrand]),
			declarationJSON,
		);
		assert.equal(deferred[deferredEmbeddingMatcherBrand], true);

		const firstPrepared = await first.prepare?.(["same"]);
		const secondPrepared = await second.prepare?.(["cached", "fresh"]);
		assert.deepEqual(firstCalls, [["same"]]);
		assert.deepEqual(secondCalls, [["fresh"]]);
		assert.ok(firstPrepared);
		assert.equal(
			first.compare("same", "same", {
				prepared: firstPrepared,
				values: ["same"],
			}).threshold,
			0.9,
		);
		assert.deepEqual(secondPrepared?.vectors.get("cached"), [0, 1]);
		assert.deepEqual(secondPrepared?.vectors.get("fresh"), [0, 1]);
		await assert.rejects(async () => {
			await deferred.prepare?.(["still-unbound"]);
		}, /bind|deferred/i);
		assert.throws(
			() =>
				deferred.compare("still-unbound", "still-unbound", {
					prepared: { texts: [], vectors: new Map() },
					values: ["still-unbound"],
				}),
			/bind|deferred/i,
		);
		assert.equal(
			JSON.stringify(deferred[factoryDescriptorBrand]),
			declarationJSON,
		);
	});

	test("binding rejects non-deferred matchers and forged embedding declarations", () => {
		const embedder: Embedder = async (texts) => texts.map(() => [1, 0]);
		const bound = embeddingMatcher({ embedder });
		assert.throws(
			() =>
				bindEmbeddingMatcher(
					bound as unknown as DeferredEmbeddingMatcher<unknown>,
					{ embedder },
				),
			/deferred/i,
		);
		const deferred = embeddingMatcher();
		const forged = Object.create(deferred) as DeferredEmbeddingMatcher<unknown>;
		Object.defineProperty(forged, factoryDescriptorBrand, {
			value: Object.freeze({
				factory: "exact",
				options: Object.freeze({ threshold: 1 }),
				thresholdExplicit: false,
			}),
		});
		assert.throws(
			() => bindEmbeddingMatcher(forged, { embedder }),
			/deferred embedding descriptor/i,
		);
		assert.throws(
			() =>
				bindEmbeddingMatcher(
					null as unknown as DeferredEmbeddingMatcher<unknown>,
					{ embedder },
				),
			/genuine deferred embedding matcher/i,
		);
		assert.throws(
			() =>
				bindEmbeddingMatcher(
					undefined as unknown as DeferredEmbeddingMatcher<unknown>,
					{ embedder },
				),
			/genuine deferred embedding matcher/i,
		);
	});

	test("empty and whitespace-only strings short-circuit deterministically without calling embedder", async () => {
		const calls: string[][] = [];
		const matcher = embeddingMatcher({
			embedder: vectorEmbedder(calls, () => [1, 0]),
			threshold: 0.85,
		});
		const prepared = await matcher.prepare?.(["", "   ", "\t\n", "abc"]);
		assert.ok(prepared);
		assert.deepEqual(calls, [["abc"]]);
		const context = { prepared, values: ["", "   ", "\t\n", "abc"] };

		assert.deepEqual(matcher.compare("", "", context), {
			score: 1,
			threshold: 0.85,
			passed: true,
		});
		assert.deepEqual(matcher.compare("", "   ", context), {
			score: 1,
			threshold: 0.85,
			passed: true,
		});
		assert.deepEqual(matcher.compare("", "abc", context), {
			score: 0,
			threshold: 0.85,
			passed: false,
		});
		assert.deepEqual(matcher.compare("   ", "abc", context), {
			score: 0,
			threshold: 0.85,
			passed: false,
		});
		assert.deepEqual(matcher.compare("abc", "abc", context), {
			score: 1,
			threshold: 0.85,
			passed: true,
		});
	});

	test("embeddingMatcher preserves nullish policy through deferred binding", async () => {
		const embedder: Embedder = async (texts) => texts.map(() => [1, 0]);
		const skipDeferred = embeddingMatcher<string>({
			threshold: 0.9,
			nullish: "skip",
		});
		const skipBound = bindEmbeddingMatcher(skipDeferred, { embedder });
		const prepared = await skipBound.prepare?.(["alpha"]);
		assert.ok(prepared);
		assert.deepEqual(
			skipBound.compare(null as unknown as string, "alpha", {
				prepared,
				values: ["alpha"],
			}),
			{ score: 1, threshold: 0.9, passed: true, notApplicable: true },
		);

		const bothNull = embeddingMatcher<string>({
			embedder,
			nullish: "bothNullMatch",
		});
		const prepared2 = await bothNull.prepare?.(["alpha"]);
		assert.ok(prepared2);
		assert.deepEqual(
			bothNull.compare(
				null as unknown as string,
				undefined as unknown as string,
				{ prepared: prepared2, values: ["alpha"] },
			),
			{ score: 1, threshold: 0.85, passed: true },
		);
	});

	test("resolveEmbedder supports VoltAgent EmbeddingAdapterLike with embedBatch or embed fallback", async () => {
		const batchCalls: string[][] = [];
		const batchAdapter: EmbeddingAdapterLike = {
			embed: async () => {
				throw new Error("embedBatch should be preferred");
			},
			embedBatch: async (texts) => {
				batchCalls.push([...texts]);
				return texts.map((text) => [text.length, 1]);
			},
			getDimensions: () => 2,
			getModelName: () => "qwen/qwen3-embedding-8b",
		};

		const resolvedBatch = resolveEmbedder(batchAdapter);
		assert.equal(resolvedBatch.model, "qwen/qwen3-embedding-8b");
		assert.equal(
			resolvedBatch.identity,
			"adapter:Object:qwen/qwen3-embedding-8b",
		);
		assert.equal(
			embedderIdentityKey(batchAdapter),
			contentHash(
				"qwen/qwen3-embedding-8b\nadapter:Object:qwen/qwen3-embedding-8b",
			),
		);
		assert.equal(
			embedderIdentityKey(resolvedBatch),
			embedderIdentityKey(batchAdapter),
		);

		const matcher = embeddingMatcher({ embedder: batchAdapter });
		const prepared = await matcher.prepare?.(["hello", "world"]);
		assert.ok(prepared);
		assert.deepEqual(batchCalls, [["hello", "world"]]);
		const score = matcher.compare("hello", "world", {
			prepared,
			values: ["hello", "world"],
		}).score;
		assert.ok(Math.abs(score - 1) < 1e-12);

		const singleCalls: string[] = [];
		const singleAdapter: EmbeddingAdapterLike = {
			embed: async (text) => {
				singleCalls.push(text);
				return [1, 0];
			},
			getDimensions: () => 2,
			getModelName: () => "single-only-model",
		};
		const resolvedSingle = resolveEmbedder(singleAdapter);
		assert.deepEqual(await resolvedSingle(["a", "b"]), [
			[1, 0],
			[1, 0],
		]);
		assert.deepEqual(singleCalls, ["a", "b"]);
	});

	test("adapter normalize flag differentiates adapter identity and cache keys", () => {
		const base: EmbeddingAdapterLike = {
			embed: async () => [1, 0],
			getDimensions: () => 2,
			getModelName: () => "qwen/qwen3-embedding-8b",
		};
		const normalizedDirect = { ...base, normalize: true };
		const rawDirect = { ...base, normalize: false };
		const normalizedOpts = { ...base, options: { normalize: true } };
		const rawOpts = { ...base, options: { normalize: false } };

		assert.equal(
			resolveEmbedder(normalizedDirect).identity,
			"adapter:Object:qwen/qwen3-embedding-8b:norm",
		);
		assert.equal(
			resolveEmbedder(rawDirect).identity,
			"adapter:Object:qwen/qwen3-embedding-8b:raw",
		);
		assert.equal(
			resolveEmbedder(normalizedOpts).identity,
			"adapter:Object:qwen/qwen3-embedding-8b:norm",
		);
		assert.equal(
			resolveEmbedder(rawOpts).identity,
			"adapter:Object:qwen/qwen3-embedding-8b:raw",
		);
		assert.notEqual(
			embedderIdentityKey(normalizedDirect),
			embedderIdentityKey(rawDirect),
		);
		assert.notEqual(
			embedderIdentityKey(normalizedDirect),
			embedderIdentityKey(base),
		);
		assert.equal(
			embedderIdentityKey(normalizedDirect),
			embedderIdentityKey(normalizedOpts),
		);
	});

	test("resolveEmbedder supports structural AI SDK EmbeddingModel (doEmbed)", async () => {
		const calls: string[][] = [];
		const model: AiSdkEmbeddingModelLike = {
			modelId: "text-embedding-3-small",
			provider: "openai",
			specificationVersion: "v2",
			doEmbed: async ({ values }) => {
				calls.push([...values]);
				return { embeddings: values.map((v) => [v.length, 1]) };
			},
		};
		assert.equal(isAiSdkEmbeddingModelLike(model), true);
		const resolved = resolveEmbedder(model);
		assert.equal(resolved.model, "text-embedding-3-small");
		assert.equal(resolved.identity, "aisdk:openai:text-embedding-3-small");
		assert.equal(
			embedderIdentityKey(model),
			contentHash(
				"text-embedding-3-small\naisdk:openai:text-embedding-3-small",
			),
		);
		assert.equal(embedderIdentityKey(resolved), embedderIdentityKey(model));

		const matcher = embeddingMatcher({ embedder: model });
		const prepared = await matcher.prepare?.(["alpha", "beta"]);
		assert.ok(prepared);
		assert.deepEqual(calls, [["alpha", "beta"]]);
		assert.equal(
			matcher.compare("alpha", "beta", {
				prepared,
				values: ["alpha", "beta"],
			}).passed,
			true,
		);

		const unprovidered: AiSdkEmbeddingModelLike = {
			modelId: "local-embed",
			doEmbed: async ({ values }) => ({
				embeddings: values.map(() => [1, 0]),
			}),
		};
		assert.equal(
			resolveEmbedder(unprovidered).identity,
			"aisdk:unknown:local-embed",
		);
	});

	test("packed Float64Array cosine matrix matches cosineSimilarity and handles zero-norm / heterogeneous fallback", async () => {
		const vectorsByText = new Map<string, number[]>([
			["v0", [3, 4, 0, -1]],
			["v1", [3, 4.1, 0.2, -0.9]],
			["v2", [-3, -4, 0, 1]],
			["v3", [0, 1, -2, 0.5]],
		]);
		const matcher = embeddingMatcher<string>({
			embedder: async (texts: string[]) =>
				texts.map((text: string) => vectorsByText.get(text) ?? [1, 0, 0, 0]),
			threshold: 0.9,
		});
		const keys = [...vectorsByText.keys()];
		const prepared = await matcher.prepare?.(keys);
		assert.ok(prepared);
		const context = { prepared, values: keys };

		for (const left of keys) {
			for (const right of keys) {
				const actual = matcher.compare(left, right, context);
				const rawCosine = cosineSimilarity(
					vectorsByText.get(left) as number[],
					vectorsByText.get(right) as number[],
				);
				const expected = Math.max(-1, Math.min(1, rawCosine));
				assert.ok(
					Math.abs(actual.score - expected) <= 1e-15,
					`expected ${expected}, got ${actual.score} for (${left}, ${right})`,
				);
			}
		}

		// Manual zero-norm row in prepared vectors returns 0 without NaN
		const manualZero = {
			texts: ["zero", "unit"],
			vectors: new Map<string, number[]>([
				["zero", [0, 0, 0]],
				["unit", [1, 0, 0]],
			]),
		};
		assert.equal(
			matcher.compare("zero", "unit", {
				prepared: manualZero,
				values: ["zero", "unit"],
			}).score,
			0,
		);
	});
});
