/**
 * Shared SQLite batch-item request loader and `maxConcurrentBatches` `'collecting'`
 * admission queue drainer (`admitQueuedBatchJobs`).
 */
import { contentHash } from "@aqven/core";
import type { Client, Row } from "@libsql/client";
import {
	type PreparedPersistedBatchItem,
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

function nowIso(): string {
	return new Date().toISOString();
}

export async function loadBatchRequestBodiesInSlices(
	client: Client,
	batchJobId: string,
	customIds: readonly string[],
	sliceSize = 16,
): Promise<Map<string, { body: BatchChatRequestBody; payloadBytes: number }>> {
	const out = new Map<
		string,
		{ body: BatchChatRequestBody; payloadBytes: number }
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
	signal?: AbortSignal;
}

/**
 * Flush queued `'collecting'` batch jobs up to `maxConcurrentBatches` active
 * remote slots in FIFO creation order.
 */
export async function admitQueuedBatchJobs(
	options: AdmitQueuedBatchJobsOptions,
): Promise<FlushedBatchJobRecord[]> {
	const { client, batchConfig, transportOverride, signal } = options;
	const maxConcurrent = resolveEffectiveMaxConcurrentBatches(batchConfig);

	const activeRes = await client.execute(
		"SELECT COUNT(*) AS n FROM batch_jobs WHERE status IN ('submitting', 'validating', 'in_progress', 'finalizing')",
	);
	const availableSlots = Math.max(
		0,
		maxConcurrent - Number(activeRes.rows[0]?.n ?? 0),
	);
	if (availableSlots === 0) return [];

	const clauses = ["status = 'collecting'"];
	const args: Array<string | number> = [];
	if (options.pipelineRunId) {
		clauses.push("(pipeline_run_id = ? OR pipeline_run_id LIKE ?)");
		args.push(options.pipelineRunId, `${options.pipelineRunId}%`);
	}
	if (options.batchJobId) {
		clauses.push("(batch_job_id = ? OR batch_job_id LIKE ?)");
		args.push(options.batchJobId, `${options.batchJobId}%`);
	}
	args.push(availableSlots);

	const queuedRows = (
		await client.execute({
			sql: `SELECT batch_job_id, pipeline_run_id, pipeline_id, stage_id, wave_index,
			             transport_id, endpoint, model_requested, batch_model_id, provider_pin
			      FROM batch_jobs
			      WHERE ${clauses.join(" AND ")}
			      ORDER BY created_at ASC, rowid ASC
			      LIMIT ?`,
			args,
		})
	).rows;

	const admitted: FlushedBatchJobRecord[] = [];
	for (const jobRow of queuedRows) {
		const batchJobId = String(jobRow.batch_job_id);
		const transport = resolveTransportById(
			String(jobRow.transport_id),
			batchConfig,
			transportOverride,
		);
		if (!transport) continue;

		const claimRes = await client.execute({
			sql: "UPDATE batch_jobs SET status = 'submitting' WHERE batch_job_id = ? AND status = 'collecting'",
			args: [batchJobId],
		});
		if (Number(claimRes.rowsAffected ?? 0) === 0) continue;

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
				sql: "UPDATE batch_jobs SET status = 'cancelled', completed_at = ? WHERE batch_job_id = ?",
				args: [nowIso(), batchJobId],
			});
			continue;
		}

		const batchModelId = String(jobRow.batch_model_id);
		const providerPin = jobRow.provider_pin
			? String(jobRow.provider_pin)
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
			}),
		);

		admitted.push(
			await submitPersistedBatchJob(client, {
				batchJobId,
				pipelineRunId: String(jobRow.pipeline_run_id),
				stageId: String(jobRow.stage_id),
				waveIndex: Number(jobRow.wave_index ?? 1),
				endpoint,
				batchModelId,
				...(providerPin ? { providerPin } : {}),
				transport,
				batchConfig: batchConfig ?? {},
				preparedItems,
				...(signal ? { signal } : {}),
			}),
		);
	}

	return admitted;
}
