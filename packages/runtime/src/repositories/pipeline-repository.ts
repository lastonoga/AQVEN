/**
 * Single DRY SQL repository for `pipeline_runs` campaign rollups and
 * `waiting_batch` / interrupted batch-campaign readiness discovery.
 */
import { stableStringify } from "@aqven/core";
import type {
	PipelineExecutionMode,
	PipelineRunStatus,
	RunKind,
	StageCheckPolicy,
} from "@aqven/db";
import type { Client } from "@libsql/client";
import type { AqvenBatchConfig } from "../batch/types";
import type {
	PipelineCampaignCounts,
	PipelineCampaignRollup,
} from "../ports/repository-ports";
import {
	OPEN_BATCH_JOB_STATUSES,
	hasActiveRemoteBatches,
	hasBatchTables,
	hasUnrecoveredFailedBatchItems,
} from "./batch-repository";
import { computeCampaignRollupSnapshot } from "./campaign-rollup";
import { inspectPipelineRunningLeases } from "./run-repository";

type SqlExecutor = Pick<Client, "execute">;

export interface PipelineRunStatusUpdater {
	updatePipelineRunStatus(
		pipelineRunId: string,
		status: PipelineRunStatus,
		options?: {
			stats?: unknown;
			error?: string | null;
			finished?: boolean;
		},
	): Promise<void>;
}

export async function hasPipelineTables(client: SqlExecutor): Promise<boolean> {
	const res = await client.execute(
		"SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('pipeline_runs', 'pipeline_stage_results')",
	);
	return Number(res.rows[0]?.n ?? 0) === 2;
}

/**
 * Single DRY campaign rollup calculator & persister across `runs`,
 * `pipeline_stage_results`, and `batch_jobs`.
 * Delegates persistence to `journal.updatePipelineRunStatus` when `journal` is
 * provided, or updates `pipeline_runs` directly on `client` when `journal` is omitted.
 */
export async function computeAndPersistCampaignRollup(
	client: SqlExecutor,
	journal: PipelineRunStatusUpdater | null | undefined,
	pipelineRunId: string,
	options?: { finishedAt?: string },
): Promise<PipelineCampaignRollup> {
	const snapshot = await computeCampaignRollupSnapshot(
		client,
		pipelineRunId,
		options,
	);
	if (!snapshot) {
		const emptyCounts: PipelineCampaignCounts = {
			done: 0,
			suspended: 0,
			waitingBatch: 0,
			error: 0,
			blocked: 0,
			aborted: 0,
			running: 0,
		};
		return {
			pipelineRunId,
			pipelineId: "",
			kind: "smoke",
			status: "done",
			counts: emptyCounts,
			costUsd: 0,
			finishedAt: options?.finishedAt ?? new Date().toISOString(),
		};
	}

	const { rollup, totalItems } = snapshot;
	const statsPayload = {
		counts: rollup.counts,
		total: totalItems,
		costUsd: Math.round(rollup.costUsd * 10000) / 10000,
	};
	const isTerminal =
		rollup.status !== "running" &&
		rollup.status !== "waiting_batch" &&
		rollup.status !== "suspended";

	if (journal) {
		await journal.updatePipelineRunStatus(pipelineRunId, rollup.status, {
			stats: statsPayload,
			finished: isTerminal,
		});
	} else {
		await client.execute({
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
	}

	return rollup;
}

const OPEN_BATCH_JOBS_SQL_LIST = OPEN_BATCH_JOB_STATUSES.map(
	(s) => `'${s}'`,
).join(", ");

const SUBMITTING_ORPHAN_THRESHOLD_MS = 180_000;
const DEFAULT_MAX_CONCURRENT_BATCHES = 8;

/**
 * Builds the canonical SQL predicate identifying `pipeline_runs` rows (`tableAlias`,
 * default `"pr"`) that are either explicitly parked in `'waiting_batch'` OR
 * interrupted/suspended/running while still holding unconsumed batch stage results
 * or orphaned batch item runs.
 */
export function buildWaitingBatchCampaignWhereClause(
	tableAlias = "pr",
): string {
	return `(
	${tableAlias}.status = 'waiting_batch'
	OR (
		${tableAlias}.status IN ('running', 'suspended', 'aborted', 'error')
		AND (
			EXISTS (
				SELECT 1 FROM pipeline_stage_results psr
				WHERE psr.pipeline_run_id = ${tableAlias}.pipeline_run_id
				  AND psr.status = 'waiting_batch'
			)
			OR EXISTS (
				SELECT 1 FROM runs rw
				WHERE rw.pipeline_run_id = ${tableAlias}.pipeline_run_id
				  AND rw.status = 'suspended'
				  AND json_extract(rw.suspend_json, '$.reasonCode') = 'waiting_batch'
			)
			OR EXISTS (
				SELECT 1 FROM batch_job_items bji
				JOIN runs r2 ON r2.run_id = bji.run_id
				WHERE bji.pipeline_run_id = ${tableAlias}.pipeline_run_id
				  AND bji.status = 'completed'
				  AND r2.status IN ('running', 'aborted')
				  AND NOT EXISTS (
					SELECT 1 FROM pipeline_stage_results psr3
					WHERE psr3.run_id = bji.run_id
					  AND psr3.stage_id = bji.stage_id
					  AND psr3.status IN ('done', 'skipped')
				  )
			)
			OR (
				EXISTS (
					SELECT 1 FROM batch_jobs bj2
					WHERE bj2.pipeline_run_id = ${tableAlias}.pipeline_run_id
					  AND bj2.superseded_at IS NULL
				)
				AND (
					EXISTS (
						SELECT 1 FROM runs r3
						WHERE r3.pipeline_run_id = ${tableAlias}.pipeline_run_id
						  AND r3.probe_id = ${tableAlias}.pipeline_id
						  AND r3.status IN ('running', 'evaluating')
					)
					OR EXISTS (
						SELECT 1 FROM pipeline_stage_results psr4
						WHERE psr4.pipeline_run_id = ${tableAlias}.pipeline_run_id
						  AND psr4.status IN ('running', 'waiting_barrier')
					)
				)
			)
		)
	)
)`;
}

/**
 * Canonical SQL predicate for `FROM pipeline_runs pr`.
 */
export const WAITING_BATCH_CAMPAIGN_WHERE_SQL =
	buildWaitingBatchCampaignWhereClause("pr");

export function buildWaitingBatchCampaignWhereSql(
	pipelineRunId?: string,
	tableAlias = "pipeline_runs",
): {
	whereSql: string;
	args: string[];
} {
	const clauses = [buildWaitingBatchCampaignWhereClause(tableAlias)];
	const args: string[] = [];
	if (typeof pipelineRunId === "string" && pipelineRunId.trim().length > 0) {
		const prefix = pipelineRunId.trim();
		clauses.push(
			`(${tableAlias}.pipeline_run_id = ? OR substr(${tableAlias}.pipeline_run_id, 1, length(?)) = ?)`,
		);
		args.push(prefix, prefix, prefix);
	}
	return { whereSql: clauses.join(" AND "), args };
}

export interface BatchSyncCandidateCampaign {
	pipelineRunId: string;
	pipelineId: string;
	datasetRef: string;
	kind: RunKind;
	mode: PipelineExecutionMode;
	onCheckFail: StageCheckPolicy;
	status: PipelineRunStatus;
	startedAt: string;
	orphanedRunIds: string[];
}

export interface FindCampaignsReadyForBatchSyncOptions {
	/** Optional exact `pipeline_run_id` or literal prefix filter (`substr`, zero `LIKE` wildcards). */
	pipelineRunId?: string;
	/** Batch failure policy (`"park"` skips campaigns with unrecovered failed items; `"fallback_sync"` includes them). */
	onBatchFail?: "park" | "fallback_sync" | string;
	/** In-memory set of campaign IDs already actively syncing in the caller. */
	excludePipelineRunIds?: ReadonlySet<string>;
	/** Require `0` open `batch_jobs` on the campaign (default: `true`). */
	requireSettledBatches?: boolean;
	nowMs?: number;
	unclaimedGraceMs?: number;
}

/**
 * Single DRY discovery query for `waiting_batch` / interrupted batch campaigns
 * whose remote batch jobs have settled, have no live worker PID leases, and
 * (under `park` policy) have zero unrecovered failed batch items.
 */
export async function findCampaignsReadyForBatchSync(
	client: SqlExecutor,
	options: FindCampaignsReadyForBatchSyncOptions = {},
): Promise<BatchSyncCandidateCampaign[]> {
	if (!(await hasBatchTables(client))) return [];
	if (!(await hasPipelineTables(client))) return [];

	const clauses: string[] = [WAITING_BATCH_CAMPAIGN_WHERE_SQL];
	const args: string[] = [];

	if (options.requireSettledBatches !== false) {
		clauses.push(`NOT EXISTS (
			SELECT 1 FROM batch_jobs bj
			WHERE bj.pipeline_run_id = pr.pipeline_run_id
			  AND bj.superseded_at IS NULL
			  AND bj.status IN (${OPEN_BATCH_JOBS_SQL_LIST})
		)`);
	}

	if (
		typeof options.pipelineRunId === "string" &&
		options.pipelineRunId.trim().length > 0
	) {
		const prefix = options.pipelineRunId.trim();
		clauses.push(
			"(pr.pipeline_run_id = ? OR substr(pr.pipeline_run_id, 1, length(?)) = ?)",
		);
		args.push(prefix, prefix, prefix);
	}

	const res = await client.execute({
		sql: `SELECT pr.pipeline_run_id, pr.pipeline_id, pr.dataset_ref,
		             pr.kind, pr.mode, pr.on_check_fail, pr.status, pr.started_at
		      FROM pipeline_runs pr
		      WHERE ${clauses.join(" AND ")}
		      ORDER BY pr.started_at`,
		args,
	});

	const ready: BatchSyncCandidateCampaign[] = [];
	for (const row of res.rows) {
		const pipelineRunId = String(row.pipeline_run_id ?? "");
		if (!pipelineRunId) continue;
		if (options.excludePipelineRunIds?.has(pipelineRunId)) {
			continue;
		}
		const pipelineId = String(row.pipeline_id ?? "");

		if (
			options.onBatchFail !== "fallback_sync" &&
			(await hasUnrecoveredFailedBatchItems(client, { pipelineRunId }))
		) {
			continue;
		}

		const leases = await inspectPipelineRunningLeases(
			client,
			pipelineRunId,
			pipelineId || undefined,
			{
				nowMs: options.nowMs,
				unclaimedGraceMs: options.unclaimedGraceMs,
			},
		);
		if (leases.liveRunIds.length > 0) {
			continue;
		}

		ready.push({
			pipelineRunId,
			pipelineId,
			datasetRef: String(row.dataset_ref ?? ""),
			kind: String(row.kind ?? "smoke") as RunKind,
			mode: String(row.mode ?? "settle") as PipelineExecutionMode,
			onCheckFail: String(row.on_check_fail ?? "block") as StageCheckPolicy,
			status: String(row.status ?? "waiting_batch") as PipelineRunStatus,
			startedAt: String(row.started_at ?? ""),
			orphanedRunIds: leases.orphanedRunIds,
		});
	}

	return ready;
}

/**
 * Discovers campaigns (including pre-batch `waiting_barrier` campaigns with `0`
 * `batch_jobs`) that have items parked at a `waiting_barrier`, zero live worker
 * leases, zero open batch jobs, zero unresolved HITL suspensions, and either all
 * expected `items_total` launched or an early `fail_fast` halt.
 */
export async function findCampaignsWithConvergedBarriers(
	client: SqlExecutor,
	options: FindCampaignsReadyForBatchSyncOptions = {},
): Promise<BatchSyncCandidateCampaign[]> {
	if (!(await hasPipelineTables(client))) return [];
	const batchTablesExist = await hasBatchTables(client);

	const clauses: string[] = [
		"pr.status IN ('running', 'waiting_batch', 'suspended', 'aborted', 'error')",
		`(
			EXISTS (
				SELECT 1 FROM pipeline_stage_results psr
				WHERE psr.pipeline_run_id = pr.pipeline_run_id
				  AND psr.status = 'waiting_barrier'
			)
			OR EXISTS (
				SELECT 1 FROM runs rw
				WHERE rw.pipeline_run_id = pr.pipeline_run_id
				  AND rw.status = 'suspended'
				  AND json_extract(rw.suspend_json, '$.reasonCode') = 'waiting_barrier'
			)
		)`,
		`NOT EXISTS (
			SELECT 1 FROM runs rh
			WHERE rh.pipeline_run_id = pr.pipeline_run_id
			  AND rh.probe_id = pr.pipeline_id
			  AND rh.status = 'suspended'
			  AND COALESCE(json_extract(rh.suspend_json, '$.reasonCode'), 'hitl') NOT IN ('waiting_barrier', 'waiting_batch')
		)`,
		`NOT EXISTS (
			SELECT 1 FROM pipeline_stage_results pwb
			WHERE pwb.pipeline_run_id = pr.pipeline_run_id
			  AND pwb.status = 'waiting_batch'
		)`,
	];
	const args: string[] = [];

	if (batchTablesExist && options.requireSettledBatches !== false) {
		clauses.push(`NOT EXISTS (
			SELECT 1 FROM batch_jobs bj
			WHERE bj.pipeline_run_id = pr.pipeline_run_id
			  AND bj.superseded_at IS NULL
			  AND bj.status IN (${OPEN_BATCH_JOBS_SQL_LIST})
		)`);
	}

	if (
		typeof options.pipelineRunId === "string" &&
		options.pipelineRunId.trim().length > 0
	) {
		const prefix = options.pipelineRunId.trim();
		clauses.push(
			"(pr.pipeline_run_id = ? OR substr(pr.pipeline_run_id, 1, length(?)) = ?)",
		);
		args.push(prefix, prefix, prefix);
	}

	const res = await client.execute({
		sql: `SELECT pr.pipeline_run_id, pr.pipeline_id, pr.dataset_ref,
		             pr.kind, pr.mode, pr.on_check_fail, pr.status, pr.items_total, pr.started_at,
		             (SELECT COUNT(*) FROM runs rc WHERE rc.pipeline_run_id = pr.pipeline_run_id AND rc.probe_id = pr.pipeline_id) AS run_count,
		             (
		               SELECT COUNT(*) FROM runs re
		               WHERE re.pipeline_run_id = pr.pipeline_run_id
		                 AND re.probe_id = pr.pipeline_id
		                 AND re.status = 'error'
		             ) + (
		               SELECT COUNT(*) FROM pipeline_stage_results pe
		               WHERE pe.pipeline_run_id = pr.pipeline_run_id
		                 AND pe.status IN ('error', 'blocked')
		             ) AS error_or_blocked_count
		      FROM pipeline_runs pr
		      WHERE ${clauses.join(" AND ")}
		      ORDER BY pr.started_at`,
		args,
	});

	const ready: BatchSyncCandidateCampaign[] = [];
	for (const row of res.rows) {
		const pipelineRunId = String(row.pipeline_run_id ?? "");
		if (!pipelineRunId) continue;
		if (options.excludePipelineRunIds?.has(pipelineRunId)) continue;

		const pipelineId = String(row.pipeline_id ?? "");
		const mode = String(row.mode ?? "settle") as PipelineExecutionMode;
		const itemsTotal = Math.max(0, Number(row.items_total ?? 0));
		const runCount = Math.max(0, Number(row.run_count ?? 0));
		const errorOrBlockedCount = Math.max(
			0,
			Number(row.error_or_blocked_count ?? 0),
		);

		const hasAllItemsOrFailFastHalted =
			itemsTotal <= 0 ||
			runCount >= itemsTotal ||
			(mode === "fail_fast" && errorOrBlockedCount > 0);
		if (!hasAllItemsOrFailFastHalted) {
			continue;
		}

		if (
			batchTablesExist &&
			options.onBatchFail !== "fallback_sync" &&
			(await hasUnrecoveredFailedBatchItems(client, { pipelineRunId }))
		) {
			continue;
		}

		const leases = await inspectPipelineRunningLeases(
			client,
			pipelineRunId,
			pipelineId || undefined,
			{
				nowMs: options.nowMs,
				unclaimedGraceMs: options.unclaimedGraceMs,
			},
		);
		if (leases.liveRunIds.length > 0) {
			continue;
		}

		ready.push({
			pipelineRunId,
			pipelineId,
			datasetRef: String(row.dataset_ref ?? ""),
			kind: String(row.kind ?? "smoke") as RunKind,
			mode,
			onCheckFail: String(row.on_check_fail ?? "block") as StageCheckPolicy,
			status: String(row.status ?? "running") as PipelineRunStatus,
			startedAt: String(row.started_at ?? ""),
			orphanedRunIds: leases.orphanedRunIds,
		});
	}

	return ready;
}

export interface HasPendingBatchSyncWorkOptions
	extends Partial<Omit<AqvenBatchConfig, "onBatchFail">> {
	onBatchFail?: "park" | "fallback_sync" | string;
	maxConcurrentBatches?: number;
	nowMs?: number;
	unclaimedGraceMs?: number;
}

/**
 * True when:
 * - remote batches are pollable (`validating` / `in_progress` / `finalizing`), OR
 * - queued `'collecting'` batch jobs exist while active slots are open (`< maxConcurrentBatches`), OR
 * - stale `'submitting'` batch jobs (`> 180s` or `external_batch_id IS NOT NULL`) need recovery, OR
 * - settled `waiting_batch` / converged-barrier campaigns are ready for checkpoint hydration.
 */
export async function hasPendingBatchSyncWork(
	client: SqlExecutor,
	options?: HasPendingBatchSyncWorkOptions,
): Promise<boolean> {
	const nowMs = options?.nowMs ?? Date.now();
	const batchTablesExist = await hasBatchTables(client);

	if (batchTablesExist) {
		if (await hasActiveRemoteBatches(client)) return true;

		const submittingRes = await client.execute(
			`SELECT external_batch_id, submit_claimed_at, created_at
			 FROM batch_jobs
			 WHERE status = 'submitting' AND superseded_at IS NULL`,
		);
		for (const row of submittingRes.rows) {
			if (
				row.external_batch_id != null &&
				String(row.external_batch_id).trim().length > 0
			) {
				return true;
			}
			if (row.submit_claimed_at == null) {
				return true;
			}
			const claimedMs = Date.parse(
				String(row.submit_claimed_at || row.created_at || ""),
			);
			if (
				!Number.isFinite(claimedMs) ||
				nowMs - claimedMs > SUBMITTING_ORPHAN_THRESHOLD_MS
			) {
				return true;
			}
		}

		const maxConcurrent =
			typeof options?.maxConcurrentBatches === "number" &&
			Number.isFinite(options.maxConcurrentBatches)
				? Math.max(1, Math.floor(options.maxConcurrentBatches))
				: DEFAULT_MAX_CONCURRENT_BATCHES;
		const [activeSlotsRes, collectingRes] = await Promise.all([
			client.execute(
				`SELECT COUNT(*) AS n FROM batch_jobs
				 WHERE superseded_at IS NULL
				   AND status IN ('submitting', 'validating', 'in_progress', 'finalizing')`,
			),
			client.execute(
				`SELECT COUNT(*) AS n FROM batch_jobs
				 WHERE superseded_at IS NULL AND status = 'collecting'`,
			),
		]);
		const activeSlots = Number(activeSlotsRes.rows[0]?.n ?? 0);
		const collectingCount = Number(collectingRes.rows[0]?.n ?? 0);
		if (collectingCount > 0 && activeSlots < maxConcurrent) {
			return true;
		}

		const ready = await findCampaignsReadyForBatchSync(client, options);
		if (ready.length > 0) return true;
	}

	const convergedBarriers = await findCampaignsWithConvergedBarriers(
		client,
		options,
	);
	return convergedBarriers.length > 0;
}
