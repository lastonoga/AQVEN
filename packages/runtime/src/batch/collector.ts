/**
 * Cross-item wave collector (`BatchWaveCollector`) enforcing `minBatchSize >= 2`
 * small-bucket & tail-chunk sync bypass, `maxConcurrentBatches` admission queueing,
 * and submission-time poison-pill quarantine.
 */
import { randomUUID } from "node:crypto";
import { stableStringify } from "@aqven/core";
import type { Client } from "@libsql/client";
import {
	resolveEffectiveMaxConcurrentBatches,
	resolveEffectiveMinBatchSize,
} from "./router";
import type {
	AqvenBatchConfig,
	BatchChatRequestBody,
	BatchEndpointKind,
	BatchRequestItem,
	BatchTransport,
	BatchWaveFlushOutcome,
	FlushedBatchJobRecord,
	PendingBatchWaveRequest,
} from "./types";

function nowIso(): string {
	return new Date().toISOString();
}

/**
 * Extract an offending `custom_id` (`req_...`) from a provider batch rejection
 * or validation error message so only the poison-pill item is quarantined.
 */
export function extractOffendingCustomId(
	errorText: string | undefined,
	knownCustomIds?: readonly string[],
): string | undefined {
	if (!errorText || errorText.length === 0) return undefined;

	if (knownCustomIds && knownCustomIds.length > 0) {
		const sorted = [...knownCustomIds].sort((a, b) => b.length - a.length);
		for (const candidate of sorted) {
			if (errorText.includes(candidate)) {
				return candidate;
			}
		}
	}

	const reqMatches = errorText.match(/\breq_[a-zA-Z0-9_-]+/g);
	if (reqMatches && reqMatches.length > 0) {
		if (knownCustomIds && knownCustomIds.length > 0) {
			const set = new Set(knownCustomIds);
			const matched = reqMatches.find((id) => set.has(id));
			if (matched) return matched;
		}
		return reqMatches[0];
	}
	return undefined;
}

export interface WaitingWaveItemRef {
	runId: string;
	itemKey: string;
	stageId: string;
	probeId?: string;
}

export class BatchWaveCollector {
	private readonly entries = new Map<string, PendingBatchWaveRequest>();
	private readonly linkedExistingJobIds = new Set<string>();
	private readonly linkedExistingRuns = new Set<string>();
	private readonly waitingRunIds = new Map<string, WaitingWaveItemRef>();

	get size(): number {
		return this.entries.size;
	}

	get hasPendingWork(): boolean {
		return this.entries.size > 0 || this.linkedExistingJobIds.size > 0;
	}

	get existingJobIds(): readonly string[] {
		return [...this.linkedExistingJobIds];
	}

	get linkedExistingRunIds(): ReadonlySet<string> {
		return this.linkedExistingRuns;
	}

	get waitingItems(): ReadonlyArray<WaitingWaveItemRef> {
		return [...this.waitingRunIds.values()];
	}

	markItemWaiting(item: WaitingWaveItemRef): void {
		this.waitingRunIds.set(`${item.runId}::${item.stageId}`, item);
	}

	linkExistingInFlightJob(batchJobId: string, item: WaitingWaveItemRef): void {
		this.linkedExistingJobIds.add(batchJobId);
		this.linkedExistingRuns.add(item.runId);
		this.markItemWaiting(item);
	}

	/** Alias for `linkExistingInFlightJob` for ergonomic wave linking. */
	linkExistingRun(batchJobId: string, item: WaitingWaveItemRef): void {
		this.linkExistingInFlightJob(batchJobId, item);
	}

	register(entry: PendingBatchWaveRequest): void {
		const key = `${entry.runId}::${entry.stageId}::${entry.requestHash}`;
		if (!this.entries.has(key)) {
			this.entries.set(key, entry);
		}
		this.markItemWaiting({
			runId: entry.runId,
			itemKey: entry.itemKey,
			stageId: entry.stageId,
		});
	}

	/** Alias for `register` adding a pending batch wave request to the collector. */
	add(entry: PendingBatchWaveRequest): void {
		this.register(entry);
	}

	clear(): void {
		this.entries.clear();
		this.linkedExistingJobIds.clear();
		this.linkedExistingRuns.clear();
		this.waitingRunIds.clear();
	}

	async flush(
		client: Client,
		options: {
			batchConfig: AqvenBatchConfig;
			waveIndex: number;
			signal?: AbortSignal;
		},
	): Promise<FlushedBatchJobRecord[]> {
		const outcome = await this.flushWithBypass(client, options);
		return outcome.submitted;
	}

	async flushWithBypass(
		client: Client,
		options: {
			batchConfig: AqvenBatchConfig;
			waveIndex: number;
			signal?: AbortSignal;
		},
	): Promise<BatchWaveFlushOutcome> {
		if (this.entries.size === 0) {
			return { submitted: [], bypassedEntries: [] };
		}

		const groups = new Map<string, PendingBatchWaveRequest[]>();
		for (const entry of this.entries.values()) {
			const groupKey = [
				entry.pipelineRunId,
				entry.stageId,
				entry.transport.id,
				entry.endpoint,
				entry.batchModelId,
				entry.providerPin ?? "",
			].join("||");
			const list = groups.get(groupKey) ?? [];
			list.push(entry);
			groups.set(groupKey, list);
		}

		const { batchConfig, waveIndex, signal } = options;
		const minBatchSize = resolveEffectiveMinBatchSize(batchConfig);
		const submitted: FlushedBatchJobRecord[] = [];
		const bypassedEntries: PendingBatchWaveRequest[] = [];

		for (const rawGroupEntries of groups.values()) {
			const groupEntries = [...rawGroupEntries].sort((a, b) => {
				const keyCmp = a.itemKey.localeCompare(b.itemKey);
				return keyCmp !== 0
					? keyCmp
					: a.requestHash.localeCompare(b.requestHash);
			});
			const first = groupEntries[0];
			if (!first) continue;
			if (groupEntries.length < minBatchSize) {
				bypassedEntries.push(...groupEntries);
				continue;
			}
			const { transport } = first;

			const maxRequests = Math.max(
				1,
				Math.min(
					batchConfig.maxRequestsPerBatch ?? Number.POSITIVE_INFINITY,
					transport.capabilities.maxRequestsPerBatch,
				),
			);
			const maxBytes = Math.max(
				1,
				Math.min(
					batchConfig.maxBytesPerBatch ?? Number.POSITIVE_INFINITY,
					transport.capabilities.maxBytesPerBatch,
				),
			);
			const maxMedia = Math.max(
				1,
				batchConfig.maxMediaItemsPerBatch ??
					transport.capabilities.maxMediaItemsPerBatch ??
					300,
			);

			const chunks: PendingBatchWaveRequest[][] = [];
			let currentChunk: PendingBatchWaveRequest[] = [];
			let currentBytes = 0;
			let currentMedia = 0;

			for (const req of groupEntries) {
				const wouldExceedRequests = currentChunk.length + 1 > maxRequests;
				const wouldExceedBytes =
					currentChunk.length > 0 && currentBytes + req.payloadBytes > maxBytes;
				const wouldExceedMedia =
					currentChunk.length > 0 &&
					req.mediaCount > 0 &&
					currentMedia + req.mediaCount > maxMedia;

				if (
					currentChunk.length > 0 &&
					(wouldExceedRequests || wouldExceedBytes || wouldExceedMedia)
				) {
					chunks.push(currentChunk);
					currentChunk = [];
					currentBytes = 0;
					currentMedia = 0;
				}
				currentChunk.push(req);
				currentBytes += req.payloadBytes;
				currentMedia += req.mediaCount;
			}
			if (currentChunk.length > 0) {
				chunks.push(currentChunk);
			}

			for (const chunk of chunks) {
				if (chunk.length < minBatchSize) {
					bypassedEntries.push(...chunk);
					continue;
				}
				const record = await persistAndSubmitBatchChunk(client, {
					chunk,
					transport,
					batchConfig,
					waveIndex,
					signal,
				});
				submitted.push(record);
			}
		}

		this.entries.clear();
		return { submitted, bypassedEntries };
	}
}

export interface PreparedPersistedBatchItem {
	readonly customId: string;
	readonly entry: PendingBatchWaveRequest;
}

/**
 * Submit an already-persisted `'submitting'` `batch_jobs` row to its `BatchTransport`,
 * handling immediate `offendingCustomId` submission-time poison-pill quarantine and
 * `N - 1` clean resubmit automatically.
 */
export async function submitPersistedBatchJob(
	client: Client,
	args: {
		batchJobId: string;
		pipelineRunId: string;
		stageId: string;
		waveIndex: number;
		endpoint: BatchEndpointKind;
		batchModelId: string;
		providerPin?: string;
		transport: BatchTransport;
		batchConfig: AqvenBatchConfig;
		preparedItems: readonly PreparedPersistedBatchItem[];
		signal?: AbortSignal;
	},
): Promise<FlushedBatchJobRecord> {
	const {
		batchJobId,
		pipelineRunId,
		stageId,
		waveIndex,
		endpoint,
		batchModelId,
		providerPin,
		transport,
		batchConfig,
		preparedItems,
		signal,
	} = args;

	const requests: BatchRequestItem[] = preparedItems.map(
		({ customId, entry }) => ({
			customId,
			body: entry.body as BatchChatRequestBody,
			mediaCount: entry.mediaCount,
			estimatedBytes: entry.payloadBytes,
		}),
	);

	try {
		const submitOut = await transport.submitBatch({
			batchJobId,
			pipelineRunId,
			stageId,
			endpoint,
			modelId: batchModelId,
			...(providerPin ? { providerPin } : {}),
			completionWindow: "24h",
			...(batchConfig.callbackUrl
				? { callbackUrl: batchConfig.callbackUrl }
				: {}),
			requests,
			...(signal ? { signal } : {}),
		});

		const submittedAt = nowIso();
		await client.batch(
			[
				{
					sql: `UPDATE batch_jobs
					      SET external_batch_id = ?,
					          status = ?,
					          batch_model_id = COALESCE(?, batch_model_id),
					          estimated_cost_usd = COALESCE(?, estimated_cost_usd),
					          expires_at = COALESCE(?, expires_at),
					          metadata_json = COALESCE(?, metadata_json),
					          submitted_at = ?
					      WHERE batch_job_id = ?`,
					args: [
						submitOut.externalBatchId,
						submitOut.status,
						submitOut.batchModelId ?? null,
						submitOut.estimatedCostUsd ?? null,
						submitOut.expiresAt ?? null,
						submitOut.metadata ? stableStringify(submitOut.metadata) : null,
						submittedAt,
						batchJobId,
					],
				},
				{
					sql: "UPDATE batch_job_items SET status = 'submitted' WHERE batch_job_id = ?",
					args: [batchJobId],
				},
			],
			"write",
		);

		return {
			batchJobId,
			externalBatchId: submitOut.externalBatchId,
			transportId: transport.id,
			stageId,
			totalRequests: preparedItems.length,
			status: submitOut.status,
		};
	} catch (err) {
		const errMsg = err instanceof Error ? err.message : String(err);
		const knownCustomIds = preparedItems.map((p) => p.customId);
		const offendingId = extractOffendingCustomId(errMsg, knownCustomIds);

		if (offendingId) {
			const failedAt = nowIso();
			await client.batch(
				[
					{
						sql: "UPDATE batch_jobs SET status = 'failed', error = ?, completed_at = ? WHERE batch_job_id = ?",
						args: [errMsg, failedAt, batchJobId],
					},
					{
						sql: `UPDATE batch_job_items
						      SET status = 'quarantined', error_code = 'content_blocked', error_message = ?, completed_at = ?
						      WHERE batch_job_id = ? AND custom_id = ?`,
						args: [errMsg, failedAt, batchJobId, offendingId],
					},
					{
						sql: `UPDATE batch_job_items
						      SET status = 'cancelled', completed_at = ?
						      WHERE batch_job_id = ? AND custom_id != ?`,
						args: [failedAt, batchJobId, offendingId],
					},
				],
				"write",
			);

			const cleanEntries = preparedItems
				.filter((p) => p.customId !== offendingId)
				.map((p) => p.entry);
			if (cleanEntries.length > 0) {
				return persistAndSubmitBatchChunk(client, {
					chunk: cleanEntries,
					transport,
					batchConfig,
					waveIndex,
					signal,
				});
			}
			return {
				batchJobId,
				externalBatchId: "",
				transportId: transport.id,
				stageId,
				totalRequests: preparedItems.length,
				status: "failed",
			};
		}

		const failedAt = nowIso();
		await client.batch(
			[
				{
					sql: "UPDATE batch_jobs SET status = 'failed', error = ?, completed_at = ? WHERE batch_job_id = ?",
					args: [errMsg, failedAt, batchJobId],
				},
				{
					sql: "UPDATE batch_job_items SET status = 'failed', error_message = ?, completed_at = ? WHERE batch_job_id = ?",
					args: [errMsg, failedAt, batchJobId],
				},
			],
			"write",
		);
		throw err;
	}
}

async function countActiveRemoteBatches(client: Client): Promise<number> {
	const res = await client.execute(
		"SELECT COUNT(*) AS n FROM batch_jobs WHERE status IN ('submitting', 'validating', 'in_progress', 'finalizing')",
	);
	return Number(res.rows[0]?.n ?? 0);
}

/**
 * Persist a chunk of wave requests into `batch_jobs` + `batch_job_items` before
 * submitting remotely. If workspace `maxConcurrentBatches` is currently saturated,
 * parks the job in `'collecting'` so `BatchController` / `admitQueuedBatchJobs`
 * submits it as soon as an active slot opens.
 */
export async function persistAndSubmitBatchChunk(
	client: Client,
	args: {
		chunk: PendingBatchWaveRequest[];
		transport: BatchTransport;
		batchConfig: AqvenBatchConfig;
		waveIndex: number;
		signal?: AbortSignal;
		bypassConcurrencyGate?: boolean;
	},
): Promise<FlushedBatchJobRecord> {
	const { chunk, transport, batchConfig, waveIndex, signal } = args;
	const first = chunk[0];
	if (!first) {
		throw new Error("Cannot persist an empty batch chunk");
	}
	const batchJobId = `bjob_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
	const createdAt = nowIso();

	const chunkMediaCount = chunk.reduce((sum, r) => sum + r.mediaCount, 0);
	const chunkPayloadBytes = chunk.reduce((sum, r) => sum + r.payloadBytes, 0);

	const preparedItems: PreparedPersistedBatchItem[] = chunk.map(
		(entry, idx) => ({
			customId: `req_${idx}_${entry.requestHash.slice(0, 12)}`,
			entry,
		}),
	);

	const maxConcurrent = resolveEffectiveMaxConcurrentBatches(batchConfig);
	const activeRemoteCount = args.bypassConcurrencyGate
		? 0
		: await countActiveRemoteBatches(client);
	const queueForAdmission = activeRemoteCount >= maxConcurrent;
	const initialJobStatus = queueForAdmission ? "collecting" : "submitting";

	await client.batch(
		[
			{
				sql: `INSERT INTO batch_jobs (
				        batch_job_id, pipeline_run_id, pipeline_id, stage_id, wave_index,
				        transport_id, endpoint, model_requested, batch_model_id, provider_pin,
				        status, total_requests, completed_requests, failed_requests,
				        media_items_count, payload_bytes, created_at
				      )
				      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`,
				args: [
					batchJobId,
					first.pipelineRunId,
					first.pipelineId,
					first.stageId,
					waveIndex,
					transport.id,
					first.endpoint,
					first.modelRequested,
					first.batchModelId,
					first.providerPin ?? null,
					initialJobStatus,
					preparedItems.length,
					chunkMediaCount,
					chunkPayloadBytes,
					createdAt,
				],
			},
			...preparedItems.map(({ customId, entry }) => ({
				sql: `INSERT INTO batch_job_items (
				        batch_job_id, custom_id, pipeline_run_id, run_id, item_key,
				        stage_id, request_hash, agent_name, model_requested, has_media,
				        status, request_json, created_at
				      )
				      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
				args: [
					batchJobId,
					customId,
					entry.pipelineRunId,
					entry.runId,
					entry.itemKey,
					entry.stageId,
					entry.requestHash,
					entry.agentName ?? null,
					entry.modelRequested,
					entry.mediaCount > 0 ? 1 : 0,
					stableStringify(entry.body),
					createdAt,
				],
			})),
		],
		"write",
	);

	if (queueForAdmission) {
		return {
			batchJobId,
			externalBatchId: "",
			transportId: transport.id,
			stageId: first.stageId,
			totalRequests: preparedItems.length,
			status: "collecting",
		};
	}

	return submitPersistedBatchJob(client, {
		batchJobId,
		pipelineRunId: first.pipelineRunId,
		stageId: first.stageId,
		waveIndex,
		endpoint: first.endpoint,
		batchModelId: first.batchModelId,
		...(first.providerPin ? { providerPin: first.providerPin } : {}),
		transport,
		batchConfig,
		preparedItems,
		...(signal ? { signal } : {}),
	});
}
