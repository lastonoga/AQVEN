import {
	type InferenceDefinition,
	type OutputMaterializer,
	createWorkflowChain,
	defineDivergentWriter,
	outputById,
} from "@aqven/patterns";
import { z } from "zod";
import {
	type Embedder,
	type EmbeddingVectorCache,
	type MergeDiagnostics,
	type MergeLogic,
	type MergeOutput,
	type MergeResult,
	type MergeStats,
	type MergeStrategy,
	bindEmbeddingMatcher,
	embeddingMatcher,
	exactMatcher,
	identityExtractor,
	normalizedMatcher,
	numbersExtractor,
	setMatcher,
	stemExtractor,
} from "./index";

/** Compile-only contract. This file is deliberately never executed. */

type IsAny<T> = 0 extends 1 & T ? true : false;
type Not<T extends boolean> = T extends true ? false : true;
type Equal<Left, Right> = (<T>() => T extends Left ? 1 : 2) extends <
	T,
>() => T extends Right ? 1 : 2
	? (<T>() => T extends Right ? 1 : 2) extends <T>() => T extends Left ? 1 : 2
		? true
		: false
	: false;
type Assert<T extends true> = T;

function assertNever(value: never): never {
	throw new Error(`unexpected writer: ${JSON.stringify(value)}`);
}

const sharedSchema = z.object({ text: z.string(), count: z.number() });
type SharedInput = z.infer<typeof sharedSchema>;

interface AlphaInput {
	query: string;
}
interface BetaInput {
	limit: number;
}
interface AlphaOutput {
	alphaId: string;
	label: string;
}
interface BetaOutput {
	betaId: number;
	title: string;
	count: number;
}

const candidateSchema = z.object({
	modelId: z.string(),
	canonicalName: z.string(),
	count: z.number(),
});
type Candidate = z.infer<typeof candidateSchema>;

interface WrongItem {
	other: string;
}

function normalizeAlpha(output: AlphaOutput): readonly Candidate[] {
	return [
		{
			modelId: output.alphaId,
			canonicalName: output.label,
			count: output.label.length,
		},
	];
}

function normalizeBeta(output: BetaOutput): readonly Candidate[] {
	return [
		{
			modelId: String(output.betaId),
			canonicalName: output.title,
			count: output.count,
		},
	];
}

type WriterOutputs<Variant> = {
	[V in Extract<
		Variant,
		{ writerId: string; output: unknown }
	> as V["writerId"]]: V["output"];
};
type NormalizerMap<Variant> = {
	[Id in keyof WriterOutputs<Variant>]: (
		output: WriterOutputs<Variant>[Id],
	) => readonly Candidate[];
};
type ExpectedVariant =
	| { writerId: "alpha"; output: AlphaOutput }
	| { writerId: "beta"; output: BetaOutput };

declare const alphaInference: InferenceDefinition<AlphaInput, AlphaOutput>;
declare const betaInference: InferenceDefinition<BetaInput, BetaOutput>;

const declareWriter = defineDivergentWriter<SharedInput>();
const alphaWriter = declareWriter({
	id: "alpha",
	inference: alphaInference,
	input: ({ data }) => {
		type DataIsNotAny = Assert<Not<IsAny<typeof data>>>;
		type Shared = Assert<Equal<typeof data, Readonly<SharedInput>>>;
		return { query: data.text };
	},
});
const betaWriter = declareWriter({
	id: "beta",
	inference: betaInference,
	input: ({ data }) => ({ limit: data.count }),
});

declareWriter({
	id: "wrong-alpha-input",
	inference: alphaInference,
	// @ts-expect-error alphaInference requires AlphaInput, not BetaInput
	input: () => ({ limit: 1 }),
});

declareWriter({
	id: "wrong-shared-key",
	inference: alphaInference,
	input: ({ data }) => ({
		// @ts-expect-error the shared input has no nonexistent property
		query: data.nonexistent,
	}),
});

const divergenceChain = createWorkflowChain({
	id: "fixture.divergent",
	name: "Typed divergent fixture",
	input: sharedSchema,
	result: z.any(),
}).andDivergent({
	id: "writers",
	writers: [alphaWriter, betaWriter],
});

const normalizedChain = divergenceChain.andThen({
	id: "normalize",
	execute: async ({ data }) => {
		type DataIsNotAny = Assert<Not<IsAny<typeof data>>>;
		type Variant = (typeof data.variants)[number];
		type VariantIsNotAny = Assert<Not<IsAny<Variant>>>;
		type Outputs = WriterOutputs<Variant>;
		type WriterIds = Assert<Equal<keyof Outputs, "alpha" | "beta">>;
		type Alpha = Assert<Equal<Outputs["alpha"], AlphaOutput>>;
		type Beta = Assert<Equal<Outputs["beta"], BetaOutput>>;
		const shared: SharedInput = data.input;
		const normalizers: NormalizerMap<Variant> = {
			alpha: normalizeAlpha,
			beta: normalizeBeta,
		};
		return data.variants.flatMap((variant) => {
			switch (variant.writerId) {
				case "alpha":
					return normalizers.alpha(variant.output);
				case "beta":
					return normalizers.beta(variant.output);
				default:
					return assertNever(variant);
			}
		});
	},
});

divergenceChain.andThen({
	id: "wrong-writer-key",
	execute: async ({ data }) =>
		data.variants.flatMap((variant) => {
			switch (variant.writerId) {
				case "alpha":
					return normalizeAlpha(variant.output);
				case "beta":
					return normalizeBeta(variant.output);
				// @ts-expect-error only declared writer IDs are valid
				case "extra":
					return [];
				default:
					return assertNever(variant);
			}
		}),
});

type ExpectedNormalizers = NormalizerMap<ExpectedVariant>;
// @ts-expect-error every declared writer needs a normalizer; beta is missing
const incomplete: ExpectedNormalizers = { alpha: normalizeAlpha };
void incomplete;

const excessive: ExpectedNormalizers = {
	alpha: normalizeAlpha,
	beta: normalizeBeta,
	// @ts-expect-error an undeclared writer key is rejected
	extra: normalizeAlpha,
};
void excessive;

const swapped: ExpectedNormalizers = {
	// @ts-expect-error alpha's normalizer cannot accept BetaOutput
	alpha: normalizeBeta,
	beta: normalizeBeta,
};
void swapped;

function candidateChain() {
	return createWorkflowChain({
		id: "fixture.items",
		name: "Already normalized items",
		input: z.array(candidateSchema),
		result: z.any(),
	});
}

declare const embedder: Embedder;
declare const embeddingCache: EmbeddingVectorCache;

const fields = {
	stem: {
		select: (item: Candidate) => item.canonicalName,
		extractor: stemExtractor(),
		matcher: embeddingMatcher({
			embedder,
			cache: embeddingCache,
			threshold: 0.92,
		}),
	},
	numbers: {
		select: (item: Candidate) => item.canonicalName,
		extractor: numbersExtractor(),
		matcher: setMatcher(),
	},
	exact: {
		select: (item: Candidate) => item.modelId,
		extractor: identityExtractor(),
		matcher: exactMatcher(),
	},
	normalized: {
		select: (item: Candidate) => item.canonicalName,
		matcher: normalizedMatcher(),
	},
};

// No normalization/materialization step is needed when Current is Item[].
const directMerge = candidateChain().andMerge({ id: "direct", fields });
void directMerge;

const deferredStringEmbedding = embeddingMatcher<string>();
type DeferredMatcherIsNotAny = Assert<
	Not<IsAny<typeof deferredStringEmbedding>>
>;
const boundDeferredStringEmbedding = bindEmbeddingMatcher(
	deferredStringEmbedding,
	{ embedder, cache: embeddingCache },
);
candidateChain().andMerge({
	id: "deferred-embedding-compatible",
	fields: {
		stem: {
			select: (item) => item.canonicalName,
			extractor: stemExtractor(),
			matcher: deferredStringEmbedding,
		},
		bound: {
			select: (item) => item.canonicalName,
			extractor: stemExtractor(),
			matcher: boundDeferredStringEmbedding,
		},
	},
});
candidateChain().andMerge({
	id: "deferred-embedding-incompatible",
	fields: {
		// @ts-expect-error string[] extraction cannot feed a string-only embedding matcher
		numbers: {
			select: (item) => item.canonicalName,
			extractor: numbersExtractor(),
			matcher: deferredStringEmbedding,
		},
	},
});
// @ts-expect-error only deferred embedding declarations accept explicit binding
bindEmbeddingMatcher(exactMatcher(), { embedder });

// A separate normalization step also preserves Candidate as the merge item.
const normalizedMerge = normalizedChain.andMerge({
	id: "after-normalization",
	fields: {
		canonicalName: {
			select: (item) => item.canonicalName,
			extractor: identityExtractor(),
			matcher: normalizedMatcher(),
		},
	},
});
void normalizedMerge;

candidateChain().andMerge({
	id: "wrong-selector",
	fields: {
		canonicalName: {
			// @ts-expect-error selectors can only read actual Item properties
			select: (item: Candidate) => item.nonexistent,
			matcher: normalizedMatcher(),
		},
	},
});

candidateChain().andMerge({
	id: "wrong-extractor-matcher-value",
	fields: {
		count: {
			select: (item: Candidate) => item.count,
			extractor: (value: number) => String(value),
			// @ts-expect-error extractor produces string, so a number matcher is invalid
			matcher: (left: number, right: number) => ({
				match: left === right,
				score: left === right ? 1 : 0,
			}),
		},
	},
});

const wrongItemChain = candidateChain().andThen({
	id: "wrong-normalized-item",
	execute: async (): Promise<readonly WrongItem[]> => [{ other: "wrong" }],
});
wrongItemChain.andMerge({
	id: "reject-wrong-item",
	fields: {
		canonicalName: {
			// @ts-expect-error Current contains WrongItem, not Candidate
			select: (item: Candidate) => item.canonicalName,
			matcher: normalizedMatcher(),
		},
	},
});

interface CustomOutput {
	groups: readonly (readonly string[])[];
	unmatched: readonly string[];
}

type CandidateMaterializer = OutputMaterializer<Candidate, CustomOutput>;
const customOutput: CandidateMaterializer = (result) => ({
	groups: result.matched.map((group) =>
		group.items.map((item) => item.canonicalName),
	),
	unmatched: result.unmatched.map(({ item }) => item.canonicalName),
});

const customStrategy: MergeStrategy<Candidate> = (items) => ({
	items,
	comparisons: [],
	matched: [],
	unmatched: items,
	stats: {
		inputCount: items.length,
		matchedItemCount: 0,
		unmatchedItemCount: items.length,
		matchedGroupCount: 0,
		comparisonCount: 0,
		byField: {},
	},
});

const strategy = customStrategy;
// @ts-expect-error fields and strategy are mutually exclusive never alternatives
const conflictingLogic: MergeLogic<Candidate> = { fields, strategy };
void conflictingLogic;

const mergedChain = candidateChain().andMerge({
	id: "custom-output",
	strategy: customStrategy,
	output: customOutput,
});

mergedChain.andThen({
	id: "read-extended-output",
	execute: async ({ data }) => {
		type DataIsNotAny = Assert<Not<IsAny<typeof data>>>;
		type Groups = Assert<
			Equal<typeof data.groups, readonly (readonly string[])[]>
		>;
		const diagnostics: MergeDiagnostics<Candidate> = data.merge;
		const stats: MergeStats = diagnostics.stats;
		return {
			groupCount: data.groups.length,
			unmatchedCount: data.unmatched.length,
			comparisonCount: diagnostics.comparisons?.length ?? 0,
			inputCount: stats.inputCount,
		};
	},
});

mergedChain.andThen({
	id: "wrong-next-input",
	// @ts-expect-error the next step receives extended real output, not Item[]
	execute: async ({ data }: { data: readonly Candidate[] }) => data,
});

type WrongMaterializer = OutputMaterializer<Candidate, CustomOutput>;
// @ts-expect-error custom output returns only the declared real output shape
const wrongOutput: WrongMaterializer = () => ({ wrong: true });
void wrongOutput;

const byIdOutputSchema = z.object({
	components: z.array(
		z.object({ id: z.string(), items: z.array(candidateSchema) }),
	),
});
type ByIdOutput = z.infer<typeof byIdOutputSchema>;

const materializeByKey = outputById<Candidate, ByIdOutput>({
	by: "modelId",
	schema: byIdOutputSchema,
});
const materializeBySelector = outputById<Candidate, ByIdOutput>({
	by: (item) => item.canonicalName,
	schema: byIdOutputSchema,
});
type ExpectedMaterializer = OutputMaterializer<Candidate, ByIdOutput>;
type KeyMaterializerIsNotAny = Assert<Not<IsAny<typeof materializeByKey>>>;
type SelectorMaterializerIsNotAny = Assert<
	Not<IsAny<typeof materializeBySelector>>
>;
type KeyMaterializerIsExact = Assert<
	Equal<typeof materializeByKey, ExpectedMaterializer>
>;
type SelectorMaterializerIsExact = Assert<
	Equal<typeof materializeBySelector, ExpectedMaterializer>
>;
const withMaterializer = candidateChain().andMerge({
	id: "materialized",
	fields,
	output: materializeBySelector,
});
void materializeByKey;
withMaterializer.andThen({
	id: "read-materialized-output",
	execute: async ({ data }) => {
		type DataIsNotAny = Assert<Not<IsAny<typeof data>>>;
		type MaterializedOutputIsExact = Assert<
			Equal<typeof data, MergeOutput<ByIdOutput, Candidate>>
		>;
		const realOutput: ByIdOutput = data;
		const diagnostics: MergeDiagnostics<Candidate> = data.merge;
		return {
			components: realOutput.components,
			comparisons: diagnostics.comparisons,
		};
	},
});

const invalidBy = outputById<Candidate, ByIdOutput>({
	// @ts-expect-error output.by must be a real Item key or string selector
	by: "nonexistent",
	schema: byIdOutputSchema,
});
void invalidBy;

// With no output override, the complete MergeResult is the real output.
const defaultResult = candidateChain().andMerge({
	id: "default-result",
	fields: {
		canonicalName: {
			select: (item) => item.canonicalName,
			matcher: normalizedMatcher(),
		},
	},
});
defaultResult.andThen({
	id: "read-default-result",
	execute: async ({ data }) => {
		const result: MergeResult<Candidate> = data;
		const diagnostics: MergeDiagnostics<Candidate> = data.merge;
		return {
			matched: result.matched.length,
			unmatched: result.unmatched.length,
			comparisons: diagnostics.comparisons?.length ?? 0,
		};
	},
});

interface LabelOnlyItem {
	label: string;
}
const labelOnlyMerge = createWorkflowChain({
	id: "fixture.label-only",
	name: "Unrelated minimal item shape",
	input: z.array(z.object({ label: z.string() })),
	result: z.any(),
}).andMerge({
	id: "label-only",
	fields: {
		label: {
			select: (item) => {
				type ItemIsNotAny = Assert<Not<IsAny<typeof item>>>;
				const labelOnly: LabelOnlyItem = item;
				return labelOnly.label;
			},
			matcher: normalizedMatcher(),
		},
	},
});
labelOnlyMerge.andThen({
	id: "read-label-only-result",
	execute: async ({ data }) => {
		type DataIsNotAny = Assert<Not<IsAny<typeof data>>>;
		const result: MergeResult<LabelOnlyItem> = data;
		return result.items.map(({ item }) => item.label);
	},
});
