import {
	allOf,
	anyOf,
	arrayMatcher,
	by,
	features,
	objectMatcher,
	weighted,
	withNullish,
} from "./combinators";
import type {
	FactoryFieldRule,
	FieldMatcher,
	NullishPolicy,
} from "./declarations";
import { embeddingMatcher } from "./embedding";
import {
	identifierStemExtractor,
	identifiersExtractor,
	identityExtractor,
	numbersExtractor,
	stemExtractor,
	tokensExtractor,
} from "./extractors";
import {
	customExtractor,
	customMatcher,
	exactMatcher,
	exactSetMatcher,
	normalizedMatcher,
	setMatcher,
} from "./matcher";

export {
	factoryDescriptorBrand,
	factoryProvenance,
	fieldExtractorBrand,
	fieldMatcherBrand,
	isFactoryMatcher,
	type AnyFieldExtractor,
	type AnyFieldMatcher,
	type AnyFieldRule,
	type BoundFieldMatcher,
	type ClusteringPolicy,
	type DetailedMatchResult,
	type Extractor,
	type FactoryDescriptor,
	type FactoryDescriptorEntry,
	type FactoryFieldRule,
	type FactoryOptionValue,
	type FieldComparisonValues,
	type FieldExtractor,
	type FieldMatchContext,
	type FieldMergeStats,
	type FieldMatcher,
	type FieldRule,
	type IndexedItem,
	type ItemRef,
	type MatchDescriptor,
	type MatchFeatureResult,
	type MatchRelation,
	type MatchResult,
	type MatchedGroup,
	type MatcherResources,
	type MaybePromise,
	type MergeDiagnostics,
	type MergeFieldEntry,
	type MergeFields,
	type MergeFieldsConfig,
	type MergeLogic,
	type MergeOutput,
	type MergeResult,
	type MergeStats,
	type MergeStrategy,
	type NullishPolicy,
	type PrepareExtractedValues,
} from "./declarations";
export {
	identifiersExtractor,
	identifierStemExtractor,
	identityExtractor,
	normalizeText,
	numbersExtractor,
	stemExtractor,
	tokensExtractor,
	type IdentifierExtractorOptions,
} from "./extractors";
export {
	assertNullishPolicy,
	assertThreshold,
	canonicalEquals,
	customExtractor,
	customMatcher,
	exactMatcher,
	exactSetMatcher,
	normalizedMatcher,
	setMatcher,
	type CustomExtractorOptions,
	type CustomMatcherOptions,
	type ExactMatcherOptions,
	type ExactSetMatcherOptions,
	type NormalizedMatcherOptions,
	type SetMatcherMode,
	type SetMatcherOptions,
	type ThresholdOptions,
} from "./matcher";
export {
	bindEmbeddingMatcher,
	cosineSimilarity,
	deferredEmbeddingMatcherBrand,
	embedderIdentityKey,
	embeddingMatcher,
	isAiSdkEmbeddingModelLike,
	isDeferredEmbeddingMatcher,
	isEmbeddingAdapterLike,
	prepareEmbeddingVectors,
	resolveEmbedder,
	type AiSdkEmbeddingModelLike,
	type DeferredEmbeddingMatcher,
	type DeferredEmbeddingMatcherOptions,
	type Embedder,
	type EmbedderInput,
	type EmbeddingAdapterLike,
	type EmbeddingMatcherOptions,
	type EmbeddingPreparationOptions,
	type EmbeddingVector,
	type EmbeddingVectorCache,
	type PreparedEmbeddingVectors,
} from "./embedding";
export {
	allOf,
	anyOf,
	arrayMatcher,
	bindMatcher,
	by,
	features,
	hasDeferredMatcher,
	maxWeightBipartiteMatch,
	objectMatcher,
	weighted,
	withNullish,
	type AnyOfOptions,
	type ArrayMatcherMode,
	type ArrayMatcherOptions,
	type ByOptions,
	type FeatureEntry,
	type FeatureRuleEntry,
	type FeaturesOptions,
	type InputFieldMatcher,
	type ObjectMatcherOptions,
	type WeightedEntry,
	type WeightedOptions,
} from "./combinators";
export {
	buildMergeResult,
	mergeComponents,
	mergeItems,
	pickRepresentatives,
	type BuildMergeResultOptions,
	type ClusterIndicesFn,
} from "./merge";
export {
	EmbeddingContractError,
	ExhaustiveMatchError,
	MatcherConfigError,
	MatcherExecutionError,
	MergeContractError,
} from "./errors";
export {
	MATCHING_ALGORITHM_VERSION,
	matchingImplementationHash,
} from "./implementation-hash";

export interface IdentifierSafeEmbeddingMatcherOptions {
	readonly threshold?: number;
	readonly numbersOnly?: boolean;
	readonly nullish?: NullishPolicy;
}

/** Composite embedding + structural identifier AND-veto matcher. */
export function identifierSafeEmbeddingMatcher(
	options?: IdentifierSafeEmbeddingMatcherOptions,
): FieldMatcher<string> {
	const extractorOptions =
		options?.numbersOnly === undefined
			? undefined
			: { numbersOnly: options.numbersOnly };
	const core = features<string>({
		stem: by(
			identifierStemExtractor<string>(extractorOptions),
			embeddingMatcher<string>({ threshold: options?.threshold ?? 0.85 }),
		),
		ids: by(identifiersExtractor<string>(extractorOptions), exactSetMatcher()),
	}) as unknown as FieldMatcher<string>;
	return options?.nullish !== undefined
		? withNullish(options.nullish, core)
		: core;
}

/** Collect trimmed non-blank surface forms `[primary, ...aliases]`, deduplicating
 * case-insensitively (NFKC) while preserving `primary` first. */
export function surfaceFormsOf(
	primary: string | null | undefined,
	aliases?: readonly (string | null | undefined)[] | null,
): string[] {
	const candidates = [primary, ...(aliases ?? [])];
	const seen = new Set<string>();
	const forms: string[] = [];
	for (const raw of candidates) {
		if (typeof raw !== "string") continue;
		const trimmed = raw.trim();
		if (trimmed.length === 0) continue;
		const key = trimmed.normalize("NFKC").toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		forms.push(trimmed);
	}
	return forms;
}

export interface AliasFieldOptions<TItem extends Record<string, unknown>> {
	readonly primary: (item: Readonly<TItem>) => string | null | undefined;
	readonly aliases?: (
		item: Readonly<TItem>,
	) => readonly (string | null | undefined)[] | null | undefined;
	readonly matcher?: FieldMatcher<string>;
	readonly nullish?: NullishPolicy;
}

/** Build a field rule matching `[primary, ...aliases]` via best-pair (`mode: "any"`)
 * comparison while keeping `primary` first and enforcing per-pair identifier safety. */
export function aliasField<TItem extends Record<string, unknown>>(
	options: AliasFieldOptions<TItem>,
): FactoryFieldRule<TItem> {
	const elementMatcher = options.matcher ?? identifierSafeEmbeddingMatcher();
	const matcher = withNullish(
		options.nullish ?? "mismatch",
		arrayMatcher(elementMatcher, { mode: "any" }),
	);
	return {
		select: (item: Readonly<TItem>) => {
			const forms = surfaceFormsOf(
				options.primary(item),
				options.aliases?.(item),
			);
			return forms.length > 0 ? forms : null;
		},
		matcher: matcher as unknown as FactoryFieldRule<TItem>["matcher"],
	};
}

export const match = Object.freeze({
	exact: exactMatcher,
	normalized: normalizedMatcher,
	set: setMatcher,
	exactSet: exactSetMatcher,
	embedding: embeddingMatcher,
	identifierSafeEmbedding: identifierSafeEmbeddingMatcher,
	custom: customMatcher,
	by,
	features,
	allOf,
	weighted,
	anyOf,
	object: objectMatcher,
	array: arrayMatcher,
	withNullish,
} as const);

export const extract = Object.freeze({
	identity: identityExtractor,
	stem: stemExtractor,
	identifierStem: identifierStemExtractor,
	identifiers: identifiersExtractor,
	tokens: tokensExtractor,
	numbers: numbersExtractor,
	custom: customExtractor,
} as const);
