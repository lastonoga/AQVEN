import type { RunKind } from "@aqven/db";
import { loadAqvenConfig, resolveWorkflowMaxInFlight } from "../config";
import type { ProbeRuntime } from "../runtime";
import {
	advancePipelineBarriers,
	resolveCampaignBatchMode,
	shouldReleaseItemExecution,
} from "./barrier-coordinator";
import { compilePipelineItemProbe } from "./compiler";
import {
	computeAndPersistCampaignRollup,
	resolveEffectiveBatchConfig,
	resolveEvaluateEmbedder,
	runAdaptiveItemWindow,
} from "./rollup";
import type {
	PipelineCampaignItemSummary,
	PipelineDefinition,
	ResumePipelineHitlOptions,
	ResumePipelineHitlSummary,
} from "./types";

/**
 * Bulk-resume suspended items inside a `pipeline_run` filtered optionally by
 * `stageId`, `reasonCode`, or `itemKeys`.
 */
export async function resumePipelineHitl(
	runtime: ProbeRuntime,
	pipeline: PipelineDefinition,
	options: ResumePipelineHitlOptions,
	probesDir?: string,
): Promise<ResumePipelineHitlSummary> {
	const campaignRow = (
		await runtime.client.execute({
			sql: `SELECT pipeline_run_id, pipeline_id, dataset_ref, kind, concurrency, items_total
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

	const rows = (
		await runtime.client.execute({
			sql: `SELECT run_id, item_key, item_label, suspend_json
			      FROM runs
			      WHERE pipeline_run_id = ? AND probe_id = ? AND status = 'suspended'
			      ORDER BY started_at`,
			args: [options.pipelineRunId, pipeline.id],
		})
	).rows;

	const itemKeyFilter =
		options.itemKeys && options.itemKeys.length > 0
			? new Set(options.itemKeys)
			: undefined;

	const matching = rows.filter((row) => {
		const itemKey = String(row.item_key ?? "");
		if (itemKeyFilter && !itemKeyFilter.has(itemKey)) return false;
		let snap: Record<string, unknown> = {};
		if (row.suspend_json) {
			try {
				snap = JSON.parse(String(row.suspend_json)) as Record<string, unknown>;
			} catch {
				snap = {};
			}
		}
		if (snap.reasonCode === "waiting_batch") return false;
		if (snap.reasonCode === "waiting_barrier") return false;
		if (!options.stageId && !options.reasonCode) return true;
		if (options.stageId && snap.stageId !== options.stageId) return false;
		if (options.reasonCode && snap.reasonCode !== options.reasonCode) {
			return false;
		}
		return true;
	});

	if (matching.length > 0) {
		await runtime.journal.updatePipelineRunStatus(
			options.pipelineRunId,
			"running",
		);
	}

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
		pipeline,
		explicitBatch: options.batch,
		hasAnyBatchTransport,
	});
	const stageBarrier =
		pipeline.execution?.stageBarrier ??
		(batchMode !== "none" ? "batch" : "none");
	const pollIntervalMs = Math.max(
		10,
		effectiveBatchConfig.pollIntervalMs ?? 15_000,
	);

	const barrierNodeIds = new Set(
		pipeline.graph.nodes.filter((n) => n.kind === "barrier").map((n) => n.id),
	);
	const breakpointStageIds = new Set<string>();
	const nonBarrierMatching: typeof matching = [];
	for (const row of matching) {
		let snap: Record<string, unknown> = {};
		if (row.suspend_json) {
			try {
				snap = JSON.parse(String(row.suspend_json)) as Record<string, unknown>;
			} catch {
				snap = {};
			}
		}
		const sid = typeof snap.stageId === "string" ? snap.stageId : undefined;
		if (snap.reasonCode === "breakpoint" && sid && barrierNodeIds.has(sid)) {
			breakpointStageIds.add(sid);
		} else {
			nonBarrierMatching.push(row);
		}
	}

	const itemMetaByRunId = new Map<
		string,
		{ itemKey: string; itemLabel?: string }
	>();
	for (const row of nonBarrierMatching) {
		const rid = String(row.run_id);
		const ik = String(row.item_key ?? rid);
		itemMetaByRunId.set(rid, {
			itemKey: ik,
			itemLabel: String(row.item_label ?? ik),
		});
	}

	const resumedByKey = new Map<string, PipelineCampaignItemSummary>();

	for (const barrierStageId of breakpointStageIds) {
		const barrierReleased = await advancePipelineBarriers({
			runtime,
			pipeline,
			pipelineRunId: options.pipelineRunId,
			datasetRef: String(campaignRow.dataset_ref ?? ""),
			kind: String(campaignRow.kind ?? "smoke") as RunKind,
			itemsTotal: Number(campaignRow.items_total ?? 0) || undefined,
			projectConfig,
			effectiveBatchConfig,
			batchMode,
			baseMaxInFlight: maxInFlight,
			pollIntervalMs,
			stageBarrier,
			skipBreakpoints: options.skipBreakpoints,
			forceReleaseBarrierId: barrierStageId,
			onlyItemKeys: itemKeyFilter,
			batchTransportOverride: options.batchTransportOverride,
			modelOverride: options.modelOverride,
			policyOverride: options.policyOverride,
			evaluateEmbedder,
		});
		for (const item of barrierReleased) {
			resumedByKey.set(item.itemKey, item);
		}
	}

	await runAdaptiveItemWindow({
		items: nonBarrierMatching,
		maxInFlight,
		executeItem: async (row) => {
			const runId = String(row.run_id);
			const itemKey = String(row.item_key ?? runId);
			const itemLabel = String(row.item_label ?? itemKey);

			const itemProbe = compilePipelineItemProbe(pipeline, {
				runtime,
				pipeline,
				pipelineRunId: options.pipelineRunId,
				datasetRef: String(campaignRow.dataset_ref ?? ""),
				kind: String(campaignRow.kind ?? "smoke") as RunKind,
				itemsTotal: Number(campaignRow.items_total ?? 0) || undefined,
				skipBreakpoints: options.skipBreakpoints,
				itemKey,
				itemLabel,
				itemMetaByRunId,
				modelOverride: options.modelOverride,
				policyOverride: options.policyOverride,
				evaluateEmbedder,
			});

			const summary = await runtime.resumeHitlProbe(itemProbe, {
				runId,
				action: options.action,
				resumeData: options.resumeData,
				skipLifecycleHooks: true,
				modelOverride: options.modelOverride,
				policyOverride: options.policyOverride,
			});

			if (shouldReleaseItemExecution(summary)) {
				runtime.releaseExecution?.(summary.runId);
			}
			resumedByKey.set(itemKey, {
				itemKey,
				itemLabel,
				runId: summary.runId,
				status: summary.status,
				...(summary.error ? { error: summary.error } : {}),
				...(summary.suspension ? { suspension: summary.suspension } : {}),
			});

			return {
				status:
					summary.suspension?.reasonCode === "waiting_barrier"
						? "done"
						: summary.status,
				error: summary.error,
				rateLimitedRetries: summary.rateLimitedRetries,
			};
		},
	});

	if (nonBarrierMatching.length > 0) {
		const autoBarrierReleased = await advancePipelineBarriers({
			runtime,
			pipeline,
			pipelineRunId: options.pipelineRunId,
			datasetRef: String(campaignRow.dataset_ref ?? ""),
			kind: String(campaignRow.kind ?? "smoke") as RunKind,
			itemsTotal: Number(campaignRow.items_total ?? 0) || undefined,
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
		for (const item of autoBarrierReleased) {
			resumedByKey.set(item.itemKey, item);
		}
	}

	const { status, counts } = await computeAndPersistCampaignRollup(
		runtime,
		options.pipelineRunId,
	);

	return {
		pipelineRunId: options.pipelineRunId,
		pipelineId: pipeline.id,
		matchedCount: matching.length,
		status,
		counts,
		resumedItems: [...resumedByKey.values()],
	};
}
