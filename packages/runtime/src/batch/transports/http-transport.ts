/**
 * Generic zero-dependency REST `/v1/batches` transport (`createHttpBatchTransport`),
 * ordered streaming-friendly submission body serializer, and multi-format result
 * row normalizer.
 */
import {
	computeJitteredBackoffMs,
	isNetworkConnectivityError,
} from "@aqven/core";
import type { BatchJobStatus } from "@aqven/db";
import { BatchExecutionError } from "../../errors";
import { extractOffendingCustomId } from "../collector";
import type {
	BatchEndpointKind,
	BatchRequestItem,
	BatchResultItem,
	BatchStatusOutput,
	BatchSubmitInput,
	BatchSubmitOutput,
	BatchTransport,
	BatchTransportCapabilities,
} from "../types";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const DEFAULT_SUBMIT_TIMEOUT_MS = 180_000;
const DEFAULT_STATUS_TIMEOUT_MS = 30_000;
const DEFAULT_RESULTS_PAGE_TIMEOUT_MS = 120_000;
const DEFAULT_CANCEL_TIMEOUT_MS = 15_000;
const DEFAULT_CHUNK_IDLE_TIMEOUT_MS = 30_000;
const MAX_RESULTS_PAGE_ATTEMPTS = 3;

export interface HttpBatchTransportOptions {
	id?: string;
	baseUrl: string;
	apiKey?: string | (() => string | undefined);
	headers?: Record<string, string>;
	capabilities: BatchTransportCapabilities;
	supportsModel?: BatchTransport["supportsModel"];
	resolveBatchModelId?: BatchTransport["resolveBatchModelId"];
	buildProviderField?: (providerPin: string) => Record<string, unknown>;
	fetch?: typeof globalThis.fetch;
	submitTimeoutMs?: number;
	statusTimeoutMs?: number;
	resultsPageTimeoutMs?: number;
	cancelTimeoutMs?: number;
	chunkIdleTimeoutMs?: number;
}

export function normalizeRemoteBatchStatus(
	raw: unknown,
	options?: { hasErrorPayload?: boolean; settling?: boolean },
): Exclude<BatchJobStatus, "collecting" | "submitting"> {
	const s = String(raw ?? "")
		.trim()
		.toLowerCase();
	if (s === "validating" || s === "pending_validation") return "validating";
	if (
		s === "in_progress" ||
		s === "queued" ||
		s === "running" ||
		s === "processing"
	) {
		return "in_progress";
	}
	if (s === "finalizing") return "finalizing";
	if (s === "cancelling" || s === "canceling") {
		return options?.settling ? "finalizing" : "cancelled";
	}
	if (
		s === "completed" ||
		s === "succeeded" ||
		(s === "ended" && !options?.hasErrorPayload)
	) {
		return "completed";
	}
	if (s === "failed" || s === "errored" || s === "error" || s === "rejected") {
		return "failed";
	}
	if (s === "expired" || s === "timed_out" || s === "timeout") {
		return "expired";
	}
	if (s === "cancelled" || s === "canceled" || s === "aborted") {
		return "cancelled";
	}
	if (options?.hasErrorPayload) {
		return "failed";
	}
	if (s.length === 0) {
		throw new BatchExecutionError(
			"Batch provider response omitted required batch status field",
			{ code: "invalid_batch_status", retryable: false },
		);
	}
	throw new BatchExecutionError(
		`Unrecognized remote batch status "${String(raw)}"`,
		{ code: "unknown_batch_status", retryable: false },
	);
}

function composeRequestSignal(
	callerSignal: AbortSignal | undefined,
	timeoutMs: number,
): AbortSignal {
	const timeoutSignal = AbortSignal.timeout(Math.max(50, timeoutMs));
	return callerSignal
		? AbortSignal.any([callerSignal, timeoutSignal])
		: timeoutSignal;
}

function isRetryableHttpStatus(status: number): boolean {
	return status === 408 || status === 425 || status === 429 || status >= 500;
}

async function readResponseTextWithChunkIdleTimeout(
	resp: Response,
	idleTimeoutMs: number,
	signal?: AbortSignal,
): Promise<string> {
	const effectiveIdleMs = Math.max(50, idleTimeoutMs);
	const makeIdleTimer = () => {
		let handle: ReturnType<typeof setTimeout> | undefined;
		const promise = new Promise<never>((_, reject) => {
			handle = setTimeout(() => {
				reject(
					new BatchExecutionError(
						`Batch HTTP response body stream timed out after ${effectiveIdleMs}ms idle`,
						{
							code: "timeout",
							retryable: true,
							httpStatus: 408,
						},
					),
				);
			}, effectiveIdleMs);
			handle.unref?.();
		});
		return {
			promise,
			clear: () => {
				if (handle !== undefined) clearTimeout(handle);
			},
		};
	};

	const stream = resp.body;
	if (!stream || typeof stream.getReader !== "function") {
		const idle = makeIdleTimer();
		try {
			if (typeof resp.text === "function") {
				return await Promise.race([resp.text(), idle.promise]);
			}
			if (typeof resp.json === "function") {
				const parsed = await Promise.race([resp.json(), idle.promise]);
				return JSON.stringify(parsed);
			}
			return "";
		} finally {
			idle.clear();
		}
	}

	const reader = stream.getReader();
	const decoder = new TextDecoder("utf-8");
	const chunks: string[] = [];
	try {
		for (;;) {
			if (signal?.aborted) {
				await reader.cancel(signal.reason).catch(() => {});
				throw signal.reason instanceof Error
					? signal.reason
					: new BatchExecutionError("Batch response body read aborted", {
							code: "abort",
							retryable: false,
						});
			}
			const idle = makeIdleTimer();
			let step: ReadableStreamReadResult<Uint8Array>;
			try {
				step = await Promise.race([reader.read(), idle.promise]);
			} catch (err) {
				await reader.cancel().catch(() => {});
				throw err;
			} finally {
				idle.clear();
			}
			if (step.done) break;
			if (step.value) {
				chunks.push(decoder.decode(step.value, { stream: true }));
			}
		}
		const tail = decoder.decode();
		if (tail.length > 0) chunks.push(tail);
		return chunks.join("");
	} finally {
		reader.releaseLock();
	}
}

function toIsoTimestamp(value: unknown): string | undefined {
	if (typeof value === "string" && value.length > 0) return value;
	if (typeof value === "number" && Number.isFinite(value) && value > 0) {
		const ms = value < 10_000_000_000 ? value * 1000 : value;
		return new Date(ms).toISOString();
	}
	return undefined;
}

export function normalizeRawBatchResultRow(raw: unknown): BatchResultItem {
	const row = isPlainRecord(raw) ? raw : {};
	const customId = String(row.customId ?? row.custom_id ?? "");
	const errObj = isPlainRecord(row.error) ? row.error : undefined;
	const respObj = isPlainRecord(row.response) ? row.response : undefined;
	const statusCode =
		typeof respObj?.statusCode === "number"
			? respObj.statusCode
			: typeof respObj?.status_code === "number"
				? respObj.status_code
				: undefined;

	if (errObj || (statusCode !== undefined && statusCode >= 400)) {
		const bodyErr =
			isPlainRecord(respObj?.body) && isPlainRecord(respObj.body.error)
				? respObj.body.error
				: undefined;
		return {
			customId,
			ok: false,
			rawResponse: raw,
			error: {
				code: String(
					errObj?.errorType ??
						errObj?.error_type ??
						errObj?.type ??
						bodyErr?.code ??
						bodyErr?.type ??
						"batch_item_error",
				),
				...(statusCode !== undefined ? { statusCode } : {}),
				message: String(
					errObj?.message ??
						bodyErr?.message ??
						`Batch item failed (HTTP ${String(statusCode ?? "error")})`,
				),
			},
		};
	}

	const body = isPlainRecord(respObj?.body) ? respObj.body : row;
	const choices = Array.isArray(body.choices) ? body.choices : undefined;
	const firstChoice =
		choices && choices.length > 0 && isPlainRecord(choices[0])
			? choices[0]
			: undefined;
	const message = isPlainRecord(firstChoice?.message)
		? firstChoice.message
		: undefined;

	let text: string | undefined;
	if (typeof message?.content === "string") {
		text = message.content;
	} else if (Array.isArray(body.content)) {
		text = body.content
			.map((block) =>
				isPlainRecord(block) && typeof block.text === "string"
					? block.text
					: "",
			)
			.join("");
	} else if (typeof body.output_text === "string") {
		text = body.output_text;
	}

	const finishReason =
		typeof firstChoice?.finishReason === "string"
			? firstChoice.finishReason
			: typeof firstChoice?.finish_reason === "string"
				? firstChoice.finish_reason
				: typeof body.stopReason === "string"
					? body.stopReason
					: typeof body.stop_reason === "string"
						? body.stop_reason
						: "stop";

	const usageRec = isPlainRecord(body.usage) ? body.usage : undefined;
	const promptDetails = isPlainRecord(
		usageRec?.promptTokensDetails ?? usageRec?.prompt_tokens_details,
	)
		? ((usageRec?.promptTokensDetails ??
				usageRec?.prompt_tokens_details) as Record<string, unknown>)
		: undefined;
	const completionDetails = isPlainRecord(
		usageRec?.completionTokensDetails ?? usageRec?.completion_tokens_details,
	)
		? ((usageRec?.completionTokensDetails ??
				usageRec?.completion_tokens_details) as Record<string, unknown>)
		: undefined;

	const inputTokens = Number(
		usageRec?.promptTokens ??
			usageRec?.prompt_tokens ??
			usageRec?.inputTokens ??
			usageRec?.input_tokens ??
			0,
	);
	const outputTokens = Number(
		usageRec?.completionTokens ??
			usageRec?.completion_tokens ??
			usageRec?.outputTokens ??
			usageRec?.output_tokens ??
			0,
	);
	const totalTokens = Number(
		usageRec?.totalTokens ??
			usageRec?.total_tokens ??
			inputTokens + outputTokens,
	);
	const cachedRaw =
		promptDetails?.cachedTokens ??
		promptDetails?.cached_tokens ??
		usageRec?.cacheReadInputTokens ??
		usageRec?.cache_read_input_tokens;
	const reasoningRaw =
		completionDetails?.reasoningTokens ?? completionDetails?.reasoning_tokens;
	const costRaw = usageRec?.cost;

	return {
		customId,
		ok: true,
		...(text !== undefined ? { text } : {}),
		rawResponse: raw,
		finishReason,
		...(typeof body.model === "string" ? { modelObserved: body.model } : {}),
		...(typeof body.provider === "string"
			? { providerObserved: body.provider }
			: {}),
		usage: {
			inputTokens,
			outputTokens,
			totalTokens,
			...(typeof cachedRaw === "number"
				? { cachedInputTokens: cachedRaw }
				: {}),
			...(typeof reasoningRaw === "number"
				? { reasoningTokens: reasoningRaw }
				: {}),
			...(typeof costRaw === "number" ? { costUsd: costRaw } : {}),
		},
	};
}

/**
 * Serialize a `/v1/batches` submission body guaranteeing metadata keys
 * (`endpoint`, `model`, `provider`, `completion_window`, `callback_url`)
 * appear BEFORE `requests` on the wire (required by streaming batch parsers).
 */
export function serializeOrderedBatchSubmitBody(input: {
	endpoint: BatchEndpointKind;
	model: string;
	provider?: Record<string, unknown>;
	completionWindow: string;
	callbackUrl?: string;
	requests: readonly BatchRequestItem[];
}): string {
	const headerEntries: Array<[string, unknown]> = [
		["endpoint", input.endpoint],
		["model", input.model],
	];
	if (input.provider) {
		headerEntries.push(["provider", input.provider]);
	}
	headerEntries.push(["completion_window", input.completionWindow]);
	if (input.callbackUrl) {
		headerEntries.push(["callback_url", input.callbackUrl]);
	}
	const headerPrefix = headerEntries
		.map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`)
		.join(",");
	const requestsJson = input.requests
		.map((r) => {
			const bodyJson =
				typeof r.requestJson === "string" && r.requestJson.length > 0
					? r.requestJson
					: JSON.stringify(r.body);
			return `{"custom_id":${JSON.stringify(r.customId)},"body":${bodyJson}}`;
		})
		.join(",");
	return `{${headerPrefix},"requests":[${requestsJson}]}`;
}

export function createHttpBatchTransport(
	options: HttpBatchTransportOptions,
): BatchTransport {
	const id = options.id ?? "http-batch";
	const baseUrl = options.baseUrl.replace(/\/+$/, "");
	const fetchFn = options.fetch ?? globalThis.fetch;
	const submitTimeoutMs = options.submitTimeoutMs ?? DEFAULT_SUBMIT_TIMEOUT_MS;
	const statusTimeoutMs = options.statusTimeoutMs ?? DEFAULT_STATUS_TIMEOUT_MS;
	const resultsPageTimeoutMs =
		options.resultsPageTimeoutMs ?? DEFAULT_RESULTS_PAGE_TIMEOUT_MS;
	const cancelTimeoutMs = options.cancelTimeoutMs ?? DEFAULT_CANCEL_TIMEOUT_MS;
	const chunkIdleTimeoutMs =
		options.chunkIdleTimeoutMs ?? DEFAULT_CHUNK_IDLE_TIMEOUT_MS;

	const buildHeaders = (
		jsonBody = false,
		extraHeaders?: Record<string, string>,
	): Record<string, string> => {
		const apiKey =
			typeof options.apiKey === "function" ? options.apiKey() : options.apiKey;
		return {
			Accept: "application/json",
			...(jsonBody ? { "Content-Type": "application/json" } : {}),
			...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
			...(extraHeaders ?? {}),
			...(options.headers ?? {}),
		};
	};

	return {
		id,
		capabilities: options.capabilities,
		...(options.supportsModel ? { supportsModel: options.supportsModel } : {}),
		...(options.resolveBatchModelId
			? { resolveBatchModelId: options.resolveBatchModelId }
			: {}),

		async submitBatch(input: BatchSubmitInput): Promise<BatchSubmitOutput> {
			const resolvedModel = options.resolveBatchModelId
				? options.resolveBatchModelId(input.modelId, input.providerPin)
				: input.modelId;
			const providerField = input.providerPin
				? options.buildProviderField
					? options.buildProviderField(input.providerPin)
					: { only: [input.providerPin], allow_fallbacks: false }
				: undefined;

			const wireBody = serializeOrderedBatchSubmitBody({
				endpoint: input.endpoint,
				model: resolvedModel,
				provider: providerField,
				completionWindow: input.completionWindow ?? "24h",
				callbackUrl: input.callbackUrl,
				requests: input.requests,
			});

			const idempotencyKey =
				typeof input.idempotencyKey === "string" &&
				input.idempotencyKey.length > 0
					? input.idempotencyKey
					: input.batchJobId;
			const reqSignal = composeRequestSignal(input.signal, submitTimeoutMs);

			const resp = await fetchFn(`${baseUrl}/batches`, {
				method: "POST",
				headers: buildHeaders(
					true,
					idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined,
				),
				body: wireBody,
				signal: reqSignal,
			});
			const rawText = await readResponseTextWithChunkIdleTimeout(
				resp,
				chunkIdleTimeoutMs,
				reqSignal,
			);
			if (!resp.ok) {
				throw new BatchExecutionError(
					`Batch submit failed (HTTP ${resp.status}): ${rawText.slice(0, 2000)}`,
					{
						httpStatus: resp.status,
						retryable: isRetryableHttpStatus(resp.status),
					},
				);
			}
			const parsed = JSON.parse(rawText) as Record<string, unknown>;
			const hasErrorPayload = Boolean(parsed.error);
			return {
				externalBatchId: String(parsed.id ?? ""),
				status: normalizeRemoteBatchStatus(parsed.status, {
					hasErrorPayload,
				}),
				batchModelId:
					typeof parsed.model === "string" ? parsed.model : resolvedModel,
				...(typeof parsed.provider === "string"
					? { providerObserved: parsed.provider }
					: {}),
				...(toIsoTimestamp(parsed.expires_at ?? parsed.expiresAt)
					? {
							expiresAt: toIsoTimestamp(parsed.expires_at ?? parsed.expiresAt),
						}
					: {}),
			};
		},

		async getBatchStatus(
			externalBatchId: string,
			reqOpts?: { signal?: AbortSignal },
		): Promise<BatchStatusOutput> {
			const reqSignal = composeRequestSignal(reqOpts?.signal, statusTimeoutMs);
			const resp = await fetchFn(
				`${baseUrl}/batches/${encodeURIComponent(externalBatchId)}`,
				{
					method: "GET",
					headers: buildHeaders(false),
					signal: reqSignal,
				},
			);
			const rawText = await readResponseTextWithChunkIdleTimeout(
				resp,
				chunkIdleTimeoutMs,
				reqSignal,
			);
			if (!resp.ok) {
				throw new BatchExecutionError(
					`Batch status poll failed (HTTP ${resp.status}): ${rawText.slice(0, 2000)}`,
					{
						httpStatus: resp.status,
						retryable: isRetryableHttpStatus(resp.status),
					},
				);
			}
			const parsed = JSON.parse(rawText) as Record<string, unknown>;
			const counts = isPlainRecord(
				parsed.request_counts ?? parsed.requestCounts,
			)
				? ((parsed.request_counts ?? parsed.requestCounts) as Record<
						string,
						unknown
					>)
				: undefined;
			const usage = isPlainRecord(parsed.usage) ? parsed.usage : undefined;
			const errObj = isPlainRecord(parsed.error) ? parsed.error : undefined;
			const errorMessage =
				typeof errObj?.message === "string"
					? errObj.message
					: typeof parsed.error === "string"
						? parsed.error
						: undefined;
			const offendingCustomId = extractOffendingCustomId(errorMessage);
			const totalCount =
				typeof counts?.total === "number" ? counts.total : undefined;
			const completedCount =
				typeof counts?.completed === "number" ? counts.completed : 0;
			const failedCount =
				typeof counts?.failed === "number" ? counts.failed : 0;
			const settling =
				totalCount !== undefined &&
				totalCount > 0 &&
				completedCount > 0 &&
				completedCount + failedCount < totalCount;
			const hasErrorPayload = Boolean(errorMessage || errObj);

			return {
				externalBatchId: String(parsed.id ?? externalBatchId),
				status: normalizeRemoteBatchStatus(parsed.status, {
					hasErrorPayload,
					settling,
				}),
				...(typeof counts?.total === "number"
					? { totalRequests: counts.total }
					: {}),
				...(typeof counts?.completed === "number"
					? { completedRequests: counts.completed }
					: {}),
				...(typeof counts?.failed === "number"
					? { failedRequests: counts.failed }
					: {}),
				...(typeof usage?.cost === "number"
					? { actualCostUsd: usage.cost }
					: {}),
				...(typeof parsed.provider === "string"
					? { providerObserved: parsed.provider }
					: {}),
				...(errorMessage ? { error: errorMessage } : {}),
				...(offendingCustomId ? { offendingCustomId } : {}),
				...(toIsoTimestamp(parsed.expires_at ?? parsed.expiresAt)
					? {
							expiresAt: toIsoTimestamp(parsed.expires_at ?? parsed.expiresAt),
						}
					: {}),
			};
		},

		async getBatchResults(
			externalBatchId: string,
			reqOpts?: { signal?: AbortSignal },
		): Promise<readonly BatchResultItem[]> {
			const allItems: BatchResultItem[] = [];
			const seenCursors = new Set<string>();
			let cursor: string | undefined;

			for (;;) {
				const qs = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
				let page: Record<string, unknown> | undefined;
				let inlineResults: BatchResultItem[] | undefined;

				for (
					let attempt = 1;
					attempt <= MAX_RESULTS_PAGE_ATTEMPTS;
					attempt += 1
				) {
					try {
						const pageSignal = composeRequestSignal(
							reqOpts?.signal,
							resultsPageTimeoutMs,
						);
						const resp = await fetchFn(
							`${baseUrl}/batches/${encodeURIComponent(externalBatchId)}/results${qs}`,
							{
								method: "GET",
								headers: buildHeaders(false),
								signal: pageSignal,
							},
						);
						if (resp.status === 404 && !cursor) {
							const fallbackSignal = composeRequestSignal(
								reqOpts?.signal,
								resultsPageTimeoutMs,
							);
							const jobResp = await fetchFn(
								`${baseUrl}/batches/${encodeURIComponent(externalBatchId)}`,
								{
									method: "GET",
									headers: buildHeaders(false),
									signal: fallbackSignal,
								},
							);
							const jobRawText = await readResponseTextWithChunkIdleTimeout(
								jobResp,
								chunkIdleTimeoutMs,
								fallbackSignal,
							);
							if (!jobResp.ok) {
								throw new BatchExecutionError(
									`Batch results fallback fetch failed (HTTP ${jobResp.status}): ${jobRawText.slice(0, 2000)}`,
									{
										httpStatus: jobResp.status,
										retryable: isRetryableHttpStatus(jobResp.status),
									},
								);
							}
							const jobJson = JSON.parse(jobRawText) as Record<string, unknown>;
							const inline = Array.isArray(jobJson.results)
								? jobJson.results
								: [];
							inlineResults = inline.map(normalizeRawBatchResultRow);
							break;
						}
						const rawText = await readResponseTextWithChunkIdleTimeout(
							resp,
							chunkIdleTimeoutMs,
							pageSignal,
						);
						if (!resp.ok) {
							throw new BatchExecutionError(
								`Batch results fetch failed (HTTP ${resp.status}): ${rawText.slice(0, 2000)}`,
								{
									httpStatus: resp.status,
									retryable: isRetryableHttpStatus(resp.status),
								},
							);
						}
						page = JSON.parse(rawText) as Record<string, unknown>;
						break;
					} catch (pageErr) {
						if (
							!reqOpts?.signal?.aborted &&
							attempt < MAX_RESULTS_PAGE_ATTEMPTS &&
							isNetworkConnectivityError(pageErr)
						) {
							const backoffMs = computeJitteredBackoffMs(attempt, {
								baseMs: 500,
								maxMs: 5_000,
							});
							await new Promise<void>((r) => setTimeout(r, backoffMs));
							continue;
						}
						throw pageErr;
					}
				}

				if (inlineResults !== undefined) {
					return inlineResults;
				}
				if (!page) break;

				const rows = Array.isArray(page.data)
					? page.data
					: Array.isArray(page.results)
						? page.results
						: [];
				for (const row of rows) {
					allItems.push(normalizeRawBatchResultRow(row));
				}
				const hasMore = Boolean(page.has_more ?? page.hasMore);
				const nextCursor = page.next_cursor ?? page.nextCursor;
				if (
					hasMore &&
					typeof nextCursor === "string" &&
					nextCursor.length > 0
				) {
					if (seenCursors.has(nextCursor)) {
						throw new BatchExecutionError(
							`Batch results pagination cursor cycle detected ("${nextCursor}")`,
							{ code: "batch_pagination_cycle", retryable: false },
						);
					}
					seenCursors.add(nextCursor);
					cursor = nextCursor;
				} else {
					break;
				}
			}

			return allItems;
		},

		async cancelBatch(
			externalBatchId: string,
			reqOpts?: { signal?: AbortSignal },
		): Promise<void> {
			const reqSignal = composeRequestSignal(reqOpts?.signal, cancelTimeoutMs);
			const resp = await fetchFn(
				`${baseUrl}/batches/${encodeURIComponent(externalBatchId)}/cancel`,
				{
					method: "POST",
					headers: buildHeaders(false),
					signal: reqSignal,
				},
			);
			if (!resp.ok && resp.status !== 409) {
				const rawText = await readResponseTextWithChunkIdleTimeout(
					resp,
					chunkIdleTimeoutMs,
					reqSignal,
				);
				throw new BatchExecutionError(
					`Batch cancel failed (HTTP ${resp.status}): ${rawText.slice(0, 2000)}`,
					{
						httpStatus: resp.status,
						retryable: isRetryableHttpStatus(resp.status),
					},
				);
			}
		},
	};
}
