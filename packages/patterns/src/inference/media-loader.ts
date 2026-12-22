import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelMessage, UIMessage } from "ai";
import { isRecord } from "./agent";
import type { InferenceRunOptions } from "./types";

const LOCAL_MEDIA_EXT_RE =
	/\.(?:jpe?g|png|webp|gif|bmp|avif|svg|pdf|mp4|webm|mov|mp3|wav|ogg|m4a|flac)$/i;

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
): Promise<unknown> {
	if (payload instanceof Uint8Array) {
		return markBinaryJsonSafe(payload);
	}
	if (payload instanceof URL) {
		if (payload.protocol === "file:") {
			const fsPath = fileURLToPath(payload);
			if (existsSync(fsPath)) {
				return markBinaryJsonSafe(new Uint8Array(await readFile(fsPath)));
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
				return markBinaryJsonSafe(new Uint8Array(await readFile(fsPath)));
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
			return markBinaryJsonSafe(new Uint8Array(await readFile(resolved)));
		}
	}
	return payload;
}

/** Lazily resolve local `mediaPath()` file paths and `file://` URLs into `Uint8Array` at VLM call time. */
export async function resolveLocalMediaPartsInMessages(
	messages: UIMessage[] | ModelMessage[] | undefined,
): Promise<UIMessage[] | ModelMessage[] | undefined> {
	if (!messages || messages.length === 0) return messages;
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
						const nextImage = await resolveSingleLocalMediaPayload(rec.image);
						if (nextImage !== rec.image) {
							msgMutated = true;
							return { ...rec, image: nextImage };
						}
					} else if (rec.type === "file" && "data" in rec) {
						const nextData = await resolveSingleLocalMediaPayload(rec.data);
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
			return { ...msg, content: nextContent };
		}),
	);
	return mutated
		? (resolvedMessages as UIMessage[] | ModelMessage[])
		: messages;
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
	return resolveLocalMediaPartsInMessages(roundMessages);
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
