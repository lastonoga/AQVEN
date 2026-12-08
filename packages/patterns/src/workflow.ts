import { type ConcurrencyPolicy, currentScope, withScope } from "@aqven/core";
import type { MergeResult } from "@aqven/matching";
import {
	Agent as VoltAgent,
	type Workflow,
	type WorkflowConfig,
	WorkflowRegistry,
	createSuspendController,
	andAgent as voltAndAgent,
	andForEach as voltAndForEach,
	andGuardrail as voltAndGuardrail,
	andMap as voltAndMap,
	andTap as voltAndTap,
	andThen as voltAndThen,
	createWorkflowChain as voltCreateWorkflowChain,
} from "@voltagent/core";
import type { Output as AiOutput } from "ai";
import { z } from "zod";
import { isWithCompleteness } from "./allowed";
import {
	type CriticInferenceInput,
	type CriticLoopConfig,
	type CriticLoopResult,
	type CriticWriterDefinition,
	type DefaultCriticLoopState,
	type DefaultCriticStopReason,
	type ValidateCriticWriterInput,
	buildCriticLoop,
} from "./critic-loop";
import type { DefinedWorkflow, WorkflowResources } from "./define-workflow";
import {
	type DivergentConfig,
	type DivergentResult,
	type DivergentVariants,
	type WriterTuple,
	buildDivergent,
} from "./divergent";
import {
	type InferenceDefinition,
	type PlatformAgentConfig,
	defineInference,
} from "./inference";
import {
	type AndMergeConfig,
	type AndMergeConfigFor,
	type AndMergeInputConfig,
	type MergeConfigInput,
	type MergeConfigValidation,
	type MergeCurrent,
	type MergeItem,
	type MergeItemFrom,
	type MergeOutputRequirement,
	type MergeOutputValidation,
	type MergeResolvedOutput,
	type MergeRuntimeResources,
	buildMerge,
} from "./merge";
import {
	type CollectItemResult,
	PULL_GATED_SYMBOL,
	createPullBackpressureGate,
	createStepSuspendController,
	isWorkflowControlSignal,
	journaled,
	resolveForEachConcurrency,
} from "./step";

/**
 * Instrumented createWorkflowChain: same VoltAgent syntax, platform
 * journaling built in. This is the recommended entry point for custom
 * probes — write native VoltAgent configs, get steps journaled (rows in
 * `steps`), ALS scope per step/item, policy-resolved concurrency and
 * optional per-item error containment for free.
 *
 * Platform extras accepted per step (passed through to the graph):
 * - pattern: semantic tag for the UI graph ("diverge", "converge", "judge"…)
 * - andForEach: itemKey(item, index), containment: "collect" | "fail",
 *   concurrency: number | policy name (resolved from the run policy)
 */

interface StepExtras {
	pattern?: string;
	/** Private per-child scope key used by composite patterns. */
	scopeItemKey?: string;
	/** Optional step_type override for journaled rows (e.g. "initial-adapt"). */
	stepType?: string;
}

type NativeInitialChain<
	InputSchema extends z.ZodTypeAny,
	ResultSchema extends z.ZodTypeAny,
	SuspendSchema extends z.ZodTypeAny,
	ResumeSchema extends z.ZodTypeAny,
> = ReturnType<
	typeof voltCreateWorkflowChain<
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema
	>
>;

/** VoltAgent does not export WorkflowChain. Its single-generic andDoUntil is a
 * native, type-level rebase to an arbitrary actual Current without redeclaring
 * the framework's private class or dropping any other native methods. */
declare function nativeChainAt<
	InputSchema extends z.ZodTypeAny,
	ResultSchema extends z.ZodTypeAny,
	SuspendSchema extends z.ZodTypeAny,
	ResumeSchema extends z.ZodTypeAny,
	Current,
>(
	native: NativeInitialChain<
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema
	>,
): ReturnType<typeof native.andDoUntil<Current>>;

type NativeChain<
	InputSchema extends z.ZodTypeAny,
	ResultSchema extends z.ZodTypeAny,
	SuspendSchema extends z.ZodTypeAny,
	ResumeSchema extends z.ZodTypeAny,
	Current,
> = ReturnType<
	typeof nativeChainAt<
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema,
		Current
	>
>;

type BaseStepContext<
	InputSchema extends z.ZodTypeAny,
	ResultSchema extends z.ZodTypeAny,
	SuspendSchema extends z.ZodTypeAny,
	ResumeSchema extends z.ZodTypeAny,
	Current,
> = Parameters<
	Parameters<
		NativeChain<
			InputSchema,
			ResultSchema,
			SuspendSchema,
			ResumeSchema,
			Current
		>["andThen"]
	>[0]["execute"]
>[0];

type StepContext<
	InputSchema extends z.ZodTypeAny,
	ResultSchema extends z.ZodTypeAny,
	SuspendSchema extends z.ZodTypeAny,
	ResumeSchema extends z.ZodTypeAny,
	Current,
	InitialInput = z.infer<InputSchema>,
	Steps extends Record<string, unknown> = Record<never, never>,
> = BaseStepContext<
	InputSchema,
	ResultSchema,
	SuspendSchema,
	ResumeSchema,
	Current
> & {
	/** Original typed input passed to the workflow (works across durable replay). */
	initialInput: InitialInput;
	/** Typed outputs of earlier steps in this chain, keyed by step `id`. */
	steps: Readonly<Steps>;
	/** Emit a structured event into the current run journal. */
	emit: (type: string, payload: unknown) => Promise<void>;
};

type WithData<Context, Data> = Omit<Context, "data"> & { data: Data };

type StepMetadata<Id extends string = string> = {
	id: Id;
	name?: string;
	purpose?: string;
	retries?: number;
};

type FunctionStep<Context, Next> = Omit<
	StepMetadata,
	"id" | "name" | "purpose"
> & {
	id?: string;
	name?: string | null;
	purpose?: string | null;
	type?: string;
	execute: (context: Context) => Next | Promise<Next>;
	inputSchema?: z.ZodTypeAny;
	outputSchema?: z.ZodTypeAny;
	suspendSchema?: z.ZodTypeAny;
	resumeSchema?: z.ZodTypeAny;
};

type ThenConfig<
	InputSchema extends z.ZodTypeAny,
	ResultSchema extends z.ZodTypeAny,
	SuspendSchema extends z.ZodTypeAny,
	ResumeSchema extends z.ZodTypeAny,
	Current,
	Next,
	InitialInput = z.infer<InputSchema>,
	Steps extends Record<string, unknown> = Record<never, never>,
	Id extends string = string,
> = StepMetadata<Id> &
	StepExtras & {
		execute: (
			context: StepContext<
				InputSchema,
				ResultSchema,
				SuspendSchema,
				ResumeSchema,
				Current,
				InitialInput,
				Steps
			>,
		) => Next | Promise<Next>;
		inputSchema?: never;
		outputSchema?: never;
		suspendSchema?: z.ZodTypeAny;
		resumeSchema?: z.ZodTypeAny;
	};

type ForEachConfig<
	InputSchema extends z.ZodTypeAny,
	ResultSchema extends z.ZodTypeAny,
	SuspendSchema extends z.ZodTypeAny,
	ResumeSchema extends z.ZodTypeAny,
	Current,
	Item,
	Next,
	MapData,
	InitialInput = z.infer<InputSchema>,
	Steps extends Record<string, unknown> = Record<never, never>,
	Id extends string = string,
> = StepMetadata<Id> & {
	items?: (
		context: StepContext<
			InputSchema,
			ResultSchema,
			SuspendSchema,
			ResumeSchema,
			Current,
			InitialInput,
			Steps
		>,
	) => Item[] | Promise<Item[]>;
	map?: (
		context: StepContext<
			InputSchema,
			ResultSchema,
			SuspendSchema,
			ResumeSchema,
			Current,
			InitialInput,
			Steps
		>,
		item: Item,
		index: number,
	) => MapData | Promise<MapData>;
} & (
		| {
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
						MapData
					>,
					Next
				>;
				workflow?: never;
		  }
		| {
				workflow:
					| (Workflow<
							InputSchema,
							z.ZodType<Next>,
							SuspendSchema,
							ResumeSchema
					  > & {
							run: (input: MapData) => unknown;
					  })
					| DefinedWorkflow<never, z.ZodType<MapData>, z.ZodType<Next>>;
				step?: never;
		  }
	);

type AnyFunctionStep = {
	id?: string;
	name?: string | null;
	purpose?: string | null;
	type?: string;
	execute: (context: never) => unknown;
};
type StepOutput<Step> = Step extends {
	execute: (context: never) => infer Output;
}
	? Awaited<Output>
	: never;
/** Iteration one supplies Current; later iterations supply Next. Therefore the
 * single/first step accepts Current | Next, and subsequent steps accept Next. */
type UniformLoopConfig<
	InputSchema extends z.ZodTypeAny,
	ResultSchema extends z.ZodTypeAny,
	SuspendSchema extends z.ZodTypeAny,
	ResumeSchema extends z.ZodTypeAny,
	Current,
	Next,
> = StepMetadata & {
	condition: (
		context: WithData<
			StepContext<
				InputSchema,
				ResultSchema,
				SuspendSchema,
				ResumeSchema,
				Current
			>,
			Next
		>,
	) => boolean | Promise<boolean>;
} & (
		| {
				step: FunctionStep<
					WithData<
						StepContext<
							InputSchema,
							ResultSchema,
							SuspendSchema,
							ResumeSchema,
							Current
						>,
						Current | Next
					>,
					Next
				>;
				steps?: never;
		  }
		| {
				steps: readonly [
					FunctionStep<
						WithData<
							StepContext<
								InputSchema,
								ResultSchema,
								SuspendSchema,
								ResumeSchema,
								Current
							>,
							Current | Next
						>,
						Next
					>,
					...FunctionStep<
						WithData<
							StepContext<
								InputSchema,
								ResultSchema,
								SuspendSchema,
								ResumeSchema,
								Current
							>,
							Next
						>,
						Next
					>[],
				];
				step?: never;
		  }
	);

type ParallelConfig<Steps extends readonly AnyFunctionStep[]> = StepMetadata & {
	steps: Steps;
};

type AgentSchema = z.ZodTypeAny | AiOutput.Output<unknown, unknown>;
type AgentOutput<Schema> = Schema extends z.ZodTypeAny
	? z.infer<Schema>
	: Schema extends AiOutput.Output<infer Output, unknown, unknown>
		? Output
		: never;
type AgentTask<
	InputSchema extends z.ZodTypeAny,
	ResultSchema extends z.ZodTypeAny,
	SuspendSchema extends z.ZodTypeAny,
	ResumeSchema extends z.ZodTypeAny,
	Current,
> = Parameters<
	NativeChain<
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema,
		Current
	>["andAgent"]
>[0];
type AgentConfig<
	InputSchema extends z.ZodTypeAny,
	ResultSchema extends z.ZodTypeAny,
	SuspendSchema extends z.ZodTypeAny,
	ResumeSchema extends z.ZodTypeAny,
	Current,
> = Parameters<
	NativeChain<
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema,
		Current
	>["andAgent"]
>[2];

type MapEntry<Context> =
	| { source: "value"; value: unknown }
	| { source: "data" | "input"; path?: string }
	| { source: "step"; stepId: string; path?: string }
	| { source: "context"; key: string; path?: string }
	| { source: "fn"; fn: (context: Context) => unknown };
type MapResult<Map> = {
	[Key in keyof Map]: Map[Key] extends { source: "value"; value: infer Value }
		? Value
		: Map[Key] extends { source: "fn"; fn: (context: never) => infer Result }
			? Awaited<Result>
			: unknown;
};

type ResolvedMergeItem<Current, Item> = [Current] extends [readonly unknown[]]
	? MergeItem<Current>
	: Item;

type DivergentWriters<Current> = WriterTuple<Current>;
type AppendStep<
	Steps extends Record<string, unknown>,
	Id extends string,
	Output,
> = string extends Id ? Steps : Steps & Record<Id, Output>;
type CustomChainMethod =
	| "andThen"
	| "andAgent"
	| "andWhen"
	| "andTap"
	| "andWorkflow"
	| "andMap"
	| "andGuardrail"
	| "andSleep"
	| "andSleepUntil"
	| "andForEach"
	| "andAll"
	| "andBranch"
	| "andRace"
	| "andDivergent"
	| "andMerge"
	| "andCriticLoop"
	| "andDoWhile"
	| "andDoUntil";

export interface SubWorkflowOptions<SubDeps = Record<string, unknown>> {
	deps?: Partial<SubDeps>;
	config?: Record<string, unknown>;
	resources?: WorkflowResources;
	agent?: (config: PlatformAgentConfig) => VoltAgent;
}

type AndAgentObjectBase<
	InputSchema extends z.ZodTypeAny,
	ResultSchema extends z.ZodTypeAny,
	SuspendSchema extends z.ZodTypeAny,
	ResumeSchema extends z.ZodTypeAny,
	Current,
	InitialInput,
	Steps extends Record<string, unknown>,
	Id extends string,
> = StepMetadata<Id> & StepExtras;

export type TypedWorkflowChain<
	InitialInput,
	Current,
	InputSchema extends z.ZodTypeAny,
	ResultSchema extends z.ZodTypeAny,
	SuspendSchema extends z.ZodTypeAny,
	ResumeSchema extends z.ZodTypeAny,
	Steps extends Record<string, unknown> = Record<never, never>,
> = Omit<
	NativeChain<InputSchema, ResultSchema, SuspendSchema, ResumeSchema, Current>,
	CustomChainMethod
> & {
	andThen<Next, const Id extends string = string>(
		config: ThenConfig<
			InputSchema,
			ResultSchema,
			SuspendSchema,
			ResumeSchema,
			Current,
			Next,
			InitialInput,
			Steps,
			Id
		>,
	): TypedWorkflowChain<
		InitialInput,
		Next,
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema,
		AppendStep<Steps, Id, Next>
	>;
	andAgent<InferIn, InferOut, const Id extends string = string>(
		config: AndAgentObjectBase<
			InputSchema,
			ResultSchema,
			SuspendSchema,
			ResumeSchema,
			Current,
			InitialInput,
			Steps,
			Id
		> & {
			inference: InferenceDefinition<InferIn, InferOut>;
			input?: never;
			map?: never;
		},
		..._check: [Current] extends [InferIn] ? [] : [never]
	): TypedWorkflowChain<
		InitialInput,
		InferOut,
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema,
		AppendStep<Steps, Id, InferOut>
	>;
	andAgent<InferIn, InferOut, const Id extends string = string>(
		config: AndAgentObjectBase<
			InputSchema,
			ResultSchema,
			SuspendSchema,
			ResumeSchema,
			Current,
			InitialInput,
			Steps,
			Id
		> & {
			inference: InferenceDefinition<InferIn, InferOut>;
			input: (
				context: StepContext<
					InputSchema,
					ResultSchema,
					SuspendSchema,
					ResumeSchema,
					Current,
					InitialInput,
					Steps
				>,
			) => NoInfer<InferIn> | Promise<NoInfer<InferIn>>;
			map?: never;
		},
	): TypedWorkflowChain<
		InitialInput,
		InferOut,
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema,
		AppendStep<Steps, Id, InferOut>
	>;
	andAgent<InferIn, InferOut, Next, const Id extends string = string>(
		config: AndAgentObjectBase<
			InputSchema,
			ResultSchema,
			SuspendSchema,
			ResumeSchema,
			Current,
			InitialInput,
			Steps,
			Id
		> & {
			inference: InferenceDefinition<InferIn, InferOut>;
			input?: never;
			map: (
				output: InferOut,
				context: StepContext<
					InputSchema,
					ResultSchema,
					SuspendSchema,
					ResumeSchema,
					Current,
					InitialInput,
					Steps
				>,
			) => Next | Promise<Next>;
		},
		..._check: [Current] extends [InferIn] ? [] : [never]
	): TypedWorkflowChain<
		InitialInput,
		Next,
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema,
		AppendStep<Steps, Id, Next>
	>;
	andAgent<InferIn, InferOut, Next, const Id extends string = string>(
		config: AndAgentObjectBase<
			InputSchema,
			ResultSchema,
			SuspendSchema,
			ResumeSchema,
			Current,
			InitialInput,
			Steps,
			Id
		> & {
			inference: InferenceDefinition<InferIn, InferOut>;
			input: (
				context: StepContext<
					InputSchema,
					ResultSchema,
					SuspendSchema,
					ResumeSchema,
					Current,
					InitialInput,
					Steps
				>,
			) => NoInfer<InferIn> | Promise<NoInfer<InferIn>>;
			map: (
				output: InferOut,
				context: StepContext<
					InputSchema,
					ResultSchema,
					SuspendSchema,
					ResumeSchema,
					Current,
					InitialInput,
					Steps
				>,
			) => Next | Promise<Next>;
		},
	): TypedWorkflowChain<
		InitialInput,
		Next,
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema,
		AppendStep<Steps, Id, Next>
	>;
	andAgent<Schema extends AgentSchema, const Id extends string = string>(
		task:
			| string
			| import("ai").UIMessage[]
			| import("ai").ModelMessage[]
			| ((
					context: StepContext<
						InputSchema,
						ResultSchema,
						SuspendSchema,
						ResumeSchema,
						Current,
						InitialInput,
						Steps
					>,
			  ) =>
					| string
					| import("ai").UIMessage[]
					| import("ai").ModelMessage[]
					| Promise<
							string | import("ai").UIMessage[] | import("ai").ModelMessage[]
					  >),
		agent: VoltAgent,
		config: AgentConfig<
			InputSchema,
			ResultSchema,
			SuspendSchema,
			ResumeSchema,
			Current
		> & {
			id?: Id;
			schema:
				| Schema
				| ((
						context: Omit<
							StepContext<
								InputSchema,
								ResultSchema,
								SuspendSchema,
								ResumeSchema,
								Current,
								InitialInput,
								Steps
							>,
							"suspend" | "writer"
						>,
				  ) => Schema | Promise<Schema>);
		},
	): TypedWorkflowChain<
		InitialInput,
		AgentOutput<Schema>,
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema,
		AppendStep<Steps, Id, AgentOutput<Schema>>
	>;
	andAgent<Schema extends AgentSchema, Next, const Id extends string = string>(
		task:
			| string
			| import("ai").UIMessage[]
			| import("ai").ModelMessage[]
			| ((
					context: StepContext<
						InputSchema,
						ResultSchema,
						SuspendSchema,
						ResumeSchema,
						Current,
						InitialInput,
						Steps
					>,
			  ) =>
					| string
					| import("ai").UIMessage[]
					| import("ai").ModelMessage[]
					| Promise<
							string | import("ai").UIMessage[] | import("ai").ModelMessage[]
					  >),
		agent: VoltAgent,
		config: AgentConfig<
			InputSchema,
			ResultSchema,
			SuspendSchema,
			ResumeSchema,
			Current
		> & {
			id?: Id;
			schema:
				| Schema
				| ((
						context: Omit<
							StepContext<
								InputSchema,
								ResultSchema,
								SuspendSchema,
								ResumeSchema,
								Current,
								InitialInput,
								Steps
							>,
							"suspend" | "writer"
						>,
				  ) => Schema | Promise<Schema>);
		},
		map: (
			output: AgentOutput<Schema>,
			context: StepContext<
				InputSchema,
				ResultSchema,
				SuspendSchema,
				ResumeSchema,
				Current,
				InitialInput,
				Steps
			>,
		) => Next | Promise<Next>,
	): TypedWorkflowChain<
		InitialInput,
		Next,
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema,
		AppendStep<Steps, Id, Next>
	>;
	andWhen<Next>(
		config: StepMetadata &
			StepExtras & {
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
			},
	): TypedWorkflowChain<
		InitialInput,
		Next | Current,
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema,
		Steps
	>;
	andTap(
		config: StepMetadata &
			StepExtras & {
				execute: (
					context: StepContext<
						InputSchema,
						ResultSchema,
						SuspendSchema,
						ResumeSchema,
						Current,
						InitialInput,
						Steps
					>,
				) => void | Promise<void>;
				inputSchema?: z.ZodTypeAny;
				suspendSchema?: z.ZodTypeAny;
				resumeSchema?: z.ZodTypeAny;
			},
	): TypedWorkflowChain<
		InitialInput,
		Current,
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema,
		Steps
	>;
	andWorkflow<
		NestedResult extends z.ZodTypeAny,
		NestedSuspend extends z.ZodTypeAny = z.ZodAny,
		NestedResume extends z.ZodTypeAny = z.ZodAny,
		const Id extends string = string,
	>(
		workflow: Workflow<
			InputSchema,
			NestedResult,
			NestedSuspend,
			NestedResume
		> & {
			id?: Id;
			run: (input: Current) => unknown;
		},
	): TypedWorkflowChain<
		InitialInput,
		z.infer<NestedResult>,
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema,
		AppendStep<Steps, Id, z.infer<NestedResult>>
	>;
	andWorkflow<
		SubDeps,
		SubInput extends z.ZodTypeAny,
		SubResult extends z.ZodTypeAny,
		SubConfig extends z.ZodTypeAny | undefined = z.ZodTypeAny | undefined,
		const Id extends string = string,
	>(
		workflow: DefinedWorkflow<SubDeps, SubInput, SubResult, SubConfig, Id>,
		options?: SubWorkflowOptions<SubDeps>,
	): TypedWorkflowChain<
		InitialInput,
		z.infer<SubResult>,
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema,
		AppendStep<Steps, Id, z.infer<SubResult>>
	>;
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
					history: import("./critic-loop").CriticLoopHistoryEvent<W, C>[];
					currentStep: import("./critic-loop").CriticLoopHistoryEvent<W, C>;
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

/**
 * Accessors for the collect envelope (CollectItemResult — what
 * andForEach({ containment: "collect" }) produces per item). These are the
 * supported way to read the envelope — probes must not hand-roll predicates
 * over the library's own shape.
 */

/** Outputs of all ok items, in item order (drops errored items). */
export function successfulOutputs<T>(items: Array<CollectItemResult<T>>): T[] {
	const outputs: T[] = [];
	for (const item of items) {
		if (item.status === "ok" && item.output !== undefined) {
			outputs.push(item.output);
		}
	}
	return outputs;
}

/** The first ok item's output, or throw — for single-job workflows. */
export function requireSingleSuccess<T>(
	items: Array<CollectItemResult<T>>,
	what = "inference",
): T {
	for (const item of items) {
		if (item.status === "ok" && item.output !== undefined) return item.output;
	}
	throw new Error(`${what} did not complete (${items.length} item(s))`);
}

interface ForEachExtras<Item = unknown> extends StepExtras {
	itemKey?: (item: Item, index: number) => string;
	containment?: "collect" | "fail";
	concurrency?: number | ConcurrencyPolicy;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function defaultItemKey(item: unknown, index: number): string {
	if (item && typeof item === "object" && "id" in item) {
		const id = (item as { id?: unknown }).id;
		if (typeof id === "string" && id.length > 0) return id;
	}
	return String(index);
}

interface ChainRuntimeState {
	firstStepId?: string;
	stepResultAliases: Map<string, string>;
	workflowSuspendSchema?: z.ZodTypeAny;
	workflowResumeSchema?: z.ZodTypeAny;
}

function enrichStepContext<T extends { data: unknown }>(
	context: T,
	chainState: ChainRuntimeState,
): T & {
	initialInput: unknown;
	steps: Record<string, unknown>;
	emit: (type: string, payload: unknown) => Promise<void>;
} {
	const raw = context as T & {
		getStepData?: (
			stepId: string,
		) => { input?: unknown; output?: unknown } | undefined;
		getInitData?: () => unknown;
	};
	const resolveInitialInput = (): unknown => {
		if (typeof raw.getInitData === "function") {
			const init = raw.getInitData();
			if (init !== undefined) return init;
		}
		if (chainState.firstStepId) {
			const first = raw.getStepData?.(chainState.firstStepId);
			if (first && first.input !== undefined) return first.input;
		}
		return context.data;
	};
	const steps = new Proxy(
		{},
		{
			get(_target, prop) {
				if (typeof prop !== "string") return undefined;
				const stepId = chainState.stepResultAliases.get(prop) ?? prop;
				const record = raw.getStepData?.(stepId);
				if (record === undefined || record.output === undefined) {
					throw new Error(`step "${prop}" produced no output`);
				}
				return record.output;
			},
			has(_target, prop) {
				if (typeof prop !== "string") return false;
				const stepId = chainState.stepResultAliases.get(prop) ?? prop;
				return raw.getStepData?.(stepId)?.output !== undefined;
			},
		},
	) as Record<string, unknown>;
	const emit = async (type: string, payload: unknown): Promise<void> => {
		const scope = currentScope();
		await scope?.journal?.emit?.(scope.runId, type, payload);
	};
	return Object.defineProperty(
		{
			...context,
			steps,
			emit,
		},
		"initialInput",
		{
			enumerable: true,
			configurable: true,
			get: resolveInitialInput,
		},
	) as T & {
		initialInput: unknown;
		steps: Record<string, unknown>;
		emit: (type: string, payload: unknown) => Promise<void>;
	};
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDefinedWorkflow(
	value: unknown,
): value is DefinedWorkflow<never, z.ZodTypeAny, z.ZodTypeAny> {
	return (
		isPlainRecord(value) &&
		typeof value.build === "function" &&
		isPlainRecord(value.inferences)
	);
}

function isAgentLike(value: unknown): value is VoltAgent {
	return (
		isPlainRecord(value) &&
		typeof (value as { generateText?: unknown }).generateText === "function"
	);
}

function materializeSubWorkflow(
	defined: DefinedWorkflow<never, z.ZodTypeAny, z.ZodTypeAny>,
	resources: MergeRuntimeResources | undefined,
	options?: SubWorkflowOptions,
): Workflow<z.ZodTypeAny, z.ZodTypeAny> {
	const effectiveResources = options?.resources ?? resources;
	const agentFactory =
		options?.agent ??
		((cfg: PlatformAgentConfig) =>
			new VoltAgent({
				name: cfg.name,
				instructions: cfg.instructions,
				model: cfg.model as never,
				...(cfg.maxRetries !== undefined ? { maxRetries: cfg.maxRetries } : {}),
				...(cfg.maxOutputTokens !== undefined
					? { maxOutputTokens: cfg.maxOutputTokens }
					: {}),
				...(cfg.temperature !== undefined
					? { temperature: cfg.temperature }
					: {}),
			}));
	const materializedDeps: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(defined.inferences)) {
		if (options?.deps && key in options.deps) {
			materializedDeps[key] = options.deps[key];
			continue;
		}
		if (isPlainRecord(entry) && typeof entry.run === "function") {
			materializedDeps[key] = entry;
			continue;
		}
		if (isPlainRecord(entry) && "agent" in entry) {
			materializedDeps[key] = isAgentLike(entry.agent)
				? defineInference(entry as never)
				: defineInference({ agent: agentFactory }, entry as never);
			continue;
		}
		materializedDeps[key] = entry;
	}
	const subId = defined.id ?? "sub-workflow";
	const subChain = createWorkflowChain(
		{
			id: subId,
			name: defined.name ?? subId,
			input: defined.input ?? z.any(),
			result: defined.result ?? z.any(),
			...(defined.suspendSchema !== undefined
				? { suspendSchema: defined.suspendSchema }
				: {}),
			...(defined.resumeSchema !== undefined
				? { resumeSchema: defined.resumeSchema }
				: {}),
		},
		effectiveResources,
	);
	const built = defined.build(materializedDeps as never, {
		chain: subChain as never,
		resources: effectiveResources,
		config: options?.config,
	}) as { toWorkflow?: () => Workflow<z.ZodTypeAny, z.ZodTypeAny> };
	return typeof built?.toWorkflow === "function"
		? built.toWorkflow()
		: (built as unknown as Workflow<z.ZodTypeAny, z.ZodTypeAny>);
}

function resolveSubWorkflow(
	workflowOrDefined: unknown,
	resources: MergeRuntimeResources | undefined,
	options?: SubWorkflowOptions,
): Workflow<z.ZodTypeAny, z.ZodTypeAny> {
	if (
		isPlainRecord(workflowOrDefined) &&
		typeof workflowOrDefined.toWorkflow === "function"
	) {
		return (
			workflowOrDefined.toWorkflow as () => Workflow<z.ZodTypeAny, z.ZodTypeAny>
		)();
	}
	if (isDefinedWorkflow(workflowOrDefined)) {
		return materializeSubWorkflow(workflowOrDefined, resources, options);
	}
	return workflowOrDefined as Workflow<z.ZodTypeAny, z.ZodTypeAny>;
}

function createDurableSubWorkflowStep(
	subWorkflow: Workflow<z.ZodTypeAny, z.ZodTypeAny>,
	stepId?: string,
	itemKeySuffix?: () => string | undefined,
): Record<string, unknown> {
	const resolvedId = stepId ?? subWorkflow.id;
	return {
		type: "workflow",
		workflow: subWorkflow,
		id: resolvedId,
		name: subWorkflow.name,
		purpose: subWorkflow.purpose,
		execute: async (rawContext: Record<string, unknown>) => {
			const registry = WorkflowRegistry.getInstance();
			if (!registry.getWorkflow(subWorkflow.id)) {
				(
					subWorkflow as unknown as {
						createSuspendController?: typeof createStepSuspendController;
					}
				).createSuspendController = createStepSuspendController;
				registry.registerWorkflow(subWorkflow as never);
			}
			const state = isPlainRecord(rawContext.state) ? rawContext.state : {};
			const parentExecutionId =
				typeof state.executionId === "string" && state.executionId.length > 0
					? state.executionId
					: (currentScope()?.runId ?? "exec");
			const suffix = itemKeySuffix?.();
			const childExecutionId = suffix
				? `${parentExecutionId}::sub::${resolvedId}::${suffix}`
				: `${parentExecutionId}::sub::${resolvedId}`;
			const memory = (
				subWorkflow as unknown as {
					memory?: {
						getWorkflowState?: (
							id: string,
						) => Promise<{ status?: string } | null>;
					};
				}
			).memory;
			const existingChildState =
				rawContext.resumeData !== undefined && memory?.getWorkflowState
					? await memory.getWorkflowState(childExecutionId)
					: null;
			const outcome =
				rawContext.resumeData !== undefined &&
				existingChildState?.status === "suspended"
					? await registry.resumeSuspendedWorkflow(
							subWorkflow.id,
							childExecutionId,
							rawContext.resumeData,
						)
					: await subWorkflow.run(rawContext.data, {
							active: state.active as number | undefined,
							executionId: childExecutionId,
							checkpointInterval: 1,
							suspendController: createStepSuspendController(),
							conversationId: state.conversationId as string | undefined,
							userId: state.userId as string | undefined,
							context: state.context as
								| Map<string | symbol, unknown>
								| undefined,
						} as never);
			if (!outcome) {
				throw new Error(`Sub-workflow "${subWorkflow.id}" produced no outcome`);
			}
			if (outcome.status === "suspended") {
				const suspendFn = rawContext.suspend as
					| ((reason?: string, suspendData?: unknown) => Promise<never>)
					| undefined;
				if (!suspendFn) {
					throw new Error("WORKFLOW_SUSPENDED");
				}
				return await suspendFn(
					outcome.suspension?.reason ?? `Stage "${resolvedId}" suspended`,
					outcome.suspension?.suspendData,
				);
			}
			if (
				outcome.status === "error" ||
				String(outcome.status) === "failed" ||
				outcome.error
			) {
				throw outcome.error instanceof Error
					? outcome.error
					: new Error(
							String(
								outcome.error ?? `Sub-workflow "${subWorkflow.id}" failed`,
							),
						);
			}
			return outcome.result;
		},
	};
}

function chainSteps(target: unknown): Record<string, unknown>[] {
	return (target as { steps: Record<string, unknown>[] }).steps;
}

function wrapNativeStep(
	step: Record<string, unknown>,
	stepType: string,
	chainState: ChainRuntimeState,
	options?: { pattern?: string; enrichContext?: boolean },
): Record<string, unknown> {
	const id = String(step.id ?? stepType);
	if (chainState.firstStepId === undefined) chainState.firstStepId = id;
	const origExecute = step.execute as (context: unknown) => Promise<unknown>;
	return {
		...step,
		...(options?.pattern && !step.platformGraph
			? { platformGraph: { pattern: options.pattern } }
			: {}),
		execute: async (context: { data: unknown }) => {
			const execCtx = options?.enrichContext
				? enrichStepContext(context, chainState)
				: context;
			return withScope({ stage: id, input: context.data }, () =>
				journaled(id, stepType, context.data, () => origExecute(execCtx)),
			);
		},
	};
}

function applyHitlSchemaValidation<
	TContext extends {
		data: unknown;
		resumeData?: unknown;
		suspend?: (reason?: string, suspendData?: unknown) => Promise<never>;
	},
>(
	context: TContext,
	stepSuspendSchema: z.ZodTypeAny | undefined,
	stepResumeSchema: z.ZodTypeAny | undefined,
): TContext {
	let validatedContext = context;
	if (
		context.resumeData !== undefined &&
		stepResumeSchema &&
		typeof stepResumeSchema.parse === "function"
	) {
		validatedContext = {
			...validatedContext,
			resumeData: stepResumeSchema.parse(context.resumeData),
		};
	}
	if (
		typeof context.suspend === "function" &&
		stepSuspendSchema &&
		typeof stepSuspendSchema.parse === "function"
	) {
		const rawSuspend = context.suspend;
		validatedContext = {
			...validatedContext,
			suspend: (reason?: string, suspendData?: unknown) =>
				rawSuspend(
					reason,
					suspendData === undefined
						? undefined
						: stepSuspendSchema.parse(suspendData),
				),
		};
	}
	return validatedContext;
}

function instrumentFuncStep(
	config: Record<string, unknown> & StepExtras,
	chainState: ChainRuntimeState,
): Record<string, unknown> {
	const { execute, pattern, containment, scopeItemKey, stepType, ...rest } =
		config as {
			execute: (context: never) => unknown;
			pattern?: string;
			containment?: "collect" | "fail";
			scopeItemKey?: string;
			stepType?: string;
		} & Record<string, unknown>;
	const id = String(rest.id ?? "step");
	if (chainState.firstStepId === undefined) chainState.firstStepId = id;
	const resolvedStepType = stepType ?? "func";
	const stepSuspendSchema = (rest.suspendSchema ??
		chainState.workflowSuspendSchema) as z.ZodTypeAny | undefined;
	const stepResumeSchema = (rest.resumeSchema ??
		chainState.workflowResumeSchema) as z.ZodTypeAny | undefined;
	return {
		...rest,
		platformGraph: isPlainRecord(rest.platformGraph)
			? { pattern: pattern ?? "task", ...rest.platformGraph }
			: { pattern: pattern ?? "task" },
		execute: async (context: {
			data: unknown;
			resumeData?: unknown;
			suspend?: (reason?: string, suspendData?: unknown) => Promise<never>;
		}) => {
			const validatedContext = applyHitlSchemaValidation(
				context,
				stepSuspendSchema,
				stepResumeSchema,
			);
			const enriched = enrichStepContext(validatedContext, chainState);
			return withScope(
				{
					stage: id,
					input: context.data,
					...(scopeItemKey === undefined ? {} : { itemKey: scopeItemKey }),
				},
				() =>
					journaled(id, resolvedStepType, context.data, async () => {
						if (containment !== "collect") {
							return execute(enriched as never);
						}
						try {
							const output = await execute(enriched as never);
							return { itemKey: id, status: "ok", output };
						} catch (error) {
							if (isWorkflowControlSignal(error)) throw error;
							return {
								itemKey: id,
								status: "error",
								error: errorMessage(error),
							};
						}
					}),
			);
		},
	};
}

function normalizeRawNativeStep(
	step: Record<string, unknown>,
	chainState: ChainRuntimeState,
): unknown {
	return step.type !== undefined
		? step
		: voltAndThen(instrumentFuncStep(step, chainState) as never);
}

interface PackedItem {
	__item: unknown;
	__index: number;
	__data: unknown;
}

function resolveExplicitStepConcurrency(
	config: Record<string, unknown>,
): number | ConcurrencyPolicy | undefined {
	if (config.kind === "foreach") {
		return config.concurrency !== config.__implicitConcurrency
			? (config.concurrency as number | ConcurrencyPolicy | undefined)
			: (config.explicitConcurrency as number | ConcurrencyPolicy | undefined);
	}
	return config.concurrency as number | ConcurrencyPolicy | undefined;
}

function instrumentForEach(
	config: Record<string, unknown> & ForEachExtras,
	chainState: ChainRuntimeState,
	resources?: MergeRuntimeResources,
): Record<string, unknown> {
	const explicitConcurrency = resolveExplicitStepConcurrency(config);
	const {
		step: rawStep,
		workflow: rawWorkflow,
		map,
		items,
		concurrency: _rawConcurrency,
		explicitConcurrency: _explicit,
		__implicitConcurrency: _implicit,
		itemKey,
		containment,
		pattern,
		...rest
	} = config as {
		step?: Record<string, unknown> & {
			execute?: (context: never) => unknown;
		};
		workflow?: unknown;
		map?: (context: never, item: never, index: number) => unknown;
		items?: (context: never) => unknown;
		concurrency?: number | ConcurrencyPolicy;
		explicitConcurrency?: number | ConcurrencyPolicy;
		__implicitConcurrency?: number;
		itemKey?: (item: unknown, index: number) => string;
		containment?: "collect" | "fail";
		pattern?: string;
	} & Record<string, unknown>;
	const id = String(rest.id ?? "foreach");
	if (chainState.firstStepId === undefined) chainState.firstStepId = id;
	const step: Record<string, unknown> & {
		execute?: (context: never) => unknown;
	} =
		rawStep ??
		(createDurableSubWorkflowStep(
			resolveSubWorkflow(rawWorkflow, resources),
			id,
			() => currentScope()?.itemKey,
		) as unknown as Record<string, unknown> & {
			execute?: (context: never) => unknown;
		});
	const limit = resolveForEachConcurrency(explicitConcurrency);
	const keyOf = itemKey ?? defaultItemKey;
	const innerExecute = step.execute ?? (step as never);
	const waitPullGate = createPullBackpressureGate();

	const stepSuspendSchema = (step.suspendSchema ??
		rest.suspendSchema ??
		chainState.workflowSuspendSchema) as z.ZodTypeAny | undefined;
	const stepResumeSchema = (step.resumeSchema ??
		rest.resumeSchema ??
		chainState.workflowResumeSchema) as z.ZodTypeAny | undefined;

	const wrappedInner = {
		...step,
		type: step.type ?? "func",
		execute: async (context: {
			data: PackedItem;
			resumeData?: unknown;
			suspend?: (reason?: string, suspendData?: unknown) => Promise<never>;
		}) => {
			const packed = context.data;
			const itemData = packed.__data;
			const rawItem = packed.__item;
			const itemIndex = packed.__index;
			packed.__data = undefined;
			packed.__item = undefined;
			const key = keyOf(rawItem, itemIndex);
			const validatedContext = applyHitlSchemaValidation(
				{ ...context, data: itemData },
				stepSuspendSchema,
				stepResumeSchema,
			);
			const enriched = enrichStepContext(validatedContext, chainState);
			try {
				return await withScope(
					{ stage: id, itemKey: key, input: rawItem },
					() =>
						journaled(`${id}[${key}]`, "foreach-item", rawItem, async () => {
							const runInner = () =>
								(innerExecute as (context: unknown) => unknown)(enriched);
							if (containment !== "collect") return await runInner();
							try {
								const output = await runInner();
								return { itemKey: key, status: "ok", output };
							} catch (error) {
								if (isWorkflowControlSignal(error)) throw error;
								return {
									itemKey: key,
									status: "error",
									error: errorMessage(error),
								};
							}
						}),
				);
			} finally {
				packed.__data = undefined;
				packed.__item = undefined;
				(validatedContext as { data?: unknown }).data = undefined;
				(enriched as { data?: unknown }).data = undefined;
			}
		},
	};

	const normalizedStep = step.type
		? wrappedInner
		: voltAndThen(wrappedInner as never);

	return {
		...rest,
		platformGraph: { pattern: pattern ?? "batch" },
		concurrency: limit,
		items:
			typeof items === "function"
				? (context: { data: unknown }) =>
						items(enrichStepContext(context, chainState) as never)
				: items,
		map: map
			? async (
					context: { data: unknown },
					item: unknown,
					index: number,
				): Promise<PackedItem> => {
					await waitPullGate();
					const enrichedMapCtx = enrichStepContext(
						context,
						chainState,
					) as Record<string | symbol, unknown>;
					enrichedMapCtx[PULL_GATED_SYMBOL] = true;
					return {
						__item: item,
						__index: index,
						__data: await (
							map as (c: unknown, i: unknown, n: number) => unknown
						)(enrichedMapCtx, item, index),
					};
				}
			: async (
					_context: unknown,
					item: unknown,
					index: number,
				): Promise<PackedItem> => {
					await waitPullGate();
					return {
						__item: item,
						__index: index,
						__data: item,
					};
				},
		step: normalizedStep,
	};
}

/**
 * Loop instrumentation (andDoWhile/andDoUntil): every iteration journals a
 * step row keyed by iteration (data.attempt when the pattern maintains it,
 * else a per-execution counter). Chain instances are built per run, so the
 * closure counter is run-scoped.
 */
function instrumentLoop(
	config: Record<string, unknown> & StepExtras,
): Record<string, unknown> {
	const { step, steps, pattern, ...rest } = config as {
		step?: Record<string, unknown>;
		steps?: Record<string, unknown>[];
		pattern?: string;
	} & Record<string, unknown>;
	const id = String(rest.id ?? "loop");
	let iteration = 0;
	const wrap = (
		inner: Record<string, unknown> | undefined,
		index: number,
	): Record<string, unknown> | undefined => {
		if (!inner) return undefined;
		const innerExecute = inner.execute as
			| ((context: never) => unknown)
			| undefined;
		if (!innerExecute) return inner;
		const wrapped = {
			...inner,
			execute: async (context: { data: unknown }) => {
				const dataAttempt = (context.data as { attempt?: unknown } | undefined)
					?.attempt;
				if (typeof dataAttempt === "number") {
					iteration = dataAttempt;
				} else if (index === 0 || iteration === 0) {
					iteration += 1;
				}
				const currentIteration = iteration;
				const innerId =
					typeof inner.id === "string" && inner.id.length > 0
						? inner.id
						: undefined;
				const key = innerId
					? `${id}[${currentIteration}].${innerId}`
					: `${id}[${index > 0 ? `${currentIteration}.${index}` : currentIteration}]`;
				return withScope({ stage: id, itemKey: String(currentIteration) }, () =>
					journaled(key, "loop-iteration", context.data, () =>
						Promise.resolve(
							(innerExecute as (context: unknown) => unknown)(context),
						),
					),
				);
			},
		};
		return inner.type
			? wrapped
			: (voltAndThen(wrapped as never) as unknown as Record<string, unknown>);
	};
	return {
		...rest,
		platformGraph: { pattern: pattern ?? "repair" },
		step: wrap(step, 0),
		steps: steps?.map((inner, index) => wrap(inner, index)),
	};
}

function safeJsonSchema(schema: unknown): unknown {
	if (!schema || typeof schema !== "object") return undefined;
	try {
		return z.toJSONSchema(schema as z.ZodType);
	} catch {
		return undefined;
	}
}

function agentModelSummary(model: unknown): string | undefined {
	if (typeof model === "string") return model;
	if (isPlainRecord(model) && typeof model.modelId === "string") {
		return model.modelId;
	}
	return undefined;
}

function summarizeInferenceForGraph(
	inference: InferenceDefinition<unknown, unknown>,
): Record<string, unknown> {
	const rawAgent = inference.agent as unknown as
		| { name?: unknown; model?: unknown }
		| undefined;
	const agentName =
		typeof rawAgent?.name === "string" ? rawAgent.name : undefined;
	const agentModel = agentModelSummary(rawAgent?.model);
	const agentSummary =
		agentName !== undefined || agentModel !== undefined
			? {
					...(agentName !== undefined ? { name: agentName } : {}),
					...(agentModel !== undefined ? { model: agentModel } : {}),
				}
			: undefined;

	const promptSpec = inference.promptSpec as unknown;
	let promptSummary: Record<string, unknown> | undefined;
	if (isPlainRecord(promptSpec)) {
		const template =
			typeof promptSpec.source === "string"
				? promptSpec.source
				: typeof promptSpec.template === "string"
					? promptSpec.template
					: undefined;
		const vars = Array.isArray(promptSpec.declaredVarKeys)
			? promptSpec.declaredVarKeys.map(String)
			: isPlainRecord(promptSpec.vars)
				? Object.keys(promptSpec.vars)
				: undefined;
		if (template !== undefined || vars !== undefined) {
			promptSummary = {
				...(template !== undefined ? { template } : {}),
				...(vars !== undefined ? { vars } : {}),
			};
		}
	}

	const allowedSets = isPlainRecord(inference.allowedSets)
		? Object.keys(inference.allowedSets)
		: undefined;
	const validators = Array.isArray(inference.validators)
		? inference.validators.map(
				(validator) =>
					(validator as { meta?: unknown } | undefined)?.meta ?? {
						kind: "custom",
					},
			)
		: undefined;
	const inputSchema = safeJsonSchema(inference.input);
	const rawOutput = inference.output as unknown;
	const outputSchema = isWithCompleteness(rawOutput)
		? safeJsonSchema(rawOutput.schema)
		: typeof rawOutput === "function"
			? undefined
			: safeJsonSchema(rawOutput);

	return {
		...(inference.id !== undefined ? { id: inference.id } : {}),
		...(agentSummary !== undefined ? { agent: agentSummary } : {}),
		...(promptSummary !== undefined ? { prompt: promptSummary } : {}),
		...(allowedSets !== undefined ? { allowedSets } : {}),
		...(validators !== undefined ? { validators } : {}),
		...(inputSchema !== undefined ? { inputSchema } : {}),
		...(outputSchema !== undefined ? { outputSchema } : {}),
	};
}

/**
 * The proxy mutates the same native VoltAgent chain, while the exported type
 * tracks only InitialInput + actual Current on the public pattern path. Casts
 * are confined to this untyped runtime boundary; no public signature uses any.
 */
export function createWorkflowChain<
	InputSchema extends z.ZodTypeAny = z.ZodUnknown,
	ResultSchema extends z.ZodTypeAny = z.ZodAny,
	SuspendSchema extends z.ZodTypeAny = z.ZodAny,
	ResumeSchema extends z.ZodTypeAny = z.ZodAny,
>(
	config: WorkflowConfig<
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema
	>,
	resources?: MergeRuntimeResources,
): TypedWorkflowChain<
	z.infer<InputSchema>,
	z.infer<InputSchema>,
	InputSchema,
	ResultSchema,
	SuspendSchema,
	ResumeSchema
> {
	const chain = voltCreateWorkflowChain(config);
	const chainState: ChainRuntimeState = {
		stepResultAliases: new Map(),
		workflowSuspendSchema: config.suspendSchema,
		workflowResumeSchema: config.resumeSchema,
	};
	return new Proxy(chain, {
		get(target, prop, receiver) {
			if (prop === "andThen") {
				return (stepConfig: Record<string, unknown>) => {
					target.andThen(instrumentFuncStep(stepConfig, chainState) as never);
					return receiver;
				};
			}
			if (prop === "andAgent") {
				return (...args: unknown[]) => {
					if (isPlainRecord(args[0]) && "inference" in args[0]) {
						const stepConfig = args[0] as {
							id: string;
							name?: string;
							purpose?: string;
							retries?: number;
							pattern?: string;
							inference: InferenceDefinition<unknown, unknown>;
							input?: (context: unknown) => unknown;
							map?: (output: unknown, context: unknown) => unknown;
						};
						if (typeof stepConfig.inference?.run !== "function") {
							throw new Error(
								`andAgent "${stepConfig.id}" requires a materialized InferenceDefinition with run()`,
							);
						}
						const step = wrapNativeStep(
							{
								id: stepConfig.id,
								name: stepConfig.name ?? stepConfig.id,
								...(stepConfig.purpose !== undefined
									? { purpose: stepConfig.purpose }
									: {}),
								...(stepConfig.retries !== undefined
									? { retries: stepConfig.retries }
									: {}),
								type: "agent",
								agent: stepConfig.inference.agent,
								platformGraph: {
									pattern: stepConfig.pattern ?? "agent",
									llm: true,
									inference: summarizeInferenceForGraph(stepConfig.inference),
								},
								execute: async (context: { data: unknown }) => {
									const inferInput = stepConfig.input
										? await stepConfig.input(context)
										: context.data;
									const llmOutput = await stepConfig.inference.run(inferInput);
									return stepConfig.map
										? stepConfig.map(llmOutput, context)
										: llmOutput;
								},
							},
							"agent",
							chainState,
							{ enrichContext: true },
						);
						chainSteps(target).push(step);
						return receiver;
					}
					const [rawTask, agent, rawConfig, rawMap] = args as [
						unknown,
						VoltAgent,
						Record<string, unknown>,
						((output: unknown, context: unknown) => unknown) | undefined,
					];
					const wrappedTask =
						typeof rawTask === "function"
							? (context: { data: unknown }) =>
									(rawTask as (ctx: unknown) => unknown)(
										enrichStepContext(context, chainState),
									)
							: rawTask;
					const wrappedConfig =
						isPlainRecord(rawConfig) && typeof rawConfig.schema === "function"
							? {
									...rawConfig,
									schema: (context: { data: unknown }) =>
										(rawConfig.schema as (ctx: unknown) => unknown)(
											enrichStepContext(context, chainState),
										),
								}
							: rawConfig;
					const wrappedMap =
						typeof rawMap === "function"
							? (output: unknown, context: { data: unknown }) =>
									rawMap(output, enrichStepContext(context, chainState))
							: undefined;
					const nativeStep = voltAndAgent(
						wrappedTask as never,
						agent,
						wrappedConfig as never,
						wrappedMap as never,
					) as unknown as Record<string, unknown>;
					if (isPlainRecord(rawConfig) && typeof rawConfig.id === "string") {
						nativeStep.id = rawConfig.id;
						if (!rawConfig.name) nativeStep.name = rawConfig.id;
					}
					chainSteps(target).push(
						wrapNativeStep(nativeStep, "agent", chainState, {
							pattern: "agent",
						}),
					);
					return receiver;
				};
			}
			if (prop === "andTap") {
				return (stepConfig: Record<string, unknown>) => {
					const origExecute = stepConfig.execute as (ctx: unknown) => unknown;
					const nativeStep = voltAndTap({
						...stepConfig,
						execute: (context: { data: unknown }) =>
							origExecute(enrichStepContext(context, chainState)),
					} as never) as unknown as Record<string, unknown>;
					chainSteps(target).push(
						wrapNativeStep(nativeStep, "tap", chainState, {
							pattern:
								typeof stepConfig.pattern === "string"
									? stepConfig.pattern
									: "tap",
						}),
					);
					return receiver;
				};
			}
			if (prop === "andGuardrail") {
				return (stepConfig: Record<string, unknown>) => {
					const nativeStep = voltAndGuardrail(
						stepConfig as never,
					) as unknown as Record<string, unknown>;
					chainSteps(target).push(
						wrapNativeStep(nativeStep, "guardrail", chainState, {
							pattern: "guardrail",
						}),
					);
					return receiver;
				};
			}
			if (prop === "andMap") {
				return (stepConfig: Record<string, unknown>) => {
					const rawMap = isPlainRecord(stepConfig.map) ? stepConfig.map : {};
					const wrappedMap = Object.fromEntries(
						Object.entries(rawMap).map(([key, entry]) => {
							if (
								isPlainRecord(entry) &&
								entry.source === "fn" &&
								typeof entry.fn === "function"
							) {
								const fn = entry.fn as (ctx: unknown) => unknown;
								return [
									key,
									{
										...entry,
										fn: (ctx: { data: unknown }) =>
											fn(enrichStepContext(ctx, chainState)),
									},
								];
							}
							return [key, entry];
						}),
					);
					const nativeStep = voltAndMap({
						...stepConfig,
						map: wrappedMap,
					} as never) as unknown as Record<string, unknown>;
					chainSteps(target).push(
						wrapNativeStep(nativeStep, "map", chainState, {
							pattern: "map",
						}),
					);
					return receiver;
				};
			}
			if (prop === "andWorkflow") {
				return (workflowOrDefined: unknown, options?: SubWorkflowOptions) => {
					const resolved = resolveSubWorkflow(
						workflowOrDefined,
						resources,
						options,
					);
					const nativeStep = createDurableSubWorkflowStep(resolved);
					chainSteps(target).push(
						wrapNativeStep(nativeStep, "workflow", chainState, {
							pattern: "workflow",
						}),
					);
					return receiver;
				};
			}
			if (prop === "andForEach") {
				return (stepConfig: Record<string, unknown>) => {
					const explicitConcurrency =
						resolveExplicitStepConcurrency(stepConfig);
					const instrumented = instrumentForEach(
						stepConfig,
						chainState,
						resources,
					);
					target.andForEach(instrumented as never);
					const steps = chainSteps(target);
					const nativeStep = steps[steps.length - 1];
					if (nativeStep && typeof nativeStep.execute === "function") {
						const buildTimeLimit = instrumented.concurrency as number;
						const baseExecute = nativeStep.execute as (
							ctx: unknown,
						) => Promise<unknown>;
						nativeStep.execute = async (ctx: unknown) => {
							const runtimeLimit =
								resolveForEachConcurrency(explicitConcurrency);
							if (runtimeLimit === buildTimeLimit) {
								return baseExecute(ctx);
							}
							const dynamicStep = voltAndForEach({
								...instrumented,
								concurrency: runtimeLimit,
							} as never) as unknown as {
								execute: (c: unknown) => Promise<unknown>;
							};
							return dynamicStep.execute(ctx);
						};
					}
					return receiver;
				};
			}
			if (prop === "andWhen") {
				return (stepConfig: Record<string, unknown>) => {
					target.andWhen({
						...stepConfig,
						step: normalizeRawNativeStep(
							stepConfig.step as Record<string, unknown>,
							chainState,
						),
					} as never);
					return receiver;
				};
			}
			if (prop === "andAll" || prop === "andRace") {
				return (stepConfig: Record<string, unknown>) => {
					const normalized = {
						...stepConfig,
						...(Array.isArray(stepConfig.steps)
							? {
									steps: stepConfig.steps.map((step) =>
										normalizeRawNativeStep(
											step as Record<string, unknown>,
											chainState,
										),
									),
								}
							: {}),
					};
					target[prop](normalized as never);
					return receiver;
				};
			}
			if (prop === "andBranch") {
				return (stepConfig: Record<string, unknown>) => {
					target.andBranch({
						...stepConfig,
						branches: Array.isArray(stepConfig.branches)
							? stepConfig.branches.map((branch) => ({
									...(branch as Record<string, unknown>),
									step: normalizeRawNativeStep(
										(branch as Record<string, unknown>).step as Record<
											string,
											unknown
										>,
										chainState,
									),
								}))
							: stepConfig.branches,
					} as never);
					return receiver;
				};
			}
			if (prop === "andDivergent") {
				return (stepConfig: DivergentConfig<unknown>) => {
					// Build and validate everything before mutating the native chain.
					const { steps, result } = buildDivergent(stepConfig as never);
					if (chainState.firstStepId === undefined) {
						chainState.firstStepId = stepConfig.id;
					}
					chainState.stepResultAliases.set(
						stepConfig.id,
						`${stepConfig.id}-result`,
					);
					const normalized = steps.map((step) => {
						const { __graphInference, ...cleanStep } = step as Record<
							string,
							unknown
						> & {
							execute: (ctx: never) => unknown;
							__graphInference?: InferenceDefinition<unknown, unknown>;
						};
						const enrichedStep = __graphInference
							? {
									...cleanStep,
									platformGraph: {
										pattern: "agent",
										llm: true,
										inference: summarizeInferenceForGraph(__graphInference),
									},
								}
							: cleanStep;
						const instrumented = instrumentFuncStep(enrichedStep, chainState);
						const native = voltAndThen(
							instrumented as never,
						) as unknown as Record<string, unknown>;
						return instrumented.platformGraph
							? { ...native, platformGraph: instrumented.platformGraph }
							: native;
					});
					target.andAll({
						id: stepConfig.id,
						retries: 0,
						steps: normalized,
						platformGraph: { pattern: "diverge" },
					} as never);
					target.andThen(instrumentFuncStep(result, chainState) as never);
					return receiver;
				};
			}
			if (prop === "andMerge") {
				return (stepConfig: Record<string, unknown>) => {
					// Configuration is complete before either native step is appended.
					const { prepare, merge } = buildMerge(stepConfig as never, resources);
					if (prepare) {
						target.andThen(instrumentFuncStep(prepare, chainState) as never);
					}
					target.andThen(instrumentFuncStep(merge, chainState) as never);
					return receiver;
				};
			}
			if (prop === "andCriticLoop") {
				return (stepConfig: Record<string, unknown>) => {
					const id = String(stepConfig.id ?? "critic-loop");
					const { initial, loop, finalize } = buildCriticLoop(
						stepConfig as never,
					);
					const writerInf = isPlainRecord(stepConfig.writer)
						? (stepConfig.writer.inference as
								| InferenceDefinition<unknown, unknown>
								| undefined)
						: undefined;
					const criticInf = isPlainRecord(stepConfig.critic)
						? (stepConfig.critic.inference as
								| InferenceDefinition<unknown, unknown>
								| undefined)
						: undefined;
					const enrichedInitial =
						!loop && stepConfig.initialOutput === undefined && writerInf
							? {
									...initial,
									platformGraph: {
										...(isPlainRecord(initial.platformGraph)
											? initial.platformGraph
											: {}),
										pattern: "agent",
										llm: true,
										inference: summarizeInferenceForGraph(writerInf),
									},
								}
							: initial;
					const enrichedLoop = loop
						? {
								...loop,
								steps: Array.isArray(loop.steps)
									? (loop.steps as Array<Record<string, unknown>>).map(
											(inner) => {
												const inf =
													inner.id === "critic"
														? criticInf
														: inner.id === "writer"
															? writerInf
															: undefined;
												return inf
													? {
															...inner,
															platformGraph: {
																pattern: "agent",
																llm: true,
																inference: summarizeInferenceForGraph(inf),
															},
														}
													: inner;
											},
										)
									: loop.steps,
							}
						: undefined;
					chainState.stepResultAliases.set(id, `${id}-finalize`);
					target.andThen(
						instrumentFuncStep(enrichedInitial, chainState) as never,
					);
					if (enrichedLoop) {
						target.andDoUntil(instrumentLoop(enrichedLoop) as never);
					}
					target.andThen(instrumentFuncStep(finalize, chainState) as never);
					return receiver;
				};
			}
			if (prop === "andDoWhile" || prop === "andDoUntil") {
				return (stepConfig: Record<string, unknown>) => {
					target[prop](instrumentLoop(stepConfig) as never);
					return receiver;
				};
			}
			if (prop === "toWorkflow") {
				return (...args: unknown[]) => {
					const wf = (
						target.toWorkflow as (...a: unknown[]) => Record<string, unknown>
					)(...args);
					if (wf && typeof wf === "object") {
						wf.createSuspendController = createStepSuspendController;
					}
					return wf;
				};
			}
			const value = Reflect.get(target, prop, receiver);
			if (typeof value !== "function") return value;
			return (...args: unknown[]) => {
				const result = (value as (...args: unknown[]) => unknown).apply(
					target,
					args,
				);
				// Native fluent methods return this. Keep the proxy so subsequent
				// andThen/andMerge/custom patterns remain instrumented and available.
				return result === target ? receiver : result;
			};
		},
	}) as unknown as TypedWorkflowChain<
		z.infer<InputSchema>,
		z.infer<InputSchema>,
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema
	>;
}
