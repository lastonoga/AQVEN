import { readFile } from "node:fs/promises";
import path from "node:path";
import {
	applyStageEvictionToState as applyPipelineStageEviction,
	collectEvictedCompletionKeys,
	hasHistoricalVoltAgentSnapshot,
	checkpointSurgery as pipelineCheckpointSurgery,
	resolveReplayTargetStepId as resolvePipelineReplayStepId,
	stripLegacyCompletedOutputs,
} from "../checkpoints/state-surgery";
import { CheckpointStateError } from "../errors";
import type { StageCheckpointEvictionPlan } from "../ports/checkpoint-port";
import { hasBatchTables } from "../repositories/batch-repository";
import type { ProbeRuntime } from "../runtime";
import {
	type DurableCompletedStageMeta,
	type PipelineGraphNode,
	isPlainRecord,
} from "./types";

export {
	applyPipelineStageEviction,
	hasHistoricalVoltAgentSnapshot,
	pipelineCheckpointSurgery,
	resolvePipelineReplayStepId,
	stripLegacyCompletedOutputs,
};

export function buildStageEvictionPlan(params: {
	hydratedCompleted: Record<string, DurableCompletedStageMeta>;
	evictedStages: ReadonlySet<string>;
	nodeById: ReadonlyMap<string, PipelineGraphNode>;
	explicitContainerIds?: Iterable<string>;
	hasExplicitStageTarget?: boolean;
}): StageCheckpointEvictionPlan {
	const { keysToDeleteFromCompleted, evictedContainerIds } =
		collectEvictedCompletionKeys(
			params.evictedStages,
			params.nodeById.values(),
			params.explicitContainerIds,
		);

	return {
		hydratedCompleted: params.hydratedCompleted,
		evictedStages: params.evictedStages,
		evictedContainerIds,
		keysToDeleteFromCompleted,
		hasExplicitStageTarget: params.hasExplicitStageTarget,
	};
}

export async function deleteEvictedStageRecords(
	runtime: ProbeRuntime,
	params: {
		pipelineRunId: string;
		runId: string;
		evictedStages: ReadonlySet<string>;
		preserveWaitingBatch?: boolean;
	},
): Promise<void> {
	if (params.evictedStages.size === 0) return;
	const evictedList = [...params.evictedStages];
	const placeholders = evictedList.map(() => "?").join(", ");
	const statusGuard = params.preserveWaitingBatch
		? " AND status != 'waiting_batch'"
		: "";
	await runtime.client.execute({
		sql: `DELETE FROM pipeline_stage_results
		      WHERE pipeline_run_id = ? AND run_id = ? AND stage_id IN (${placeholders})${statusGuard}`,
		args: [params.pipelineRunId, params.runId, ...evictedList],
	});
	for (const sid of evictedList) {
		await runtime.client.execute({
			sql: "DELETE FROM artifacts WHERE run_id = ? AND name LIKE ?",
			args: [params.runId, `${sid}::%`],
		});
	}
	await runtime.journal.supersedeStages?.({
		runId: params.runId,
		stageIds: evictedList,
		preserveCompletedAttempts: Boolean(params.preserveWaitingBatch),
	});
	if (!params.preserveWaitingBatch) {
		const now = new Date().toISOString();
		try {
			await runtime.client.execute({
				sql: `DELETE FROM batch_sync_calls
				      WHERE run_id = ? AND stage_id IN (${placeholders})`,
				args: [params.runId, ...evictedList],
			});
		} catch {
			// Legacy DBs without batch_sync_calls
		}
		if (await hasBatchTables(runtime.client)) {
			await runtime.client.execute({
				sql: `UPDATE batch_job_items
				      SET status = 'cancelled',
				          error_code = 'stage_evicted',
				          completed_at = COALESCE(completed_at, ?)
				      WHERE run_id = ?
				        AND stage_id IN (${placeholders})
				        AND (
				          status IN ('pending', 'failed')
				          OR (
				            status = 'completed'
				            AND EXISTS (
				              SELECT 1
				              FROM attempts a
				              LEFT JOIN steps s ON s.step_row_id = a.step_row_id
				              WHERE a.run_id = batch_job_items.run_id
				                AND a.usage_json IS NOT NULL
				                AND json_valid(a.usage_json) = 1
				                AND json_extract(a.usage_json, '$.raw.batchJobId') = batch_job_items.batch_job_id
				                AND json_extract(a.usage_json, '$.raw.customId') = batch_job_items.custom_id
				                AND (
				                  a.status != 'ok'
				                  OR (s.step_row_id IS NOT NULL AND s.status != 'success')
				                  OR (
				                    a.step_row_id IS NOT NULL
				                    AND EXISTS (
				                      SELECT 1 FROM attempts a2
				                      WHERE a2.step_row_id = a.step_row_id
				                        AND a2.attempt_id != a.attempt_id
				                    )
				                  )
				                  OR (
				                    s.step_row_id IS NOT NULL
				                    AND s.step_type = 'foreach-item'
				                    AND s.output_json IS NOT NULL
				                    AND json_valid(s.output_json) = 1
				                    AND json_extract(s.output_json, '$.status') = 'error'
				                  )
				                )
				            )
				          )
				        )`,
				args: [now, params.runId, ...evictedList],
			});
			await runtime.client.execute({
				sql: `UPDATE batch_jobs
				      SET status = 'cancelled',
				          superseded_at = COALESCE(superseded_at, ?),
				          completed_at = COALESCE(completed_at, ?)
				      WHERE pipeline_run_id = ?
				        AND stage_id IN (${placeholders})
				        AND status = 'collecting'
				        AND NOT EXISTS (
				          SELECT 1 FROM batch_job_items bji
				          WHERE bji.batch_job_id = batch_jobs.batch_job_id
				            AND bji.status != 'cancelled'
				        )`,
				args: [now, now, params.pipelineRunId, ...evictedList],
			});
		}
	}
}

export async function readHydratedStepOutput(
	runtime: ProbeRuntime,
	runId: string,
	probeId: string,
	stepId: string,
	probesDir?: string,
): Promise<{ found: boolean; value: unknown }> {
	const res = await runtime.client.execute({
		sql: `SELECT output_json FROM steps
		      WHERE run_id = ? AND step_id = ? AND status = 'success'
		      ORDER BY rowid DESC LIMIT 1`,
		args: [runId, stepId],
	});
	const row = res.rows[0];
	if (!row || row.output_json === null || row.output_json === undefined) {
		return { found: false, value: undefined };
	}
	const parsed = JSON.parse(String(row.output_json)) as unknown;
	if (
		isPlainRecord(parsed) &&
		parsed.truncated === true &&
		typeof parsed.file === "string"
	) {
		const relFile = parsed.file;
		const candidates = path.isAbsolute(relFile)
			? [relFile]
			: [
					path.resolve(".aqven", "runs", probeId, relFile),
					...(probesDir
						? [
								path.resolve(
									probesDir,
									"..",
									".aqven",
									"runs",
									probeId,
									relFile,
								),
								path.resolve(
									probesDir,
									"..",
									"..",
									".aqven",
									"runs",
									probeId,
									relFile,
								),
							]
						: []),
					path.resolve(relFile),
				];
		for (const candidate of candidates) {
			try {
				const text = await readFile(candidate, "utf8");
				return { found: true, value: JSON.parse(text) };
			} catch {
				// try next candidate
			}
		}
		throw new CheckpointStateError(
			`Cannot hydrate stage "${stepId}" for run ${runId}: external step output file "${relFile}" not found`,
		);
	}
	return { found: true, value: parsed };
}
