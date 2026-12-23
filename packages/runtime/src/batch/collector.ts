/**
 * Cross-item wave collector (`BatchWaveCollector`) enforcing `minBatchSize >= 2`
 * small-bucket & tail-chunk sync bypass, `maxConcurrentBatches` admission queueing,
 * and submission-time poison-pill quarantine.
 */
import { createHash, randomUUID } from "node:crypto";
import {
	classifyError,
	computeJitteredBackoffMs,
	contentHash,
	isNetworkConnectivityError,
	stableStringify,
} from "@aqven/core";
import type { Client, InStatement } from "@libsql/client";
import { BatchExecutionError } from "../errors";
import {
	candidateProvidersForModel,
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

const DEFAULT_MAX_SUBMIT_ATTEMPTS = 8;
const SERIALIZE_YIELD_INTERVAL = 32;
const SQLITE_ITEM_INSERT_SLICE = 64;

function nowIso(): string {
	return new Date().toISOString();
}

function yieldToEventLoop(): Promise<void> {
	return new Promise<void>((resolve) => setImmediate(resolve));
}

/**
 * Compute deterministic content-addressed `custom_id` values (`req_<20-hex>`)
 * from `{ itemKey, stageId, requestHash }`, appending a collision suffix (`_2`, `_3`, …)
 * if two identical requests appear in the same batch chunk.
 */
export function buildDeterministicBatchCustomIds(
	entries: ReadonlyArray<{
		readonly itemKey: string;
		readonly stageId: string;
		readonly requestHash: string;
	}>,
): string[] {
	const counts = new Map<string, number>();
	return entries.map((entry) => {
		const base = `req_${contentHash({
			itemKey: entry.itemKey,
			stageId: entry.stageId,
			requestHash: entry.requestHash,
		}).slice(0, 20)}`;
		const seen = counts.get(base) ?? 0;
		counts.set(base, seen + 1);
		return seen === 0 ? base : `${base}_${seen + 1}`;
	});
}

/**
 * Deterministic SHA-256 idempotency key for a batch job wave chunk:
 * `sha256(pipelineRunId|stageId|waveIndex|sortedRequestHashes)`.
 */
export function computeBatchIdempotencyKey(input: {
	pipelineRunId: string;
	stageId: string;
	waveIndex: number;
	requestHashes: readonly string[];
	retryOrdinal?: number;
}): string {
	const sortedHashes = [...input.requestHashes].sort().join(",");
	const base = `${input.pipelineRunId}|${input.stageId}|${input.waveIndex}|${sortedHashes}`;
	const payload =
		input.retryOrdinal && input.retryOrdinal > 0
			? `${base}|retry:${input.retryOrdinal}`
			: base;
	return createHash("sha256").update(payload).digest("hex");
}

export async function readCurrentControllerLeaseEpoch(
	client: Pick<Client, "execute">,
): Promise<number | null> {
	const envRaw = process.env.AQVEN_LEASE_EPOCH;
	if (envRaw !== undefined) {
		const parsed = Number(envRaw);
		if (Number.isInteger(parsed) && parsed > 0) return parsed;
	}
	try {
		const res = await client.execute(
			"SELECT epoch FROM controller_lease WHERE lease_key = 'singleton' LIMIT 1",
		);
		const epoch = Number(res.rows[0]?.epoch ?? 0);
		return Number.isInteger(epoch) && epoch > 0 ? epoch : null;
	} catch {
		return null;
	}
}

const BATCH_WIDE_CONFIGURATION_ERROR_RE =
	/cannot share an upstream input|split the requests into one batch per configuration|all requests in a batch must share|does not have a :batch endpoint|unsupported response_format|schema mismatch across batch requests/i;

/**
 * Returns true when a batch failure message indicates a structural or
 * configuration mismatch across the whole batch (such as heterogeneous per-item
 * JSON schemas on a uniform-schema batch backend), which must NOT be treated
 * as a single-item poison-pill quarantine.
 */
export function isBatchWideConfigurationError(
	errorText: string | undefined,
): boolean {
	if (!errorText || errorText.length === 0) return false;
	return BATCH_WIDE_CONFIGURATION_ERROR_RE.test(errorText);
}

/**
 * Extract an offending `custom_id` (`req_...`) from a provider batch rejection
 * or validation error message so only the poison-pill item is quarantined.
 */
export function extractOffendingCustomId(
	errorText: string | undefined,
	knownCustomIds?: readonly string[],
): string | undefined {
	if (
		!errorText ||
		errorText.length === 0 ||
		isBatchWideConfigurationError(errorText)
	) {
		return undefined;
	}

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
	readonly requestJson?: string;
}

/**
 * Submit an already-persisted `'submitting'` `batch_jobs` row to its `BatchTransport`,
 * handling immediate `offendingCustomId` submission-time poison-pill quarantine,
 * `N - 1` clean resubmit, and transient network outage re-queueing into `'collecting'`
 * with equal-jitter exponential backoff.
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
		triedProviderPins?: readonly string[];
		idempotencyKey?: string;
		submitAttempts?: number;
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
		idempotencyKey,
		transport,
		batchConfig,
		preparedItems,
		signal,
	} = args;

	const requests: BatchRequestItem[] = preparedItems.map(
		({ customId, entry, requestJson }) => ({
			customId,
			body: entry.body as BatchChatRequestBody,
			...(typeof (requestJson ?? entry.requestJson) === "string"
				? { requestJson: requestJson ?? entry.requestJson }
				: {}),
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
			...(idempotencyKey ? { idempotencyKey } : {}),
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
					          submit_claimed_at = NULL,
					          next_submit_at = NULL,
					          error = NULL,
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
						sql: `UPDATE batch_jobs
						      SET status = 'failed',
						          submit_claimed_at = NULL,
						          error = ?,
						          completed_at = ?
						      WHERE batch_job_id = ?`,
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

		// Submission-time provider pin failover: if the pinned provider rejects the batch
		// synchronously (e.g. "does not have an endpoint", "no endpoints found",
		// "Failed to submit batch to provider", or upstream 5xx on that pin) while local
		// connectivity is up, rotate immediately to the next untried `fallbackProviderPins`!
		const classified = classifyError(err);
		const isLocalTransportDrop = classified.class === "network";
		const isAccountBillingOrAuthError =
			/\b(?:available balance|insufficient[ _](?:credits|quota|balance)|invalid_api_key|incorrect api key)\b/i.test(
				errMsg,
			);
		const modelRequested =
			preparedItems[0]?.entry.modelRequested ?? batchModelId;
		if (
			!signal?.aborted &&
			!isLocalTransportDrop &&
			!isAccountBillingOrAuthError &&
			providerPin
		) {
			const configuredCandidates = candidateProvidersForModel(
				batchConfig,
				modelRequested,
			);
			const triedPins = new Set<string>([
				providerPin.trim().toLowerCase(),
				...(args.triedProviderPins ?? []).map((p) => p.trim().toLowerCase()),
			]);
			const nextFallbackPin = configuredCandidates.find(
				(cand) => !triedPins.has(cand.trim().toLowerCase()),
			);
			if (nextFallbackPin) {
				const reroutedBatchModelId = transport.resolveBatchModelId
					? transport.resolveBatchModelId(modelRequested, nextFallbackPin)
					: batchModelId;
				await client.execute({
					sql: `UPDATE batch_jobs
					      SET provider_pin = ?,
					          batch_model_id = ?,
					          error = ?
					      WHERE batch_job_id = ?`,
					args: [
						nextFallbackPin,
						reroutedBatchModelId,
						`${errMsg} -> auto-rerouting submit to "${nextFallbackPin}"`,
						batchJobId,
					],
				});
				return submitPersistedBatchJob(client, {
					...args,
					providerPin: nextFallbackPin,
					batchModelId: reroutedBatchModelId,
					triedProviderPins: [...triedPins],
				});
			}
		}

		const maxSubmitAttempts = Math.max(
			1,
			Math.floor(batchConfig.maxSubmitAttempts ?? DEFAULT_MAX_SUBMIT_ATTEMPTS),
		);
		let currentAttempts = args.submitAttempts;
		if (currentAttempts === undefined) {
			const attemptRes = await client.execute({
				sql: "SELECT COALESCE(submit_attempts, 1) AS n FROM batch_jobs WHERE batch_job_id = ? LIMIT 1",
				args: [batchJobId],
			});
			currentAttempts = Math.max(1, Number(attemptRes.rows[0]?.n ?? 1));
		}

		if (
			!signal?.aborted &&
			isNetworkConnectivityError(err) &&
			currentAttempts < maxSubmitAttempts
		) {
			const backoffMs = computeJitteredBackoffMs(currentAttempts, {
				baseMs: 3_000,
				maxMs: 180_000,
			});
			const nextSubmitAt = new Date(Date.now() + backoffMs).toISOString();
			await client.batch(
				[
					{
						sql: `UPDATE batch_jobs
						      SET status = 'collecting',
						          submit_claimed_at = NULL,
						          next_submit_at = ?,
						          error = ?
						      WHERE batch_job_id = ?`,
						args: [nextSubmitAt, errMsg, batchJobId],
					},
					{
						sql: `UPDATE batch_job_items
						      SET status = 'pending'
						      WHERE batch_job_id = ? AND status IN ('pending', 'submitted')`,
						args: [batchJobId],
					},
				],
				"write",
			);
			return {
				batchJobId,
				externalBatchId: "",
				transportId: transport.id,
				stageId,
				totalRequests: preparedItems.length,
				status: "collecting",
			};
		}

		const failedAt = nowIso();
		await client.batch(
			[
				{
					sql: `UPDATE batch_jobs
					      SET status = 'failed',
					          submit_claimed_at = NULL,
					          error = ?,
					          completed_at = ?
					      WHERE batch_job_id = ?`,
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
		`SELECT COUNT(*) AS n FROM batch_jobs
		 WHERE superseded_at IS NULL
		   AND status IN ('submitting', 'validating', 'in_progress', 'finalizing')`,
	);
	return Number(res.rows[0]?.n ?? 0);
}

/**
 * Persist a chunk of wave requests into `batch_jobs` + `batch_job_items` before
 * submitting remotely. If workspace `maxConcurrentBatches` is currently saturated
 * (or `forceQueueForAdmission` is set), parks the job in `'collecting'` so
 * `BatchController` / `admitQueuedBatchJobs` submits it as soon as an active slot opens.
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
		forceQueueForAdmission?: boolean;
		deferUntilIso?: string;
		submitLeaseEpoch?: number | null;
	},
): Promise<FlushedBatchJobRecord> {
	const { chunk, transport, batchConfig, waveIndex, signal } = args;
	const first = chunk[0];
	if (!first) {
		throw new BatchExecutionError("Cannot persist an empty batch chunk");
	}
	const batchJobId = `bjob_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
	const createdAt = nowIso();

	const customIds = buildDeterministicBatchCustomIds(chunk);
	const preparedItems: PreparedPersistedBatchItem[] = [];
	let chunkMediaCount = 0;
	let chunkPayloadBytes = 0;

	for (let idx = 0; idx < chunk.length; idx += 1) {
		const entry = chunk[idx] as PendingBatchWaveRequest;
		const requestJson =
			typeof entry.requestJson === "string" && entry.requestJson.length > 0
				? entry.requestJson
				: stableStringify(entry.body);
		const estimatedBytes =
			entry.payloadBytes > 0
				? entry.payloadBytes
				: Buffer.byteLength(requestJson, "utf8") + 128;
		chunkMediaCount += entry.mediaCount;
		chunkPayloadBytes += estimatedBytes;
		preparedItems.push({
			customId: customIds[idx] as string,
			entry:
				entry.requestJson === requestJson
					? entry
					: { ...entry, requestJson, payloadBytes: estimatedBytes },
			requestJson,
		});
		if ((idx + 1) % SERIALIZE_YIELD_INTERVAL === 0 && idx + 1 < chunk.length) {
			await yieldToEventLoop();
		}
	}

	const baseIdempotencyKey = computeBatchIdempotencyKey({
		pipelineRunId: first.pipelineRunId,
		stageId: first.stageId,
		waveIndex,
		requestHashes: chunk.map((c) => c.requestHash),
	});
	const priorTerminalKeyRes = await client.execute({
		sql: `SELECT COUNT(*) AS n FROM batch_jobs
		      WHERE pipeline_run_id = ? AND stage_id = ? AND wave_index = ?
		        AND status IN ('failed', 'expired', 'cancelled')`,
		args: [first.pipelineRunId, first.stageId, waveIndex],
	});
	const priorTerminalCount = Number(priorTerminalKeyRes.rows[0]?.n ?? 0);
	const idempotencyKey =
		priorTerminalCount > 0
			? computeBatchIdempotencyKey({
					pipelineRunId: first.pipelineRunId,
					stageId: first.stageId,
					waveIndex,
					requestHashes: chunk.map((c) => c.requestHash),
					retryOrdinal: priorTerminalCount,
				})
			: baseIdempotencyKey;

	const leaseEpoch =
		args.submitLeaseEpoch !== undefined
			? args.submitLeaseEpoch
			: await readCurrentControllerLeaseEpoch(client);

	const maxConcurrent = resolveEffectiveMaxConcurrentBatches(batchConfig);
	const activeRemoteCount =
		args.bypassConcurrencyGate || args.forceQueueForAdmission
			? 0
			: await countActiveRemoteBatches(client);
	const queueForAdmission =
		Boolean(args.forceQueueForAdmission) || activeRemoteCount >= maxConcurrent;

	const buildItemStatement = (
		item: PreparedPersistedBatchItem,
	): InStatement => ({
		sql: `INSERT INTO batch_job_items (
		        batch_job_id, custom_id, pipeline_run_id, run_id, item_key,
		        stage_id, request_hash, agent_name, model_requested, has_media,
		        status, request_json, created_at
		      )
		      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
		args: [
			batchJobId,
			item.customId,
			item.entry.pipelineRunId,
			item.entry.runId,
			item.entry.itemKey,
			item.entry.stageId,
			item.entry.requestHash,
			item.entry.agentName ?? null,
			item.entry.modelRequested,
			item.entry.mediaCount > 0 ? 1 : 0,
			item.requestJson ?? stableStringify(item.entry.body),
			createdAt,
		],
	});

	if (preparedItems.length <= SQLITE_ITEM_INSERT_SLICE) {
		const initialStatus = queueForAdmission ? "collecting" : "submitting";
		const submitClaimedAt = queueForAdmission ? null : createdAt;
		const submitAttempts = queueForAdmission ? 0 : 1;
		const nextSubmitAt = queueForAdmission
			? (args.deferUntilIso ?? createdAt)
			: null;

		await client.batch(
			[
				{
					sql: `INSERT INTO batch_jobs (
					        batch_job_id, pipeline_run_id, pipeline_id, stage_id, wave_index,
					        transport_id, endpoint, model_requested, batch_model_id, provider_pin,
					        status, total_requests, completed_requests, failed_requests,
					        media_items_count, payload_bytes,
					        idempotency_key, submit_lease_epoch, submit_claimed_at, submit_attempts, next_submit_at,
					        created_at
					      )
					      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
						initialStatus,
						preparedItems.length,
						chunkMediaCount,
						chunkPayloadBytes,
						idempotencyKey,
						leaseEpoch,
						submitClaimedAt,
						submitAttempts,
						nextSubmitAt,
						createdAt,
					],
				},
				...preparedItems.map(buildItemStatement),
			],
			"write",
		);
	} else {
		// Multi-slice persistence for large waves (>64 items): hold `next_submit_at`
		// slightly in the future while slices stream in so concurrent pollers never
		// admit a half-populated batch job, yielding between slices to keep heartbeats responsive.
		const stagingHoldIso = new Date(Date.now() + 300_000).toISOString();
		const firstSlice = preparedItems.slice(0, SQLITE_ITEM_INSERT_SLICE);
		await client.batch(
			[
				{
					sql: `INSERT INTO batch_jobs (
					        batch_job_id, pipeline_run_id, pipeline_id, stage_id, wave_index,
					        transport_id, endpoint, model_requested, batch_model_id, provider_pin,
					        status, total_requests, completed_requests, failed_requests,
					        media_items_count, payload_bytes,
					        idempotency_key, submit_lease_epoch, submit_claimed_at, submit_attempts, next_submit_at,
					        created_at
					      )
					      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'collecting', ?, 0, 0, ?, ?, ?, ?, NULL, 0, ?, ?)`,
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
						preparedItems.length,
						chunkMediaCount,
						chunkPayloadBytes,
						idempotencyKey,
						leaseEpoch,
						stagingHoldIso,
						createdAt,
					],
				},
				...firstSlice.map(buildItemStatement),
			],
			"write",
		);

		for (
			let offset = SQLITE_ITEM_INSERT_SLICE;
			offset < preparedItems.length;
			offset += SQLITE_ITEM_INSERT_SLICE
		) {
			await yieldToEventLoop();
			const slice = preparedItems.slice(
				offset,
				offset + SQLITE_ITEM_INSERT_SLICE,
			);
			await client.batch(slice.map(buildItemStatement), "write");
		}

		if (queueForAdmission) {
			await client.execute({
				sql: "UPDATE batch_jobs SET next_submit_at = ? WHERE batch_job_id = ? AND status = 'collecting'",
				args: [args.deferUntilIso ?? createdAt, batchJobId],
			});
		} else {
			const claimedIso = nowIso();
			const claimRes = await client.execute({
				sql: `UPDATE batch_jobs
				      SET status = 'submitting',
				          submit_claimed_at = ?,
				          submit_lease_epoch = COALESCE(?, submit_lease_epoch),
				          submit_attempts = 1,
				          next_submit_at = NULL
				      WHERE batch_job_id = ? AND status = 'collecting'`,
				args: [claimedIso, leaseEpoch, batchJobId],
			});
			if (Number(claimRes.rowsAffected ?? 0) === 0) {
				return {
					batchJobId,
					externalBatchId: "",
					transportId: transport.id,
					stageId: first.stageId,
					totalRequests: preparedItems.length,
					status: "collecting",
				};
			}
		}
	}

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
		idempotencyKey,
		submitAttempts: 1,
		transport,
		batchConfig,
		preparedItems,
		...(signal ? { signal } : {}),
	});
}
