/**
 * Shared SQLite batch-item request loader and `maxConcurrentBatches` `'collecting'`
 * admission queue drainer (`admitQueuedBatchJobs`).
 */
import { contentHash } from "@aqven/core";
import type { Client, Row } from "@libsql/client";
import {
	type PreparedPersistedBatchItem,
	readCurrentControllerLeaseEpoch,
	submitPersistedBatchJob,
} from "./collector";
import {
	resolveEffectiveMaxConcurrentBatches,
	resolveTransportById,
} from "./router";
import type {
	AqvenBatchConfig,
	BatchChatRequestBody,
	BatchEndpointKind,
	BatchTransport,
	FlushedBatchJobRecord,
	PendingBatchWaveRequest,
} from "./types";

const ORPHANED_SUBMITTING_TTL_MS = 180_000;
const DEFAULT_MAX_SUBMIT_ATTEMPTS = 8;

function nowIso(nowMs = Date.now()): string {
	return new Date(nowMs).toISOString();
}

export async function loadBatchRequestBodiesInSlices(
	client: Client,
	batchJobId: string,
	customIds: readonly string[],
	sliceSize = 16,
): Promise<
	Map<
		string,
		{ body: BatchChatRequestBody; requestJson: string; payloadBytes: number }
	>
> {
	const out = new Map<
		string,
		{ body: BatchChatRequestBody; requestJson: string; payloadBytes: number }
	>();
	for (let offset = 0; offset < customIds.length; offset += sliceSize) {
		const slice = customIds.slice(offset, offset + sliceSize);
		if (slice.length === 0) continue;
		const placeholders = slice.map(() => "?").join(", ");
		const res = await client.execute({
			sql: `SELECT custom_id, request_json
			      FROM batch_job_items
			      WHERE batch_job_id = ? AND custom_id IN (${placeholders})`,
			args: [batchJobId, ...slice],
		});
		for (const row of res.rows) {
			const cid = String(row.custom_id);
			const rawJson = String(row.request_json ?? "{}");
			out.set(cid, {
				body: JSON.parse(rawJson) as BatchChatRequestBody,
				requestJson: rawJson,
				payloadBytes: Buffer.byteLength(rawJson, "utf8") + 128,
			});
		}
	}
	return out;
}

/**
 * Reconstruct `PendingBatchWaveRequest[]` from persisted `batch_job_items` rows
 * for poison-pill `N - 1` resubmit, provider failover, or manual retry.
 */
export async function buildPendingChunkFromStoredItems(
	client: Client,
	args: {
		batchJobId: string;
		pipelineId: string;
		endpoint: BatchEndpointKind;
		transport: BatchTransport;
		batchModelId: string;
		providerPin?: string;
		itemRows: readonly Row[];
		recomputeRequestHashForModel?: string;
	},
): Promise<PendingBatchWaveRequest[]> {
	const bodies = await loadBatchRequestBodiesInSlices(
		client,
		args.batchJobId,
		args.itemRows.map((r) => String(r.custom_id)),
	);
	const chunk: PendingBatchWaveRequest[] = [];
	for (const r of args.itemRows) {
		const loadedReq = bodies.get(String(r.custom_id));
		if (!loadedReq) continue;
		const modelRequested =
			args.recomputeRequestHashForModel ?? String(r.model_requested);
		const requestHash = args.recomputeRequestHashForModel
			? contentHash({ modelRequested, body: loadedReq.body })
			: String(r.request_hash);
		chunk.push({
			pipelineRunId: String(r.pipeline_run_id),
			pipelineId: args.pipelineId,
			runId: String(r.run_id),
			itemKey: String(r.item_key),
			stageId: String(r.stage_id),
			...(r.agent_name ? { agentName: String(r.agent_name) } : {}),
			modelRequested,
			batchModelId: args.batchModelId,
			...(args.providerPin ? { providerPin: args.providerPin } : {}),
			transport: args.transport,
			endpoint: args.endpoint,
			requestHash,
			body: loadedReq.body,
			requestJson: loadedReq.requestJson,
			mediaCount: Number(r.has_media ?? 0) > 0 ? 1 : 0,
			payloadBytes: loadedReq.payloadBytes,
		});
	}
	return chunk;
}

export interface AdmitQueuedBatchJobsOptions {
	client: Client;
	batchConfig?: AqvenBatchConfig;
	transportOverride?: BatchTransport;
	pipelineRunId?: string;
	batchJobId?: string;
	nowMs?: number;
	signal?: AbortSignal;
}

async function reclaimOrphanedSubmittingBatchJobs(
	client: Client,
	options: { nowMs: number; maxSubmitAttempts: number },
): Promise<void> {
	const { nowMs, maxSubmitAttempts } = options;
	const currentIso = nowIso(nowMs);
	const rows = (
		await client.execute(
			`SELECT batch_job_id, external_batch_id, submit_claimed_at, created_at,
			        COALESCE(submit_attempts, 0) AS submit_attempts
			 FROM batch_jobs
			 WHERE status = 'submitting' AND superseded_at IS NULL`,
		)
	).rows;

	for (const row of rows) {
		const batchJobId = String(row.batch_job_id ?? "");
		if (!batchJobId) continue;

		const extId =
			row.external_batch_id != null ? String(row.external_batch_id).trim() : "";
		if (extId.length > 0) {
			const recovered = await client.execute({
				sql: `UPDATE batch_jobs
				      SET status = 'validating',
				          submit_claimed_at = NULL,
				          submitted_at = COALESCE(submitted_at, ?)
				      WHERE batch_job_id = ?
				        AND status = 'submitting'
				        AND external_batch_id IS NOT NULL`,
				args: [currentIso, batchJobId],
			});
			if (Number(recovered.rowsAffected ?? 0) === 1) {
				await client.execute({
					sql: "UPDATE batch_job_items SET status = 'submitted' WHERE batch_job_id = ? AND status = 'pending'",
					args: [batchJobId],
				});
			}
			continue;
		}

		const claimedRaw =
			row.submit_claimed_at != null ? String(row.submit_claimed_at) : null;
		const fallbackRaw = row.created_at != null ? String(row.created_at) : "";
		const refMs = Date.parse(claimedRaw ?? fallbackRaw);
		const isOrphaned =
			claimedRaw === null ||
			!Number.isFinite(refMs) ||
			nowMs - refMs > ORPHANED_SUBMITTING_TTL_MS;
		if (!isOrphaned) continue;

		const attempts = Number(row.submit_attempts ?? 0);
		if (attempts >= maxSubmitAttempts) {
			const errMsg = `Orphaned submitting batch job exceeded maxSubmitAttempts (${attempts}/${maxSubmitAttempts})`;
			const failedRes = await client.execute({
				sql: `UPDATE batch_jobs
				      SET status = 'failed',
				          submit_claimed_at = NULL,
				          error = COALESCE(error, ?),
				          completed_at = ?
				      WHERE batch_job_id = ?
				        AND status = 'submitting'
				        AND external_batch_id IS NULL`,
				args: [errMsg, currentIso, batchJobId],
			});
			if (Number(failedRes.rowsAffected ?? 0) === 1) {
				await client.execute({
					sql: `UPDATE batch_job_items
					      SET status = 'failed',
					          error_code = COALESCE(error_code, 'submit_exhausted'),
					          error_message = COALESCE(error_message, ?),
					          completed_at = ?
					      WHERE batch_job_id = ? AND status IN ('pending', 'submitted')`,
					args: [errMsg, currentIso, batchJobId],
				});
			}
		} else {
			await client.execute({
				sql: `UPDATE batch_jobs
				      SET status = 'collecting',
				          submit_claimed_at = NULL
				      WHERE batch_job_id = ?
				        AND status = 'submitting'
				        AND external_batch_id IS NULL`,
				args: [batchJobId],
			});
		}
	}
}

/**
 * Reclaim orphaned `'submitting'` rows and flush queued `'collecting'` batch jobs
 * up to `maxConcurrentBatches` active remote slots in FIFO creation order.
 */
export async function admitQueuedBatchJobs(
	options: AdmitQueuedBatchJobsOptions,
): Promise<FlushedBatchJobRecord[]> {
	const { client, batchConfig, transportOverride, signal } = options;
	const nowMs = options.nowMs ?? Date.now();
	const currentIso = nowIso(nowMs);
	const maxConcurrent = resolveEffectiveMaxConcurrentBatches(batchConfig);
	const maxSubmitAttempts = Math.max(
		1,
		Math.floor(batchConfig?.maxSubmitAttempts ?? DEFAULT_MAX_SUBMIT_ATTEMPTS),
	);

	await reclaimOrphanedSubmittingBatchJobs(client, {
		nowMs,
		maxSubmitAttempts,
	});

	const activeRes = await client.execute(
		`SELECT COUNT(*) AS n FROM batch_jobs
		 WHERE superseded_at IS NULL
		   AND status IN ('submitting', 'validating', 'in_progress', 'finalizing')`,
	);
	const availableSlots = Math.max(
		0,
		maxConcurrent - Number(activeRes.rows[0]?.n ?? 0),
	);
	if (availableSlots === 0) return [];

	const clauses = [
		"status = 'collecting'",
		"superseded_at IS NULL",
		"(next_submit_at IS NULL OR next_submit_at <= ?)",
	];
	const args: Array<string | number> = [currentIso];
	if (options.pipelineRunId && options.batchJobId) {
		const prPrefix = options.pipelineRunId.trim();
		clauses.push(
			"(pipeline_run_id = ? OR substr(pipeline_run_id, 1, length(?)) = ?)",
		);
		args.push(prPrefix, prPrefix, prPrefix);
	}
	if (options.batchJobId) {
		const bjPrefix = options.batchJobId.trim();
		clauses.push(
			"(batch_job_id = ? OR substr(batch_job_id, 1, length(?)) = ?)",
		);
		args.push(bjPrefix, bjPrefix, bjPrefix);
	} else if (options.pipelineRunId) {
		const prPrefix = options.pipelineRunId.trim();
		clauses.push(
			"(pipeline_run_id = ? OR substr(pipeline_run_id, 1, length(?)) = ?)",
		);
		args.push(prPrefix, prPrefix, prPrefix);
	}
	args.push(availableSlots);

	const queuedRows = (
		await client.execute({
			sql: `SELECT batch_job_id, pipeline_run_id, pipeline_id, stage_id, wave_index,
			             transport_id, endpoint, model_requested, batch_model_id, provider_pin,
			             idempotency_key, COALESCE(submit_attempts, 0) AS submit_attempts
			      FROM batch_jobs
			      WHERE ${clauses.join(" AND ")}
			      ORDER BY created_at ASC, rowid ASC
			      LIMIT ?`,
			args,
		})
	).rows;

	if (queuedRows.length === 0) return [];
	const leaseEpoch = await readCurrentControllerLeaseEpoch(client);

	const admitted: FlushedBatchJobRecord[] = [];
	for (const jobRow of queuedRows) {
		const batchJobId = String(jobRow.batch_job_id);
		const transport = resolveTransportById(
			String(jobRow.transport_id),
			batchConfig,
			transportOverride,
		);
		if (!transport) continue;

		const claimedIso = nowIso();
		const claimRes = await client.execute({
			sql: `UPDATE batch_jobs
			      SET status = 'submitting',
			          submit_claimed_at = ?,
			          submit_lease_epoch = COALESCE(?, submit_lease_epoch),
			          submit_attempts = COALESCE(submit_attempts, 0) + 1
			      WHERE batch_job_id = ?
			        AND status = 'collecting'
			        AND superseded_at IS NULL`,
			args: [claimedIso, leaseEpoch, batchJobId],
		});
		if (Number(claimRes.rowsAffected ?? 0) === 0) continue;

		const nextAttemptCount = Number(jobRow.submit_attempts ?? 0) + 1;

		const itemRows = (
			await client.execute({
				sql: `SELECT custom_id, pipeline_run_id, run_id, item_key, stage_id,
				             request_hash, agent_name, model_requested, has_media
				      FROM batch_job_items
				      WHERE batch_job_id = ? AND status = 'pending'
				      ORDER BY rowid`,
				args: [batchJobId],
			})
		).rows;

		if (itemRows.length === 0) {
			await client.execute({
				sql: "UPDATE batch_jobs SET status = 'cancelled', submit_claimed_at = NULL, completed_at = ? WHERE batch_job_id = ?",
				args: [nowIso(), batchJobId],
			});
			continue;
		}

		const batchModelId = String(jobRow.batch_model_id);
		const providerPin = jobRow.provider_pin
			? String(jobRow.provider_pin)
			: undefined;
		const idempotencyKey = jobRow.idempotency_key
			? String(jobRow.idempotency_key)
			: undefined;
		const endpoint = String(jobRow.endpoint) as BatchEndpointKind;
		const chunk = await buildPendingChunkFromStoredItems(client, {
			batchJobId,
			pipelineId: String(jobRow.pipeline_id),
			endpoint,
			transport,
			batchModelId,
			providerPin,
			itemRows,
		});
		const preparedItems: PreparedPersistedBatchItem[] = chunk.map(
			(entry, idx) => ({
				customId: String(itemRows[idx]?.custom_id ?? `req_${idx}`),
				entry,
				requestJson: entry.requestJson,
			}),
		);

		try {
			const result = await submitPersistedBatchJob(client, {
				batchJobId,
				pipelineRunId: String(jobRow.pipeline_run_id),
				stageId: String(jobRow.stage_id),
				waveIndex: Number(jobRow.wave_index ?? 1),
				endpoint,
				batchModelId,
				...(providerPin ? { providerPin } : {}),
				...(idempotencyKey ? { idempotencyKey } : {}),
				submitAttempts: nextAttemptCount,
				transport,
				batchConfig: batchConfig ?? {},
				preparedItems,
				...(signal ? { signal } : {}),
			});
			if (result.status !== "collecting") {
				admitted.push(result);
			}
		} catch (err) {
			if (signal?.aborted) throw err;
			// `submitPersistedBatchJob` already marked this deterministic/exhausted job `'failed'`;
			// isolate the failure so remaining queued `'collecting'` batches still get admitted.
		}
	}

	return admitted;
}
