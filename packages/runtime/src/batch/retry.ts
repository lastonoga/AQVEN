/**
 * Unrecovered failed batch detection and manual/operator batch retry
 * (resubmit to another batch provider pin or quarantine to real-time sync queue).
 */
import type { Client } from "@libsql/client";
import { BatchExecutionError } from "../errors";
import {
	type UnrecoveredFailedBatchItemsFilter,
	hasUnrecoveredFailedBatchItems,
} from "../repositories/batch-repository";
import { buildPendingChunkFromStoredItems } from "./admission";
import { persistAndSubmitBatchChunk } from "./collector";
import { candidateProvidersForModel, resolveTransportById } from "./router";
import type {
	AqvenBatchConfig,
	BatchEndpointKind,
	BatchTransport,
} from "./types";

export {
	hasUnrecoveredFailedBatchItems,
	type UnrecoveredFailedBatchItemsFilter,
};

function nowIso(): string {
	return new Date().toISOString();
}

export interface RetryFailedBatchJobOptions {
	batchJobId: string;
	/** Explicit new upstream provider pin (`null` or `""` clears pin for auto-routing; `undefined` picks next untried configured candidate). */
	providerPin?: string | null;
	transportId?: string;
	/** Quarantine items of this failed batch onto the real-time sync LlmQueue instead of submitting another remote batch. */
	fallbackToSync?: boolean;
	batchConfig?: AqvenBatchConfig;
	transportOverride?: BatchTransport;
	signal?: AbortSignal;
}

export interface RetryFailedBatchJobOutcome {
	originalBatchJobId: string;
	pipelineRunId: string;
	stageId: string;
	mode: "resubmitted_batch" | "fallback_sync";
	newBatchJobId: string | null;
	providerPin: string | null;
}

export async function retryFailedBatchJob(
	client: Client,
	options: RetryFailedBatchJobOptions,
): Promise<RetryFailedBatchJobOutcome> {
	const jobRes = await client.execute({
		sql: "SELECT * FROM batch_jobs WHERE batch_job_id = ? LIMIT 1",
		args: [options.batchJobId],
	});
	const jobRow = jobRes.rows[0];
	if (!jobRow) {
		throw new BatchExecutionError(
			`Batch job "${options.batchJobId}" not found`,
		);
	}
	const currentStatus = String(jobRow.status);
	if (
		currentStatus !== "failed" &&
		currentStatus !== "expired" &&
		currentStatus !== "cancelled"
	) {
		throw new BatchExecutionError(
			`Batch job "${options.batchJobId}" is in status "${currentStatus}" — only failed, expired, or cancelled batches can be retried`,
		);
	}

	const itemRows = (
		await client.execute({
			sql: `SELECT custom_id, pipeline_run_id, run_id, item_key, stage_id,
			             request_hash, agent_name, model_requested, has_media, status
			      FROM batch_job_items
			      WHERE batch_job_id = ?
			      ORDER BY rowid`,
			args: [options.batchJobId],
		})
	).rows;

	if (itemRows.length === 0) {
		throw new BatchExecutionError(
			`Batch job "${options.batchJobId}" has no saved batch_job_items to retry`,
		);
	}

	const pipelineRunId = String(jobRow.pipeline_run_id);
	const stageId = String(jobRow.stage_id);
	const modelRequested = String(jobRow.model_requested ?? "");
	const now = nowIso();

	if (options.fallbackToSync) {
		await client.batch(
			[
				{
					sql: `UPDATE batch_job_items
					      SET status = 'quarantined',
					          error_code = 'manual_sync_fallback',
					          error_message = 'Operator switched failed batch wave to real-time sync queue',
					          completed_at = ?
					      WHERE batch_job_id = ? AND status != 'completed'`,
					args: [now, options.batchJobId],
				},
				{
					sql: `UPDATE pipeline_runs
					      SET status = 'waiting_batch'
					      WHERE pipeline_run_id = ? AND status IN ('waiting_batch', 'error', 'aborted')`,
					args: [pipelineRunId],
				},
			],
			"write",
		);
		return {
			originalBatchJobId: options.batchJobId,
			pipelineRunId,
			stageId,
			mode: "fallback_sync",
			newBatchJobId: null,
			providerPin: null,
		};
	}

	const targetTransportId =
		options.transportId ?? String(jobRow.transport_id ?? "");
	const transport = resolveTransportById(
		targetTransportId,
		options.batchConfig,
		options.transportOverride,
	);
	if (!transport) {
		throw new BatchExecutionError(
			`Batch transport "${targetTransportId}" is not configured in aqven.config.ts`,
		);
	}

	let nextPin: string | undefined;
	if (options.providerPin !== undefined) {
		const trimmed = options.providerPin?.trim() ?? "";
		nextPin = trimmed.length > 0 ? trimmed : undefined;
	} else {
		const candidates = candidateProvidersForModel(
			options.batchConfig,
			modelRequested,
		);
		const oldPin = jobRow.provider_pin
			? String(jobRow.provider_pin).trim().toLowerCase()
			: "";
		nextPin =
			candidates.find((c) => c.toLowerCase() !== oldPin) ?? candidates[0];
	}

	const batchModelId = transport.resolveBatchModelId
		? transport.resolveBatchModelId(modelRequested, nextPin)
		: modelRequested;
	const pendingRows = itemRows.filter((r) => String(r.status) !== "completed");
	const rowsToSubmit = pendingRows.length > 0 ? pendingRows : itemRows;

	const chunk = await buildPendingChunkFromStoredItems(client, {
		batchJobId: options.batchJobId,
		pipelineId: String(jobRow.pipeline_id),
		endpoint: String(jobRow.endpoint) as BatchEndpointKind,
		transport,
		batchModelId,
		providerPin: nextPin,
		itemRows: rowsToSubmit,
		recomputeRequestHashForModel: modelRequested,
	});

	await client.batch(
		[
			{
				sql: `UPDATE batch_job_items
				      SET status = 'cancelled', completed_at = COALESCE(completed_at, ?)
				      WHERE batch_job_id = ? AND status != 'completed'`,
				args: [now, options.batchJobId],
			},
			{
				sql: `UPDATE pipeline_runs
				      SET status = 'waiting_batch', finished_at = NULL
				      WHERE pipeline_run_id = ? AND status IN ('waiting_batch', 'error', 'aborted', 'running')`,
				args: [pipelineRunId],
			},
		],
		"write",
	);

	const submitted = await persistAndSubmitBatchChunk(client, {
		chunk,
		transport,
		batchConfig: options.batchConfig ?? {},
		waveIndex: Number(jobRow.wave_index ?? 1),
		signal: options.signal,
	});

	return {
		originalBatchJobId: options.batchJobId,
		pipelineRunId,
		stageId,
		mode: "resubmitted_batch",
		newBatchJobId: submitted.batchJobId,
		providerPin: nextPin ?? null,
	};
}
