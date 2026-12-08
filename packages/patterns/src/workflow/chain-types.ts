import type { ConcurrencyPolicy } from "@aqven/core";
import type {
	Agent as VoltAgent,
	Workflow,
	createWorkflowChain as voltCreateWorkflowChain,
} from "@voltagent/core";
import type { Output as AiOutput } from "ai";
import type { z } from "zod";
import type { DefinedWorkflow, WorkflowResources } from "../define-workflow";
import type { WriterTuple } from "../divergent";
import type { PlatformAgentConfig } from "../inference/index";
import type { MergeItem } from "../merge";

export interface StepExtras {
	pattern?: string;
	/** Private per-child scope key used by composite patterns. */
	scopeItemKey?: string;
	/** Optional step_type override for journaled rows (e.g. "initial-adapt"). */
	stepType?: string;
}

export interface ForEachExtras<Item = unknown> extends StepExtras {
	itemKey?: (item: Item, index: number) => string;
	containment?: "collect" | "fail";
	concurrency?: number | ConcurrencyPolicy;
}

export type NativeInitialChain<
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

export type NativeChain<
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

export type BaseStepContext<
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

export type StepContext<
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

export type WithData<Context, Data> = Omit<Context, "data"> & { data: Data };

export type StepMetadata<Id extends string = string> = {
	id: Id;
	name?: string;
	purpose?: string;
	retries?: number;
};

export type FunctionStep<Context, Next> = Omit<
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

export type ThenConfig<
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

export type ForEachConfig<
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

export type AnyFunctionStep = {
	id?: string;
	name?: string | null;
	purpose?: string | null;
	type?: string;
	execute: (context: never) => unknown;
};

export type StepOutput<Step> = Step extends {
	execute: (context: never) => infer Output;
}
	? Awaited<Output>
	: never;

/** Iteration one supplies Current; later iterations supply Next. Therefore the
 * single/first step accepts Current | Next, and subsequent steps accept Next. */
export type UniformLoopConfig<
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

export type ParallelConfig<Steps extends readonly AnyFunctionStep[]> =
	StepMetadata & {
		steps: Steps;
	};

export type AgentSchema = z.ZodTypeAny | AiOutput.Output<unknown, unknown>;

export type AgentOutput<Schema> = Schema extends z.ZodTypeAny
	? z.infer<Schema>
	: Schema extends AiOutput.Output<infer Output, unknown, unknown>
		? Output
		: never;

export type AgentTask<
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

export type AgentConfig<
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

export type MapEntry<Context> =
	| { source: "value"; value: unknown }
	| { source: "data" | "input"; path?: string }
	| { source: "step"; stepId: string; path?: string }
	| { source: "context"; key: string; path?: string }
	| { source: "fn"; fn: (context: Context) => unknown };

export type MapResult<Map> = {
	[Key in keyof Map]: Map[Key] extends { source: "value"; value: infer Value }
		? Value
		: Map[Key] extends { source: "fn"; fn: (context: never) => infer Result }
			? Awaited<Result>
			: unknown;
};

export type ResolvedMergeItem<Current, Item> = [Current] extends [
	readonly unknown[],
]
	? MergeItem<Current>
	: Item;

export type DivergentWriters<Current> = WriterTuple<Current>;

export type AppendStep<
	Steps extends Record<string, unknown>,
	Id extends string,
	Output,
> = string extends Id ? Steps : Steps & Record<Id, Output>;

export type CustomChainMethod =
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

export type AndAgentObjectBase<
	InputSchema extends z.ZodTypeAny,
	ResultSchema extends z.ZodTypeAny,
	SuspendSchema extends z.ZodTypeAny,
	ResumeSchema extends z.ZodTypeAny,
	Current,
	InitialInput,
	Steps extends Record<string, unknown>,
	Id extends string,
> = StepMetadata<Id> & StepExtras;
