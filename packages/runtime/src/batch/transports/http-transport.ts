/**
 * Generic zero-dependency REST `/v1/batches` transport (`createHttpBatchTransport`),
 * ordered streaming-friendly submission body serializer, and multi-format result
 * row normalizer.
 */
import type { BatchJobStatus } from "@aqven/db";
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
}

function normalizeRemoteBatchStatus(
	raw: unknown,
): Exclude<BatchJobStatus, "collecting" | "submitting"> {
	const s = String(raw ?? "").toLowerCase();
	if (s === "validating") return "validating";
	if (s === "in_progress" || s === "cancelling" || s === "queued") {
		return "in_progress";
	}
	if (s === "finalizing") return "finalizing";
	if (s === "completed") return "completed";
	if (s === "failed") return "failed";
	if (s === "expired") return "expired";
	if (s === "cancelled" || s === "canceled") return "cancelled";
	return "in_progress";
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
	const ordered: Record<string, unknown> = {
		endpoint: input.endpoint,
		model: input.model,
	};
	if (input.provider) {
		ordered.provider = input.provider;
	}
	ordered.completion_window = input.completionWindow;
	if (input.callbackUrl) {
		ordered.callback_url = input.callbackUrl;
	}
	ordered.requests = input.requests.map((r) => ({
		custom_id: r.customId,
		body: r.body,
	}));
	return JSON.stringify(ordered);
}

export function createHttpBatchTransport(
	options: HttpBatchTransportOptions,
): BatchTransport {
	const id = options.id ?? "http-batch";
	const baseUrl = options.baseUrl.replace(/\/+$/, "");
	const fetchFn = options.fetch ?? globalThis.fetch;

	const buildHeaders = (jsonBody = false): Record<string, string> => {
		const apiKey =
			typeof options.apiKey === "function" ? options.apiKey() : options.apiKey;
		return {
			Accept: "application/json",
			...(jsonBody ? { "Content-Type": "application/json" } : {}),
			...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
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

			const resp = await fetchFn(`${baseUrl}/batches`, {
				method: "POST",
				headers: buildHeaders(true),
				body: wireBody,
				...(input.signal ? { signal: input.signal } : {}),
			});
			const rawText = await resp.text();
			if (!resp.ok) {
				throw new Error(
					`Batch submit failed (HTTP ${resp.status}): ${rawText.slice(0, 2000)}`,
				);
			}
			const parsed = JSON.parse(rawText) as Record<string, unknown>;
			return {
				externalBatchId: String(parsed.id ?? ""),
				status: normalizeRemoteBatchStatus(parsed.status),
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
			const resp = await fetchFn(
				`${baseUrl}/batches/${encodeURIComponent(externalBatchId)}`,
				{
					method: "GET",
					headers: buildHeaders(false),
					...(reqOpts?.signal ? { signal: reqOpts.signal } : {}),
				},
			);
			const rawText = await resp.text();
			if (!resp.ok) {
				throw new Error(
					`Batch status poll failed (HTTP ${resp.status}): ${rawText.slice(0, 2000)}`,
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

			return {
				externalBatchId: String(parsed.id ?? externalBatchId),
				status: normalizeRemoteBatchStatus(parsed.status),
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
			let cursor: string | undefined;

			for (;;) {
				const qs = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
				const resp = await fetchFn(
					`${baseUrl}/batches/${encodeURIComponent(externalBatchId)}/results${qs}`,
					{
						method: "GET",
						headers: buildHeaders(false),
						...(reqOpts?.signal ? { signal: reqOpts.signal } : {}),
					},
				);
				if (resp.status === 404 && !cursor) {
					const jobResp = await fetchFn(
						`${baseUrl}/batches/${encodeURIComponent(externalBatchId)}`,
						{
							method: "GET",
							headers: buildHeaders(false),
							...(reqOpts?.signal ? { signal: reqOpts.signal } : {}),
						},
					);
					const jobJson = (await jobResp.json()) as Record<string, unknown>;
					const inline = Array.isArray(jobJson.results) ? jobJson.results : [];
					return inline.map(normalizeRawBatchResultRow);
				}
				const rawText = await resp.text();
				if (!resp.ok) {
					throw new Error(
						`Batch results fetch failed (HTTP ${resp.status}): ${rawText.slice(0, 2000)}`,
					);
				}
				const page = JSON.parse(rawText) as Record<string, unknown>;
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
			const resp = await fetchFn(
				`${baseUrl}/batches/${encodeURIComponent(externalBatchId)}/cancel`,
				{
					method: "POST",
					headers: buildHeaders(false),
					...(reqOpts?.signal ? { signal: reqOpts.signal } : {}),
				},
			);
			if (!resp.ok && resp.status !== 409) {
				const rawText = await resp.text();
				throw new Error(
					`Batch cancel failed (HTTP ${resp.status}): ${rawText.slice(0, 2000)}`,
				);
			}
		},
	};
}
