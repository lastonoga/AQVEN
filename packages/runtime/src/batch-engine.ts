import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { contentHash, stableStringify } from "@aqven/core";
import type { BatchJobStatus } from "@aqven/db";
import type { Client, InStatement } from "@libsql/client";
import type {
	AqvenBatchConfig,
	BatchChatRequestBody,
	BatchEndpointKind,
	BatchRequestItem,
	BatchResultItem,
	BatchStatusOutput,
	BatchSubmitInput,
	BatchSubmitOutput,
	BatchTokenUsage,
	BatchTransport,
	BatchTransportCapabilities,
} from "./batch-types";
import {
	OPERATOR_GUIDANCE_MARKER,
	hasActiveOperatorGuidance,
} from "./operator-guidance";
import { sampleFromJsonSchema } from "./selftest/json-schema-sample";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nowIso(): string {
	return new Date().toISOString();
}

/**
 * Control-flow signal thrown inside `wrapModelObject` when an eligible LLM call
 * is captured into the active wave's `BatchWaveCollector`.
 *
 * - `name = "AbortError"` + `isRetryable = false` prevents VoltAgent / AI SDK
 *   from retrying or hopping to fallback models during the collection pass.
 * - `message = "WORKFLOW_CANCELLED"` ensures `@aqven/patterns`
 *   `isWorkflowControlSignal(err)` returns `true` (so `andForEach` with
 *   `containment: "collect"` propagates it instead of recording an item error)
 *   and VoltAgent's `workflow.run` exits the pass cleanly without error logs.
 */
export class BatchPendingSignal extends Error {
	readonly isAqvenBatchPending = true as const;
	readonly isRetryable = false as const;
	readonly stageId: string;
	readonly requestHash: string;

	constructor(stageId: string, requestHash: string) {
		super("WORKFLOW_CANCELLED");
		this.name = "AbortError";
		this.stageId = stageId;
		this.requestHash = requestHash;
	}
}

/** Detect `BatchPendingSignal` directly or wrapped inside `VoltAgentError` / `Error.cause`. */
export function isBatchPendingSignal(error: unknown): boolean {
	let current: unknown = error;
	for (
		let depth = 0;
		depth < 8 && current !== null && typeof current === "object";
		depth += 1
	) {
		if (
			(current as { isAqvenBatchPending?: unknown }).isAqvenBatchPending ===
			true
		) {
			return true;
		}
		const rec = current as {
			originalError?: unknown;
			cause?: unknown;
			error?: unknown;
		};
		const next = rec.originalError ?? rec.cause ?? rec.error;
		if (next === current) break;
		current = next;
	}
	return false;
}

// ---------- Batch Stage AsyncLocalStorage Context ----------

export interface BatchStageStepTracker {
	onStepStart(stepRowId: string, parentStepRowId?: string): void;
	onStepFinish(stepRowId: string): void;
	onCallEnter(stepRowId?: string): () => void;
	onCollectorHit(stepRowId?: string): Promise<void>;
	waitForInFlight(): Promise<void>;
}

export function createBatchStageStepTracker(): BatchStageStepTracker {
	const activeSteps = new Set<string>();
	const nonLeafSteps = new Set<string>();
	const collectedSteps = new Set<string>();
	let activeCalls = 0;
	let waitingResolvers: Array<() => void> = [];
	let drainResolvers: Array<() => void> = [];

	const leafCount = (): number => {
		let count = 0;
		for (const id of activeSteps) {
			if (!nonLeafSteps.has(id)) count += 1;
		}
		return count;
	};

	const checkUnblock = () => {
		const leaves = leafCount();
		if (leaves === 0 || collectedSteps.size >= leaves) {
			const toWake = waitingResolvers;
			waitingResolvers = [];
			for (const resolve of toWake) resolve();
		}
		if (activeCalls === 0) {
			const toDrain = drainResolvers;
			drainResolvers = [];
			for (const resolve of toDrain) resolve();
		}
	};

	return {
		onStepStart(stepRowId: string, parentStepRowId?: string) {
			if (parentStepRowId) {
				nonLeafSteps.add(parentStepRowId);
			}
			activeSteps.add(stepRowId);
		},
		onStepFinish(stepRowId: string) {
			activeSteps.delete(stepRowId);
			collectedSteps.delete(stepRowId);
			checkUnblock();
		},
		onCallEnter(_stepRowId?: string) {
			activeCalls += 1;
			let released = false;
			return () => {
				if (released) return;
				released = true;
				activeCalls -= 1;
				checkUnblock();
			};
		},
		async onCollectorHit(stepRowId?: string): Promise<void> {
			if (stepRowId) {
				collectedSteps.add(stepRowId);
			}
			// Yield one macrotask first so sibling `andForEach` workers started in the
			// same tick enter `startStep` / `wrapModelObject` before we check leaf counts.
			await new Promise<void>((resolve) => setImmediate(resolve));
			const leaves = leafCount();
			if (leaves > 0 && collectedSteps.size < leaves) {
				await new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, 200);
					timer.unref?.();
					waitingResolvers.push(() => {
						clearTimeout(timer);
						resolve();
					});
				});
			}
		},
		async waitForInFlight(): Promise<void> {
			if (activeCalls === 0 && activeSteps.size === 0) return;
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, 250);
				timer.unref?.();
				drainResolvers.push(() => {
					clearTimeout(timer);
					resolve();
				});
				checkUnblock();
			});
		},
	};
}

export const SELFTEST_ALLOW_SINGLE_BATCH = Symbol.for(
	"aqven.selftest.allowSingleBatch",
);

export function resolveEffectiveMinBatchSize(
	batchConfig: AqvenBatchConfig | undefined,
): number {
	const raw = batchConfig?.minBatchSize;
	if (
		raw === undefined &&
		batchConfig !== undefined &&
		(batchConfig as Record<symbol, unknown>)[SELFTEST_ALLOW_SINGLE_BATCH] ===
			true
	) {
		return 1;
	}
	if (typeof raw === "number" && Number.isFinite(raw)) {
		return Math.max(2, Math.floor(raw));
	}
	return 2;
}

export interface BatchStageContext {
	readonly pipelineRunId: string;
	readonly pipelineId: string;
	readonly runId: string;
	readonly itemKey: string;
	readonly stageId: string;
	readonly waveIndex: number;
	readonly mode: "collect_or_execute" | "execute_only";
	readonly batchConfig: AqvenBatchConfig;
	readonly transportOverride?: BatchTransport;
	readonly collector: BatchWaveCollector;
	readonly mediaUrlCache: Map<string, Promise<string>>;
	readonly repairedStepRowIds: Set<string>;
	readonly syncBypassRequestKeys: Set<string>;
	readonly consumedBatchItemsInPass: Set<string>;
	readonly tracker: BatchStageStepTracker;
	onPendingSignal(): void;
	readonly sawPendingSignal: boolean;
}

const batchStageAls = new AsyncLocalStorage<BatchStageContext>();

export function withBatchStageContext<T>(
	ctx: BatchStageContext,
	fn: () => Promise<T>,
): Promise<T> {
	return batchStageAls.run(ctx, fn);
}

export function currentBatchStageContext(): BatchStageContext | undefined {
	return batchStageAls.getStore();
}

export function createBatchStageContext(init: {
	pipelineRunId: string;
	pipelineId: string;
	runId: string;
	itemKey: string;
	stageId: string;
	waveIndex: number;
	mode?: "collect_or_execute" | "execute_only";
	batchConfig: AqvenBatchConfig;
	transportOverride?: BatchTransport;
	collector: BatchWaveCollector;
	mediaUrlCache: Map<string, Promise<string>>;
	syncBypassRequestKeys?: Set<string>;
}): BatchStageContext {
	let pending = false;
	return {
		pipelineRunId: init.pipelineRunId,
		pipelineId: init.pipelineId,
		runId: init.runId,
		itemKey: init.itemKey,
		stageId: init.stageId,
		waveIndex: init.waveIndex,
		mode: init.mode ?? "collect_or_execute",
		batchConfig: init.batchConfig,
		transportOverride: init.transportOverride,
		collector: init.collector,
		mediaUrlCache: init.mediaUrlCache,
		repairedStepRowIds: new Set<string>(),
		syncBypassRequestKeys: init.syncBypassRequestKeys ?? new Set<string>(),
		consumedBatchItemsInPass: new Set<string>(),
		tracker: createBatchStageStepTracker(),
		onPendingSignal() {
			pending = true;
		},
		get sawPendingSignal() {
			return pending;
		},
	};
}

// ---------- Transport & Route Resolution ----------

export interface ResolvedBatchRoute {
	readonly transport: BatchTransport;
	readonly batchModelId: string;
	readonly providerPin?: string;
}

export function candidateProvidersForModel(
	batchConfig: AqvenBatchConfig | undefined,
	modelRequested: string,
): string[] {
	const routes = batchConfig?.routes;
	if (!routes || !modelRequested) return [];
	const seen = new Set<string>();
	const add = (pin: string | undefined) => {
		const trimmed = pin?.trim();
		if (trimmed) seen.add(trimmed);
	};
	for (const [key, rule] of Object.entries(routes)) {
		if (rule.enabled === false) continue;
		const pipeIdx = key.indexOf("|");
		const matches =
			key === modelRequested ||
			(pipeIdx >= 0 && key.slice(pipeIdx + 1) === modelRequested);
		if (!matches) continue;
		add(rule.providerPin);
		for (const fb of rule.fallbackProviderPins ?? []) {
			add(fb);
		}
	}
	return [...seen];
}

export async function resolveBatchRoute(input: {
	batchConfig: AqvenBatchConfig | undefined;
	transportOverride?: BatchTransport;
	provider?: string;
	model: string;
	providerPin?: string;
}): Promise<ResolvedBatchRoute | null> {
	const { batchConfig, transportOverride, provider, model } = input;
	const routes = batchConfig?.routes;
	const rule =
		(provider && routes ? routes[`${provider}|${model}`] : undefined) ??
		(provider && routes ? routes[provider] : undefined) ??
		(routes ? routes[model] : undefined);

	if (rule?.enabled === false) {
		return null;
	}

	let transport: BatchTransport | undefined = transportOverride;
	if (!transport && batchConfig?.transports) {
		const entries = Object.entries(batchConfig.transports);
		if (rule?.transport) {
			transport = batchConfig.transports[rule.transport];
		} else if (batchConfig.defaultTransport) {
			transport = batchConfig.transports[batchConfig.defaultTransport];
		} else if (entries.length > 0) {
			transport = entries[0]?.[1];
		}
	}
	if (!transport) {
		return null;
	}

	const effectiveProviderPin = rule?.providerPin ?? input.providerPin;
	if (transport.supportsModel) {
		const supported = await transport.supportsModel(
			model,
			effectiveProviderPin,
		);
		if (!supported) return null;
	}

	const batchModelId =
		rule?.batchModelId ??
		(transport.resolveBatchModelId
			? transport.resolveBatchModelId(model, effectiveProviderPin)
			: model);

	return {
		transport,
		batchModelId,
		...(effectiveProviderPin ? { providerPin: effectiveProviderPin } : {}),
	};
}

// ---------- AI SDK v6 CallOptions <-> BatchChatRequestBody ----------

const REPAIR_FEEDBACK_MARKER =
	"## Repair feedback\nPrevious output was rejected by the validator (";
const TOOL_FINALIZE_MARKER =
	"Tool execution is complete. Return only the final JSON object strictly matching the required output schema.";

export function hasActiveToolsInCallOptions(
	callOptions: Record<string, unknown> | undefined,
): boolean {
	if (!callOptions) return false;
	const tools = callOptions.tools;
	if (!Array.isArray(tools) || tools.length === 0) return false;
	const toolChoice = isPlainRecord(callOptions.toolChoice)
		? callOptions.toolChoice.type
		: callOptions.toolChoice;
	return toolChoice !== "none";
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
			const bytes = Uint8Array.from(Buffer.from(b64, "base64"));
			return {
				bytes,
				base64: b64,
				mediaType:
					uriMime && uriMime.length > 0 && !uriMime.endsWith("/*")
						? uriMime
						: effectiveMediaType,
			};
		}
		const cleanB64 = raw.replace(/\s+/g, "");
		const bytes = Uint8Array.from(Buffer.from(cleanB64, "base64"));
		return {
			bytes,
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
	if (isPlainRecord(modelSettings)) {
		candidates.push(modelSettings);
	}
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

export type ConvertBatchRequestOutcome =
	| {
			readonly eligible: true;
			readonly body: BatchChatRequestBody;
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
	const {
		callOptions,
		transport,
		batchConfig,
		modelRequested,
		batchModelId,
		providerPin,
		modelSettings,
	} = input;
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

	const stageBlobWithDedup = async (args: {
		bytes: Uint8Array;
		mediaType: string;
		filename?: string;
	}): Promise<string> => {
		const stager = batchConfig.stageMedia;
		if (!stager) {
			throw new Error("stageMedia hook is not configured");
		}
		const sha256 = createHash("sha256").update(args.bytes).digest("hex");
		const cacheKey = `${sha256}:${args.mediaType}`;
		let pending = mediaCache.get(cacheKey);
		if (!pending) {
			pending = stager({
				bytes: args.bytes,
				mediaType: args.mediaType,
				sha256,
				...(args.filename ? { filename: args.filename } : {}),
			}).catch((err) => {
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

		if (role === "tool") {
			return { eligible: false, reason: "tools_active" };
		}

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
				if (
					rawMsg.content.includes(REPAIR_FEEDBACK_MARKER) ||
					rawMsg.content.includes(TOOL_FINALIZE_MARKER) ||
					rawMsg.content.includes(OPERATOR_GUIDANCE_MARKER)
				) {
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
						if (
							text.includes(REPAIR_FEEDBACK_MARKER) ||
							text.includes(TOOL_FINALIZE_MARKER) ||
							text.includes(OPERATOR_GUIDANCE_MARKER)
						) {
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
						const isImage =
							partType === "image" || rawMime.startsWith("image/");
						const isVideo = rawMime.startsWith("video/");
						const isAudio = rawMime.startsWith("audio/");
						const isFile = !isImage && !isVideo && !isAudio;

						const rawData =
							partType === "image"
								? (part.image ?? part.data ?? part.url)
								: (part.data ?? part.file ?? part.url);

						const directUrl = extractHttpUrl(rawData);
						if (directUrl) {
							const caps = transport.capabilities;
							const urlSupported =
								(isImage && caps.imageUrls) ||
								(isVideo && caps.videoUrls) ||
								(isAudio && caps.audioUrls) ||
								(isFile && caps.fileUrls);
							if (!urlSupported) {
								return { eligible: false, reason: "unsupported_media" };
							}
							if (isImage) {
								contentParts.push({
									type: "image_url",
									image_url: { url: directUrl },
								});
							} else if (isVideo) {
								contentParts.push({
									type: "video_url",
									video_url: { url: directUrl },
								});
							} else if (isAudio) {
								contentParts.push({
									type: "input_audio",
									input_audio: { url: directUrl },
								});
							} else {
								contentParts.push({
									type: "file",
									file: {
										file_url: directUrl,
										...(filename ? { filename } : {}),
									},
								});
							}
							continue;
						}

						const decoded = decodeBinaryPayload(rawData, rawMime);
						if (!decoded) {
							return { eligible: false, reason: "unsupported_media" };
						}

						const caps = transport.capabilities;
						const canInline =
							(isImage && caps.inlineBase64Images) ||
							(isVideo && caps.inlineVideo) ||
							(isAudio && caps.inlineAudio) ||
							(isFile && caps.inlineBase64Files);

						if (canInline) {
							const dataUri = `data:${decoded.mediaType};base64,${decoded.base64}`;
							if (isImage) {
								contentParts.push({
									type: "image_url",
									image_url: { url: dataUri },
								});
							} else if (isVideo) {
								contentParts.push({
									type: "video_url",
									video_url: { url: dataUri },
								});
							} else if (isAudio) {
								contentParts.push({
									type: "input_audio",
									input_audio: {
										data: decoded.base64,
										format: decoded.mediaType.split("/")[1] ?? "wav",
									},
								});
							} else {
								contentParts.push({
									type: "file",
									file: {
										file_data: dataUri,
										...(filename ? { filename } : {}),
									},
								});
							}
							continue;
						}

						const canStageToUrl =
							typeof batchConfig.stageMedia === "function" &&
							((isImage && caps.imageUrls) ||
								(isVideo && caps.videoUrls) ||
								(isAudio && caps.audioUrls) ||
								(isFile && caps.fileUrls));

						if (canStageToUrl) {
							const stagedUrl = await stageBlobWithDedup({
								bytes: decoded.bytes,
								mediaType: decoded.mediaType,
								filename,
							});
							if (isImage) {
								contentParts.push({
									type: "image_url",
									image_url: { url: stagedUrl },
								});
							} else if (isVideo) {
								contentParts.push({
									type: "video_url",
									video_url: { url: stagedUrl },
								});
							} else if (isAudio) {
								contentParts.push({
									type: "input_audio",
									input_audio: { url: stagedUrl },
								});
							} else {
								contentParts.push({
									type: "file",
									file: {
										file_url: stagedUrl,
										...(filename ? { filename } : {}),
									},
								});
							}
							continue;
						}

						return { eligible: false, reason: "unsupported_media" };
					}
				}

				if (!hasNonTextPart && contentParts.length === 1) {
					messages.push({
						role: "user",
						content: String(contentParts[0]?.text ?? ""),
					});
				} else {
					messages.push({ role: "user", content: contentParts });
				}
			}
		}
	}

	const responseFormat = isPlainRecord(callOptions.responseFormat)
		? callOptions.responseFormat
		: undefined;
	let batchResponseFormat: Record<string, unknown> | undefined;
	if (responseFormat?.type === "json") {
		if (
			responseFormat.schema &&
			isPlainRecord(responseFormat.schema) &&
			transport.capabilities.structuredOutputs
		) {
			batchResponseFormat = {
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
			};
		} else {
			batchResponseFormat = { type: "json_object" };
		}
	}

	const reasoningFields = extractReasoningFields(
		callOptions.providerOptions,
		modelSettings,
	);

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
		...reasoningFields,
	};

	const requestHash = contentHash({
		modelRequested,
		body,
	});
	const payloadBytes = Buffer.byteLength(JSON.stringify(body), "utf8") + 128;

	return {
		eligible: true,
		body,
		requestHash,
		mediaCount,
		payloadBytes,
	};
}

// ---------- Result Hydrator (BatchResultItem -> AI SDK v6 LanguageModelV3GenerateResult) ----------

type UnifiedFinishReason =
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
			},
		},
	};
}

// ---------- SQLite Lookup & Wave Collector ----------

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
		if (!input.consumedBatchItemsInPass?.has(passKey)) {
			const existingAttempt = await client.execute({
				sql: `SELECT 1 FROM attempts
				      WHERE run_id = ? AND status = 'ok'
				        AND json_extract(usage_json, '$.raw.batchJobId') = ?
				        AND json_extract(usage_json, '$.raw.customId') = ?
				      LIMIT 1`,
				args: [input.runId, batchJobId, customId],
			});
			if (existingAttempt.rows.length > 0) {
				dedupAttempt = true;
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

	const activeJobStatuses = new Set([
		"submitting",
		"validating",
		"in_progress",
		"finalizing",
	]);
	const inFlightRow = rows.find(
		(r) =>
			activeJobStatuses.has(String(r.job_status)) &&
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

export interface PendingBatchWaveRequest {
	readonly pipelineRunId: string;
	readonly pipelineId: string;
	readonly runId: string;
	readonly itemKey: string;
	readonly stageId: string;
	readonly agentName?: string;
	readonly modelRequested: string;
	readonly batchModelId: string;
	readonly providerPin?: string;
	readonly transport: BatchTransport;
	readonly endpoint: BatchEndpointKind;
	readonly requestHash: string;
	readonly body: BatchChatRequestBody;
	readonly mediaCount: number;
	readonly payloadBytes: number;
}

export interface FlushedBatchJobRecord {
	readonly batchJobId: string;
	readonly externalBatchId: string;
	readonly transportId: string;
	readonly stageId: string;
	readonly totalRequests: number;
	readonly status: BatchJobStatus;
}

export interface BatchWaveFlushOutcome {
	readonly submitted: FlushedBatchJobRecord[];
	readonly bypassedEntries: PendingBatchWaveRequest[];
}

export class BatchWaveCollector {
	private readonly entries = new Map<string, PendingBatchWaveRequest>();
	private readonly linkedExistingJobIds = new Set<string>();
	private readonly linkedExistingRuns = new Set<string>();
	private readonly waitingRunIds = new Map<
		string,
		{ runId: string; itemKey: string; stageId: string; probeId?: string }
	>();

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

	get waitingItems(): ReadonlyArray<{
		runId: string;
		itemKey: string;
		stageId: string;
		probeId?: string;
	}> {
		return [...this.waitingRunIds.values()];
	}

	markItemWaiting(item: {
		runId: string;
		itemKey: string;
		stageId: string;
		probeId?: string;
	}): void {
		this.waitingRunIds.set(`${item.runId}::${item.stageId}`, item);
	}

	linkExistingInFlightJob(
		batchJobId: string,
		item: { runId: string; itemKey: string; stageId: string; probeId?: string },
	): void {
		this.linkedExistingJobIds.add(batchJobId);
		this.linkedExistingRuns.add(item.runId);
		this.markItemWaiting(item);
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

async function persistAndSubmitBatchChunk(
	client: Client,
	args: {
		chunk: PendingBatchWaveRequest[];
		transport: BatchTransport;
		batchConfig: AqvenBatchConfig;
		waveIndex: number;
		signal?: AbortSignal;
	},
): Promise<FlushedBatchJobRecord> {
	const { chunk, transport, batchConfig, waveIndex, signal } = args;
	const first = chunk[0] as PendingBatchWaveRequest;
	const batchJobId = `bjob_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
	const createdAt = nowIso();

	const chunkMediaCount = chunk.reduce((sum, r) => sum + r.mediaCount, 0);
	const chunkPayloadBytes = chunk.reduce((sum, r) => sum + r.payloadBytes, 0);

	const preparedItems = chunk.map((entry, idx) => ({
		customId: `req_${idx}_${entry.requestHash.slice(0, 12)}`,
		entry,
	}));

	// 1. Persist `batch_jobs` (submitting) + `batch_job_items` (pending) BEFORE calling remote submitBatch
	await client.batch(
		[
			{
				sql: `INSERT INTO batch_jobs (
				        batch_job_id, pipeline_run_id, pipeline_id, stage_id, wave_index,
				        transport_id, endpoint, model_requested, batch_model_id, provider_pin,
				        status, total_requests, completed_requests, failed_requests,
				        media_items_count, payload_bytes, created_at
				      )
				      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'submitting', ?, 0, 0, ?, ?, ?)`,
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

	const requests: BatchRequestItem[] = preparedItems.map(
		({ customId, entry }) => ({
			customId,
			body: entry.body,
			mediaCount: entry.mediaCount,
			estimatedBytes: entry.payloadBytes,
		}),
	);

	try {
		const submitOut = await transport.submitBatch({
			batchJobId,
			pipelineRunId: first.pipelineRunId,
			stageId: first.stageId,
			endpoint: first.endpoint,
			modelId: first.batchModelId,
			...(first.providerPin ? { providerPin: first.providerPin } : {}),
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
			stageId: first.stageId,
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
						sql: `UPDATE batch_jobs SET status = 'failed', error = ?, completed_at = ? WHERE batch_job_id = ?`,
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
				stageId: first.stageId,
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

// ---------- Poller, Result Downloader & Poison-Pill Quarantine ----------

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
}

function resolveTransportById(
	transportId: string,
	batchConfig: AqvenBatchConfig | undefined,
	transportOverride?: BatchTransport,
): BatchTransport | undefined {
	if (transportOverride) {
		if (
			transportOverride.id === transportId ||
			!batchConfig?.transports?.[transportId]
		) {
			return transportOverride;
		}
	}
	return (
		batchConfig?.transports?.[transportId] ??
		(batchConfig?.defaultTransport
			? batchConfig.transports?.[batchConfig.defaultTransport]
			: undefined)
	);
}

async function loadBatchRequestBodiesInSlices(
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

export async function pollAndHydrateBatchJobs(
	options: PollAndHydrateBatchJobsOptions,
): Promise<PollAndHydrateSummary> {
	const { client, batchConfig, transportOverride, signal } = options;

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

			// Reconcile batch-level cost across items if individual items omitted costUsd
			let sumExplicitItemCost = 0;
			let hasExplicitItemCost = false;
			let totalBatchTokens = 0;
			let okCount = 0;
			let failCount = 0;

			for (const row of itemRows) {
				const cid = String(row.custom_id);
				const res = byCustomId.get(cid);
				if (res?.ok) {
					okCount += 1;
					const tokens =
						(res.usage?.inputTokens ?? 0) + (res.usage?.outputTokens ?? 0);
					totalBatchTokens += tokens;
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
						      SET status = 'completed',
						          response_json = ?,
						          usage_json = ?,
						          completed_at = ?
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
						      SET status = 'failed',
						          error_code = ?,
						          error_message = ?,
						          completed_at = ?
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
				      SET status = 'completed',
				          completed_requests = ?,
				          failed_requests = ?,
				          actual_cost_usd = ?,
				          last_polled_at = ?,
				          completed_at = ?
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

			if (offendingId) {
				const offendingRow = itemRows.find(
					(r) => String(r.custom_id) === offendingId,
				);
				await client.batch(
					[
						{
							sql: `UPDATE batch_jobs
							      SET status = 'failed',
							          error = ?,
							          last_polled_at = ?,
							          completed_at = ?
							      WHERE batch_job_id = ?`,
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
							      SET status = 'quarantined',
							          error_code = 'content_blocked',
							          error_message = ?,
							          completed_at = ?
							      WHERE batch_job_id = ? AND custom_id = ?`,
							args: [
								statusOut.error ?? "Quarantined by batch content screening",
								completedAt,
								batchJobId,
								offendingId,
							],
						},
						{
							sql: `UPDATE batch_job_items
							      SET status = 'cancelled',
							          completed_at = ?
							      WHERE batch_job_id = ? AND custom_id != ?`,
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
					const requestBodies = await loadBatchRequestBodiesInSlices(
						client,
						batchJobId,
						cleanRows.map((r) => String(r.custom_id)),
					);
					const cleanChunk: PendingBatchWaveRequest[] = [];
					for (const r of cleanRows) {
						const loadedReq = requestBodies.get(String(r.custom_id));
						if (!loadedReq) continue;
						cleanChunk.push({
							pipelineRunId: String(r.pipeline_run_id),
							pipelineId: String(jobRow.pipeline_id),
							runId: String(r.run_id),
							itemKey: String(r.item_key),
							stageId: String(r.stage_id),
							...(r.agent_name ? { agentName: String(r.agent_name) } : {}),
							modelRequested: String(r.model_requested),
							batchModelId: String(jobRow.batch_model_id),
							...(jobRow.provider_pin
								? { providerPin: String(jobRow.provider_pin) }
								: {}),
							transport,
							endpoint: String(jobRow.endpoint) as BatchEndpointKind,
							requestHash: String(r.request_hash),
							body: loadedReq.body,
							mediaCount: Number(r.has_media ?? 0) > 0 ? 1 : 0,
							payloadBytes: loadedReq.payloadBytes,
						});
					}

					const resubmitted = await persistAndSubmitBatchChunk(client, {
						chunk: cleanChunk,
						transport,
						batchConfig: batchConfig ?? {},
						waveIndex: Number(jobRow.wave_index ?? 1),
						signal,
					});
					summary.resubmittedJobIds.push(resubmitted.batchJobId);
					if (
						resubmitted.status === "validating" ||
						resubmitted.status === "in_progress" ||
						resubmitted.status === "finalizing"
					) {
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

			// Automatic batch-to-batch provider failover when submission/validation failed (0 completed requests)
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
							sql: `UPDATE batch_jobs
							      SET status = 'failed',
							          error = ?,
							          last_polled_at = ?,
							          completed_at = ?
							      WHERE batch_job_id = ?`,
							args: [reroutedNote, polledAt, completedAt, batchJobId],
						},
						{
							sql: `UPDATE batch_job_items
							      SET status = 'cancelled',
							          error_code = 'provider_rerouted',
							          error_message = ?,
							          completed_at = ?
							      WHERE batch_job_id = ?`,
							args: [reroutedNote, completedAt, batchJobId],
						},
					],
					"write",
				);
				summary.failedJobIds.push(batchJobId);

				const reroutedBatchModelId = transport.resolveBatchModelId
					? transport.resolveBatchModelId(modelRequested, nextFallbackPin)
					: modelRequested;
				const requestBodies = await loadBatchRequestBodiesInSlices(
					client,
					batchJobId,
					itemRows.map((r) => String(r.custom_id)),
				);
				const reroutedChunk: PendingBatchWaveRequest[] = [];
				for (const r of itemRows) {
					const loadedReq = requestBodies.get(String(r.custom_id));
					if (!loadedReq) continue;
					reroutedChunk.push({
						pipelineRunId: String(r.pipeline_run_id),
						pipelineId: String(jobRow.pipeline_id),
						runId: String(r.run_id),
						itemKey: String(r.item_key),
						stageId: String(r.stage_id),
						...(r.agent_name ? { agentName: String(r.agent_name) } : {}),
						modelRequested,
						batchModelId: reroutedBatchModelId,
						providerPin: nextFallbackPin,
						transport,
						endpoint: String(jobRow.endpoint) as BatchEndpointKind,
						requestHash: String(r.request_hash),
						body: loadedReq.body,
						mediaCount: Number(r.has_media ?? 0) > 0 ? 1 : 0,
						payloadBytes: loadedReq.payloadBytes,
					});
				}
				const resubmitted = await persistAndSubmitBatchChunk(client, {
					chunk: reroutedChunk,
					transport,
					batchConfig: batchConfig ?? {},
					waveIndex: Number(jobRow.wave_index ?? 1),
					signal,
				});
				summary.resubmittedJobIds.push(resubmitted.batchJobId);
				if (
					resubmitted.status === "validating" ||
					resubmitted.status === "in_progress" ||
					resubmitted.status === "finalizing"
				) {
					summary.stillOpenJobIds.push(resubmitted.batchJobId);
				}
				continue;
			}

			await client.batch(
				[
					{
						sql: `UPDATE batch_jobs
						      SET status = 'failed',
						          error = ?,
						          last_polled_at = ?,
						          completed_at = ?
						      WHERE batch_job_id = ?`,
						args: [attributedError, polledAt, completedAt, batchJobId],
					},
					{
						sql: `UPDATE batch_job_items
						      SET status = 'failed',
						          error_code = 'batch_failed',
						          error_message = ?,
						          completed_at = ?
						      WHERE batch_job_id = ?`,
						args: [attributedError, completedAt, batchJobId],
					},
				],
				"write",
			);
			summary.failedJobIds.push(batchJobId);
			continue;
		}

		// expired | cancelled
		const terminalAt = nowIso();
		const nextItemStatus =
			statusOut.status === "cancelled" ? "cancelled" : "failed";
		await client.batch(
			[
				{
					sql: `UPDATE batch_jobs
					      SET status = ?,
					          error = COALESCE(?, error),
					          last_polled_at = ?,
					          completed_at = ?
					      WHERE batch_job_id = ?`,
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
				},
			],
			"write",
		);
		summary.failedJobIds.push(batchJobId);
	}

	return summary;
}

export async function hasUnrecoveredFailedBatchItems(
	client: Client,
	filter: { pipelineRunId: string; stageId?: string },
): Promise<boolean> {
	const clauses = [
		"i.pipeline_run_id = ?",
		"i.status = 'failed'",
		`NOT EXISTS (
		   SELECT 1 FROM pipeline_stage_results psr
		   WHERE psr.run_id = i.run_id
		     AND psr.stage_id = i.stage_id
		     AND psr.status IN ('done', 'skipped')
		 )`,
		`NOT EXISTS (
		   SELECT 1 FROM batch_job_items i2
		   JOIN batch_jobs j2 ON j2.batch_job_id = i2.batch_job_id
		   WHERE i2.run_id = i.run_id
		     AND i2.stage_id = i.stage_id
		     AND (
		       i2.request_hash = i.request_hash
		       OR (i2.model_requested = i.model_requested AND i2.rowid > i.rowid)
		     )
		     AND (
		       i2.status IN ('completed', 'quarantined')
		       OR (
		         i2.status IN ('pending', 'submitted')
		         AND j2.status IN ('collecting', 'submitting', 'validating', 'in_progress', 'finalizing')
		       )
		     )
		 )`,
	];
	const args: string[] = [filter.pipelineRunId];
	if (filter.stageId) {
		clauses.push("i.stage_id = ?");
		args.push(filter.stageId);
	}
	const res = await client.execute({
		sql: `SELECT COUNT(*) AS n FROM batch_job_items i WHERE ${clauses.join(" AND ")}`,
		args,
	});
	return Number(res.rows[0]?.n ?? 0) > 0;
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
		throw new Error(`Batch job "${options.batchJobId}" not found`);
	}
	const currentStatus = String(jobRow.status);
	if (
		currentStatus !== "failed" &&
		currentStatus !== "expired" &&
		currentStatus !== "cancelled"
	) {
		throw new Error(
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
		throw new Error(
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
		throw new Error(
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
	const requestBodies = await loadBatchRequestBodiesInSlices(
		client,
		options.batchJobId,
		rowsToSubmit.map((r) => String(r.custom_id)),
	);

	const chunk: PendingBatchWaveRequest[] = [];
	for (const r of rowsToSubmit) {
		const loadedReq = requestBodies.get(String(r.custom_id));
		if (!loadedReq) continue;
		const normalizedHash = contentHash({
			modelRequested,
			body: loadedReq.body,
		});
		chunk.push({
			pipelineRunId: String(r.pipeline_run_id),
			pipelineId: String(jobRow.pipeline_id),
			runId: String(r.run_id),
			itemKey: String(r.item_key),
			stageId: String(r.stage_id),
			...(r.agent_name ? { agentName: String(r.agent_name) } : {}),
			modelRequested,
			batchModelId,
			...(nextPin ? { providerPin: nextPin } : {}),
			transport,
			endpoint: String(jobRow.endpoint) as BatchEndpointKind,
			requestHash: normalizedHash,
			body: loadedReq.body,
			mediaCount: Number(r.has_media ?? 0) > 0 ? 1 : 0,
			payloadBytes: loadedReq.payloadBytes,
		});
	}

	await client.batch(
		[
			{
				sql: `UPDATE batch_job_items
				      SET status = 'cancelled',
				          completed_at = COALESCE(completed_at, ?)
				      WHERE batch_job_id = ? AND status != 'completed'`,
				args: [now, options.batchJobId],
			},
			{
				sql: `UPDATE pipeline_runs
				      SET status = 'waiting_batch',
				          finished_at = NULL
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

// ---------- Built-in Provider-Agnostic Transports ----------

export const DEFAULT_MOCK_BATCH_CAPABILITIES: BatchTransportCapabilities = {
	inlineBase64Images: true,
	imageUrls: true,
	inlineBase64Files: true,
	fileUrls: true,
	videoUrls: true,
	inlineVideo: false,
	audioUrls: true,
	inlineAudio: true,
	structuredOutputs: true,
	embeddings: true,
	maxRequestsPerBatch: 10_000,
	maxBytesPerBatch: 150 * 1024 * 1024,
	maxMediaItemsPerBatch: 300,
};

export interface MockBatchStoredJob {
	externalBatchId: string;
	input: BatchSubmitInput;
	polls: number;
	cancelled: boolean;
	blockedCustomId?: string;
	blockedMessage?: string;
	results?: BatchResultItem[];
	totalCostUsd?: number;
}

export interface MockBatchTransportOptions {
	id?: string;
	/** Number of `getBatchStatus` polls required to transition to `"completed"` (default: `1`). */
	pollsBeforeComplete?: number;
	capabilities?: Partial<BatchTransportCapabilities>;
	/** Discounted batch input token price per 1K tokens (default: `$0.0005`, 50% of `$0.001` sync). */
	inputCostPer1kUsd?: number;
	/** Discounted batch output token price per 1K tokens (default: `$0.001`, 50% of `$0.002` sync). */
	outputCostPer1kUsd?: number;
	providerObserved?: string;
	/** Optional shared state map allowing process restart simulation across two transport instances! */
	sharedStore?: Map<string, MockBatchStoredJob>;
	/** Optional predicate simulating provider batch-level content screening refusal (`offendingCustomId`). */
	shouldBlockRequest?: (
		req: BatchRequestItem,
		input: BatchSubmitInput,
	) => boolean | string | { message?: string };
	/** Optional per-request custom generator for deterministic test scenarios (e.g. Round-2 repair). */
	generateResponse?: (
		req: BatchRequestItem,
		input: BatchSubmitInput,
	) =>
		| {
				ok?: boolean;
				text?: string;
				json?: unknown;
				finishReason?: string;
				inputTokens?: number;
				outputTokens?: number;
				costUsd?: number;
				modelObserved?: string;
				providerObserved?: string;
				error?: BatchResultItem["error"];
		  }
		| undefined
		| Promise<
				| {
						ok?: boolean;
						text?: string;
						json?: unknown;
						finishReason?: string;
						inputTokens?: number;
						outputTokens?: number;
						costUsd?: number;
						modelObserved?: string;
						providerObserved?: string;
						error?: BatchResultItem["error"];
				  }
				| undefined
		  >;
	supportsModel?: BatchTransport["supportsModel"];
	resolveBatchModelId?: BatchTransport["resolveBatchModelId"];
}

export interface MockBatchTransport extends BatchTransport {
	readonly counters: {
		submitBatch: number;
		getBatchStatus: number;
		getBatchResults: number;
		cancelBatch: number;
	};
	readonly submissions: BatchSubmitInput[];
	readonly store: Map<string, MockBatchStoredJob>;
}

function sampleResponseTextFromBatchBody(
	body: BatchChatRequestBody | Record<string, unknown>,
): string {
	const rf = isPlainRecord(body.response_format)
		? body.response_format
		: undefined;
	if (rf?.type === "json_schema" && isPlainRecord(rf.json_schema)) {
		const schema = rf.json_schema.schema;
		if (schema && typeof schema === "object") {
			return JSON.stringify(sampleFromJsonSchema(schema));
		}
	}
	return JSON.stringify({ text: "mock" });
}

export function createMockBatchTransport(
	options: MockBatchTransportOptions = {},
): MockBatchTransport {
	const id = options.id ?? "mock";
	const pollsBeforeComplete = Math.max(1, options.pollsBeforeComplete ?? 1);
	const inputCostPer1k = options.inputCostPer1kUsd ?? 0.0005;
	const outputCostPer1k = options.outputCostPer1kUsd ?? 0.001;
	const defaultProviderObserved = options.providerObserved ?? "mock-batch";
	const capabilities: BatchTransportCapabilities = {
		...DEFAULT_MOCK_BATCH_CAPABILITIES,
		...(options.capabilities ?? {}),
	};

	const store = options.sharedStore ?? new Map<string, MockBatchStoredJob>();
	const submissions: BatchSubmitInput[] = [];
	const counters = {
		submitBatch: 0,
		getBatchStatus: 0,
		getBatchResults: 0,
		cancelBatch: 0,
	};

	const materializeJobResults = async (
		job: MockBatchStoredJob,
	): Promise<BatchResultItem[]> => {
		if (job.results) return job.results;
		const results: BatchResultItem[] = [];
		let totalCost = 0;
		for (const req of job.input.requests) {
			const custom = options.generateResponse
				? await options.generateResponse(req, job.input)
				: undefined;
			if (custom && custom.ok === false) {
				results.push({
					customId: req.customId,
					ok: false,
					error: custom.error ?? {
						code: "mock_item_error",
						message: "Simulated item failure",
					},
				});
				continue;
			}
			const text =
				custom?.text !== undefined
					? custom.text
					: custom?.json !== undefined
						? JSON.stringify(custom.json)
						: sampleResponseTextFromBatchBody(req.body);
			const inputTokens = custom?.inputTokens ?? 100;
			const outputTokens = custom?.outputTokens ?? 50;
			// 50% discounted batch cost
			const costUsd =
				custom?.costUsd ??
				Math.round(
					((inputTokens / 1000) * inputCostPer1k +
						(outputTokens / 1000) * outputCostPer1k) *
						1_000_000,
				) / 1_000_000;
			totalCost += costUsd;
			results.push({
				customId: req.customId,
				ok: true,
				text,
				finishReason: custom?.finishReason ?? "stop",
				modelObserved: custom?.modelObserved ?? job.input.modelId,
				providerObserved:
					custom?.providerObserved ??
					job.input.providerPin ??
					defaultProviderObserved,
				usage: {
					inputTokens,
					outputTokens,
					totalTokens: inputTokens + outputTokens,
					costUsd,
				},
			});
		}
		job.results = results;
		job.totalCostUsd = Math.round(totalCost * 1_000_000) / 1_000_000;
		return results;
	};

	return {
		id,
		capabilities,
		counters,
		submissions,
		store,
		...(options.supportsModel ? { supportsModel: options.supportsModel } : {}),
		...(options.resolveBatchModelId
			? { resolveBatchModelId: options.resolveBatchModelId }
			: {}),

		async submitBatch(input: BatchSubmitInput): Promise<BatchSubmitOutput> {
			counters.submitBatch += 1;
			submissions.push(input);
			const externalBatchId = `mock_batch_${counters.submitBatch}_${randomUUID().slice(0, 8)}`;

			let blockedCustomId: string | undefined;
			let blockedMessage: string | undefined;
			if (options.shouldBlockRequest) {
				for (const req of input.requests) {
					const verdict = options.shouldBlockRequest(req, input);
					if (verdict) {
						blockedCustomId = req.customId;
						blockedMessage =
							typeof verdict === "string"
								? verdict
								: typeof verdict === "object" && verdict.message
									? verdict.message
									: `Batch validation failed: request ${req.customId} rejected due to prohibited content`;
						break;
					}
				}
			}

			const estimatedPerReq =
				(100 / 1000) * inputCostPer1k + (50 / 1000) * outputCostPer1k;
			const storedJob: MockBatchStoredJob = {
				externalBatchId,
				input,
				polls: 0,
				cancelled: false,
				...(blockedCustomId ? { blockedCustomId, blockedMessage } : {}),
			};
			if (!blockedCustomId) {
				await materializeJobResults(storedJob);
			}
			store.set(externalBatchId, storedJob);

			return {
				externalBatchId,
				status: blockedCustomId ? "validating" : "in_progress",
				batchModelId: input.modelId,
				providerObserved: input.providerPin ?? defaultProviderObserved,
				estimatedCostUsd:
					Math.round(estimatedPerReq * input.requests.length * 1_000_000) /
					1_000_000,
			};
		},

		async getBatchStatus(externalBatchId: string): Promise<BatchStatusOutput> {
			counters.getBatchStatus += 1;
			const job = store.get(externalBatchId);
			if (!job) {
				throw new Error(`Mock batch job not found: ${externalBatchId}`);
			}
			if (job.cancelled) {
				return {
					externalBatchId,
					status: "cancelled",
					totalRequests: job.input.requests.length,
					completedRequests: 0,
					failedRequests: 0,
				};
			}
			job.polls += 1;
			if (job.blockedCustomId) {
				return {
					externalBatchId,
					status: "failed",
					totalRequests: job.input.requests.length,
					completedRequests: 0,
					failedRequests: job.input.requests.length,
					error: job.blockedMessage,
					offendingCustomId: job.blockedCustomId,
				};
			}
			if (job.polls < pollsBeforeComplete) {
				return {
					externalBatchId,
					status: "in_progress",
					totalRequests: job.input.requests.length,
					completedRequests: 0,
					failedRequests: 0,
					providerObserved: job.input.providerPin ?? defaultProviderObserved,
				};
			}
			const results = await materializeJobResults(job);
			const completedRequests = results.filter((r) => r.ok).length;
			const failedRequests = results.length - completedRequests;
			return {
				externalBatchId,
				status: "completed",
				totalRequests: results.length,
				completedRequests,
				failedRequests,
				actualCostUsd: job.totalCostUsd,
				providerObserved: job.input.providerPin ?? defaultProviderObserved,
			};
		},

		async getBatchResults(
			externalBatchId: string,
		): Promise<readonly BatchResultItem[]> {
			counters.getBatchResults += 1;
			const job = store.get(externalBatchId);
			if (!job) {
				throw new Error(`Mock batch job not found: ${externalBatchId}`);
			}
			return materializeJobResults(job);
		},

		async cancelBatch(externalBatchId: string): Promise<void> {
			counters.cancelBatch += 1;
			const job = store.get(externalBatchId);
			if (job) {
				job.cancelled = true;
			}
		},
	};
}

// ---------- Generic Zero-Dependency REST `/v1/batches` Transport ----------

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
		// Seconds vs milliseconds epoch heuristic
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
		// /v1/messages content blocks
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
					// Fallback for servers returning inline `results` on `GET /batches/{id}`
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
