import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ModelMessage, UIMessage } from "ai";
import { isRecord } from "./agent";
import type { InferenceRunOptions } from "./types";

const LOCAL_MEDIA_EXT_RE =
	/\.(?:jpe?g|png|webp|gif|bmp|avif|svg|pdf|mp4|webm|mov|mp3|wav|ogg|m4a|flac)$/i;

/**
 * Non-enumerable symbol set by `@aqven/runtime`'s `wrapModelObjectForExecution`
 * indicating that the model wrapper natively accepts deferred `file://` `URL`
 * media handles and hydrates their bytes inside the leased `LlmQueue` slot
 * (preventing V8 heap OOM when large `andForEach` multimodal waves queue up).
 */
export const DEFERRED_LOCAL_FILE_URLS_SYMBOL = Symbol.for(
	"aqven.execution.supportsDeferredLocalFileUrls",
);

function modelObjectSupportsDeferredFileUrls(model: unknown): boolean {
	if (!model || (typeof model !== "object" && typeof model !== "function")) {
		return false;
	}
	return (
		(model as Record<symbol, unknown>)[DEFERRED_LOCAL_FILE_URLS_SYMBOL] === true
	);
}

export function agentSupportsDeferredLocalFileUrls(agent: unknown): boolean {
	if (!agent || typeof agent !== "object") return false;
	if (modelObjectSupportsDeferredFileUrls(agent)) return true;
	const rawModel = (agent as { model?: unknown }).model;
	if (modelObjectSupportsDeferredFileUrls(rawModel)) return true;
	if (Array.isArray(rawModel) && rawModel.length > 0) {
		return rawModel.every((entry) => {
			if (modelObjectSupportsDeferredFileUrls(entry)) return true;
			if (entry && typeof entry === "object" && "model" in entry) {
				return modelObjectSupportsDeferredFileUrls(
					(entry as { model?: unknown }).model,
				);
			}
			return false;
		});
	}
	return false;
}

/**
 * Attach a non-enumerable `O(1)` `toJSON` descriptor onto a `Uint8Array` (or `Buffer`)
 * media payload so third-party telemetry/tracing `JSON.stringify` / `safeStringify`
 * passes never enumerate millions of byte indices (`"0":255,"1":216,...`) into V8 heap OOM,
 * while keeping `bytes instanceof Uint8Array`, `ArrayBuffer.isView(bytes)`, byte indexing,
 * `Buffer.from(bytes)`, and SHA-256 / blob offloading 100% intact.
 */
export function markBinaryJsonSafe<T extends Uint8Array>(bytes: T): T {
	if (!Object.prototype.hasOwnProperty.call(bytes, "toJSON")) {
		Object.defineProperty(bytes, "toJSON", {
			value: () => ({
				__binary: "Uint8Array",
				byteLength: bytes.byteLength,
			}),
			enumerable: false,
			configurable: true,
		});
	}
	return bytes;
}

/**
 * Walk `Agent.generateText` input messages in place (non-mutating on message objects;
 * attaches non-enumerable `toJSON` on any `Uint8Array` / `Buffer` media views) so
 * direct `agent.generateText(messages)` calls are equally protected from `safeStringify` OOM.
 */
export function guardBinaryMediaInInput<T>(input: T): T {
	if (!Array.isArray(input)) return input;
	for (const msg of input) {
		if (!msg || typeof msg !== "object") continue;
		const rec = msg as Record<string, unknown>;
		if (Array.isArray(rec.content)) {
			for (const part of rec.content) {
				if (!part || typeof part !== "object") continue;
				const p = part as Record<string, unknown>;
				if (p.image instanceof Uint8Array) {
					markBinaryJsonSafe(p.image);
				}
				if (p.data instanceof Uint8Array) {
					markBinaryJsonSafe(p.data);
				}
			}
		}
	}
	return input;
}

async function resolveSingleLocalMediaPayload(
	payload: unknown,
	deferFileReads = false,
): Promise<unknown> {
	if (payload instanceof Uint8Array) {
		return markBinaryJsonSafe(payload);
	}
	if (payload instanceof URL) {
		if (payload.protocol === "file:") {
			const fsPath = fileURLToPath(payload);
			if (existsSync(fsPath)) {
				return deferFileReads
					? payload
					: markBinaryJsonSafe(new Uint8Array(await readFile(fsPath)));
			}
		}
		return payload;
	}
	if (typeof payload !== "string") {
		return payload;
	}
	const trimmed = payload.trim();
	if (
		trimmed.length === 0 ||
		/^https?:\/\//i.test(trimmed) ||
		/^data:/i.test(trimmed)
	) {
		return payload;
	}
	if (/^file:\/\//i.test(trimmed)) {
		try {
			const fsPath = fileURLToPath(trimmed);
			if (existsSync(fsPath)) {
				return deferFileReads
					? pathToFileURL(fsPath)
					: markBinaryJsonSafe(new Uint8Array(await readFile(fsPath)));
			}
		} catch {
			return payload;
		}
		return payload;
	}
	if (
		trimmed.length <= 1024 &&
		(trimmed.includes("/") ||
			trimmed.includes("\\") ||
			LOCAL_MEDIA_EXT_RE.test(trimmed))
	) {
		const resolved = path.resolve(trimmed);
		if (existsSync(resolved)) {
			return deferFileReads
				? pathToFileURL(resolved)
				: markBinaryJsonSafe(new Uint8Array(await readFile(resolved)));
		}
	}
	return payload;
}

/**
 * Hydrate any deferred `file://` `URL` (or `file://` string) handles inside an
 * AI SDK `LanguageModelV3Prompt` into `markBinaryJsonSafe(Uint8Array)` right
 * inside a leased `LlmQueue` execution slot, returning a shallow-cloned prompt
 * so callers never retain raw binary buffers across retries or queued items.
 */
export async function hydrateDeferredLocalFileUrlsInPrompt(
	prompt: unknown,
): Promise<unknown> {
	if (!Array.isArray(prompt) || prompt.length === 0) return prompt;
	let promptMutated = false;
	const nextPrompt = await Promise.all(
		prompt.map(async (msg) => {
			if (!msg || typeof msg !== "object") return msg;
			const msgRec = msg as Record<string, unknown>;
			if (!Array.isArray(msgRec.content)) return msg;
			let contentMutated = false;
			const nextContent = await Promise.all(
				msgRec.content.map(async (part) => {
					if (!part || typeof part !== "object") return part;
					const partRec = part as Record<string, unknown>;
					for (const field of ["data", "image"] as const) {
						if (!(field in partRec)) continue;
						const rawVal = partRec[field];
						let filePath: string | null = null;
						if (rawVal instanceof URL && rawVal.protocol === "file:") {
							filePath = fileURLToPath(rawVal);
						} else if (
							typeof rawVal === "string" &&
							/^file:\/\//i.test(rawVal.trim())
						) {
							try {
								filePath = fileURLToPath(rawVal.trim());
							} catch {
								filePath = null;
							}
						}
						if (filePath && existsSync(filePath)) {
							const bytes = markBinaryJsonSafe(
								new Uint8Array(await readFile(filePath)),
							);
							contentMutated = true;
							return { ...partRec, [field]: bytes };
						}
					}
					return part;
				}),
			);
			if (!contentMutated) return msg;
			promptMutated = true;
			return { ...msgRec, content: nextContent };
		}),
	);
	return promptMutated ? nextPrompt : prompt;
}

/** Lazily resolve local `mediaPath()` file paths and `file://` URLs into `Uint8Array` (or deferred `file://` `URL` handles when `deferFileReads` is enabled). */
export async function resolveLocalMediaPartsInMessages(
	messages: UIMessage[] | ModelMessage[] | undefined,
	resolveOptions?: { deferFileReads?: boolean },
): Promise<UIMessage[] | ModelMessage[] | undefined> {
	if (!messages || messages.length === 0) return messages;
	const deferFileReads = Boolean(resolveOptions?.deferFileReads);
	let mutated = false;
	const resolvedMessages = await Promise.all(
		messages.map(async (msg) => {
			if (
				!msg ||
				typeof msg !== "object" ||
				msg.role !== "user" ||
				!("content" in msg) ||
				!Array.isArray(msg.content)
			) {
				return msg;
			}
			let msgMutated = false;
			const nextContent = await Promise.all(
				msg.content.map(async (part) => {
					if (!part || typeof part !== "object") return part;
					const rec = part as unknown as Record<string, unknown>;
					if (rec.type === "image" && "image" in rec) {
						const nextImage = await resolveSingleLocalMediaPayload(
							rec.image,
							deferFileReads,
						);
						if (nextImage !== rec.image) {
							msgMutated = true;
							return { ...rec, image: nextImage };
						}
					} else if (rec.type === "file" && "data" in rec) {
						const nextData = await resolveSingleLocalMediaPayload(
							rec.data,
							deferFileReads,
						);
						if (nextData !== rec.data) {
							msgMutated = true;
							return { ...rec, data: nextData };
						}
					}
					return part;
				}),
			);
			if (!msgMutated) return msg;
			mutated = true;
			return { ...msgRecOf(msg), content: nextContent };
		}),
	);
	return mutated
		? (resolvedMessages as UIMessage[] | ModelMessage[])
		: messages;
}

function msgRecOf(msg: UIMessage | ModelMessage): Record<string, unknown> {
	return msg as unknown as Record<string, unknown>;
}

export function isUIMessage(value: unknown): value is UIMessage {
	return isRecord(value) && Array.isArray(value.parts);
}

export function historyToModelMessages(history: UIMessage[]): ModelMessage[] {
	return history.map((message) => {
		const text = message.parts
			.flatMap((part) =>
				part.type === "text" && typeof part.text === "string"
					? [part.text]
					: [],
			)
			.join("\n");
		const role =
			message.role === "assistant" || message.role === "system"
				? message.role
				: "user";
		return { role, content: text };
	});
}

export async function prepareInitialRoundMessages<I>(
	specMessages:
		| ((input: I, renderedPrompt: string) => ModelMessage[])
		| undefined,
	input: I,
	fullPrompt: string,
	options?: InferenceRunOptions,
	resolveOptions?: { deferFileReads?: boolean },
): Promise<UIMessage[] | ModelMessage[] | undefined> {
	let roundMessages: UIMessage[] | ModelMessage[] | undefined;
	if (options?.messages !== undefined) {
		roundMessages = options.messages;
	} else if (specMessages !== undefined) {
		const builtMessages = specMessages(input, fullPrompt);
		roundMessages = options?.history
			? [...historyToModelMessages(options.history), ...builtMessages]
			: builtMessages;
	} else if (options?.history !== undefined) {
		roundMessages = [
			...options.history,
			{
				id: "prompt",
				role: "user",
				parts: [{ type: "text", text: fullPrompt }],
			},
		];
	}
	return resolveLocalMediaPartsInMessages(roundMessages, resolveOptions);
}

export function appendRepairFeedbackToMessages(
	roundMessages: UIMessage[] | ModelMessage[],
	specHasMessages: boolean,
	repairRound: number,
	feedback: string,
): UIMessage[] | ModelMessage[] {
	const usesUIMessages =
		roundMessages.length > 0 ? isUIMessage(roundMessages[0]) : !specHasMessages;
	return usesUIMessages
		? [
				...(roundMessages as UIMessage[]),
				{
					id: `repair-${repairRound}`,
					role: "user",
					parts: [{ type: "text", text: feedback }],
				},
			]
		: [
				...(roundMessages as ModelMessage[]),
				{
					role: "user",
					content: feedback,
				},
			];
}
