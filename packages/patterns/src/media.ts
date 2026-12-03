import type { FilePart, ImagePart, ModelMessage, TextPart } from "ai";
import { z } from "zod";
import { nonBlankString } from "./schema";

export const CONTENT_META_KEY = "x-content" as const;

export type MediaMimePattern =
	| `image/${string}`
	| `video/${string}`
	| `audio/${string}`
	| "application/pdf";

export interface MediaStringOptions {
	readonly timeRange?: boolean;
	readonly description?: string;
}

export interface ContentTextOptions {
	readonly language?: string;
	readonly allowEmpty?: boolean;
	readonly description?: string;
}

export interface ContentObjectFields {
	readonly src: string;
	readonly mediaType?: string;
	readonly startSec?: string;
	readonly endSec?: string;
	readonly page?: string;
	readonly label?: string;
}

export interface WithContentMeta {
	readonly mediaType:
		| MediaMimePattern
		| "text/markdown"
		| "text/code"
		| "text/plain";
	readonly source?: "uri" | "path" | "base64" | "inline";
	readonly language?: string;
	readonly timeRange?: boolean;
	readonly fields?: ContentObjectFields;
}

function buildContentMetaRecord(
	meta: WithContentMeta,
): Record<string, unknown> {
	const resolvedSource = meta.fields ? "object" : meta.source;
	const xContent: Record<string, unknown> = {
		...(resolvedSource ? { source: resolvedSource } : {}),
		...(meta.language ? { language: meta.language } : {}),
		...(meta.timeRange ? { timeRange: true, timeFragment: true } : {}),
		...(meta.fields ? { fields: { ...meta.fields } } : {}),
	};
	return {
		contentMediaType: meta.mediaType,
		...(meta.source === "uri" ? { format: "uri" } : {}),
		...(meta.source === "path" ? { format: "uri-reference" } : {}),
		...(meta.source === "base64" ? { contentEncoding: "base64" } : {}),
		...(Object.keys(xContent).length > 0
			? { [CONTENT_META_KEY]: xContent }
			: {}),
	};
}

/** URL (`https://...`, `data:...`, `/api/media/...`), optionally with `#t=start,end` or `#page=N`. */
export function mediaUrl(
	mediaType: MediaMimePattern,
	options?: MediaStringOptions,
) {
	const base = options?.description
		? nonBlankString.describe(options.description)
		: nonBlankString;
	return base.meta(
		buildContentMetaRecord({
			mediaType,
			source: "uri",
			timeRange: options?.timeRange,
		}),
	);
}

/** Workspace- or dataset-relative file path (e.g. `"images/01.jpg"`, `"clips/a.mp4#t=12.5,24"`). */
export function mediaPath(
	mediaType: MediaMimePattern,
	options?: MediaStringOptions,
) {
	const base = options?.description
		? nonBlankString.describe(options.description)
		: nonBlankString;
	return base.meta(
		buildContentMetaRecord({
			mediaType,
			source: "path",
			timeRange: options?.timeRange,
		}),
	);
}

/** Inline base64-encoded media payload (offloaded to `.aqven/blobs` on journal write). */
export function mediaBase64(
	mediaType: MediaMimePattern,
	options?: { readonly description?: string },
) {
	const base = options?.description
		? nonBlankString.describe(options.description)
		: nonBlankString;
	return base.meta(
		buildContentMetaRecord({
			mediaType,
			source: "base64",
		}),
	);
}

/** Formatted inline text: Markdown, syntax-highlighted code, or plain text. */
export function contentText(
	kind: "markdown" | "code" | "plain",
	options?: ContentTextOptions,
) {
	const mediaType =
		kind === "markdown"
			? "text/markdown"
			: kind === "code"
				? "text/code"
				: "text/plain";
	const raw = options?.allowEmpty ? z.string() : nonBlankString;
	const base = options?.description ? raw.describe(options.description) : raw;
	return base.meta(
		buildContentMetaRecord({
			mediaType,
			source: "inline",
			language: options?.language,
		}),
	);
}

/** Attach multimodal content metadata to an existing Zod schema (`allowedField`, `z.object`, etc.). */
export function withContent<T extends z.ZodType>(
	schema: T,
	meta: WithContentMeta,
): T {
	return schema.meta(buildContentMetaRecord(meta)) as T;
}

export type MediaPayload = string | Uint8Array | ArrayBuffer | URL;

export type InterleavedMediaPart = TextPart | ImagePart | FilePart;

export type InterleavedMediaOptions<TItem> =
	| {
			readonly label?: (
				item: TItem,
				index: number,
			) => string | null | undefined;
			readonly data: (item: TItem, index: number) => MediaPayload;
			readonly mediaType: (item: TItem, index: number) => string;
			readonly filename?: (item: TItem, index: number) => string | undefined;
			readonly epilogue?: string;
			readonly toParts?: never;
			readonly src?: never;
	  }
	| {
			readonly label?: (
				item: TItem,
				index: number,
			) => string | null | undefined;
			readonly src: (item: TItem, index: number) => MediaPayload;
			readonly mediaType: (item: TItem, index: number) => string;
			readonly filename?: (item: TItem, index: number) => string | undefined;
			readonly epilogue?: string;
			readonly toParts?: never;
			readonly data?: never;
	  }
	| {
			readonly toParts: (
				item: TItem,
				index: number,
			) => readonly InterleavedMediaPart[];
			readonly epilogue?: string;
			readonly label?: never;
			readonly data?: never;
			readonly src?: never;
			readonly mediaType?: never;
			readonly filename?: never;
	  };

/** Assemble a single-turn user `ModelMessage[]` interleaving optional item headers
 * with typed `ImagePart` (`image/*`) or `FilePart` (PDF, audio, video) attachments. */
export function buildInterleavedMediaMessages<TItem>(
	renderedPrompt: string,
	items: readonly TItem[],
	options: InterleavedMediaOptions<TItem>,
): ModelMessage[] {
	const parts: InterleavedMediaPart[] = [
		{ type: "text", text: renderedPrompt },
	];

	for (const [index, item] of items.entries()) {
		if ("toParts" in options && typeof options.toParts === "function") {
			for (const part of options.toParts(item, index)) {
				parts.push(part);
			}
			continue;
		}
		const labelText = options.label?.(item, index);
		if (typeof labelText === "string" && labelText.length > 0) {
			parts.push({ type: "text", text: labelText });
		}
		const selectPayload = options.data ?? options.src;
		const payload = selectPayload(item, index);
		const mime = options.mediaType(item, index).trim();
		if (mime.toLowerCase().startsWith("image/")) {
			parts.push({
				type: "image",
				image: payload,
				mediaType: mime,
			});
		} else {
			const filename = options.filename?.(item, index);
			parts.push({
				type: "file",
				data: payload,
				mediaType: mime,
				...(filename ? { filename } : {}),
			});
		}
	}

	if (typeof options.epilogue === "string" && options.epilogue.length > 0) {
		parts.push({ type: "text", text: options.epilogue });
	}

	return [{ role: "user", content: parts }];
}
