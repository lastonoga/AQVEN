/**
 * Batch result hydration (`BatchResultItem` -> AI SDK v6 `LanguageModelV3GenerateResult`)
 * and SQLite `batch_job_items` lookup (`completed` / `quarantined` / `in_flight` / `missing`).
 */
import type { Client } from "@libsql/client";
import type {
	AqvenBatchConfig,
	BatchResultItem,
	BatchTokenUsage,
} from "./types";

export type UnifiedFinishReason =
	| "stop"
	| "length"
	| "content-filter"
	| "tool-calls"
	| "error"
	| "other";

export function mapBatchFinishReason(rawReason: string | undefined): {
	unified: UnifiedFinishReason;
	raw: string;
} {
	const raw = rawReason && rawReason.length > 0 ? rawReason : "stop";
	const normalized = raw.toLowerCase();
	if (normalized === "stop" || normalized === "end_turn") {
		return { unified: "stop", raw };
	}
	if (normalized === "length" || normalized === "max_tokens") {
		return { unified: "length", raw };
	}
	if (normalized === "content-filter" || normalized === "content_filter") {
		return { unified: "content-filter", raw };
	}
	if (
		normalized === "tool-calls" ||
		normalized === "tool_calls" ||
		normalized === "tool_use"
	) {
		return { unified: "tool-calls", raw };
	}
	if (normalized === "error") {
		return { unified: "error", raw };
	}
	return { unified: "other", raw };
}

export function hydrateBatchResultToGenerateResult(
	item: BatchResultItem,
	meta: {
		batchJobId: string;
		externalBatchId?: string;
		customId: string;
		batchModelId: string;
		providerPin?: string;
		dedupAttempt?: boolean;
		sourceAttemptId?: string;
	},
): Record<string, unknown> {
	const inTotal = item.usage?.inputTokens ?? 0;
	const inCached = item.usage?.cachedInputTokens;
	const outTotal = item.usage?.outputTokens ?? 0;
	const outReasoning = item.usage?.reasoningTokens;
	const costUsd = item.usage?.costUsd;
	const providerObserved = item.providerObserved ?? meta.providerPin;

	return {
		content: [{ type: "text" as const, text: item.text ?? "" }],
		finishReason: mapBatchFinishReason(item.finishReason),
		usage: {
			inputTokens: {
				total: inTotal,
				noCache:
					inCached !== undefined ? Math.max(0, inTotal - inCached) : inTotal,
				cacheRead: inCached,
				cacheWrite: undefined,
			},
			outputTokens: {
				total: outTotal,
				text:
					outReasoning !== undefined
						? Math.max(0, outTotal - outReasoning)
						: outTotal,
				reasoning: outReasoning,
			},
			raw: {
				...(costUsd !== undefined ? { cost: costUsd } : {}),
				batchJobId: meta.batchJobId,
				...(meta.externalBatchId
					? { externalBatchId: meta.externalBatchId }
					: {}),
				customId: meta.customId,
			},
		},
		warnings: [],
		response: {
			id: `${meta.batchJobId}:${meta.customId}`,
			timestamp: new Date(),
			modelId: item.modelObserved ?? meta.batchModelId,
		},
		providerMetadata: {
			openrouter: {
				...(providerObserved ? { provider: providerObserved } : {}),
				...(costUsd !== undefined ? { usage: { cost: costUsd } } : {}),
			},
			aqven: {
				batchJobId: meta.batchJobId,
				...(meta.externalBatchId
					? { externalBatchId: meta.externalBatchId }
					: {}),
				customId: meta.customId,
				...(meta.dedupAttempt ? { dedupAttempt: true } : {}),
				...(meta.sourceAttemptId
					? { sourceAttemptId: meta.sourceAttemptId }
					: {}),
			},
		},
	};
}

export type BatchItemLookupOutcome =
	| {
			readonly kind: "completed";
			readonly batchJobId: string;
			readonly customId: string;
			readonly generateResult: Record<string, unknown>;
	  }
	| {
			readonly kind: "force_sync_fallback";
			readonly reason: "quarantined" | "failed";
			readonly batchJobId: string;
			readonly customId: string;
	  }
	| {
			readonly kind: "in_flight";
			readonly batchJobId: string;
			readonly customId: string;
	  }
	| {
			readonly kind: "missing";
	  };

const ACTIVE_BATCH_JOB_STATUSES = new Set([
	"collecting",
	"submitting",
	"validating",
	"in_progress",
	"finalizing",
]);

export async function findCompletedBatchItem(
	client: Client,
	input: {
		runId: string;
		stageId: string;
		requestHash: string;
		batchModelId?: string;
		consumedBatchItemsInPass?: Set<string>;
		onBatchFail?: AqvenBatchConfig["onBatchFail"];
	},
): Promise<BatchItemLookupOutcome> {
	const rows = (
		await client.execute({
			sql: `SELECT i.batch_job_id, i.custom_id, i.status, i.response_json, i.usage_json,
			             j.external_batch_id, j.batch_model_id, j.provider_pin, j.status AS job_status
			      FROM batch_job_items i
			      JOIN batch_jobs j ON j.batch_job_id = i.batch_job_id
			      WHERE i.run_id = ? AND i.stage_id = ? AND i.request_hash = ?
			      ORDER BY i.rowid DESC`,
			args: [input.runId, input.stageId, input.requestHash],
		})
	).rows;

	if (rows.length === 0) {
		return { kind: "missing" };
	}

	const completedRow = rows.find(
		(r) => String(r.status) === "completed" && r.response_json != null,
	);
	if (completedRow) {
		const batchJobId = String(completedRow.batch_job_id);
		const customId = String(completedRow.custom_id);
		const externalBatchId = completedRow.external_batch_id
			? String(completedRow.external_batch_id)
			: undefined;
		const batchModelId = String(
			completedRow.batch_model_id ?? input.batchModelId ?? "unknown",
		);
		const providerPin = completedRow.provider_pin
			? String(completedRow.provider_pin)
			: undefined;

		const parsedResponse = JSON.parse(
			String(completedRow.response_json),
		) as BatchResultItem;
		const parsedUsage = completedRow.usage_json
			? (JSON.parse(String(completedRow.usage_json)) as BatchTokenUsage)
			: parsedResponse.usage;
		const itemWithUsage: BatchResultItem = parsedUsage
			? { ...parsedResponse, usage: parsedUsage }
			: parsedResponse;

		const passKey = `${batchJobId}::${customId}`;
		let dedupAttempt = false;
		let sourceAttemptId: string | undefined;
		if (!input.consumedBatchItemsInPass?.has(passKey)) {
			const existingAttempt = await client.execute({
				sql: `SELECT attempt_id FROM attempts
				      WHERE run_id = ? AND status IN ('ok', 'retried', 'error')
				        AND json_extract(usage_json, '$.raw.batchJobId') = ?
				        AND json_extract(usage_json, '$.raw.customId') = ?
				      ORDER BY attempt_seq DESC
				      LIMIT 1`,
				args: [input.runId, batchJobId, customId],
			});
			if (existingAttempt.rows.length > 0) {
				dedupAttempt = true;
				const rawId = existingAttempt.rows[0]?.attempt_id;
				if (typeof rawId === "string" && rawId.length > 0) {
					sourceAttemptId = rawId;
				}
			}
			input.consumedBatchItemsInPass?.add(passKey);
		}

		return {
			kind: "completed",
			batchJobId,
			customId,
			generateResult: hydrateBatchResultToGenerateResult(itemWithUsage, {
				batchJobId,
				externalBatchId,
				customId,
				batchModelId,
				providerPin,
				dedupAttempt,
				sourceAttemptId,
			}),
		};
	}

	const quarantinedRow = rows.find((r) => String(r.status) === "quarantined");
	if (quarantinedRow) {
		return {
			kind: "force_sync_fallback",
			reason: "quarantined",
			batchJobId: String(quarantinedRow.batch_job_id),
			customId: String(quarantinedRow.custom_id),
		};
	}

	const inFlightRow = rows.find(
		(r) =>
			ACTIVE_BATCH_JOB_STATUSES.has(String(r.job_status)) &&
			(String(r.status) === "pending" || String(r.status) === "submitted"),
	);
	if (inFlightRow) {
		return {
			kind: "in_flight",
			batchJobId: String(inFlightRow.batch_job_id),
			customId: String(inFlightRow.custom_id),
		};
	}

	const latest = rows[0];
	if (
		latest &&
		String(latest.status) === "failed" &&
		input.onBatchFail === "fallback_sync"
	) {
		return {
			kind: "force_sync_fallback",
			reason: "failed",
			batchJobId: String(latest.batch_job_id),
			customId: String(latest.custom_id),
		};
	}

	return { kind: "missing" };
}
