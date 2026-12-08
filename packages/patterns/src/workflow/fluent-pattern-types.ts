import type { z } from "zod";
import type {
	CriticInferenceInput,
	CriticLoopConfig,
	CriticLoopHistoryEvent,
	CriticLoopResult,
	CriticWriterDefinition,
	DefaultCriticLoopState,
	DefaultCriticStopReason,
	ValidateCriticWriterInput,
} from "../critic-loop";
import type {
	DivergentConfig,
	DivergentResult,
	DivergentVariants,
} from "../divergent";
import type { InferenceDefinition } from "../inference/index";
import type {
	AndMergeInputConfig,
	MergeConfigInput,
	MergeConfigValidation,
	MergeCurrent,
	MergeItem,
	MergeOutputRequirement,
	MergeOutputValidation,
	MergeResolvedOutput,
} from "../merge";
import type { CollectItemResult } from "../step";
import type {
	AnyFunctionStep,
	AppendStep,
	DivergentWriters,
	ForEachConfig,
	ForEachExtras,
	FunctionStep,
	MapEntry,
	MapResult,
	NativeChain,
	ParallelConfig,
	ResolvedMergeItem,
	StepContext,
	StepExtras,
	StepMetadata,
	StepOutput,
	UniformLoopConfig,
	WithData,
} from "./chain-types";
import type { TypedWorkflowChain } from "./fluent-chain-types";

export type WorkflowPatternMethods<
	InitialInput,
	Current,
	InputSchema extends z.ZodTypeAny,
	ResultSchema extends z.ZodTypeAny,
	SuspendSchema extends z.ZodTypeAny,
	ResumeSchema extends z.ZodTypeAny,
	Steps extends Record<string, unknown> = Record<never, never>,
> = {
	andMap<
		Map extends Record<
			string,
			MapEntry<
				StepContext<
					InputSchema,
					ResultSchema,
					SuspendSchema,
					ResumeSchema,
					Current,
					InitialInput,
					Steps
				>
			>
		>,
		const Id extends string = string,
	>(
		config: StepMetadata<Id> & {
			map: Map;
			inputSchema?: z.ZodTypeAny;
			outputSchema?: z.ZodTypeAny;
		},
	): TypedWorkflowChain<
		InitialInput,
		MapResult<Map>,
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema,
		AppendStep<Steps, Id, MapResult<Map>>
	>;
	andGuardrail(
		config: Parameters<
			NativeChain<
				InputSchema,
				ResultSchema,
				SuspendSchema,
				ResumeSchema,
				Current
			>["andGuardrail"]
		>[0],
	): TypedWorkflowChain<
		InitialInput,
		Current,
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema,
		Steps
	>;
	andSleep(
		config: Parameters<
			NativeChain<
				InputSchema,
				ResultSchema,
				SuspendSchema,
				ResumeSchema,
				Current
			>["andSleep"]
		>[0],
	): TypedWorkflowChain<
		InitialInput,
		Current,
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema,
		Steps
	>;
	andSleepUntil(
		config: Parameters<
			NativeChain<
				InputSchema,
				ResultSchema,
				SuspendSchema,
				ResumeSchema,
				Current
			>["andSleepUntil"]
		>[0],
	): TypedWorkflowChain<
		InitialInput,
		Current,
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema,
		Steps
	>;
	andForEach<Item, Next, MapData = Item, const Id extends string = string>(
		config: ForEachConfig<
			InputSchema,
			ResultSchema,
			SuspendSchema,
			ResumeSchema,
			Current,
			Item,
			Next,
			MapData,
			InitialInput,
			Steps,
			Id
		> &
			ForEachExtras<Item> & { containment: "collect" },
	): TypedWorkflowChain<
		InitialInput,
		Array<CollectItemResult<Next>>,
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema,
		AppendStep<Steps, Id, Array<CollectItemResult<Next>>>
	>;
	andForEach<Item, Next, MapData = Item, const Id extends string = string>(
		config: ForEachConfig<
			InputSchema,
			ResultSchema,
			SuspendSchema,
			ResumeSchema,
			Current,
			Item,
			Next,
			MapData,
			InitialInput,
			Steps,
			Id
		> &
			ForEachExtras<Item> & { containment?: "fail" },
	): TypedWorkflowChain<
		InitialInput,
		Next[],
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema,
		AppendStep<Steps, Id, Next[]>
	>;
	andAll<
		const ParallelSteps extends readonly AnyFunctionStep[],
		const Id extends string = string,
	>(
		config: ParallelConfig<ParallelSteps> & { id: Id },
	): TypedWorkflowChain<
		InitialInput,
		{ [Index in keyof ParallelSteps]: StepOutput<ParallelSteps[Index]> },
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema,
		AppendStep<
			Steps,
			Id,
			{ [Index in keyof ParallelSteps]: StepOutput<ParallelSteps[Index]> }
		>
	>;
	andRace<
		const ParallelSteps extends readonly AnyFunctionStep[],
		const Id extends string = string,
	>(
		config: ParallelConfig<ParallelSteps> & { id: Id },
	): TypedWorkflowChain<
		InitialInput,
		StepOutput<ParallelSteps[number]>,
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema,
		AppendStep<Steps, Id, StepOutput<ParallelSteps[number]>>
	>;
	andBranch<Next, const Id extends string = string>(
		config: StepMetadata<Id> & {
			branches: ReadonlyArray<{
				condition: (
					context: StepContext<
						InputSchema,
						ResultSchema,
						SuspendSchema,
						ResumeSchema,
						Current,
						InitialInput,
						Steps
					>,
				) => boolean | Promise<boolean>;
				step: FunctionStep<
					WithData<
						StepContext<
							InputSchema,
							ResultSchema,
							SuspendSchema,
							ResumeSchema,
							Current,
							InitialInput,
							Steps
						>,
						Current
					>,
					Next
				>;
			}>;
		},
	): TypedWorkflowChain<
		InitialInput,
		Array<Next | undefined>,
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema,
		AppendStep<Steps, Id, Array<Next | undefined>>
	>;
	andDivergent<
		const Writers extends DivergentWriters<Current>,
		const Id extends string = string,
		TSharedInput = never,
	>(
		config: DivergentConfig<Current, Writers, TSharedInput> & { id: Id },
	): TypedWorkflowChain<
		InitialInput,
		DivergentResult<Current, DivergentVariants<Writers>>,
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema,
		AppendStep<Steps, Id, DivergentResult<Current, DivergentVariants<Writers>>>
	>;
	/** Canonical decision: one inferred Config drives correlated fields and the
	 * resolved custom/default output. Output-only explicit generics are not a
	 * compatibility surface. */
	andMerge<
		Item,
		const Config extends [Current] extends [readonly unknown[]]
			? MergeConfigInput<MergeItem<Current>, OutputValue>
			: {
					id: string;
					items: (
						context: StepContext<
							InputSchema,
							ResultSchema,
							SuspendSchema,
							ResumeSchema,
							Current,
							InitialInput,
							Steps
						>,
					) => readonly Item[] | Promise<readonly Item[]>;
				},
		OutputValue extends object = MergeResolvedOutput<
			Config,
			ResolvedMergeItem<Current, Item>
		>,
	>(
		config: Config &
			AndMergeInputConfig<
				Current,
				Item,
				OutputValue,
				StepContext<
					InputSchema,
					ResultSchema,
					SuspendSchema,
					ResumeSchema,
					Current,
					InitialInput,
					Steps
				>
			> &
			MergeConfigValidation<
				ResolvedMergeItem<Current, NoInfer<Item>>,
				NoInfer<Config>,
				OutputValue
			> &
			MergeOutputRequirement<
				ResolvedMergeItem<Current, NoInfer<Item>>,
				OutputValue
			>,
		..._outputValidation: MergeOutputValidation<NoInfer<OutputValue>>
	): TypedWorkflowChain<
		InitialInput,
		MergeCurrent<readonly ResolvedMergeItem<Current, Item>[], OutputValue>,
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema,
		AppendStep<
			Steps,
			Config extends { id: infer Id extends string } ? Id : string,
			MergeCurrent<readonly ResolvedMergeItem<Current, Item>[], OutputValue>
		>
	>;
	/** Use full inference or fully concrete type arguments. Partial forms that
	 * erase the actual writer input are intentionally unsupported. */
	andCriticLoop<
		TState,
		W,
		C = never,
		D = DefaultCriticStopReason,
		TWriterInput = object,
		TDefinition = unknown,
		// biome-ignore lint/suspicious/noExplicitAny: contravariant critic input inference
		TCriticInput = any,
		const Id extends string = string,
		TFinal = TState,
	>(
		config: CriticLoopConfig<
			TState,
			W,
			C,
			D,
			Current,
			TWriterInput,
			TCriticInput,
			TFinal
		> & {
			id: Id;
			writer: {
				inference: InferenceDefinition<TWriterInput, W>;
				apply: (context: {
					data: Current;
					state: NoInfer<TState>;
					history: CriticLoopHistoryEvent<W, C>[];
					currentStep: CriticLoopHistoryEvent<W, C>;
					output: W;
				}) => TState | Promise<TState>;
			};
		},
		..._inputValidation: ValidateCriticWriterInput<NoInfer<TWriterInput>>
	): TypedWorkflowChain<
		InitialInput,
		CriticLoopResult<TState, W, C, D, TFinal>,
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema,
		AppendStep<Steps, Id, CriticLoopResult<TState, W, C, D, TFinal>>
	>;
	andCriticLoop<
		W,
		C = never,
		D = DefaultCriticStopReason,
		TWriterInput = object,
		TDefinition = unknown,
		// biome-ignore lint/suspicious/noExplicitAny: contravariant critic input inference
		TCriticInput = any,
		const Id extends string = string,
		TFinal = DefaultCriticLoopState<W, C>,
	>(
		config: CriticLoopConfig<
			DefaultCriticLoopState<W, C>,
			W,
			C,
			D,
			Current,
			TWriterInput,
			TCriticInput,
			TFinal
		> & {
			id: Id;
			createState?: never;
			writer: {
				inference: CriticWriterDefinition<TDefinition, TWriterInput, W>;
				apply?: never;
			};
		},
		..._inputValidation: ValidateCriticWriterInput<
			CriticInferenceInput<NoInfer<TDefinition>>
		>
	): TypedWorkflowChain<
		InitialInput,
		CriticLoopResult<DefaultCriticLoopState<W, C>, W, C, D, TFinal>,
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema,
		AppendStep<
			Steps,
			Id,
			CriticLoopResult<DefaultCriticLoopState<W, C>, W, C, D, TFinal>
		>
	>;
	andDoWhile<Next = Current, const Id extends string = string>(
		config: UniformLoopConfig<
			InputSchema,
			ResultSchema,
			SuspendSchema,
			ResumeSchema,
			Current,
			Next
		> &
			StepExtras & { id: Id },
	): TypedWorkflowChain<
		InitialInput,
		Next,
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema,
		AppendStep<Steps, Id, Next>
	>;
	andDoUntil<Next = Current, const Id extends string = string>(
		config: UniformLoopConfig<
			InputSchema,
			ResultSchema,
			SuspendSchema,
			ResumeSchema,
			Current,
			Next
		> &
			StepExtras & { id: Id },
	): TypedWorkflowChain<
		InitialInput,
		Next,
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema,
		AppendStep<Steps, Id, Next>
	>;
};
