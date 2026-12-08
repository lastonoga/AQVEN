import type { EmbedderInput, EmbeddingVectorCache } from "@aqven/matching";
import type { z } from "zod";
import type { InferenceDefinition, InferenceSpec } from "./inference";
import type { createWorkflowChain } from "./workflow";

/**
 * defineWorkflow: id/name/input/result declared ONCE at definition level —
 * build receives typed materialized inferences and a READY chain instance:
 *
 * export const myWorkflow = defineWorkflow({
 *   id: "my.workflow",
 *   name: "My Workflow",
 *   input: myInputSchema,
 *   result: myResultSchema,
 *   inferences: { myInference },
 *   build: (deps, { chain }) =>
 *     chain
 *       .andThen({ id: "prepare", execute: ... })
 *       .andForEach({ id: "work", items: ..., step: ... }),
 * });
 */

/** Agnostic runtime resources supplied by the host environment (embedder, vector cache). */
export interface WorkflowResources {
	/** Project embedding adapter (resolved from aqven.config, never hardcoded in the library). */
	embedder?: EmbedderInput;
	/** Runtime-owned persistent vector cache; tests may inject an exact instance. */
	cache?: EmbeddingVectorCache;
}

/**
 * Legacy stability config bag kept for backwards compatibility with existing
 * probes. New probes should prefer `resources` (embedder/cache) and `config`
 * (free-form project parameters from aqven.config.ts).
 */
export interface WorkflowStabilityConfig extends WorkflowResources {
	/** Default embedding similarity threshold for stability comparison. */
	embeddingThreshold?: number;
	/** Project-defined numeric/custom parameters (passed through from aqven.config.ts). */
	[key: string]: unknown;
}

type AnyInferenceEntry =
	// biome-ignore lint/suspicious/noExplicitAny: inference spec I/O parameters are contravariant/covariant
	| InferenceSpec<any, any>
	// biome-ignore lint/suspicious/noExplicitAny: inference definition I/O parameters are contravariant/covariant
	| InferenceDefinition<any, any>;

export type MaterializedInference<Entry> = Entry extends InferenceDefinition<
	infer I,
	infer O
>
	? InferenceDefinition<I, O>
	: Entry extends InferenceSpec<infer I, infer O>
		? InferenceDefinition<I, O>
		: unknown;

export type MaterializedInferences<Inferences extends Record<string, unknown>> =
	{
		[Key in keyof Inferences]: MaterializedInference<Inferences[Key]>;
	};

export type WorkflowContext<
	InputSchema extends z.ZodTypeAny = z.ZodUnknown,
	ResultSchema extends z.ZodTypeAny = z.ZodAny,
	Config = Record<string, unknown> | undefined,
	SuspendSchema extends z.ZodTypeAny = z.ZodAny,
	ResumeSchema extends z.ZodTypeAny = z.ZodAny,
> = {
	/** Fresh chain instance per run, preconfigured with id/name/input/result/suspendSchema/resumeSchema. */
	chain: ReturnType<
		typeof createWorkflowChain<
			InputSchema,
			ResultSchema,
			SuspendSchema,
			ResumeSchema
		>
	>;
	/** Agnostic runtime resources (embedder, persistent vector cache). */
	resources?: WorkflowResources;
	/** Resolved project stability/resource config (legacy alias for resources + config). */
	stability?: WorkflowStabilityConfig;
} & (undefined extends Config
	? {
			/** Free-form project configuration bag from aqven.config.ts. */
			config?: Exclude<Config, undefined>;
		}
	: {
			/** Parsed and defaulted workflow configuration from `defineWorkflow({ config })`. */
			config: Config;
		});

interface ErasedWorkflowContext {
	chain: {
		run: (input: never) => Promise<{ result?: unknown }>;
	};
	resources?: WorkflowResources;
	config?: Record<string, unknown>;
	stability?: WorkflowStabilityConfig;
}

export interface DefinedWorkflow<
	Deps = Record<string, unknown>,
	InputSchema extends z.ZodTypeAny = z.ZodType,
	ResultSchema extends z.ZodTypeAny = z.ZodType,
	ConfigSchema extends z.ZodTypeAny | undefined = z.ZodTypeAny | undefined,
	Id extends string = string,
	SuspendSchema extends z.ZodTypeAny | undefined = z.ZodTypeAny | undefined,
	ResumeSchema extends z.ZodTypeAny | undefined = z.ZodTypeAny | undefined,
> {
	id?: Id;
	name?: string;
	input?: InputSchema;
	result?: ResultSchema;
	suspendSchema?: SuspendSchema;
	resumeSchema?: ResumeSchema;
	config?: ConfigSchema;
	inferences: Record<string, unknown>;
	/** Erased registry view; the runtime preconfigures chain from this definition. */
	build(deps: Deps, ctx: ErasedWorkflowContext): unknown;
}

type ResolvedWorkflowConfig<ConfigSchema> = ConfigSchema extends z.ZodTypeAny
	? z.infer<ConfigSchema>
	: Record<string, unknown> | undefined;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveWorkflowConfig(
	workflowId: string | undefined,
	schema: z.ZodTypeAny | undefined,
	rawConfig: Record<string, unknown> | undefined,
): Record<string, unknown> | unknown {
	const base = isPlainRecord(rawConfig) ? rawConfig : {};
	const probes = isPlainRecord(base.probes) ? base.probes : undefined;
	const probeOverride =
		workflowId && probes && isPlainRecord(probes[workflowId])
			? probes[workflowId]
			: undefined;
	const { probes: _ignoredProbes, ...restBase } = base;
	const merged = probeOverride ? { ...restBase, ...probeOverride } : restBase;
	if (!schema) {
		return rawConfig === undefined && !probeOverride ? undefined : merged;
	}
	return schema.parse(merged);
}

export function defineWorkflow<
	Inferences extends Record<string, AnyInferenceEntry>,
	InputSchema extends z.ZodTypeAny = z.ZodUnknown,
	ResultSchema extends z.ZodTypeAny = z.ZodAny,
	ConfigSchema extends z.ZodTypeAny | undefined = undefined,
	const Id extends string = string,
	SuspendSchema extends z.ZodTypeAny = z.ZodAny,
	ResumeSchema extends z.ZodTypeAny = z.ZodAny,
>(config: {
	id?: Id;
	name?: string;
	input?: InputSchema;
	result?: ResultSchema;
	suspendSchema?: SuspendSchema;
	resumeSchema?: ResumeSchema;
	config?: ConfigSchema;
	inferences: Inferences;
	build: (
		deps: MaterializedInferences<Inferences>,
		ctx: WorkflowContext<
			InputSchema,
			ResultSchema,
			ResolvedWorkflowConfig<ConfigSchema>,
			SuspendSchema,
			ResumeSchema
		>,
	) => unknown;
}): DefinedWorkflow<
	MaterializedInferences<Inferences>,
	InputSchema,
	ResultSchema,
	ConfigSchema,
	Id,
	SuspendSchema,
	ResumeSchema
>;
export function defineWorkflow<
	Deps = Record<string, unknown>,
	InputSchema extends z.ZodTypeAny = z.ZodUnknown,
	ResultSchema extends z.ZodTypeAny = z.ZodAny,
	ConfigSchema extends z.ZodTypeAny | undefined = undefined,
	const Id extends string = string,
	SuspendSchema extends z.ZodTypeAny = z.ZodAny,
	ResumeSchema extends z.ZodTypeAny = z.ZodAny,
>(config: {
	id?: Id;
	name?: string;
	input?: InputSchema;
	result?: ResultSchema;
	suspendSchema?: SuspendSchema;
	resumeSchema?: ResumeSchema;
	config?: ConfigSchema;
	inferences: Record<string, unknown>;
	build: (
		deps: Deps,
		ctx: WorkflowContext<
			InputSchema,
			ResultSchema,
			ResolvedWorkflowConfig<ConfigSchema>,
			SuspendSchema,
			ResumeSchema
		>,
	) => unknown;
}): DefinedWorkflow<
	Deps,
	InputSchema,
	ResultSchema,
	ConfigSchema,
	Id,
	SuspendSchema,
	ResumeSchema
>;
export function defineWorkflow(config: {
	id?: string;
	name?: string;
	input?: z.ZodTypeAny;
	result?: z.ZodTypeAny;
	suspendSchema?: z.ZodTypeAny;
	resumeSchema?: z.ZodTypeAny;
	config?: z.ZodTypeAny;
	inferences: Record<string, unknown>;
	build: (
		deps: never,
		// biome-ignore lint/suspicious/noExplicitAny: erased implementation boundary over typed ConfigSchema overloads
		ctx: WorkflowContext<any, any, any, any, any>,
	) => unknown;
}): DefinedWorkflow<
	never,
	z.ZodTypeAny,
	z.ZodTypeAny,
	z.ZodTypeAny | undefined
> {
	const configSchema = config.config;
	return {
		id: config.id,
		name: config.name,
		input: config.input,
		result: config.result,
		...(config.suspendSchema !== undefined
			? { suspendSchema: config.suspendSchema }
			: {}),
		...(config.resumeSchema !== undefined
			? { resumeSchema: config.resumeSchema }
			: {}),
		...(configSchema !== undefined ? { config: configSchema } : {}),
		inferences: config.inferences,
		build: ((deps: never, ctx: ErasedWorkflowContext) => {
			const resolvedConfig = resolveWorkflowConfig(
				config.id,
				configSchema,
				ctx.config,
			);
			return config.build(deps, {
				...(ctx as unknown as WorkflowContext<z.ZodTypeAny, z.ZodTypeAny>),
				...(resolvedConfig === undefined ? {} : { config: resolvedConfig }),
				// biome-ignore lint/suspicious/noExplicitAny: erased internal boundary
			} as WorkflowContext<any, any, any, any, any>);
		}) as DefinedWorkflow<
			never,
			z.ZodTypeAny,
			z.ZodTypeAny,
			z.ZodTypeAny | undefined
		>["build"],
	};
}
