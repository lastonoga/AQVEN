import { classifyError, currentScope } from "@aqven/core";
import type { Agent, AgentModelValue } from "@voltagent/core";
import type { ModelMessage } from "ai";
import { Output } from "ai";
import type { z } from "zod";
import {
	isAgentInstance,
	isRecord,
	resolveToolLoopExecutionConfig,
} from "./agent";
import {
	buildValidateValidator,
	createDeclaredInference,
	mergeInferenceOverrides,
	registerPreparedInference,
	resolveInferenceExecution,
	resolveRawAgent,
	resolveRawOutput,
} from "./contract";
import {
	agentSupportsDeferredLocalFileUrls,
	appendRepairFeedbackToMessages,
	prepareInitialRoundMessages,
} from "./media-loader";
import { normalizePromptSpec, renderPrompt } from "./prompt";
import { buildRepairFeedback, repairIssuesOf } from "./repair-hints";
import { buildProviderOutputSchema } from "./schema-sanitize";
import type {
	AgentFactoryContext,
	DeclarativeInferenceBase,
	DeclarativeInferenceConfig,
	DeclaredInference,
	DefinedAgent,
	InferenceDefinition,
	InferenceResult,
	InferenceRunOptions,
	InferenceSpec,
	PlatformAgentConfig,
	PreparedInferenceExecution,
	RunnableInferenceDefinition,
} from "./types";

interface GenerationResultLike {
	output?: unknown;
	text?: unknown;
	usage?: unknown;
	totalUsage?: unknown;
	response?: unknown;
	providerMetadata?: unknown;
}

function finiteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

/** Sum numeric usage leaves (tokens AND provider raw cost), preserve metadata. */
function sumUsageValues(left: unknown, right: unknown): unknown {
	const leftNumber = finiteNumber(left);
	const rightNumber = finiteNumber(right);
	if (leftNumber || rightNumber) {
		return (leftNumber ? left : 0) + (rightNumber ? right : 0);
	}
	if (isRecord(left) || isRecord(right)) {
		const leftRecord = isRecord(left) ? left : {};
		const rightRecord = isRecord(right) ? right : {};
		const keys = new Set([
			...Object.keys(leftRecord),
			...Object.keys(rightRecord),
		]);
		return Object.fromEntries(
			[...keys].map((key) => [
				key,
				sumUsageValues(leftRecord[key], rightRecord[key]),
			]),
		);
	}
	return right === undefined ? left : right;
}

function sumRoundUsages(usages: unknown[]): unknown {
	const present = usages.filter((usage) => usage !== undefined);
	if (present.length === 0) return undefined;
	return present.slice(1).reduce(sumUsageValues, present[0]);
}

function stringifyRawOutput(value: unknown): string | undefined {
	if (typeof value === "string") return value;
	if (value === undefined) return undefined;
	try {
		return JSON.stringify(value) ?? String(value);
	} catch {
		return String(value);
	}
}

function rawOutputOfResult(result: GenerationResultLike): string | undefined {
	return typeof result.text === "string" && result.text.length > 0
		? result.text
		: stringifyRawOutput(result.output);
}

function rawOutputOfError(error: unknown): string | undefined {
	return isRecord(error) && typeof error.text === "string"
		? error.text
		: undefined;
}

export function defineInference<I, O>(
	ctx: AgentFactoryContext,
	spec: InferenceSpec<I, O>,
): RunnableInferenceDefinition<I, O>;
export function defineInference<
	I = unknown,
	O = unknown,
	const Template extends string = string,
>(
	spec: DeclarativeInferenceBase<I, O, Template> & { agent: Agent },
): RunnableInferenceDefinition<I, O>;
export function defineInference<
	I = unknown,
	O = unknown,
	const Template extends string = string,
>(
	spec: DeclarativeInferenceBase<I, O, Template> & {
		agent: PlatformAgentConfig | DefinedAgent;
	},
): DeclaredInference<I, O>;
export function defineInference<
	I = unknown,
	O = unknown,
	const Template extends string = string,
>(
	spec: DeclarativeInferenceBase<I, O, Template> & {
		model: AgentModelValue | object;
		agent?: never;
	},
): DeclaredInference<I, O>;
export function defineInference<I, O>(
	spec: InferenceSpec<I, O>,
): RunnableInferenceDefinition<I, O>;
export function defineInference<I, O>(
	ctxOrConfig:
		| AgentFactoryContext
		| DeclarativeInferenceConfig<I, O>
		| InferenceSpec<I, O>,
	maybeSpec?: InferenceSpec<I, O>,
): RunnableInferenceDefinition<I, O> | DeclaredInference<I, O> {
	const rawSpec = (maybeSpec ?? ctxOrConfig) as InferenceSpec<I, O>;
	const ctx = maybeSpec ? (ctxOrConfig as AgentFactoryContext) : undefined;
	const resolvedAgent = resolveRawAgent(rawSpec);
	if (!ctx && !isAgentInstance(resolvedAgent)) {
		return createDeclaredInference(rawSpec);
	}
	const spec: InferenceSpec<I, O> = {
		...rawSpec,
		agent: resolvedAgent,
		output: resolveRawOutput(rawSpec),
	};
	const agent = isAgentInstance(resolvedAgent)
		? resolvedAgent
		: (ctx as AgentFactoryContext).agent(resolvedAgent as PlatformAgentConfig);
	const promptSpec = normalizePromptSpec(spec.prompt);
	const prompt = renderPrompt(promptSpec);
	const effectiveValidators = [
		...(spec.validators ?? []),
		...(spec.validate ? [buildValidateValidator(spec.validate)] : []),
	];
	const maxRepairRounds = spec.repair?.maxRounds ?? spec.maxRounds ?? 2;
	const agentDisablesRetries =
		!isAgentInstance(resolvedAgent) &&
		((resolvedAgent as PlatformAgentConfig).retryPolicy === "none" ||
			(resolvedAgent as PlatformAgentConfig).maxRetries === 0);
	const maxTruncatedRetries =
		spec.retry?.truncated ?? (agentDisablesRetries ? 0 : 1);

	const prepareExecution = (
		rawInput: I,
		promptOverride?: string,
	): Promise<PreparedInferenceExecution<I, O>> =>
		resolveInferenceExecution(
			spec,
			prompt,
			effectiveValidators,
			rawInput,
			promptOverride,
		);

	async function runDetailed(
		rawInput: I,
		options?: InferenceRunOptions,
	): Promise<InferenceResult<O>> {
		const {
			input,
			schema: schemaWithValidators,
			rawAllowedSets,
			fullPrompt,
		} = await prepareExecution(rawInput, options?.promptOverride);
		if (rawAllowedSets && Object.keys(rawAllowedSets).length > 0) {
			try {
				const scope = currentScope();
				await scope?.journal?.emit?.(scope.runId, "allowed_sets", {
					stage: scope.stage ?? null,
					itemKey: scope.itemKey ?? null,
					stepRowId: scope.stepRowId ?? null,
					sets: rawAllowedSets,
				});
			} catch {
				// best-effort: journaling must never fail inference execution
			}
		}
		const providerOutputSchema = buildProviderOutputSchema(
			schemaWithValidators as z.ZodType<unknown>,
		);
		const roundUsages: unknown[] = [];
		let repairRound = 0;
		let truncatedRound = 0;
		let roundPrompt = fullPrompt;
		let roundMessages = await prepareInitialRoundMessages(
			spec.messages,
			input,
			fullPrompt,
			options,
			{
				deferFileReads:
					agentSupportsDeferredLocalFileUrls(agent) ||
					agentSupportsDeferredLocalFileUrls(resolvedAgent),
			},
		);
		const systemExtra =
			options?.system ?? (options?.systemPrompt ? fullPrompt : undefined);

		let latestToolLoopMessages: ModelMessage[] | undefined;
		const {
			mergedTools,
			toolsOrSubAgentsActive,
			explicitCallMaxSteps,
			guardedPrepareStep,
		} = await resolveToolLoopExecutionConfig({
			agent,
			resolvedAgent,
			spec,
			input,
			options,
			onToolLoopMessages: (messages) => {
				latestToolLoopMessages = messages;
			},
		});

		let previousRawOutput: string | undefined;
		let forceFinalSchemaTurn = false;
		for (;;) {
			let result: GenerationResultLike | undefined;
			try {
				if (!forceFinalSchemaTurn) {
					latestToolLoopMessages = undefined;
				}
				result = (await agent.generateText(roundMessages ?? roundPrompt, {
					...spec.callOptions,
					...options?.callOptions,
					...(mergedTools !== undefined && !forceFinalSchemaTurn
						? { tools: mergedTools }
						: {}),
					...(forceFinalSchemaTurn
						? { maxSteps: 1, activeTools: [], toolChoice: "none" }
						: explicitCallMaxSteps !== undefined
							? { maxSteps: explicitCallMaxSteps }
							: {}),
					...(guardedPrepareStep !== undefined && !forceFinalSchemaTurn
						? { prepareStep: guardedPrepareStep }
						: {}),
					...(systemExtra !== undefined ? { system: systemExtra } : {}),
					output: Output.object({ schema: providerOutputSchema as never }),
				} as never)) as GenerationResultLike;
				forceFinalSchemaTurn = false;
				previousRawOutput = rawOutputOfResult(result) ?? previousRawOutput;
				const roundUsage = result.totalUsage ?? result.usage;
				roundUsages.push(roundUsage);
				const output = schemaWithValidators.parse(result.output) as O;
				return {
					output,
					usage:
						repairRound > 0 || truncatedRound > 0
							? sumRoundUsages(roundUsages)
							: roundUsage,
					response: result.response,
					providerMetadata: result.providerMetadata,
				};
			} catch (error) {
				if (result === undefined) {
					const errorUsage = isRecord(error)
						? (error.totalUsage ??
							error.usage ??
							(isRecord(error.metadata) ? error.metadata.usage : undefined))
						: undefined;
					if (errorUsage !== undefined) roundUsages.push(errorUsage);
					previousRawOutput = rawOutputOfError(error) ?? previousRawOutput;
				}
				const classified = classifyError(error);
				if (
					toolsOrSubAgentsActive &&
					!forceFinalSchemaTurn &&
					latestToolLoopMessages !== undefined &&
					classified.class === "parse"
				) {
					const finalizedHistory: ModelMessage[] = [
						...latestToolLoopMessages,
						...(previousRawOutput && previousRawOutput.trim().length > 0
							? [
									{
										role: "assistant" as const,
										content: previousRawOutput,
									},
								]
							: []),
						{
							role: "user" as const,
							content:
								"Tool execution is complete. Return only the final JSON object strictly matching the required output schema.",
						},
					];
					roundMessages = finalizedHistory;
					forceFinalSchemaTurn = true;
					continue;
				}
				if (classified.class === "truncated") {
					if (truncatedRound >= maxTruncatedRetries) {
						throw error;
					}
					truncatedRound += 1;
					const scope = currentScope();
					if (scope?.journal?.emit) {
						await scope.journal.emit(scope.runId, "llm_retry", {
							class: classified.class,
							retryable: classified.retryable,
							message: classified.message,
							stage: scope.stage,
							itemKey: scope.itemKey,
							stepRowId: scope.stepRowId ?? null,
							attempt: truncatedRound,
							maxRetries: maxTruncatedRetries,
							retryBudget: "bounded",
							details: {
								repair: false,
								round: truncatedRound,
							},
						});
					}
					continue;
				}
				const repairable =
					classified.class === "schema_validation" ||
					classified.class === "parse";
				if (!repairable || repairRound >= maxRepairRounds) {
					throw error;
				}
				repairRound += 1;
				const issues = repairIssuesOf(
					error,
					classified.class,
					classified.message,
				);
				const scope = currentScope();
				if (scope?.journal?.emit) {
					await scope.journal.emit(scope.runId, "llm_retry", {
						class: classified.class,
						retryable: classified.retryable,
						message: classified.message,
						stage: scope.stage,
						itemKey: scope.itemKey,
						stepRowId: scope.stepRowId ?? null,
						details: {
							repair: true,
							round: repairRound,
							issuesCount: issues.length,
							issues,
							issuesTop: issues,
						},
					});
				}
				const feedback = buildRepairFeedback({
					errorClass: classified.class,
					issues,
					rawOutput: previousRawOutput,
					schemaCtx: {
						rawOutputSpec: spec.output,
						resolvedSchema: schemaWithValidators as z.ZodType<unknown>,
						rawAllowedSets,
					},
				});
				if (roundMessages) {
					roundMessages = appendRepairFeedbackToMessages(
						roundMessages,
						Boolean(spec.messages),
						repairRound,
						feedback,
					);
				} else {
					roundPrompt = fullPrompt + feedback;
				}
			}
		}
	}
	const withFn = (
		overrides: Partial<InferenceSpec<I, O>>,
	): RunnableInferenceDefinition<I, O> => {
		const merged = mergeInferenceOverrides(spec, overrides);
		const effective = {
			...merged,
			...(overrides.agent === undefined ? { agent } : {}),
		};
		return ctx ? defineInference(ctx, effective) : defineInference(effective);
	};
	const definition: RunnableInferenceDefinition<I, O> = {
		...(spec.id !== undefined ? { id: spec.id } : {}),
		agent,
		prompt,
		promptSpec,
		...(spec.messages !== undefined ? { messages: spec.messages } : {}),
		input: spec.input,
		output: spec.output as InferenceDefinition<I, O>["output"],
		...(spec.allowedSets !== undefined
			? { allowedSets: spec.allowedSets }
			: {}),
		...(effectiveValidators.length > 0
			? { validators: effectiveValidators }
			: {}),
		...(spec.tools !== undefined ? { tools: spec.tools } : {}),
		...(spec.mcp !== undefined ? { mcp: spec.mcp } : {}),
		...(spec.maxSteps !== undefined ? { maxSteps: spec.maxSteps } : {}),
		callOptions: spec.callOptions,
		runDetailed,
		run: async (input, options) => (await runDetailed(input, options)).output,
		with: withFn,
		withOverrides: withFn,
	};
	registerPreparedInference(definition, (rawInput, promptOverride) =>
		prepareExecution(rawInput as I, promptOverride),
	);
	return definition;
}
