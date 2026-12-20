/**
 * Single DRY SQL repository for provider batch tables (`batch_jobs`, `batch_job_items`),
 * retry eligibility expressions, and unrecovered item detection.
 */
import {
	BATCH_JOB_STATUSES,
	type BatchItemStatus,
	type BatchJobStatus,
	type PipelineStageStatus,
} from "@aqven/db";
import type { Client } from "@libsql/client";

type SqlExecutor = Pick<Client, "execute">;

const TERMINAL_JOB_LIST: readonly BatchJobStatus[] = [
	"completed",
	"failed",
	"expired",
	"cancelled",
];

export const TERMINAL_BATCH_JOB_STATUSES: ReadonlySet<BatchJobStatus> =
	new Set<BatchJobStatus>(TERMINAL_JOB_LIST);

export const OPEN_BATCH_JOB_STATUSES: readonly BatchJobStatus[] =
	BATCH_JOB_STATUSES.filter(
		(status) => !TERMINAL_BATCH_JOB_STATUSES.has(status),
	);

export const ACTIVE_BATCH_JOB_STATUSES: ReadonlySet<BatchJobStatus> =
	new Set<BatchJobStatus>(OPEN_BATCH_JOB_STATUSES);

export const POLLABLE_REMOTE_BATCH_STATUSES: readonly BatchJobStatus[] = [
	"validating",
	"in_progress",
	"finalizing",
];

const RETRYABLE_JOB_STATUSES: readonly BatchJobStatus[] = [
	"failed",
	"expired",
	"cancelled",
];

const RETRYABLE_ITEM_STATUSES: readonly BatchItemStatus[] = [
	"failed",
	"cancelled",
];

const RECOVERED_TERMINAL_ITEM_STATUSES: readonly BatchItemStatus[] = [
	"completed",
	"quarantined",
];

const IN_FLIGHT_ITEM_STATUSES: readonly BatchItemStatus[] = [
	"pending",
	"submitted",
];

const SETTLED_STAGE_STATUSES: readonly PipelineStageStatus[] = [
	"done",
	"skipped",
];

function sqlQuotedList(values: readonly string[]): string {
	return values.map((v) => `'${v}'`).join(", ");
}

/**
 * Builds the canonical SQL clauses testing that a failed/cancelled `batch_job_items`
 * row (`itemAlias`, default `"i"`) has NEITHER already completed/skipped its stage
 * NOR been superseded by a completed, quarantined, or currently active retry batch item.
 */
export function buildUnrecoveredBatchItemSqlClauses(
	itemAlias = "i",
): readonly string[] {
	return [
		`COALESCE(${itemAlias}.error_code, '') NOT IN ('stage_evicted', 'provider_rerouted')`,
		`NOT EXISTS (
		   SELECT 1 FROM pipeline_stage_results psr
		   WHERE psr.run_id = ${itemAlias}.run_id
		     AND psr.stage_id = ${itemAlias}.stage_id
		     AND psr.status IN (${sqlQuotedList(SETTLED_STAGE_STATUSES)})
		 )`,
		`NOT EXISTS (
		   SELECT 1 FROM batch_job_items i2
		   JOIN batch_jobs j2 ON j2.batch_job_id = i2.batch_job_id
		   WHERE i2.run_id = ${itemAlias}.run_id
		     AND i2.stage_id = ${itemAlias}.stage_id
		     AND (
		       i2.request_hash = ${itemAlias}.request_hash
		       OR (i2.batch_job_id != ${itemAlias}.batch_job_id AND i2.rowid > ${itemAlias}.rowid)
		     )
		     AND (
		       i2.status IN (${sqlQuotedList(RECOVERED_TERMINAL_ITEM_STATUSES)})
		       OR (
		         i2.status IN (${sqlQuotedList(IN_FLIGHT_ITEM_STATUSES)})
		         AND j2.superseded_at IS NULL
		         AND j2.status IN (${sqlQuotedList(OPEN_BATCH_JOB_STATUSES)})
		       )
		     )
		 )`,
	];
}

export const UNRECOVERED_BATCH_ITEM_SQL_CLAUSES: readonly string[] =
	buildUnrecoveredBatchItemSqlClauses("i");

/**
 * Builds the `SELECT` projection computing `can_retry` (`1 | 0`) for a `batch_jobs`
 * row (`jobAlias`, default `"j"`).
 */
export function buildCanRetryBatchSelectExpr(jobAlias = "j"): string {
	return `
	CASE
	  WHEN ${jobAlias}.status IN (${sqlQuotedList(RETRYABLE_JOB_STATUSES)})
	       AND EXISTS (
	         SELECT 1 FROM batch_job_items i
	         WHERE i.batch_job_id = ${jobAlias}.batch_job_id
	           AND i.status IN (${sqlQuotedList(RETRYABLE_ITEM_STATUSES)})
	           AND ${UNRECOVERED_BATCH_ITEM_SQL_CLAUSES.join("\n	           AND ")}
	       )
	  THEN 1 ELSE 0
	END AS can_retry
`;
}

export const CAN_RETRY_BATCH_SELECT_EXPR: string =
	buildCanRetryBatchSelectExpr("j");

export async function hasBatchTables(client: SqlExecutor): Promise<boolean> {
	const res = await client.execute(
		"SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('batch_jobs', 'batch_job_items')",
	);
	return Number(res.rows[0]?.n ?? 0) === 2;
}

/**
 * True when at least one `batch_jobs` row is in a pollable remote provider status
 * (`validating`, `in_progress`, or `finalizing`).
 */
export async function hasActiveRemoteBatches(
	client: SqlExecutor,
): Promise<boolean> {
	if (!(await hasBatchTables(client))) return false;
	const placeholders = POLLABLE_REMOTE_BATCH_STATUSES.map(() => "?").join(", ");
	const res = await client.execute({
		sql: `SELECT COUNT(*) AS n FROM batch_jobs
		      WHERE superseded_at IS NULL AND status IN (${placeholders})`,
		args: [...POLLABLE_REMOTE_BATCH_STATUSES],
	});
	return Number(res.rows[0]?.n ?? 0) > 0;
}

export { hasActiveRemoteBatches as hasActiveBatches };

/**
 * True when at least one `batch_jobs` row is non-terminal (`collecting`, `submitting`,
 * `validating`, `in_progress`, or `finalizing`) and not superseded, optionally scoped
 * to `pipelineRunId` and/or `stageId`.
 */
export async function hasOpenBatchJobs(
	client: SqlExecutor,
	filter?: { pipelineRunId?: string; stageId?: string },
): Promise<boolean> {
	if (!(await hasBatchTables(client))) return false;
	const placeholders = OPEN_BATCH_JOB_STATUSES.map(() => "?").join(", ");
	const clauses = ["superseded_at IS NULL", `status IN (${placeholders})`];
	const args: string[] = [...OPEN_BATCH_JOB_STATUSES];
	if (filter?.pipelineRunId) {
		clauses.push("pipeline_run_id = ?");
		args.push(filter.pipelineRunId);
	}
	if (filter?.stageId) {
		clauses.push("stage_id = ?");
		args.push(filter.stageId);
	}
	const res = await client.execute({
		sql: `SELECT COUNT(*) AS n FROM batch_jobs WHERE ${clauses.join(" AND ")}`,
		args,
	});
	return Number(res.rows[0]?.n ?? 0) > 0;
}

export interface UnrecoveredFailedBatchItemsFilter {
	pipelineRunId: string;
	stageId?: string;
	includeCancelled?: boolean;
}

export interface UnrecoveredFailedBatchJobDiagnostic {
	batchJobId: string;
	waveIndex: number;
	stageId: string;
	status: string;
	providerPin: string | null;
	batchModelId: string;
	error: string | null;
	unrecoveredItems: number;
}

async function resolveUnrecoveredBatchClauses(
	client: SqlExecutor,
	filter: UnrecoveredFailedBatchItemsFilter,
): Promise<{ clauses: string[]; args: string[] }> {
	const [psrTableRes, bjColsRes] = await Promise.all([
		client.execute(
			"SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'pipeline_stage_results'",
		),
		client.execute("PRAGMA table_info(batch_jobs)"),
	]);
	const hasPsrTable = psrTableRes.rows.length > 0;
	const hasSupersededCol = bjColsRes.rows.some(
		(r) => String(r.name) === "superseded_at",
	);

	const includeCancelled = filter.includeCancelled ?? true;
	const statusClause = includeCancelled
		? `i.status IN (${sqlQuotedList(RETRYABLE_ITEM_STATUSES)})`
		: "i.status = 'failed'";

	const baseRecoveryClauses = hasPsrTable
		? UNRECOVERED_BATCH_ITEM_SQL_CLAUSES
		: [
				UNRECOVERED_BATCH_ITEM_SQL_CLAUSES[0] as string,
				...UNRECOVERED_BATCH_ITEM_SQL_CLAUSES.slice(2),
			];
	const recoveryClauses = hasSupersededCol
		? baseRecoveryClauses
		: baseRecoveryClauses.map((clause) =>
				clause.replace(/\s*AND j2\.superseded_at IS NULL/g, ""),
			);

	const clauses = ["i.pipeline_run_id = ?", statusClause, ...recoveryClauses];
	const args: string[] = [filter.pipelineRunId];
	if (filter.stageId) {
		clauses.push("i.stage_id = ?");
		args.push(filter.stageId);
	}
	return { clauses, args };
}

/**
 * Lists distinct `batch_jobs` rows for `pipelineRunId` that still own unrecovered
 * failed/cancelled `batch_job_items`, including their exact upstream `error`
 * (falling back to item-level `error_message` when `batch_jobs.error` is empty).
 */
export async function listUnrecoveredFailedBatchJobs(
	client: SqlExecutor,
	filter: UnrecoveredFailedBatchItemsFilter,
): Promise<UnrecoveredFailedBatchJobDiagnostic[]> {
	if (!(await hasBatchTables(client))) return [];
	const { clauses, args } = await resolveUnrecoveredBatchClauses(
		client,
		filter,
	);
	const res = await client.execute({
		sql: `SELECT j.batch_job_id,
		             j.wave_index,
		             j.stage_id,
		             j.status,
		             j.provider_pin,
		             j.batch_model_id,
		             COALESCE(
		               NULLIF(TRIM(j.error), ''),
		               MAX(NULLIF(TRIM(i.error_message), ''))
		             ) AS effective_error,
		             COUNT(*) AS unrecovered_items
		      FROM batch_job_items i
		      JOIN batch_jobs j ON j.batch_job_id = i.batch_job_id
		      WHERE ${clauses.join(" AND ")}
		      GROUP BY j.batch_job_id
		      ORDER BY j.wave_index DESC, j.created_at DESC`,
		args,
	});
	return res.rows.map((r) => ({
		batchJobId: String(r.batch_job_id ?? ""),
		waveIndex: Number(r.wave_index ?? 0),
		stageId: String(r.stage_id ?? ""),
		status: String(r.status ?? ""),
		providerPin:
			r.provider_pin != null && String(r.provider_pin).trim().length > 0
				? String(r.provider_pin).trim()
				: null,
		batchModelId: String(r.batch_model_id ?? ""),
		error:
			r.effective_error != null && String(r.effective_error).trim().length > 0
				? String(r.effective_error).trim()
				: null,
		unrecoveredItems: Number(r.unrecovered_items ?? 0),
	}));
}

/**
 * True when `pipelineRunId` (and optional `stageId`) has at least one failed
 * `batch_job_items` row that has not been recovered by stage completion, sync
 * quarantine, a completed retry batch item, or an in-flight open retry batch job.
 */
export async function hasUnrecoveredFailedBatchItems(
	client: SqlExecutor,
	filter: UnrecoveredFailedBatchItemsFilter,
): Promise<boolean> {
	if (!(await hasBatchTables(client))) return false;
	const { clauses, args } = await resolveUnrecoveredBatchClauses(
		client,
		filter,
	);
	const res = await client.execute({
		sql: `SELECT COUNT(*) AS n FROM batch_job_items i WHERE ${clauses.join(" AND ")}`,
		args,
	});
	return Number(res.rows[0]?.n ?? 0) > 0;
}
