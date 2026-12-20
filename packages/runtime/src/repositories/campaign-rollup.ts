/**
 * Shared DRY campaign rollup snapshot & `pipeline_runs` header reconciler
 * consumed by both `run-repository` (transactional orphan finalization) and
 * `pipeline-repository` (`computeAndPersistCampaignRollup`).
 */
import { stableStringify } from "@aqven/core";
import type { PipelineRunStatus, RunKind } from "@aqven/db";
import type {
	PipelineCampaignCounts,
	PipelineCampaignRollup,
} from "../ports/repository-ports";
import type { SqlExecutor } from "./id-resolver";

export interface CampaignRollupSnapshot {
	rollup: PipelineCampaignRollup;
	totalItems: number;
	existingError: string | null;
}

/**
 * Computes the complete campaign status, item counts, stage/run cost rollup,
 * and terminal timestamp from live sibling `runs`, `pipeline_stage_results`,
 * and open `batch_jobs`.
 */
export async function computeCampaignRollupSnapshot(
	executor: SqlExecutor,
	pipelineRunId: string,
	options?: { finishedAt?: string },
): Promise<CampaignRollupSnapshot | null> {
	const tablesRes = await executor.execute(
		`SELECT name FROM sqlite_master
		 WHERE type = 'table' AND name IN ('pipeline_runs', 'pipeline_stage_results', 'batch_jobs', 'batch_job_items')`,
	);
	const tableNames = new Set(tablesRes.rows.map((r) => String(r.name)));
	if (!tableNames.has("pipeline_runs")) return null;

	const headerRes = await executor.execute({
		sql: "SELECT pipeline_id, kind, status, mode, items_total, error, finished_at FROM pipeline_runs WHERE pipeline_run_id = ?",
		args: [pipelineRunId],
	});
	const header = headerRes.rows[0];
	if (!header) return null;

	const pipelineId = String(header.pipeline_id ?? "");
	const kind = String(header.kind ?? "smoke") as RunKind;
	const headerStatus = String(header.status ?? "running") as PipelineRunStatus;
	const headerMode = String(header.mode ?? "settle");
	const headerItemsTotal = Math.max(0, Number(header.items_total ?? 0));
	const existingError =
		header.error !== null && header.error !== undefined
			? String(header.error)
			: null;

	const itemRowsPromise = executor.execute({
		sql: `SELECT r.run_id, r.status, r.stats_json, r.suspend_json
		      FROM runs r
		      JOIN pipeline_runs pr ON pr.pipeline_run_id = r.pipeline_run_id
		      WHERE r.pipeline_run_id = ? AND r.probe_id = pr.pipeline_id`,
		args: [pipelineRunId],
	});

	const stageCostPromise = tableNames.has("pipeline_stage_results")
		? executor.execute({
				sql: "SELECT COALESCE(SUM(cost_usd), 0) AS stage_cost FROM pipeline_stage_results WHERE pipeline_run_id = ?",
				args: [pipelineRunId],
			})
		: Promise.resolve({ rows: [{ stage_cost: 0 }] });

	const stageFlagsPromise = tableNames.has("pipeline_stage_results")
		? executor.execute({
				sql: `SELECT DISTINCT run_id, status
				      FROM pipeline_stage_results
				      WHERE pipeline_run_id = ? AND status IN ('waiting_batch', 'waiting_barrier', 'blocked')`,
				args: [pipelineRunId],
			})
		: Promise.resolve({ rows: [] as Array<Record<string, unknown>> });

	const canFilterTerminalBatchItems =
		tableNames.has("batch_job_items") &&
		tableNames.has("pipeline_stage_results");
	const openBatchPromise = tableNames.has("batch_jobs")
		? executor.execute({
				sql: canFilterTerminalBatchItems
					? `SELECT COUNT(*) AS open_jobs FROM batch_jobs bj
					   WHERE bj.pipeline_run_id = ?
					     AND bj.superseded_at IS NULL
					     AND bj.status IN ('collecting', 'submitting', 'validating', 'in_progress', 'finalizing')
					     AND NOT (
					       EXISTS (
					         SELECT 1 FROM batch_job_items bji0
					         WHERE bji0.batch_job_id = bj.batch_job_id
					       )
					       AND NOT EXISTS (
					         SELECT 1 FROM batch_job_items bji
					         LEFT JOIN runs r ON r.run_id = bji.run_id
					         WHERE bji.batch_job_id = bj.batch_job_id
					           AND COALESCE(r.status, '') != 'done'
					           AND NOT EXISTS (
					             SELECT 1 FROM pipeline_stage_results psr
					             WHERE psr.run_id = bji.run_id
					               AND psr.stage_id = bji.stage_id
					               AND psr.status IN ('done', 'skipped')
					           )
					       )
					     )`
					: `SELECT COUNT(*) AS open_jobs FROM batch_jobs
					   WHERE pipeline_run_id = ?
					     AND superseded_at IS NULL
					     AND status IN ('collecting', 'submitting', 'validating', 'in_progress', 'finalizing')`,
				args: [pipelineRunId],
			})
		: Promise.resolve({ rows: [{ open_jobs: 0 }] });

	const [itemRowsRes, stageCostRes, stageFlagsRes, openBatchRes] =
		await Promise.all([
			itemRowsPromise,
			stageCostPromise,
			stageFlagsPromise,
			openBatchPromise,
		]);

	const waitingRunIds = new Set<string>();
	const waitingBarrierRunIds = new Set<string>();
	const blockedRunIds = new Set<string>();
	for (const row of stageFlagsRes.rows) {
		const rid = String(row.run_id ?? "");
		const st = String(row.status ?? "");
		if (st === "waiting_batch") waitingRunIds.add(rid);
		else if (st === "waiting_barrier") waitingBarrierRunIds.add(rid);
		else if (st === "blocked") blockedRunIds.add(rid);
	}
	const openBatchJobs = Number(openBatchRes.rows[0]?.open_jobs ?? 0);

	const counts: PipelineCampaignCounts = {
		done: 0,
		suspended: 0,
		waitingBatch: 0,
		waitingBarrier: 0,
		error: 0,
		blocked: blockedRunIds.size,
		aborted: 0,
		running: 0,
	};

	let runStatsCost = 0;
	for (const row of itemRowsRes.rows) {
		const rid = String(row.run_id ?? "");
		const st = String(row.status ?? "");
		let isWaitingBatchItem = waitingRunIds.has(rid);
		let isWaitingBarrierItem = waitingBarrierRunIds.has(rid);
		if (
			!isWaitingBatchItem &&
			!isWaitingBarrierItem &&
			st === "suspended" &&
			row.suspend_json
		) {
			try {
				const snap = JSON.parse(String(row.suspend_json)) as {
					reasonCode?: unknown;
				};
				if (snap.reasonCode === "waiting_batch") {
					isWaitingBatchItem = true;
				} else if (snap.reasonCode === "waiting_barrier") {
					isWaitingBarrierItem = true;
				}
			} catch {
				// ignore malformed suspend_json
			}
		}

		if (st === "done") counts.done += 1;
		else if (isWaitingBatchItem) counts.waitingBatch += 1;
		else if (isWaitingBarrierItem)
			counts.waitingBarrier = (counts.waitingBarrier ?? 0) + 1;
		else if (st === "suspended") counts.suspended += 1;
		else if (st === "error") counts.error += 1;
		else if (st === "aborted") counts.aborted += 1;
		else counts.running += 1;

		if (row.stats_json) {
			try {
				const parsed = JSON.parse(String(row.stats_json)) as {
					usage?: { cost?: number };
				};
				if (typeof parsed.usage?.cost === "number") {
					runStatsCost += parsed.usage.cost;
				}
			} catch {
				// ignore malformed stats_json
			}
		}
	}

	const stageCost = Number(stageCostRes.rows[0]?.stage_cost ?? 0);
	const costUsd = stageCost > 0 ? stageCost : runStatsCost;

	const waitingBarrierCount = counts.waitingBarrier ?? 0;
	const hasUnstartedItems =
		headerItemsTotal > 0 && itemRowsRes.rows.length < headerItemsTotal;
	const haltedOnFailFast =
		headerMode === "fail_fast" && (counts.error > 0 || counts.blocked > 0);
	const status: PipelineRunStatus =
		counts.running > 0
			? "running"
			: counts.waitingBatch > 0 || openBatchJobs > 0
				? "waiting_batch"
				: counts.aborted > 0 && waitingBarrierCount > 0
					? "aborted"
					: counts.suspended > 0
						? "suspended"
						: counts.error > 0 || counts.blocked > 0
							? "error"
							: counts.aborted > 0
								? "aborted"
								: waitingBarrierCount > 0
									? "running"
									: hasUnstartedItems && !haltedOnFailFast
										? headerStatus === "error"
											? "error"
											: "aborted"
										: "done";

	const isTerminal =
		status !== "running" &&
		status !== "waiting_batch" &&
		status !== "suspended";
	const finishedAt = isTerminal
		? (options?.finishedAt ??
			(header.finished_at != null
				? String(header.finished_at)
				: new Date().toISOString()))
		: null;

	return {
		rollup: {
			pipelineRunId,
			pipelineId,
			kind,
			status,
			counts,
			costUsd,
			finishedAt,
		},
		totalItems: Math.max(headerItemsTotal, itemRowsRes.rows.length),
		existingError,
	};
}

/**
 * Recomputes and updates `pipeline_runs` (`status`, `stats_json` counts/cost,
 * and `finished_at`) directly on `executor` (`Client` or write `Transaction`)
 * so sibling changes never leave stale `running` counts in `stats_json`.
 */
export async function reconcilePipelineRunHeaderFromSiblings(
	executor: SqlExecutor,
	pipelineRunId: string,
	options?: { finishedAt?: string },
): Promise<PipelineCampaignRollup | null> {
	const snapshot = await computeCampaignRollupSnapshot(
		executor,
		pipelineRunId,
		options,
	);
	if (!snapshot) return null;
	const { rollup, totalItems } = snapshot;
	const statsPayload = {
		counts: rollup.counts,
		total: totalItems,
		costUsd: Math.round(rollup.costUsd * 10000) / 10000,
	};
	await executor.execute({
		sql: `UPDATE pipeline_runs
		      SET status = ?,
		          stats_json = ?,
		          finished_at = ?
		      WHERE pipeline_run_id = ?`,
		args: [
			rollup.status,
			stableStringify(statsPayload),
			rollup.finishedAt,
			pipelineRunId,
		],
	});
	return rollup;
}
