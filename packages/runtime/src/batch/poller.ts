/**
 * Remote batch poller, result downloader, cost prorater, validation/screening
 * poison-pill quarantine, and `fallbackProviderPins` auto-failover.
 */
import {
	classifyError,
	computeJitteredBackoffMs,
	isNetworkConnectivityError,
	stableStringify,
} from "@aqven/core";
import type { Client, InStatement, Row } from "@libsql/client";
import {
	type AdmitQueuedBatchJobsOptions,
	admitQueuedBatchJobs,
	buildPendingChunkFromStoredItems,
	loadBatchRequestBodiesInSlices,
} from "./admission";
import {
	extractOffendingCustomId,
	isBatchWideConfigurationError,
	persistAndSubmitBatchChunk,
} from "./collector";
import {
	candidateProvidersForModel,
	resolveBatchRoute,
	resolveTransportById,
} from "./router";
import type {
	AqvenBatchConfig,
	BatchEndpointKind,
	BatchResultItem,
	BatchTokenUsage,
	BatchTransport,
} from "./types";

export {
	admitQueuedBatchJobs,
	extractOffendingCustomId,
	isBatchWideConfigurationError,
	loadBatchRequestBodiesInSlices,
	type AdmitQueuedBatchJobsOptions,
};

const EXPIRES_AT_GRACE_MS = 60_000;
const DEFAULT_MAX_BATCH_LIFETIME_MS = 26 * 60 * 60 * 1_000;

function nowIso(nowMs = Date.now()): string {
	return new Date(nowMs).toISOString();
}

function isOpenBatchStatus(status: string): boolean {
	return (
		status === "collecting" ||
		status === "submitting" ||
		status === "validating" ||
		status === "in_progress" ||
		status === "finalizing"
	);
}

export interface PollAndHydrateBatchJobsOptions {
	client: Client;
	batchConfig?: AqvenBatchConfig;
	transportOverride?: BatchTransport;
	pipelineRunId?: string;
	batchJobId?: string;
	nowMs?: number;
	maxBatchLifetimeMs?: number;
	signal?: AbortSignal;
}

export interface BatchJobPollErrorRecord {
	readonly batchJobId: string;
	readonly error: string;
	readonly transient: boolean;
}

export interface PollAndHydrateSummary {
	polledCount: number;
	completedJobIds: string[];
	stillOpenJobIds: string[];
	failedJobIds: string[];
	expiredJobIds?: string[];
	pollErrors?: BatchJobPollErrorRecord[];
	quarantinedItems: Array<{
		batchJobId: string;
		customId: string;
		runId: string;
		itemKey: string;
		stageId: string;
	}>;
	resubmittedJobIds: string[];
	admittedJobIds?: string[];
}

function evaluateBatchExpiration(
	jobRow: Row,
	observedExpiresAt: string | undefined,
	nowMs: number,
	maxLifetimeMs: number,
): { expired: boolean; reason?: string } {
	const rawExpires =
		observedExpiresAt ??
		(jobRow.expires_at != null ? String(jobRow.expires_at) : undefined);
	if (rawExpires) {
		const expMs = Date.parse(rawExpires);
		if (Number.isFinite(expMs) && nowMs > expMs + EXPIRES_AT_GRACE_MS) {
			return {
				expired: true,
				reason: `Batch job exceeded provider expires_at (${rawExpires})`,
			};
		}
	}
	const refRaw = jobRow.submitted_at ?? jobRow.created_at;
	if (refRaw != null) {
		const refMs = Date.parse(String(refRaw));
		if (Number.isFinite(refMs) && nowMs - refMs > maxLifetimeMs) {
			return {
				expired: true,
				reason: `Batch job exceeded maxBatchLifetimeMs (${Math.round(maxLifetimeMs / 60_000)}m)`,
			};
		}
	}
	return { expired: false };
}

async function resolveReroutedBatchModelId(args: {
	batchConfig: AqvenBatchConfig | undefined;
	transport: BatchTransport;
	jobRow: Row;
	modelRequested: string;
	nextFallbackPin: string;
}): Promise<string> {
	const { batchConfig, transport, jobRow, modelRequested, nextFallbackPin } =
		args;
	const resolvedRoute = await resolveBatchRoute({
		batchConfig,
		transportOverride: transport,
		model: modelRequested,
		providerPin: nextFallbackPin,
	});
	if (
		resolvedRoute?.batchModelId &&
		resolvedRoute.batchModelId !== modelRequested
	) {
		return resolvedRoute.batchModelId;
	}
	if (transport.resolveBatchModelId) {
		return transport.resolveBatchModelId(modelRequested, nextFallbackPin);
	}
	const previousBatchModel =
		jobRow.batch_model_id != null ? String(jobRow.batch_model_id).trim() : "";
	return previousBatchModel.length > 0 ? previousBatchModel : modelRequested;
}

async function extractOffendingCustomIdsByFailedMediaUrl(
	client: Client,
	batchJobId: string,
	errorText: string | undefined,
	knownCustomIds: readonly string[],
): Promise<string[]> {
	if (
		!errorText ||
		knownCustomIds.length <= 1 ||
		isBatchWideConfigurationError(errorText)
	) {
		return [];
	}
	if (
		!/failed to download|download failed|cannot fetch|unable to fetch|invalid image|unsupported image/i.test(
			errorText,
		)
	) {
		return [];
	}
	const urlMatches = errorText.match(/https?:\/\/[^\s"'<>]+/gi);
	if (!urlMatches || urlMatches.length === 0) return [];
	const cleanedUrls = [
		...new Set(
			urlMatches
				.map((u) => u.replace(/[.,;:)\]]+$/, ""))
				.filter((u) => u.length > 10),
		),
	];
	if (cleanedUrls.length === 0) return [];

	const bodyMap = await loadBatchRequestBodiesInSlices(
		client,
		batchJobId,
		knownCustomIds,
	);
	const matched: string[] = [];
	for (const cid of knownCustomIds) {
		const stored = bodyMap.get(cid);
		const rawJson = stored?.requestJson ?? "";
		if (rawJson && cleanedUrls.some((u) => rawJson.includes(u))) {
			matched.push(cid);
		}
	}
	return matched.length > 0 && matched.length < knownCustomIds.length
		? matched
		: [];
}

async function resolveNextUntriedFallbackPin(
	client: Client,
	args: {
		batchConfig: AqvenBatchConfig | undefined;
		jobRow: Row;
		providerObserved?: string;
		completedRequests: number;
		hasItems: boolean;
	},
): Promise<string | undefined> {
	const modelRequested = String(args.jobRow.model_requested ?? "");
	const configuredCandidates = candidateProvidersForModel(
		args.batchConfig,
		modelRequested,
	);
	if (
		!args.hasItems ||
		args.completedRequests > 0 ||
		configuredCandidates.length === 0
	) {
		return undefined;
	}
	const triedRows = (
		await client.execute({
			sql: `SELECT DISTINCT LOWER(TRIM(provider_pin)) AS pin
			      FROM batch_jobs
			      WHERE pipeline_run_id = ? AND stage_id = ? AND wave_index = ? AND model_requested = ?
			        AND provider_pin IS NOT NULL`,
			args: [
				String(args.jobRow.pipeline_run_id),
				String(args.jobRow.stage_id),
				Number(args.jobRow.wave_index ?? 1),
				modelRequested,
			],
		})
	).rows;
	const triedPins = new Set<string>(
		triedRows.map((r) => (r.pin != null ? String(r.pin) : "")).filter(Boolean),
	);
	if (args.jobRow.provider_pin) {
		triedPins.add(String(args.jobRow.provider_pin).trim().toLowerCase());
	}
	if (args.providerObserved) {
		triedPins.add(args.providerObserved.trim().toLowerCase());
	}
	return configuredCandidates.find(
		(cand) => !triedPins.has(cand.toLowerCase()),
	);
}

export async function pollAndHydrateBatchJobs(
	options: PollAndHydrateBatchJobsOptions,
): Promise<PollAndHydrateSummary> {
	const { client, batchConfig, transportOverride, signal } = options;
	const evalNowMs = () => options.nowMs ?? Date.now();
	const maxLifetimeMs = Math.max(
		60_000,
		Math.floor(
			options.maxBatchLifetimeMs ??
				batchConfig?.maxBatchLifetimeMs ??
				DEFAULT_MAX_BATCH_LIFETIME_MS,
		),
	);

	// Always run global workspace `'collecting'` admission unless explicitly targeting a single `batchJobId`
	const preAdmitted = await admitQueuedBatchJobs({
		client,
		batchConfig,
		transportOverride,
		...(options.batchJobId ? { batchJobId: options.batchJobId } : {}),
		...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
		...(signal ? { signal } : {}),
	});

	const clauses = [
		"superseded_at IS NULL",
		"status IN ('validating', 'in_progress', 'finalizing')",
	];
	const args: Array<string> = [];
	if (options.pipelineRunId) {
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
	}

	const openJobs = (
		await client.execute({
			sql: `SELECT batch_job_id, pipeline_run_id, pipeline_id, stage_id, wave_index,
			             transport_id, external_batch_id, endpoint, model_requested,
			             batch_model_id, provider_pin, status, total_requests,
			             completed_requests, created_at, submitted_at, expires_at
			      FROM batch_jobs
			      WHERE ${clauses.join(" AND ")}
			      ORDER BY created_at`,
			args,
		})
	).rows;

	const summary: PollAndHydrateSummary = {
		polledCount: openJobs.length,
		completedJobIds: [],
		stillOpenJobIds: [],
		failedJobIds: [],
		expiredJobIds: [],
		pollErrors: [],
		quarantinedItems: [],
		resubmittedJobIds: [],
		admittedJobIds: preAdmitted.map((r) => r.batchJobId),
	};

	const expireJobWithOptionalFailover = async (params: {
		jobRow: Row;
		batchJobId: string;
		externalBatchId: string;
		transport: BatchTransport;
		reason: string;
		polledAt: string;
		completedRequests: number;
		providerObserved?: string;
	}): Promise<void> => {
		const {
			jobRow,
			batchJobId,
			externalBatchId,
			transport,
			reason,
			polledAt,
			completedRequests,
			providerObserved,
		} = params;
		if (externalBatchId && transport.cancelBatch) {
			await transport
				.cancelBatch(externalBatchId, ...(signal ? [{ signal }] : []))
				.catch(() => {});
		}
		const itemRows = (
			await client.execute({
				sql: `SELECT custom_id, pipeline_run_id, run_id, item_key, stage_id,
				             request_hash, agent_name, model_requested, has_media
				      FROM batch_job_items
				      WHERE batch_job_id = ?
				      ORDER BY rowid`,
				args: [batchJobId],
			})
		).rows;

		const nextFallbackPin = await resolveNextUntriedFallbackPin(client, {
			batchConfig,
			jobRow,
			providerObserved,
			completedRequests,
			hasItems: itemRows.length > 0,
		});
		const terminalAt = nowIso(evalNowMs());
		const finalError = nextFallbackPin
			? `${reason} -> auto-rerouted to batch provider "${nextFallbackPin}"`
			: reason;

		const casRes = await client.execute({
			sql: `UPDATE batch_jobs
			      SET status = 'expired',
			          error = ?,
			          last_polled_at = ?,
			          completed_at = ?
			      WHERE batch_job_id = ?
			        AND status IN ('validating', 'in_progress', 'finalizing')`,
			args: [finalError, polledAt, terminalAt, batchJobId],
		});
		if (Number(casRes.rowsAffected ?? 0) !== 1) return;

		summary.failedJobIds.push(batchJobId);
		summary.expiredJobIds?.push(batchJobId);

		if (nextFallbackPin && itemRows.length > 0) {
			await client.execute({
				sql: `UPDATE batch_job_items
				      SET status = 'cancelled',
				          error_code = 'provider_rerouted',
				          error_message = ?,
				          completed_at = ?
				      WHERE batch_job_id = ?`,
				args: [finalError, terminalAt, batchJobId],
			});
			const modelRequested = String(jobRow.model_requested ?? "");
			const endpoint = String(jobRow.endpoint) as BatchEndpointKind;
			const reroutedBatchModelId = await resolveReroutedBatchModelId({
				batchConfig,
				transport,
				jobRow,
				modelRequested,
				nextFallbackPin,
			});
			const reroutedChunk = await buildPendingChunkFromStoredItems(client, {
				batchJobId,
				pipelineId: String(jobRow.pipeline_id),
				endpoint,
				transport,
				batchModelId: reroutedBatchModelId,
				providerPin: nextFallbackPin,
				itemRows,
			});
			const resubmitted = await persistAndSubmitBatchChunk(client, {
				chunk: reroutedChunk,
				transport,
				batchConfig: batchConfig ?? {},
				waveIndex: Number(jobRow.wave_index ?? 1),
				signal,
			});
			summary.resubmittedJobIds.push(resubmitted.batchJobId);
			if (isOpenBatchStatus(resubmitted.status)) {
				summary.stillOpenJobIds.push(resubmitted.batchJobId);
			}
			return;
		}

		await client.execute({
			sql: `UPDATE batch_job_items
			      SET status = 'failed',
			          error_code = 'batch_expired',
			          error_message = ?,
			          completed_at = ?
			      WHERE batch_job_id = ? AND status IN ('pending', 'submitted')`,
			args: [finalError, terminalAt, batchJobId],
		});
	};

	for (const jobRow of openJobs) {
		const batchJobId = String(jobRow.batch_job_id);
		const transportId = String(jobRow.transport_id);
		const externalBatchId = jobRow.external_batch_id
			? String(jobRow.external_batch_id).trim()
			: "";
		const transport = resolveTransportById(
			transportId,
			batchConfig,
			transportOverride,
		);

		if (!transport || !externalBatchId) {
			const invalidAt = nowIso(evalNowMs());
			const invalidMsg = !transport
				? `Batch transport "${transportId}" is not registered`
				: `Batch job "${batchJobId}" is missing external_batch_id in remote poll state`;
			const casInvalid = await client.execute({
				sql: `UPDATE batch_jobs
				      SET status = 'failed',
				          error = ?,
				          last_polled_at = ?,
				          completed_at = ?
				      WHERE batch_job_id = ?
				        AND status IN ('validating', 'in_progress', 'finalizing')`,
				args: [invalidMsg, invalidAt, invalidAt, batchJobId],
			});
			if (Number(casInvalid.rowsAffected ?? 0) === 1) {
				await client.execute({
					sql: `UPDATE batch_job_items
					      SET status = 'failed',
					          error_code = 'invalid_batch_job',
					          error_message = ?,
					          completed_at = ?
					      WHERE batch_job_id = ? AND status IN ('pending', 'submitted')`,
					args: [invalidMsg, invalidAt, batchJobId],
				});
				summary.failedJobIds.push(batchJobId);
				summary.pollErrors?.push({
					batchJobId,
					error: invalidMsg,
					transient: false,
				});
			}
			continue;
		}

		try {
			const statusOut = await transport.getBatchStatus(externalBatchId, {
				...(signal ? { signal } : {}),
			});
			const currentNowMs = evalNowMs();
			const polledAt = nowIso(currentNowMs);

			if (
				statusOut.status === "validating" ||
				statusOut.status === "in_progress" ||
				statusOut.status === "finalizing"
			) {
				const expCheck = evaluateBatchExpiration(
					jobRow,
					statusOut.expiresAt,
					currentNowMs,
					maxLifetimeMs,
				);
				if (expCheck.expired) {
					await expireJobWithOptionalFailover({
						jobRow,
						batchJobId,
						externalBatchId,
						transport,
						reason: expCheck.reason ?? "Batch job expired",
						polledAt,
						completedRequests: Number(
							statusOut.completedRequests ?? jobRow.completed_requests ?? 0,
						),
						providerObserved: statusOut.providerObserved,
					});
					continue;
				}

				await client.execute({
					sql: `UPDATE batch_jobs
					      SET status = ?,
					          completed_requests = COALESCE(?, completed_requests),
					          failed_requests = COALESCE(?, failed_requests),
					          actual_cost_usd = COALESCE(?, actual_cost_usd),
					          expires_at = COALESCE(?, expires_at),
					          last_polled_at = ?
					      WHERE batch_job_id = ?
					        AND status IN ('validating', 'in_progress', 'finalizing')`,
					args: [
						statusOut.status,
						statusOut.completedRequests ?? null,
						statusOut.failedRequests ?? null,
						statusOut.actualCostUsd ?? null,
						statusOut.expiresAt ?? null,
						polledAt,
						batchJobId,
					],
				});
				summary.stillOpenJobIds.push(batchJobId);
				continue;
			}

			if (statusOut.status === "expired") {
				await expireJobWithOptionalFailover({
					jobRow,
					batchJobId,
					externalBatchId,
					transport,
					reason: statusOut.error ?? "Remote batch job expired",
					polledAt,
					completedRequests: Number(
						statusOut.completedRequests ?? jobRow.completed_requests ?? 0,
					),
					providerObserved: statusOut.providerObserved,
				});
				continue;
			}

			const itemRows = (
				await client.execute({
					sql: `SELECT custom_id, pipeline_run_id, run_id, item_key, stage_id,
					             request_hash, agent_name, model_requested, has_media
					      FROM batch_job_items
					      WHERE batch_job_id = ?
					      ORDER BY rowid`,
					args: [batchJobId],
				})
			).rows;

			if (statusOut.status === "completed") {
				const results = await transport.getBatchResults(externalBatchId, {
					...(signal ? { signal } : {}),
				});
				const byCustomId = new Map<string, BatchResultItem>(
					results.map((r) => [r.customId, r]),
				);

				let sumExplicitItemCost = 0;
				let hasExplicitItemCost = false;
				let totalBatchTokens = 0;
				let okCount = 0;
				let failCount = 0;

				for (const row of itemRows) {
					const res = byCustomId.get(String(row.custom_id));
					if (res?.ok) {
						okCount += 1;
						totalBatchTokens +=
							(res.usage?.inputTokens ?? 0) + (res.usage?.outputTokens ?? 0);
						if (typeof res.usage?.costUsd === "number") {
							hasExplicitItemCost = true;
							sumExplicitItemCost += res.usage.costUsd;
						}
					} else {
						failCount += 1;
					}
				}

				const jobLevelCost =
					typeof statusOut.actualCostUsd === "number"
						? statusOut.actualCostUsd
						: hasExplicitItemCost
							? sumExplicitItemCost
							: null;

				const completedAt = nowIso(evalNowMs());
				const casCompleted = await client.execute({
					sql: `UPDATE batch_jobs
					      SET status = 'completed',
					          completed_requests = ?,
					          failed_requests = ?,
					          actual_cost_usd = ?,
					          last_polled_at = ?,
					          completed_at = ?
					      WHERE batch_job_id = ?
					        AND status IN ('validating', 'in_progress', 'finalizing')`,
					args: [
						okCount,
						failCount,
						jobLevelCost,
						polledAt,
						completedAt,
						batchJobId,
					],
				});
				if (Number(casCompleted.rowsAffected ?? 0) !== 1) {
					continue;
				}

				const statements: InStatement[] = [];
				const transientFailedRows: Row[] = [];
				const newlyQuarantined: PollAndHydrateSummary["quarantinedItems"] = [];

				for (const row of itemRows) {
					const cid = String(row.custom_id);
					const res = byCustomId.get(cid);
					if (res?.ok) {
						const inTok = res.usage?.inputTokens ?? 0;
						const outTok = res.usage?.outputTokens ?? 0;
						let itemCost = res.usage?.costUsd;
						if (
							itemCost === undefined &&
							typeof statusOut.actualCostUsd === "number" &&
							okCount > 0
						) {
							itemCost =
								totalBatchTokens > 0
									? (statusOut.actualCostUsd * (inTok + outTok)) /
										totalBatchTokens
									: statusOut.actualCostUsd / okCount;
						}
						const effectiveUsage: BatchTokenUsage = {
							inputTokens: inTok,
							outputTokens: outTok,
							...(res.usage?.totalTokens !== undefined
								? { totalTokens: res.usage.totalTokens }
								: {}),
							...(res.usage?.cachedInputTokens !== undefined
								? { cachedInputTokens: res.usage.cachedInputTokens }
								: {}),
							...(res.usage?.reasoningTokens !== undefined
								? { reasoningTokens: res.usage.reasoningTokens }
								: {}),
							...(itemCost !== undefined ? { costUsd: itemCost } : {}),
						};
						const effectiveItem: BatchResultItem = {
							...res,
							...(res.providerObserved === undefined &&
							statusOut.providerObserved
								? { providerObserved: statusOut.providerObserved }
								: {}),
							usage: effectiveUsage,
						};
						statements.push({
							sql: `UPDATE batch_job_items
							      SET status = 'completed', response_json = ?, usage_json = ?, completed_at = ?
							      WHERE batch_job_id = ? AND custom_id = ?`,
							args: [
								stableStringify(effectiveItem),
								stableStringify(effectiveUsage),
								completedAt,
								batchJobId,
								cid,
							],
						});
					} else {
						const rawErrMsg =
							res?.error?.message ??
							"Item failed or was omitted in completed batch results";
						const classified = classifyError({
							code: res?.error?.code,
							statusCode: res?.error?.statusCode,
							message: rawErrMsg,
							...(typeof res?.error?.retryable === "boolean"
								? { isRetryable: res.error.retryable }
								: {}),
						});

						if (
							classified.class === "content_blocked" ||
							classified.class === "invalid_request" ||
							classified.class === "context_length_exceeded"
						) {
							statements.push({
								sql: `UPDATE batch_job_items
								      SET status = 'quarantined', error_code = ?, error_message = ?, completed_at = ?
								      WHERE batch_job_id = ? AND custom_id = ?`,
								args: [
									classified.class,
									rawErrMsg,
									completedAt,
									batchJobId,
									cid,
								],
							});
							newlyQuarantined.push({
								batchJobId,
								customId: cid,
								runId: String(row.run_id),
								itemKey: String(row.item_key),
								stageId: String(row.stage_id),
							});
						} else {
							const isTransientClass =
								classified.class === "rate_limited" ||
								classified.class === "upstream_error" ||
								classified.class === "timeout" ||
								classified.class === "network" ||
								classified.class === "provider_unavailable";
							if (isTransientClass) {
								transientFailedRows.push(row);
							}
							statements.push({
								sql: `UPDATE batch_job_items
								      SET status = 'failed', error_code = ?, error_message = ?, completed_at = ?
								      WHERE batch_job_id = ? AND custom_id = ?`,
								args: [
									res?.error?.code ??
										(isTransientClass ? classified.class : "batch_item_failed"),
									rawErrMsg,
									completedAt,
									batchJobId,
									cid,
								],
							});
						}
					}
				}

				if (statements.length > 0) {
					await client.batch(statements, "write");
				}
				summary.quarantinedItems.push(...newlyQuarantined);
				summary.completedJobIds.push(batchJobId);

				if (transientFailedRows.length > 0) {
					const waveNumber = Number(jobRow.wave_index ?? 1);
					const waveCountRes = await client.execute({
						sql: `SELECT COUNT(*) AS n FROM batch_jobs
						      WHERE pipeline_run_id = ? AND stage_id = ? AND wave_index = ?`,
						args: [
							String(jobRow.pipeline_run_id),
							String(jobRow.stage_id),
							waveNumber,
						],
					});
					const waveAttemptCount = Number(waveCountRes.rows[0]?.n ?? 1);
					if (waveAttemptCount < 2) {
						const retryChunk = await buildPendingChunkFromStoredItems(client, {
							batchJobId,
							pipelineId: String(jobRow.pipeline_id),
							endpoint: String(jobRow.endpoint) as BatchEndpointKind,
							transport,
							batchModelId: String(jobRow.batch_model_id),
							...(jobRow.provider_pin
								? { providerPin: String(jobRow.provider_pin) }
								: {}),
							itemRows: transientFailedRows,
						});
						if (retryChunk.length > 0) {
							const deferMs = computeJitteredBackoffMs(1, {
								baseMs: 2_000,
								maxMs: 10_000,
							});
							const reEnqueued = await persistAndSubmitBatchChunk(client, {
								chunk: retryChunk,
								transport,
								batchConfig: batchConfig ?? {},
								waveIndex: waveNumber,
								forceQueueForAdmission: true,
								deferUntilIso: new Date(evalNowMs() + deferMs).toISOString(),
								signal,
							});
							summary.resubmittedJobIds.push(reEnqueued.batchJobId);
							if (isOpenBatchStatus(reEnqueued.status)) {
								summary.stillOpenJobIds.push(reEnqueued.batchJobId);
							}
						}
					}
				}
				continue;
			}

			if (statusOut.status === "failed") {
				const knownCustomIds = itemRows.map((r) => String(r.custom_id));
				const batchWideConfigErr = isBatchWideConfigurationError(
					statusOut.error,
				);
				const singleOffendingId = batchWideConfigErr
					? undefined
					: ((statusOut.offendingCustomId &&
						knownCustomIds.includes(statusOut.offendingCustomId)
							? statusOut.offendingCustomId
							: undefined) ??
						extractOffendingCustomId(statusOut.error, knownCustomIds));
				const offendingIds = singleOffendingId
					? [singleOffendingId]
					: await extractOffendingCustomIdsByFailedMediaUrl(
							client,
							batchJobId,
							statusOut.error,
							knownCustomIds,
						);

				const completedAt = nowIso(evalNowMs());
				const endpoint = String(jobRow.endpoint) as BatchEndpointKind;

				if (offendingIds.length > 0) {
					const offendingSet = new Set(offendingIds);
					const casPoison = await client.execute({
						sql: `UPDATE batch_jobs
						      SET status = 'failed',
						          error = ?,
						          last_polled_at = ?,
						          completed_at = ?
						      WHERE batch_job_id = ?
						        AND status IN ('validating', 'in_progress', 'finalizing')`,
						args: [
							statusOut.error ??
								`Poison-pill request(s) ${offendingIds.join(", ")} quarantined`,
							polledAt,
							completedAt,
							batchJobId,
						],
					});
					if (Number(casPoison.rowsAffected ?? 0) !== 1) continue;

					const quarantineStatements: InStatement[] = offendingIds.map(
						(oid) => ({
							sql: `UPDATE batch_job_items
							      SET status = 'quarantined', error_code = 'content_blocked', error_message = ?, completed_at = ?
							      WHERE batch_job_id = ? AND custom_id = ?`,
							args: [
								statusOut.error ?? "Quarantined by batch content screening",
								completedAt,
								batchJobId,
								oid,
							],
						}),
					);
					const cleanRows = itemRows.filter(
						(r) => !offendingSet.has(String(r.custom_id)),
					);
					for (const crow of cleanRows) {
						quarantineStatements.push({
							sql: "UPDATE batch_job_items SET status = 'cancelled', completed_at = ? WHERE batch_job_id = ? AND custom_id = ?",
							args: [completedAt, batchJobId, String(crow.custom_id)],
						});
					}
					await client.batch(quarantineStatements, "write");

					for (const oid of offendingIds) {
						const offendingRow = itemRows.find(
							(r) => String(r.custom_id) === oid,
						);
						if (offendingRow) {
							summary.quarantinedItems.push({
								batchJobId,
								customId: oid,
								runId: String(offendingRow.run_id),
								itemKey: String(offendingRow.item_key),
								stageId: String(offendingRow.stage_id),
							});
						}
					}
					summary.failedJobIds.push(batchJobId);

					if (cleanRows.length > 0) {
						const cleanChunk = await buildPendingChunkFromStoredItems(client, {
							batchJobId,
							pipelineId: String(jobRow.pipeline_id),
							endpoint,
							transport,
							batchModelId: String(jobRow.batch_model_id),
							...(jobRow.provider_pin
								? { providerPin: String(jobRow.provider_pin) }
								: {}),
							itemRows: cleanRows,
						});
						const resubmitted = await persistAndSubmitBatchChunk(client, {
							chunk: cleanChunk,
							transport,
							batchConfig: batchConfig ?? {},
							waveIndex: Number(jobRow.wave_index ?? 1),
							signal,
						});
						summary.resubmittedJobIds.push(resubmitted.batchJobId);
						if (isOpenBatchStatus(resubmitted.status)) {
							summary.stillOpenJobIds.push(resubmitted.batchJobId);
						}
					}
					continue;
				}

				const providerLabel =
					statusOut.providerObserved ??
					(jobRow.provider_pin ? String(jobRow.provider_pin) : transportId);
				const rawFailMsg = statusOut.error ?? "Batch job failed";
				const attributedError = rawFailMsg.startsWith("[provider=")
					? rawFailMsg
					: `[provider=${providerLabel}] ${rawFailMsg}`;

				const modelRequested = String(jobRow.model_requested ?? "");
				const nextFallbackPin = await resolveNextUntriedFallbackPin(client, {
					batchConfig,
					jobRow,
					providerObserved: statusOut.providerObserved,
					completedRequests: Number(statusOut.completedRequests ?? 0),
					hasItems: itemRows.length > 0,
				});

				if (nextFallbackPin && itemRows.length > 0) {
					const reroutedNote = `${attributedError} → auto-rerouted to batch provider "${nextFallbackPin}"`;
					const casFailover = await client.execute({
						sql: `UPDATE batch_jobs
						      SET status = 'failed',
						          error = ?,
						          last_polled_at = ?,
						          completed_at = ?
						      WHERE batch_job_id = ?
						        AND status IN ('validating', 'in_progress', 'finalizing')`,
						args: [reroutedNote, polledAt, completedAt, batchJobId],
					});
					if (Number(casFailover.rowsAffected ?? 0) !== 1) continue;

					await client.execute({
						sql: `UPDATE batch_job_items
						      SET status = 'cancelled',
						          error_code = 'provider_rerouted',
						          error_message = ?,
						          completed_at = ?
						      WHERE batch_job_id = ?`,
						args: [reroutedNote, completedAt, batchJobId],
					});
					summary.failedJobIds.push(batchJobId);

					const reroutedBatchModelId = await resolveReroutedBatchModelId({
						batchConfig,
						transport,
						jobRow,
						modelRequested,
						nextFallbackPin,
					});
					const reroutedChunk = await buildPendingChunkFromStoredItems(client, {
						batchJobId,
						pipelineId: String(jobRow.pipeline_id),
						endpoint,
						transport,
						batchModelId: reroutedBatchModelId,
						providerPin: nextFallbackPin,
						itemRows,
					});
					const resubmitted = await persistAndSubmitBatchChunk(client, {
						chunk: reroutedChunk,
						transport,
						batchConfig: batchConfig ?? {},
						waveIndex: Number(jobRow.wave_index ?? 1),
						signal,
					});
					summary.resubmittedJobIds.push(resubmitted.batchJobId);
					if (isOpenBatchStatus(resubmitted.status)) {
						summary.stillOpenJobIds.push(resubmitted.batchJobId);
					}
					continue;
				}

				const casFailed = await client.execute({
					sql: `UPDATE batch_jobs
					      SET status = 'failed',
					          error = ?,
					          last_polled_at = ?,
					          completed_at = ?
					      WHERE batch_job_id = ?
					        AND status IN ('validating', 'in_progress', 'finalizing')`,
					args: [attributedError, polledAt, completedAt, batchJobId],
				});
				if (Number(casFailed.rowsAffected ?? 0) !== 1) continue;

				await client.execute({
					sql: `UPDATE batch_job_items
					      SET status = 'failed',
					          error_code = 'batch_failed',
					          error_message = ?,
					          completed_at = ?
					      WHERE batch_job_id = ?`,
					args: [attributedError, completedAt, batchJobId],
				});
				summary.failedJobIds.push(batchJobId);
				continue;
			}

			const terminalAt = nowIso(evalNowMs());
			const nextItemStatus =
				statusOut.status === "cancelled" ? "cancelled" : "failed";
			const casTerminal = await client.execute({
				sql: `UPDATE batch_jobs
				      SET status = ?,
				          error = COALESCE(?, error),
				          last_polled_at = ?,
				          completed_at = ?
				      WHERE batch_job_id = ?
				        AND status IN ('validating', 'in_progress', 'finalizing')`,
				args: [
					statusOut.status,
					statusOut.error ?? null,
					polledAt,
					terminalAt,
					batchJobId,
				],
			});
			if (Number(casTerminal.rowsAffected ?? 0) !== 1) continue;

			await client.execute({
				sql: `UPDATE batch_job_items
				      SET status = ?,
				          error_message = COALESCE(?, error_message),
				          completed_at = ?
				      WHERE batch_job_id = ? AND status IN ('pending', 'submitted')`,
				args: [
					nextItemStatus,
					statusOut.error ?? `Batch job ${statusOut.status}`,
					terminalAt,
					batchJobId,
				],
			});
			summary.failedJobIds.push(batchJobId);
		} catch (jobErr) {
			const classified = classifyError(jobErr);
			if (signal?.aborted && classified.class === "abort") {
				throw jobErr;
			}
			const errNowMs = evalNowMs();
			const errPolledAt = nowIso(errNowMs);
			const errMsg = jobErr instanceof Error ? jobErr.message : String(jobErr);

			const expCheck = evaluateBatchExpiration(
				jobRow,
				undefined,
				errNowMs,
				maxLifetimeMs,
			);
			if (expCheck.expired) {
				await expireJobWithOptionalFailover({
					jobRow,
					batchJobId,
					externalBatchId,
					transport,
					reason: `${expCheck.reason} (last error: ${errMsg})`,
					polledAt: errPolledAt,
					completedRequests: Number(jobRow.completed_requests ?? 0),
				});
				continue;
			}

			if (isNetworkConnectivityError(jobErr)) {
				await client.execute({
					sql: `UPDATE batch_jobs
					      SET last_polled_at = ?,
					          error = ?
					      WHERE batch_job_id = ?
					        AND status IN ('validating', 'in_progress', 'finalizing')`,
					args: [errPolledAt, errMsg, batchJobId],
				});
				summary.stillOpenJobIds.push(batchJobId);
				summary.pollErrors?.push({
					batchJobId,
					error: errMsg,
					transient: true,
				});
				continue;
			}

			const casDeterministicFail = await client.execute({
				sql: `UPDATE batch_jobs
				      SET status = 'failed',
				          error = ?,
				          last_polled_at = ?,
				          completed_at = ?
				      WHERE batch_job_id = ?
				        AND status IN ('validating', 'in_progress', 'finalizing')`,
				args: [errMsg, errPolledAt, errPolledAt, batchJobId],
			});
			if (Number(casDeterministicFail.rowsAffected ?? 0) === 1) {
				await client.execute({
					sql: `UPDATE batch_job_items
					      SET status = 'failed',
					          error_code = ?,
					          error_message = ?,
					          completed_at = ?
					      WHERE batch_job_id = ? AND status IN ('pending', 'submitted')`,
					args: [classified.class, errMsg, errPolledAt, batchJobId],
				});
				summary.failedJobIds.push(batchJobId);
			}
			summary.pollErrors?.push({
				batchJobId,
				error: errMsg,
				transient: false,
			});
		}
	}

	// Always drain global workspace `'collecting'` batches when slots open up,
	// without restricting by `pipelineRunId`!
	const postAdmitted = await admitQueuedBatchJobs({
		client,
		batchConfig,
		transportOverride,
		...(options.batchJobId ? { batchJobId: options.batchJobId } : {}),
		...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
		...(signal ? { signal } : {}),
	});
	for (const job of postAdmitted) {
		summary.admittedJobIds?.push(job.batchJobId);
		if (
			isOpenBatchStatus(job.status) &&
			!summary.stillOpenJobIds.includes(job.batchJobId)
		) {
			summary.stillOpenJobIds.push(job.batchJobId);
		}
	}

	return summary;
}
