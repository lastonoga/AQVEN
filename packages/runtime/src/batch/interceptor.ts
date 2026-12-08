/**
 * Port-clean ambient `LlmCallInterceptor` adapting `BatchStageContext` for
 * `execution/model-middleware.ts` without coupling `execution/` to `batch/*`.
 */
import { currentScope } from "@aqven/core";
import type { Client } from "@libsql/client";
import { extractProviderFromOptions } from "../llm/model-spec";
import { hasActiveOperatorGuidance } from "../operator-guidance";
import type {
	LlmCallInterceptInput,
	LlmCallInterceptOutcome,
	LlmCallInterceptor,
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
import { resolveBatchRoute } from "./router";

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

/**
 * Create an ambient `LlmCallInterceptor` driven by `currentBatchStageContext()`.
 *
 * Returns:
 * - `{ kind: "proceed_sync" }` when outside a batch stage, during repair/tool/HITL
 *   passes, when a route is disabled (`enabled: false`), or when the request was
 *   quarantined / bypassed (`minBatchSize` sync bypass).
 * - `{ kind: "hydrated", result }` when a completed `batch_job_items` row matches
 *   `(runId, stageId, requestHash)`.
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

		async beforeGenerate(
			input: LlmCallInterceptInput,
		): Promise<LlmCallInterceptOutcome> {
			const batchCtx = currentBatchStageContext();
			if (!batchCtx) {
				return { kind: "proceed_sync" };
			}

			const scope = currentScope();
			const syncBypassKey = `${scope?.runId ?? batchCtx.runId}::${scope?.stepRowId ?? ""}::${scope?.stage ?? ""}::${scope?.itemKey ?? batchCtx.itemKey}`;
			const isRepairOrFallbackStep =
				(scope?.stepRowId !== undefined &&
					batchCtx.repairedStepRowIds.has(scope.stepRowId)) ||
				batchCtx.repairedStepRowIds.has(syncBypassKey);
			const isOperatorGuidedRetry = hasActiveOperatorGuidance();
			const rawCall = isPlainRecord(input.callOptions)
				? input.callOptions
				: undefined;

			if (
				isRepairOrFallbackStep ||
				isOperatorGuidedRetry ||
				!rawCall ||
				hasActiveToolsInCallOptions(rawCall)
			) {
				return { kind: "proceed_sync" };
			}

			const subProviderPin =
				input.providerPin ??
				extractProviderFromOptions(rawCall.providerOptions);
			const route = await resolveBatchRoute({
				batchConfig: batchCtx.batchConfig,
				transportOverride: batchCtx.transportOverride,
				provider: input.provider,
				model: input.modelId,
				providerPin: subProviderPin,
			});
			if (!route) {
				return { kind: "proceed_sync" };
			}

			const leaveCall = batchCtx.tracker.onCallEnter(scope?.stepRowId);
			try {
				const modelSettings =
					(input as { modelSettings?: unknown }).modelSettings ??
					(rawCall as Record<symbol, unknown>)[
						Symbol.for("aqven.execution.modelSettings")
					];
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
						throw new Error(
							`Stage "${batchCtx.stageId}" contains media unsupported by batch transport "${route.transport.id}" and no stageMedia hook is configured`,
						);
					}
					return { kind: "proceed_sync" };
				}

				const runId = scope?.runId ?? batchCtx.runId;
				const requestBypassKey = `${runId}::${batchCtx.stageId}::${converted.requestHash}`;
				const resolvedClient =
					explicitClient ??
					batchCtx.client ??
					extractClientFromJournal(scope?.journal);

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
					return { kind: "proceed_sync" };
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
							mediaCount: converted.mediaCount,
							payloadBytes: converted.payloadBytes,
						});
					}
					batchCtx.onPendingSignal();
					await batchCtx.tracker.onCollectorHit(scope?.stepRowId);
					throw new BatchPendingSignal(batchCtx.stageId, converted.requestHash);
				}

				return { kind: "proceed_sync" };
			} finally {
				leaveCall();
			}
		},
	};
}
