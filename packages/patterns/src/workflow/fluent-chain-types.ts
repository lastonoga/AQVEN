import type { Agent as VoltAgent, Workflow } from "@voltagent/core";
import type { ModelMessage, UIMessage } from "ai";
import type { z } from "zod";
import type { DefinedWorkflow } from "../define-workflow";
import type { InferenceDefinition } from "../inference/index";
import type {
	AgentConfig,
	AgentOutput,
	AgentSchema,
	AndAgentObjectBase,
	AppendStep,
	CustomChainMethod,
	FunctionStep,
	NativeChain,
	StepContext,
	StepExtras,
	StepMetadata,
	SubWorkflowOptions,
	ThenConfig,
	WithData,
} from "./chain-types";
import type { WorkflowPatternMethods } from "./fluent-pattern-types";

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
> &
	WorkflowPatternMethods<
		InitialInput,
		Current,
		InputSchema,
		ResultSchema,
		SuspendSchema,
		ResumeSchema,
		Steps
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
				| UIMessage[]
				| ModelMessage[]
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
						| UIMessage[]
						| ModelMessage[]
						| Promise<string | UIMessage[] | ModelMessage[]>),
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
		andAgent<
			Schema extends AgentSchema,
			Next,
			const Id extends string = string,
		>(
			task:
				| string
				| UIMessage[]
				| ModelMessage[]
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
						| UIMessage[]
						| ModelMessage[]
						| Promise<string | UIMessage[] | ModelMessage[]>),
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
	};
