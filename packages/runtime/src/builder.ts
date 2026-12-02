import type { DatasetRef, DefinedWorkflow } from "@aqven/patterns";
import type { z } from "zod";
import { type EvaluateComponents, evaluateProbe } from "./components";
import type { CustomPartitionSpec } from "./partition";
import type { ProbeDefinition, ProbeEvaluateContext } from "./runtime";
import type { StabilitySpec } from "./stability";

export type WorkflowInputOf<W> = W extends DefinedWorkflow<
	// biome-ignore lint/suspicious/noExplicitAny: workflow Deps is contravariant
	any,
	infer InputSchema,
	// biome-ignore lint/suspicious/noExplicitAny: workflow ResultSchema is covariant
	any
>
	? z.infer<InputSchema>
	: unknown;

export type WorkflowResultOf<W> = W extends DefinedWorkflow<
	// biome-ignore lint/suspicious/noExplicitAny: workflow Deps is contravariant
	any,
	// biome-ignore lint/suspicious/noExplicitAny: workflow InputSchema is unused here
	any,
	infer ResultSchema
>
	? z.infer<ResultSchema>
	: unknown;

/** Typed partition specification with `clusterBy` autocompletion against `keyof TItem`. */
export type TypedPartitionByItemFields<
	TItem extends Record<string, unknown> = Record<string, unknown>,
> = {
	of: string;
	clusterBy: [TItem] extends [never]
		? string | readonly string[]
		:
				| (keyof TItem & string)
				| readonly (keyof TItem & string)[]
				| (string & {})
				| readonly (string & {})[];
};

export type TypedStabilitySpec<
	TResult = unknown,
	TItem extends Record<string, unknown> = Record<string, unknown>,
> = Omit<
	StabilitySpec<TResult>,
	"items" | "identity" | "fields" | "partition"
> & {
	items: (result: TResult) => TItem[];
	fields?: Partial<
		Record<
			keyof TItem & string,
			StabilitySpec<TResult>["fields"] extends
				| Record<string, infer F>
				| undefined
				? F
				: never
		>
	> &
		NonNullable<StabilitySpec<TResult>["fields"]>;
	identity?: [TItem] extends [never]
		? string | ((fields: Record<string, unknown>) => string)
		: (keyof TItem & string) | (string & {}) | ((fields: TItem) => string);
	partition?: TypedPartitionByItemFields<TItem> | CustomPartitionSpec;
};

export interface DeclarativeGoldenConfig<
	TItem extends Record<string, unknown> = Record<string, unknown>,
> {
	set?: string;
	file?: string;
	/** Adapt a golden payload into the same shape produced by `stability.items`. */
	adapt?: (
		// biome-ignore lint/suspicious/noExplicitAny: allows callers to annotate a narrower payload shape cleanly
		payload: any,
		itemKey: string,
	) => [TItem] extends [never] ? Record<string, unknown> : NoInfer<TItem>;
	stabilityItemAdapter?: (
		payload: unknown,
		itemKey: string,
	) => Record<string, unknown>;
}

/**
 * Typed declarative probe specification: infers workflow input and result types
 * across `prepareInput`, `stability`, `golden.adapt`, `resume`, and `evaluate`
 * (no `result as T` casts required). `id` defaults to `workflow.id` when omitted.
 * Plain `{ checks, metrics, artifacts }` objects passed to `evaluate` are wrapped
 * automatically with `evaluateProbe`.
 */
export interface DeclarativeProbeConfig<
	// biome-ignore lint/suspicious/noExplicitAny: accepts any concrete DefinedWorkflow
	W extends DefinedWorkflow<any, any, any>,
	TInput = WorkflowInputOf<W>,
	TResult = WorkflowResultOf<W>,
	TItem extends Record<string, unknown> = Record<string, unknown>,
> extends Omit<
		ProbeDefinition,
		| "id"
		| "workflow"
		| "prepareInput"
		| "stability"
		| "golden"
		| "evaluate"
		| "resume"
	> {
	id?: string;
	workflow: W;
	prepareInput?: (ref: DatasetRef) => Promise<TInput>;
	stability?: TypedStabilitySpec<TResult, TItem>;
	golden?: DeclarativeGoldenConfig<TItem>;
	resume?: {
		stepId: string;
		inputData?: (originalResult: TResult, originalInput: TInput) => unknown;
	};
	evaluate?:
		| ((ctx: ProbeEvaluateContext) => Promise<void>)
		| EvaluateComponents<TResult>;
}

/**
 * Define a declarative probe (infers `Result`, `Input`, and `TItem` from
 * `workflow` and `stability.items`).
 */
export function defineProbe<
	// biome-ignore lint/suspicious/noExplicitAny: accepts any concrete DefinedWorkflow
	W extends DefinedWorkflow<any, any, any>,
	TItem extends Record<string, unknown> = Record<string, unknown>,
>(
	config: DeclarativeProbeConfig<
		W,
		WorkflowInputOf<W>,
		WorkflowResultOf<W>,
		TItem
	>,
): ProbeDefinition {
	const { evaluate, golden, id, ...rest } = config;
	const resolvedId = id ?? config.workflow?.id;
	if (!resolvedId) {
		throw new Error("defineProbe requires either probe.id or workflow.id");
	}
	const resolvedGolden = golden
		? {
				...golden,
				...(golden.stabilityItemAdapter || !golden.adapt
					? {}
					: {
							stabilityItemAdapter: golden.adapt as (
								payload: unknown,
								itemKey: string,
							) => Record<string, unknown>,
						}),
			}
		: undefined;
	return {
		...rest,
		id: resolvedId,
		...(resolvedGolden ? { golden: resolvedGolden } : {}),
		...(evaluate === undefined
			? {}
			: {
					evaluate:
						typeof evaluate === "function" ? evaluate : evaluateProbe(evaluate),
				}),
	} as ProbeDefinition;
}
