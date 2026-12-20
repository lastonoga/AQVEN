import type { UIMessage } from "ai";
import {
	PatternConfigError,
	PatternContractError,
	PatternExecutionError,
} from "./errors";
import {
	type InferenceDefinition,
	type InferenceSpec,
	prepareInferenceContract,
} from "./inference";

/** Decision history plus the initial instruction needed for role projection.
 * Later prompts and all inference inputs/messages are journaled per attempt;
 * repeating them here makes every checkpoint grow quadratically. */
export type CriticLoopHistoryEvent<W = unknown, C = unknown> =
	| {
			stage: "initial";
			iteration: number;
			prompt: string;
			output: W;
			origin?: "producer";
	  }
	| {
			stage: "writer";
			iteration: number;
			output: W;
	  }
	| {
			stage: "critic";
			iteration: number;
			output: C;
	  };

export interface CriticRound<W, C> {
	writerOutput: W;
	criticOutput: C;
}

export type CriticLoopOutcome =
	| "approved"
	| "writer_only"
	| "stalled"
	| "exhausted"
	| "stopped";

export interface CriticLoopExit<D = unknown> {
	reason: "writer_only" | "complete" | "stopped";
	outcome: CriticLoopOutcome;
	iterations: number;
	salvaged: boolean;
	description?: D;
}

export interface CriticLoopResult<TState, W, C, D = unknown, TFinal = TState> {
	state: TFinal;
	history: CriticLoopHistoryEvent<W, C>[];
	currentStep: CriticLoopHistoryEvent<W, C>;
	exit: CriticLoopExit<D>;
}

/** Erased inference input at the generic engine boundary; output types remain
 * fully generic. Callers never construct or inspect this type. */
// biome-ignore lint/suspicious/noExplicitAny: required for contravariant inference specs
type AnyInput = any;

/** Reject erased any/unknown writer inputs rather than letting reusable broad
 * annotations bypass the actual InferenceDefinition correlation. */
export type ValidateCriticWriterInput<T> = [
	0 extends 1 & T ? true : unknown extends T ? true : false,
] extends [false]
	? []
	: [never];
export type CriticInferenceInput<T> = T extends {
	run: (input: infer Input) => unknown;
}
	? Input
	: never;
export type CriticWriterRun<Definition, Input, W> = [Definition] extends [
	undefined,
]
	? { run: (input: never) => Promise<W> }
	: { run: (input: Input) => Promise<W> };
export type CriticWriterDefinition<Definition, Input, W> = [
	Definition,
] extends [undefined]
	? CriticWriterRun<Definition, Input, W>
	: Definition & CriticWriterRun<Definition, Input, W>;

interface CallbackContext<TState, W, C, TCurrent = unknown> {
	data: TCurrent;
	state: TState;
	history: CriticLoopHistoryEvent<W, C>[];
	currentStep: CriticLoopHistoryEvent<W, C>;
}

interface InitialWriterInputContext<TCurrent, W, C> {
	data: TCurrent;
	state: undefined;
	history: CriticLoopHistoryEvent<W, C>[];
	currentStep: undefined;
}

type InitialHistoryEvent<W, C> = Extract<
	CriticLoopHistoryEvent<W, C>,
	{ stage: "initial" }
>;
interface CreateStateContext<TCurrent, W, C> {
	data: TCurrent;
	state: undefined;
	history: InitialHistoryEvent<W, C>[];
	currentStep: InitialHistoryEvent<W, C>;
	writerOutput: W;
}

export interface DefaultCriticLoopState<W, C> {
	writerOutput: W;
	critic?: C;
}

export type DefaultCriticStopReason =
	| { reason: "stalled" }
	| { reason: "exhausted" };

interface WriterConfig<
	TState,
	W,
	C,
	D,
	TCurrent = unknown,
	TWriterInput = object,
> {
	inference: InferenceDefinition<AnyInput, W>;
	input: (
		context:
			| CallbackContext<NoInfer<TState>, W, C, TCurrent>
			| InitialWriterInputContext<TCurrent, W, C>,
	) => NoInfer<TWriterInput>;
	apply?: (
		context: CallbackContext<NoInfer<TState>, W, C, TCurrent> & { output: W },
	) => TState | Promise<TState>;
	revisionOverrides?: (
		context: CallbackContext<NoInfer<TState>, W, C, TCurrent>,
	) => Partial<InferenceSpec<NoInfer<TWriterInput>, W>> | undefined;
}

interface CriticConfig<
	TState,
	W,
	C,
	D,
	TCurrent = unknown,
	TCriticInput = AnyInput,
> {
	inference: InferenceDefinition<TCriticInput, C>;
	input: (
		context: CallbackContext<NoInfer<TState>, W, C, TCurrent>,
	) => NoInfer<TCriticInput>;
	apply?: (
		context: CallbackContext<NoInfer<TState>, W, C, TCurrent> & { output: C },
	) => TState | Promise<TState>;
	isComplete: (
		context: CallbackContext<NoInfer<TState>, W, C, TCurrent> & { output: C },
	) => boolean | Promise<boolean>;
}

export interface CriticLoopConfig<
	TState = unknown,
	W = unknown,
	C = unknown,
	D = unknown,
	TCurrent = unknown,
	TWriterInput = object,
	TCriticInput = AnyInput,
	TFinal = TState,
> {
	id: string;
	/** Track B: supply an already-produced initial writer output without calling the initial writer LLM. */
	initialOutput?:
		| W
		| ((context: InitialWriterInputContext<TCurrent, W, C>) => W | Promise<W>);
	/** Optional prompt string or builder for Track B initial baseline history entry. */
	initialPrompt?:
		| string
		| ((
				context: InitialWriterInputContext<TCurrent, W, C> & {
					writerOutput: W;
				},
		  ) => string | Promise<string>);
	writer: WriterConfig<TState, W, C, D, TCurrent, TWriterInput>;
	critic?: CriticConfig<TState, W, C, D, TCurrent, TCriticInput>;
	createState?: (
		context: CreateStateContext<TCurrent, W, C>,
	) => TState | Promise<TState>;
	/** Declarative iteration cap (shortcut for stopAfterWriter with { reason: "exhausted" }). */
	maxIterations?: number;
	/** Declarative repeat detection (shortcut for stopAfterCritic using repeatedCriticRound → { reason: "stalled" }). */
	stopOnRepeat?: boolean | CriticRoundProjection<W, C>;
	stopAfterCritic?: (
		context: CallbackContext<NoInfer<TState>, W, C, TCurrent>,
	) => D | null | Promise<D | null>;
	stopAfterWriter?: (
		context: CallbackContext<NoInfer<TState>, W, C, TCurrent>,
	) => D | null | Promise<D | null>;
	onStopped?: "fail" | "salvage";
	finalize?: (
		context: CallbackContext<NoInfer<TState>, W, C, TCurrent> & {
			exit: CriticLoopExit<D>;
		},
	) => TFinal | Promise<TFinal>;
}

interface WorkingResult<TState, W, C, D> {
	state: TState;
	history: CriticLoopHistoryEvent<W, C>[];
	currentStep: CriticLoopHistoryEvent<W, C>;
	exit: CriticLoopExit<D> | null;
}

type StepDataLookup = (
	stepId: string,
) => { input?: unknown; output?: unknown } | undefined;

export interface CriticRoundProjection<W, C> {
	writer?: (output: W) => unknown;
	critic?: (output: C) => unknown;
	compare?: (
		previous: CriticRound<unknown, unknown>,
		current: CriticRound<unknown, unknown>,
		history: Array<CriticRound<unknown, unknown>>,
	) => boolean | Promise<boolean>;
}

/** Pure execution-control comparison over critic history. Exact equality is the
 * default; compare may implement any custom sync/async similarity strategy. */
export async function repeatedCriticRound<W, C>(
	history: CriticLoopHistoryEvent<W, C>[],
	projection: CriticRoundProjection<W, C> = {},
): Promise<boolean> {
	const criticIndices = history.flatMap((event, index) =>
		event.stage === "critic" ? [index] : [],
	);
	if (criticIndices.length < 2) return false;
	const writer = projection.writer ?? ((output: W) => output);
	const critic = projection.critic ?? ((output: C) => output);
	const project = (round: CriticRound<W, C>) => ({
		writerOutput: writer(round.writerOutput),
		criticOutput: critic(round.criticOutput),
	});
	const previous = project(roundAt(history, criticIndices.at(-2) as number));
	const current = project(roundAt(history, criticIndices.at(-1) as number));
	if (projection.compare) {
		return projection.compare(
			previous,
			current,
			criticIndices.map((index) => project(roundAt(history, index))),
		);
	}
	return (
		JSON.stringify(previous.writerOutput) ===
			JSON.stringify(current.writerOutput) &&
		JSON.stringify(previous.criticOutput) ===
			JSON.stringify(current.criticOutput)
	);
}

function messagesFor<W, C>(
	history: CriticLoopHistoryEvent<W, C>[],
	agent: "writer" | "critic",
): UIMessage[] {
	const messages: UIMessage[] = [];
	for (const event of history) {
		if (event.stage === "initial") {
			if (agent === "critic") {
				messages.push({
					id: "initial-draft-for-critic",
					role: "user",
					parts: [
						{
							type: "text",
							text: `${event.prompt}\n\n${JSON.stringify(event.output)}`,
						},
					],
				});
			} else {
				messages.push(
					{
						id: "initial-writer-instruction",
						role: "user",
						parts: [{ type: "text", text: event.prompt }],
					},
					{
						id: `${event.stage}-${event.iteration}-output`,
						role: "assistant",
						parts: [{ type: "text", text: JSON.stringify(event.output) }],
					},
				);
			}
			continue;
		}
		const actor = event.stage === "critic" ? "critic" : "writer";
		messages.push({
			id: `${event.stage}-${event.iteration}-output`,
			role: actor === agent ? "assistant" : "user",
			parts: [{ type: "text", text: JSON.stringify(event.output) }],
		});
	}
	return messages;
}

async function runInference<O>(
	inference: InferenceDefinition<AnyInput, O>,
	input: unknown,
	history: CriticLoopHistoryEvent<unknown, unknown>[],
	agent: "writer" | "critic",
	deliverPromptInSystem: boolean,
): Promise<O> {
	const projected = messagesFor(history, agent);
	if (projected.length === 0) return inference.run(input as AnyInput);
	return inference.run(input as AnyInput, {
		messages: projected,
		...(deliverPromptInSystem ? { systemPrompt: true } : {}),
	});
}

function outcomeOf<D>(
	reason: CriticLoopExit<D>["reason"],
	description?: D,
): CriticLoopOutcome {
	if (reason === "complete") return "approved";
	if (reason === "writer_only") return "writer_only";
	if (
		description &&
		typeof description === "object" &&
		"reason" in description
	) {
		const stopReason = (description as { reason?: unknown }).reason;
		if (stopReason === "stalled") return "stalled";
		if (stopReason === "exhausted") return "exhausted";
	}
	return "stopped";
}

function makeExit<D>(
	reason: CriticLoopExit<D>["reason"],
	iterations: number,
	salvaged: boolean,
	description?: D,
): CriticLoopExit<D> {
	return {
		reason,
		outcome: outcomeOf(reason, description),
		iterations,
		salvaged,
		...(description !== undefined ? { description } : {}),
	};
}

function required<
	TState,
	W,
	C,
	D,
	TCurrent,
	TWriterInput,
	TCriticInput,
	TFinal,
>(
	config: CriticLoopConfig<
		TState,
		W,
		C,
		D,
		TCurrent,
		TWriterInput,
		TCriticInput,
		TFinal
	>,
): void {
	if (!config.id || !config.writer?.inference) {
		throw new PatternConfigError(
			"andCriticLoop requires id and writer.inference",
		);
	}
	if (typeof config.writer.input !== "function") {
		throw new PatternConfigError("andCriticLoop requires writer.input");
	}
	if (
		config.initialPrompt !== undefined &&
		typeof config.initialPrompt !== "string" &&
		typeof config.initialPrompt !== "function"
	) {
		throw new PatternConfigError(
			"andCriticLoop initialPrompt must be a string or a function",
		);
	}
	if (
		config.maxIterations !== undefined &&
		(!Number.isInteger(config.maxIterations) || config.maxIterations < 1)
	) {
		throw new PatternConfigError(
			"andCriticLoop maxIterations must be a positive integer",
		);
	}
	if (!config.critic) return;
	if (
		!config.critic.inference ||
		typeof config.critic.input !== "function" ||
		!config.critic.isComplete
	) {
		throw new PatternConfigError(
			"andCriticLoop with critic requires critic.inference, critic.input and critic.isComplete",
		);
	}
	const hasStopAfterWriter =
		typeof config.stopAfterWriter === "function" ||
		config.maxIterations !== undefined;
	const hasStopAfterCritic =
		typeof config.stopAfterCritic === "function" ||
		config.stopOnRepeat !== undefined ||
		config.maxIterations !== undefined;
	if (!hasStopAfterWriter || !hasStopAfterCritic) {
		throw new PatternConfigError(
			"andCriticLoop with critic requires maxIterations or explicit stopAfterCritic and stopAfterWriter",
		);
	}
	// If custom state management is partially supplied, require the paired apply callback.
	const hasCustomState = config.createState !== undefined;
	const hasWriterApply = typeof config.writer.apply === "function";
	const hasCriticApply = typeof config.critic.apply === "function";
	if (hasCustomState || hasWriterApply !== hasCriticApply) {
		if (!hasWriterApply) {
			throw new PatternConfigError(
				"andCriticLoop requires writer.apply when custom state or critic.apply is declared",
			);
		}
		if (!hasCriticApply) {
			throw new PatternConfigError(
				"andCriticLoop requires critic.apply when custom state or writer.apply is declared",
			);
		}
	}
}

function writerAtOrBefore<W, C>(
	history: CriticLoopHistoryEvent<W, C>[],
	criticIndex: number,
): W {
	for (let index = criticIndex - 1; index >= 0; index -= 1) {
		const event = history[index];
		if (event?.stage === "initial" || event?.stage === "writer") {
			return event.output as W;
		}
	}
	throw new PatternExecutionError(
		"critic event has no preceding writer output",
	);
}

function roundAt<W, C>(
	history: CriticLoopHistoryEvent<W, C>[],
	criticIndex: number,
): CriticRound<W, C> {
	return {
		writerOutput: writerAtOrBefore(history, criticIndex),
		criticOutput: history[criticIndex]?.output as C,
	};
}

export function buildCriticLoop<
	TState,
	W,
	C,
	D,
	TCurrent,
	TWriterInput,
	TDefinition,
	TCriticInput = AnyInput,
	TFinal = TState,
>(
	config: CriticLoopConfig<
		TState,
		W,
		C,
		D,
		TCurrent,
		TWriterInput,
		TCriticInput,
		TFinal
	> & {
		writer: {
			inference: CriticWriterDefinition<TDefinition, TWriterInput, W>;
		};
	},
	..._inputValidation: ValidateCriticWriterInput<
		CriticInferenceInput<NoInfer<TDefinition>>
	>
): {
	initial: Record<string, unknown>;
	loop?: Record<string, unknown>;
	finalize: Record<string, unknown>;
} {
	required<TState, W, C, D, TCurrent, TWriterInput, TCriticInput, TFinal>(
		config,
	);
	const hasInitialOutput = config.initialOutput !== undefined;
	const usesDefaultState =
		config.createState === undefined &&
		config.writer.apply === undefined &&
		config.critic?.apply === undefined;
	const applyWriter: NonNullable<
		WriterConfig<TState, W, C, D, TCurrent, TWriterInput>["apply"]
	> =
		config.writer.apply ??
		(({ state, output }) =>
			({
				...(state && typeof state === "object" ? state : {}),
				writerOutput: output,
			}) as TState);
	const applyCritic: NonNullable<
		CriticConfig<TState, W, C, D, TCurrent, TCriticInput>["apply"]
	> =
		config.critic?.apply ??
		(({ state, output }) =>
			({
				...(state && typeof state === "object" ? state : {}),
				critic: output,
			}) as TState);
	const stopOnRepeat = config.stopOnRepeat;
	const stopAfterCritic: NonNullable<
		CriticLoopConfig<
			TState,
			W,
			C,
			D,
			TCurrent,
			TWriterInput,
			TCriticInput,
			TFinal
		>["stopAfterCritic"]
	> =
		config.stopAfterCritic ??
		(stopOnRepeat
			? async ({ history }) => {
					const projection = stopOnRepeat === true ? {} : stopOnRepeat;
					return (await repeatedCriticRound(history, projection))
						? ({ reason: "stalled" } as D)
						: null;
				}
			: () => null);
	const stopAfterWriter: NonNullable<
		CriticLoopConfig<
			TState,
			W,
			C,
			D,
			TCurrent,
			TWriterInput,
			TCriticInput,
			TFinal
		>["stopAfterWriter"]
	> =
		config.stopAfterWriter ??
		(({ currentStep }) =>
			config.maxIterations !== undefined &&
			currentStep.iteration >= config.maxIterations
				? ({ reason: "exhausted" } as D)
				: null);
	const finalizeState: NonNullable<
		CriticLoopConfig<
			TState,
			W,
			C,
			D,
			TCurrent,
			TWriterInput,
			TCriticInput,
			TFinal
		>["finalize"]
	> = config.finalize ?? (({ state }) => state as unknown as TFinal);

	const initialStepId = `${config.id}-initial`;
	let fallbackData: TCurrent | undefined;
	let hasFallbackData = false;
	// VoltAgent records the upstream `data` once on `<id>-initial`; reading it via
	// `getStepData` avoids duplicating large upstream payloads into every loop checkpoint
	// while preserving isolated per-run replay and direct unit-test execution via fallbackData.
	const resolveUpstreamData = (getStepData?: StepDataLookup): TCurrent => {
		const recorded = getStepData?.(initialStepId);
		if (recorded && "input" in recorded) {
			return recorded.input as TCurrent;
		}
		if (hasFallbackData) return fallbackData as TCurrent;
		return undefined as TCurrent;
	};

	const initialPattern = hasInitialOutput ? "critic-initial" : "task";
	const initial = {
		id: initialStepId,
		pattern: initialPattern,
		platformGraph: { pattern: initialPattern, parentStepId: config.id },
		...(hasInitialOutput ? { stepType: "initial-adapt" } : {}),
		execute: async ({
			data,
		}: { data: TCurrent }): Promise<WorkingResult<TState, W, C, D>> => {
			fallbackData = data;
			hasFallbackData = true;
			const base: InitialWriterInputContext<TCurrent, W, C> = {
				data,
				state: undefined,
				history: [],
				currentStep: undefined,
			};
			let output: W;
			let prompt: string;
			let origin: "producer" | undefined;
			if (hasInitialOutput) {
				output =
					typeof config.initialOutput === "function"
						? await (
								config.initialOutput as (
									context: InitialWriterInputContext<TCurrent, W, C>,
								) => W | Promise<W>
							)(base)
						: (config.initialOutput as W);
				const writerInput = config.writer.input(base);
				const prepared = await prepareInferenceContract(
					config.writer.inference as InferenceDefinition<AnyInput, W>,
					writerInput,
				);
				const parsed = prepared.schema.safeParse(output);
				if (!parsed.success) {
					const totalIssues = parsed.error.issues.length;
					const previewLimit = 5;
					const summary = parsed.error.issues
						.slice(0, previewLimit)
						.map(
							(issue) =>
								`${issue.path.length > 0 ? issue.path.map(String).join(".") : "$"}: ${issue.message}`,
						)
						.join("; ");
					const moreSuffix =
						totalIssues > previewLimit
							? ` (+${totalIssues - previewLimit} more)`
							: "";
					throw Object.assign(
						new PatternContractError(
							`${config.id} initialOutput failed writer schema validation: ${summary}${moreSuffix}`,
							{ cause: parsed.error },
						),
						{
							issues: parsed.error.issues,
							details: {
								issuesCount: totalIssues,
								issues: parsed.error.issues,
							},
						},
					);
				}
				output = parsed.data as W;
				if (config.initialPrompt !== undefined) {
					prompt =
						typeof config.initialPrompt === "function"
							? await config.initialPrompt({ ...base, writerOutput: output })
							: config.initialPrompt;
				} else {
					prompt = prepared.fullPrompt;
				}
				if (typeof prompt !== "string" || prompt.trim().length === 0) {
					throw new PatternConfigError(
						`${config.id} initialPrompt must resolve to a non-empty string`,
					);
				}
				origin = "producer";
			} else {
				const input = config.writer.input(base);
				const prepared = await prepareInferenceContract(
					config.writer.inference as InferenceDefinition<AnyInput, W>,
					input,
				);
				prompt = prepared.fullPrompt;
				output = await runInference(
					config.writer.inference,
					input,
					base.history,
					"writer",
					true,
				);
			}
			const currentStep: InitialHistoryEvent<W, C> = {
				stage: "initial",
				iteration: 0,
				prompt,
				output,
				...(origin ? { origin } : {}),
			};
			const history = [currentStep];
			const state = config.createState
				? await config.createState({
						...base,
						history,
						currentStep,
						writerOutput: output,
					})
				: usesDefaultState
					? ({ writerOutput: output } as unknown as TState)
					: (output as unknown as TState);
			return {
				state,
				history,
				currentStep,
				exit: config.critic ? null : makeExit("writer_only", 0, false),
			};
		},
	};

	const loop = config.critic
		? {
				id: config.id,
				pattern: "critic-loop",
				steps: [
					{
						id: "critic",
						type: "func",
						execute: async ({
							data: working,
							getStepData,
						}: {
							data: WorkingResult<TState, W, C, D>;
							getStepData?: StepDataLookup;
						}): Promise<WorkingResult<TState, W, C, D>> => {
							const critic = config.critic as CriticConfig<
								TState,
								W,
								C,
								D,
								TCurrent,
								TCriticInput
							>;
							const callbackBase: CallbackContext<TState, W, C, TCurrent> = {
								data: resolveUpstreamData(getStepData),
								state: working.state,
								history: working.history,
								currentStep: working.currentStep,
							};
							const input = critic.input(callbackBase);
							const output = await runInference(
								critic.inference,
								input,
								working.history,
								"critic",
								true,
							);
							const currentStep = {
								stage: "critic",
								iteration: working.currentStep.iteration + 1,
								output,
							} as CriticLoopHistoryEvent<W, C>;
							const history = [...working.history, currentStep];
							const state = await applyCritic({
								...callbackBase,
								history,
								currentStep,
								output,
							});
							const complete = await critic.isComplete({
								...callbackBase,
								state,
								history,
								currentStep,
								output,
							});
							if (complete) {
								return {
									state,
									history,
									currentStep,
									exit: makeExit("complete", currentStep.iteration, false),
								};
							}
							const stop = await stopAfterCritic({
								...callbackBase,
								state,
								history,
								currentStep,
							});
							return {
								state,
								history,
								currentStep,
								exit:
									stop !== null
										? makeExit(
												"stopped",
												currentStep.iteration,
												config.onStopped === "salvage",
												stop,
											)
										: null,
							};
						},
					},
					{
						id: "writer",
						type: "func",
						execute: async ({
							data: working,
							getStepData,
						}: {
							data: WorkingResult<TState, W, C, D>;
							getStepData?: StepDataLookup;
						}): Promise<WorkingResult<TState, W, C, D>> => {
							if (working.exit) return working;
							const callbackBase: CallbackContext<TState, W, C, TCurrent> = {
								data: resolveUpstreamData(getStepData),
								state: working.state,
								history: working.history,
								currentStep: working.currentStep,
							};
							const overrides = config.writer.revisionOverrides?.(callbackBase);
							const inference = overrides
								? config.writer.inference.withOverrides(overrides)
								: config.writer.inference;
							const input = config.writer.input(callbackBase);
							const output = await runInference(
								inference,
								input,
								working.history,
								"writer",
								Boolean(overrides?.prompt) ||
									config.initialPrompt !== undefined,
							);
							const currentStep = {
								stage: "writer",
								iteration: working.currentStep.iteration,
								output,
							} as CriticLoopHistoryEvent<W, C>;
							const history = [...working.history, currentStep];
							const state = await applyWriter({
								...callbackBase,
								history,
								currentStep,
								output,
							});
							const stop = await stopAfterWriter({
								...callbackBase,
								state,
								history,
								currentStep,
							});
							return {
								state,
								history,
								currentStep,
								exit:
									stop !== null
										? makeExit(
												"stopped",
												currentStep.iteration,
												config.onStopped === "salvage",
												stop,
											)
										: null,
							};
						},
					},
				],
				condition: ({ data }: { data: WorkingResult<TState, W, C, D> }) =>
					data.exit !== null,
			}
		: undefined;

	const finalize = {
		id: `${config.id}-finalize`,
		pattern: "task",
		platformGraph: { pattern: "task", parentStepId: config.id },
		execute: async ({
			data: working,
			getStepData,
		}: {
			data: WorkingResult<TState, W, C, D>;
			getStepData?: StepDataLookup;
		}): Promise<CriticLoopResult<TState, W, C, D, TFinal>> => {
			const exit = working.exit;
			if (!exit) {
				throw new PatternExecutionError(
					`${config.id} exited without an exit reason`,
				);
			}
			if (exit.reason === "stopped" && config.onStopped !== "salvage") {
				throw new PatternExecutionError(
					`${config.id} stopped after ${exit.iterations} critic iterations: ${JSON.stringify(exit.description)}`,
				);
			}
			const state = await finalizeState({
				data: resolveUpstreamData(getStepData),
				state: working.state,
				history: working.history,
				currentStep: working.currentStep,
				exit,
			});
			return {
				state,
				history: working.history,
				currentStep: working.currentStep,
				exit,
			};
		},
	};

	return { initial, ...(loop ? { loop } : {}), finalize };
}
