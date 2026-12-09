import { resolvePolicy } from "@aqven/core";
import type {
	PipelineExecutionMode,
	RunKind,
	StageCheckPolicy,
} from "@aqven/db";
import { loadAqvenConfig, resolveWorkflowMaxInFlight } from "../config";
import {
	finalizeOrphanedPipelineItemRuns,
	inspectPipelineRunningLeases,
} from "../restart-lease";
import type { ProbeRuntime, RunSummary } from "../runtime";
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
import {
	computeAndPersistCampaignRollup,
	resolveEvaluateEmbedder,
	runAdaptiveItemWindow,
} from "./rollup";
import type {
	DurableCompletedStageMeta,
	PipelineCampaignItemSummary,
	PipelineDefinition,
	RetryPipelineRunOptions,
	RetryPipelineRunSummary,
} from "./types";
import { CampaignWaveCoordinator } from "./wave-barrier";

/**
 * In-place stage-checkpoint retry for failed/aborted (or explicitly targeted `--stage` + `--items`)
 * items of an existing `pipeline_run` without re-executing completed upstream or sibling `andAll` stages.
 */
export async function retryPipelineRun(
	runtime: ProbeRuntime,
	pipeline: PipelineDefinition,
	options: RetryPipelineRunOptions,
	probesDir?: string,
): Promise<RetryPipelineRunSummary> {
	const campaignRow = (
		await runtime.client.execute({
			sql: `SELECT pipeline_run_id, pipeline_id, pipeline_hash, dataset_ref,
			             kind, status, mode, on_check_fail
			      FROM pipeline_runs WHERE pipeline_run_id = ?`,
			args: [options.pipelineRunId],
		})
	).rows[0];
	if (!campaignRow) {
		throw new Error(`Pipeline run not found: ${options.pipelineRunId}`);
	}
	if (String(campaignRow.pipeline_id) !== pipeline.id) {
		throw new Error(
			`Pipeline run ${options.pipelineRunId} belongs to "${String(campaignRow.pipeline_id)}", not "${pipeline.id}"`,
		);
	}
	const retryLeaseInspection = await inspectPipelineRunningLeases(
		runtime.client,
		options.pipelineRunId,
		pipeline.id,
		options.unclaimedGraceMs !== undefined
			? { unclaimedGraceMs: options.unclaimedGraceMs }
			: undefined,
	);
	if (retryLeaseInspection.liveRunIds.length > 0) {
		throw new Error(
			`Pipeline run ${options.pipelineRunId} is currently running; wait for active items to settle before retrying`,
		);
	}
	if (retryLeaseInspection.orphanedRunIds.length > 0) {
		await finalizeOrphanedPipelineItemRuns(
			runtime.client,
			options.pipelineRunId,
			retryLeaseInspection.orphanedRunIds,
			"owner process exited before pipeline retry",
			options.unclaimedGraceMs !== undefined
				? { unclaimedGraceMs: options.unclaimedGraceMs }
				: undefined,
		);
	}
	if (String(campaignRow.status) === "running") {
		await computeAndPersistCampaignRollup(runtime, options.pipelineRunId);
	}

	const campaignMode = String(
		campaignRow.mode ?? pipeline.execution?.mode ?? "settle",
	) as PipelineExecutionMode;
	const campaignOnCheckFail = String(
		campaignRow.on_check_fail ?? pipeline.execution?.onCheckFail ?? "block",
	) as StageCheckPolicy;
	const haltOnSuspend = pipeline.execution?.haltOnSuspend ?? false;

	const effectivePipeline: PipelineDefinition = {
		...pipeline,
		execution: {
			...pipeline.execution,
			mode: campaignMode,
			onCheckFail: campaignOnCheckFail,
		},
	};

	const policy = resolvePolicy({ cli: options.policyOverride });
	const registrationProbe = compilePipelineItemProbe(effectivePipeline);
	const { probeHash: livePipelineHash } = await runtime.prepareProbeWorkflow(
		registrationProbe,
		{
			policy,
			modelOverride: options.modelOverride,
		},
	);

	const storedPipelineHash = String(campaignRow.pipeline_hash);
	const hashMismatch = livePipelineHash !== storedPipelineHash;
	if (hashMismatch && !options.forceDanger) {
		throw new Error(
			`pipeline_hash mismatch for pipeline_run ${options.pipelineRunId}: stored ${storedPipelineHash}, current ${livePipelineHash} (pass --force-danger only when upstream checkpoint schemas remain compatible)`,
		);
	}

	const nodeById = new Map(
		effectivePipeline.graph.nodes.map((node) => [node.id, node]),
	);
	let explicitStageEvicted = new Set<string>();
	const evictedContainerIds = new Set<string>();
	if (options.stageId !== undefined) {
		if (nodeById.has(options.stageId)) {
			explicitStageEvicted = expandTransitiveDownstreamStages(
				effectivePipeline.graph,
				[options.stageId],
			);
		} else {
			const groupNodes = effectivePipeline.graph.nodes.filter(
				(n) =>
					n.branchGroup === options.stageId ||
					n.parentPipelineStageId === options.stageId ||
					(n.parentPipelineStageId?.startsWith(`${options.stageId}/`) ?? false),
			);
			if (groupNodes.length === 0) {
				throw new Error(
					`Stage "${options.stageId}" not found in pipeline "${effectivePipeline.id}". Available stages: ${effectivePipeline.graph.nodes.map((n) => n.id).join(", ")}`,
				);
			}
			evictedContainerIds.add(options.stageId);
			explicitStageEvicted = expandTransitiveDownstreamStages(
				effectivePipeline.graph,
				groupNodes.map((n) => n.id),
			);
		}
	}

	const allItemRows = (
		await runtime.client.execute({
			sql: `SELECT run_id, probe_hash, item_key, item_label, status
			      FROM runs
			      WHERE pipeline_run_id = ? AND probe_id = ?
			      ORDER BY started_at, item_key`,
			args: [options.pipelineRunId, effectivePipeline.id],
		})
	).rows;

	const itemKeyFilter =
		options.itemKeys && options.itemKeys.length > 0
			? new Set(options.itemKeys)
			: undefined;

	const matching = allItemRows.filter((row) => {
		const st = String(row.status);
		if (st === "suspended" || st === "running" || st === "evaluating") {
			return false;
		}
		const itemKey = String(row.item_key ?? "");
		if (itemKeyFilter && !itemKeyFilter.has(itemKey)) return false;
		if (st === "error" || st === "aborted") return true;
		if (st === "done" && itemKeyFilter && options.stageId !== undefined) {
			return true;
		}
		return false;
	});

	if (matching.length === 0) {
		const rollup = await computeAndPersistCampaignRollup(
			runtime,
			options.pipelineRunId,
		);
		return {
			pipelineRunId: options.pipelineRunId,
			pipelineId: effectivePipeline.id,
			matchedCount: 0,
			status: rollup.status,
			counts: rollup.counts,
			costUsd: rollup.costUsd,
			retriedItems: [],
		};
	}

	const mismatchedItem = matching.find(
		(row) =>
			typeof row.probe_hash === "string" && row.probe_hash !== livePipelineHash,
	);
	if (mismatchedItem && !options.forceDanger) {
		throw new Error(
			`probe_hash mismatch for item "${String(mismatchedItem.item_key ?? mismatchedItem.run_id)}" (${String(mismatchedItem.run_id)}): source ${String(mismatchedItem.probe_hash)}, current ${livePipelineHash} (pass --force-danger only when upstream checkpoint schemas remain compatible)`,
		);
	}

	if (hashMismatch && options.forceDanger) {
		await runtime.client.execute({
			sql: "UPDATE pipeline_runs SET pipeline_hash = ? WHERE pipeline_run_id = ?",
			args: [livePipelineHash, options.pipelineRunId],
		});
	}
	await runtime.journal.updatePipelineRunStatus(
		options.pipelineRunId,
		"running",
	);

	const projectConfig =
		runtime.config ?? (await loadAqvenConfig(probesDir)) ?? undefined;
	const maxInFlight = resolveWorkflowMaxInFlight(projectConfig);
	const evaluateEmbedder = resolveEvaluateEmbedder(runtime, projectConfig);

	let isBatchCampaign = false;
	const batchTableCheck = await runtime.client.execute(
		"SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'batch_jobs'",
	);
	if (Number(batchTableCheck.rows[0]?.n ?? 0) > 0) {
		const bjRes = await runtime.client.execute({
			sql: "SELECT COUNT(*) AS n FROM batch_jobs WHERE pipeline_run_id = ?",
			args: [options.pipelineRunId],
		});
		isBatchCampaign = Number(bjRes.rows[0]?.n ?? 0) > 0;
	}
	const batchConfig = projectConfig?.batch;
	const explicitBatch = options.batch === true || options.batch === "detach";
	const useBatchWaveOnRetry =
		(explicitBatch || isBatchCampaign) &&
		Boolean(batchConfig) &&
		Object.keys(batchConfig?.transports ?? {}).length > 0;

	let retryWaveCoordinator: CampaignWaveCoordinator | undefined;
	if (useBatchWaveOnRetry && batchConfig) {
		retryWaveCoordinator = new CampaignWaveCoordinator({
			runtime,
			pipelineRunId: options.pipelineRunId,
			pipelineId: effectivePipeline.id,
			batchConfig,
			detach:
				options.batch === "detach" ||
				(options.batch === undefined && isBatchCampaign),
			pollIntervalMs: Math.max(10, batchConfig.pollIntervalMs ?? 15_000),
		});
		const matchIds = matching.map((r) => String(r.run_id));
		const ph = matchIds.map(() => "?").join(", ");
		const existingStages = (
			await runtime.client.execute({
				sql: `SELECT run_id, stage_id, status FROM pipeline_stage_results
				      WHERE pipeline_run_id = ? AND run_id IN (${ph})`,
				args: [options.pipelineRunId, ...matchIds],
			})
		).rows;
		const byRun = new Map<string, Array<{ stageId: string; status: string }>>();
		for (const sr of existingStages) {
			const rid = String(sr.run_id);
			const list = byRun.get(rid) ?? [];
			list.push({
				stageId: String(sr.stage_id),
				status: String(sr.status),
			});
			byRun.set(rid, list);
		}
		for (const row of matching) {
			const rid = String(row.run_id);
			const rowsForItem = byRun.get(rid) ?? [];
			const failedSeeds = rowsForItem
				.filter(
					(s) =>
						s.status === "error" ||
						s.status === "blocked" ||
						s.status === "running",
				)
				.map((s) => s.stageId);
			const evicted = expandTransitiveDownstreamStages(
				effectivePipeline.graph,
				[...explicitStageEvicted, ...failedSeeds],
			);
			const preserved = rowsForItem
				.filter(
					(s) =>
						(s.status === "done" || s.status === "skipped") &&
						!evicted.has(s.stageId),
				)
				.map((s) => s.stageId);
			retryWaveCoordinator.registerActiveItem(rid, preserved);
		}
	}

	const topLevelSteps = collectTopLevelStepStageMap(effectivePipeline.stages);
	const retriedItems: Array<PipelineCampaignItemSummary | undefined> =
		new Array(matching.length);
	let stopLaunching = false;
	const effectiveMaxInFlight = retryWaveCoordinator
		? Math.max(maxInFlight, matching.length)
		: maxInFlight;

	let rollup: Awaited<ReturnType<typeof computeAndPersistCampaignRollup>>;
	try {
		await runAdaptiveItemWindow({
			items: matching,
			maxInFlight: effectiveMaxInFlight,
			shouldStopLaunching: () => stopLaunching,
			executeItem: async (row, idx) => {
				const runId = String(row.run_id);
				const itemKey = String(row.item_key ?? runId);
				const itemLabel = String(row.item_label ?? itemKey);

				const stageRows = (
					await runtime.client.execute({
						sql: `SELECT stage_id, status
						      FROM pipeline_stage_results
						      WHERE pipeline_run_id = ? AND run_id = ?`,
						args: [options.pipelineRunId, runId],
					})
				).rows;

				const itemFailedSeeds: string[] = [];
				for (const sr of stageRows) {
					const st = String(sr.status);
					if (st === "error" || st === "blocked" || st === "running") {
						itemFailedSeeds.push(String(sr.stage_id));
					}
				}
				const evictedStages = expandTransitiveDownstreamStages(
					effectivePipeline.graph,
					[...explicitStageEvicted, ...itemFailedSeeds],
				);

				const hydratedCompleted: Record<string, DurableCompletedStageMeta> = {};
				for (const sr of stageRows) {
					const stageId = String(sr.stage_id);
					const st = String(sr.status);
					if (evictedStages.has(stageId)) continue;
					if (st === "skipped") {
						hydratedCompleted[stageId] = { skipped: true };
					} else if (st === "done") {
						hydratedCompleted[stageId] = { skipped: false };
					}
				}

				const evictionPlan = buildStageEvictionPlan({
					hydratedCompleted,
					evictedStages,
					nodeById,
					explicitContainerIds: evictedContainerIds,
					hasExplicitStageTarget: options.stageId !== undefined,
				});

				await deleteEvictedStageRecords(runtime, {
					pipelineRunId: options.pipelineRunId,
					runId,
					evictedStages,
				});

				const itemProbe = compilePipelineItemProbe(effectivePipeline, {
					runtime,
					pipeline: effectivePipeline,
					pipelineRunId: options.pipelineRunId,
					datasetRef: String(campaignRow.dataset_ref ?? ""),
					kind: String(campaignRow.kind ?? "smoke") as RunKind,
					itemKey,
					itemLabel,
					itemToken: runId,
					...(retryWaveCoordinator
						? { waveCoordinator: retryWaveCoordinator }
						: {}),
					modelOverride: options.modelOverride,
					policyOverride: options.policyOverride,
					evaluateEmbedder,
				});

				let summary: RunSummary;
				try {
					summary = await runtime.retryProbeInPlace(itemProbe, {
						runId,
						forceDanger: options.forceDanger,
						allowFreshStartWhenMissingState: options.stageId === undefined,
						skipLifecycleHooks: true,
						modelOverride: options.modelOverride,
						policyOverride: options.policyOverride,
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
					});
				} finally {
					retryWaveCoordinator?.removeActiveItem(runId);
				}

				if (summary.status !== "suspended") {
					runtime.releaseExecution?.(summary.runId);
				}
				retriedItems[idx] = {
					itemKey,
					itemLabel,
					runId: summary.runId,
					status: summary.status,
					...(summary.error ? { error: summary.error } : {}),
					...(summary.suspension ? { suspension: summary.suspension } : {}),
				};
				if (summary.status === "error" && campaignMode === "fail_fast") {
					stopLaunching = true;
				}
				if (
					summary.status === "suspended" &&
					summary.suspension?.reasonCode !== "waiting_batch" &&
					haltOnSuspend
				) {
					stopLaunching = true;
				}
				return {
					status: summary.status,
					error: summary.error,
					rateLimitedRetries: summary.rateLimitedRetries,
				};
			},
		});
	} finally {
		rollup = await computeAndPersistCampaignRollup(
			runtime,
			options.pipelineRunId,
		);
	}

	return {
		pipelineRunId: options.pipelineRunId,
		pipelineId: effectivePipeline.id,
		matchedCount: matching.length,
		status: rollup.status,
		counts: rollup.counts,
		costUsd: rollup.costUsd,
		retriedItems: retriedItems.filter(
			(item): item is PipelineCampaignItemSummary => item !== undefined,
		),
	};
}
