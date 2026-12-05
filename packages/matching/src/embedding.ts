import { contentHash } from "@aqven/core";
import {
	type FactoryDescriptor,
	type FieldMatcher,
	type MatchResult,
	type MatcherResources,
	type NullishPolicy,
	attachFactoryDescriptor,
	createFactoryDescriptor,
	factoryDescriptorBrand,
	factoryProvenance,
	fieldMatcherBrand,
} from "./declarations";
import {
	assertNullishPolicy,
	assertThreshold,
	resolveNullishComparison,
} from "./matcher";

export type EmbeddingVector = number[];

/** Structural match for VoltAgent `EmbeddingAdapter` (e.g. `AiSdkEmbeddingAdapter`). */
export interface EmbeddingAdapterLike {
	embed(text: string): Promise<number[]>;
	embedBatch?(texts: string[]): Promise<number[][]>;
	getDimensions(): number | undefined;
	getModelName(): string;
}

/** Structural match for AI SDK `EmbeddingModel` (v4/v5/v6 `doEmbed`). */
export interface AiSdkEmbeddingModelLike {
	readonly modelId: string;
	readonly provider?: string;
	readonly specificationVersion?: string;
	doEmbed(options: {
		values: string[];
	}): Promise<{ embeddings: number[][] }>;
}

/** The optional model/identity labels participate in cache identity. */
export type Embedder = {
	(texts: string[]): Promise<number[][]>;
	readonly model?: unknown;
	readonly identity?: string;
};

export type EmbedderInput =
	| Embedder
	| EmbeddingAdapterLike
	| AiSdkEmbeddingModelLike;

/** Shared write-through cache boundary implemented by the runtime DB cache. */
export interface EmbeddingVectorCache {
	load(texts: string[]): Promise<Map<string, number[]>>;
	store(
		entries: ReadonlyArray<{ text: string; vector: number[] }>,
	): Promise<void>;
}

export interface EmbeddingPreparationOptions {
	embedder: EmbedderInput;
	cache?: EmbeddingVectorCache;
}

export interface DeferredEmbeddingMatcherOptions {
	threshold?: number;
	nullish?: NullishPolicy;
}

export interface EmbeddingMatcherOptions
	extends EmbeddingPreparationOptions,
		DeferredEmbeddingMatcherOptions {}

export const deferredEmbeddingMatcherBrand = Symbol(
	"@aqven/matching/DeferredEmbeddingMatcher",
);

export interface PreparedEmbeddingVectors {
	/** Unique non-null values after String conversion, in first-seen order. */
	texts: readonly string[];
	/** Realigned in exactly the same order as `texts`. */
	vectors: ReadonlyMap<string, EmbeddingVector>;
}

export interface DeferredEmbeddingMatcher<Extracted = unknown>
	extends FieldMatcher<Extracted, PreparedEmbeddingVectors> {
	readonly [deferredEmbeddingMatcherBrand]: true;
	readonly [factoryDescriptorBrand]: FactoryDescriptor<"embedding">;
}

/** Read-only query identifying deferred embedding matcher declarations. */
export function isDeferredEmbeddingMatcher(
	value: unknown,
): value is DeferredEmbeddingMatcher<unknown> {
	return Boolean(
		typeof value === "object" &&
			value !== null &&
			(value as { readonly [deferredEmbeddingMatcherBrand]?: unknown })[
				deferredEmbeddingMatcherBrand
			],
	);
}

export function isEmbeddingAdapterLike(
	value: unknown,
): value is EmbeddingAdapterLike {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Partial<EmbeddingAdapterLike>;
	return (
		typeof candidate.embed === "function" &&
		typeof candidate.getDimensions === "function" &&
		typeof candidate.getModelName === "function"
	);
}

export function isAiSdkEmbeddingModelLike(
	value: unknown,
): value is AiSdkEmbeddingModelLike {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Partial<AiSdkEmbeddingModelLike>;
	return (
		typeof candidate.doEmbed === "function" &&
		typeof candidate.modelId === "string" &&
		candidate.modelId.length > 0
	);
}

function hasStringIdentity(value: object): value is { identity: string } {
	return (
		"identity" in value &&
		typeof (value as { identity?: unknown }).identity === "string" &&
		(value as { identity: string }).identity.length > 0
	);
}

function readAdapterNormalize(adapter: object): boolean | undefined {
	const direct = (adapter as { normalize?: unknown }).normalize;
	if (typeof direct === "boolean") return direct;
	const optionsNorm = (adapter as { options?: { normalize?: unknown } }).options
		?.normalize;
	if (typeof optionsNorm === "boolean") return optionsNorm;
	return undefined;
}

function adapterIdentityLabel(adapter: EmbeddingAdapterLike): string {
	if (hasStringIdentity(adapter)) return adapter.identity;
	const kind = adapter.constructor?.name || "EmbeddingAdapter";
	const model = adapter.getModelName() || "unlabelled";
	const normalize = readAdapterNormalize(adapter);
	const normSuffix =
		normalize === undefined ? "" : normalize ? ":norm" : ":raw";
	return `adapter:${kind}:${model}${normSuffix}`;
}

function aisdkModelIdentityLabel(model: AiSdkEmbeddingModelLike): string {
	const provider =
		typeof model.provider === "string" && model.provider.length > 0
			? model.provider
			: "unknown";
	return `aisdk:${provider}:${model.modelId}`;
}

/** Normalize a raw embedder function, VoltAgent `EmbeddingAdapter`, or AI SDK
 * `EmbeddingModel` into a canonical `Embedder` preserving `.model` and `.identity`. */
export function resolveEmbedder(input: EmbedderInput): Embedder {
	if (typeof input === "function") return input;
	if (isEmbeddingAdapterLike(input)) {
		const model = input.getModelName();
		const identity = adapterIdentityLabel(input);
		return Object.assign(
			async (texts: string[]): Promise<number[][]> => {
				if (texts.length === 0) return [];
				if (typeof input.embedBatch === "function") {
					return input.embedBatch(texts);
				}
				return Promise.all(texts.map((text) => input.embed(text)));
			},
			{ model, identity },
		);
	}
	if (isAiSdkEmbeddingModelLike(input)) {
		const model = input.modelId;
		const identity = aisdkModelIdentityLabel(input);
		return Object.assign(
			async (texts: string[]): Promise<number[][]> => {
				if (texts.length === 0) return [];
				const result = await input.doEmbed({ values: texts });
				if (!result || !Array.isArray(result.embeddings)) {
					throw new Error(
						"AI SDK EmbeddingModel.doEmbed must return { embeddings: number[][] }",
					);
				}
				return result.embeddings;
			},
			{ model, identity },
		);
	}
	throw new Error(
		"embeddingMatcher requires an embedder function, EmbeddingAdapter, or AI SDK EmbeddingModel",
	);
}

/** Stable identity of an embedder: canonical adapter/model identity when
 * present, otherwise model label + implementation source. */
export function embedderIdentityKey(embedder: EmbedderInput): string {
	if (typeof embedder !== "function") {
		if (isEmbeddingAdapterLike(embedder)) {
			const model = embedder.getModelName() || "unlabelled";
			return contentHash(`${model}\n${adapterIdentityLabel(embedder)}`);
		}
		if (isAiSdkEmbeddingModelLike(embedder)) {
			const model = embedder.modelId || "unlabelled";
			return contentHash(`${model}\n${aisdkModelIdentityLabel(embedder)}`);
		}
		throw new Error(
			"embedderIdentityKey requires an embedder function, EmbeddingAdapter, or AI SDK EmbeddingModel",
		);
	}
	if (typeof embedder.identity === "string" && embedder.identity.length > 0) {
		const model = "model" in embedder ? String(embedder.model) : "unlabelled";
		return contentHash(`${model}\n${embedder.identity}`);
	}
	const model = "model" in embedder ? String(embedder.model) : "unlabelled";
	return contentHash(`${model}\n${embedder.toString()}`);
}

const inflightEmbeddings = new Map<string, Promise<EmbeddingVector>>();

function inflightKey(identity: string, text: string): string {
	return `${identity}\u0000${text}`;
}

function validateVector(
	vector: unknown,
	text: string,
): asserts vector is EmbeddingVector {
	if (!Array.isArray(vector) || vector.length === 0) {
		throw new Error(
			`embedding vector for ${JSON.stringify(text)} must be non-empty`,
		);
	}
	for (const entry of vector) {
		if (typeof entry !== "number" || !Number.isFinite(entry)) {
			throw new Error(
				`embedding vector for ${JSON.stringify(text)} must contain only finite numeric entries`,
			);
		}
	}
	let norm = 0;
	for (const entry of vector) norm += entry ** 2;
	if (!Number.isFinite(norm) || norm === 0) {
		throw new Error(
			`embedding vector for ${JSON.stringify(text)} must have a finite nonzero norm`,
		);
	}
}

function validateDimension(
	vector: EmbeddingVector,
	expected: number,
	text: string,
): void {
	if (vector.length !== expected) {
		throw new Error(
			`embedding vector dimension mismatch for ${JSON.stringify(text)}: expected ${expected}, received ${vector.length}`,
		);
	}
}

function validateAlignedVectors(
	texts: readonly string[],
	vectors: readonly unknown[],
): asserts vectors is EmbeddingVector[] {
	if (vectors.length !== texts.length) {
		throw new Error(
			`embedder returned ${vectors.length} vectors for ${texts.length} texts`,
		);
	}
	let dimension: number | undefined;
	for (const [index, text] of texts.entries()) {
		const vector = vectors[index];
		validateVector(vector, text);
		dimension ??= vector.length;
		validateDimension(vector, dimension, text);
	}
}

/** Embed cache misses with per-(embedder identity,text) in-flight sharing.
 * Entries are removed on both success and failure, so retries never reuse a
 * rejected promise. */
async function embedMissingDeduped(
	embedder: Embedder,
	missing: readonly string[],
): Promise<Map<string, EmbeddingVector>> {
	const identity = embedderIdentityKey(embedder);
	const out = new Map<string, EmbeddingVector>();
	const pending: string[] = [];
	const waits: Array<Promise<void>> = [];
	for (const text of missing) {
		const existing = inflightEmbeddings.get(inflightKey(identity, text));
		if (existing) {
			waits.push(
				existing.then((vector) => {
					out.set(text, vector);
				}),
			);
		} else {
			pending.push(text);
		}
	}

	if (pending.length > 0) {
		const settle = new Map<
			string,
			{
				resolve: (vector: EmbeddingVector) => void;
				reject: (error: unknown) => void;
			}
		>();
		for (const text of pending) {
			let resolve!: (vector: EmbeddingVector) => void;
			let reject!: (error: unknown) => void;
			const promise = new Promise<EmbeddingVector>((res, rej) => {
				resolve = res;
				reject = rej;
			});
			// Waiters attach their own handlers; the bare promise stays handled.
			promise.catch(() => {});
			inflightEmbeddings.set(inflightKey(identity, text), promise);
			settle.set(text, { resolve, reject });
		}
		try {
			const fresh: unknown = await embedder([...pending]);
			if (!Array.isArray(fresh)) {
				throw new Error("embedder must return an array of vectors");
			}
			validateAlignedVectors(pending, fresh);
			pending.forEach((text, index) => {
				const vector = fresh[index];
				out.set(text, vector);
				settle.get(text)?.resolve(vector);
			});
		} catch (error) {
			for (const text of pending) settle.get(text)?.reject(error);
			throw error;
		} finally {
			for (const text of pending) {
				inflightEmbeddings.delete(inflightKey(identity, text));
			}
		}
	}
	await Promise.all(waits);
	return out;
}

/** Filter empty/whitespace strings, deduplicate first-seen order, load cached
 * vectors, share concurrent misses, embed one batch, realign and validate every
 * vector, then store valid misses. Empty/whitespace-only input does not touch
 * either the cache or embedder. */
export async function prepareEmbeddingVectors(
	texts: readonly string[],
	options: EmbeddingPreparationOptions,
): Promise<PreparedEmbeddingVectors> {
	for (const text of texts) {
		if (typeof text !== "string") {
			throw new Error("embedding preparation accepts only string values");
		}
	}
	const unique = [...new Set(texts.filter((text) => text.trim().length > 0))];
	if (unique.length === 0) return { texts: [], vectors: new Map() };
	const embedder = resolveEmbedder(options.embedder);

	const loaded = options.cache
		? await options.cache.load([...unique])
		: new Map<string, number[]>();
	const aligned = new Map<string, EmbeddingVector>();
	for (const text of unique) {
		if (loaded.has(text)) {
			const vector = loaded.get(text);
			validateVector(vector, text);
			aligned.set(text, vector);
		}
	}
	const missing = unique.filter((text) => !aligned.has(text));
	const entries: Array<{ text: string; vector: EmbeddingVector }> = [];
	if (missing.length > 0) {
		const fresh = await embedMissingDeduped(embedder, missing);
		for (const text of missing) {
			const vector = fresh.get(text);
			if (vector === undefined) {
				throw new Error(`missing embedding vector for ${JSON.stringify(text)}`);
			}
			entries.push({ text, vector });
			aligned.set(text, vector);
		}
	}

	const orderedTexts = [...unique];
	const orderedVectors = orderedTexts.map((text) => aligned.get(text));
	validateAlignedVectors(orderedTexts, orderedVectors);
	if (options.cache && entries.length > 0) await options.cache.store(entries);
	return {
		texts: orderedTexts,
		vectors: new Map(
			orderedTexts.map((text, index) => [text, orderedVectors[index]]),
		),
	};
}

/** Cosine over validated, same-dimension, finite nonzero vectors. */
export function cosineSimilarity(
	left: EmbeddingVector,
	right: EmbeddingVector,
): number {
	validateVector(left, "left");
	validateVector(right, "right");
	if (left.length !== right.length) {
		throw new Error(
			`embedding vector dimension mismatch: ${left.length} !== ${right.length}`,
		);
	}
	let dot = 0;
	let leftNorm = 0;
	let rightNorm = 0;
	for (let index = 0; index < left.length; index += 1) {
		const a = left[index];
		const b = right[index];
		dot += a * b;
		leftNorm += a ** 2;
		rightNorm += b ** 2;
	}
	const score = dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
	if (!Number.isFinite(score)) {
		throw new Error("cosine similarity must be finite");
	}
	return score;
}

function embeddingResult(score: number, threshold: number): MatchResult {
	return { score, threshold, passed: score >= threshold };
}

interface PreparedCosineMemo {
	readonly size: number;
	readonly dim: number;
	readonly uniform: boolean;
	readonly indexByText: ReadonlyMap<string, number>;
	readonly matrix: Float64Array;
	readonly norms: Float64Array;
	readonly zeroNorm: Uint8Array;
}

const cosineMemoByPrepared = new WeakMap<
	PreparedEmbeddingVectors,
	PreparedCosineMemo
>();

function assertFiniteVector(
	vector: unknown,
): asserts vector is EmbeddingVector {
	if (!Array.isArray(vector) || vector.length === 0) {
		throw new Error("embedding vector must be a non-empty array");
	}
	for (let i = 0; i < vector.length; i += 1) {
		const entry = vector[i];
		if (typeof entry !== "number" || !Number.isFinite(entry)) {
			throw new Error(
				"embedding vector must contain only finite numeric entries",
			);
		}
	}
}

function getPreparedCosineMemo(
	prepared: PreparedEmbeddingVectors,
): PreparedCosineMemo {
	const existing = cosineMemoByPrepared.get(prepared);
	if (existing && existing.size === prepared.vectors.size) return existing;

	const size = prepared.vectors.size;
	const indexByText = new Map<string, number>();
	if (size === 0) {
		const emptyMemo: PreparedCosineMemo = {
			size: 0,
			dim: 0,
			uniform: true,
			indexByText,
			matrix: new Float64Array(0),
			norms: new Float64Array(0),
			zeroNorm: new Uint8Array(0),
		};
		cosineMemoByPrepared.set(prepared, emptyMemo);
		return emptyMemo;
	}

	let expectedDim: number | undefined;
	let uniform = true;
	let idx = 0;
	for (const [key, vector] of prepared.vectors.entries()) {
		assertFiniteVector(vector);
		if (expectedDim === undefined) {
			expectedDim = vector.length;
		} else if (vector.length !== expectedDim) {
			uniform = false;
		}
		indexByText.set(key, idx);
		idx += 1;
	}

	const dim = uniform && expectedDim !== undefined ? expectedDim : 0;
	if (!uniform || dim <= 0) {
		const fallbackMemo: PreparedCosineMemo = {
			size,
			dim: 0,
			uniform: false,
			indexByText,
			matrix: new Float64Array(0),
			norms: new Float64Array(0),
			zeroNorm: new Uint8Array(0),
		};
		cosineMemoByPrepared.set(prepared, fallbackMemo);
		return fallbackMemo;
	}

	const matrix = new Float64Array(size * dim);
	const norms = new Float64Array(size);
	const zeroNorm = new Uint8Array(size);
	let row = 0;
	for (const vector of prepared.vectors.values()) {
		let normSq = 0;
		const offset = row * dim;
		for (let k = 0; k < dim; k += 1) {
			const entry = vector[k] as number;
			matrix[offset + k] = entry;
			normSq += entry * entry;
		}
		if (!Number.isFinite(normSq) || normSq === 0) {
			zeroNorm[row] = 1;
		} else {
			norms[row] = Math.sqrt(normSq);
		}
		row += 1;
	}

	const created: PreparedCosineMemo = {
		size,
		dim,
		uniform: true,
		indexByText,
		matrix,
		norms,
		zeroNorm,
	};
	cosineMemoByPrepared.set(prepared, created);
	return created;
}

/** Batch-prepares embeddings once per field. Missing/nullish or empty/whitespace
 * values short-circuit deterministically before calling the embedder. */
function preparedEmbeddingMatcher<Extracted>(
	options: EmbeddingMatcherOptions,
	thresholdExplicit: boolean,
): FieldMatcher<Extracted, PreparedEmbeddingVectors> {
	const threshold = assertThreshold(
		options.threshold === undefined ? 0.85 : options.threshold,
	);
	const nullish = assertNullishPolicy(options.nullish);
	const embedder = resolveEmbedder(options.embedder);
	const cache = options.cache;
	return attachFactoryDescriptor(
		{
			[fieldMatcherBrand]: true,
			prepare: async (values) => {
				const texts = values.flatMap((value) => {
					if (value === undefined || value === null) return [];
					const text = String(value);
					return text.trim().length === 0 ? [] : [text];
				});
				return prepareEmbeddingVectors(texts, {
					embedder,
					...(cache ? { cache } : {}),
				});
			},
			compare: (left, right, context) => {
				const nullishResult = resolveNullishComparison(
					left,
					right,
					threshold,
					nullish,
				);
				if (nullishResult) return nullishResult;

				const leftText = String(left);
				const rightText = String(right);
				const leftEmpty = leftText.trim().length === 0;
				const rightEmpty = rightText.trim().length === 0;
				if (leftEmpty || rightEmpty) {
					return embeddingResult(leftEmpty && rightEmpty ? 1 : 0, threshold);
				}

				const prepared = context.prepared;
				if (!prepared || !(prepared.vectors instanceof Map)) {
					throw new Error("embeddingMatcher.compare requires prepared vectors");
				}
				const memo = getPreparedCosineMemo(prepared);
				const leftIdx = memo.indexByText.get(leftText);
				const rightIdx = memo.indexByText.get(rightText);
				if (leftIdx === undefined || rightIdx === undefined) {
					return embeddingResult(0, threshold);
				}
				if (!memo.uniform) {
					const leftVector = prepared.vectors.get(leftText);
					const rightVector = prepared.vectors.get(rightText);
					if (!leftVector || !rightVector) return embeddingResult(0, threshold);
					return embeddingResult(
						cosineSimilarity(leftVector, rightVector),
						threshold,
					);
				}
				if (memo.zeroNorm[leftIdx] === 1 || memo.zeroNorm[rightIdx] === 1) {
					return embeddingResult(0, threshold);
				}
				if (leftIdx === rightIdx) {
					return embeddingResult(1, threshold);
				}
				const dim = memo.dim;
				const matrix = memo.matrix;
				const offA = leftIdx * dim;
				const offB = rightIdx * dim;
				let dot = 0;
				for (let k = 0; k < dim; k += 1) {
					dot += (matrix[offA + k] as number) * (matrix[offB + k] as number);
				}
				const rawScore =
					dot /
					((memo.norms[leftIdx] as number) * (memo.norms[rightIdx] as number));
				const clamped = rawScore > 1 ? 1 : rawScore < -1 ? -1 : rawScore;
				return embeddingResult(clamped, threshold);
			},
		},
		createFactoryDescriptor(
			"embedding",
			{
				threshold,
				...(options.nullish === undefined ? {} : { nullish }),
			},
			thresholdExplicit,
		),
	);
}

function deferredEmbeddingMatcher<Extracted>(
	options: DeferredEmbeddingMatcherOptions,
): DeferredEmbeddingMatcher<Extracted> {
	const thresholdExplicit = options.threshold !== undefined;
	const threshold = assertThreshold(
		options.threshold === undefined ? 0.85 : options.threshold,
	);
	const nullish = assertNullishPolicy(options.nullish);
	const matcher: DeferredEmbeddingMatcher<Extracted> = attachFactoryDescriptor(
		{
			[fieldMatcherBrand]: true as const,
			[deferredEmbeddingMatcherBrand]: true as const,
			prepare: async () => {
				throw new Error(
					"deferred embeddingMatcher must be bound before preparation",
				);
			},
			compare: () => {
				throw new Error(
					"deferred embeddingMatcher must be bound before compare",
				);
			},
			bind: (resources: MatcherResources) => {
				if (
					!resources ||
					typeof resources !== "object" ||
					resources.embedder === undefined ||
					resources.embedder === null
				) {
					throw new Error(
						"bindEmbeddingMatcher requires resources with an embedder",
					);
				}
				return bindEmbeddingMatcher(
					matcher,
					resources as EmbeddingPreparationOptions,
				);
			},
		},
		createFactoryDescriptor(
			"embedding",
			{
				threshold,
				...(options.nullish === undefined ? {} : { nullish }),
			},
			thresholdExplicit,
		),
	);
	return matcher;
}

/** A resource-free declaration is deferred; supplying an embedder retains the
 * existing immediately prepared implementation. */
export function embeddingMatcher<Extracted = unknown>(
	options: EmbeddingMatcherOptions,
): FieldMatcher<Extracted, PreparedEmbeddingVectors>;
export function embeddingMatcher<Extracted = unknown>(
	options: DeferredEmbeddingMatcherOptions,
): DeferredEmbeddingMatcher<Extracted>;
export function embeddingMatcher<
	Extracted = unknown,
>(): DeferredEmbeddingMatcher<Extracted>;
export function embeddingMatcher<Extracted = unknown>(
	options: EmbeddingMatcherOptions | DeferredEmbeddingMatcherOptions = {},
):
	| FieldMatcher<Extracted, PreparedEmbeddingVectors>
	| DeferredEmbeddingMatcher<Extracted> {
	if ("embedder" in options || "cache" in options) {
		return preparedEmbeddingMatcher(
			options as EmbeddingMatcherOptions,
			options.threshold !== undefined,
		);
	}
	return deferredEmbeddingMatcher(options);
}

/** Bind one declaration to a fresh prepared matcher. Neither the declaration
 * nor earlier bindings are mutated or consulted by the returned implementation. */
export function bindEmbeddingMatcher<Extracted>(
	deferred: DeferredEmbeddingMatcher<Extracted>,
	resources: EmbeddingPreparationOptions,
): FieldMatcher<Extracted, PreparedEmbeddingVectors> {
	if (!isDeferredEmbeddingMatcher(deferred)) {
		throw new Error(
			"bindEmbeddingMatcher requires a genuine deferred embedding matcher",
		);
	}
	if (!resources || typeof resources !== "object") {
		throw new Error("bindEmbeddingMatcher requires resources with an embedder");
	}
	const descriptor = factoryProvenance(deferred);
	if (
		descriptor?.factory !== "embedding" ||
		typeof descriptor.options.threshold !== "number" ||
		typeof descriptor.thresholdExplicit !== "boolean"
	) {
		throw new Error(
			"bindEmbeddingMatcher requires a deferred embedding descriptor",
		);
	}
	const nullish =
		typeof descriptor.options.nullish === "string"
			? (descriptor.options.nullish as NullishPolicy)
			: undefined;
	return preparedEmbeddingMatcher(
		{
			embedder: resources.embedder,
			...(resources.cache === undefined ? {} : { cache: resources.cache }),
			threshold: descriptor.options.threshold,
			...(nullish === undefined ? {} : { nullish }),
		},
		descriptor.thresholdExplicit,
	);
}
