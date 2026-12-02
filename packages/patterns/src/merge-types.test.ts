import type {
	FieldMatcher,
	MergeDiagnostics,
	MergeOutput,
	MergeResult,
	MergeStats,
	MergeStrategy,
} from "@aqven/matching";
import {
	by,
	exactMatcher,
	features,
	fieldMatcherBrand,
	normalizedMatcher,
} from "@aqven/matching";
import {
	type Agent,
	andThen as nativeAndThen,
	createWorkflowChain as nativeCreateWorkflowChain,
} from "@voltagent/core";
import { z } from "zod";
import type {
	AndMergeConfig,
	CriticLoopConfig,
	CriticLoopResult,
	InferenceDefinition,
	MergeConfigInput,
	OutputMaterializer,
} from "./index";
import {
	buildCriticLoop,
	createWorkflowChain,
	defineDivergentWriter,
	outputById,
} from "./index";

/** Compile-only contract. Scoped strict tsc is the oracle; no workflow is run. */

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

const candidateSchema = z.object({
	itemId: z.string(),
	canonicalName: z.string(),
	count: z.number(),
});
type Candidate = z.infer<typeof candidateSchema>;

interface SharedInput {
	text: string;
	count: number;
}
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
}

declare const alphaInference: InferenceDefinition<AlphaInput, AlphaOutput>;
declare const betaInference: InferenceDefinition<BetaInput, BetaOutput>;
declare const nativeAgent: Agent;
interface WriterOutput {
	items: readonly Candidate[];
}
interface CriticOutput {
	approved: boolean;
}
declare const loopWriter: InferenceDefinition<SharedInput, WriterOutput>;
declare const loopCritic: InferenceDefinition<WriterOutput, CriticOutput>;

const sharedSchema: z.ZodType<SharedInput> = z.object({
	text: z.string(),
	count: z.number(),
});

export function mergeTypesCompileOnly(): void {
	function candidateChain() {
		return createWorkflowChain({
			id: "types.direct",
			name: "Direct array input",
			input: z.array(candidateSchema),
			result: z.any(),
		});
	}

	const direct = candidateChain().andMerge({
		id: "merge",
		fields: {
			canonicalName: {
				select: (item) => {
					type ItemIsNotAny = Assert<Not<IsAny<typeof item>>>;
					type ItemIsExact = Assert<Equal<typeof item, Readonly<Candidate>>>;
					return item.canonicalName;
				},
				matcher: normalizedMatcher(),
			},
			count: {
				select: (item) => item.count,
				matcher: exactMatcher<number>(),
			},
		},
	});
	type DirectMergeMethodIsNotAny = Assert<Not<IsAny<typeof direct.andMerge>>>;
	type DirectThenMethodIsNotAny = Assert<Not<IsAny<typeof direct.andThen>>>;

	direct.andThen({
		id: "read-default",
		execute: async ({ data }) => {
			type DataIsNotAny = Assert<Not<IsAny<typeof data>>>;
			type DataIsExact = Assert<
				Equal<typeof data, MergeOutput<MergeResult<Candidate>, Candidate>>
			>;
			const result: MergeResult<Candidate> = data;
			const diagnostics: MergeDiagnostics<Candidate> = data.merge;
			return result.items.length + (diagnostics.comparisons?.length ?? 0);
		},
	});

	// Native methods remain available and retain the schema-derived run input.
	const directWorkflow = direct.toWorkflow();
	// biome-ignore lint/correctness/noConstantCondition: compile-only native-input proof
	if (false) {
		void directWorkflow.run([{ itemId: "a", canonicalName: "A", count: 1 }]);
		// @ts-expect-error native run still requires the declared Candidate input
		void directWorkflow.run([{ itemId: "a", canonicalName: "A" }]);
	}

	// Ordinary andThen produces a fresh, exactly typed Current for andMerge.
	const afterOrdinaryThen = createWorkflowChain({
		id: "types.after-then",
		name: "Ordinary normalization",
		input: z.object({ candidates: z.array(candidateSchema) }),
		result: z.any(),
	})
		.andThen({
			id: "normalize",
			execute: async ({ data }): Promise<readonly Candidate[]> =>
				data.candidates,
		})
		.andMerge({
			id: "merge",
			fields: {
				canonicalName: {
					select: (item) => item.canonicalName,
					matcher: normalizedMatcher(),
				},
			},
		});
	void afterOrdinaryThen;

	const reusableDefaultConfig: AndMergeConfig<Candidate> = {
		id: "reusable-default",
		fields: {
			canonicalName: {
				select: (item) => item.canonicalName,
				matcher: normalizedMatcher(),
			},
		},
	};
	const reusableDefault = candidateChain().andMerge(reusableDefaultConfig);
	reusableDefault.andThen({
		id: "read-reusable-default",
		execute: async ({ data }) => {
			type DataIsNotAny = Assert<Not<IsAny<typeof data>>>;
			type DataIsExact = Assert<
				Equal<typeof data, MergeOutput<MergeResult<Candidate>, Candidate>>
			>;
			return data.items.length + (data.merge.comparisons?.length ?? 0);
		},
	});

	type ReusableMismatchRejected = Assert<
		Not<
			{
				id: string;
				fields: {
					value: {
						extractor: (value: string) => string;
						matcher: FieldMatcher<string>;
					};
				};
			} extends AndMergeConfig<number>
				? true
				: false
		>
	>;
	const specificReusable = {
		id: "specific-reusable",
		fields: {
			value: {
				select: (item: number) => String(item),
				extractor: (value: string) => value.toUpperCase(),
				matcher: normalizedMatcher<string>(),
			},
		},
	} satisfies MergeConfigInput<number>;
	createWorkflowChain({
		id: "types.specific-reusable",
		name: "Specific inferred reusable config",
		input: z.array(z.number()),
		result: z.any(),
	}).andMerge(specificReusable);

	// A different native array-producing pattern also feeds standalone merge.
	const afterForEach = candidateChain()
		.andForEach({
			id: "copy-items",
			items: ({ data }) => data,
			step: {
				id: "copy-item",
				execute: async ({ data: item }) => item,
			},
		})
		.andMerge({
			id: "merge-after-foreach",
			fields: {
				canonicalName: {
					select: (item) => item.canonicalName,
					matcher: normalizedMatcher(),
				},
			},
		});
	void afterForEach;

	const afterAndAll = candidateChain()
		.andAll({
			id: "native-pair",
			steps: [
				nativeAndThen({
					id: "left",
					execute: async (): Promise<Candidate> => ({
						itemId: "left",
						canonicalName: "Shared",
						count: 1,
					}),
				}),
				nativeAndThen({
					id: "right",
					execute: async (): Promise<Candidate> => ({
						itemId: "right",
						canonicalName: "shared",
						count: 1,
					}),
				}),
			],
		})
		.andMerge({
			id: "merge-after-and-all",
			fields: {
				canonicalName: {
					select: (item) => item.canonicalName,
					matcher: normalizedMatcher(),
				},
			},
		});
	void afterAndAll;

	// Divergence owns exact writer IDs/output types. Merge itself receives only the
	// normalized Candidate[] and has no writer-map generic or variant inspection.
	const declareWriter = defineDivergentWriter<SharedInput>();
	const alphaWriter = declareWriter({
		id: "alpha",
		inference: alphaInference,
		input: ({ data }) => ({ query: data.text }),
	});
	const betaWriter = declareWriter({
		id: "beta",
		inference: betaInference,
		input: ({ data }) => ({ limit: data.count }),
	});
	const divergent = createWorkflowChain({
		id: "types.divergent",
		name: "Divergent normalization",
		input: sharedSchema,
		result: z.any(),
	}).andDivergent({
		id: "writers",
		writers: [alphaWriter, betaWriter],
	});

	// This helper names the normalized variant map without exposing it in andMerge.
	type WriterOutputs<V> = {
		[Entry in Extract<
			V,
			{ writerId: string; output: unknown }
		> as Entry["writerId"]]: Entry["output"];
	};
	type NormalizerMap<V> = {
		[Id in keyof WriterOutputs<V>]: (
			output: WriterOutputs<V>[Id],
		) => readonly Candidate[];
	};
	type ExpectedVariant =
		| { writerId: "alpha"; output: AlphaOutput }
		| { writerId: "beta"; output: BetaOutput };

	const normalizedDivergent = divergent.andThen({
		id: "normalize",
		execute: async ({ data }): Promise<readonly Candidate[]> => {
			type DataIsNotAny = Assert<Not<IsAny<typeof data>>>;
			type ActualVariant = (typeof data.variants)[number];
			type ExactVariant = Assert<Equal<ActualVariant, ExpectedVariant>>;
			const normalizers: NormalizerMap<ActualVariant> = {
				alpha: (output) => [
					{
						itemId: output.alphaId,
						canonicalName: output.label,
						count: output.label.length,
					},
				],
				beta: (output) => [
					{
						itemId: String(output.betaId),
						canonicalName: output.title,
						count: output.title.length,
					},
				],
			};
			return data.variants.flatMap((variant) => {
				switch (variant.writerId) {
					case "alpha":
						return normalizers.alpha(variant.output);
					case "beta":
						return normalizers.beta(variant.output);
				}
			});
		},
	});
	normalizedDivergent.andMerge({
		id: "merge",
		fields: {
			canonicalName: {
				select: (item) => item.canonicalName,
				matcher: normalizedMatcher(),
			},
		},
	});

	type ExpectedNormalizers = NormalizerMap<ExpectedVariant>;
	// @ts-expect-error every declared writer needs a normalizer
	const missingWriter: ExpectedNormalizers = { alpha: () => [] };
	void missingWriter;
	const extraWriter: ExpectedNormalizers = {
		alpha: () => [],
		beta: () => [],
		// @ts-expect-error undeclared writer IDs are rejected
		extra: () => [],
	};
	void extraWriter;
	const swappedWriter: ExpectedNormalizers = {
		// @ts-expect-error alpha's normalizer cannot consume BetaOutput
		alpha: (_output: BetaOutput) => [],
		beta: () => [],
	};
	void swappedWriter;

	// biome-ignore lint/correctness/noConstantCondition: compile-only rejection proofs
	if (false) {
		// @ts-expect-error DivergentResult is not Item[] until explicit normalization
		divergent.andMerge({ id: "reject-unadapted", fields: {} });

		divergent.andThen({
			id: "wrong-writer-key",
			execute: async ({ data }) =>
				data.variants.flatMap((variant) => {
					switch (variant.writerId) {
						case "alpha":
							return [];
						case "beta":
							return [];
						// @ts-expect-error only declared writer IDs are valid
						case "extra":
							return [];
					}
				}),
		});
	}

	candidateChain().andMerge({
		id: "wrong-selector",
		fields: {
			canonicalName: {
				// @ts-expect-error selectors can read only actual Item properties
				select: (item) => item.nonexistent,
				matcher: normalizedMatcher(),
			},
		},
	});

	candidateChain().andMerge({
		id: "missing-compare",
		fields: {
			canonicalName: {
				select: (item) => item.canonicalName,
				// @ts-expect-error a matcher requires a real compare function
				matcher: { [fieldMatcherBrand]: true },
			},
		},
	});
	candidateChain().andMerge({
		id: "asymmetric-matcher",
		fields: {
			// @ts-expect-error matcher left/right inputs must be symmetric
			canonicalName: {
				select: (item) => item.canonicalName,
				matcher: {
					[fieldMatcherBrand]: true,
					compare: (left: string, right: number) => ({
						score: left === String(right) ? 1 : 0,
						threshold: 1,
						passed: left === String(right),
					}),
				},
			},
		},
	});
	candidateChain().andMerge({
		id: "symmetric-control",
		fields: {
			canonicalName: {
				select: (item) => item.canonicalName,
				matcher: {
					[fieldMatcherBrand]: true,
					compare: (left: string, right: string) => ({
						score: left === right ? 1 : 0,
						threshold: 1,
						passed: left === right,
					}),
				},
			},
		},
	});

	candidateChain().andMerge({
		id: "wrong-extractor-value",
		fields: {
			// @ts-expect-error a number selector cannot feed a string extractor
			count: {
				select: (item) => item.count,
				extractor: (value: string) => value.toUpperCase(),
				matcher: normalizedMatcher<string>(),
			},
		},
	});
	candidateChain().andMerge({
		id: "wrong-branded-matcher-value",
		fields: {
			// @ts-expect-error branded string matcher cannot consume a number
			count: {
				select: (item) => item.count,
				matcher: normalizedMatcher<string>(),
			},
		},
	});

	const wrongItemChain = createWorkflowChain({
		id: "types.wrong-item",
		name: "Wrong normalized item",
		input: z.array(candidateSchema),
		result: z.any(),
	}).andThen({
		id: "normalize-wrong",
		execute: async (): Promise<readonly { other: string }[]> => [
			{ other: "wrong" },
		],
	});
	wrongItemChain.andMerge({
		id: "reject-wrong-item",
		fields: {
			canonicalName: {
				// @ts-expect-error Current contains {other}, not Candidate
				select: (item: Candidate) => item.canonicalName,
				matcher: normalizedMatcher(),
			},
		},
	});

	interface CustomOutput {
		groups: readonly (readonly string[])[];
		unmatched: readonly string[];
	}
	const customOutput: OutputMaterializer<Candidate, CustomOutput> = (
		result,
	) => ({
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
	// biome-ignore lint/correctness/noConstantCondition: compile-only XOR proof
	if (false) {
		// @ts-expect-error fields and strategy are mutually exclusive
		candidateChain().andMerge({
			id: "ambiguous",
			fields: {
				canonicalName: {
					select: (item: Candidate) => item.canonicalName,
					matcher: normalizedMatcher(),
				},
			},
			strategy: customStrategy,
		});
	}
	const custom = candidateChain().andMerge({
		id: "custom",
		strategy: customStrategy,
		output: customOutput,
	});
	custom.andThen({
		id: "read-custom",
		execute: async ({ data }) => {
			type Exact = Assert<
				Equal<typeof data, MergeOutput<CustomOutput, Candidate>>
			>;
			const stats: MergeStats = data.merge.stats;
			return data.groups.length + stats.inputCount;
		},
	});
	custom.andThen({
		id: "wrong-next-input",
		// @ts-expect-error next receives extended CustomOutput, not Candidate[]
		execute: async ({ data }: { data: readonly Candidate[] }) => data,
	});

	const inferredCustom = candidateChain().andMerge({
		id: "inferred-custom",
		fields: {
			canonicalName: {
				select: (item) => item.canonicalName,
				matcher: normalizedMatcher(),
			},
		},
		output: async (result) => customOutput(result),
	});
	inferredCustom.andThen({
		id: "read-inferred-custom",
		execute: async ({ data }) => {
			type DataIsNotAny = Assert<Not<IsAny<typeof data>>>;
			type DataIsExact = Assert<
				Equal<typeof data, MergeOutput<CustomOutput, Candidate>>
			>;
			return data.groups.length + (data.merge.comparisons?.length ?? 0);
		},
	});

	candidateChain()
		.andMerge({
			id: "inferred-narrow-object",
			fields: {
				canonicalName: {
					select: (item) => item.canonicalName,
					matcher: exactMatcher<string>(),
				},
			},
			output: customOutput,
		})
		.andThen({
			id: "read-inferred-narrow-object",
			execute: async ({ data }) => {
				type DataIsNotAny = Assert<Not<IsAny<typeof data>>>;
				type DataIsExact = Assert<
					Equal<typeof data, MergeOutput<CustomOutput, Candidate>>
				>;
				return data.groups.length;
			},
		});
	createWorkflowChain({
		id: "types.inferred-narrow-primitive",
		name: "Inferred narrow primitive output",
		input: z.array(z.string()),
		result: z.any(),
	})
		.andMerge({
			id: "inferred-narrow-primitive",
			fields: { value: { matcher: normalizedMatcher<string>() } },
			output: async (result): Promise<CustomOutput> => ({
				groups: result.matched.map((group) => [...group.items]),
				unmatched: result.unmatched.map(({ item }) => item),
			}),
		})
		.andThen({
			id: "read-inferred-narrow-primitive",
			execute: async ({ data }) => {
				type DataIsNotAny = Assert<Not<IsAny<typeof data>>>;
				type DataIsExact = Assert<
					Equal<typeof data, MergeOutput<CustomOutput, string>>
				>;
				return data.unmatched.length;
			},
		});

	// @ts-expect-error merge is reserved for andMerge diagnostics
	const authoredCollision = candidateChain().andMerge({
		id: "authored-collision",
		fields: {
			canonicalName: {
				select: (item) => item.canonicalName,
				matcher: normalizedMatcher(),
			},
		},
		output: () => ({ merge: "author" }),
	});
	authoredCollision.andThen({
		id: "collision-next",
		execute: async ({ data }) => {
			type MergeIsNotAny = Assert<Not<IsAny<typeof data.merge>>>;
			type MergeIsDiagnostics = Assert<
				Equal<typeof data.merge, MergeDiagnostics<Candidate>>
			>;
			return data.merge.stats.inputCount;
		},
	});

	const byIdSchema = z.object({
		components: z.array(
			z.object({ id: z.string(), items: z.array(candidateSchema) }),
		),
	});
	type ByIdOutput = z.infer<typeof byIdSchema>;
	const byKey = outputById<Candidate, ByIdOutput>({
		by: "itemId",
		schema: byIdSchema,
	});
	const bySelector = outputById<Candidate, ByIdOutput>({
		by: (item) => item.canonicalName,
		schema: byIdSchema,
	});
	type ExpectedMaterializer = OutputMaterializer<Candidate, ByIdOutput>;
	type KeyNotAny = Assert<Not<IsAny<typeof byKey>>>;
	type KeyExact = Assert<Equal<typeof byKey, ExpectedMaterializer>>;
	type SelectorExact = Assert<Equal<typeof bySelector, ExpectedMaterializer>>;
	const materialized = candidateChain().andMerge({
		id: "materialized",
		fields: {
			canonicalName: {
				select: (item) => item.canonicalName,
				matcher: normalizedMatcher(),
			},
		},
		output: bySelector,
	});
	materialized.andThen({
		id: "read-materialized",
		execute: async ({ data }) => {
			type Exact = Assert<
				Equal<typeof data, MergeOutput<ByIdOutput, Candidate>>
			>;
			return data.components.length + (data.merge.comparisons?.length ?? 0);
		},
	});
	// @ts-expect-error outputById schemas may not introduce the reserved merge key
	const transformedCollision = outputById<
		Candidate,
		ByIdOutput & { merge: string }
	>({
		by: "itemId",
		schema: byIdSchema.transform((output) => ({ ...output, merge: "author" })),
	});
	void transformedCollision;
	const invalidBy = outputById<Candidate, ByIdOutput>({
		// @ts-expect-error output.by must be a real Item key or string selector
		by: "nonexistent",
		schema: byIdSchema,
	});
	void invalidBy;
	void byKey;

	// biome-ignore lint/correctness/noConstantCondition: compile-only output rejection proof
	if (false) {
		candidateChain().andMerge({
			id: "wrong-materializer-output",
			fields: {
				canonicalName: {
					select: (item) => item.canonicalName,
					matcher: normalizedMatcher(),
				},
			},
			// @ts-expect-error the declared materializer output shape is preserved
			output: (result): ByIdOutput => ({ wrong: true }),
		});
	}

	const inferredOutput = candidateChain().andMerge({
		id: "inferred-output",
		fields: {
			itemId: {
				select: (item) => item.itemId,
				matcher: exactMatcher<string>(),
			},
		},
		output: outputById({ by: "itemId", schema: byIdSchema }),
	});
	inferredOutput.andThen({
		id: "read-inferred-output",
		execute: async ({ data }) => {
			type Exact = Assert<
				Equal<typeof data, MergeOutput<ByIdOutput, Candidate>>
			>;
			return data.components.length;
		},
	});

	const asyncOutput = candidateChain().andMerge({
		id: "async-output",
		fields: {
			canonicalName: {
				select: (item) => item.canonicalName,
				matcher: normalizedMatcher(),
			},
		},
		output: async () => ({ ok: true as const }),
	});
	asyncOutput.andThen({
		id: "read-async-output",
		execute: async ({ data }) => {
			type Exact = Assert<
				Equal<typeof data, MergeOutput<{ ok: true }, Candidate>>
			>;
			return data.ok;
		},
	});
	type AuthoredUnion = { kind: "a"; a: string } | { kind: "b"; b: number };
	function narrowUnionOutput(
		output: MergeOutput<AuthoredUnion, Candidate>,
	): string | number {
		const comparisons: number = output.merge.comparisons?.length ?? 0;
		void comparisons;
		if (output.kind === "a") return output.a;
		return output.b;
	}
	void narrowUnionOutput;

	candidateChain().andMerge({
		id: "primitive-output",
		fields: {
			canonicalName: {
				select: (item) => item.canonicalName,
				matcher: normalizedMatcher(),
			},
		},
		// @ts-expect-error authored output must be a durable non-array object
		output: () => "not an object",
	});
	// @ts-expect-error arrays are not durable diagnostics envelopes
	candidateChain().andMerge({
		id: "array-output",
		fields: {
			canonicalName: {
				select: (item) => item.canonicalName,
				matcher: normalizedMatcher(),
			},
		},
		output: async () => [{ ok: true }],
	});

	candidateChain()
		.andTap({ id: "observe", execute: async () => {} })
		.andMerge({
			id: "after-tap",
			fields: {
				canonicalName: {
					select: (item) => item.canonicalName,
					matcher: normalizedMatcher(),
				},
			},
		});
	candidateChain()
		.andAgent("return candidates", nativeAgent, {
			schema: z.array(candidateSchema),
		})
		.andMerge({
			id: "after-agent",
			fields: {
				canonicalName: {
					select: (item) => item.canonicalName,
					matcher: normalizedMatcher(),
				},
			},
		});
	candidateChain()
		.andWhen({
			id: "conditionally-copy",
			condition: async () => true,
			step: {
				id: "copy",
				execute: async ({ data }) => data,
			},
		})
		.andMerge({
			id: "after-when",
			fields: {
				canonicalName: {
					select: (item) => item.canonicalName,
					matcher: normalizedMatcher(),
				},
			},
		});
	const nativeSubworkflow = nativeCreateWorkflowChain({
		id: "native-subworkflow",
		name: "native-subworkflow",
		input: z.array(candidateSchema),
		result: z.array(candidateSchema),
	}).toWorkflow();
	candidateChain()
		.andWorkflow(nativeSubworkflow)
		.andMerge({
			id: "after-workflow",
			fields: {
				canonicalName: {
					select: (item) => item.canonicalName,
					matcher: normalizedMatcher(),
				},
			},
		});
	candidateChain()
		.andSleep({ id: "sleep", duration: 0 })
		.andSleepUntil({ id: "sleep-until", date: new Date(0) })
		.andGuardrail({ id: "guardrail" })
		.andMerge({
			id: "after-other-native",
			fields: {
				canonicalName: {
					select: (item) => item.canonicalName,
					matcher: normalizedMatcher(),
				},
			},
		});

	interface SequentialCurrent {
		a: number;
	}
	interface SequentialNext {
		b: string;
	}
	createWorkflowChain({
		id: "types.sequential-loop",
		name: "Sequential loop",
		input: z.object({ a: z.number() }),
		result: z.any(),
	}).andDoUntil<SequentialNext>({
		id: "loop",
		steps: [
			{
				id: "first",
				execute: async ({ data }) => {
					type DataIsExact = Assert<
						Equal<typeof data, SequentialCurrent | SequentialNext>
					>;
					if ("a" in data) return { b: String(data.a) };
					return data;
				},
			},
			{
				id: "second",
				execute: async ({ data }) => {
					type DataIsNotAny = Assert<Not<IsAny<typeof data>>>;
					type DataIsNext = Assert<Equal<typeof data, SequentialNext>>;
					return { b: `second:${data.b}` };
				},
			},
			{
				id: "wrong-third-input",
				execute: async ({ data }) => {
					// @ts-expect-error the previous step's Next has no initial a property
					return { b: String(data.a) };
				},
			},
		],
		condition: ({ data }) => data.b.includes("second"),
	});
	createWorkflowChain({
		id: "types.single-loop-iterations",
		name: "Single-step iteration input",
		input: z.object({ a: z.number() }),
		result: z.any(),
	}).andDoUntil<SequentialNext>({
		id: "loop",
		step: {
			id: "iterate",
			execute: async ({ data }) => {
				type DataIsExact = Assert<
					Equal<typeof data, SequentialCurrent | SequentialNext>
				>;
				if ("a" in data) return { b: String(data.a) };
				return { b: `${data.b}!` };
			},
		},
		condition: ({ data }) => data.b.endsWith("!"),
	});

	// Another pattern: critic-loop Current flows into callbacks and its exact result
	// flows onward; an explicit array-producing step can then merge that state.
	interface LoopState {
		items: readonly Candidate[];
	}
	const loopConfig = {
		id: "loop",
		writer: {
			inference: loopWriter,
			input: ({ data }) => data,
			apply: ({ output }) => ({ items: output.items }),
		},
		critic: {
			inference: loopCritic,
			input: ({ state }) => ({ items: state.items }),
			apply: ({ state }) => state,
			isComplete: ({ output }) => output.approved,
		},
		stopAfterCritic: () => null,
		stopAfterWriter: () => null,
		finalize: ({ state }) => state,
	} satisfies CriticLoopConfig<
		LoopState,
		WriterOutput,
		CriticOutput,
		unknown,
		SharedInput
	>;
	void loopConfig;

	const afterCritic = createWorkflowChain({
		id: "types.after-critic",
		name: "Critic result propagation",
		input: sharedSchema,
		result: z.any(),
	})
		.andCriticLoop<
			LoopState,
			WriterOutput,
			unknown,
			unknown,
			SharedInput,
			typeof loopWriter
		>({
			id: "loop",
			writer: {
				inference: loopWriter,
				input: ({ data }) => {
					type DataIsNotAny = Assert<Not<IsAny<typeof data>>>;
					const current: SharedInput = data;
					return current;
				},
				apply: ({ output }) => ({ items: output.items }),
			},
			finalize: ({ state }): LoopState => state,
		})
		.andThen({
			id: "read-critic",
			execute: async ({ data }) => {
				type Exact = Assert<
					Equal<
						typeof data,
						CriticLoopResult<LoopState, WriterOutput, unknown, unknown>
					>
				>;
				return data.state.items;
			},
		})
		.andMerge({
			id: "merge-loop-items",
			fields: {
				canonicalName: {
					select: (item) => item.canonicalName,
					matcher: normalizedMatcher(),
				},
			},
		});
	void afterCritic;

	const honestInitialContext = buildCriticLoop<
		LoopState,
		WriterOutput,
		unknown,
		unknown,
		SharedInput,
		SharedInput,
		typeof loopWriter
	>({
		id: "honest-initial",
		writer: {
			inference: loopWriter,
			input: ({ data, state, currentStep }) => {
				// @ts-expect-error initial writer input has no state yet
				state.items;
				// @ts-expect-error initial writer input has no currentStep yet
				currentStep.stage;
				return data;
			},
			apply: ({ output }) => ({ items: output.items }),
		},
		createState: ({ state, currentStep, writerOutput }) => {
			// @ts-expect-error createState receives no prior state
			state.items;
			const stage: "initial" = currentStep.stage;
			void stage;
			return { items: writerOutput.items };
		},
		finalize: ({ state }) => state,
	});
	void honestInitialContext;

	createWorkflowChain({
		id: "types.critic-writer-input",
		name: "Typed revision writer input",
		input: sharedSchema,
		result: z.any(),
	}).andCriticLoop({
		id: "loop",
		writer: {
			inference: loopWriter,
			input: ({ data }) => data,
			apply: ({ output }) => ({ items: output.items }),
			revisionOverrides: () => ({
				prompt: (input) => {
					const actual: string = input.text;
					// @ts-expect-error revisionOverrides uses the actual WriterInput
					return input.definitelyMissing ?? actual;
				},
			}),
		},
		finalize: ({ state }) => state,
	});

	createWorkflowChain({
		id: "types.wrong-critic-mapper",
		name: "Wrong critic mapper",
		input: sharedSchema,
		result: z.any(),
	}).andCriticLoop({
		id: "loop",
		writer: {
			inference: loopWriter,
			// @ts-expect-error writer.input must return the actual SharedInput
			input: () => ({ wrong: true }),
			apply: ({ output }) => ({ items: output.items }),
		},
		finalize: ({ state }) => state,
	});
	createWorkflowChain({
		id: "types.narrow-revision",
		name: "Narrow revision prompt",
		input: sharedSchema,
		result: z.any(),
	}).andCriticLoop({
		id: "loop",
		writer: {
			inference: loopWriter,
			input: ({ data }) => data,
			apply: ({ output }) => ({ items: output.items }),
			// @ts-expect-error a revision prompt must accept the full SharedInput
			revisionOverrides: () => ({
				prompt: (input: { text: "only-this-literal" }) => input.text,
			}),
		},
		finalize: ({ state }) => state,
	});
	const wrongReusableCritic: CriticLoopConfig<
		LoopState,
		WriterOutput,
		unknown,
		unknown,
		SharedInput
	> = {
		id: "wrong-reusable-critic",
		writer: {
			inference: loopWriter,
			input: () => ({ wrong: true }),
			apply: ({ output }) => ({ items: output.items }),
		},
		finalize: ({ state }) => state,
	};
	createWorkflowChain({
		id: "types.reject-erased-critic-mapper",
		name: "Reject erased critic mapper",
		input: sharedSchema,
		result: z.any(),
		// @ts-expect-error broad reusable annotations cannot hide the mapper result
	}).andCriticLoop(wrongReusableCritic);
	const validReusableCritic = {
		id: "valid-reusable-critic",
		writer: {
			inference: loopWriter,
			input: ({ data }) => data,
			apply: ({ output }: { output: WriterOutput }) => ({
				items: output.items,
			}),
		},
		finalize: ({ state }: { state: LoopState }) => state,
	} satisfies CriticLoopConfig<
		LoopState,
		WriterOutput,
		unknown,
		unknown,
		SharedInput
	>;
	createWorkflowChain({
		id: "types.valid-reusable-critic",
		name: "Valid reusable critic",
		input: sharedSchema,
		result: z.any(),
	}).andCriticLoop(validReusableCritic);

	// Bare FieldMatcher support & clustering policy in andMerge
	const bareMatcherMerge = candidateChain().andMerge({
		id: "bare-matcher",
		clustering: "complete",
		fields: {
			composite: features<Candidate>({
				name: by((item) => item.canonicalName, normalizedMatcher()),
			}),
			anyVal: exactMatcher(),
		},
	});
	void bareMatcherMerge;

	candidateChain().andMerge({
		id: "bare-matcher-wrong",
		fields: {
			// @ts-expect-error bare string matcher cannot match Candidate directly
			bad: normalizedMatcher<string>(),
		},
	});

	// andMerge with items selector on non-array Current (DivergentResult)
	const itemsMerge = divergent.andMerge({
		id: "converge-items",
		items: ({ data }) =>
			data.variants.map((variant) => ({
				itemId: variant.writerId as string,
				canonicalName:
					variant.writerId === "alpha"
						? variant.output.label
						: variant.output.title,
				count: 1,
			})),
		clustering: { mode: "bounded", maxSize: 2 },
		fields: {
			canonicalName: {
				select: (item) => {
					type ItemExact = Assert<Equal<typeof item, Readonly<Candidate>>>;
					return item.canonicalName;
				},
				matcher: normalizedMatcher(),
			},
		},
		output: (result) => ({
			labels: result.matched.flatMap((g) =>
				g.items.map((i) => i.canonicalName),
			),
		}),
	});
	itemsMerge.andThen({
		id: "read-items-merge",
		execute: ({ data, steps }) => {
			type LabelsExact = Assert<Equal<typeof data.labels, string[]>>;
			type StepLabelsExact = Assert<
				Equal<(typeof steps)["converge-items"]["labels"], string[]>
			>;
			return data.labels;
		},
	});

	// Track B initialOutput + finalize -> TFinal + exit.outcome
	const trackBLoop = createWorkflowChain({
		id: "types.track-b",
		name: "Track B types",
		input: sharedSchema,
		result: z.any(),
	}).andCriticLoop({
		id: "review",
		maxIterations: 2,
		initialOutput: ({ data }) => ({
			items: [{ itemId: "1", canonicalName: data.text, count: data.count }],
		}),
		createState: ({ writerOutput }) => ({ items: writerOutput.items }),
		writer: {
			inference: loopWriter,
			input: ({ data }) => data,
			apply: ({ output }) => ({ items: output.items }),
		},
		critic: {
			inference: loopCritic,
			input: ({ state }) => ({ items: state.items }),
			isComplete: ({ output }) => output.approved,
		},
		finalize: ({ state, exit }) => ({
			count: state.items.length,
			outcome: exit.outcome,
		}),
	});
	trackBLoop.andThen({
		id: "read-track-b",
		execute: ({ data, steps }) => {
			type FinalStateExact = Assert<
				Equal<
					typeof data.state,
					{
						count: number;
						outcome:
							| "approved"
							| "writer_only"
							| "stalled"
							| "exhausted"
							| "stopped";
					}
				>
			>;
			type StepFinalExact = Assert<
				Equal<(typeof steps)["review"]["state"], typeof data.state>
			>;
			return data.state.count;
		},
	});
}
