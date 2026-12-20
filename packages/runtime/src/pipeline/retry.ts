import { resolvePolicy } from "@aqven/core";
import type {
	PipelineExecutionMode,
	RunKind,
	StageCheckPolicy,
} from "@aqven/db";
import { loadAqvenConfig, resolveWorkflowMaxInFlight } from "../config";
import {
	CheckpointHashMismatchError,
	InvalidPipelineStageError,
	PipelineMismatchError,
	PipelineRetryConflictError,
} from "../errors";
import { EntityNotFoundError } from "../repositories";
import {
	finalizeOrphanedPipelineItemRuns,
	inspectPipelineRunningLeases,
} from "../restart-lease";
import type { ProbeRuntime, RunSummary } from "../runtime";
import {
	advancePipelineBarriers,
	queryExternalWaitingBatchStages,
	resolveCampaignBatchMode,
	shouldReleaseItemExecution,
	shouldUseBoundedPreBarrierWindow,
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
import {
	computeAndPersistCampaignRollup,
	resolveEffectiveBatchConfig,
	resolveEvaluateEmbedder,
	resolvePipelineItems,
	runAdaptiveItemWindow,
} from "./rollup";
import type {
	DurableCompletedStageMeta,
	PipelineCampaignItemSummary,
	PipelineDefinition,
	PipelineItem,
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
			             kind, status, mode, on_check_fail, items_total, parent_pipeline_run_id
			      FROM pipeline_runs WHERE pipeline_run_id = ?`,
			args: [options.pipelineRunId],
		})
	).rows[0];
	if (!campaignRow) {
		throw new EntityNotFoundError("pipeline_run", options.pipelineRunId);
	}
	if (String(campaignRow.pipeline_id) !== pipeline.id) {
		throw new PipelineMismatchError(
			options.pipelineRunId,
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
	const liveRunIdSet = new Set(retryLeaseInspection.liveRunIds);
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
	if (String(campaignRow.status) === "running" && liveRunIdSet.size === 0) {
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
		throw new CheckpointHashMismatchError(
			storedPipelineHash,
			livePipelineHash,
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
				throw new InvalidPipelineStageError(
					effectivePipeline.id,
					options.stageId,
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
		const rid = String(row.run_id);
		if (liveRunIdSet.has(rid)) return false;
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

	const expectedItemsTotal = Math.max(
		0,
		Number(campaignRow.items_total ?? allItemRows.length),
	);
	let unstartedItems: PipelineItem[] = [];
	if (
		!itemKeyFilter &&
		liveRunIdSet.size === 0 &&
		expectedItemsTotal > 0 &&
		allItemRows.length < expectedItemsTotal
	) {
		const datasetItems = await resolvePipelineItems(
			runtime,
			effectivePipeline,
			{
				datasetRef: String(campaignRow.dataset_ref ?? ""),
				kind: String(campaignRow.kind ?? "smoke") as RunKind,
				...(campaignRow.parent_pipeline_run_id != null
					? {
							fromPipelineRunId: String(campaignRow.parent_pipeline_run_id),
						}
					: {}),
			},
		);
		const existingItemKeys = new Set(
			allItemRows
				.map((r) => (r.item_key != null ? String(r.item_key) : ""))
				.filter((k) => k.length > 0),
		);
		const missingSlots = Math.max(0, expectedItemsTotal - allItemRows.length);
		unstartedItems = datasetItems
			.filter((item) => !existingItemKeys.has(item.key))
			.slice(0, missingSlots);
	}

	if (matching.length === 0 && unstartedItems.length === 0) {
		if (itemKeyFilter) {
			const requestedActive = allItemRows.some((row) => {
				const itemKey = String(row.item_key ?? "");
				if (!itemKeyFilter.has(itemKey)) return false;
				const st = String(row.status);
				return (
					liveRunIdSet.has(String(row.run_id)) ||
					st === "running" ||
					st === "evaluating"
				);
			});
			if (requestedActive) {
				throw new PipelineRetryConflictError(
					options.pipelineRunId,
					`Requested item(s) in pipeline run ${options.pipelineRunId} are currently running; wait for them to finish before retrying`,
					409,
				);
			}
		} else if (liveRunIdSet.size > 0) {
			throw new PipelineRetryConflictError(
				options.pipelineRunId,
				`Pipeline run ${options.pipelineRunId} has no settled failed items to retry while ${liveRunIdSet.size} item(s) are currently running`,
				409,
			);
		}
		if (!options.deferBarrierRelease && liveRunIdSet.size === 0) {
			const fallbackProjectConfig =
				runtime.config ?? (await loadAqvenConfig(probesDir)) ?? undefined;
			const fallbackBatchCfg = resolveEffectiveBatchConfig(
				fallbackProjectConfig?.batch,
				options.batchTransportOverride,
			);
			const hasTransport =
				Boolean(options.batchTransportOverride) ||
				Object.keys(fallbackBatchCfg.transports ?? {}).length > 0;
			const fallbackBatchMode = await resolveCampaignBatchMode({
				client: runtime.client,
				pipelineRunId: options.pipelineRunId,
				pipeline: effectivePipeline,
				explicitBatch: options.batch,
				hasAnyBatchTransport: hasTransport,
			});
			await advancePipelineBarriers({
				runtime,
				pipeline: effectivePipeline,
				pipelineRunId: options.pipelineRunId,
				datasetRef: String(campaignRow.dataset_ref ?? ""),
				kind: String(campaignRow.kind ?? "smoke") as RunKind,
				itemsTotal: Math.max(expectedItemsTotal, allItemRows.length),
				projectConfig: fallbackProjectConfig,
				effectiveBatchConfig: fallbackBatchCfg,
				batchMode: fallbackBatchMode,
				baseMaxInFlight: resolveWorkflowMaxInFlight(fallbackProjectConfig),
				pollIntervalMs: Math.max(10, fallbackBatchCfg.pollIntervalMs ?? 15_000),
				stageBarrier:
					effectivePipeline.execution?.stageBarrier ??
					(fallbackBatchMode !== "none" ? "batch" : "none"),
				skipBreakpoints: options.skipBreakpoints,
				batchTransportOverride: options.batchTransportOverride,
				modelOverride: options.modelOverride,
				policyOverride: options.policyOverride,
				evaluateEmbedder: resolveEvaluateEmbedder(
					runtime,
					fallbackProjectConfig,
				),
			});
		}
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
		throw new CheckpointHashMismatchError(
			String(mismatchedItem.probe_hash),
			livePipelineHash,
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

	const effectiveBatchConfig = resolveEffectiveBatchConfig(
		projectConfig?.batch,
		options.batchTransportOverride,
	);
	const hasAnyBatchTransport =
		Boolean(options.batchTransportOverride) ||
		Object.keys(effectiveBatchConfig.transports ?? {}).length > 0;
	const batchMode = await resolveCampaignBatchMode({
		client: runtime.client,
		pipelineRunId: options.pipelineRunId,
		pipeline: effectivePipeline,
		explicitBatch: options.batch,
		hasAnyBatchTransport,
	});
	const stageBarrier =
		effectivePipeline.execution?.stageBarrier ??
		(batchMode !== "none" ? "batch" : "none");
	const pollIntervalMs = Math.max(
		10,
		effectiveBatchConfig.pollIntervalMs ?? 15_000,
	);
	const boundedPreBarrier =
		batchMode !== "none" &&
		shouldUseBoundedPreBarrierWindow(
			effectivePipeline,
			projectConfig,
			effectiveBatchConfig,
		);
	const firstBarrierId = effectivePipeline.graph.nodes.find(
		(n) => n.kind === "barrier",
	)?.id;

	const matchIds = matching.map((r) => String(r.run_id));
	const existingStages =
		matchIds.length > 0
			? (
					await runtime.client.execute({
						sql: `SELECT run_id, stage_id, status FROM pipeline_stage_results
						      WHERE pipeline_run_id = ? AND run_id IN (${matchIds.map(() => "?").join(", ")})`,
						args: [options.pipelineRunId, ...matchIds],
					})
				).rows
			: [];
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
	const preservedByRun = new Map<string, string[]>();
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
		const evicted = expandTransitiveDownstreamStages(effectivePipeline.graph, [
			...explicitStageEvicted,
			...failedSeeds,
		]);
		const preserved = rowsForItem
			.filter(
				(s) =>
					(s.status === "done" || s.status === "skipped") &&
					!evicted.has(s.stageId),
			)
			.map((s) => s.stageId);
		preservedByRun.set(rid, preserved);
	}

	const isBeforePreBarrierByRun = new Map<string, boolean>();
	for (const row of matching) {
		const rid = String(row.run_id);
		const before =
			boundedPreBarrier &&
			Boolean(firstBarrierId) &&
			!(preservedByRun.get(rid)?.includes(firstBarrierId as string) ?? false);
		isBeforePreBarrierByRun.set(rid, before);
	}
	const postBarrierMatching = matching.filter(
		(r) => !isBeforePreBarrierByRun.get(String(r.run_id)),
	);
	const unstartedJoinBatchWave =
		batchMode !== "none" && !boundedPreBarrier && unstartedItems.length > 0;
	const useBatchWaveOnRetry =
		batchMode !== "none" &&
		(postBarrierMatching.length > 0 || unstartedJoinBatchWave);

	const unstartedTokens = unstartedItems.map(
		(item, idx) => `unstarted::${idx}::${item.key}`,
	);

	let retryWaveCoordinator: CampaignWaveCoordinator | undefined;
	if (useBatchWaveOnRetry) {
		const externalWaitingBatchStages = await queryExternalWaitingBatchStages(
			runtime.client,
			options.pipelineRunId,
			new Set(postBarrierMatching.map((r) => String(r.run_id))),
		);
		retryWaveCoordinator = new CampaignWaveCoordinator({
			runtime,
			pipelineRunId: options.pipelineRunId,
			pipelineId: effectivePipeline.id,
			batchConfig: effectiveBatchConfig,
			transportOverride: options.batchTransportOverride,
			detach: batchMode === "detach",
			pollIntervalMs,
			graph: effectivePipeline.graph,
			stageBarrier,
			externalWaitingBatchStages,
		});
		for (const row of postBarrierMatching) {
			const rid = String(row.run_id);
			retryWaveCoordinator.registerActiveItem(
				rid,
				preservedByRun.get(rid) ?? [],
			);
		}
		if (unstartedJoinBatchWave) {
			for (const tok of unstartedTokens) {
				retryWaveCoordinator.registerActiveItem(tok, []);
			}
		}
	}

	const effectiveTotalItems = Math.max(
		expectedItemsTotal,
		allItemRows.length + unstartedItems.length,
	);
	const topLevelSteps = collectTopLevelStepStageMap(effectivePipeline.stages);
	const retriedItems: Array<PipelineCampaignItemSummary | undefined> =
		new Array(matching.length + unstartedItems.length);
	const indexByRunId = new Map<string, number>();
	matching.forEach((row, idx) => {
		indexByRunId.set(String(row.run_id), idx);
	});
	let stopLaunching = false;
	const preBarrierMatching = matching.filter((r) =>
		Boolean(isBeforePreBarrierByRun.get(String(r.run_id))),
	);

	let rollup: Awaited<ReturnType<typeof computeAndPersistCampaignRollup>>;
	const executeMatchingItem = async (row: (typeof matching)[number]) => {
		const runId = String(row.run_id);
		const idx = indexByRunId.get(runId) ?? 0;
		const isPreBarrier = Boolean(isBeforePreBarrierByRun.get(runId));
		const itemWaveCoordinator = isPreBarrier ? undefined : retryWaveCoordinator;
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
			itemsTotal: Math.max(
				allItemRows.length,
				Number(campaignRow.items_total ?? allItemRows.length),
			),
			skipBreakpoints: options.skipBreakpoints,
			itemKey,
			itemLabel,
			itemToken: runId,
			...(itemWaveCoordinator ? { waveCoordinator: itemWaveCoordinator } : {}),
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
			itemWaveCoordinator?.removeActiveItem(runId);
		}

		if (shouldReleaseItemExecution(summary)) {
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
			summary.suspension?.reasonCode !== "waiting_barrier" &&
			haltOnSuspend
		) {
			stopLaunching = true;
		}
		return {
			status:
				summary.suspension?.reasonCode === "waiting_barrier"
					? "done"
					: summary.status,
			error: summary.error,
			rateLimitedRetries: summary.rateLimitedRetries,
		};
	};

	const executeUnstartedItem = async (
		item: PipelineItem,
		unstartedIdx: number,
	) => {
		const slotIdx = matching.length + unstartedIdx;
		const itemToken = unstartedTokens[unstartedIdx] as string;
		const itemWaveCoordinator = unstartedJoinBatchWave
			? retryWaveCoordinator
			: undefined;
		const itemLabel = item.label ?? item.key;

		const itemProbe = compilePipelineItemProbe(effectivePipeline, {
			runtime,
			pipeline: effectivePipeline,
			pipelineRunId: options.pipelineRunId,
			datasetRef: String(campaignRow.dataset_ref ?? ""),
			kind: String(campaignRow.kind ?? "smoke") as RunKind,
			itemsTotal: effectiveTotalItems,
			skipBreakpoints: options.skipBreakpoints,
			itemKey: item.key,
			itemLabel,
			itemToken,
			...(itemWaveCoordinator ? { waveCoordinator: itemWaveCoordinator } : {}),
			modelOverride: options.modelOverride,
			policyOverride: options.policyOverride,
			evaluateEmbedder,
		});

		let summary: RunSummary;
		try {
			summary = await runtime.runProbe(itemProbe, {
				datasetRef: String(campaignRow.dataset_ref ?? ""),
				input: item.input,
				kind: String(campaignRow.kind ?? "smoke") as RunKind,
				force: true,
				skipSmokeGate: true,
				skipLifecycleHooks: true,
				pipelineRunId: options.pipelineRunId,
				pipelineId: effectivePipeline.id,
				itemKey: item.key,
				itemLabel,
				modelOverride: options.modelOverride,
				policyOverride: options.policyOverride,
			});
		} finally {
			itemWaveCoordinator?.removeActiveItem(itemToken);
		}

		if (shouldReleaseItemExecution(summary)) {
			runtime.releaseExecution?.(summary.runId);
		}
		retriedItems[slotIdx] = {
			itemKey: item.key,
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
			summary.suspension?.reasonCode !== "waiting_barrier" &&
			haltOnSuspend
		) {
			stopLaunching = true;
		}
		return {
			status:
				summary.suspension?.reasonCode === "waiting_barrier"
					? "done"
					: summary.status,
			error: summary.error,
			rateLimitedRetries: summary.rateLimitedRetries,
		};
	};

	try {
		await Promise.all([
			postBarrierMatching.length > 0
				? runAdaptiveItemWindow({
						items: postBarrierMatching,
						maxInFlight: retryWaveCoordinator
							? Math.max(
									maxInFlight,
									postBarrierMatching.length + unstartedItems.length,
								)
							: maxInFlight,
						shouldStopLaunching: () => stopLaunching,
						executeItem: (row) => executeMatchingItem(row),
					})
				: Promise.resolve(),
			preBarrierMatching.length > 0
				? runAdaptiveItemWindow({
						items: preBarrierMatching,
						maxInFlight,
						shouldStopLaunching: () => stopLaunching,
						executeItem: (row) => executeMatchingItem(row),
					})
				: Promise.resolve(),
			unstartedItems.length > 0
				? runAdaptiveItemWindow({
						items: unstartedItems,
						maxInFlight: unstartedJoinBatchWave
							? Math.max(
									maxInFlight,
									postBarrierMatching.length + unstartedItems.length,
								)
							: maxInFlight,
						shouldStopLaunching: () => stopLaunching,
						executeItem: (item, idx) => executeUnstartedItem(item, idx),
					})
				: Promise.resolve(),
		]);
		if (!options.deferBarrierRelease) {
			const postRetryLeaseInspection = await inspectPipelineRunningLeases(
				runtime.client,
				options.pipelineRunId,
				pipeline.id,
				options.unclaimedGraceMs !== undefined
					? { unclaimedGraceMs: options.unclaimedGraceMs }
					: undefined,
			);
			if (postRetryLeaseInspection.liveRunIds.length === 0) {
				const barrierResumed = await advancePipelineBarriers({
					runtime,
					pipeline: effectivePipeline,
					pipelineRunId: options.pipelineRunId,
					datasetRef: String(campaignRow.dataset_ref ?? ""),
					kind: String(campaignRow.kind ?? "smoke") as RunKind,
					itemsTotal: effectiveTotalItems,
					projectConfig,
					effectiveBatchConfig,
					batchMode,
					baseMaxInFlight: maxInFlight,
					pollIntervalMs,
					stageBarrier,
					skipBreakpoints: options.skipBreakpoints,
					batchTransportOverride: options.batchTransportOverride,
					modelOverride: options.modelOverride,
					policyOverride: options.policyOverride,
					evaluateEmbedder,
				});
				const byKey = new Map<string, number>();
				retriedItems.forEach((entry, idx) => {
					if (entry) byKey.set(entry.itemKey, idx);
				});
				for (const adv of barrierResumed) {
					const existingIdx = byKey.get(adv.itemKey);
					if (existingIdx !== undefined) {
						retriedItems[existingIdx] = adv;
					}
				}
			}
		}
	} finally {
		rollup = await computeAndPersistCampaignRollup(
			runtime,
			options.pipelineRunId,
		);
	}

	return {
		pipelineRunId: options.pipelineRunId,
		pipelineId: effectivePipeline.id,
		matchedCount: matching.length + unstartedItems.length,
		status: rollup.status,
		counts: rollup.counts,
		costUsd: rollup.costUsd,
		retriedItems: retriedItems.filter(
			(item): item is PipelineCampaignItemSummary => item !== undefined,
		),
	};
}
