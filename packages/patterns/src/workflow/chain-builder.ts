import {
	type WorkflowConfig,
	andForEach as voltAndForEach,
	andGuardrail as voltAndGuardrail,
	andMap as voltAndMap,
	andTap as voltAndTap,
	createWorkflowChain as voltCreateWorkflowChain,
} from "@voltagent/core";
import type { z } from "zod";
import type { DivergentConfig } from "../divergent";
import type { MergeRuntimeResources } from "../merge";
import {
	createStepSuspendController,
	resolveForEachConcurrency,
} from "../step";
import type { SubWorkflowOptions } from "./chain-types";
import type { TypedWorkflowChain } from "./fluent-chain-types";
import {
	chainSteps,
	instrumentForEach,
	instrumentFuncStep,
	instrumentLoop,
	normalizeRawNativeStep,
	resolveExplicitStepConcurrency,
	wrapNativeStep,
} from "./instrumentation";
import {
	appendAgentStep,
	appendCriticLoopSteps,
	appendDivergentSteps,
	appendMergeSteps,
} from "./pattern-steps";
import {
	type ChainRuntimeState,
	enrichStepContext,
	isPlainRecord,
} from "./step-context";
import {
	createDurableSubWorkflowStep,
	resolveSubWorkflow,
} from "./sub-workflow";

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
					appendAgentStep(target, args, chainState);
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
					appendDivergentSteps(target, stepConfig, chainState);
					return receiver;
				};
			}
			if (prop === "andMerge") {
				return (stepConfig: Record<string, unknown>) => {
					appendMergeSteps(target, stepConfig, chainState, resources);
					return receiver;
				};
			}
			if (prop === "andCriticLoop") {
				return (stepConfig: Record<string, unknown>) => {
					appendCriticLoopSteps(target, stepConfig, chainState);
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
