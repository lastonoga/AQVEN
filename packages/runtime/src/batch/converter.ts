/**
 * AI SDK v6 `LanguageModelV3CallOptions` -> provider-agnostic `BatchChatRequestBody`
 * converter with SHA-256 deduplicated multimodal `stageMedia` URL staging,
 * JSON Schema `response_format` serialization, and reasoning effort/budget mapping.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { contentHash, stableStringify } from "@aqven/core";
import { BatchExecutionError } from "../errors";
import {
	OPERATOR_GUIDANCE_MARKER,
	hasActiveOperatorGuidance,
} from "../operator-guidance";
import { hasActiveToolsInCallOptions } from "./context";
import type {
	AqvenBatchConfig,
	BatchChatRequestBody,
	BatchTransport,
	BatchTransportCapabilities,
} from "./types";

const REPAIR_FEEDBACK_MARKER =
	"## Repair feedback\nPrevious output was rejected by the validator (";
const TOOL_FINALIZE_MARKER =
	"Tool execution is complete. Return only the final JSON object strictly matching the required output schema.";

type MediaModality = "image" | "video" | "audio" | "file";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function classifyPartModality(
	partType: string,
	rawMime: string,
): MediaModality {
	if (partType === "image" || rawMime.startsWith("image/")) return "image";
	if (rawMime.startsWith("video/")) return "video";
	if (rawMime.startsWith("audio/")) return "audio";
	return "file";
}

function supportsUrlForModality(
	caps: BatchTransportCapabilities,
	modality: MediaModality,
): boolean {
	if (modality === "image") return caps.imageUrls;
	if (modality === "video") return caps.videoUrls;
	if (modality === "audio") return caps.audioUrls;
	return caps.fileUrls;
}

function supportsInlineForModality(
	caps: BatchTransportCapabilities,
	modality: MediaModality,
): boolean {
	if (modality === "image") return caps.inlineBase64Images;
	if (modality === "video") return caps.inlineVideo;
	if (modality === "audio") return caps.inlineAudio;
	return caps.inlineBase64Files;
}

function formatUrlMediaPart(
	modality: MediaModality,
	url: string,
	filename?: string,
): Record<string, unknown> {
	if (modality === "image") return { type: "image_url", image_url: { url } };
	if (modality === "video") return { type: "video_url", video_url: { url } };
	if (modality === "audio")
		return { type: "input_audio", input_audio: { url } };
	return {
		type: "file",
		file: { file_url: url, ...(filename ? { filename } : {}) },
	};
}

function formatInlineMediaPart(
	modality: MediaModality,
	decoded: { base64: string; mediaType: string },
	filename?: string,
): Record<string, unknown> {
	const dataUri = `data:${decoded.mediaType};base64,${decoded.base64}`;
	if (modality === "image")
		return { type: "image_url", image_url: { url: dataUri } };
	if (modality === "video")
		return { type: "video_url", video_url: { url: dataUri } };
	if (modality === "audio") {
		return {
			type: "input_audio",
			input_audio: {
				data: decoded.base64,
				format: decoded.mediaType.split("/")[1] ?? "wav",
			},
		};
	}
	return {
		type: "file",
		file: { file_data: dataUri, ...(filename ? { filename } : {}) },
	};
}

function decodeBinaryPayload(
	raw: unknown,
	declaredMediaType: string,
): { bytes: Uint8Array; base64: string; mediaType: string } | null {
	let effectiveMediaType = declaredMediaType;
	if (effectiveMediaType === "image/*") effectiveMediaType = "image/png";
	else if (effectiveMediaType.endsWith("/*")) {
		effectiveMediaType = effectiveMediaType.replace("/*", "/octet-stream");
	}

	if (raw instanceof Uint8Array) {
		return {
			bytes: raw,
			base64: Buffer.from(raw).toString("base64"),
			mediaType: effectiveMediaType,
		};
	}
	if (raw instanceof ArrayBuffer) {
		const bytes = new Uint8Array(raw);
		return {
			bytes,
			base64: Buffer.from(bytes).toString("base64"),
			mediaType: effectiveMediaType,
		};
	}
	if (isPlainRecord(raw) && raw.type === "Buffer" && Array.isArray(raw.data)) {
		const bytes = Uint8Array.from(
			raw.data.map((n) => (typeof n === "number" ? n : 0)),
		);
		return {
			bytes,
			base64: Buffer.from(bytes).toString("base64"),
			mediaType: effectiveMediaType,
		};
	}
	if (typeof raw === "string") {
		const dataUriMatch =
			/^data:([^;,]+)?(?:;charset=[^;,]+)?;base64,([\s\S]*)$/i.exec(raw);
		if (dataUriMatch) {
			const uriMime = dataUriMatch[1]?.trim();
			const b64 = (dataUriMatch[2] ?? "").replace(/\s+/g, "");
			return {
				bytes: Uint8Array.from(Buffer.from(b64, "base64")),
				base64: b64,
				mediaType:
					uriMime && uriMime.length > 0 && !uriMime.endsWith("/*")
						? uriMime
						: effectiveMediaType,
			};
		}
		const cleanB64 = raw.replace(/\s+/g, "");
		return {
			bytes: Uint8Array.from(Buffer.from(cleanB64, "base64")),
			base64: cleanB64,
			mediaType: effectiveMediaType,
		};
	}
	return null;
}

function extractHttpUrl(raw: unknown): string | null {
	if (raw instanceof URL) {
		return /^https?:$/i.test(raw.protocol) ? raw.href : null;
	}
	if (typeof raw === "string" && /^https?:\/\//i.test(raw.trim())) {
		return raw.trim();
	}
	return null;
}

function extractReasoningFields(
	providerOptions: unknown,
	modelSettings?: unknown,
): { reasoning?: Record<string, unknown>; reasoning_effort?: string } {
	const candidates: Record<string, unknown>[] = [];
	if (isPlainRecord(providerOptions)) {
		for (const val of Object.values(providerOptions)) {
			if (isPlainRecord(val)) candidates.push(val);
		}
	}
	if (isPlainRecord(modelSettings)) candidates.push(modelSettings);
	for (const ns of candidates) {
		if (isPlainRecord(ns.reasoning) && Object.keys(ns.reasoning).length > 0) {
			return { reasoning: ns.reasoning };
		}
		if (typeof ns.reasoningEffort === "string" && ns.reasoningEffort) {
			return { reasoning_effort: ns.reasoningEffort };
		}
		if (typeof ns.reasoning_effort === "string" && ns.reasoning_effort) {
			return { reasoning_effort: ns.reasoning_effort };
		}
	}
	return {};
}

function isRepairOrGuidanceText(text: string): boolean {
	return (
		text.includes(REPAIR_FEEDBACK_MARKER) ||
		text.includes(TOOL_FINALIZE_MARKER) ||
		text.includes(OPERATOR_GUIDANCE_MARKER)
	);
}

export type ConvertBatchRequestOutcome =
	| {
			readonly eligible: true;
			readonly body: BatchChatRequestBody;
			readonly requestJson: string;
			readonly requestHash: string;
			readonly mediaCount: number;
			readonly payloadBytes: number;
	  }
	| {
			readonly eligible: false;
			readonly reason: "tools_active" | "repair_round" | "unsupported_media";
	  };

export async function convertCallOptionsToBatchRequest(input: {
	callOptions: Record<string, unknown>;
	transport: BatchTransport;
	batchConfig: AqvenBatchConfig;
	modelRequested: string;
	batchModelId: string;
	providerPin?: string;
	modelSettings?: unknown;
	mediaUrlCache?: Map<string, Promise<string>>;
}): Promise<ConvertBatchRequestOutcome> {
	const { callOptions, transport, batchConfig, modelRequested, modelSettings } =
		input;
	const mediaCache = input.mediaUrlCache ?? new Map<string, Promise<string>>();

	if (hasActiveToolsInCallOptions(callOptions)) {
		return { eligible: false, reason: "tools_active" };
	}
	if (hasActiveOperatorGuidance()) {
		return { eligible: false, reason: "repair_round" };
	}

	const rawPrompt = callOptions.prompt;
	if (!Array.isArray(rawPrompt) || rawPrompt.length === 0) {
		return { eligible: false, reason: "tools_active" };
	}

	const messages: Record<string, unknown>[] = [];
	let mediaCount = 0;

	const stageMediaTimeoutMs = Math.max(
		100,
		Math.floor(batchConfig.stageMediaTimeoutMs ?? 60_000),
	);

	const stageBlobWithDedup = async (args: {
		bytes: Uint8Array;
		mediaType: string;
		filename?: string;
	}): Promise<string> => {
		const stager = batchConfig.stageMedia;
		if (!stager) {
			throw new BatchExecutionError("stageMedia hook is not configured");
		}
		const sha256 = createHash("sha256").update(args.bytes).digest("hex");
		const cacheKey = `${sha256}:${args.mediaType}`;
		let pending = mediaCache.get(cacheKey);
		if (!pending) {
			pending = (async () => {
				let timer: ReturnType<typeof setTimeout> | undefined;
				try {
					return await Promise.race([
						stager({
							bytes: args.bytes,
							mediaType: args.mediaType,
							sha256,
							...(args.filename ? { filename: args.filename } : {}),
						}),
						new Promise<never>((_, reject) => {
							timer = setTimeout(() => {
								reject(
									new BatchExecutionError(
										`stageMedia timed out after ${stageMediaTimeoutMs}ms for ${args.mediaType} (${sha256.slice(0, 12)})`,
										{
											code: "timeout",
											retryable: true,
											httpStatus: 408,
										},
									),
								);
							}, stageMediaTimeoutMs);
							timer.unref?.();
						}),
					]);
				} finally {
					if (timer !== undefined) {
						clearTimeout(timer);
					}
				}
			})().catch((err) => {
				mediaCache.delete(cacheKey);
				throw err;
			});
			mediaCache.set(cacheKey, pending);
		}
		return pending;
	};

	for (const rawMsg of rawPrompt) {
		if (!isPlainRecord(rawMsg)) continue;
		const role = String(rawMsg.role ?? "");

		if (role === "tool") return { eligible: false, reason: "tools_active" };

		if (role === "system") {
			const content =
				typeof rawMsg.content === "string"
					? rawMsg.content
					: Array.isArray(rawMsg.content)
						? rawMsg.content
								.map((p) =>
									isPlainRecord(p) && typeof p.text === "string" ? p.text : "",
								)
								.filter(Boolean)
								.join("\n")
						: String(rawMsg.content ?? "");
			messages.push({ role: "system", content });
			continue;
		}

		if (role === "assistant") {
			if (typeof rawMsg.content === "string") {
				messages.push({ role: "assistant", content: rawMsg.content });
				continue;
			}
			if (Array.isArray(rawMsg.content)) {
				const textSegments: string[] = [];
				for (const part of rawMsg.content) {
					if (!isPlainRecord(part)) continue;
					if (part.type === "tool-call" || part.type === "tool-result") {
						return { eligible: false, reason: "tools_active" };
					}
					if (part.type === "text" && typeof part.text === "string") {
						textSegments.push(part.text);
					}
				}
				messages.push({ role: "assistant", content: textSegments.join("") });
			}
			continue;
		}

		if (role === "user") {
			if (typeof rawMsg.content === "string") {
				if (isRepairOrGuidanceText(rawMsg.content)) {
					return { eligible: false, reason: "repair_round" };
				}
				messages.push({ role: "user", content: rawMsg.content });
				continue;
			}

			if (Array.isArray(rawMsg.content)) {
				const contentParts: Record<string, unknown>[] = [];
				let hasNonTextPart = false;

				for (const part of rawMsg.content) {
					if (!isPlainRecord(part)) continue;
					const partType = String(part.type ?? "");

					if (partType === "text") {
						const text = String(part.text ?? "");
						if (isRepairOrGuidanceText(text)) {
							return { eligible: false, reason: "repair_round" };
						}
						contentParts.push({ type: "text", text });
						continue;
					}

					if (partType === "image" || partType === "file") {
						hasNonTextPart = true;
						mediaCount += 1;
						const rawMime =
							typeof part.mediaType === "string" && part.mediaType.length > 0
								? part.mediaType
								: typeof part.mimeType === "string" && part.mimeType.length > 0
									? part.mimeType
									: partType === "image"
										? "image/png"
										: "application/octet-stream";
						const filename =
							typeof part.filename === "string" && part.filename.length > 0
								? part.filename
								: undefined;
						const modality = classifyPartModality(partType, rawMime);
						const rawData =
							partType === "image"
								? (part.image ?? part.data ?? part.url)
								: (part.data ?? part.file ?? part.url);
						const caps = transport.capabilities;

						const directUrl = extractHttpUrl(rawData);
						if (directUrl) {
							if (!supportsUrlForModality(caps, modality)) {
								return { eligible: false, reason: "unsupported_media" };
							}
							contentParts.push(
								formatUrlMediaPart(modality, directUrl, filename),
							);
							continue;
						}

						let effectiveRawData = rawData;
						if (
							effectiveRawData instanceof URL &&
							effectiveRawData.protocol === "file:"
						) {
							const localPath = fileURLToPath(effectiveRawData);
							if (existsSync(localPath)) {
								effectiveRawData = new Uint8Array(await readFile(localPath));
							}
						} else if (
							typeof effectiveRawData === "string" &&
							/^file:\/\//i.test(effectiveRawData.trim())
						) {
							try {
								const localPath = fileURLToPath(effectiveRawData.trim());
								if (existsSync(localPath)) {
									effectiveRawData = new Uint8Array(await readFile(localPath));
								}
							} catch {
								// leave untouched for downstream unsupported_media classification
							}
						}

						const decoded = decodeBinaryPayload(effectiveRawData, rawMime);
						if (!decoded) {
							return { eligible: false, reason: "unsupported_media" };
						}

						if (supportsInlineForModality(caps, modality)) {
							contentParts.push(
								formatInlineMediaPart(modality, decoded, filename),
							);
							continue;
						}

						if (
							typeof batchConfig.stageMedia === "function" &&
							supportsUrlForModality(caps, modality)
						) {
							const stagedUrl = await stageBlobWithDedup({
								bytes: decoded.bytes,
								mediaType: decoded.mediaType,
								filename,
							});
							contentParts.push(
								formatUrlMediaPart(modality, stagedUrl, filename),
							);
							continue;
						}

						return { eligible: false, reason: "unsupported_media" };
					}
				}

				messages.push({
					role: "user",
					content:
						!hasNonTextPart && contentParts.length === 1
							? String(contentParts[0]?.text ?? "")
							: contentParts,
				});
			}
		}
	}

	const responseFormat = isPlainRecord(callOptions.responseFormat)
		? callOptions.responseFormat
		: undefined;
	let batchResponseFormat: Record<string, unknown> | undefined;
	if (responseFormat?.type === "json") {
		batchResponseFormat =
			responseFormat.schema &&
			isPlainRecord(responseFormat.schema) &&
			transport.capabilities.structuredOutputs
				? {
						type: "json_schema",
						json_schema: {
							name:
								typeof responseFormat.name === "string" &&
								responseFormat.name.length > 0
									? responseFormat.name
									: "response",
							strict: true,
							schema: responseFormat.schema,
						},
					}
				: { type: "json_object" };
	}

	const body: BatchChatRequestBody = {
		messages,
		...(typeof callOptions.temperature === "number"
			? { temperature: callOptions.temperature }
			: {}),
		...(typeof callOptions.maxOutputTokens === "number"
			? { max_tokens: callOptions.maxOutputTokens }
			: {}),
		...(typeof callOptions.topP === "number"
			? { top_p: callOptions.topP }
			: {}),
		...(typeof callOptions.seed === "number" ? { seed: callOptions.seed } : {}),
		...(Array.isArray(callOptions.stopSequences) &&
		callOptions.stopSequences.length > 0
			? { stop: callOptions.stopSequences.map(String) }
			: {}),
		...(typeof callOptions.presencePenalty === "number"
			? { presence_penalty: callOptions.presencePenalty }
			: {}),
		...(typeof callOptions.frequencyPenalty === "number"
			? { frequency_penalty: callOptions.frequencyPenalty }
			: {}),
		...(batchResponseFormat ? { response_format: batchResponseFormat } : {}),
		...extractReasoningFields(callOptions.providerOptions, modelSettings),
	};

	const requestJson = stableStringify(body);
	return {
		eligible: true,
		body,
		requestJson,
		requestHash: contentHash({ modelRequested, body }),
		mediaCount,
		payloadBytes: Buffer.byteLength(requestJson, "utf8") + 128,
	};
}
