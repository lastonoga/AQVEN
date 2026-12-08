import {
	BATCH_JOB_STATUSES,
	type BatchJobStatus,
	createPlatformJournalWriteDb,
	isOneOf,
} from "@aqven/db";
import type {
	BatchJobSummary,
	BatchNotificationsSummary,
	BatchRetryRequest,
	BatchRetryResult,
	BatchSyncRequest,
	BatchSyncResult,
	PipelineBatchReadinessReport,
} from "@aqven/shared";
import type { Client } from "@libsql/client";
import {
	candidateProvidersForModel,
	hasUnrecoveredFailedBatchItems,
	retryFailedBatchJob,
} from "../batch-engine";
import { validatePipelineBatchReadiness } from "../batch-validate";
import type { AqvenConfig } from "../config";
import {
	type LoadedPipeline,
	type PipelineDefinition,
	syncPipelineBatches,
} from "../pipeline";
import { inspectPipelineRunningLeases } from "../restart-lease";
import { type ProbeDefinition, createProbeRuntime } from "../runtime";
import { type ApiContext, withApiController } from "./context";
import { ApiError } from "./routes";

type Row = Record<string, unknown>;

export const TERMINAL_BATCH_JOB_STATUSES: ReadonlySet<BatchJobStatus> =
	new Set<BatchJobStatus>(["completed", "failed", "expired", "cancelled"]);

export const ACTIVE_BATCH_JOB_STATUSES: ReadonlySet<BatchJobStatus> =
	new Set<BatchJobStatus>(
		BATCH_JOB_STATUSES.filter(
			(status) => !TERMINAL_BATCH_JOB_STATUSES.has(status),
		),
	);

const POLLABLE_REMOTE_BATCH_STATUSES: readonly BatchJobStatus[] = [
	"validating",
	"in_progress",
	"finalizing",
];

const NOTIFICATION_TERMINAL_BATCH_STATUSES: readonly BatchJobStatus[] = [
	"completed",
	"failed",
	"expired",
];

const RECENT_TERMINAL_WINDOW_MS = 24 * 60 * 60 * 1000;
const RECENT_TERMINAL_LIMIT = 25;

export async function hasBatchTables(client: Client): Promise<boolean> {
	const res = await client.execute(
		"SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'batch_jobs'",
	);
	return Number(res.rows[0]?.n ?? 0) >= 1;
}

export async function hasActiveBatches(client: Client): Promise<boolean> {
	if (!(await hasBatchTables(client))) return false;
	const placeholders = POLLABLE_REMOTE_BATCH_STATUSES.map(() => "?").join(", ");
	const res = await client.execute({
		sql: `SELECT COUNT(*) AS n FROM batch_jobs WHERE status IN (${placeholders})`,
		args: [...POLLABLE_REMOTE_BATCH_STATUSES],
	});
	return Number(res.rows[0]?.n ?? 0) > 0;
}

/**
 * True when either remote batches are still pollable (`validating` / `in_progress` /
 * `finalizing`) OR a `waiting_batch` / interrupted batch campaign already has all its
 * batch jobs settled (`0` open jobs, `0` unrecovered failed items under `park`) and
 * needs `syncPipelineBatches` to hydrate checkpoints into the next stage or final rollup.
 */
export async function hasPendingBatchSyncWork(
	client: Client,
	batchConfig?: AqvenConfig["batch"],
): Promise<boolean> {
	if (!(await hasBatchTables(client))) return false;
	if (await hasActiveBatches(client)) return true;

	const prTableRes = await client.execute(
		"SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'pipeline_runs'",
	);
	if (Number(prTableRes.rows[0]?.n ?? 0) === 0) return false;

	const candidatesRes = await client.execute(`
		SELECT pr.pipeline_run_id, pr.pipeline_id
		FROM pipeline_runs pr
		WHERE (
			pr.status = 'waiting_batch'
			OR (
				pr.status IN ('running', 'aborted', 'error')
				AND (
					EXISTS (
						SELECT 1 FROM pipeline_stage_results psr
						WHERE psr.pipeline_run_id = pr.pipeline_run_id
						  AND psr.status = 'waiting_batch'
					)
					OR EXISTS (
						SELECT 1 FROM runs rw
						WHERE rw.pipeline_run_id = pr.pipeline_run_id
						  AND rw.status = 'suspended'
						  AND json_extract(rw.suspend_json, '$.reasonCode') = 'waiting_batch'
					)
					OR EXISTS (
						SELECT 1 FROM batch_job_items bji
						JOIN runs r2 ON r2.run_id = bji.run_id
						WHERE bji.pipeline_run_id = pr.pipeline_run_id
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
							WHERE bj2.pipeline_run_id = pr.pipeline_run_id
						)
						AND (
							EXISTS (
								SELECT 1 FROM runs r3
								WHERE r3.pipeline_run_id = pr.pipeline_run_id
								  AND r3.probe_id = pr.pipeline_id
								  AND r3.status IN ('running', 'evaluating')
							)
							OR EXISTS (
								SELECT 1 FROM pipeline_stage_results psr4
								WHERE psr4.pipeline_run_id = pr.pipeline_run_id
								  AND psr4.status = 'running'
							)
						)
					)
				)
			)
		)
		AND NOT EXISTS (
			SELECT 1 FROM batch_jobs bj
			WHERE bj.pipeline_run_id = pr.pipeline_run_id
			  AND bj.status IN ('collecting', 'submitting', 'validating', 'in_progress', 'finalizing')
		)
		ORDER BY pr.started_at
	`);

	for (const row of candidatesRes.rows) {
		const pipelineRunId = String(row.pipeline_run_id ?? "");
		if (!pipelineRunId) continue;
		const pipelineId = row.pipeline_id ? String(row.pipeline_id) : undefined;
		const leases = await inspectPipelineRunningLeases(
			client,
			pipelineRunId,
			pipelineId,
		);
		if (leases.liveRunIds.length > 0) {
			continue;
		}
		if (
			batchConfig?.onBatchFail !== "fallback_sync" &&
			(await hasUnrecoveredFailedBatchItems(client, { pipelineRunId }))
		) {
			continue;
		}
		return true;
	}
	return false;
}

export function mapBatchJobRow(
	row: Row,
	batchConfig?: AqvenConfig["batch"],
): BatchJobSummary {
	const batchJobId = String(row.batch_job_id ?? "");
	const pipelineRunId = String(row.pipeline_run_id ?? "");
	const modelRequested = String(row.model_requested ?? "");
	const candidates = candidateProvidersForModel(batchConfig, modelRequested);
	return {
		batchJobId,
		shortBatchJobId: batchJobId.slice(0, 8),
		pipelineRunId,
		shortPipelineRunId: pipelineRunId.slice(0, 8),
		pipelineId: String(row.pipeline_id ?? ""),
		stageId: String(row.stage_id ?? ""),
		waveIndex: Number(row.wave_index ?? 1),
		transportId: String(row.transport_id ?? ""),
		externalBatchId:
			row.external_batch_id != null && String(row.external_batch_id).length > 0
				? String(row.external_batch_id)
				: null,
		endpoint: String(row.endpoint ?? ""),
		modelRequested,
		batchModelId: String(row.batch_model_id ?? ""),
		providerPin:
			row.provider_pin != null && String(row.provider_pin).length > 0
				? String(row.provider_pin)
				: null,
		status: String(row.status) as BatchJobStatus,
		totalRequests: Number(row.total_requests ?? 0),
		completedRequests: Number(row.completed_requests ?? 0),
		failedRequests: Number(row.failed_requests ?? 0),
		mediaItemsCount: Number(row.media_items_count ?? 0),
		payloadBytes: Number(row.payload_bytes ?? 0),
		estimatedCostUsd:
			row.estimated_cost_usd != null &&
			Number.isFinite(Number(row.estimated_cost_usd))
				? Number(row.estimated_cost_usd)
				: null,
		actualCostUsd:
			row.actual_cost_usd != null &&
			Number.isFinite(Number(row.actual_cost_usd))
				? Number(row.actual_cost_usd)
				: null,
		error:
			row.error != null && String(row.error).length > 0
				? String(row.error)
				: null,
		...(row.can_retry !== undefined
			? { canRetry: Number(row.can_retry) === 1 }
			: {}),
		...(candidates.length > 0 ? { candidateProviders: candidates } : {}),
		createdAt: String(row.created_at ?? ""),
		submittedAt: row.submitted_at != null ? String(row.submitted_at) : null,
		lastPolledAt:
			row.last_polled_at != null ? String(row.last_polled_at) : null,
		completedAt: row.completed_at != null ? String(row.completed_at) : null,
		expiresAt: row.expires_at != null ? String(row.expires_at) : null,
	};
}

const CAN_RETRY_BATCH_SELECT_EXPR = `
	CASE
	  WHEN j.status IN ('failed', 'expired', 'cancelled')
	       AND EXISTS (
	         SELECT 1 FROM batch_job_items i
	         WHERE i.batch_job_id = j.batch_job_id
	           AND i.status IN ('failed', 'cancelled')
	           AND NOT EXISTS (
	             SELECT 1 FROM pipeline_stage_results psr
	             WHERE psr.run_id = i.run_id
	               AND psr.stage_id = i.stage_id
	               AND psr.status IN ('done', 'skipped')
	           )
	           AND NOT EXISTS (
	             SELECT 1 FROM batch_job_items i2
	             JOIN batch_jobs j2 ON j2.batch_job_id = i2.batch_job_id
	             WHERE i2.run_id = i.run_id
	               AND i2.stage_id = i.stage_id
	               AND (
	                 i2.request_hash = i.request_hash
	                 OR (i2.model_requested = i.model_requested AND i2.rowid > i.rowid)
	               )
	               AND (
	                 i2.status IN ('completed', 'quarantined')
	                 OR (
	                   i2.status IN ('pending', 'submitted')
	                   AND j2.status IN ('collecting', 'submitting', 'validating', 'in_progress', 'finalizing')
	                 )
	               )
	           )
	       )
	  THEN 1 ELSE 0
	END AS can_retry
`;

export async function listBatchJobsOf(
	client: Client,
	filter?: {
		pipelineRunId?: string;
		status?: BatchJobStatus;
		activeOnly?: boolean;
		batchConfig?: AqvenConfig["batch"];
	},
): Promise<BatchJobSummary[]> {
	if (!(await hasBatchTables(client))) return [];

	const clauses: string[] = [];
	const args: (string | number)[] = [];

	if (filter?.pipelineRunId) {
		clauses.push("(j.pipeline_run_id = ? OR j.pipeline_run_id LIKE ?)");
		args.push(filter.pipelineRunId, `${filter.pipelineRunId}%`);
	}
	if (filter?.status !== undefined) {
		if (!isOneOf(BATCH_JOB_STATUSES, filter.status)) {
			throw new ApiError(
				400,
				`Unknown batch job status "${String(filter.status)}" (domain: ${BATCH_JOB_STATUSES.join(", ")})`,
			);
		}
		clauses.push("j.status = ?");
		args.push(filter.status);
	}
	if (filter?.activeOnly) {
		const activeList = [...ACTIVE_BATCH_JOB_STATUSES];
		clauses.push(`j.status IN (${activeList.map(() => "?").join(", ")})`);
		args.push(...activeList);
	}

	const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
	const res = await client.execute({
		sql: `SELECT j.*, ${CAN_RETRY_BATCH_SELECT_EXPR}
		      FROM batch_jobs j
		      ${whereSql}
		      ORDER BY j.created_at DESC, j.wave_index DESC, j.batch_job_id DESC`,
		args,
	});
	return (res.rows as unknown as Row[]).map((r) =>
		mapBatchJobRow(r, filter?.batchConfig),
	);
}

/**
 * Returns ALL active batches (`totalActive`) PLUS up to 25 recently finished
 * (`completed` / `failed` / `expired`) batches from the past 24 hours ordered by
 * `COALESCE(completed_at, created_at) DESC`, so completed batch transitions stay
 * visible in Studio's unified Notifications center.
 */
export async function batchNotificationsOf(
	ctx: ApiContext,
): Promise<BatchNotificationsSummary> {
	if (!(await hasBatchTables(ctx.client))) {
		return { totalActive: 0, items: [] };
	}

	const cutoffIso = new Date(
		Date.now() - RECENT_TERMINAL_WINDOW_MS,
	).toISOString();
	const terminalPlaceholders = NOTIFICATION_TERMINAL_BATCH_STATUSES.map(
		() => "?",
	).join(", ");

	const [activeItems, recentTerminalRes] = await Promise.all([
		listBatchJobsOf(ctx.client, { activeOnly: true }),
		ctx.client.execute({
			sql: `SELECT * FROM batch_jobs
			      WHERE status IN (${terminalPlaceholders})
			        AND COALESCE(completed_at, created_at) >= ?
			      ORDER BY COALESCE(completed_at, created_at) DESC, batch_job_id DESC
			      LIMIT ?`,
			args: [
				...NOTIFICATION_TERMINAL_BATCH_STATUSES,
				cutoffIso,
				RECENT_TERMINAL_LIMIT,
			],
		}),
	]);

	const recentTerminalItems = (recentTerminalRes.rows as unknown as Row[]).map(
		(row) => mapBatchJobRow(row, ctx.config?.batch),
	);

	return {
		totalActive: activeItems.length,
		items: [...activeItems, ...recentTerminalItems],
	};
}

async function resolveBatchJobId(
	client: Client,
	idOrPrefix: string,
): Promise<string> {
	if (!(await hasBatchTables(client))) {
		throw new ApiError(404, `Batch job "${idOrPrefix}" not found`);
	}
	const res = await client.execute({
		sql: `SELECT batch_job_id FROM batch_jobs
		      WHERE batch_job_id = ? OR batch_job_id LIKE ?
		      ORDER BY created_at DESC LIMIT 2`,
		args: [idOrPrefix, `${idOrPrefix}%`],
	});
	if (res.rows.length === 0) {
		throw new ApiError(404, `Batch job "${idOrPrefix}" not found`);
	}
	if (res.rows.length > 1 && String(res.rows[0]?.batch_job_id) !== idOrPrefix) {
		throw new ApiError(400, `Batch job prefix "${idOrPrefix}" is ambiguous`);
	}
	return String(res.rows[0]?.batch_job_id);
}

async function resolvePipelineRunIdIfPresent(
	client: Client,
	idOrPrefix: string | undefined,
): Promise<string | undefined> {
	if (!idOrPrefix) return undefined;
	const tableCheck = await client.execute(
		"SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'pipeline_runs'",
	);
	if (Number(tableCheck.rows[0]?.n ?? 0) === 0) return idOrPrefix;
	const res = await client.execute({
		sql: `SELECT pipeline_run_id FROM pipeline_runs
		      WHERE pipeline_run_id = ? OR pipeline_run_id LIKE ?
		      ORDER BY started_at DESC LIMIT 2`,
		args: [idOrPrefix, `${idOrPrefix}%`],
	});
	if (res.rows.length === 0) {
		throw new ApiError(404, `Pipeline run "${idOrPrefix}" not found`);
	}
	if (
		res.rows.length > 1 &&
		String(res.rows[0]?.pipeline_run_id) !== idOrPrefix
	) {
		throw new ApiError(400, `Pipeline run prefix "${idOrPrefix}" is ambiguous`);
	}
	return String(res.rows[0]?.pipeline_run_id);
}

export async function syncBatchesViaApi(
	ctx: ApiContext,
	body: BatchSyncRequest = {},
): Promise<BatchSyncResult> {
	if (!(await hasBatchTables(ctx.client))) {
		return {
			polledBatches: 0,
			completedBatches: 0,
			failedBatches: 0,
			resumedPipelineRunIds: [],
			batches: [],
		};
	}

	const [pipelineRunId, batchJobId] = await Promise.all([
		resolvePipelineRunIdIfPresent(ctx.client, body.pipelineRunId),
		body.batchJobId
			? resolveBatchJobId(ctx.client, body.batchJobId)
			: Promise.resolve(undefined),
	]);
	const resumeWaitingPipelines = body.resumeWaitingPipelines ?? true;

	const viaController = await withApiController(ctx, (ctl) =>
		ctl.syncBatches({
			...(pipelineRunId ? { pipelineRunId } : {}),
			...(batchJobId ? { batchJobId } : {}),
			resumeWaitingPipelines,
		}),
	);
	if (viaController) return viaController;

	const runtime = await createProbeRuntime({
		dbUrl: ctx.dbUrl,
		probesDir: ctx.probeDir,
		...(ctx.config ? { config: ctx.config } : {}),
	});
	try {
		const synced = await syncPipelineBatches(
			runtime,
			ctx.pipelines ?? new Map(),
			{
				...(pipelineRunId ? { pipelineRunId } : {}),
				...(batchJobId ? { batchJobId } : {}),
				resumeWaitingPipelines,
				...(ctx.probeDir ? { probesDir: ctx.probeDir } : {}),
			},
		);
		const batches = await listBatchJobsOf(ctx.client, {
			...(pipelineRunId ? { pipelineRunId } : {}),
		});
		return {
			polledBatches: synced.polledCount,
			completedBatches: synced.completedJobIds.length,
			failedBatches: synced.failedJobIds.length,
			resumedPipelineRunIds: synced.resumedPipelines.map(
				(p) => p.pipelineRunId,
			),
			batches,
		};
	} finally {
		await runtime.close();
	}
}

export async function cancelBatchJobById(options: {
	client: Client;
	dbUrl?: string;
	config?: AqvenConfig;
	batchJobIdOrPrefix: string;
}): Promise<{
	batchJobId: string;
	status: BatchJobStatus;
	batch: BatchJobSummary | null;
}> {
	const batchJobId = await resolveBatchJobId(
		options.client,
		options.batchJobIdOrPrefix,
	);
	const rowRes = await options.client.execute({
		sql: "SELECT * FROM batch_jobs WHERE batch_job_id = ? LIMIT 1",
		args: [batchJobId],
	});
	const row = rowRes.rows[0] as unknown as Row | undefined;
	if (!row) {
		throw new ApiError(404, `Batch job "${batchJobId}" not found`);
	}
	const currentStatus = String(row.status) as BatchJobStatus;
	if (TERMINAL_BATCH_JOB_STATUSES.has(currentStatus)) {
		throw new ApiError(
			409,
			`Batch job "${batchJobId}" is already in terminal status "${currentStatus}"`,
		);
	}
	const transportId = String(row.transport_id ?? "");
	const externalBatchId =
		row.external_batch_id != null && String(row.external_batch_id).length > 0
			? String(row.external_batch_id)
			: null;
	const transport =
		options.config?.batch?.transports?.[transportId] ??
		(options.config?.batch?.defaultTransport
			? options.config.batch.transports?.[options.config.batch.defaultTransport]
			: undefined);
	if (externalBatchId && transport?.cancelBatch) {
		await transport.cancelBatch(externalBatchId);
	}
	const cancelledAt = new Date().toISOString();
	const writeClient = await createPlatformJournalWriteDb(options.dbUrl);
	try {
		await writeClient.batch(
			[
				{
					sql: `UPDATE batch_jobs
					      SET status = 'cancelled',
					          completed_at = COALESCE(completed_at, ?)
					      WHERE batch_job_id = ?`,
					args: [cancelledAt, batchJobId],
				},
				{
					sql: `UPDATE batch_job_items
					      SET status = 'cancelled',
					          completed_at = COALESCE(completed_at, ?)
					      WHERE batch_job_id = ? AND status IN ('pending', 'submitted')`,
					args: [cancelledAt, batchJobId],
				},
			],
			"write",
		);
	} finally {
		writeClient.close();
	}

	const allForRun = await options.client.execute({
		sql: "SELECT * FROM batch_jobs WHERE batch_job_id = ? LIMIT 1",
		args: [batchJobId],
	});
	const batch =
		allForRun.rows.length > 0
			? mapBatchJobRow(allForRun.rows[0] as unknown as Row)
			: null;

	return {
		batchJobId,
		status: batch?.status ?? "cancelled",
		batch,
	};
}

export async function cancelBatchViaApi(
	ctx: ApiContext,
	batchJobIdOrPrefix: string,
): Promise<{
	batchJobId: string;
	status: BatchJobStatus;
	batch: BatchJobSummary | null;
}> {
	return cancelBatchJobById({
		client: ctx.client,
		dbUrl: ctx.dbUrl,
		config: ctx.config,
		batchJobIdOrPrefix,
	});
}

export async function retryBatchJobById(options: {
	client: Client;
	dbUrl?: string;
	probeDir?: string;
	config?: AqvenConfig;
	pipelines?: ReadonlyMap<string, LoadedPipeline>;
	batchJobIdOrPrefix: string;
	body?: BatchRetryRequest;
}): Promise<BatchRetryResult> {
	const batchJobId = await resolveBatchJobId(
		options.client,
		options.batchJobIdOrPrefix,
	);
	const writeClient = await createPlatformJournalWriteDb(options.dbUrl);
	let outcome: Awaited<ReturnType<typeof retryFailedBatchJob>>;
	try {
		outcome = await retryFailedBatchJob(writeClient, {
			batchJobId,
			...(options.body?.providerPin !== undefined
				? { providerPin: options.body.providerPin }
				: {}),
			...(options.body?.transportId
				? { transportId: options.body.transportId }
				: {}),
			fallbackToSync: options.body?.fallbackToSync === true,
			batchConfig: options.config?.batch,
		});
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		if (msg.includes("not found")) {
			throw new ApiError(404, msg);
		}
		if (msg.includes("only failed")) {
			throw new ApiError(409, msg);
		}
		throw err;
	} finally {
		writeClient.close();
	}

	let resumedPipelineRunIds: string[] = [];
	if (
		outcome.mode === "fallback_sync" &&
		options.body?.resumeWaitingPipelines !== false &&
		options.pipelines
	) {
		const runtime = await createProbeRuntime({
			dbUrl: options.dbUrl,
			probesDir: options.probeDir,
			...(options.config ? { config: options.config } : {}),
		});
		try {
			const synced = await syncPipelineBatches(runtime, options.pipelines, {
				pipelineRunId: outcome.pipelineRunId,
				resumeWaitingPipelines: true,
				...(options.probeDir ? { probesDir: options.probeDir } : {}),
			});
			resumedPipelineRunIds = synced.resumedPipelines.map(
				(p) => p.pipelineRunId,
			);
		} finally {
			await runtime.close();
		}
	}

	let newBatchJob: BatchJobSummary | null = null;
	if (outcome.newBatchJobId) {
		const allForRun = await listBatchJobsOf(options.client, {
			pipelineRunId: outcome.pipelineRunId,
			batchConfig: options.config?.batch,
		});
		newBatchJob =
			allForRun.find((b) => b.batchJobId === outcome.newBatchJobId) ?? null;
	}

	return {
		originalBatchJobId: batchJobId,
		mode: outcome.mode,
		newBatchJob,
		resumedPipelineRunIds,
	};
}

export async function retryBatchViaApi(
	ctx: ApiContext,
	batchJobIdOrPrefix: string,
	body: BatchRetryRequest = {},
): Promise<BatchRetryResult> {
	if (
		(ctx.controllerEnabled || ctx.controller) &&
		!ctx.dbUrl.includes("mode=ro")
	) {
		const batchJobId = await resolveBatchJobId(ctx.client, batchJobIdOrPrefix);
		try {
			const retried = await withApiController(ctx, (ctl) =>
				ctl.retryBatch(batchJobId, body),
			);
			if (retried) return retried;
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (msg.includes("not found")) throw new ApiError(404, msg);
			if (msg.includes("only failed")) throw new ApiError(409, msg);
			throw err;
		}
	}
	return retryBatchJobById({
		client: ctx.client,
		dbUrl: ctx.dbUrl,
		probeDir: ctx.probeDir,
		config: ctx.config,
		pipelines: ctx.pipelines,
		batchJobIdOrPrefix,
		body,
	});
}

export async function evaluatePipelineBatchReadiness(
	pipeline: PipelineDefinition,
	options: {
		config?: AqvenConfig;
		probes?: ReadonlyMap<string, { definition: ProbeDefinition; dir: string }>;
		pipelines?: ReadonlyMap<string, LoadedPipeline>;
		probesDir?: string;
	},
): Promise<PipelineBatchReadinessReport> {
	return validatePipelineBatchReadiness(pipeline, options.config);
}

export async function pipelineBatchReadinessOf(
	ctx: ApiContext,
	pipelineId: string,
): Promise<PipelineBatchReadinessReport | null> {
	const loaded = ctx.pipelines?.get(pipelineId);
	if (!loaded) return null;
	return evaluatePipelineBatchReadiness(loaded.definition, {
		config: ctx.config,
		probes: ctx.probes,
		pipelines: ctx.pipelines,
		probesDir: ctx.probeDir,
	});
}
