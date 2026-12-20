import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import {
	errorDetails as coreErrorDetails,
	currentScope,
	errorMessage,
} from "@aqven/core";
import type { AgentHooks } from "@voltagent/core";
import { type MediaBlobWriter, offloadMediaInValue } from "./blobs";
import { JournalAttemptStateError } from "./errors";
import type { Journal } from "./journal";

export const EVENT_PREVIEW_MAX_CHARS = 4096;

interface OperationState {
	currentAttemptId: string | null;
	activeModelRequested?: string;
	lastSnapshot: {
		modelMessages: unknown;
		input?: unknown;
		stage?: string;
		itemKey?: string;
	} | null;
}

interface ActiveToolCallState {
	startedAtMs: number;
	stepRowId?: string;
	stage?: string;
	itemKey?: string;
	agentName: string;
	toolName: string;
}

interface RetryHookArgs {
	source?: string;
	context?: { operationId?: string };
	error?: unknown;
}

interface StepToolCallLike {
	toolCallId?: unknown;
	toolName?: unknown;
	input?: unknown;
	args?: unknown;
}

interface StepToolResultLike {
	toolCallId?: unknown;
	toolName?: unknown;
	output?: unknown;
	result?: unknown;
}

interface StepLike {
	text?: unknown;
	finishReason?: unknown;
	usage?: unknown;
	toolCalls?: unknown;
	toolResults?: unknown;
	response?: { modelId?: unknown; messages?: unknown };
	providerMetadata?: unknown;
}

const JOURNAL_CALL_BINDER_KEY = Symbol.for("aqven.journal.callBinder");

export interface JournalPrepareStepArgs {
	stepNumber: number;
	messages: unknown;
	operationId?: string;
}

export interface JournalCallBinding {
	run: <T>(fn: () => Promise<T>) => Promise<T>;
	prepareStep: (args: {
		stepNumber: number;
		messages: unknown;
	}) => Promise<void>;
}

interface JournalHooksBinder {
	bindCall: () => JournalCallBinding;
	prepareStep: (args: JournalPrepareStepArgs) => Promise<void>;
}

export type JournalAgentHooks = Pick<
	AgentHooks,
	| "onPrepareModelMessages"
	| "onStepFinish"
	| "onRetry"
	| "onFallback"
	| "onEnd"
	| "onToolStart"
	| "onToolEnd"
	| "onHandoff"
	| "onHandoffComplete"
>;

// Error classification and structured error details come from the unified
// @aqven/core registry: typed class, retryable flag, statusCode, and
// responseBody are journaled alongside the concise error message.

function isBatchPendingError(error: unknown): boolean {
	let current: unknown = error;
	for (
		let depth = 0;
		depth < 8 && current !== null && typeof current === "object";
		depth += 1
	) {
		if (
			(current as { isAqvenBatchPending?: unknown }).isAqvenBatchPending ===
			true
		) {
			return true;
		}
		const rec = current as {
			originalError?: unknown;
			cause?: unknown;
			error?: unknown;
		};
		const next = rec.originalError ?? rec.cause ?? rec.error;
		if (next === current) break;
		current = next;
	}
	return false;
}

function enrichUsageWithProviderCost(
	usage: unknown,
	providerMetadata: unknown,
): unknown {
	if (!providerMetadata || typeof providerMetadata !== "object") return usage;
	let discoveredCost: number | undefined;
	for (const [ns, nsVal] of Object.entries(
		providerMetadata as Record<string, unknown>,
	)) {
		if (ns === "aqven") continue;
		if (!nsVal || typeof nsVal !== "object" || Array.isArray(nsVal)) continue;
		const nsUsage = (nsVal as { usage?: unknown }).usage;
		if (
			nsUsage &&
			typeof nsUsage === "object" &&
			typeof (nsUsage as { cost?: unknown }).cost === "number"
		) {
			discoveredCost = (nsUsage as { cost: number }).cost;
			break;
		}
	}
	if (discoveredCost === undefined) return usage;
	const base =
		usage && typeof usage === "object" && !Array.isArray(usage)
			? (usage as Record<string, unknown>)
			: {};
	const prevRaw =
		base.raw && typeof base.raw === "object" && !Array.isArray(base.raw)
			? (base.raw as Record<string, unknown>)
			: {};
	if (typeof prevRaw.cost === "number") return usage;
	return {
		...base,
		raw: {
			...prevRaw,
			cost: discoveredCost,
		},
	};
}

function finishReasonOf(step: { finishReason?: unknown }): string | undefined {
	const value = step.finishReason;
	if (typeof value === "string") return value;
	if (value && typeof value === "object") {
		const unified = (value as { unified?: unknown }).unified;
		if (typeof unified === "string") return unified;
	}
	return undefined;
}

function parseJsonIfPossible(text: string | undefined): unknown {
	if (!text) return undefined;
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

function observedModelOf(step: StepLike): string | undefined {
	const modelId = step.response?.modelId;
	return typeof modelId === "string" && modelId.length > 0
		? modelId
		: undefined;
}

function observedProviderOf(step: StepLike): string | undefined {
	const metadata = step.providerMetadata;
	if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
		return undefined;
	}
	for (const [namespace, nsVal] of Object.entries(
		metadata as Record<string, unknown>,
	)) {
		if (namespace === "aqven") continue;
		if (!nsVal || typeof nsVal !== "object" || Array.isArray(nsVal)) continue;
		const provider = (nsVal as Record<string, unknown>).provider;
		if (typeof provider === "string" && provider.length > 0) {
			return provider;
		}
	}
	return undefined;
}

/** Bound tool/handoff input & output previews in run_events so large documents do not bloat SQLite. */
export function boundEventPreview(
	value: unknown,
	maxChars = EVENT_PREVIEW_MAX_CHARS,
): unknown {
	if (value === undefined) return undefined;
	let serialized: string | undefined;
	try {
		serialized = JSON.stringify(value);
	} catch {
		serialized = String(value);
	}
	if (serialized === undefined) return undefined;
	if (serialized.length > maxChars) {
		return {
			preview: serialized.slice(0, maxChars),
			truncated: true,
			totalChars: serialized.length,
		};
	}
	try {
		return JSON.parse(serialized);
	} catch {
		return serialized;
	}
}

function resolveToolCallId(options: unknown): string {
	if (options && typeof options === "object") {
		const rec = options as {
			toolContext?: { callId?: unknown };
			toolCallId?: unknown;
		};
		if (
			typeof rec.toolContext?.callId === "string" &&
			rec.toolContext.callId.length > 0
		) {
			return rec.toolContext.callId;
		}
		if (typeof rec.toolCallId === "string" && rec.toolCallId.length > 0) {
			return rec.toolCallId;
		}
	}
	return crypto.randomUUID();
}

/** Last user message text — best-effort prompt when the scope didn't set one. */
function extractPrompt(modelMessages: unknown): string | undefined {
	if (!Array.isArray(modelMessages)) return undefined;
	const lastUser = [...modelMessages]
		.reverse()
		.find(
			(message) =>
				message &&
				typeof message === "object" &&
				(message as { role?: unknown }).role === "user",
		) as { content?: unknown } | undefined;
	if (!lastUser) return undefined;
	const content = lastUser.content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		const text = content
			.filter(
				(part) =>
					part &&
					typeof part === "object" &&
					(part as { type?: unknown }).type === "text",
			)
			.map((part) => String((part as { text?: unknown }).text ?? ""))
			.join("\n");
		return text.length > 0 ? text : undefined;
	}
	return undefined;
}

/** Bind an isolated per-invocation `generateText` execution + `prepareStep` callback to `createJournalHooks`. */
export function bindJournalCall(hooks: unknown): JournalCallBinding | null {
	if (!hooks || typeof hooks !== "object") return null;
	const binder = (hooks as Record<symbol, JournalHooksBinder | undefined>)[
		JOURNAL_CALL_BINDER_KEY
	];
	return binder ? binder.bindCall() : null;
}

/** Trigger the journal pre-step handler directly (e.g. in unit tests or custom step drivers). */
export async function prepareJournalStep(
	hooks: unknown,
	args: JournalPrepareStepArgs,
): Promise<void> {
	if (!hooks || typeof hooks !== "object") return;
	const binder = (hooks as Record<symbol, JournalHooksBinder | undefined>)[
		JOURNAL_CALL_BINDER_KEY
	];
	if (binder) {
		await binder.prepareStep(args);
	}
}

/**
 * Agent-level hooks that journal every LLM attempt and tool/subagent event into the platform DB.
 *
 * Contract (verified against VoltAgent 2.11 hook semantics):
 * - onPrepareModelMessages fires before step 0's provider request → attempt 1
 *   is written BEFORE the answer arrives (architecture principle 8).
 * - prepareStep (via bindJournalCall / prepareJournalStep) fires before each
 *   subsequent tool-loop step (`stepNumber >= 1`) → opens attempt N+1 with the
 *   updated `messages` (including assistant tool-call and tool-result messages)
 *   BEFORE the provider request starts so `started_at` and `duration_ms` are exact.
 * - onToolStart / onToolEnd key active calls by `${operationId}::${toolCallId}`
 *   so parallel tool executions (`Promise.all`) and concurrent `generateText`
 *   calls on the same Agent measure exact per-tool `durationMs`.
 * - onHandoff / onHandoffComplete emit subagent delegation trace events.
 * - onRetry marks the open attempt "retried" with the cause.
 * - onFallback closes any open attempt as "retried" and emits an `llm_fallback` event.
 * - onStepFinish completes the open attempt with raw text/toolCalls/usage/finishReason
 *   and the OBSERVED model from step.response (never the configured one, D7).
 * - onEnd settles any still-open attempt so no call goes unrecorded.
 */
export function createJournalHooks(
	journal: Journal,
	agentInfo: {
		agentName: string;
		modelRequested?: string;
		mediaBlobWriter?: MediaBlobWriter;
	},
): JournalAgentHooks {
	const operations = new Map<string, OperationState>();
	const activeCallToken = new AsyncLocalStorage<string>();
	const tokenToOperationId = new Map<string, string>();
	const activeToolCalls = new Map<string, ActiveToolCallState>();

	function resolveOperationId(
		explicit: string | undefined,
	): string | undefined {
		if (explicit) return explicit;
		const token = activeCallToken.getStore();
		return token ? tokenToOperationId.get(token) : undefined;
	}

	function operationFor(rawOperationId: string | undefined): OperationState {
		const operationId = resolveOperationId(rawOperationId);
		if (operationId) {
			let state = operations.get(operationId);
			if (!state) {
				state = { currentAttemptId: null, lastSnapshot: null };
				operations.set(operationId, state);
			}
			return state;
		}
		// No operationId (some retry paths): unambiguous only with one in flight.
		if (operations.size === 1) {
			return operations.values().next().value as OperationState;
		}
		const fallbackKey = "__unknown__";
		let state = operations.get(fallbackKey);
		if (!state) {
			state = { currentAttemptId: null, lastSnapshot: null };
			operations.set(fallbackKey, state);
		}
		return state;
	}

	async function openAttempt(
		state: OperationState,
		modelMessages: unknown,
		modelRequestedOverride?: string,
	): Promise<void> {
		const scope = currentScope();
		if (!scope) return; // agent used outside an aqven run: do not journal
		const prompt = extractPrompt(modelMessages);
		const preparedMessages = agentInfo.mediaBlobWriter
			? await offloadMediaInValue(modelMessages, agentInfo.mediaBlobWriter)
			: typeof journal.offloadMedia === "function"
				? await journal.offloadMedia(modelMessages)
				: modelMessages;
		state.lastSnapshot = {
			modelMessages: preparedMessages,
			input: scope.input,
			stage: scope.stage,
			itemKey: scope.itemKey,
		};
		state.currentAttemptId = await journal.startAttempt({
			runId: scope.runId,
			stepRowId: scope.stepRowId,
			stageId: scope.pipelineStageId,
			passId: scope.passId,
			stage: scope.stage,
			itemKey: scope.itemKey,
			agentName: agentInfo.agentName,
			modelRequested:
				modelRequestedOverride ??
				state.activeModelRequested ??
				agentInfo.modelRequested,
			input: scope.input,
			prompt,
			modelMessages: preparedMessages,
		});
	}

	async function deleteTransientAttempt(state: OperationState): Promise<void> {
		const attemptId = state.currentAttemptId;
		if (!attemptId) return;
		state.currentAttemptId = null;
		if (typeof journal.deleteTransientAttempt === "function") {
			await journal.deleteTransientAttempt(attemptId);
			return;
		}
		const rawClient = (
			journal as unknown as {
				client?: {
					execute: (stmt: { sql: string; args: unknown[] }) => Promise<unknown>;
				};
			}
		).client;
		if (rawClient && typeof rawClient.execute === "function") {
			await rawClient.execute({
				sql: "DELETE FROM attempts WHERE attempt_id = ?",
				args: [attemptId],
			});
		}
	}

	async function closeOpenAttempt(
		state: OperationState,
		status: "error" | "retried",
		error: unknown,
	): Promise<void> {
		if (!state.currentAttemptId) return;
		await journal.failAttempt(
			state.currentAttemptId,
			status,
			errorMessage(error),
			JSON.stringify(coreErrorDetails(error)),
		);
		state.currentAttemptId = null;
	}

	async function handlePrepareStep(
		args: JournalPrepareStepArgs,
	): Promise<void> {
		if (args.stepNumber < 1) return;
		const state = operationFor(args.operationId);
		if (state.lastSnapshot) {
			state.lastSnapshot = {
				...state.lastSnapshot,
				modelMessages: args.messages,
			};
		}
		if (!state.currentAttemptId) {
			await openAttempt(state, args.messages);
		}
	}

	const binder: JournalHooksBinder = {
		prepareStep: handlePrepareStep,
		bindCall: () => {
			const callToken = crypto.randomUUID();
			return {
				run: async <T>(fn: () => Promise<T>): Promise<T> => {
					try {
						return await activeCallToken.run(callToken, fn);
					} finally {
						tokenToOperationId.delete(callToken);
					}
				},
				prepareStep: async ({ stepNumber, messages }) => {
					const boundOpId = tokenToOperationId.get(callToken);
					await handlePrepareStep({
						stepNumber,
						messages,
						operationId: boundOpId,
					});
				},
			};
		},
	};

	const hooks: JournalAgentHooks = {
		onPrepareModelMessages: async ({ modelMessages, context }) => {
			const operationId = context?.operationId;
			const callToken = activeCallToken.getStore();
			if (callToken && operationId) {
				tokenToOperationId.set(callToken, operationId);
			}
			const state = operationFor(operationId);
			await openAttempt(state, modelMessages);
			return {};
		},

		onRetry: async (args) => {
			const retry = args as RetryHookArgs;
			if (isBatchPendingError(retry.error)) {
				const state = operationFor(retry.context?.operationId);
				await deleteTransientAttempt(state);
				return;
			}
			if (retry.source !== "llm") return;
			const state = operationFor(retry.context?.operationId);
			await closeOpenAttempt(state, "retried", retry.error);
		},

		onFallback: async (args) => {
			if (isBatchPendingError(args.error)) {
				const state = operationFor(args.context?.operationId);
				await deleteTransientAttempt(state);
				return;
			}
			const state = operationFor(args.context?.operationId);
			if (!state.currentAttemptId && state.lastSnapshot) {
				await openAttempt(
					state,
					state.lastSnapshot.modelMessages,
					typeof args.fromModel === "string" && args.fromModel.length > 0
						? args.fromModel
						: undefined,
				);
			}
			await closeOpenAttempt(state, "retried", args.error);
			if (typeof args.nextModel === "string" && args.nextModel.length > 0) {
				state.activeModelRequested = args.nextModel;
			}
			const scope = currentScope();
			if (!scope) return;
			await journal.emit(scope.runId, "llm_fallback", {
				stepRowId: scope.stepRowId,
				stage: scope.stage,
				itemKey: scope.itemKey,
				fromModel: args.fromModel,
				nextModel: args.nextModel ?? null,
				fallbackStage: args.stage,
				error: coreErrorDetails(args.error),
			});
		},

		onToolStart: async ({ agent, tool, context, args: toolArgs, options }) => {
			const scope = currentScope();
			if (!scope) return;
			const toolCallId = resolveToolCallId(options);
			const opId = resolveOperationId(context?.operationId) ?? "__unknown__";
			const key = `${opId}::${toolCallId}`;
			const resolvedAgentName = agent?.name ?? agentInfo.agentName;
			activeToolCalls.set(key, {
				startedAtMs: Date.now(),
				stepRowId: scope.stepRowId,
				stage: scope.stage,
				itemKey: scope.itemKey,
				agentName: resolvedAgentName,
				toolName: tool.name,
			});
			await journal.emit(scope.runId, "tool_call", {
				stepRowId: scope.stepRowId ?? null,
				stage: scope.stage ?? null,
				itemKey: scope.itemKey ?? null,
				agentName: resolvedAgentName,
				toolName: tool.name,
				toolCallId,
				inputPreview: boundEventPreview(toolArgs),
			});
		},

		onToolEnd: async ({ agent, tool, output, error, context, options }) => {
			const toolCallId = resolveToolCallId(options);
			const opId = resolveOperationId(context?.operationId) ?? "__unknown__";
			const key = `${opId}::${toolCallId}`;
			const started = activeToolCalls.get(key);
			activeToolCalls.delete(key);
			const scope = currentScope();
			if (!scope) return undefined;
			const durationMs = started
				? Math.max(0, Date.now() - started.startedAtMs)
				: undefined;
			const resolvedAgentName =
				agent?.name ?? started?.agentName ?? agentInfo.agentName;
			const stepRowId = started?.stepRowId ?? scope.stepRowId ?? null;
			const stage = started?.stage ?? scope.stage ?? null;
			const itemKey = started?.itemKey ?? scope.itemKey ?? null;
			if (error !== undefined && error !== null) {
				await journal.emit(scope.runId, "tool_error", {
					stepRowId,
					stage,
					itemKey,
					agentName: resolvedAgentName,
					toolName: tool.name,
					toolCallId,
					...(durationMs !== undefined ? { durationMs } : {}),
					error: errorMessage(error),
				});
			} else {
				await journal.emit(scope.runId, "tool_result", {
					stepRowId,
					stage,
					itemKey,
					agentName: resolvedAgentName,
					toolName: tool.name,
					toolCallId,
					...(durationMs !== undefined ? { durationMs } : {}),
					outputPreview: boundEventPreview(output),
				});
			}
			return undefined;
		},

		onHandoff: async ({ agent, sourceAgent }) => {
			const scope = currentScope();
			if (!scope) return;
			const targetName = agent?.name ?? agentInfo.agentName;
			const sourceName = sourceAgent?.name;
			await journal.emit(scope.runId, "subagent_handoff", {
				stepRowId: scope.stepRowId ?? null,
				stage: scope.stage ?? null,
				itemKey: scope.itemKey ?? null,
				agentName: targetName,
				...(sourceName ? { sourceAgentName: sourceName } : {}),
				targetAgentName: targetName,
			});
		},

		onHandoffComplete: async ({ agent, sourceAgent, result, usage }) => {
			const scope = currentScope();
			if (!scope) return;
			const targetName = agent?.name;
			const sourceName = sourceAgent?.name ?? agentInfo.agentName;
			await journal.emit(scope.runId, "subagent_handoff_complete", {
				stepRowId: scope.stepRowId ?? null,
				stage: scope.stage ?? null,
				itemKey: scope.itemKey ?? null,
				agentName: targetName ?? sourceName,
				...(sourceName ? { sourceAgentName: sourceName } : {}),
				...(targetName ? { targetAgentName: targetName } : {}),
				outputPreview: boundEventPreview(result),
				...(usage !== undefined ? { usage } : {}),
			});
		},

		onStepFinish: async ({ step, context }) => {
			const state = operationFor(
				(context as { operationId?: string } | undefined)?.operationId,
			);
			const stepLike = step as StepLike;
			const aqvenMeta =
				stepLike.providerMetadata &&
				typeof stepLike.providerMetadata === "object" &&
				!Array.isArray(stepLike.providerMetadata)
					? (stepLike.providerMetadata as Record<string, unknown>).aqven
					: undefined;
			if (
				aqvenMeta &&
				typeof aqvenMeta === "object" &&
				(aqvenMeta as { dedupAttempt?: unknown }).dedupAttempt === true
			) {
				await deleteTransientAttempt(state);
				const sourceAttemptId = (aqvenMeta as { sourceAttemptId?: unknown })
					.sourceAttemptId;
				const scope = currentScope();
				if (
					typeof sourceAttemptId === "string" &&
					sourceAttemptId.length > 0 &&
					scope &&
					typeof journal.rebindHydratedAttempt === "function"
				) {
					await journal.rebindHydratedAttempt(sourceAttemptId, {
						stepRowId: scope.stepRowId,
						stageId: scope.pipelineStageId,
						passId: scope.passId,
					});
				}
				return;
			}
			if (!state.currentAttemptId) {
				// Retry or direct-hook path where prepareStep / onPrepareModelMessages did not fire:
				// materialize the attempt from the last known snapshot.
				if (state.lastSnapshot) {
					await openAttempt(state, state.lastSnapshot.modelMessages);
				}
			}
			if (!state.currentAttemptId) return;
			let rawOutput =
				typeof stepLike.text === "string" ? stepLike.text : undefined;
			let parsedOutput = parseJsonIfPossible(rawOutput);
			if (
				Array.isArray(stepLike.toolCalls) &&
				stepLike.toolCalls.length > 0 &&
				parsedOutput === undefined
			) {
				const toolCalls = (stepLike.toolCalls as StepToolCallLike[]).map(
					(tc) => ({
						toolCallId: tc.toolCallId,
						toolName: tc.toolName,
						input: tc.input !== undefined ? tc.input : tc.args,
					}),
				);
				const toolResults =
					Array.isArray(stepLike.toolResults) && stepLike.toolResults.length > 0
						? (stepLike.toolResults as StepToolResultLike[]).map((tr) => ({
								toolCallId: tr.toolCallId,
								toolName: tr.toolName,
								output: tr.output !== undefined ? tr.output : tr.result,
							}))
						: undefined;
				parsedOutput = {
					...(typeof stepLike.text === "string" && stepLike.text.length > 0
						? { text: stepLike.text }
						: {}),
					toolCalls,
					...(toolResults ? { toolResults } : {}),
				};
				if (!rawOutput) {
					rawOutput = JSON.stringify(parsedOutput);
				}
			}
			await journal.completeAttempt(state.currentAttemptId, {
				rawOutput,
				parsedOutput,
				finishReason: finishReasonOf(stepLike),
				usage: enrichUsageWithProviderCost(
					stepLike.usage,
					stepLike.providerMetadata,
				),
				modelObserved: observedModelOf(stepLike),
				providerObserved: observedProviderOf(stepLike),
			});
			state.currentAttemptId = null;

			const responseMessages = stepLike.response?.messages;
			if (
				Array.isArray(responseMessages) &&
				responseMessages.length > 0 &&
				state.lastSnapshot &&
				Array.isArray(state.lastSnapshot.modelMessages)
			) {
				state.lastSnapshot = {
					...state.lastSnapshot,
					modelMessages: [
						...state.lastSnapshot.modelMessages,
						...responseMessages,
					],
				};
			}
		},

		onEnd: async ({ output, error, context }) => {
			const rawOpId = (context as { operationId?: string } | undefined)
				?.operationId;
			const resolvedOpId = resolveOperationId(rawOpId);
			const state = operationFor(resolvedOpId);
			if (isBatchPendingError(error)) {
				await deleteTransientAttempt(state);
				if (resolvedOpId) {
					operations.delete(resolvedOpId);
					const prefix = `${resolvedOpId}::`;
					for (const key of activeToolCalls.keys()) {
						if (key.startsWith(prefix)) {
							activeToolCalls.delete(key);
						}
					}
				}
				return;
			}
			if (!state.currentAttemptId && error && state.lastSnapshot) {
				await openAttempt(state, state.lastSnapshot.modelMessages);
			}
			if (state.currentAttemptId) {
				if (!error && output && typeof output === "object") {
					const outLike = output as {
						text?: unknown;
						finishReason?: unknown;
						usage?: unknown;
						totalUsage?: unknown;
					};
					const rawOutput =
						typeof outLike.text === "string" ? outLike.text : undefined;
					await journal.completeAttempt(state.currentAttemptId, {
						rawOutput,
						parsedOutput: parseJsonIfPossible(rawOutput),
						finishReason: finishReasonOf(outLike),
						usage: outLike.usage ?? outLike.totalUsage,
					});
					state.currentAttemptId = null;
				} else {
					await closeOpenAttempt(
						state,
						"error",
						error ??
							new JournalAttemptStateError("operation ended without a step"),
					);
				}
			}
			if (resolvedOpId) {
				operations.delete(resolvedOpId);
				const prefix = `${resolvedOpId}::`;
				for (const key of activeToolCalls.keys()) {
					if (key.startsWith(prefix)) {
						activeToolCalls.delete(key);
					}
				}
			}
		},
	};

	Object.defineProperty(hooks, JOURNAL_CALL_BINDER_KEY, {
		value: binder,
		enumerable: false,
		writable: false,
		configurable: false,
	});

	return hooks;
}
