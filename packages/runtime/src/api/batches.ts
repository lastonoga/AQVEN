import { randomUUID } from "node:crypto";
import { stableStringify } from "@aqven/core";
import {
	BATCH_JOB_STATUSES,
	type BatchJobStatus,
	createPlatformJournalWriteDb,
	isOneOf,
} from "@aqven/db";
import type {
	BatchCancelRequest,
	BatchJobSummary,
	BatchNotificationsSummary,
	BatchRetryRequest,
	BatchRetryResult,
	BatchSyncRequest,
	BatchSyncResult,
	PipelineBatchReadinessReport,
	PipelineBatchRecoverRequest,
	PipelineBatchRecoverResult,
} from "@aqven/shared";
import type { Client, InStatement } from "@libsql/client";
import {
	candidateProvidersForModel,
	isBatchRouteDisabled,
	loadBatchRequestBodiesInSlices,
	resolveTransportById,
	retryFailedBatchJob,
} from "../batch-engine";
import { validatePipelineBatchReadiness } from "../batch-validate";
import type { AqvenConfig } from "../config";
import {
	type LoadedPipeline,
	type PipelineDefinition,
	syncPipelineBatches,
} from "../pipeline";
import {
	ACTIVE_BATCH_JOB_STATUSES,
	CAN_RETRY_BATCH_SELECT_EXPR,
	OPEN_BATCH_JOB_STATUSES,
	POLLABLE_REMOTE_BATCH_STATUSES,
	TERMINAL_BATCH_JOB_STATUSES,
	hasActiveBatches,
	hasBatchTables,
	hasPendingBatchSyncWork,
} from "../repositories";
import { type ProbeDefinition, createProbeRuntime } from "../runtime";
import { type ApiContext, withApiController } from "./context";
import { ApiError } from "./routes";

export {
	ACTIVE_BATCH_JOB_STATUSES,
	CAN_RETRY_BATCH_SELECT_EXPR,
	OPEN_BATCH_JOB_STATUSES,
	POLLABLE_REMOTE_BATCH_STATUSES,
	TERMINAL_BATCH_JOB_STATUSES,
	hasActiveBatches,
	hasBatchTables,
	hasPendingBatchSyncWork,
};

type Row = Record<string, unknown>;

const NOTIFICATION_TERMINAL_BATCH_STATUSES: readonly BatchJobStatus[] = [
	"completed",
	"failed",
	"expired",
	"cancelled",
];

const RECENT_TERMINAL_WINDOW_MS = 24 * 60 * 60 * 1000;
const RECENT_TERMINAL_LIMIT = 25;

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
		const activeList = [...OPEN_BATCH_JOB_STATUSES];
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
 * Returns ALL active batches (`totalActive`), ALL unrecovered terminal batches
 * (`can_retry = 1`, regardless of age so >24h failed batches blocking a campaign
 * never vanish), PLUS up to 25 recently settled (`can_retry = 0`) terminal batches
 * from the past 24 hours ordered by `COALESCE(completed_at, created_at) DESC`.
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
		listBatchJobsOf(ctx.client, {
			activeOnly: true,
			batchConfig: ctx.config?.batch,
		}),
		ctx.client.execute({
			sql: `WITH terminal AS (
			        SELECT j.*, ${CAN_RETRY_BATCH_SELECT_EXPR}
			        FROM batch_jobs j
			        WHERE j.status IN (${terminalPlaceholders})
			      ),
			      unrecovered AS (
			        SELECT * FROM terminal WHERE can_retry = 1
			      ),
			      recent_settled AS (
			        SELECT * FROM terminal
			        WHERE can_retry = 0
			          AND COALESCE(completed_at, created_at) >= ?
			        ORDER BY COALESCE(completed_at, created_at) DESC, batch_job_id DESC
			        LIMIT ?
			      )
			      SELECT * FROM (
			        SELECT * FROM unrecovered
			        UNION ALL
			        SELECT * FROM recent_settled
			      )
			      ORDER BY COALESCE(completed_at, created_at) DESC, batch_job_id DESC`,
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

async function resolveExistingPipelineRunId(
	client: Client,
	idOrPrefix: string,
): Promise<string> {
	const trimmed = idOrPrefix.trim();
	if (!trimmed) {
		throw new ApiError(400, "pipeline run id must be non-empty");
	}
	const tableCheck = await client.execute(
		"SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'pipeline_runs'",
	);
	if (Number(tableCheck.rows[0]?.n ?? 0) === 0) {
		throw new ApiError(404, `Pipeline run "${trimmed}" not found`);
	}
	const res = await client.execute({
		sql: `SELECT pipeline_run_id FROM pipeline_runs
		      WHERE pipeline_run_id = ? OR pipeline_run_id LIKE ?
		      ORDER BY started_at DESC LIMIT 2`,
		args: [trimmed, `${trimmed}%`],
	});
	if (res.rows.length === 0) {
		throw new ApiError(404, `Pipeline run "${trimmed}" not found`);
	}
	if (res.rows.length > 1 && String(res.rows[0]?.pipeline_run_id) !== trimmed) {
		throw new ApiError(400, `Pipeline run prefix "${trimmed}" is ambiguous`);
	}
	return String(res.rows[0]?.pipeline_run_id);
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
	return resolveExistingPipelineRunId(client, idOrPrefix);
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
			batchConfig: ctx.config?.batch,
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
	fallbackToSync?: boolean;
}): Promise<{
	batchJobId: string;
	status: BatchJobStatus;
	batch: BatchJobSummary | null;
	pipelineRunId: string | null;
	fallbackToSync: boolean;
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
	const pipelineRunId =
		row.pipeline_run_id != null && String(row.pipeline_run_id).length > 0
			? String(row.pipeline_run_id)
			: null;
	const modelRequested = String(row.model_requested ?? "");
	const providerPin =
		row.provider_pin != null && String(row.provider_pin).length > 0
			? String(row.provider_pin)
			: undefined;
	const shouldFallbackToSync =
		options.fallbackToSync === true ||
		(options.fallbackToSync === undefined &&
			modelRequested.length > 0 &&
			isBatchRouteDisabled({
				batchConfig: options.config?.batch,
				model: modelRequested,
				providerPin,
			}));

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
	let remoteCancelWarning: string | null = null;
	if (externalBatchId && transport?.cancelBatch) {
		try {
			await transport.cancelBatch(externalBatchId);
		} catch (err) {
			const rawMsg = err instanceof Error ? err.message : String(err);
			remoteCancelWarning = `Cancelled locally — provider did not cancel remote job (${rawMsg})`;
		}
	}
	const cancelledAt = new Date().toISOString();
	const writeClient = await createPlatformJournalWriteDb(options.dbUrl);
	try {
		const statements: InStatement[] = [
			{
				sql: `UPDATE batch_jobs
				      SET status = 'cancelled',
				          completed_at = COALESCE(completed_at, ?),
				          error = COALESCE(?, error)
				      WHERE batch_job_id = ?`,
				args: [cancelledAt, remoteCancelWarning, batchJobId],
			},
			shouldFallbackToSync
				? {
						sql: `UPDATE batch_job_items
						      SET status = 'quarantined',
						          error_code = 'manual_sync_fallback',
						          error_message = 'Operator cancelled batch — switched to real-time sync queue',
						          completed_at = COALESCE(completed_at, ?)
						      WHERE batch_job_id = ? AND status != 'completed'`,
						args: [cancelledAt, batchJobId],
					}
				: {
						sql: `UPDATE batch_job_items
						      SET status = 'cancelled',
						          completed_at = COALESCE(completed_at, ?)
						      WHERE batch_job_id = ? AND status IN ('pending', 'submitted')`,
						args: [cancelledAt, batchJobId],
					},
		];
		if (shouldFallbackToSync && pipelineRunId) {
			statements.push({
				sql: `UPDATE pipeline_runs
				      SET status = 'waiting_batch'
				      WHERE pipeline_run_id = ? AND status IN ('waiting_batch', 'error', 'aborted')`,
				args: [pipelineRunId],
			});
		}
		await writeClient.batch(statements, "write");
	} finally {
		writeClient.close();
	}

	const allForRun = await options.client.execute({
		sql: `SELECT j.*, ${CAN_RETRY_BATCH_SELECT_EXPR} FROM batch_jobs j WHERE j.batch_job_id = ? LIMIT 1`,
		args: [batchJobId],
	});
	const batch =
		allForRun.rows.length > 0
			? mapBatchJobRow(
					allForRun.rows[0] as unknown as Row,
					options.config?.batch,
				)
			: null;

	return {
		batchJobId,
		status: batch?.status ?? "cancelled",
		batch,
		pipelineRunId,
		fallbackToSync: shouldFallbackToSync,
	};
}

export async function cancelBatchViaApi(
	ctx: ApiContext,
	batchJobIdOrPrefix: string,
	body: BatchCancelRequest = {},
): Promise<{
	batchJobId: string;
	status: BatchJobStatus;
	batch: BatchJobSummary | null;
	fallbackToSync?: boolean;
	jobId?: string | null;
}> {
	if (
		(ctx.controllerEnabled || ctx.controller) &&
		!ctx.dbUrl.includes("mode=ro")
	) {
		const batchJobId = await resolveBatchJobId(ctx.client, batchJobIdOrPrefix);
		try {
			const cancelledViaCtl = await withApiController(ctx, async (ctl) => {
				if (typeof ctl.cancelBatch !== "function") return undefined;
				return ctl.cancelBatch(batchJobId, body);
			});
			if (cancelledViaCtl) {
				const rowRes = await ctx.client.execute({
					sql: `SELECT j.*, ${CAN_RETRY_BATCH_SELECT_EXPR} FROM batch_jobs j WHERE j.batch_job_id = ? LIMIT 1`,
					args: [cancelledViaCtl.batchJobId],
				});
				const batch =
					rowRes.rows.length > 0
						? mapBatchJobRow(
								rowRes.rows[0] as unknown as Row,
								ctx.config?.batch,
							)
						: null;
				return {
					batchJobId: cancelledViaCtl.batchJobId,
					status: (batch?.status ?? cancelledViaCtl.status) as BatchJobStatus,
					batch,
					...(cancelledViaCtl.fallbackToSync !== undefined
						? { fallbackToSync: cancelledViaCtl.fallbackToSync }
						: {}),
					...(cancelledViaCtl.jobId !== undefined
						? { jobId: cancelledViaCtl.jobId }
						: {}),
				};
			}
		} catch (err) {
			if (err instanceof ApiError) throw err;
			const msg = err instanceof Error ? err.message : String(err);
			if (msg.includes("not found")) throw new ApiError(404, msg);
			if (msg.includes("already in terminal status")) {
				throw new ApiError(409, msg);
			}
			throw err;
		}
	}
	const cancelled = await cancelBatchJobById({
		client: ctx.client,
		dbUrl: ctx.dbUrl,
		config: ctx.config,
		batchJobIdOrPrefix,
		fallbackToSync: body.fallbackToSync,
	});
	if (
		cancelled.fallbackToSync &&
		cancelled.pipelineRunId &&
		ctx.pipelines &&
		!ctx.dbUrl.includes("mode=ro")
	) {
		try {
			await syncBatchesViaApi(ctx, {
				pipelineRunId: cancelled.pipelineRunId,
				resumeWaitingPipelines: true,
			});
		} catch {
			// Best-effort inline sync when standalone controller is disabled;
			// cancellation and sync-quarantine are already durably committed in SQLite.
		}
	}
	return {
		batchJobId: cancelled.batchJobId,
		status: cancelled.status,
		batch: cancelled.batch,
		fallbackToSync: cancelled.fallbackToSync,
		jobId: null,
	};
}

export async function retryBatchJobById(options: {
	client: Client;
	dbUrl?: string;
	probeDir?: string;
	config?: AqvenConfig;
	pipelines?: ReadonlyMap<string, LoadedPipeline>;
	llmQueue?: NonNullable<Parameters<typeof createProbeRuntime>[0]>["llmQueue"];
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
			...(options.llmQueue ? { llmQueue: options.llmQueue } : {}),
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
			const retried = await withApiController(ctx, async (ctl) => {
				if (typeof ctl.retryBatch !== "function") return undefined;
				return ctl.retryBatch(batchJobId, body);
			});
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

async function readActivePipelineOrchestratorJobId(
	client: Client,
	pipelineRunId: string,
): Promise<string | null> {
	try {
		const tableRes = await client.execute(
			"SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'orchestrator_jobs' LIMIT 1",
		);
		if (tableRes.rows.length === 0) return null;
		const res = await client.execute({
			sql: `SELECT job_id FROM orchestrator_jobs
			      WHERE (pipeline_run_id = ? OR target_id = ?)
			        AND phase NOT IN ('succeeded', 'failed', 'cancelled')
			      ORDER BY (parent_job_id IS NULL) DESC, created_at DESC
			      LIMIT 1`,
			args: [pipelineRunId, pipelineRunId],
		});
		return res.rows[0]?.job_id ? String(res.rows[0].job_id) : null;
	} catch {
		return null;
	}
}

/**
 * Bulk campaign batch recovery (`POST /api/pipeline-runs/:id/batches/recover`):
 * - Reclaims orphaned `status = 'submitting'` (`external_batch_id IS NULL`) rows.
 * - Deduplicates unrecovered items by `(run_id, stage_id, request_hash)` across all
 *   stuck/failed/expired/cancelled waves so 13+ duplicate failed waves collapse into
 *   **at most 1** clean recovery wave per stage/transport/model bucket.
 * - Supports `"retry_batch"` (default) and `"fallback_sync"` (synchronous LlmQueue fallback).
 */
export async function recoverPipelineBatchesViaApi(
	ctx: ApiContext,
	pipelineRunIdOrPrefix: string,
	body: PipelineBatchRecoverRequest = {},
): Promise<PipelineBatchRecoverResult> {
	if (ctx.dbUrl.includes("mode=ro")) {
		throw new ApiError(
			409,
			"Recovering pipeline batches requires a writable PLATFORM_DB_URL",
		);
	}
	const mode = body.mode ?? "retry_batch";
	if (mode !== "retry_batch" && mode !== "fallback_sync") {
		throw new ApiError(400, 'mode must be "retry_batch" or "fallback_sync"');
	}
	const pipelineRunId = await resolveExistingPipelineRunId(
		ctx.client,
		pipelineRunIdOrPrefix,
	);
	if (!(await hasBatchTables(ctx.client))) {
		return {
			pipelineRunId,
			mode,
			recoveredSubmittingCount: 0,
			retriedBatchCount: 0,
			resubmittedBatchJobIds: [],
			jobId: await readActivePipelineOrchestratorJobId(
				ctx.client,
				pipelineRunId,
			),
		};
	}

	const includeStuckSubmitting = body.includeStuckSubmitting !== false;
	const now = new Date().toISOString();

	if (mode === "fallback_sync") {
		let recoveredSubmittingCount = 0;
		const writeClient = await createPlatformJournalWriteDb(ctx.dbUrl);
		try {
			const colsRes = await writeClient.execute(
				"PRAGMA table_info(batch_jobs)",
			);
			const cols = new Set(colsRes.rows.map((r) => String(r.name)));

			if (includeStuckSubmitting) {
				const stuckRes = await writeClient.execute({
					sql: `SELECT batch_job_id FROM batch_jobs
					      WHERE pipeline_run_id = ?
					        AND status = 'submitting'
					        AND (external_batch_id IS NULL OR external_batch_id = '')`,
					args: [pipelineRunId],
				});
				const stuckIds = stuckRes.rows.map((r) => String(r.batch_job_id));
				recoveredSubmittingCount = stuckIds.length;
				if (stuckIds.length > 0) {
					const ph = stuckIds.map(() => "?").join(", ");
					const clearLeaseCols = [
						cols.has("submit_claimed_at") ? "submit_claimed_at = NULL," : "",
						cols.has("next_submit_at") ? "next_submit_at = NULL," : "",
					]
						.filter(Boolean)
						.join(" ");
					const fallbackErr =
						"Recovered stuck submitting batch for synchronous fallback";
					await writeClient.batch(
						[
							{
								sql: `UPDATE batch_jobs
								      SET status = 'failed',
								          ${clearLeaseCols}
								          error = ?,
								          completed_at = COALESCE(completed_at, ?)
								      WHERE batch_job_id IN (${ph})`,
								args: [fallbackErr, now, ...stuckIds],
							},
							{
								sql: `UPDATE batch_job_items
								      SET status = 'failed',
								          error_message = ?,
								          completed_at = COALESCE(completed_at, ?)
								      WHERE batch_job_id IN (${ph})
								        AND status IN ('pending', 'submitted')`,
								args: [fallbackErr, now, ...stuckIds],
							},
						],
						"write",
					);
				}
			}
		} finally {
			writeClient.close();
		}

		const retryCandidatesRes = await ctx.client.execute({
			sql: `SELECT j.batch_job_id, ${CAN_RETRY_BATCH_SELECT_EXPR}
			      FROM batch_jobs j
			      WHERE j.pipeline_run_id = ?
			        AND j.status IN ('failed', 'expired', 'cancelled')
			      ORDER BY j.created_at ASC, j.wave_index ASC`,
			args: [pipelineRunId],
		});
		const retryableIds = retryCandidatesRes.rows
			.filter((r) => Number(r.can_retry) === 1)
			.map((r) => String(r.batch_job_id));

		let retriedBatchCount = 0;
		for (const bjobId of retryableIds) {
			const stillRetryableRes = await ctx.client.execute({
				sql: `SELECT ${CAN_RETRY_BATCH_SELECT_EXPR}
				      FROM batch_jobs j
				      WHERE j.batch_job_id = ?
				      LIMIT 1`,
				args: [bjobId],
			});
			if (Number(stillRetryableRes.rows[0]?.can_retry ?? 0) === 1) {
				await retryBatchViaApi(ctx, bjobId, {
					fallbackToSync: true,
					resumeWaitingPipelines: false,
				});
				retriedBatchCount += 1;
			} else {
				// Duplicate wave whose items were already quarantined by an earlier wave in this recovery pass
				const cleanWrite = await createPlatformJournalWriteDb(ctx.dbUrl);
				try {
					const colsRes = await cleanWrite.execute(
						"PRAGMA table_info(batch_jobs)",
					);
					const hasSupersededAt = colsRes.rows.some(
						(r) => String(r.name) === "superseded_at",
					);
					const stmts: InStatement[] = [
						{
							sql: `UPDATE batch_job_items
							      SET status = 'cancelled',
							          completed_at = COALESCE(completed_at, ?)
							      WHERE batch_job_id = ? AND status != 'completed'`,
							args: [now, bjobId],
						},
					];
					if (hasSupersededAt) {
						stmts.push({
							sql: "UPDATE batch_jobs SET superseded_at = COALESCE(superseded_at, ?) WHERE batch_job_id = ?",
							args: [now, bjobId],
						});
					}
					await cleanWrite.batch(stmts, "write");
				} finally {
					cleanWrite.close();
				}
				retriedBatchCount += 1;
			}
		}

		let scheduledJobId: string | null = null;
		if (recoveredSubmittingCount > 0 || retriedBatchCount > 0) {
			if (
				(ctx.controllerEnabled || ctx.controller) &&
				!ctx.dbUrl.includes("mode=ro")
			) {
				const submitted = await withApiController(ctx, async (ctl) => {
					if (typeof ctl.submitJob !== "function") return undefined;
					return ctl.submitJob({
						kind: "batch_sync",
						pipelineRunId,
						resumeWaitingPipelines: true,
						...(ctx.probeDir ? { probesDir: ctx.probeDir } : {}),
					});
				});
				if (submitted) {
					scheduledJobId = submitted.jobId;
				} else {
					await syncBatchesViaApi(ctx, {
						pipelineRunId,
						resumeWaitingPipelines: true,
					});
				}
			} else {
				await syncBatchesViaApi(ctx, {
					pipelineRunId,
					resumeWaitingPipelines: true,
				});
			}
		}

		return {
			pipelineRunId,
			mode,
			recoveredSubmittingCount,
			retriedBatchCount,
			resubmittedBatchJobIds: [],
			jobId:
				scheduledJobId ??
				(await readActivePipelineOrchestratorJobId(ctx.client, pipelineRunId)),
		};
	}

	// mode === "retry_batch" (default)
	let recoveredSubmittingCount = 0;
	let retriedBatchCount = 0;
	const resubmittedBatchJobIds: string[] = [];

	const writeClient = await createPlatformJournalWriteDb(ctx.dbUrl);
	try {
		const colsRes = await writeClient.execute("PRAGMA table_info(batch_jobs)");
		const cols = new Set(colsRes.rows.map((r) => String(r.name)));
		const hasSubmitClaimedAt = cols.has("submit_claimed_at");
		const hasNextSubmitAt = cols.has("next_submit_at");
		const hasSupersededAt = cols.has("superseded_at");

		// Snapshot already-settled stages & already-covered items (completed, quarantined, or in healthy open waves)
		const [settledStagesRes, coveredItemsRes, initialRetryableRes, maxWaveRes] =
			await Promise.all([
				writeClient.execute({
					sql: `SELECT run_id, stage_id
					      FROM pipeline_stage_results
					      WHERE pipeline_run_id = ?
					        AND status IN ('done', 'skipped')`,
					args: [pipelineRunId],
				}),
				writeClient.execute({
					sql: `SELECT i.run_id, i.stage_id, i.request_hash, i.model_requested, i.rowid AS item_rowid
					      FROM batch_job_items i
					      JOIN batch_jobs j ON j.batch_job_id = i.batch_job_id
					      WHERE i.pipeline_run_id = ?
					        AND (
					          i.status IN ('completed', 'quarantined')
					          OR (
					            i.status IN ('pending', 'submitted')
					            AND (
					              j.status IN ('collecting', 'validating', 'in_progress', 'finalizing')
					              OR (j.status = 'submitting' AND j.external_batch_id IS NOT NULL AND j.external_batch_id != '')
					            )
					            ${hasSupersededAt ? "AND j.superseded_at IS NULL" : ""}
					          )
					        )`,
					args: [pipelineRunId],
				}),
				writeClient.execute({
					sql: `SELECT j.*, ${CAN_RETRY_BATCH_SELECT_EXPR}
					      FROM batch_jobs j
					      WHERE j.pipeline_run_id = ?
					        AND j.status IN ('failed', 'expired', 'cancelled')
					      ORDER BY j.created_at DESC, j.wave_index DESC, j.rowid DESC`,
					args: [pipelineRunId],
				}),
				writeClient.execute({
					sql: "SELECT COALESCE(MAX(wave_index), 0) AS max_wave FROM batch_jobs WHERE pipeline_run_id = ?",
					args: [pipelineRunId],
				}),
			]);

		const settledStages = new Set<string>(
			settledStagesRes.rows.map(
				(r) => `${String(r.run_id)}::${String(r.stage_id)}`,
			),
		);
		const coveredRequestKeys = new Set<string>();
		const coveredModelMaxRowid = new Map<string, number>();
		for (const r of coveredItemsRes.rows) {
			const runId = String(r.run_id);
			const stageId = String(r.stage_id);
			const reqHash = String(r.request_hash);
			const modelReq = String(r.model_requested);
			const rowid = Number(r.item_rowid ?? 0);
			coveredRequestKeys.add(`${runId}::${stageId}::${reqHash}`);
			const modelKey = `${runId}::${stageId}::${modelReq}`;
			const prevMax = coveredModelMaxRowid.get(modelKey) ?? 0;
			if (rowid > prevMax) {
				coveredModelMaxRowid.set(modelKey, rowid);
			}
		}

		const isCovered = (item: {
			runId: string;
			stageId: string;
			requestHash: string;
			modelRequested: string;
			itemRowid: number;
		}): boolean => {
			if (settledStages.has(`${item.runId}::${item.stageId}`)) return true;
			if (
				coveredRequestKeys.has(
					`${item.runId}::${item.stageId}::${item.requestHash}`,
				)
			) {
				return true;
			}
			const maxRowid = coveredModelMaxRowid.get(
				`${item.runId}::${item.stageId}::${item.modelRequested}`,
			);
			return maxRowid !== undefined && maxRowid > item.itemRowid;
		};

		const initialRetryableJobs = (
			initialRetryableRes.rows as unknown as Row[]
		).filter((r) => Number(r.can_retry) === 1);
		retriedBatchCount = initialRetryableJobs.length;
		let nextWaveIndex = Number(maxWaveRes.rows[0]?.max_wave ?? 0) + 1;

		// 1. Reclaim orphaned `submitting` rows (`external_batch_id IS NULL`)
		if (includeStuckSubmitting) {
			const stuckJobs = (
				await writeClient.execute({
					sql: `SELECT * FROM batch_jobs
					      WHERE pipeline_run_id = ?
					        AND status = 'submitting'
					        AND (external_batch_id IS NULL OR external_batch_id = '')
					      ORDER BY created_at ASC, wave_index ASC`,
					args: [pipelineRunId],
				})
			).rows as unknown as Row[];

			for (const stuckJob of stuckJobs) {
				const bjobId = String(stuckJob.batch_job_id);
				recoveredSubmittingCount += 1;
				const itemRows = (
					await writeClient.execute({
						sql: `SELECT rowid AS item_rowid, custom_id, run_id, stage_id, request_hash, model_requested, status
						      FROM batch_job_items
						      WHERE batch_job_id = ?
						      ORDER BY rowid ASC`,
						args: [bjobId],
					})
				).rows;

				const uncoveredCustomIds: string[] = [];
				const duplicateCustomIds: string[] = [];
				for (const ir of itemRows) {
					if (String(ir.status) === "completed") continue;
					const runId = String(ir.run_id);
					const stageId = String(ir.stage_id);
					const requestHash = String(ir.request_hash);
					const modelRequested = String(ir.model_requested);
					const itemRowid = Number(ir.item_rowid ?? 0);
					const customId = String(ir.custom_id);

					if (
						isCovered({
							runId,
							stageId,
							requestHash,
							modelRequested,
							itemRowid,
						})
					) {
						duplicateCustomIds.push(customId);
					} else {
						uncoveredCustomIds.push(customId);
						coveredRequestKeys.add(`${runId}::${stageId}::${requestHash}`);
					}
				}

				const clearLeaseSet = [
					hasSubmitClaimedAt ? "submit_claimed_at = NULL," : "",
					hasNextSubmitAt ? "next_submit_at = NULL," : "",
				]
					.filter(Boolean)
					.join(" ");

				if (uncoveredCustomIds.length === 0) {
					await writeClient.batch(
						[
							{
								sql: `UPDATE batch_jobs
								      SET status = 'cancelled',
								          ${clearLeaseSet}
								          ${hasSupersededAt ? "superseded_at = COALESCE(superseded_at, ?)," : ""}
								          error = COALESCE(error, 'Superseded duplicate orphaned submitting wave during batch recovery'),
								          completed_at = COALESCE(completed_at, ?)
								      WHERE batch_job_id = ?`,
								args: hasSupersededAt ? [now, now, bjobId] : [now, bjobId],
							},
							{
								sql: `UPDATE batch_job_items
								      SET status = 'cancelled',
								          completed_at = COALESCE(completed_at, ?)
								      WHERE batch_job_id = ? AND status != 'completed'`,
								args: [now, bjobId],
							},
						],
						"write",
					);
				} else {
					const stmts: InStatement[] = [];
					if (duplicateCustomIds.length > 0) {
						const ph = duplicateCustomIds.map(() => "?").join(", ");
						stmts.push({
							sql: `UPDATE batch_job_items
							      SET status = 'cancelled',
							          completed_at = COALESCE(completed_at, ?)
							      WHERE batch_job_id = ? AND custom_id IN (${ph})`,
							args: [now, bjobId, ...duplicateCustomIds],
						});
					}
					const keepPh = uncoveredCustomIds.map(() => "?").join(", ");
					stmts.push({
						sql: `UPDATE batch_job_items
						      SET status = 'pending',
						          error_code = NULL,
						          error_message = NULL,
						          completed_at = NULL
						      WHERE batch_job_id = ? AND custom_id IN (${keepPh})`,
						args: [bjobId, ...uncoveredCustomIds],
					});

					const modelRequested = String(stuckJob.model_requested ?? "");
					const transportId = String(stuckJob.transport_id ?? "");
					const transport = resolveTransportById(
						transportId,
						ctx.config?.batch,
					);
					const nextPin =
						body.providerPin !== undefined
							? body.providerPin?.trim() || null
							: stuckJob.provider_pin != null &&
									String(stuckJob.provider_pin).length > 0
								? String(stuckJob.provider_pin)
								: null;
					const nextBatchModelId =
						body.providerPin !== undefined && transport?.resolveBatchModelId
							? transport.resolveBatchModelId(
									modelRequested,
									nextPin ?? undefined,
								)
							: String(stuckJob.batch_model_id ?? modelRequested);

					stmts.push({
						sql: `UPDATE batch_jobs
						      SET status = 'collecting',
						          provider_pin = ?,
						          batch_model_id = ?,
						          total_requests = ?,
						          ${clearLeaseSet}
						          ${hasSupersededAt ? "superseded_at = NULL," : ""}
						          error = NULL,
						          completed_at = NULL
						      WHERE batch_job_id = ?`,
						args: [
							nextPin,
							nextBatchModelId,
							uncoveredCustomIds.length,
							bjobId,
						],
					});
					await writeClient.batch(stmts, "write");
					resubmittedBatchJobIds.push(bjobId);
				}
			}
		}

		// 2. Deduplicate unrecovered items across all failed / expired / cancelled batches
		interface DedupRecoverItem {
			sourceBatchJobId: string;
			customId: string;
			runId: string;
			itemKey: string;
			stageId: string;
			requestHash: string;
			agentName: string | null;
			modelRequested: string;
			hasMedia: number;
		}
		interface DedupBucket {
			pipelineId: string;
			stageId: string;
			transportId: string;
			endpoint: string;
			modelRequested: string;
			latestBatchModelId: string;
			latestProviderPin: string | null;
			triedPins: Set<string>;
			items: DedupRecoverItem[];
		}

		const buckets = new Map<string, DedupBucket>();
		for (const failedJob of initialRetryableJobs) {
			const bjobId = String(failedJob.batch_job_id);
			const stageId = String(failedJob.stage_id ?? "");
			const transportId = String(failedJob.transport_id ?? "");
			const endpoint = String(failedJob.endpoint ?? "");
			const modelRequested = String(failedJob.model_requested ?? "");
			const bucketKey = `${stageId}||${transportId}||${endpoint}||${modelRequested}`;

			let bucket = buckets.get(bucketKey);
			if (!bucket) {
				bucket = {
					pipelineId: String(failedJob.pipeline_id ?? ""),
					stageId,
					transportId,
					endpoint,
					modelRequested,
					latestBatchModelId: String(
						failedJob.batch_model_id ?? modelRequested,
					),
					latestProviderPin:
						failedJob.provider_pin != null &&
						String(failedJob.provider_pin).length > 0
							? String(failedJob.provider_pin)
							: null,
					triedPins: new Set<string>(),
					items: [],
				};
				buckets.set(bucketKey, bucket);
			}
			if (
				failedJob.provider_pin != null &&
				String(failedJob.provider_pin).trim().length > 0
			) {
				bucket.triedPins.add(
					String(failedJob.provider_pin).trim().toLowerCase(),
				);
			}

			const itemRows = (
				await writeClient.execute({
					sql: `SELECT rowid AS item_rowid, custom_id, run_id, item_key, stage_id,
					             request_hash, agent_name, model_requested, has_media, status
					      FROM batch_job_items
					      WHERE batch_job_id = ?
					        AND status IN ('failed', 'cancelled')
					      ORDER BY rowid ASC`,
					args: [bjobId],
				})
			).rows;

			for (const ir of itemRows) {
				const runId = String(ir.run_id);
				const itemStageId = String(ir.stage_id);
				const requestHash = String(ir.request_hash);
				const itemModel = String(ir.model_requested);
				const itemRowid = Number(ir.item_rowid ?? 0);
				if (
					isCovered({
						runId,
						stageId: itemStageId,
						requestHash,
						modelRequested: itemModel,
						itemRowid,
					})
				) {
					continue;
				}
				coveredRequestKeys.add(`${runId}::${itemStageId}::${requestHash}`);
				bucket.items.push({
					sourceBatchJobId: bjobId,
					customId: String(ir.custom_id),
					runId,
					itemKey: String(ir.item_key),
					stageId: itemStageId,
					requestHash,
					agentName: ir.agent_name != null ? String(ir.agent_name) : null,
					modelRequested: itemModel,
					hasMedia: Number(ir.has_media ?? 0) > 0 ? 1 : 0,
				});
			}
		}

		// Persist 1 clean `'collecting'` wave per non-empty deduplicated bucket
		for (const bucket of buckets.values()) {
			if (bucket.items.length === 0) continue;

			const transport = resolveTransportById(
				bucket.transportId,
				ctx.config?.batch,
			);
			if (!transport && !ctx.controller && !ctx.controllerEnabled) {
				throw new ApiError(
					400,
					`Batch transport "${bucket.transportId}" is not configured in aqven.config.ts`,
				);
			}

			let nextPin: string | undefined;
			if (body.providerPin !== undefined) {
				const trimmed = body.providerPin?.trim() ?? "";
				nextPin = trimmed.length > 0 ? trimmed : undefined;
			} else {
				const candidates = candidateProvidersForModel(
					ctx.config?.batch,
					bucket.modelRequested,
				);
				if (candidates.length > 0) {
					nextPin =
						candidates.find((c) => !bucket.triedPins.has(c.toLowerCase())) ??
						candidates[0];
				} else {
					nextPin = bucket.latestProviderPin ?? undefined;
				}
			}

			const batchModelId = transport?.resolveBatchModelId
				? transport.resolveBatchModelId(bucket.modelRequested, nextPin)
				: (nextPin ?? null) === bucket.latestProviderPin
					? bucket.latestBatchModelId
					: bucket.modelRequested;

			// Load request bodies sliced by sourceBatchJobId
			const customIdsBySource = new Map<string, string[]>();
			for (const item of bucket.items) {
				const list = customIdsBySource.get(item.sourceBatchJobId) ?? [];
				list.push(item.customId);
				customIdsBySource.set(item.sourceBatchJobId, list);
			}
			const bodiesBySourceAndCid = new Map<
				string,
				{ rawJson: string; payloadBytes: number }
			>();
			for (const [srcJobId, cids] of customIdsBySource) {
				const loadedMap = await loadBatchRequestBodiesInSlices(
					writeClient,
					srcJobId,
					cids,
				);
				for (const [cid, entry] of loadedMap) {
					const rawJson = stableStringify(entry.body);
					bodiesBySourceAndCid.set(`${srcJobId}::${cid}`, {
						rawJson,
						payloadBytes: entry.payloadBytes,
					});
				}
			}

			const sortedItems = [...bucket.items].sort(
				(a, b) =>
					a.itemKey.localeCompare(b.itemKey) ||
					a.requestHash.localeCompare(b.requestHash),
			);
			const preparedRows = sortedItems
				.map((item, idx) => {
					const loaded = bodiesBySourceAndCid.get(
						`${item.sourceBatchJobId}::${item.customId}`,
					);
					if (!loaded) return null;
					return {
						customId: `req_${idx}_${item.requestHash.slice(0, 12)}`,
						item,
						rawJson: loaded.rawJson,
						payloadBytes: loaded.payloadBytes,
					};
				})
				.filter(
					(
						entry,
					): entry is {
						customId: string;
						item: DedupRecoverItem;
						rawJson: string;
						payloadBytes: number;
					} => entry !== null,
				);

			if (preparedRows.length === 0) continue;

			const cfgMaxReq =
				ctx.config?.batch?.maxRequestsPerBatch ?? Number.POSITIVE_INFINITY;
			const trMaxReq =
				transport?.capabilities.maxRequestsPerBatch ?? Number.POSITIVE_INFINITY;
			const maxRequestsPerChunk = Math.max(1, Math.min(cfgMaxReq, trMaxReq));

			const cfgMaxBytes =
				ctx.config?.batch?.maxBytesPerBatch ?? Number.POSITIVE_INFINITY;
			const trMaxBytes =
				transport?.capabilities.maxBytesPerBatch ?? Number.POSITIVE_INFINITY;
			const maxBytesPerChunk = Math.max(1, Math.min(cfgMaxBytes, trMaxBytes));

			const maxMediaPerChunk = Math.max(
				1,
				ctx.config?.batch?.maxMediaItemsPerBatch ??
					transport?.capabilities.maxMediaItemsPerBatch ??
					300,
			);

			const chunks: Array<typeof preparedRows> = [];
			let curChunk: typeof preparedRows = [];
			let curBytes = 0;
			let curMedia = 0;
			for (const row of preparedRows) {
				const exceedReq = curChunk.length + 1 > maxRequestsPerChunk;
				const exceedBytes =
					curChunk.length > 0 && curBytes + row.payloadBytes > maxBytesPerChunk;
				const exceedMedia =
					curChunk.length > 0 &&
					row.item.hasMedia > 0 &&
					curMedia + row.item.hasMedia > maxMediaPerChunk;
				if (curChunk.length > 0 && (exceedReq || exceedBytes || exceedMedia)) {
					chunks.push(curChunk);
					curChunk = [];
					curBytes = 0;
					curMedia = 0;
				}
				curChunk.push(row);
				curBytes += row.payloadBytes;
				curMedia += row.item.hasMedia;
			}
			if (curChunk.length > 0) {
				chunks.push(curChunk);
			}

			for (const chunkRows of chunks) {
				const newBatchJobId = `bjob_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
				const waveIdx = nextWaveIndex++;
				const totalMedia = chunkRows.reduce(
					(sum, r) => sum + r.item.hasMedia,
					0,
				);
				const totalBytes = chunkRows.reduce(
					(sum, r) => sum + r.payloadBytes,
					0,
				);
				const chunkCreatedAt = new Date(
					Date.parse(now) + resubmittedBatchJobIds.length,
				).toISOString();

				// Insert header in 'submitting' staging hold with future claimed_at while slicing items, then flip to 'collecting'
				for (let offset = 0; offset < chunkRows.length; offset += 64) {
					const slice = chunkRows.slice(offset, offset + 64);
					const stmts: InStatement[] = [];
					if (offset === 0) {
						stmts.push({
							sql: `INSERT INTO batch_jobs (
							        batch_job_id, pipeline_run_id, pipeline_id, stage_id, wave_index,
							        transport_id, endpoint, model_requested, batch_model_id, provider_pin,
							        status, total_requests, completed_requests, failed_requests,
							        media_items_count, payload_bytes, created_at
							      )
							      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'collecting', ?, 0, 0, ?, ?, ?)`,
							args: [
								newBatchJobId,
								pipelineRunId,
								bucket.pipelineId,
								bucket.stageId,
								waveIdx,
								bucket.transportId,
								bucket.endpoint,
								bucket.modelRequested,
								batchModelId,
								nextPin ?? null,
								chunkRows.length,
								totalMedia,
								totalBytes,
								chunkCreatedAt,
							],
						});
					}
					for (const row of slice) {
						stmts.push({
							sql: `INSERT INTO batch_job_items (
							        batch_job_id, custom_id, pipeline_run_id, run_id, item_key,
							        stage_id, request_hash, agent_name, model_requested, has_media,
							        status, request_json, created_at
							      )
							      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
							args: [
								newBatchJobId,
								row.customId,
								pipelineRunId,
								row.item.runId,
								row.item.itemKey,
								row.item.stageId,
								row.item.requestHash,
								row.item.agentName,
								row.item.modelRequested,
								row.item.hasMedia,
								row.rawJson,
								chunkCreatedAt,
							],
						});
					}
					await writeClient.batch(stmts, "write");
				}
				resubmittedBatchJobIds.push(newBatchJobId);
			}
		}

		// Cancel & supersede all consolidated failed/expired/cancelled waves
		if (initialRetryableJobs.length > 0) {
			const oldIds = initialRetryableJobs.map((r) => String(r.batch_job_id));
			const ph = oldIds.map(() => "?").join(", ");
			const stmts: InStatement[] = [
				{
					sql: `UPDATE batch_job_items
					      SET status = 'cancelled',
					          completed_at = COALESCE(completed_at, ?)
					      WHERE batch_job_id IN (${ph})
					        AND status != 'completed'`,
					args: [now, ...oldIds],
				},
			];
			if (hasSupersededAt) {
				stmts.push({
					sql: `UPDATE batch_jobs
					      SET superseded_at = COALESCE(superseded_at, ?)
					      WHERE batch_job_id IN (${ph})`,
					args: [now, ...oldIds],
				});
			}
			await writeClient.batch(stmts, "write");
		}

		if (resubmittedBatchJobIds.length > 0) {
			await writeClient.execute({
				sql: `UPDATE pipeline_runs
				      SET status = 'waiting_batch',
				          finished_at = NULL
				      WHERE pipeline_run_id = ?
				        AND status IN ('waiting_batch', 'error', 'aborted', 'running')`,
				args: [pipelineRunId],
			});
		}
	} finally {
		writeClient.close();
	}

	if (
		resubmittedBatchJobIds.length > 0 ||
		recoveredSubmittingCount > 0 ||
		retriedBatchCount > 0
	) {
		await syncBatchesViaApi(ctx, {
			pipelineRunId,
			resumeWaitingPipelines: true,
		});
	}

	return {
		pipelineRunId,
		mode,
		recoveredSubmittingCount,
		retriedBatchCount,
		resubmittedBatchJobIds,
		jobId: await readActivePipelineOrchestratorJobId(ctx.client, pipelineRunId),
	};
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
