import { type ConcurrencyPolicy, currentScope, withScope } from "@aqven/core";
import { andThen as voltAndThen } from "@voltagent/core";
import { z } from "zod";
import { isWithCompleteness } from "../allowed";
import type { InferenceDefinition } from "../inference/index";
import type { MergeRuntimeResources } from "../merge";
import {
	PULL_GATED_SYMBOL,
	createPullBackpressureGate,
	isWorkflowControlSignal,
	journaled,
	resolveForEachConcurrency,
} from "../step";
import type { ForEachExtras, StepExtras } from "./chain-types";
import {
	type ChainRuntimeState,
	applyHitlSchemaValidation,
	defaultItemKey,
	enrichStepContext,
	errorMessage,
	isPlainRecord,
} from "./step-context";
import {
	createDurableSubWorkflowStep,
	resolveSubWorkflow,
} from "./sub-workflow";

export function chainSteps(target: unknown): Record<string, unknown>[] {
	return (target as { steps: Record<string, unknown>[] }).steps;
}

export function wrapNativeStep(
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

export function instrumentFuncStep(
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

export function normalizeRawNativeStep(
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

export function resolveExplicitStepConcurrency(
	config: Record<string, unknown>,
): number | ConcurrencyPolicy | undefined {
	if (config.kind === "foreach") {
		return config.concurrency !== config.__implicitConcurrency
			? (config.concurrency as number | ConcurrencyPolicy | undefined)
			: (config.explicitConcurrency as number | ConcurrencyPolicy | undefined);
	}
	return config.concurrency as number | ConcurrencyPolicy | undefined;
}

export function instrumentForEach(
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
function extractCriticLoopIteration(
	data: unknown,
	stepIndex: number,
): number | undefined {
	if (!data || typeof data !== "object") return undefined;
	const currentStep = (
		data as { currentStep?: { stage?: unknown; iteration?: unknown } }
	).currentStep;
	if (
		!currentStep ||
		typeof currentStep !== "object" ||
		typeof currentStep.iteration !== "number"
	) {
		return undefined;
	}
	return stepIndex === 0
		? currentStep.iteration + 1
		: Math.max(1, currentStep.iteration);
}

function resolveExecutionRunToken(state: unknown): object | undefined {
	if (!state || typeof state !== "object") return undefined;
	const rec = state as {
		signal?: unknown;
		startAt?: unknown;
		workflowContext?: unknown;
	};
	if (rec.signal && typeof rec.signal === "object") return rec.signal;
	if (rec.startAt && typeof rec.startAt === "object") return rec.startAt;
	if (rec.workflowContext && typeof rec.workflowContext === "object") {
		return rec.workflowContext;
	}
	return undefined;
}

export function instrumentLoop(
	config: Record<string, unknown> & StepExtras,
): Record<string, unknown> {
	const { step, steps, pattern, ...rest } = config as {
		step?: Record<string, unknown>;
		steps?: Record<string, unknown>[];
		pattern?: string;
	} & Record<string, unknown>;
	const id = String(rest.id ?? "loop");
	const iterationsByRun = new WeakMap<object, number>();
	let fallbackIteration = 0;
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
			execute: async (context: { data: unknown; state?: unknown }) => {
				const runToken = resolveExecutionRunToken(context.state);
				const dataAttempt = (context.data as { attempt?: unknown } | undefined)
					?.attempt;
				const criticIter =
					pattern === "critic-loop"
						? extractCriticLoopIteration(context.data, index)
						: undefined;
				let currentIteration: number;
				if (typeof dataAttempt === "number") {
					currentIteration = dataAttempt;
					if (runToken) {
						iterationsByRun.set(runToken, currentIteration);
					} else {
						fallbackIteration = currentIteration;
					}
				} else if (criticIter !== undefined) {
					currentIteration = criticIter;
					if (runToken) {
						iterationsByRun.set(runToken, currentIteration);
					}
				} else if (runToken) {
					const prev = iterationsByRun.get(runToken) ?? 0;
					currentIteration = index === 0 || prev === 0 ? prev + 1 : prev;
					iterationsByRun.set(runToken, currentIteration);
				} else {
					if (index === 0 || fallbackIteration === 0) {
						fallbackIteration += 1;
					}
					currentIteration = fallbackIteration;
				}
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

export function summarizeInferenceForGraph(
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
