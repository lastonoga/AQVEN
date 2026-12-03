import {
	errorDetails as coreErrorDetails,
	currentScope,
	errorMessage,
} from "@aqven/core";
import type { AgentHooks } from "@voltagent/core";
import { type MediaBlobWriter, offloadMediaInValue } from "./blobs";
import type { Journal } from "./journal";

interface OperationState {
	currentAttemptId: string | null;
	lastSnapshot: {
		modelMessages: unknown;
		input?: unknown;
		stage?: string;
		itemKey?: string;
	} | null;
}

interface RetryHookArgs {
	source?: string;
	context?: { operationId?: string };
	error?: unknown;
}

interface StepLike {
	text?: unknown;
	finishReason?: unknown;
	usage?: unknown;
	response?: { modelId?: unknown };
	providerMetadata?: unknown;
}

// Error classification and structured error details come from the unified
// @aqven/core registry: typed class, retryable flag, statusCode, and
// responseBody are journaled alongside the concise error message.

function finishReasonOf(step: StepLike): string | undefined {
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
	if (!metadata || typeof metadata !== "object") return undefined;
	const openrouter = (metadata as Record<string, unknown>).openrouter;
	if (!openrouter || typeof openrouter !== "object") return undefined;
	const provider = (openrouter as Record<string, unknown>).provider;
	return typeof provider === "string" ? provider : undefined;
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

/**
 * Agent-level hooks that journal every LLM attempt into the platform DB.
 *
 * Contract (verified against VoltAgent 2.11 hook semantics):
 * - onPrepareModelMessages fires before each provider request → the attempt
 *   row is written BEFORE the answer arrives (architecture principle 8).
 * - onRetry marks the open attempt "retried" with the cause; the retried
 *   request either re-fires onPrepareModelMessages (new row) or is observed
 *   only at onStepFinish (row created from the last snapshot there).
 * - onFallback closes any open attempt as "retried" and emits an
 *   llm_fallback event so model failover is recorded with step attribution.
 * - onStepFinish completes the open attempt with raw text/usage/finishReason
 *   and the OBSERVED model from step.response (never the configured one, D7).
 * - onEnd fails any still-open attempt so no call goes unrecorded.
 */
export function createJournalHooks(
	journal: Journal,
	agentInfo: {
		agentName: string;
		modelRequested?: string;
		mediaBlobWriter?: MediaBlobWriter;
	},
): Pick<
	AgentHooks,
	"onPrepareModelMessages" | "onStepFinish" | "onRetry" | "onFallback" | "onEnd"
> {
	const operations = new Map<string, OperationState>();

	function operationFor(operationId: string | undefined): OperationState {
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
	): Promise<void> {
		const scope = currentScope();
		if (!scope) return; // agent used outside a aqven run: do not journal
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
			stage: scope.stage,
			itemKey: scope.itemKey,
			agentName: agentInfo.agentName,
			modelRequested: agentInfo.modelRequested,
			input: scope.input,
			prompt,
			modelMessages: preparedMessages,
		});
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

	return {
		onPrepareModelMessages: async ({ modelMessages, context }) => {
			const state = operationFor(context?.operationId);
			await openAttempt(state, modelMessages);
			return {};
		},

		onRetry: async (args) => {
			const retry = args as RetryHookArgs;
			if (retry.source !== "llm") return;
			const state = operationFor(retry.context?.operationId);
			await closeOpenAttempt(state, "retried", retry.error);
		},

		onFallback: async (args) => {
			const state = operationFor(args.context?.operationId);
			await closeOpenAttempt(state, "retried", args.error);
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

		onStepFinish: async ({ step, context }) => {
			const state = operationFor(
				(context as { operationId?: string } | undefined)?.operationId,
			);
			const stepLike = step as StepLike;
			if (!state.currentAttemptId) {
				// Retry path where onPrepareModelMessages did not re-fire:
				// materialize the attempt from the last known snapshot.
				if (state.lastSnapshot) {
					await openAttempt(state, state.lastSnapshot.modelMessages);
				}
			}
			if (!state.currentAttemptId) return;
			const rawOutput =
				typeof stepLike.text === "string" ? stepLike.text : undefined;
			await journal.completeAttempt(state.currentAttemptId, {
				rawOutput,
				// Best effort: structured output is JSON text in generateText steps.
				parsedOutput: parseJsonIfPossible(rawOutput),
				finishReason: finishReasonOf(stepLike),
				usage: stepLike.usage,
				modelObserved: observedModelOf(stepLike),
				providerObserved: observedProviderOf(stepLike),
			});
			state.currentAttemptId = null;
		},

		onEnd: async ({ error, context }) => {
			const operationId = (context as { operationId?: string } | undefined)
				?.operationId;
			const state = operationFor(operationId);
			await closeOpenAttempt(
				state,
				"error",
				error ?? new Error("operation ended without a step"),
			);
			if (operationId) operations.delete(operationId);
		},
	};
}
