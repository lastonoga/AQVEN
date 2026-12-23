/**
 * `LanguageModelV3` execution middleware:
 * - `LlmCallInterceptor` interception (with default fallback adapter to `currentBatchStageContext()`)
 * - Polymorphic `LlmQueuePort.acquireSlot` rate-limit & concurrency slot leasing
 * - Open-weight guided-decoding `responseFormat` suppression on active tool turns
 * - Per-candidate `providerOptions` isolation for heterogeneous fallback arrays
 * - Real per-attempt `AbortController` injection (`abortSignal`) so timed-out requests
 *   physically abort TCP/TLS sockets BEFORE releasing `LlmBroker` slots
 * - Wrapped `doStream` with slot leasing + `60s` chunk-idle timeout
 * - 429 (`until_success`, `priority: 1`) and transient fault (`bounded`) retries with `llm_retry` events
 */
import {
	AttemptTimeoutError,
	PlatformError,
	classifyError,
	currentScope,
} from "@aqven/core";
import {
	DEFERRED_LOCAL_FILE_URLS_SYMBOL,
	hydrateDeferredLocalFileUrlsInPrompt,
} from "@aqven/patterns";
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
export const DEFAULT_STREAM_CHUNK_IDLE_TIMEOUT_MS = 60_000;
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
	streamChunkIdleTimeoutMs?: number;
	llmQueue: LlmQueuePort;
	llmCallInterceptor: LlmCallInterceptor;
	resolveModelRef: (rawModel: unknown) => unknown;
}

interface RawModelCallShape {
	tools?: unknown;
	toolChoice?: { type?: unknown };
	responseFormat?: { type?: unknown };
	providerOptions?: unknown;
	abortSignal?: unknown;
}

function buildPreparedCallArgs(params: {
	args: unknown[];
	rawCall: RawModelCallShape | undefined;
	providerName: string | undefined;
	candidateBaseProviderOptions: Record<string, unknown> | undefined;
	attemptSignal: AbortSignal;
}): unknown[] {
	const {
		args,
		rawCall,
		providerName,
		candidateBaseProviderOptions,
		attemptSignal,
	} = params;
	if (!rawCall || typeof rawCall !== "object") {
		return args;
	}

	// Open-weight XGrammar / guided-decoding engines (vLLM, SGLang, DeepInfra,
	// Together) compile response_format json_schema from token 0 even when
	// tool_choice is "auto", physically masking out <tool_call> tokens.
	// Suppress responseFormat while tools are active (toolChoice !== "none")
	// on non-mock providers, and keep strict responseFormat when toolChoice === "none".
	const suppressGuidedSchemaForTools =
		providerName !== "mock" &&
		Array.isArray(rawCall.tools) &&
		rawCall.tools.length > 0 &&
		rawCall.toolChoice?.type !== "none" &&
		rawCall.responseFormat?.type === "json";

	const incomingCallProviderOptions = isPlainRecord(rawCall.providerOptions)
		? rawCall.providerOptions
		: undefined;
	const mergedCallProviderOptions = mergeProviderOptions(
		candidateBaseProviderOptions,
		incomingCallProviderOptions,
	);
	const hasProviderOptionsUpdate =
		mergedCallProviderOptions !== undefined &&
		mergedCallProviderOptions !== rawCall.providerOptions;

	return [
		{
			...(rawCall as Record<string, unknown>),
			abortSignal: attemptSignal,
			...(suppressGuidedSchemaForTools
				? { responseFormat: { type: "text" } }
				: {}),
			...(hasProviderOptionsUpdate
				? { providerOptions: mergedCallProviderOptions }
				: {}),
		},
		...args.slice(1),
	];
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
		const rawCall = args[0] as RawModelCallShape | undefined;
		const callAbortSignal =
			rawCall &&
			typeof rawCall === "object" &&
			rawCall.abortSignal instanceof AbortSignal
				? rawCall.abortSignal
				: undefined;

		if (callAbortSignal?.aborted) {
			throw classifyError(
				callAbortSignal.reason ??
					new DOMException("The operation was aborted.", "AbortError"),
			);
		}

		const slot = await ctx.llmQueue.acquireSlot(queueKey, {
			priority,
			...(callAbortSignal ? { signal: callAbortSignal } : {}),
			...(currentScope()?.runId ? { runId: currentScope()?.runId } : {}),
		});
		const queueWaitMs = slot.queueWaitMs;

		const attemptAbort = new AbortController();
		let cleanupCallerAbort: (() => void) | undefined;
		if (callAbortSignal) {
			if (callAbortSignal.aborted) {
				await slot.release({ failureClass: "abort" });
				throw classifyError(
					callAbortSignal.reason ??
						new DOMException("The operation was aborted.", "AbortError"),
				);
			}
			const onCallerAbort = () => {
				attemptAbort.abort(
					callAbortSignal.reason ??
						new DOMException("The operation was aborted.", "AbortError"),
				);
			};
			callAbortSignal.addEventListener("abort", onCallerAbort, { once: true });
			cleanupCallerAbort = () =>
				callAbortSignal.removeEventListener("abort", onCallerAbort);
		}

		const inner = rawModelObj as {
			provider?: string;
			doGenerate: (...a: never[]) => Promise<unknown>;
		};
		const callArgs = buildPreparedCallArgs({
			args,
			rawCall,
			providerName: inner.provider,
			candidateBaseProviderOptions,
			attemptSignal: attemptAbort.signal,
		});
		let hydratedCallArgs = callArgs;
		try {
			const firstArg = callArgs[0];
			if (isPlainRecord(firstArg) && "prompt" in firstArg) {
				const hydratedPrompt = await hydrateDeferredLocalFileUrlsInPrompt(
					firstArg.prompt,
				);
				if (hydratedPrompt !== firstArg.prompt) {
					hydratedCallArgs = [
						{ ...firstArg, prompt: hydratedPrompt },
						...callArgs.slice(1),
					];
				}
			}
		} catch (hydrateErr) {
			cleanupCallerAbort?.();
			const classifiedHydrateErr = classifyError(hydrateErr);
			await slot.release({ failureClass: classifiedHydrateErr.class });
			throw classifiedHydrateErr;
		}

		let timedOutError: AttemptTimeoutError | undefined;
		let rejectTimeout: (error: Error) => void = () => {};
		const timeout = new Promise<never>((_resolve, reject) => {
			rejectTimeout = reject;
		});
		const timer = setTimeout(() => {
			timedOutError = new AttemptTimeoutError({
				class: "timeout",
				retryable: true,
				message: `LLM call timed out after ${ctx.attemptTimeoutMs}ms (stalled connection)`,
				causeChain: [],
			});
			// Physically abort underlying HTTP/TLS socket BEFORE unblocking slot release!
			attemptAbort.abort(timedOutError);
			rejectTimeout(timedOutError);
		}, ctx.attemptTimeoutMs);
		timer.unref?.();

		const baseDoGenerate = inner.doGenerate.bind(inner);
		const guarded = Promise.resolve(
			baseDoGenerate(...(hydratedCallArgs as never[])),
		).catch((error: unknown) => {
			if (timedOutError && !callAbortSignal?.aborted) {
				throw timedOutError;
			}
			throw classifyError(error);
		});
		guarded.catch(() => {});

		let releaseOutcome:
			| {
					failureClass?: string;
					responseHeaders?: Record<string, string>;
			  }
			| undefined;
		try {
			const outcome = await Promise.race([guarded, timeout]).finally(() => {
				clearTimeout(timer);
				cleanupCallerAbort?.();
			});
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
			const effectiveError =
				timedOutError && !callAbortSignal?.aborted ? timedOutError : error;
			if (
				effectiveError instanceof PlatformError &&
				effectiveError.class === "rate_limited"
			) {
				const waitMs = await ctx.llmQueue.reportRateLimit(
					queueKey,
					{ responseHeaders: effectiveError.responseHeaders },
					slot.leaseId,
				);
				onRateLimitWait?.(waitMs);
				releaseOutcome = {
					failureClass: "rate_limited",
					responseHeaders: effectiveError.responseHeaders,
				};
			} else {
				const classified =
					effectiveError instanceof PlatformError
						? effectiveError
						: classifyError(effectiveError);
				releaseOutcome = {
					failureClass: classified.class,
					responseHeaders: classified.responseHeaders,
				};
			}
			throw effectiveError;
		} finally {
			await slot.release(releaseOutcome);
		}
	};

	const wrapDoStream = (
		origDoStream: (...a: never[]) => Promise<unknown>,
		providerName: string | undefined,
	) => {
		return async (...args: unknown[]): Promise<unknown> => {
			const rawCall = args[0] as RawModelCallShape | undefined;
			const callAbortSignal =
				rawCall &&
				typeof rawCall === "object" &&
				rawCall.abortSignal instanceof AbortSignal
					? rawCall.abortSignal
					: undefined;

			if (callAbortSignal?.aborted) {
				throw classifyError(
					callAbortSignal.reason ??
						new DOMException("The operation was aborted.", "AbortError"),
				);
			}

			const slot = await ctx.llmQueue.acquireSlot(queueKey, {
				...(callAbortSignal ? { signal: callAbortSignal } : {}),
				...(currentScope()?.runId ? { runId: currentScope()?.runId } : {}),
			});

			const streamAbort = new AbortController();
			let cleanupCallerAbort: (() => void) | undefined;
			if (callAbortSignal) {
				const onCallerAbort = () => {
					streamAbort.abort(
						callAbortSignal.reason ??
							new DOMException("The operation was aborted.", "AbortError"),
					);
				};
				callAbortSignal.addEventListener("abort", onCallerAbort, {
					once: true,
				});
				cleanupCallerAbort = () =>
					callAbortSignal.removeEventListener("abort", onCallerAbort);
			}

			const chunkIdleTimeoutMs = Math.min(
				ctx.attemptTimeoutMs,
				ctx.streamChunkIdleTimeoutMs ?? DEFAULT_STREAM_CHUNK_IDLE_TIMEOUT_MS,
			);

			let slotReleased = false;
			const releaseSlotOnce = async (outcome?: {
				failureClass?: string;
				responseHeaders?: Record<string, string>;
			}) => {
				if (slotReleased) return;
				slotReleased = true;
				cleanupCallerAbort?.();
				await slot.release(outcome);
			};

			const callArgs = buildPreparedCallArgs({
				args,
				rawCall,
				providerName,
				candidateBaseProviderOptions,
				attemptSignal: streamAbort.signal,
			});
			let hydratedStreamArgs = callArgs;
			try {
				const firstArg = callArgs[0];
				if (isPlainRecord(firstArg) && "prompt" in firstArg) {
					const hydratedPrompt = await hydrateDeferredLocalFileUrlsInPrompt(
						firstArg.prompt,
					);
					if (hydratedPrompt !== firstArg.prompt) {
						hydratedStreamArgs = [
							{ ...firstArg, prompt: hydratedPrompt },
							...callArgs.slice(1),
						];
					}
				}
			} catch (hydrateErr) {
				const classifiedHydrateErr = classifyError(hydrateErr);
				await releaseSlotOnce({ failureClass: classifiedHydrateErr.class });
				throw classifiedHydrateErr;
			}

			let initTimedOutErr: AttemptTimeoutError | undefined;
			let rejectInitTimeout: (err: Error) => void = () => {};
			const initTimeout = new Promise<never>((_resolve, reject) => {
				rejectInitTimeout = reject;
			});
			const initTimer = setTimeout(() => {
				initTimedOutErr = new AttemptTimeoutError({
					class: "timeout",
					retryable: true,
					message: `LLM stream start timed out after ${chunkIdleTimeoutMs}ms`,
					causeChain: [],
				});
				streamAbort.abort(initTimedOutErr);
				rejectInitTimeout(initTimedOutErr);
			}, chunkIdleTimeoutMs);
			initTimer.unref?.();

			const startPromise = Promise.resolve(
				origDoStream(...(hydratedStreamArgs as never[])),
			);
			startPromise.catch(() => {});

			let rawResult: unknown;
			try {
				rawResult = await Promise.race([startPromise, initTimeout]).finally(
					() => clearTimeout(initTimer),
				);
			} catch (err) {
				const effectiveErr =
					initTimedOutErr && !callAbortSignal?.aborted ? initTimedOutErr : err;
				const classified = classifyError(effectiveErr);
				if (classified.class === "rate_limited") {
					await ctx.llmQueue.reportRateLimit(
						queueKey,
						{ responseHeaders: classified.responseHeaders },
						slot.leaseId,
					);
				}
				await releaseSlotOnce({
					failureClass: classified.class,
					responseHeaders: classified.responseHeaders,
				});
				throw classified;
			}

			const responseHeaders = extractResponseHeaders(rawResult);
			const rawStream =
				rawResult && typeof rawResult === "object"
					? (rawResult as { stream?: ReadableStream<unknown> }).stream
					: undefined;

			if (!rawStream || typeof rawStream.getReader !== "function") {
				await releaseSlotOnce({ responseHeaders });
				return rawResult;
			}

			const reader = rawStream.getReader();
			let idleTimer: NodeJS.Timeout | undefined;
			let chunkTimedOutErr: AttemptTimeoutError | undefined;

			const clearIdleTimer = () => {
				if (idleTimer) {
					clearTimeout(idleTimer);
					idleTimer = undefined;
				}
			};

			const guardedStream = new ReadableStream<unknown>({
				async pull(controller) {
					let rejectChunkIdle: (err: Error) => void = () => {};
					const idlePromise = new Promise<never>((_resolve, reject) => {
						rejectChunkIdle = reject;
					});
					clearIdleTimer();
					idleTimer = setTimeout(() => {
						chunkTimedOutErr = new AttemptTimeoutError({
							class: "timeout",
							retryable: true,
							message: `LLM stream chunk idle timed out after ${chunkIdleTimeoutMs}ms`,
							causeChain: [],
						});
						streamAbort.abort(chunkTimedOutErr);
						rejectChunkIdle(chunkTimedOutErr);
					}, chunkIdleTimeoutMs);
					idleTimer.unref?.();

					const readPromise = reader.read();
					readPromise.catch(() => {});

					try {
						const step = await Promise.race([readPromise, idlePromise]).finally(
							clearIdleTimer,
						);
						if (chunkTimedOutErr) {
							throw chunkTimedOutErr;
						}
						if (step.done) {
							await releaseSlotOnce({ responseHeaders });
							controller.close();
							return;
						}
						controller.enqueue(step.value);
					} catch (err) {
						clearIdleTimer();
						const effectiveErr =
							chunkTimedOutErr && !callAbortSignal?.aborted
								? chunkTimedOutErr
								: err;
						void reader.cancel(effectiveErr).catch(() => {});
						const classified = classifyError(effectiveErr);
						if (classified.class === "rate_limited") {
							await ctx.llmQueue.reportRateLimit(
								queueKey,
								{ responseHeaders: classified.responseHeaders },
								slot.leaseId,
							);
						}
						await releaseSlotOnce({
							failureClass: classified.class,
							responseHeaders: classified.responseHeaders ?? responseHeaders,
						});
						controller.error(classified);
					}
				},
				async cancel(reason) {
					clearIdleTimer();
					streamAbort.abort(reason);
					await reader.cancel(reason).catch(() => {});
					await releaseSlotOnce({ responseHeaders });
				},
			});

			return {
				...(rawResult as Record<string, unknown>),
				stream: guardedStream,
			};
		};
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
		Object.defineProperty(wrapped, "doStream", {
			value: wrapDoStream(
				(rawObj.doStream as (...a: never[]) => Promise<unknown>).bind(rawObj),
				typeof rawObj.provider === "string" ? rawObj.provider : undefined,
			),
			writable: true,
			enumerable: true,
			configurable: true,
		});
	}
	Object.defineProperty(wrapped, "supportedUrls", {
		get: () =>
			augmentSupportedUrlsForDeferredLocalFiles(
				rawObj.supportedUrls,
				rawObj.provider === "mock",
			),
		enumerable: true,
		configurable: true,
	});
	Object.defineProperty(wrapped, DEFERRED_LOCAL_FILE_URLS_SYMBOL, {
		value: true,
		enumerable: false,
		configurable: true,
	});
	Object.defineProperty(wrapped, "doGenerate", {
		value: generateWithRetry,
		writable: true,
		enumerable: true,
		configurable: true,
	});
	return wrapped;
}

function mergeLocalFileSchemeIntoUrlMap(
	resolvedUrls: unknown,
	isMockProvider: boolean,
): Record<string, RegExp[]> {
	const merged: Record<string, RegExp[]> = {};
	if (isPlainRecord(resolvedUrls)) {
		for (const [mime, patterns] of Object.entries(resolvedUrls)) {
			if (Array.isArray(patterns)) {
				merged[mime] = [...(patterns as RegExp[]), /^file:\/\//i];
			}
		}
	}
	const existingStar = merged["*/*"] ?? [];
	const hasDeclaredPatterns = Object.keys(merged).length > 0;
	merged["*/*"] =
		isMockProvider && !hasDeclaredPatterns
			? [...existingStar, /^https?:\/\//i, /^file:\/\//i]
			: [...existingStar, /^file:\/\//i];
	return merged;
}

function augmentSupportedUrlsForDeferredLocalFiles(
	rawSupportedUrls: unknown,
	isMockProvider: boolean,
): unknown {
	if (isPromiseLike(rawSupportedUrls)) {
		return rawSupportedUrls.then((resolved) =>
			mergeLocalFileSchemeIntoUrlMap(resolved, isMockProvider),
		);
	}
	return mergeLocalFileSchemeIntoUrlMap(rawSupportedUrls, isMockProvider);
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
