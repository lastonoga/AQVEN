import type { DatasetRef, DefinedWorkflow } from "@aqven/patterns";
import type { GoldenTargets } from "@aqven/shared";
import type { z } from "zod";
import { type BoundCheckNamespace, createBoundCheck } from "./checks";
import { type EvaluateComponents, evaluateProbe } from "./components";
import { RuntimeConfigError } from "./errors";
import { type BoundMetricNamespace, createBoundMetric } from "./metrics";
import type { CustomPartitionSpec } from "./partition";
import type { ProbeDefinition, ProbeEvaluateContext } from "./runtime";
import type { StabilitySpec } from "./stability";

export type WorkflowInputOf<W> = W extends { input?: infer InputSchema }
	? NonNullable<InputSchema> extends { _zod: { output: infer Out } }
		? Out
		: unknown
	: unknown;

export type WorkflowResultOf<W> = W extends { result?: infer ResultSchema }
	? NonNullable<ResultSchema> extends { _zod: { output: infer Out } }
		? Out
		: unknown
	: unknown;

/** Typed partition specification with `clusterBy` autocompletion against `keyof TItem`. */
export type TypedPartitionByItemFields<
	TItem extends Record<string, unknown> = Record<string, unknown>,
> = {
	of?: string;
	discriminatorField?: [TItem] extends [never]
		? string
		: (keyof TItem & string) | (string & {});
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
	StabilitySpec<TResult, TItem>,
	"items" | "identity" | "fields" | "partition"
> & {
	schema?: z.ZodType;
	items: (result: TResult) => TItem[];
	fields?: Partial<
		Record<
			keyof TItem & string,
			StabilitySpec<TResult, TItem>["fields"] extends
				| Record<string, infer F>
				| undefined
				? F
				: never
		>
	> &
		NonNullable<StabilitySpec<TResult, TItem>["fields"]>;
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
	targets?: GoldenTargets;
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

export interface BoundEvaluateHelpers<TResult = unknown, TInput = unknown> {
	check: BoundCheckNamespace<TResult, TInput>;
	metric: BoundMetricNamespace<TResult, TInput>;
}

export type DeclarativeEvaluateContext<
	TResult = unknown,
	TInput = unknown,
> = ProbeEvaluateContext & BoundEvaluateHelpers<TResult, TInput>;

const IMPERATIVE_EVALUATE = Symbol.for("@aqven/runtime/imperativeEvaluate");

function isThenable(value: unknown): value is PromiseLike<unknown> {
	return (
		(typeof value === "object" || typeof value === "function") &&
		value !== null &&
		typeof (value as { then?: unknown }).then === "function"
	);
}

function isEvaluateComponentsObject(
	value: unknown,
): value is EvaluateComponents<unknown, unknown> {
	return (
		typeof value === "object" &&
		value !== null &&
		!isThenable(value) &&
		("checks" in value || "metrics" in value || "artifacts" in value)
	);
}

export function resolveProbeEvaluate<TResult, TInput>(
	evaluate: NonNullable<
		DeclarativeProbeConfig<{ id?: string }, TInput, TResult>["evaluate"]
	>,
): ProbeDefinition["evaluate"] {
	if (typeof evaluate !== "function") {
		return evaluateProbe(evaluate);
	}
	if (
		"components" in evaluate &&
		(evaluate as { components?: unknown }).components !== undefined
	) {
		return evaluate as unknown as ProbeDefinition["evaluate"];
	}
	if (evaluate.constructor?.name !== "AsyncFunction") {
		const dryHelpers = Object.defineProperties(
			{
				check: createBoundCheck(),
				metric: createBoundMetric(),
			},
			{
				journal: {
					get() {
						throw IMPERATIVE_EVALUATE;
					},
				},
				runId: {
					get() {
						throw IMPERATIVE_EVALUATE;
					},
				},
				result: {
					get() {
						throw IMPERATIVE_EVALUATE;
					},
				},
				input: {
					get() {
						throw IMPERATIVE_EVALUATE;
					},
				},
			},
		);
		try {
			const probed = (evaluate as (arg: unknown) => unknown)(dryHelpers);
			if (isThenable(probed)) {
				Promise.resolve(probed).catch(() => {});
			} else if (isEvaluateComponentsObject(probed)) {
				return evaluateProbe(probed);
			}
		} catch (err) {
			if (err !== IMPERATIVE_EVALUATE) {
				throw err;
			}
		}
	}
	return async (ctx: ProbeEvaluateContext) => {
		const out = (evaluate as (arg: unknown) => unknown)({
			...ctx,
			check: createBoundCheck(),
			metric: createBoundMetric(),
		});
		const resolved = await out;
		if (isEvaluateComponentsObject(resolved)) {
			await evaluateProbe(resolved)(ctx);
		}
	};
}

/**
 * Typed declarative probe specification: infers workflow input and result types
 * across `prepareInput`, `stability`, `golden.adapt`, `resume`, and `evaluate`
 * (no `result as T` casts required). `id` defaults to `workflow.id` when omitted.
 * Plain `{ checks, metrics, artifacts }` objects or `({ check, metric }) => ({ ... })`
 * factories passed to `evaluate` are wrapped automatically with `evaluateProbe`.
 */
export interface DeclarativeProbeConfig<
	W extends { id?: string },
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
		| ((
				ctx: DeclarativeEvaluateContext<TResult, TInput>,
		  ) =>
				| Promise<void>
				| Promise<EvaluateComponents<TResult, TInput>>
				| EvaluateComponents<TResult, TInput>)
		| EvaluateComponents<TResult, TInput>;
}

/**
 * Define a declarative probe (infers `Result`, `Input`, and `TItem` from
 * `workflow` and `stability.items`).
 */
export function defineProbe<
	W extends { id?: string },
	TItem extends Record<string, unknown> = Record<string, unknown>,
>(
	config: DeclarativeProbeConfig<
		W,
		WorkflowInputOf<W>,
		WorkflowResultOf<W>,
		TItem
	>,
): ProbeDefinition<WorkflowInputOf<W>, WorkflowResultOf<W>> {
	const { evaluate, golden, id, ...rest } = config;
	const resolvedId = id ?? config.workflow?.id;
	if (!resolvedId) {
		throw new RuntimeConfigError(
			"defineProbe requires either probe.id or workflow.id",
		);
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
					evaluate: resolveProbeEvaluate(evaluate),
				}),
	} as unknown as ProbeDefinition<WorkflowInputOf<W>, WorkflowResultOf<W>>;
}
