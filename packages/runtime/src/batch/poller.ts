/**
 * Remote batch poller, result downloader, cost prorater, validation/screening
 * poison-pill quarantine, and `fallbackProviderPins` auto-failover.
 */
import { stableStringify } from "@aqven/core";
import type { Client, InStatement } from "@libsql/client";
import {
	type AdmitQueuedBatchJobsOptions,
	admitQueuedBatchJobs,
	buildPendingChunkFromStoredItems,
	loadBatchRequestBodiesInSlices,
} from "./admission";
import {
	extractOffendingCustomId,
	persistAndSubmitBatchChunk,
} from "./collector";
import { candidateProvidersForModel, resolveTransportById } from "./router";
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
	loadBatchRequestBodiesInSlices,
	type AdmitQueuedBatchJobsOptions,
};

function nowIso(): string {
	return new Date().toISOString();
}

function isOpenBatchStatus(status: string): boolean {
	return (
		status === "collecting" ||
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
	signal?: AbortSignal;
}

export interface PollAndHydrateSummary {
	polledCount: number;
	completedJobIds: string[];
	stillOpenJobIds: string[];
	failedJobIds: string[];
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

export async function pollAndHydrateBatchJobs(
	options: PollAndHydrateBatchJobsOptions,
): Promise<PollAndHydrateSummary> {
	const { client, batchConfig, transportOverride, signal } = options;

	const preAdmitted = await admitQueuedBatchJobs(options);

	const clauses = ["status IN ('validating', 'in_progress', 'finalizing')"];
	const args: Array<string> = [];
	if (options.pipelineRunId) {
		clauses.push("(pipeline_run_id = ? OR pipeline_run_id LIKE ?)");
		args.push(options.pipelineRunId, `${options.pipelineRunId}%`);
	}
	if (options.batchJobId) {
		clauses.push("(batch_job_id = ? OR batch_job_id LIKE ?)");
		args.push(options.batchJobId, `${options.batchJobId}%`);
	}

	const openJobs = (
		await client.execute({
			sql: `SELECT batch_job_id, pipeline_run_id, pipeline_id, stage_id, wave_index,
			             transport_id, external_batch_id, endpoint, model_requested,
			             batch_model_id, provider_pin, status, total_requests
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
		quarantinedItems: [],
		resubmittedJobIds: [],
		admittedJobIds: preAdmitted.map((r) => r.batchJobId),
	};

	for (const jobRow of openJobs) {
		const batchJobId = String(jobRow.batch_job_id);
		const transportId = String(jobRow.transport_id);
		const externalBatchId = jobRow.external_batch_id
			? String(jobRow.external_batch_id)
			: "";
		const transport = resolveTransportById(
			transportId,
			batchConfig,
			transportOverride,
		);
		if (!transport || !externalBatchId) {
			summary.stillOpenJobIds.push(batchJobId);
			continue;
		}

		const statusOut = await transport.getBatchStatus(externalBatchId, {
			...(signal ? { signal } : {}),
		});
		const polledAt = nowIso();

		if (
			statusOut.status === "validating" ||
			statusOut.status === "in_progress" ||
			statusOut.status === "finalizing"
		) {
			await client.execute({
				sql: `UPDATE batch_jobs
				      SET status = ?,
				          completed_requests = COALESCE(?, completed_requests),
				          failed_requests = COALESCE(?, failed_requests),
				          actual_cost_usd = COALESCE(?, actual_cost_usd),
				          expires_at = COALESCE(?, expires_at),
				          last_polled_at = ?
				      WHERE batch_job_id = ?`,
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

			const completedAt = nowIso();
			const statements: InStatement[] = [];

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
						...(res.providerObserved === undefined && statusOut.providerObserved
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
					statements.push({
						sql: `UPDATE batch_job_items
						      SET status = 'failed', error_code = ?, error_message = ?, completed_at = ?
						      WHERE batch_job_id = ? AND custom_id = ?`,
						args: [
							res?.error?.code ?? "batch_item_failed",
							res?.error?.message ??
								"Item failed or was omitted in completed batch results",
							completedAt,
							batchJobId,
							cid,
						],
					});
				}
			}

			statements.push({
				sql: `UPDATE batch_jobs
				      SET status = 'completed', completed_requests = ?, failed_requests = ?,
				          actual_cost_usd = ?, last_polled_at = ?, completed_at = ?
				      WHERE batch_job_id = ?`,
				args: [
					okCount,
					failCount,
					jobLevelCost,
					polledAt,
					completedAt,
					batchJobId,
				],
			});

			await client.batch(statements, "write");
			summary.completedJobIds.push(batchJobId);
			continue;
		}

		if (statusOut.status === "failed") {
			const knownCustomIds = itemRows.map((r) => String(r.custom_id));
			const offendingId =
				(statusOut.offendingCustomId &&
				knownCustomIds.includes(statusOut.offendingCustomId)
					? statusOut.offendingCustomId
					: undefined) ??
				extractOffendingCustomId(statusOut.error, knownCustomIds);

			const completedAt = nowIso();
			const endpoint = String(jobRow.endpoint) as BatchEndpointKind;

			if (offendingId) {
				const offendingRow = itemRows.find(
					(r) => String(r.custom_id) === offendingId,
				);
				await client.batch(
					[
						{
							sql: "UPDATE batch_jobs SET status = 'failed', error = ?, last_polled_at = ?, completed_at = ? WHERE batch_job_id = ?",
							args: [
								statusOut.error ??
									`Poison-pill request ${offendingId} quarantined`,
								polledAt,
								completedAt,
								batchJobId,
							],
						},
						{
							sql: `UPDATE batch_job_items
							      SET status = 'quarantined', error_code = 'content_blocked', error_message = ?, completed_at = ?
							      WHERE batch_job_id = ? AND custom_id = ?`,
							args: [
								statusOut.error ?? "Quarantined by batch content screening",
								completedAt,
								batchJobId,
								offendingId,
							],
						},
						{
							sql: "UPDATE batch_job_items SET status = 'cancelled', completed_at = ? WHERE batch_job_id = ? AND custom_id != ?",
							args: [completedAt, batchJobId, offendingId],
						},
					],
					"write",
				);

				if (offendingRow) {
					summary.quarantinedItems.push({
						batchJobId,
						customId: offendingId,
						runId: String(offendingRow.run_id),
						itemKey: String(offendingRow.item_key),
						stageId: String(offendingRow.stage_id),
					});
				}
				summary.failedJobIds.push(batchJobId);

				const cleanRows = itemRows.filter(
					(r) => String(r.custom_id) !== offendingId,
				);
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
			const configuredCandidates = candidateProvidersForModel(
				batchConfig,
				modelRequested,
			);
			let nextFallbackPin: string | undefined;
			if (
				itemRows.length > 0 &&
				Number(statusOut.completedRequests ?? 0) === 0 &&
				configuredCandidates.length > 0
			) {
				const triedRows = (
					await client.execute({
						sql: `SELECT DISTINCT LOWER(TRIM(provider_pin)) AS pin
						      FROM batch_jobs
						      WHERE pipeline_run_id = ? AND stage_id = ? AND wave_index = ? AND model_requested = ?
						        AND provider_pin IS NOT NULL`,
						args: [
							String(jobRow.pipeline_run_id),
							String(jobRow.stage_id),
							Number(jobRow.wave_index ?? 1),
							modelRequested,
						],
					})
				).rows;
				const triedPins = new Set<string>(
					triedRows
						.map((r) => (r.pin != null ? String(r.pin) : ""))
						.filter(Boolean),
				);
				if (jobRow.provider_pin) {
					triedPins.add(String(jobRow.provider_pin).trim().toLowerCase());
				}
				if (statusOut.providerObserved) {
					triedPins.add(statusOut.providerObserved.trim().toLowerCase());
				}
				nextFallbackPin = configuredCandidates.find(
					(cand) => !triedPins.has(cand.toLowerCase()),
				);
			}

			if (nextFallbackPin && itemRows.length > 0) {
				const reroutedNote = `${attributedError} → auto-rerouted to batch provider "${nextFallbackPin}"`;
				await client.batch(
					[
						{
							sql: "UPDATE batch_jobs SET status = 'failed', error = ?, last_polled_at = ?, completed_at = ? WHERE batch_job_id = ?",
							args: [reroutedNote, polledAt, completedAt, batchJobId],
						},
						{
							sql: "UPDATE batch_job_items SET status = 'cancelled', error_code = 'provider_rerouted', error_message = ?, completed_at = ? WHERE batch_job_id = ?",
							args: [reroutedNote, completedAt, batchJobId],
						},
					],
					"write",
				);
				summary.failedJobIds.push(batchJobId);

				const reroutedBatchModelId = transport.resolveBatchModelId
					? transport.resolveBatchModelId(modelRequested, nextFallbackPin)
					: modelRequested;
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

			await client.batch(
				[
					{
						sql: "UPDATE batch_jobs SET status = 'failed', error = ?, last_polled_at = ?, completed_at = ? WHERE batch_job_id = ?",
						args: [attributedError, polledAt, completedAt, batchJobId],
					},
					{
						sql: "UPDATE batch_job_items SET status = 'failed', error_code = 'batch_failed', error_message = ?, completed_at = ? WHERE batch_job_id = ?",
						args: [attributedError, completedAt, batchJobId],
					},
				],
				"write",
			);
			summary.failedJobIds.push(batchJobId);
			continue;
		}

		const terminalAt = nowIso();
		const nextItemStatus =
			statusOut.status === "cancelled" ? "cancelled" : "failed";
		await client.batch(
			[
				{
					sql: "UPDATE batch_jobs SET status = ?, error = COALESCE(?, error), last_polled_at = ?, completed_at = ? WHERE batch_job_id = ?",
					args: [
						statusOut.status,
						statusOut.error ?? null,
						polledAt,
						terminalAt,
						batchJobId,
					],
				},
				{
					sql: `UPDATE batch_job_items
					      SET status = ?, error_message = COALESCE(?, error_message), completed_at = ?
					      WHERE batch_job_id = ? AND status IN ('pending', 'submitted')`,
					args: [
						nextItemStatus,
						statusOut.error ?? `Batch job ${statusOut.status}`,
						terminalAt,
						batchJobId,
					],
				},
			],
			"write",
		);
		summary.failedJobIds.push(batchJobId);
	}

	const postAdmitted = await admitQueuedBatchJobs(options);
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
