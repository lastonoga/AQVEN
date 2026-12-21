/**
 * Port-clean ambient `LlmCallInterceptor` adapting `BatchStageContext` for
 * `execution/model-middleware.ts` without coupling `execution/` to `batch/*`.
 */
import { currentScope } from "@aqven/core";
import type { Client } from "@libsql/client";
import { BatchExecutionError } from "../errors";
import { extractProviderFromOptions } from "../llm/model-spec";
import { hasActiveOperatorGuidance } from "../operator-guidance";
import {
	type LlmCallInterceptInput,
	type LlmCallInterceptOutcome,
	type LlmCallInterceptor,
	SYNC_CACHE_TOKEN_SYMBOL,
} from "../ports/llm-port";
import {
	BatchPendingSignal,
	currentBatchStageContext,
	hasActiveToolsInCallOptions,
	isBatchPendingSignal,
} from "./context";
import { convertCallOptionsToBatchRequest } from "./converter";
import {
	type BatchItemLookupOutcome,
	findCompletedBatchItem,
} from "./hydrator";
import {
	resolveBatchRoute,
	resolveFallbackTransportForCacheLookup,
} from "./router";
import {
	type BatchSyncCacheToken,
	computeSyncCallHash,
	findCachedBatchSyncCall,
	storeCachedBatchSyncCall,
} from "./sync-cache";

export interface AmbientBatchCallInterceptorOptions {
	readonly client?: Client;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isClientLike(value: unknown): value is Client {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as { execute?: unknown }).execute === "function" &&
		typeof (value as { batch?: unknown }).batch === "function"
	);
}

function extractClientFromJournal(journal: unknown): Client | undefined {
	if (!journal || typeof journal !== "object") return undefined;
	const candidate = (journal as { client?: unknown }).client;
	return isClientLike(candidate) ? candidate : undefined;
}

function isDedupHydratedResult(result: unknown): boolean {
	if (!isPlainRecord(result) || !isPlainRecord(result.providerMetadata)) {
		return false;
	}
	const aqven = result.providerMetadata.aqven;
	return isPlainRecord(aqven) && aqven.dedupAttempt === true;
}

function isBatchSyncCacheToken(value: unknown): value is BatchSyncCacheToken {
	return (
		isPlainRecord(value) &&
		typeof value.runId === "string" &&
		typeof value.stageId === "string" &&
		typeof value.callHash === "string" &&
		isClientLike(value.client)
	);
}

/**
 * Create an ambient `LlmCallInterceptor` driven by `currentBatchStageContext()`.
 *
 * Returns:
 * - `{ kind: "proceed_sync", afterGenerateToken? }` when outside a batch stage,
 *   during repair/tool/HITL passes, when a route is disabled (`enabled: false`),
 *   or when the request was quarantined / bypassed (`minBatchSize` sync bypass).
 * - `{ kind: "hydrated", result }` when a completed `batch_job_items` row OR
 *   previously completed intra-stage `batch_sync_calls` entry matches.
 * - Throws `BatchPendingSignal` after registering the request into the wave's
 *   `BatchWaveCollector` during `collect_or_execute` collection passes.
 */
export function createAmbientBatchCallInterceptor(
	options?: Client | AmbientBatchCallInterceptorOptions,
): LlmCallInterceptor {
	const explicitClient = isClientLike(options) ? options : options?.client;

	return {
		isControlSignal(error: unknown): boolean {
			return isBatchPendingSignal(error);
		},

		async afterGenerate(token: unknown, outcome: unknown): Promise<void> {
			if (!isBatchSyncCacheToken(token)) return;
			await storeCachedBatchSyncCall(token, outcome);
		},

		async beforeGenerate(
			input: LlmCallInterceptInput,
		): Promise<LlmCallInterceptOutcome> {
			const batchCtx = currentBatchStageContext();
			if (!batchCtx) {
				return { kind: "proceed_sync" };
			}

			const scope = currentScope();
			const runId = scope?.runId ?? batchCtx.runId;
			const syncBypassKey = `${runId}::${scope?.stepRowId ?? ""}::${scope?.stage ?? ""}::${scope?.itemKey ?? batchCtx.itemKey}`;
			const isRepairOrFallbackStep =
				(scope?.stepRowId !== undefined &&
					batchCtx.repairedStepRowIds.has(scope.stepRowId)) ||
				batchCtx.repairedStepRowIds.has(syncBypassKey);
			const isOperatorGuidedRetry = hasActiveOperatorGuidance();
			const rawCall = isPlainRecord(input.callOptions)
				? input.callOptions
				: undefined;

			if (isOperatorGuidedRetry || !rawCall) {
				if (scope?.stepRowId) {
					batchCtx.dedupHydratedStepRowIds.delete(scope.stepRowId);
				}
				return { kind: "proceed_sync" };
			}

			const subProviderPin =
				input.providerPin ??
				extractProviderFromOptions(rawCall.providerOptions);
			const resolvedClient =
				explicitClient ??
				batchCtx.client ??
				extractClientFromJournal(scope?.journal);

			// Check durable intra-stage sync call cache (`batch_sync_calls`) first so
			// already-completed sync sub-steps (`enabled: false`, schema-repair rounds,
			// tool turns, `minBatchSize` sync-bypassed calls, and quarantined fallbacks)
			// replay deterministically across multi-wave stage resumptions.
			let syncCacheToken: BatchSyncCacheToken | undefined;
			if (resolvedClient) {
				const callHash = computeSyncCallHash({
					modelId: input.modelId,
					provider: input.provider,
					providerPin: subProviderPin,
					agentName: input.agentName,
					scopeStage: scope?.stage,
					scopeItemKey:
						scope?.itemKey != null ? String(scope.itemKey) : undefined,
					callOptions: rawCall,
				});
				const cachedSync = await findCachedBatchSyncCall(resolvedClient, {
					runId,
					stageId: batchCtx.stageId,
					callHash,
				});
				if (cachedSync) {
					if (scope?.stepRowId) {
						batchCtx.dedupHydratedStepRowIds.add(scope.stepRowId);
					}
					return { kind: "hydrated", result: cachedSync };
				}
				syncCacheToken = {
					client: resolvedClient,
					pipelineRunId: batchCtx.pipelineRunId,
					runId,
					itemKey: batchCtx.itemKey,
					stageId: batchCtx.stageId,
					...(scope?.stepRowId ? { stepRowId: scope.stepRowId } : {}),
					callHash,
					...(input.agentName ? { agentName: input.agentName } : {}),
					modelRequested: input.modelId,
				};
			}

			const proceedSync = (): LlmCallInterceptOutcome => {
				if (scope?.stepRowId) {
					batchCtx.dedupHydratedStepRowIds.delete(scope.stepRowId);
				}
				const out: LlmCallInterceptOutcome = { kind: "proceed_sync" };
				if (syncCacheToken) {
					Object.defineProperty(out, SYNC_CACHE_TOKEN_SYMBOL, {
						value: syncCacheToken,
						enumerable: false,
						configurable: true,
					});
				}
				return out;
			};

			if (isRepairOrFallbackStep || hasActiveToolsInCallOptions(rawCall)) {
				return proceedSync();
			}

			const modelSettings =
				(input as { modelSettings?: unknown }).modelSettings ??
				(rawCall as Record<symbol, unknown>)[
					Symbol.for("aqven.execution.modelSettings")
				];

			const route = await resolveBatchRoute({
				batchConfig: batchCtx.batchConfig,
				transportOverride: batchCtx.transportOverride,
				provider: input.provider,
				model: input.modelId,
				providerPin: subProviderPin,
			});
			if (!route) {
				// If a route was switched to `enabled: false` mid-campaign, still reuse any
				// already-completed `batch_job_items` responses from earlier waves at $0!
				const cacheTransport = resolveFallbackTransportForCacheLookup(
					batchCtx.batchConfig,
					batchCtx.transportOverride,
				);
				if (resolvedClient && cacheTransport) {
					try {
						const convertedForCache = await convertCallOptionsToBatchRequest({
							callOptions: rawCall,
							transport: cacheTransport,
							batchConfig: batchCtx.batchConfig,
							modelRequested: input.modelId,
							batchModelId: input.modelId,
							providerPin: subProviderPin,
							modelSettings,
							mediaUrlCache: batchCtx.mediaUrlCache,
						});
						if (convertedForCache.eligible) {
							const priorLookup = await findCompletedBatchItem(resolvedClient, {
								runId,
								stageId: batchCtx.stageId,
								requestHash: convertedForCache.requestHash,
								batchModelId: input.modelId,
								consumedBatchItemsInPass: batchCtx.consumedBatchItemsInPass,
								onBatchFail: batchCtx.batchConfig.onBatchFail,
							});
							if (priorLookup.kind === "completed") {
								if (scope?.stepRowId) {
									if (isDedupHydratedResult(priorLookup.generateResult)) {
										batchCtx.dedupHydratedStepRowIds.add(scope.stepRowId);
									} else {
										batchCtx.dedupHydratedStepRowIds.delete(scope.stepRowId);
									}
								}
								return {
									kind: "hydrated",
									result: priorLookup.generateResult,
								};
							}
						}
					} catch {
						// Fall through cleanly to real-time sync execution.
					}
				}
				return proceedSync();
			}

			const leaveCall = batchCtx.tracker.onCallEnter(scope?.stepRowId);
			try {
				const converted = await convertCallOptionsToBatchRequest({
					callOptions: rawCall,
					transport: route.transport,
					batchConfig: batchCtx.batchConfig,
					modelRequested: input.modelId,
					batchModelId: route.batchModelId,
					providerPin: route.providerPin,
					modelSettings,
					mediaUrlCache: batchCtx.mediaUrlCache,
				});

				if (!converted.eligible) {
					if (
						converted.reason === "unsupported_media" &&
						batchCtx.batchConfig.onUnsupportedMedia === "error"
					) {
						throw new BatchExecutionError(
							`Stage "${batchCtx.stageId}" contains media unsupported by batch transport "${route.transport.id}" and no stageMedia hook is configured`,
						);
					}
					return proceedSync();
				}

				const requestBypassKey = `${runId}::${batchCtx.stageId}::${converted.requestHash}`;

				const lookup: BatchItemLookupOutcome = resolvedClient
					? await findCompletedBatchItem(resolvedClient, {
							runId,
							stageId: batchCtx.stageId,
							requestHash: converted.requestHash,
							batchModelId: route.batchModelId,
							consumedBatchItemsInPass: batchCtx.consumedBatchItemsInPass,
							onBatchFail: batchCtx.batchConfig.onBatchFail,
						})
					: { kind: "missing" };

				if (lookup.kind === "completed") {
					if (scope?.stepRowId) {
						if (isDedupHydratedResult(lookup.generateResult)) {
							batchCtx.dedupHydratedStepRowIds.add(scope.stepRowId);
						} else {
							batchCtx.dedupHydratedStepRowIds.delete(scope.stepRowId);
						}
					}
					return { kind: "hydrated", result: lookup.generateResult };
				}

				if (
					lookup.kind === "force_sync_fallback" ||
					batchCtx.syncBypassRequestKeys.has(requestBypassKey)
				) {
					if (scope?.stepRowId) {
						batchCtx.repairedStepRowIds.add(scope.stepRowId);
					}
					batchCtx.repairedStepRowIds.add(syncBypassKey);
					return proceedSync();
				}

				if (batchCtx.mode === "collect_or_execute") {
					if (lookup.kind === "in_flight") {
						batchCtx.collector.linkExistingInFlightJob(lookup.batchJobId, {
							runId,
							itemKey: batchCtx.itemKey,
							stageId: batchCtx.stageId,
						});
					} else {
						batchCtx.collector.register({
							pipelineRunId: batchCtx.pipelineRunId,
							pipelineId: batchCtx.pipelineId,
							runId,
							itemKey: batchCtx.itemKey,
							stageId: batchCtx.stageId,
							...(input.agentName ? { agentName: input.agentName } : {}),
							modelRequested: input.modelId,
							batchModelId: route.batchModelId,
							...(route.providerPin ? { providerPin: route.providerPin } : {}),
							transport: route.transport,
							endpoint: "/v1/chat/completions",
							requestHash: converted.requestHash,
							body: converted.body,
							requestJson: converted.requestJson,
							mediaCount: converted.mediaCount,
							payloadBytes: converted.payloadBytes,
						});
					}
					batchCtx.onPendingSignal();
					await batchCtx.tracker.onCollectorHit(scope?.stepRowId);
					throw new BatchPendingSignal(batchCtx.stageId, converted.requestHash);
				}

				return proceedSync();
			} finally {
				leaveCall();
			}
		},
	};
}
