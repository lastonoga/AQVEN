import type {
	PipelineExecutionMode,
	RunKind,
	StageCheckPolicy,
} from "@aqven/db";
import {
	hasUnrecoveredFailedBatchItems,
	pollAndHydrateBatchJobs,
} from "../batch-engine";
import { loadAqvenConfig, resolveWorkflowMaxInFlight } from "../config";
import { RuntimeStateError } from "../errors";
import { findCampaignsWithConvergedBarriers } from "../repositories/pipeline-repository";
import {
	finalizeOrphanedPipelineItemRuns,
	inspectPipelineRunningLeases,
} from "../restart-lease";
import type { ProbeRuntime } from "../runtime";
import {
	advancePipelineBarriers,
	queryExternalWaitingBatchStages,
	resolveCampaignBatchMode,
	shouldReleaseItemExecution,
} from "./barrier-coordinator";
import {
	collectTopLevelStepStageMap,
	expandTransitiveDownstreamStages,
} from "./builder";
import {
	applyPipelineStageEviction,
	buildStageEvictionPlan,
	deleteEvictedStageRecords,
	resolvePipelineReplayStepId,
} from "./checkpoint-helper";
import { compilePipelineItemProbe } from "./compiler";
import { resolvePipelineFromLookup } from "./discovery";
import {
	buildWaitingBatchCampaignWhereSql,
	computeAndPersistCampaignRollup,
	resolveEffectiveBatchConfig,
	resolveEvaluateEmbedder,
} from "./rollup";
import type {
	BatchSyncPipelineOutcome,
	BatchSyncResult,
	DurableCompletedStageMeta,
	PipelineDefinition,
	PipelineLookupInput,
	SyncPipelineBatchesOptions,
} from "./types";
import { CampaignWaveCoordinator } from "./wave-barrier";

const activeBatchSyncCampaignIds = new Set<string>();

/**
 * Poll open `batch_jobs` in SQLite, download completed results into `batch_job_items`
 * (executing poison-pill quarantine + `N - 1` clean resubmit automatically when needed),
 * and when all open batches for a `waiting_batch` `pipeline_run` have settled,
 * resume waiting items from their durable checkpoints — advancing them either to the
 * next batch wave (`waiting_batch`) or all the way to `done`.
 */
export async function syncPipelineBatches(
	runtime: ProbeRuntime,
	pipelinesById: PipelineLookupInput,
	options: SyncPipelineBatchesOptions = {},
): Promise<BatchSyncResult> {
	const probesDir = options.probesDir;
	const projectConfig =
		runtime.config ?? (await loadAqvenConfig(probesDir)) ?? undefined;
	const effectiveBatchConfig = resolveEffectiveBatchConfig(
		projectConfig?.batch,
		options.batchTransportOverride,
	);

	const pollSummary = await pollAndHydrateBatchJobs({
		client: runtime.client,
		batchConfig: effectiveBatchConfig,
		transportOverride: options.batchTransportOverride,
		pipelineRunId: options.pipelineRunId,
		batchJobId: options.batchJobId,
		signal: options.signal,
	});

	const resumedPipelines: BatchSyncPipelineOutcome[] = [];
	if (options.resumeWaitingPipelines === false) {
		return { ...pollSummary, resumedPipelines };
	}

	const { whereSql, args: campaignArgs } = buildWaitingBatchCampaignWhereSql(
		options.pipelineRunId,
	);
	const waitingCampaigns = (
		await runtime.client.execute({
			sql: `SELECT pipeline_run_id, pipeline_id, dataset_ref, kind, mode, on_check_fail, items_total
			      FROM pipeline_runs
			      WHERE ${whereSql}
			      ORDER BY started_at`,
			args: campaignArgs,
		})
	).rows;

	const evaluateEmbedder = resolveEvaluateEmbedder(runtime, projectConfig);

	for (const campaignRow of waitingCampaigns) {
		const pipelineRunId = String(campaignRow.pipeline_run_id);
		const pipelineId = String(campaignRow.pipeline_id);
		if (activeBatchSyncCampaignIds.has(pipelineRunId)) {
			continue;
		}

		const openJobsRes = await runtime.client.execute({
			sql: `SELECT COUNT(*) AS n FROM batch_jobs
			      WHERE pipeline_run_id = ?
			        AND superseded_at IS NULL
			        AND status IN ('collecting', 'submitting', 'validating', 'in_progress', 'finalizing')`,
			args: [pipelineRunId],
		});
		if (Number(openJobsRes.rows[0]?.n ?? 0) > 0) {
			continue;
		}
		if (
			effectiveBatchConfig.onBatchFail !== "fallback_sync" &&
			(await hasUnrecoveredFailedBatchItems(runtime.client, {
				pipelineRunId,
			}))
		) {
			continue;
		}

		const leases = await inspectPipelineRunningLeases(
			runtime.client,
			pipelineRunId,
			pipelineId,
		);
		if (leases.liveRunIds.length > 0) {
			continue;
		}

		const basePipeline = resolvePipelineFromLookup(pipelinesById, pipelineId);
		if (!basePipeline) {
			if (options.pipelineRunId) {
				throw new RuntimeStateError(
					`Pipeline definition "${pipelineId}" not found while syncing pipeline_run ${pipelineRunId}`,
				);
			}
			continue;
		}

		const autoRecoveredOrphanIds =
			leases.orphanedRunIds.length > 0
				? await finalizeOrphanedPipelineItemRuns(
						runtime.client,
						pipelineRunId,
						leases.orphanedRunIds,
						"owner process exited during batch campaign execution",
					)
				: [];

		const effectivePipeline: PipelineDefinition = {
			...basePipeline,
			execution: {
				...basePipeline.execution,
				mode: String(
					campaignRow.mode ?? basePipeline.execution?.mode ?? "settle",
				) as PipelineExecutionMode,
				onCheckFail: String(
					campaignRow.on_check_fail ??
						basePipeline.execution?.onCheckFail ??
						"block",
				) as StageCheckPolicy,
			},
		};

		const orphanPlaceholders =
			autoRecoveredOrphanIds.length > 0
				? `OR r.run_id IN (${autoRecoveredOrphanIds.map(() => "?").join(", ")})`
				: "";

		const waitingItemRows = (
			await runtime.client.execute({
				sql: `SELECT r.run_id, r.item_key, r.item_label, r.status, r.suspend_json, r.workflow_execution_id
				      FROM runs r
				      WHERE r.pipeline_run_id = ? AND r.probe_id = ?
				        AND (
				          (r.status = 'suspended' AND json_extract(r.suspend_json, '$.reasonCode') = 'waiting_batch')
				          OR EXISTS (
				            SELECT 1 FROM pipeline_stage_results psr
				            WHERE psr.pipeline_run_id = r.pipeline_run_id
				              AND psr.run_id = r.run_id
				              AND psr.status = 'waiting_batch'
				          )
				          OR (
				            r.status = 'aborted'
				            AND EXISTS (
				              SELECT 1 FROM batch_job_items bji
				              WHERE bji.pipeline_run_id = r.pipeline_run_id
				                AND bji.run_id = r.run_id
				                AND bji.status = 'completed'
				                AND NOT EXISTS (
				                  SELECT 1 FROM pipeline_stage_results psr2
				                  WHERE psr2.run_id = r.run_id
				                    AND psr2.stage_id = bji.stage_id
				                    AND psr2.status IN ('done', 'skipped')
				                )
				            )
				          )
				          ${orphanPlaceholders}
				        )
				      ORDER BY r.started_at, r.item_key`,
				args: [pipelineRunId, pipelineId, ...autoRecoveredOrphanIds],
			})
		).rows;

		if (waitingItemRows.length === 0) {
			const baseMax = resolveWorkflowMaxInFlight(projectConfig);
			await advancePipelineBarriers({
				runtime,
				pipeline: effectivePipeline,
				pipelineRunId,
				datasetRef: String(campaignRow.dataset_ref ?? ""),
				kind: String(campaignRow.kind ?? "smoke") as RunKind,
				itemsTotal: Number(campaignRow.items_total ?? 0) || undefined,
				projectConfig,
				effectiveBatchConfig,
				batchMode: "detach",
				baseMaxInFlight: baseMax,
				pollIntervalMs: Math.max(
					10,
					effectiveBatchConfig.pollIntervalMs ?? 15_000,
				),
				stageBarrier: effectivePipeline.execution?.stageBarrier ?? "batch",
				skipBreakpoints: options.skipBreakpoints,
				batchTransportOverride: options.batchTransportOverride,
				evaluateEmbedder,
			});
			const rollup = await computeAndPersistCampaignRollup(
				runtime,
				pipelineRunId,
			);
			resumedPipelines.push({
				pipelineRunId,
				pipelineId,
				status: rollup.status,
				resumedItemsCount: 0,
				counts: rollup.counts,
				costUsd: rollup.costUsd,
			});
			continue;
		}

		activeBatchSyncCampaignIds.add(pipelineRunId);
		let rollup: Awaited<ReturnType<typeof computeAndPersistCampaignRollup>>;
		try {
			await runtime.journal.updatePipelineRunStatus(pipelineRunId, "running");

			const completedStagesRows = (
				await runtime.client.execute({
					sql: `SELECT run_id, stage_id, status FROM pipeline_stage_results
					      WHERE pipeline_run_id = ? AND status IN ('done', 'skipped')`,
					args: [pipelineRunId],
				})
			).rows;
			const completedByRunId = new Map<string, Set<string>>();
			const completedStatusByRunId = new Map<
				string,
				Array<{ stageId: string; status: string }>
			>();
			for (const csr of completedStagesRows) {
				const rid = String(csr.run_id);
				const sid = String(csr.stage_id);
				const st = String(csr.status);
				let set = completedByRunId.get(rid);
				if (!set) {
					set = new Set<string>();
					completedByRunId.set(rid, set);
				}
				set.add(sid);
				let list = completedStatusByRunId.get(rid);
				if (!list) {
					list = [];
					completedStatusByRunId.set(rid, list);
				}
				list.push({ stageId: sid, status: st });
			}

			const itemMetaByRunId = new Map<
				string,
				{ itemKey: string; itemLabel?: string }
			>();
			for (const row of waitingItemRows) {
				const rid = String(row.run_id);
				const ik = String(row.item_key ?? rid);
				itemMetaByRunId.set(rid, {
					itemKey: ik,
					itemLabel: String(row.item_label ?? ik),
				});
			}

			const topLevelSteps = collectTopLevelStepStageMap(
				effectivePipeline.stages,
			);
			const nodeById = new Map(
				effectivePipeline.graph.nodes.map((node) => [node.id, node]),
			);
			const baseMaxInFlight = resolveWorkflowMaxInFlight(projectConfig);
			const stageBarrier = effectivePipeline.execution?.stageBarrier ?? "batch";
			const sliceSize = Math.max(
				1,
				effectiveBatchConfig.waveMaxItems ??
					Math.max(baseMaxInFlight, waitingItemRows.length, 512),
			);
			const pollIntervalMs = Math.max(
				10,
				effectiveBatchConfig.pollIntervalMs ?? 15_000,
			);
			const activeWaitingIds = new Set(
				waitingItemRows.map((r) => String(r.run_id)),
			);
			const externalWaitingBatchStages = await queryExternalWaitingBatchStages(
				runtime.client,
				pipelineRunId,
				activeWaitingIds,
			);

			for (
				let offset = 0;
				offset < waitingItemRows.length;
				offset += sliceSize
			) {
				const slice = waitingItemRows.slice(offset, offset + sliceSize);
				const waveCoordinator = new CampaignWaveCoordinator({
					runtime,
					pipelineRunId,
					pipelineId,
					batchConfig: effectiveBatchConfig,
					transportOverride: options.batchTransportOverride,
					detach: true,
					pollIntervalMs,
					graph: effectivePipeline.graph,
					stageBarrier,
					externalWaitingBatchStages,
				});
				for (const row of slice) {
					const rid = String(row.run_id);
					waveCoordinator.registerActiveItem(rid, completedByRunId.get(rid));
				}

				const firstRow = slice[0];
				const firstRunId = String(firstRow?.run_id ?? "");
				const firstKey = String(firstRow?.item_key ?? firstRunId);
				const sharedItemProbe = compilePipelineItemProbe(effectivePipeline, {
					runtime,
					pipeline: effectivePipeline,
					pipelineRunId,
					datasetRef: String(campaignRow.dataset_ref ?? ""),
					kind: String(campaignRow.kind ?? "smoke") as RunKind,
					itemsTotal:
						Number(campaignRow.items_total ?? waitingItemRows.length) ||
						waitingItemRows.length,
					skipBreakpoints: options.skipBreakpoints,
					itemKey: firstKey,
					itemLabel: String(firstRow?.item_label ?? firstKey),
					itemMetaByRunId,
					waveCoordinator,
					evaluateEmbedder,
				});

				for (const row of slice) {
					const execId =
						row.workflow_execution_id != null &&
						String(row.workflow_execution_id).length > 0
							? String(row.workflow_execution_id)
							: String(row.run_id);
					await runtime.compactExecutionStateIfOversized?.(execId);
				}

				await Promise.all(
					slice.map(async (row) => {
						const runId = String(row.run_id);
						let shouldRelease = true;
						try {
							if (String(row.status) === "suspended") {
								const summary = await runtime.resumeHitlProbe(sharedItemProbe, {
									runId,
									resumeData: { __aqvenBatchResume: true },
									skipLifecycleHooks: true,
								});
								shouldRelease = shouldReleaseItemExecution(summary);
							} else {
								const stageRows = (
									await runtime.client.execute({
										sql: `SELECT stage_id, status
										      FROM pipeline_stage_results
										      WHERE pipeline_run_id = ? AND run_id = ?`,
										args: [pipelineRunId, runId],
									})
								).rows;
								const evictedSeeds: string[] = [];
								for (const sr of stageRows) {
									const st = String(sr.status);
									if (st !== "done" && st !== "skipped") {
										evictedSeeds.push(String(sr.stage_id));
									}
								}
								const evictedStages = expandTransitiveDownstreamStages(
									effectivePipeline.graph,
									evictedSeeds,
								);
								const hydratedCompleted: Record<
									string,
									DurableCompletedStageMeta
								> = {};
								for (const entry of completedStatusByRunId.get(runId) ?? []) {
									if (evictedStages.has(entry.stageId)) continue;
									if (entry.status === "skipped") {
										hydratedCompleted[entry.stageId] = { skipped: true };
									} else if (entry.status === "done") {
										hydratedCompleted[entry.stageId] = { skipped: false };
									}
								}

								const evictionPlan = buildStageEvictionPlan({
									hydratedCompleted,
									evictedStages,
									nodeById,
								});

								await deleteEvictedStageRecords(runtime, {
									pipelineRunId,
									runId,
									evictedStages,
									preserveWaitingBatch: true,
								});

								if (String(row.status) === "running") {
									await runtime.client.execute({
										sql: "UPDATE runs SET status = 'aborted' WHERE run_id = ? AND status = 'running'",
										args: [runId],
									});
								}

								const summary = await runtime.retryProbeInPlace(
									sharedItemProbe,
									{
										runId,
										forceDanger: true,
										skipLifecycleHooks: true,
										mutateSourceState: (sourceState) =>
											applyPipelineStageEviction(sourceState, evictionPlan),
										stepId: (effectiveState, workflowSteps) =>
											resolvePipelineReplayStepId(
												effectiveState,
												workflowSteps,
												topLevelSteps,
												evictionPlan,
												effectivePipeline.id,
											),
									},
								);
								shouldRelease = shouldReleaseItemExecution(summary);
							}
						} finally {
							if (shouldRelease) {
								runtime.releaseExecution?.(runId);
							}
							waveCoordinator.removeActiveItem(runId);
						}
					}),
				);
			}

			await advancePipelineBarriers({
				runtime,
				pipeline: effectivePipeline,
				pipelineRunId,
				datasetRef: String(campaignRow.dataset_ref ?? ""),
				kind: String(campaignRow.kind ?? "smoke") as RunKind,
				itemsTotal:
					Number(campaignRow.items_total ?? waitingItemRows.length) ||
					waitingItemRows.length,
				projectConfig,
				effectiveBatchConfig,
				batchMode: "detach",
				baseMaxInFlight,
				pollIntervalMs,
				stageBarrier,
				skipBreakpoints: options.skipBreakpoints,
				batchTransportOverride: options.batchTransportOverride,
				evaluateEmbedder,
			});
		} finally {
			activeBatchSyncCampaignIds.delete(pipelineRunId);
			rollup = await computeAndPersistCampaignRollup(runtime, pipelineRunId);
		}

		resumedPipelines.push({
			pipelineRunId,
			pipelineId,
			status: rollup.status,
			resumedItemsCount: waitingItemRows.length,
			counts: rollup.counts,
			costUsd: rollup.costUsd,
		});
	}

	const handledCampaignIds = new Set<string>([
		...activeBatchSyncCampaignIds,
		...waitingCampaigns.map((r) => String(r.pipeline_run_id)),
		...resumedPipelines.map((r) => r.pipelineRunId),
	]);
	const convergedBarriers = await findCampaignsWithConvergedBarriers(
		runtime.client,
		{
			pipelineRunId: options.pipelineRunId,
			onBatchFail: effectiveBatchConfig.onBatchFail,
			excludePipelineRunIds: handledCampaignIds,
		},
	);

	for (const candidate of convergedBarriers) {
		const { pipelineRunId, pipelineId } = candidate;
		if (activeBatchSyncCampaignIds.has(pipelineRunId)) continue;

		const basePipeline = resolvePipelineFromLookup(pipelinesById, pipelineId);
		if (!basePipeline) continue;

		activeBatchSyncCampaignIds.add(pipelineRunId);
		try {
			if (candidate.orphanedRunIds.length > 0) {
				await finalizeOrphanedPipelineItemRuns(
					runtime.client,
					pipelineRunId,
					candidate.orphanedRunIds,
					"owner process exited during pipeline barrier execution",
				);
			}

			const headerRes = await runtime.client.execute({
				sql: "SELECT items_total FROM pipeline_runs WHERE pipeline_run_id = ? LIMIT 1",
				args: [pipelineRunId],
			});
			const itemsTotal =
				Number(headerRes.rows[0]?.items_total ?? 0) || undefined;

			const effectivePipeline: PipelineDefinition = {
				...basePipeline,
				execution: {
					...basePipeline.execution,
					mode: candidate.mode,
					onCheckFail: candidate.onCheckFail,
				},
			};
			const hasAnyBatchTransport =
				Boolean(options.batchTransportOverride) ||
				Object.keys(effectiveBatchConfig.transports ?? {}).length > 0;
			const resolvedBatchMode = await resolveCampaignBatchMode({
				client: runtime.client,
				pipelineRunId,
				pipeline: effectivePipeline,
				hasAnyBatchTransport,
			});
			const baseMax = resolveWorkflowMaxInFlight(projectConfig);
			const advancedItems = await advancePipelineBarriers({
				runtime,
				pipeline: effectivePipeline,
				pipelineRunId,
				datasetRef: candidate.datasetRef,
				kind: candidate.kind,
				itemsTotal,
				projectConfig,
				effectiveBatchConfig,
				batchMode: resolvedBatchMode === "none" ? "none" : "detach",
				baseMaxInFlight: baseMax,
				pollIntervalMs: Math.max(
					10,
					effectiveBatchConfig.pollIntervalMs ?? 15_000,
				),
				stageBarrier:
					effectivePipeline.execution?.stageBarrier ??
					(resolvedBatchMode !== "none" ? "batch" : "none"),
				skipBreakpoints: options.skipBreakpoints,
				batchTransportOverride: options.batchTransportOverride,
				evaluateEmbedder,
			});
			const rollup = await computeAndPersistCampaignRollup(
				runtime,
				pipelineRunId,
			);
			resumedPipelines.push({
				pipelineRunId,
				pipelineId,
				status: rollup.status,
				resumedItemsCount: advancedItems.length,
				counts: rollup.counts,
				costUsd: rollup.costUsd,
			});
		} finally {
			activeBatchSyncCampaignIds.delete(pipelineRunId);
		}
	}

	return {
		...pollSummary,
		resumedPipelines,
	};
}
