import type { RunKind } from "@aqven/db";
import { loadAqvenConfig, resolveWorkflowMaxInFlight } from "../config";
import type { ProbeRuntime } from "../runtime";
import { compilePipelineItemProbe } from "./compiler";
import {
	computeAndPersistCampaignRollup,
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
			sql: `SELECT pipeline_run_id, pipeline_id, dataset_ref, kind, concurrency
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

	const itemMetaByRunId = new Map<
		string,
		{ itemKey: string; itemLabel?: string }
	>();
	for (const row of matching) {
		const rid = String(row.run_id);
		const ik = String(row.item_key ?? rid);
		itemMetaByRunId.set(rid, {
			itemKey: ik,
			itemLabel: String(row.item_label ?? ik),
		});
	}

	const resumedItems: Array<PipelineCampaignItemSummary | undefined> =
		new Array(matching.length);

	await runAdaptiveItemWindow({
		items: matching,
		maxInFlight,
		executeItem: async (row, idx) => {
			const runId = String(row.run_id);
			const itemKey = String(row.item_key ?? runId);
			const itemLabel = String(row.item_label ?? itemKey);

			const itemProbe = compilePipelineItemProbe(pipeline, {
				runtime,
				pipeline,
				pipelineRunId: options.pipelineRunId,
				datasetRef: String(campaignRow.dataset_ref ?? ""),
				kind: String(campaignRow.kind ?? "smoke") as RunKind,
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

			if (summary.status !== "suspended") {
				runtime.releaseExecution?.(summary.runId);
			}
			resumedItems[idx] = {
				itemKey,
				itemLabel,
				runId: summary.runId,
				status: summary.status,
				...(summary.error ? { error: summary.error } : {}),
				...(summary.suspension ? { suspension: summary.suspension } : {}),
			};

			return {
				status: summary.status,
				error: summary.error,
				rateLimitedRetries: summary.rateLimitedRetries,
			};
		},
	});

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
		resumedItems: resumedItems.filter(
			(item): item is PipelineCampaignItemSummary => item !== undefined,
		),
	};
}
