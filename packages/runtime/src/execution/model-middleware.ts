/**
 * `LanguageModelV3` execution middleware:
 * - `LlmCallInterceptor` interception (with default fallback adapter to `currentBatchStageContext()`)
 * - Polymorphic `LlmQueuePort.acquireSlot` rate-limit & concurrency slot leasing
 * - Open-weight guided-decoding `responseFormat` suppression on active tool turns
 * - Per-candidate `providerOptions` isolation for heterogeneous fallback arrays
 * - Attempt timeout `Promise.race` (`AttemptTimeoutError`)
 * - 429 (`until_success`, `priority: 1`) and transient fault (`bounded`) retries with `llm_retry` events
 */
import {
	AttemptTimeoutError,
	PlatformError,
	classifyError,
	currentScope,
} from "@aqven/core";
import type { Client } from "@libsql/client";
import { isBatchPendingSignal } from "../batch/context";
import { createAmbientBatchCallInterceptor } from "../batch/interceptor";
import {
	extractProviderFromOptions,
	extractSubProviderPin,
	isJobCancelledError,
	isLanguageModelInstance,
	resolveProviderRouteKey,
	routeKeyOf,
} from "../llm";
import {
	type LlmCallInterceptor,
	type LlmQueuePort,
	SYNC_CACHE_TOKEN_SYMBOL,
} from "../ports/llm-port";
import { isPlainRecord, isPromiseLike, mergeProviderOptions } from "./types";

export const DEFAULT_ATTEMPT_TIMEOUT_MS = 1_800_000;
const MODEL_SETTINGS_SYMBOL = Symbol.for("aqven.execution.modelSettings");

function extractResponseHeaders(
	outcome: unknown,
): Record<string, string> | undefined {
	if (!outcome || typeof outcome !== "object") return undefined;
	const resp = (outcome as { response?: { headers?: unknown } }).response;
	if (!resp?.headers || typeof resp.headers !== "object") return undefined;
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(
		resp.headers as Record<string, unknown>,
	)) {
		if (typeof v === "string") out[k.toLowerCase()] = v;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Default `LlmCallInterceptor` bridging in-process `currentBatchStageContext()`
 * so existing in-process async batch pipelines continue working out-of-the-box.
 */
export function createDefaultBatchCallInterceptor(
	client: Client,
): LlmCallInterceptor {
	return createAmbientBatchCallInterceptor(client);
}

export interface ModelExecutionMiddlewareContext {
	agentName: string;
	agentProviderOptions?: Record<string, unknown>;
	attemptTimeoutMs: number;
	llmQueue: LlmQueuePort;
	llmCallInterceptor: LlmCallInterceptor;
	resolveModelRef: (rawModel: unknown) => unknown;
}

export function wrapModelObjectForExecution(
	ctx: ModelExecutionMiddlewareContext,
	rawModelObj: unknown,
	modelLabel: string,
	maxRetries: number,
	entryProviderOptions?: Record<string, unknown>,
): Record<string, unknown> {
	const rawModelProvider = (rawModelObj as { provider?: unknown } | null)
		?.provider;
	const rawModelSettings = isLanguageModelInstance(rawModelObj)
		? rawModelObj.settings
		: undefined;
	const candidateBaseProviderOptions =
		entryProviderOptions ?? ctx.agentProviderOptions;
	const resolvedProvider = resolveProviderRouteKey({
		modelSettings: rawModelSettings,
		providerOptions: candidateBaseProviderOptions,
		rawModelProvider,
		modelLabel,
	});
	const queueKey = routeKeyOf({
		provider: resolvedProvider,
		model: modelLabel,
	});

	const doGenerateOnce = async (
		args: unknown[],
		priority = 0,
		onRateLimitWait?: (waitMs: number) => void,
	): Promise<unknown> => {
		const rawCall = args[0] as
			| {
					tools?: unknown;
					toolChoice?: { type?: unknown };
					responseFormat?: { type?: unknown };
					providerOptions?: unknown;
					abortSignal?: unknown;
			  }
			| undefined;
		const callAbortSignal =
			rawCall &&
			typeof rawCall === "object" &&
			rawCall.abortSignal instanceof AbortSignal
				? rawCall.abortSignal
				: undefined;

		const slot = await ctx.llmQueue.acquireSlot(queueKey, {
			priority,
			...(callAbortSignal ? { signal: callAbortSignal } : {}),
			...(currentScope()?.runId ? { runId: currentScope()?.runId } : {}),
		});
		const queueWaitMs = slot.queueWaitMs;

		const inner = rawModelObj as {
			provider?: string;
			doGenerate: (...a: never[]) => Promise<unknown>;
		};
		// Open-weight XGrammar / guided-decoding engines (vLLM, SGLang, DeepInfra,
		// Together) compile response_format json_schema from token 0 even when
		// tool_choice is "auto", physically masking out <tool_call> tokens.
		// Suppress responseFormat while tools are active (toolChoice !== "none")
		// on non-mock providers, and keep strict responseFormat when toolChoice === "none".
		const suppressGuidedSchemaForTools =
			inner.provider !== "mock" &&
			rawCall &&
			typeof rawCall === "object" &&
			Array.isArray(rawCall.tools) &&
			rawCall.tools.length > 0 &&
			rawCall.toolChoice?.type !== "none" &&
			rawCall.responseFormat?.type === "json";
		const incomingCallProviderOptions = isPlainRecord(rawCall?.providerOptions)
			? rawCall.providerOptions
			: undefined;
		const mergedCallProviderOptions = mergeProviderOptions(
			candidateBaseProviderOptions,
			incomingCallProviderOptions,
		);
		const hasProviderOptionsUpdate =
			rawCall !== undefined &&
			typeof rawCall === "object" &&
			mergedCallProviderOptions !== undefined &&
			mergedCallProviderOptions !== rawCall.providerOptions;
		const callArgs =
			suppressGuidedSchemaForTools || hasProviderOptionsUpdate
				? [
						{
							...(rawCall as Record<string, unknown>),
							...(suppressGuidedSchemaForTools
								? { responseFormat: { type: "text" } }
								: {}),
							...(hasProviderOptionsUpdate
								? { providerOptions: mergedCallProviderOptions }
								: {}),
						},
						...args.slice(1),
					]
				: args;

		const baseDoGenerate = inner.doGenerate.bind(inner);
		const guarded = Promise.resolve(
			baseDoGenerate(...(callArgs as never[])),
		).catch((error: unknown) => {
			throw classifyError(error);
		});
		guarded.catch(() => {});

		let rejectTimeout: (error: Error) => void = () => {};
		const timeout = new Promise<never>((_resolve, reject) => {
			rejectTimeout = reject;
		});
		const timer = setTimeout(() => {
			rejectTimeout(
				new AttemptTimeoutError({
					class: "timeout",
					retryable: true,
					message: `LLM call timed out after ${ctx.attemptTimeoutMs}ms (stalled connection)`,
					causeChain: [],
				}),
			);
		}, ctx.attemptTimeoutMs);
		timer.unref?.();

		let releaseOutcome:
			| {
					failureClass?: string;
					responseHeaders?: Record<string, string>;
			  }
			| undefined;
		try {
			const outcome = await Promise.race([guarded, timeout]).finally(() =>
				clearTimeout(timer),
			);
			releaseOutcome = {
				responseHeaders: extractResponseHeaders(outcome),
			};
			if (queueWaitMs > 0 && outcome && typeof outcome === "object") {
				(outcome as { providerMetadata?: unknown }).providerMetadata = {
					...((outcome as { providerMetadata?: object }).providerMetadata ??
						{}),
					aqven: {
						queueWaitMs,
						queueKey,
					},
				};
			}
			return outcome;
		} catch (error) {
			if (error instanceof PlatformError && error.class === "rate_limited") {
				const waitMs = await ctx.llmQueue.reportRateLimit(
					queueKey,
					{ responseHeaders: error.responseHeaders },
					slot.leaseId,
				);
				onRateLimitWait?.(waitMs);
				releaseOutcome = {
					failureClass: "rate_limited",
					responseHeaders: error.responseHeaders,
				};
			} else {
				const classified =
					error instanceof PlatformError ? error : classifyError(error);
				releaseOutcome = {
					failureClass: classified.class,
					responseHeaders: classified.responseHeaders,
				};
			}
			throw error;
		} finally {
			await slot.release(releaseOutcome);
		}
	};

	const generateWithRetry = async (...args: unknown[]): Promise<unknown> => {
		const rawCall = args[0];
		const rawCallRecord = isPlainRecord(rawCall) ? rawCall : undefined;
		const incomingCallProviderOptions = isPlainRecord(
			rawCallRecord?.providerOptions,
		)
			? rawCallRecord.providerOptions
			: undefined;
		const mergedCallProviderOptions = mergeProviderOptions(
			candidateBaseProviderOptions,
			incomingCallProviderOptions,
		);
		const subProviderPin =
			extractSubProviderPin(rawModelSettings) ??
			extractProviderFromOptions(mergedCallProviderOptions);
		const interceptCallOptions = rawCallRecord
			? mergedCallProviderOptions
				? { ...rawCallRecord, providerOptions: mergedCallProviderOptions }
				: { ...rawCallRecord }
			: rawCall;
		if (isPlainRecord(interceptCallOptions) && rawModelSettings !== undefined) {
			Object.defineProperty(interceptCallOptions, MODEL_SETTINGS_SYMBOL, {
				value: rawModelSettings,
				enumerable: false,
				configurable: true,
			});
		}
		const callSignal =
			rawCallRecord?.abortSignal instanceof AbortSignal
				? rawCallRecord.abortSignal
				: undefined;

		const interceptOutcome = await ctx.llmCallInterceptor.beforeGenerate({
			agentName: ctx.agentName,
			...(resolvedProvider !== undefined ? { provider: resolvedProvider } : {}),
			modelId: modelLabel,
			...(subProviderPin !== undefined ? { providerPin: subProviderPin } : {}),
			callOptions: interceptCallOptions,
			...(callSignal ? { signal: callSignal } : {}),
		});
		if (interceptOutcome.kind === "hydrated") {
			return interceptOutcome.result;
		}

		let attempt = 0;
		let faultRetries = 0;
		let priority = 0;
		let quotaWaitElapsedMs = 0;
		const backoffMs = (error: PlatformError, n: number): number => {
			if (error.class === "rate_limited") {
				const retryAfter = error.responseHeaders?.["retry-after"];
				if (retryAfter && Number(retryAfter) > 0) {
					return Math.min(Number(retryAfter) * 1000, 60_000);
				}
			}
			return Math.min(2000 * 2 ** n + Math.random() * 500, 60_000);
		};

		for (;;) {
			let reportedRateLimitWaitMs: number | undefined;
			try {
				const outcome = await doGenerateOnce(args, priority, (waitMs) => {
					reportedRateLimitWaitMs = waitMs;
				});
				const afterToken =
					interceptOutcome.kind === "proceed_sync"
						? interceptOutcome[SYNC_CACHE_TOKEN_SYMBOL]
						: undefined;
				if (afterToken !== undefined && ctx.llmCallInterceptor.afterGenerate) {
					await ctx.llmCallInterceptor.afterGenerate(afterToken, outcome);
				}
				return outcome;
			} catch (error) {
				if (
					isJobCancelledError(error) ||
					isBatchPendingSignal(error) ||
					ctx.llmCallInterceptor.isControlSignal?.(error)
				) {
					throw error;
				}
				const classified = classifyError(error);
				if (!classified.retryable || maxRetries === 0) {
					throw classified;
				}
				if (classified.class === "rate_limited") {
					const waitMs =
						reportedRateLimitWaitMs ??
						(await ctx.llmQueue.reportRateLimit(queueKey, {
							responseHeaders: classified.responseHeaders,
						}));
					const maxQuotaWaitMs = ctx.llmQueue.maxQuotaWaitMsOf(queueKey);
					if (quotaWaitElapsedMs + waitMs > maxQuotaWaitMs) {
						throw classified;
					}
					quotaWaitElapsedMs += waitMs;
					priority = 1;
					const scope = currentScope();
					if (scope?.journal?.emit) {
						await scope.journal.emit(scope.runId, "llm_retry", {
							stepRowId: scope.stepRowId ?? null,
							route: queueKey,
							attempt: attempt + 1,
							maxRetries,
							retryBudget: "until_success",
							class: classified.class,
							retryable: classified.retryable,
							message: classified.message,
							statusCode: classified.statusCode,
							responseBody: classified.responseBody,
							causeChain: classified.causeChain,
							waitMs,
							stage: scope.stage,
							itemKey: scope.itemKey,
						});
					}
					attempt += 1;
					continue;
				}
				if (faultRetries >= maxRetries) {
					throw classified;
				}
				const waitMs = backoffMs(classified, faultRetries);
				const scope = currentScope();
				if (scope?.journal?.emit) {
					await scope.journal.emit(scope.runId, "llm_retry", {
						stepRowId: scope.stepRowId ?? null,
						route: queueKey,
						attempt: attempt + 1,
						maxRetries,
						retryBudget: "bounded",
						class: classified.class,
						retryable: classified.retryable,
						message: classified.message,
						statusCode: classified.statusCode,
						responseBody: classified.responseBody,
						causeChain: classified.causeChain,
						waitMs,
						stage: scope.stage,
						itemKey: scope.itemKey,
					});
				}
				await new Promise((resolve) => setTimeout(resolve, waitMs));
				faultRetries += 1;
				attempt += 1;
			}
		}
	};

	const rawObj = rawModelObj as Record<string, unknown>;
	const wrapped = Object.create(
		Object.getPrototypeOf(rawObj),
		Object.getOwnPropertyDescriptors(rawObj),
	) as Record<string, unknown>;
	if (typeof rawObj.doStream === "function") {
		wrapped.doStream = (rawObj.doStream as (...a: never[]) => unknown).bind(
			rawObj,
		);
	}
	if (rawObj.provider === "mock" && wrapped.supportedUrls === undefined) {
		wrapped.supportedUrls = { "*/*": [/^https?:\/\//i] };
	}
	wrapped.doGenerate = generateWithRetry;
	return wrapped;
}

export function wrapModelTargetForExecution(
	ctx: ModelExecutionMiddlewareContext,
	rawTarget: unknown,
	modelLabel: string,
	maxRetries: number,
	entryProviderOptions?: Record<string, unknown>,
): unknown {
	const resolved = ctx.resolveModelRef(rawTarget);
	if (typeof resolved === "function") {
		return async (...fnArgs: unknown[]) => {
			const dynamicOut = await (resolved as (...a: unknown[]) => unknown)(
				...fnArgs,
			);
			const materialized = await ctx.resolveModelRef(dynamicOut);
			return wrapModelObjectForExecution(
				ctx,
				materialized,
				modelLabel,
				maxRetries,
				entryProviderOptions,
			);
		};
	}
	if (isPromiseLike(resolved)) {
		return async () =>
			wrapModelObjectForExecution(
				ctx,
				await resolved,
				modelLabel,
				maxRetries,
				entryProviderOptions,
			);
	}
	return wrapModelObjectForExecution(
		ctx,
		resolved,
		modelLabel,
		maxRetries,
		entryProviderOptions,
	);
}
