import {
	type Agent as VoltAgent,
	andAgent as voltAndAgent,
	andThen as voltAndThen,
} from "@voltagent/core";
import { buildCriticLoop } from "../critic-loop";
import { type DivergentConfig, buildDivergent } from "../divergent";
import { PatternConfigError } from "../errors";
import type { InferenceDefinition } from "../inference/index";
import { type MergeRuntimeResources, buildMerge } from "../merge";
import {
	chainSteps,
	instrumentFuncStep,
	instrumentLoop,
	summarizeInferenceForGraph,
	wrapNativeStep,
} from "./instrumentation";
import {
	type ChainRuntimeState,
	enrichStepContext,
	isPlainRecord,
} from "./step-context";

interface NativeChainLike {
	andThen: (step: never) => unknown;
	andAll: (step: never) => unknown;
	andDoUntil: (step: never) => unknown;
}

export function appendAgentStep(
	target: unknown,
	args: unknown[],
	chainState: ChainRuntimeState,
): void {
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
			throw new PatternConfigError(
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
		return;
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
}

export function appendDivergentSteps(
	target: NativeChainLike,
	stepConfig: DivergentConfig<unknown>,
	chainState: ChainRuntimeState,
): void {
	const { steps, result } = buildDivergent(stepConfig as never);
	if (chainState.firstStepId === undefined) {
		chainState.firstStepId = stepConfig.id;
	}
	chainState.stepResultAliases.set(stepConfig.id, `${stepConfig.id}-result`);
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
		const native = voltAndThen(instrumented as never) as unknown as Record<
			string,
			unknown
		>;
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
}

export function appendMergeSteps(
	target: NativeChainLike,
	stepConfig: Record<string, unknown>,
	chainState: ChainRuntimeState,
	resources?: MergeRuntimeResources,
): void {
	const { prepare, merge } = buildMerge(stepConfig as never, resources);
	if (prepare) {
		target.andThen(instrumentFuncStep(prepare, chainState) as never);
	}
	target.andThen(instrumentFuncStep(merge, chainState) as never);
}

export function appendCriticLoopSteps(
	target: NativeChainLike,
	stepConfig: Record<string, unknown>,
	chainState: ChainRuntimeState,
): void {
	const id = String(stepConfig.id ?? "critic-loop");
	const { initial, loop, finalize } = buildCriticLoop(stepConfig as never);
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
					? (loop.steps as Array<Record<string, unknown>>).map((inner) => {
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
						})
					: loop.steps,
			}
		: undefined;
	chainState.stepResultAliases.set(id, `${id}-finalize`);
	target.andThen(instrumentFuncStep(enrichedInitial, chainState) as never);
	if (enrichedLoop) {
		target.andDoUntil(instrumentLoop(enrichedLoop) as never);
	}
	target.andThen(instrumentFuncStep(finalize, chainState) as never);
}
