import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { API_BASE } from "@/lib/api";
import { cn } from "@/lib/utils";
import type { ContentKind } from "@aqven/db/enums";
import {
	type ContentDescriptor,
	collectLeafContentDescriptors,
	contentKindFromMediaType,
	extractContentDescriptor,
	isMediaBlobRef,
	resolveSchemaNodeAtPath,
} from "@aqven/shared";
import {
	Code2,
	ExternalLink,
	FileAudio,
	FileText,
	Film,
	ImageOff,
	Maximize2,
	RotateCcw,
	X,
	ZoomIn,
	ZoomOut,
} from "lucide-react";
import { Dialog } from "radix-ui";
import {
	Fragment,
	type MouseEvent,
	type ReactNode,
	useRef,
	useState,
} from "react";
import { CopyButton } from "./copy";
import { type Column, DataTable } from "./data-table";
import { TONE_BADGE_SOFT } from "./tone-classes";

/* ============================================================
   Singleton audio/video playback coordinator
   ============================================================ */

let activeMediaElement: HTMLMediaElement | null = null;

function notifyMediaPlay(el: HTMLMediaElement): void {
	if (activeMediaElement && activeMediaElement !== el) {
		try {
			activeMediaElement.pause();
		} catch {
			// Ignore detached element pause errors
		}
	}
	activeMediaElement = el;
}

function notifyMediaUnmount(el: HTMLMediaElement | null): void {
	if (el && activeMediaElement === el) {
		activeMediaElement = null;
	}
}

/* ============================================================
   Pure fragment & URL/path/blob/base64 resolution helpers
   ============================================================ */

export interface ParsedMediaFragments {
	cleanPath: string;
	hash: string;
	startSec?: number;
	endSec?: number;
	page?: number;
}

export function parseMediaFragments(raw: string): ParsedMediaFragments {
	const hashIdx = raw.indexOf("#");
	if (hashIdx < 0) {
		return { cleanPath: raw, hash: "" };
	}
	const cleanPath = raw.slice(0, hashIdx);
	const hash = raw.slice(hashIdx + 1);
	let startSec: number | undefined;
	let endSec: number | undefined;
	let page: number | undefined;

	const params = new URLSearchParams(hash.replace(/&/g, "&"));
	const tVal = params.get("t");
	if (tVal != null) {
		const [rawStart, rawEnd] = tVal.split(",");
		if (rawStart !== undefined && rawStart !== "") {
			const s = Number(rawStart);
			if (Number.isFinite(s) && s >= 0) startSec = s;
		}
		if (rawEnd !== undefined && rawEnd !== "") {
			const e = Number(rawEnd);
			if (Number.isFinite(e) && e >= 0) endSec = e;
		}
	}
	const pageVal = params.get("page");
	if (pageVal != null && pageVal !== "") {
		const p = Number(pageVal);
		if (Number.isInteger(p) && p >= 1) page = p;
	}

	return {
		cleanPath,
		hash: hash ? `#${hash}` : "",
		...(startSec !== undefined ? { startSec } : {}),
		...(endSec !== undefined ? { endSec } : {}),
		...(page !== undefined ? { page } : {}),
	};
}

export function buildMediaFragmentHash(opts: {
	startSec?: number;
	endSec?: number;
	page?: number;
	existingHash?: string;
}): string {
	const parts: string[] = [];
	if (opts.startSec !== undefined || opts.endSec !== undefined) {
		const s = opts.startSec !== undefined ? String(opts.startSec) : "";
		const e = opts.endSec !== undefined ? `,${opts.endSec}` : "";
		parts.push(`t=${s}${e}`);
	}
	if (opts.page !== undefined) {
		parts.push(`page=${opts.page}`);
	}
	if (parts.length > 0) {
		return `#${parts.join("&")}`;
	}
	return opts.existingHash ?? "";
}

export interface ResolvedMediaSource {
	kind: ContentKind;
	mediaType: string;
	href?: string;
	text?: string;
	label?: string;
	filename?: string;
	sizeBytes?: number;
	startSec?: number;
	endSec?: number;
	page?: number;
	language?: string;
}

export interface ResolveMediaOptions {
	descriptor?: ContentDescriptor;
	baseRef?: string;
	apiBase?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function looksLikeBase64Payload(raw: string): boolean {
	const trimmed = raw.trim();
	if (trimmed.length < 24) return false;
	if (
		trimmed.includes("/") &&
		(trimmed.startsWith("./") ||
			trimmed.startsWith("../") ||
			/\.[a-z0-9]{2,5}(#|$)/i.test(trimmed))
	) {
		return false;
	}
	if (
		trimmed.startsWith("iVBORw0KGgo") ||
		trimmed.startsWith("/9j/") ||
		trimmed.startsWith("R0lGOD") ||
		trimmed.startsWith("UklGR") ||
		trimmed.startsWith("JVBERi0")
	) {
		return true;
	}
	return (
		trimmed.length >= 64 &&
		trimmed.length % 4 === 0 &&
		/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)
	);
}

function inferMimeFromBase64(raw: string, fallback: string): string {
	if (raw.startsWith("iVBORw0KGgo")) return "image/png";
	if (raw.startsWith("/9j/")) return "image/jpeg";
	if (raw.startsWith("R0lGOD")) return "image/gif";
	if (raw.startsWith("UklGR")) return "image/webp";
	if (raw.startsWith("JVBERi0")) return "application/pdf";
	return fallback;
}

function inferMimeFromExtension(pathStr: string): string | undefined {
	const lower = pathStr.toLowerCase();
	if (lower.endsWith(".png")) return "image/png";
	if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
	if (lower.endsWith(".webp")) return "image/webp";
	if (lower.endsWith(".gif")) return "image/gif";
	if (lower.endsWith(".svg")) return "image/svg+xml";
	if (lower.endsWith(".mp4")) return "video/mp4";
	if (lower.endsWith(".webm")) return "video/webm";
	if (lower.endsWith(".mov")) return "video/quicktime";
	if (lower.endsWith(".mp3")) return "audio/mpeg";
	if (lower.endsWith(".wav")) return "audio/wav";
	if (lower.endsWith(".ogg")) return "audio/ogg";
	if (lower.endsWith(".m4a")) return "audio/mp4";
	if (lower.endsWith(".pdf")) return "application/pdf";
	if (lower.endsWith(".md") || lower.endsWith(".markdown")) {
		return "text/markdown";
	}
	return undefined;
}

function prefixApiHref(href: string, apiBase: string): string {
	if (!apiBase) return href;
	if (href.startsWith("/api/")) return `${apiBase}${href}`;
	return href;
}

function decodeBase64Text(b64: string): string {
	try {
		if (typeof atob === "function") {
			const binary = atob(b64.replace(/\s+/g, ""));
			const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
			return new TextDecoder().decode(bytes);
		}
	} catch {
		// Fallback to raw text
	}
	return b64;
}

function resolveStringBinaryHref(
	raw: string,
	mediaType: string,
	sourceHint: ContentDescriptor["source"],
	baseRef: string | undefined,
	apiBase: string,
	overrides?: { startSec?: number; endSec?: number; page?: number },
): {
	href: string;
	mediaType: string;
	startSec?: number;
	endSec?: number;
	page?: number;
	label?: string;
} {
	const trimmed = raw.trim();
	if (trimmed.startsWith("data:")) {
		const parsed = parseMediaFragments(trimmed);
		const mimeMatch = /^data:([^;,]+)/i.exec(parsed.cleanPath);
		const resolvedMime = mimeMatch?.[1] ?? mediaType;
		const startSec = overrides?.startSec ?? parsed.startSec;
		const endSec = overrides?.endSec ?? parsed.endSec;
		const page = overrides?.page ?? parsed.page;
		const frag = buildMediaFragmentHash({
			startSec,
			endSec,
			page,
			existingHash: parsed.hash,
		});
		return {
			href: `${parsed.cleanPath}${frag}`,
			mediaType: resolvedMime,
			...(startSec !== undefined ? { startSec } : {}),
			...(endSec !== undefined ? { endSec } : {}),
			...(page !== undefined ? { page } : {}),
		};
	}

	if (
		sourceHint === "base64" ||
		(sourceHint === undefined && looksLikeBase64Payload(trimmed))
	) {
		const cleanB64 = trimmed.replace(/\s+/g, "");
		const resolvedMime = inferMimeFromBase64(cleanB64, mediaType);
		const frag = buildMediaFragmentHash({
			startSec: overrides?.startSec,
			endSec: overrides?.endSec,
			page: overrides?.page,
		});
		return {
			href: `data:${resolvedMime};base64,${cleanB64}${frag}`,
			mediaType: resolvedMime,
			...(overrides?.startSec !== undefined
				? { startSec: overrides.startSec }
				: {}),
			...(overrides?.endSec !== undefined ? { endSec: overrides.endSec } : {}),
			...(overrides?.page !== undefined ? { page: overrides.page } : {}),
		};
	}

	const parsed = parseMediaFragments(trimmed);
	const startSec = overrides?.startSec ?? parsed.startSec;
	const endSec = overrides?.endSec ?? parsed.endSec;
	const page = overrides?.page ?? parsed.page;
	const frag = buildMediaFragmentHash({
		startSec,
		endSec,
		page,
		existingHash: parsed.hash,
	});
	const extMime = inferMimeFromExtension(parsed.cleanPath);
	const resolvedMime =
		mediaType === "application/octet-stream" && extMime ? extMime : mediaType;

	if (
		/^https?:\/\//i.test(parsed.cleanPath) ||
		parsed.cleanPath.startsWith("blob:") ||
		parsed.cleanPath.startsWith("/api/media/")
	) {
		const baseHref = parsed.cleanPath.startsWith("/api/media/")
			? prefixApiHref(parsed.cleanPath, apiBase)
			: parsed.cleanPath;
		const fileSeg = parsed.cleanPath.split("/").pop();
		return {
			href: `${baseHref}${frag}`,
			mediaType: resolvedMime,
			...(startSec !== undefined ? { startSec } : {}),
			...(endSec !== undefined ? { endSec } : {}),
			...(page !== undefined ? { page } : {}),
			...(fileSeg ? { label: fileSeg } : {}),
		};
	}

	// Workspace- or dataset-relative file path -> /api/media/file
	const query = new URLSearchParams();
	query.set("path", parsed.cleanPath);
	if (baseRef) query.set("base", baseRef);
	const fileSeg = parsed.cleanPath.split("/").pop() ?? parsed.cleanPath;
	return {
		href: `${apiBase}/api/media/file?${query.toString()}${frag}`,
		mediaType: resolvedMime,
		...(startSec !== undefined ? { startSec } : {}),
		...(endSec !== undefined ? { endSec } : {}),
		...(page !== undefined ? { page } : {}),
		label: fileSeg,
	};
}

/** Resolve any supported media/content value into a renderable descriptor. */
export function resolveMediaSource(
	value: unknown,
	options?: ResolveMediaOptions,
): ResolvedMediaSource | null {
	if (value == null || value === "") return null;
	const descriptor = options?.descriptor;
	const baseRef = options?.baseRef;
	const apiBase = options?.apiBase ?? API_BASE;

	// 1. Journal-offloaded MediaBlobRef
	if (isMediaBlobRef(value)) {
		const m = value.__media;
		const parsed = parseMediaFragments(m.href);
		const kind =
			contentKindFromMediaType(m.mediaType) ?? descriptor?.kind ?? "text";
		const frag = buildMediaFragmentHash({
			startSec: parsed.startSec,
			endSec: parsed.endSec,
			page: parsed.page,
			existingHash: parsed.hash,
		});
		return {
			kind,
			mediaType: m.mediaType,
			href: `${prefixApiHref(parsed.cleanPath, apiBase)}${frag}`,
			sizeBytes: m.sizeBytes,
			filename: m.filename,
			label: m.filename ?? m.sha256.slice(0, 12),
			...(parsed.startSec !== undefined ? { startSec: parsed.startSec } : {}),
			...(parsed.endSec !== undefined ? { endSec: parsed.endSec } : {}),
			...(parsed.page !== undefined ? { page: parsed.page } : {}),
			...(descriptor?.language ? { language: descriptor.language } : {}),
		};
	}

	// 2. Object mapped via descriptor.fields
	if (descriptor?.fields && isPlainRecord(value)) {
		const f = descriptor.fields;
		const rawSrc = value[f.src];
		if (rawSrc == null || rawSrc === "") return null;
		const dynMime =
			f.mediaType && typeof value[f.mediaType] === "string"
				? (value[f.mediaType] as string)
				: descriptor.mediaType;
		const startSec =
			f.startSec && typeof value[f.startSec] === "number"
				? (value[f.startSec] as number)
				: undefined;
		const endSec =
			f.endSec && typeof value[f.endSec] === "number"
				? (value[f.endSec] as number)
				: undefined;
		const page =
			f.page && typeof value[f.page] === "number"
				? (value[f.page] as number)
				: undefined;
		const label =
			f.label && value[f.label] != null ? String(value[f.label]) : undefined;
		const kind = contentKindFromMediaType(dynMime) ?? descriptor.kind;

		if (isMediaBlobRef(rawSrc)) {
			const inner = resolveMediaSource(rawSrc, {
				descriptor: {
					...descriptor,
					kind,
					mediaType: dynMime,
					fields: undefined,
				},
				baseRef,
				apiBase,
			});
			if (!inner) return null;
			const effStart = startSec ?? inner.startSec;
			const effEnd = endSec ?? inner.endSec;
			const effPage = page ?? inner.page;
			const parsedHref = inner.href ? parseMediaFragments(inner.href) : null;
			const frag = buildMediaFragmentHash({
				startSec: effStart,
				endSec: effEnd,
				page: effPage,
				existingHash: parsedHref?.hash,
			});
			return {
				...inner,
				kind,
				mediaType: dynMime,
				...(parsedHref ? { href: `${parsedHref.cleanPath}${frag}` } : {}),
				...(label ? { label } : {}),
				...(effStart !== undefined ? { startSec: effStart } : {}),
				...(effEnd !== undefined ? { endSec: effEnd } : {}),
				...(effPage !== undefined ? { page: effPage } : {}),
			};
		}

		if (typeof rawSrc === "string") {
			if (kind === "markdown" || kind === "code" || kind === "text") {
				return {
					kind,
					mediaType: dynMime,
					text: rawSrc,
					...(label ? { label } : {}),
					...(descriptor.language ? { language: descriptor.language } : {}),
				};
			}
			const bin = resolveStringBinaryHref(
				rawSrc,
				dynMime,
				"path",
				baseRef,
				apiBase,
				{ startSec, endSec, page },
			);
			return {
				kind,
				mediaType: bin.mediaType,
				href: bin.href,
				label: label ?? bin.label,
				...(bin.startSec !== undefined ? { startSec: bin.startSec } : {}),
				...(bin.endSec !== undefined ? { endSec: bin.endSec } : {}),
				...(bin.page !== undefined ? { page: bin.page } : {}),
			};
		}
	}

	// 3. AI SDK Multimodal Message Parts (part.type === "image" | "file")
	if (isPlainRecord(value) && typeof value.type === "string") {
		if (value.type === "image" && "image" in value) {
			const rawImg = value.image;
			const mime =
				typeof value.mediaType === "string"
					? value.mediaType
					: typeof value.mimeType === "string"
						? value.mimeType
						: "image/png";
			if (isMediaBlobRef(rawImg)) {
				return resolveMediaSource(rawImg, {
					descriptor: { kind: "image", mediaType: mime },
					baseRef,
					apiBase,
				});
			}
			const str =
				rawImg instanceof URL
					? rawImg.toString()
					: typeof rawImg === "string"
						? rawImg
						: null;
			if (str) {
				const bin = resolveStringBinaryHref(
					str,
					mime,
					undefined,
					baseRef,
					apiBase,
				);
				return {
					kind: "image",
					mediaType: bin.mediaType,
					href: bin.href,
					...(bin.label ? { label: bin.label } : {}),
				};
			}
		}
		if (value.type === "file" && "data" in value) {
			const rawData = value.data;
			const filename =
				typeof value.filename === "string" ? value.filename : undefined;
			const mime =
				typeof value.mediaType === "string"
					? value.mediaType
					: typeof value.mimeType === "string"
						? value.mimeType
						: ((filename && inferMimeFromExtension(filename)) ??
							"application/octet-stream");
			const kind = contentKindFromMediaType(mime) ?? "pdf";
			if (isMediaBlobRef(rawData)) {
				const inner = resolveMediaSource(rawData, {
					descriptor: { kind, mediaType: mime },
					baseRef,
					apiBase,
				});
				if (inner) {
					return {
						...inner,
						...(filename ? { filename, label: filename } : {}),
					};
				}
			}
			const str =
				rawData instanceof URL
					? rawData.toString()
					: typeof rawData === "string"
						? rawData
						: null;
			if (str) {
				if (kind === "markdown" || kind === "code" || kind === "text") {
					const text = looksLikeBase64Payload(str)
						? decodeBase64Text(str)
						: str;
					return {
						kind,
						mediaType: mime,
						text,
						...(filename ? { filename, label: filename } : {}),
					};
				}
				const bin = resolveStringBinaryHref(
					str,
					mime,
					undefined,
					baseRef,
					apiBase,
				);
				return {
					kind,
					mediaType: bin.mediaType,
					href: bin.href,
					...(filename
						? { filename, label: filename }
						: bin.label
							? { label: bin.label }
							: {}),
					...(bin.startSec !== undefined ? { startSec: bin.startSec } : {}),
					...(bin.endSec !== undefined ? { endSec: bin.endSec } : {}),
					...(bin.page !== undefined ? { page: bin.page } : {}),
				};
			}
		}
	}

	// 4. Scalar string with descriptor or self-identifying data:/api/media URI
	if (typeof value === "string") {
		if (descriptor) {
			if (
				descriptor.kind === "markdown" ||
				descriptor.kind === "code" ||
				descriptor.kind === "text"
			) {
				const text =
					descriptor.source === "base64" ? decodeBase64Text(value) : value;
				return {
					kind: descriptor.kind,
					mediaType: descriptor.mediaType,
					text,
					...(descriptor.language ? { language: descriptor.language } : {}),
				};
			}
			const bin = resolveStringBinaryHref(
				value,
				descriptor.mediaType,
				descriptor.source,
				baseRef,
				apiBase,
			);
			return {
				kind: descriptor.kind,
				mediaType: bin.mediaType,
				href: bin.href,
				...(bin.label ? { label: bin.label } : {}),
				...(bin.startSec !== undefined ? { startSec: bin.startSec } : {}),
				...(bin.endSec !== undefined ? { endSec: bin.endSec } : {}),
				...(bin.page !== undefined ? { page: bin.page } : {}),
			};
		}

		// Self-identifying data: or /api/media/ URI even when schema descriptor is absent
		if (value.startsWith("data:")) {
			const mimeMatch = /^data:([^;,]+)/i.exec(value);
			const mime = mimeMatch?.[1] ?? "application/octet-stream";
			const kind = contentKindFromMediaType(mime);
			if (kind) {
				const bin = resolveStringBinaryHref(
					value,
					mime,
					"uri",
					baseRef,
					apiBase,
				);
				return {
					kind,
					mediaType: bin.mediaType,
					href: bin.href,
					...(bin.startSec !== undefined ? { startSec: bin.startSec } : {}),
					...(bin.endSec !== undefined ? { endSec: bin.endSec } : {}),
					...(bin.page !== undefined ? { page: bin.page } : {}),
				};
			}
		}
	}

	return null;
}

/** Check whether a value tree contains any journal-offloaded MediaBlobRef. */
export function containsMediaBlobRef(value: unknown, depth = 0): boolean {
	if (depth > 12 || value == null) return false;
	if (isMediaBlobRef(value)) return true;
	if (Array.isArray(value)) {
		return value.some((item) => containsMediaBlobRef(item, depth + 1));
	}
	if (isPlainRecord(value)) {
		return Object.values(value).some((v) => containsMediaBlobRef(v, depth + 1));
	}
	return false;
}

/** Check whether a JSON Schema contains any root or leaf ContentDescriptor. */
export function hasSchemaMedia(schema: unknown): boolean {
	if (!schema) return false;
	if (extractContentDescriptor(schema) != null) return true;
	return collectLeafContentDescriptors(schema).size > 0;
}

function fmtSize(bytes?: number): string | null {
	if (bytes == null || !Number.isFinite(bytes)) return null;
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fmtSegment(startSec?: number, endSec?: number): string | null {
	if (startSec === undefined && endSec === undefined) return null;
	const s = startSec !== undefined ? `${startSec}s` : "0s";
	const e = endSec !== undefined ? `${endSec}s` : "end";
	return `${s}–${e}`;
}

function stopRowClick(e: MouseEvent): void {
	e.stopPropagation();
}

/* ============================================================
   Safe GFM Markdown renderer (zero dangerouslySetInnerHTML)
   ============================================================ */

function sanitizeHref(rawUrl: string): string | null {
	const trimmed = rawUrl.trim();
	if (
		trimmed.startsWith("https://") ||
		trimmed.startsWith("http://") ||
		trimmed.startsWith("mailto:") ||
		trimmed.startsWith("#") ||
		(trimmed.startsWith("/") && !trimmed.startsWith("//"))
	) {
		return trimmed;
	}
	return null;
}

function renderInlineMarkdown(text: string): ReactNode[] {
	const tokens: ReactNode[] = [];
	const pattern =
		/(`[^`]+`|\*\*[^*]+\*\*|~~[^~]+~~|\*[^*\n]+\*|\[[^\]]+\]\([^)]+\))/g;
	let lastIndex = 0;
	let match: RegExpExecArray | null = pattern.exec(text);
	let key = 0;

	while (match !== null) {
		if (match.index > lastIndex) {
			tokens.push(text.slice(lastIndex, match.index));
		}
		const tok = match[0];
		if (tok.startsWith("`") && tok.endsWith("`")) {
			tokens.push(
				<code
					key={`c-${key++}`}
					className="rounded bg-muted px-1 py-0.5 font-mono text-[11px]"
				>
					{tok.slice(1, -1)}
				</code>,
			);
		} else if (tok.startsWith("**") && tok.endsWith("**")) {
			tokens.push(<strong key={`b-${key++}`}>{tok.slice(2, -2)}</strong>);
		} else if (tok.startsWith("~~") && tok.endsWith("~~")) {
			tokens.push(<del key={`s-${key++}`}>{tok.slice(2, -2)}</del>);
		} else if (tok.startsWith("*") && tok.endsWith("*")) {
			tokens.push(<em key={`i-${key++}`}>{tok.slice(1, -1)}</em>);
		} else if (tok.startsWith("[")) {
			const closeBracket = tok.indexOf("](");
			const linkText = tok.slice(1, closeBracket);
			const rawHref = tok.slice(closeBracket + 2, -1);
			const safe = sanitizeHref(rawHref);
			if (safe) {
				tokens.push(
					<a
						key={`a-${key++}`}
						href={safe}
						target="_blank"
						rel="noopener noreferrer"
						onClick={stopRowClick}
						className="text-accent underline underline-offset-3"
					>
						{linkText}
					</a>,
				);
			} else {
				tokens.push(linkText);
			}
		}
		lastIndex = match.index + tok.length;
		match = pattern.exec(text);
	}
	if (lastIndex < text.length) {
		tokens.push(text.slice(lastIndex));
	}
	return tokens;
}

function parseTableCells(line: string): string[] {
	const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
	return trimmed.split("|").map((c) => c.trim());
}

function SafeMarkdown({ text }: { text: string }) {
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	const blocks: ReactNode[] = [];
	let i = 0;

	while (i < lines.length) {
		const line = lines[i] ?? "";
		if (line.trim() === "") {
			i += 1;
			continue;
		}

		// Fenced code block
		if (line.trimStart().startsWith("```")) {
			const lang = line.trimStart().slice(3).trim();
			const codeLines: string[] = [];
			i += 1;
			while (
				i < lines.length &&
				!(lines[i] ?? "").trimStart().startsWith("```")
			) {
				codeLines.push(lines[i] ?? "");
				i += 1;
			}
			i += 1;
			blocks.push(
				<div
					key={`code-${blocks.length}`}
					className="overflow-hidden rounded-md border border-border bg-muted/40"
				>
					{lang && (
						<div className="border-b border-border bg-card px-2.5 py-1 font-mono text-[10px] text-muted-foreground">
							{lang}
						</div>
					)}
					<pre className="m-0 overflow-x-auto p-2.5 font-mono text-[11.5px] leading-relaxed">
						{codeLines.join("\n")}
					</pre>
				</div>,
			);
			continue;
		}

		// Heading
		const headingMatch = /^(#{1,6})\s+(.+)$/.exec(line);
		if (headingMatch) {
			const level = headingMatch[1]?.length ?? 1;
			const content = renderInlineMarkdown(headingMatch[2] ?? "");
			const cls =
				level === 1
					? "text-sm font-bold"
					: level === 2
						? "text-[13px] font-semibold"
						: "text-xs font-semibold";
			blocks.push(
				<div key={`h-${blocks.length}`} className={cls}>
					{content}
				</div>,
			);
			i += 1;
			continue;
		}

		// GFM table
		if (
			line.includes("|") &&
			i + 1 < lines.length &&
			/^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1] ?? "")
		) {
			const headers = parseTableCells(line);
			i += 2;
			const rows: string[][] = [];
			while (i < lines.length && (lines[i] ?? "").includes("|")) {
				rows.push(parseTableCells(lines[i] ?? ""));
				i += 1;
			}
			blocks.push(
				<div key={`tbl-${blocks.length}`} className="overflow-x-auto">
					<table className="w-full border-collapse text-xs">
						<thead>
							<tr className="border-b border-border bg-muted/40">
								{headers.map((h, hi) => (
									<th
										// biome-ignore lint/suspicious/noArrayIndexKey: static GFM table header columns
										key={hi}
										className="px-2 py-1 text-left font-semibold"
									>
										{renderInlineMarkdown(h)}
									</th>
								))}
							</tr>
						</thead>
						<tbody>
							{rows.map((r, ri) => (
								<tr
									// biome-ignore lint/suspicious/noArrayIndexKey: static GFM table rows
									key={ri}
									className="border-b border-border/60"
								>
									{headers.map((_, ci) => (
										<td
											// biome-ignore lint/suspicious/noArrayIndexKey: static GFM table cells
											key={ci}
											className="px-2 py-1"
										>
											{renderInlineMarkdown(r[ci] ?? "")}
										</td>
									))}
								</tr>
							))}
						</tbody>
					</table>
				</div>,
			);
			continue;
		}

		// Blockquote
		if (line.trimStart().startsWith(">")) {
			const quoteLines: string[] = [];
			while (i < lines.length && (lines[i] ?? "").trimStart().startsWith(">")) {
				quoteLines.push((lines[i] ?? "").trimStart().replace(/^>\s?/, ""));
				i += 1;
			}
			blocks.push(
				<blockquote
					key={`q-${blocks.length}`}
					className="border-l-2 border-border pl-3 text-xs italic text-secondary-foreground"
				>
					{renderInlineMarkdown(quoteLines.join(" "))}
				</blockquote>,
			);
			continue;
		}

		// Unordered / task list
		if (/^\s*[-*+]\s+/.test(line)) {
			const items: string[] = [];
			while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i] ?? "")) {
				items.push((lines[i] ?? "").replace(/^\s*[-*+]\s+/, ""));
				i += 1;
			}
			blocks.push(
				<ul
					key={`ul-${blocks.length}`}
					className="list-disc space-y-0.5 pl-4 text-xs"
				>
					{items.map((item, idx) => {
						const taskMatch = /^\[([ xX])\]\s+(.*)$/.exec(item);
						if (taskMatch) {
							const checked = taskMatch[1]?.toLowerCase() === "x";
							return (
								<li
									// biome-ignore lint/suspicious/noArrayIndexKey: static markdown list items
									key={idx}
									className="list-none -ml-4 flex items-center gap-1.5"
								>
									<input
										type="checkbox"
										checked={checked}
										readOnly
										className="size-3 accent-primary"
									/>
									<span>{renderInlineMarkdown(taskMatch[2] ?? "")}</span>
								</li>
							);
						}
						return (
							// biome-ignore lint/suspicious/noArrayIndexKey: static markdown list items
							<li key={idx}>{renderInlineMarkdown(item)}</li>
						);
					})}
				</ul>,
			);
			continue;
		}

		// Ordered list
		if (/^\s*\d+\.\s+/.test(line)) {
			const items: string[] = [];
			while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i] ?? "")) {
				items.push((lines[i] ?? "").replace(/^\s*\d+\.\s+/, ""));
				i += 1;
			}
			blocks.push(
				<ol
					key={`ol-${blocks.length}`}
					className="list-decimal space-y-0.5 pl-4 text-xs"
				>
					{items.map((item, idx) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: static markdown list items
						<li key={idx}>{renderInlineMarkdown(item)}</li>
					))}
				</ol>,
			);
			continue;
		}

		// Paragraph
		const para: string[] = [];
		while (
			i < lines.length &&
			(lines[i] ?? "").trim() !== "" &&
			!(lines[i] ?? "").trimStart().startsWith("```") &&
			!/^(#{1,6})\s+/.test(lines[i] ?? "") &&
			!(lines[i] ?? "").trimStart().startsWith(">") &&
			!/^\s*[-*+]\s+/.test(lines[i] ?? "") &&
			!/^\s*\d+\.\s+/.test(lines[i] ?? "")
		) {
			para.push(lines[i] ?? "");
			i += 1;
		}
		blocks.push(
			<p key={`p-${blocks.length}`} className="text-xs leading-relaxed">
				{para.map((pLine, pi) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: static paragraph lines
					<Fragment key={pi}>
						{pi > 0 && <br />}
						{renderInlineMarkdown(pLine)}
					</Fragment>
				))}
			</p>,
		);
	}

	return <div className="space-y-2">{blocks}</div>;
}

/* ============================================================
   Modal shell for Lightbox / PDF / Video / Text preview
   ============================================================ */

function MediaModal({
	open,
	onOpenChange,
	title,
	subtitle,
	actions,
	children,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: string;
	subtitle?: string;
	actions?: ReactNode;
	children: ReactNode;
}) {
	return (
		<Dialog.Root open={open} onOpenChange={onOpenChange}>
			<Dialog.Portal>
				<Dialog.Overlay
					onClick={stopRowClick}
					className="fixed inset-0 z-50 bg-black/65 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0"
				/>
				<Dialog.Content
					onClick={stopRowClick}
					className="fixed top-1/2 left-1/2 z-50 flex max-h-[90vh] w-[min(960px,94vw)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-lg border border-border bg-background shadow-2xl outline-none"
				>
					<div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-4 py-2.5">
						<div className="min-w-0">
							<Dialog.Title className="truncate text-sm font-semibold">
								{title}
							</Dialog.Title>
							<Dialog.Description className="truncate text-[11px] text-muted-foreground">
								{subtitle ?? title}
							</Dialog.Description>
						</div>
						<div className="flex items-center gap-1.5">
							{actions}
							<Dialog.Close className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md border border-border bg-muted text-foreground hover:bg-secondary">
								<X aria-hidden className="size-4" />
								<span className="sr-only">Close</span>
							</Dialog.Close>
						</div>
					</div>
					<div className="min-h-0 flex-1 overflow-auto p-4">{children}</div>
				</Dialog.Content>
			</Dialog.Portal>
		</Dialog.Root>
	);
}

/* ============================================================
   Modality sub-renderers
   ============================================================ */

function ImageRenderer({
	source,
	variant,
	className,
}: {
	source: ResolvedMediaSource;
	variant: "cell" | "card";
	className?: string;
}) {
	const [broken, setBroken] = useState(false);
	const [open, setOpen] = useState(false);
	const [zoomed, setZoomed] = useState(false);
	const href = source.href ?? "";
	const caption = source.label ?? source.filename ?? "Image";
	const metaText = [source.mediaType, fmtSize(source.sizeBytes)]
		.filter(Boolean)
		.join(" · ");

	if (variant === "cell") {
		return (
			<>
				<span
					onClick={stopRowClick}
					onKeyDown={(e) => e.stopPropagation()}
					className={cn("inline-flex items-center gap-2", className)}
				>
					{broken ? (
						<span
							title={`${caption} (preview unavailable)`}
							className="inline-flex size-10 shrink-0 items-center justify-center rounded border border-dashed border-border bg-muted text-muted-foreground"
						>
							<ImageOff aria-hidden className="size-4" />
						</span>
					) : (
						<button
							type="button"
							onClick={(e) => {
								e.stopPropagation();
								setOpen(true);
							}}
							aria-label={`Zoom image ${caption}`}
							className="group relative inline-flex size-10 shrink-0 cursor-pointer overflow-hidden rounded border border-border bg-muted"
						>
							<img
								src={href}
								alt={caption}
								loading="lazy"
								onError={() => setBroken(true)}
								className="size-full object-cover transition-transform group-hover:scale-105"
							/>
						</button>
					)}
					{source.label && (
						<span className="max-w-36 truncate font-mono text-[11px] text-secondary-foreground">
							{source.label}
						</span>
					)}
				</span>
				<MediaModal
					open={open}
					onOpenChange={setOpen}
					title={caption}
					subtitle={metaText}
					actions={
						<>
							<Button
								size="xs"
								variant="outline"
								onClick={() => setZoomed((z) => !z)}
							>
								{zoomed ? (
									<>
										<ZoomOut aria-hidden className="size-3.5" /> 1×
									</>
								) : (
									<>
										<ZoomIn aria-hidden className="size-3.5" /> 2×
									</>
								)}
							</Button>
							<Button size="xs" variant="outline" asChild>
								<a href={href} target="_blank" rel="noopener noreferrer">
									<ExternalLink aria-hidden className="size-3.5" /> Open
								</a>
							</Button>
						</>
					}
				>
					<div className="flex justify-center overflow-auto">
						<img
							src={href}
							alt={caption}
							className={cn(
								"rounded border border-border transition-transform",
								zoomed
									? "max-w-none scale-150 origin-top"
									: "max-h-[75vh] object-contain",
							)}
						/>
					</div>
				</MediaModal>
			</>
		);
	}

	return (
		<>
			<div
				onClick={stopRowClick}
				onKeyDown={(e) => e.stopPropagation()}
				className={cn(
					"overflow-hidden rounded-lg border border-border bg-card",
					className,
				)}
			>
				{broken ? (
					<div className="flex items-center gap-2 p-4 text-xs text-muted-foreground">
						<ImageOff aria-hidden className="size-4 shrink-0" />
						<span>Image preview unavailable ({caption})</span>
					</div>
				) : (
					<button
						type="button"
						onClick={() => setOpen(true)}
						aria-label={`Zoom image ${caption}`}
						className="flex w-full cursor-pointer justify-center bg-background/60 p-2"
					>
						<img
							src={href}
							alt={caption}
							loading="lazy"
							onError={() => setBroken(true)}
							className="max-h-72 rounded object-contain"
						/>
					</button>
				)}
				<div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-3 py-1.5 text-[11px] text-muted-foreground">
					<span className="truncate font-mono">{caption}</span>
					<span className="flex items-center gap-2">
						{metaText && <span>{metaText}</span>}
						{!broken && (
							<Button size="xs" variant="ghost" onClick={() => setOpen(true)}>
								<Maximize2 aria-hidden className="size-3" /> Zoom
							</Button>
						)}
					</span>
				</div>
			</div>
			<MediaModal
				open={open}
				onOpenChange={setOpen}
				title={caption}
				subtitle={metaText}
				actions={
					<>
						<Button
							size="xs"
							variant="outline"
							onClick={() => setZoomed((z) => !z)}
						>
							{zoomed ? (
								<>
									<ZoomOut aria-hidden className="size-3.5" /> 1×
								</>
							) : (
								<>
									<ZoomIn aria-hidden className="size-3.5" /> 2×
								</>
							)}
						</Button>
						<Button size="xs" variant="outline" asChild>
							<a href={href} target="_blank" rel="noopener noreferrer">
								<ExternalLink aria-hidden className="size-3.5" /> Open
							</a>
						</Button>
					</>
				}
			>
				<div className="flex justify-center overflow-auto">
					<img
						src={href}
						alt={caption}
						className={cn(
							"rounded border border-border transition-transform",
							zoomed
								? "max-w-none scale-150 origin-top"
								: "max-h-[75vh] object-contain",
						)}
					/>
				</div>
			</MediaModal>
		</>
	);
}

function VideoPlayerBox({ source }: { source: ResolvedMediaSource }) {
	const videoRef = useRef<HTMLVideoElement | null>(null);
	const segment = fmtSegment(source.startSec, source.endSec);

	const replaySegment = () => {
		const el = videoRef.current;
		if (!el) return;
		el.currentTime = source.startSec ?? 0;
		void el.play();
	};

	return (
		<div className="space-y-2">
			{/* biome-ignore lint/a11y/useMediaCaption: diagnostic probe trace video */}
			<video
				ref={(el) => {
					if (!el) notifyMediaUnmount(videoRef.current);
					videoRef.current = el;
				}}
				src={source.href}
				controls
				preload="metadata"
				onPlay={(e) => notifyMediaPlay(e.currentTarget)}
				onLoadedMetadata={(e) => {
					if (
						source.startSec !== undefined &&
						e.currentTarget.currentTime < source.startSec
					) {
						e.currentTarget.currentTime = source.startSec;
					}
				}}
				onTimeUpdate={(e) => {
					if (
						source.endSec !== undefined &&
						e.currentTarget.currentTime >= source.endSec
					) {
						e.currentTarget.pause();
					}
				}}
				className="max-h-80 w-full rounded border border-border bg-black"
			/>
			<div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
				<span className="truncate font-mono">
					{source.label ?? source.filename ?? source.mediaType}
					{segment ? ` · ${segment}` : ""}
				</span>
				{segment && (
					<Button size="xs" variant="outline" onClick={replaySegment}>
						<RotateCcw aria-hidden className="size-3" /> Replay segment
					</Button>
				)}
			</div>
		</div>
	);
}

function VideoRenderer({
	source,
	variant,
	className,
}: {
	source: ResolvedMediaSource;
	variant: "cell" | "card";
	className?: string;
}) {
	const [open, setOpen] = useState(false);
	const segment = fmtSegment(source.startSec, source.endSec);
	const caption = source.label ?? source.filename ?? "Video";

	if (variant === "cell") {
		return (
			<>
				<button
					type="button"
					onClick={(e) => {
						e.stopPropagation();
						setOpen(true);
					}}
					className={cn(
						"inline-flex cursor-pointer items-center gap-1.5 rounded border border-border bg-secondary/60 px-2 py-1 text-[11px] font-medium hover:bg-secondary",
						className,
					)}
				>
					<Film aria-hidden className="size-3.5 shrink-0 text-accent" />
					<span className="max-w-32 truncate">{caption}</span>
					{segment && (
						<Badge variant="outline" className="h-4 px-1 font-mono text-[10px]">
							{segment}
						</Badge>
					)}
				</button>
				<MediaModal
					open={open}
					onOpenChange={setOpen}
					title={caption}
					subtitle={[source.mediaType, segment, fmtSize(source.sizeBytes)]
						.filter(Boolean)
						.join(" · ")}
				>
					<VideoPlayerBox source={source} />
				</MediaModal>
			</>
		);
	}

	return (
		<div
			onClick={stopRowClick}
			onKeyDown={(e) => e.stopPropagation()}
			className={cn("rounded-lg border border-border bg-card p-2.5", className)}
		>
			<VideoPlayerBox source={source} />
		</div>
	);
}

function AudioRenderer({
	source,
	variant,
	className,
}: {
	source: ResolvedMediaSource;
	variant: "cell" | "card";
	className?: string;
}) {
	const audioRef = useRef<HTMLAudioElement | null>(null);
	const segment = fmtSegment(source.startSec, source.endSec);

	const replaySegment = () => {
		const el = audioRef.current;
		if (!el) return;
		el.currentTime = source.startSec ?? 0;
		void el.play();
	};

	return (
		<div
			onClick={stopRowClick}
			onKeyDown={(e) => e.stopPropagation()}
			className={cn(
				variant === "card"
					? "space-y-1.5 rounded-lg border border-border bg-card p-2.5"
					: "inline-flex flex-wrap items-center gap-1.5",
				className,
			)}
		>
			{variant === "card" && (
				<div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
					<span className="inline-flex items-center gap-1.5 font-mono">
						<FileAudio aria-hidden className="size-3.5 text-accent" />
						{source.label ?? source.filename ?? source.mediaType}
						{segment ? ` · ${segment}` : ""}
					</span>
					{segment && (
						<Button size="xs" variant="outline" onClick={replaySegment}>
							<RotateCcw aria-hidden className="size-3" /> Replay segment
						</Button>
					)}
				</div>
			)}
			{/* biome-ignore lint/a11y/useMediaCaption: diagnostic probe trace audio */}
			<audio
				ref={(el) => {
					if (!el) notifyMediaUnmount(audioRef.current);
					audioRef.current = el;
				}}
				src={source.href}
				controls
				preload="metadata"
				onPlay={(e) => notifyMediaPlay(e.currentTarget)}
				onLoadedMetadata={(e) => {
					if (
						source.startSec !== undefined &&
						e.currentTarget.currentTime < source.startSec
					) {
						e.currentTarget.currentTime = source.startSec;
					}
				}}
				onTimeUpdate={(e) => {
					if (
						source.endSec !== undefined &&
						e.currentTarget.currentTime >= source.endSec
					) {
						e.currentTarget.pause();
					}
				}}
				className={variant === "cell" ? "h-7 w-44" : "h-8 w-full"}
			/>
			{variant === "cell" && segment && (
				<Button size="xs" variant="ghost" onClick={replaySegment}>
					<RotateCcw aria-hidden className="size-3" /> {segment}
				</Button>
			)}
		</div>
	);
}

function PdfRenderer({
	source,
	variant,
	className,
}: {
	source: ResolvedMediaSource;
	variant: "cell" | "card";
	className?: string;
}) {
	const [open, setOpen] = useState(false);
	const badgeLabel =
		source.page !== undefined ? `PDF · p.${source.page}` : "PDF";
	const caption = source.label ?? source.filename ?? "Document";
	const href = source.href ?? "";
	const iframeSrc =
		source.page !== undefined && !href.includes("#page=")
			? `${href.split("#")[0]}#page=${source.page}`
			: href;

	return (
		<>
			<span
				onClick={stopRowClick}
				onKeyDown={(e) => e.stopPropagation()}
				className={cn(
					variant === "card"
						? "flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2"
						: "inline-flex items-center gap-1.5",
					className,
				)}
			>
				<button
					type="button"
					onClick={() => setOpen(true)}
					className="inline-flex cursor-pointer items-center gap-1.5 rounded border border-border bg-secondary/60 px-2 py-0.5 text-[11px] font-medium hover:bg-secondary"
				>
					<FileText aria-hidden className="size-3.5 shrink-0 text-accent" />
					<span className="font-mono">[{badgeLabel}]</span>
					{source.label && (
						<span className="max-w-40 truncate text-secondary-foreground">
							{source.label}
						</span>
					)}
				</button>
				{variant === "card" && fmtSize(source.sizeBytes) && (
					<span className="text-[11px] text-muted-foreground tabular-nums">
						{fmtSize(source.sizeBytes)}
					</span>
				)}
			</span>
			<MediaModal
				open={open}
				onOpenChange={setOpen}
				title={`${caption} (${badgeLabel})`}
				subtitle={source.mediaType}
				actions={
					<Button size="xs" variant="outline" asChild>
						<a href={iframeSrc} target="_blank" rel="noopener noreferrer">
							<ExternalLink aria-hidden className="size-3.5" /> Open in new tab
						</a>
					</Button>
				}
			>
				<iframe
					src={iframeSrc}
					title={caption}
					className="h-[75vh] w-full rounded border border-border bg-white"
				/>
			</MediaModal>
		</>
	);
}

function MarkdownRenderer({
	source,
	variant,
	className,
}: {
	source: ResolvedMediaSource;
	variant: "cell" | "card";
	className?: string;
}) {
	const [mode, setMode] = useState<"rendered" | "raw">("rendered");
	const [open, setOpen] = useState(false);
	const text = source.text ?? "";

	if (variant === "cell") {
		const singleLine = text.replace(/\s+/g, " ").trim();
		return (
			<>
				<span
					onClick={stopRowClick}
					onKeyDown={(e) => e.stopPropagation()}
					className={cn("inline-flex items-center gap-1.5", className)}
				>
					<span className="max-w-56 truncate text-xs">{singleLine || "—"}</span>
					{text.length > 60 && (
						<Button size="xs" variant="ghost" onClick={() => setOpen(true)}>
							View
						</Button>
					)}
				</span>
				<MediaModal
					open={open}
					onOpenChange={setOpen}
					title={source.label ?? "Markdown"}
					actions={
						<span className="inline-flex rounded border border-border p-0.5 text-[11px]">
							<button
								type="button"
								onClick={() => setMode("rendered")}
								className={cn(
									"cursor-pointer rounded px-2 py-0.5",
									mode === "rendered" && "bg-secondary font-medium",
								)}
							>
								Rendered
							</button>
							<button
								type="button"
								onClick={() => setMode("raw")}
								className={cn(
									"cursor-pointer rounded px-2 py-0.5",
									mode === "raw" && "bg-secondary font-medium",
								)}
							>
								Raw
							</button>
						</span>
					}
				>
					{mode === "rendered" ? (
						<SafeMarkdown text={text} />
					) : (
						<pre className="m-0 overflow-auto rounded border border-border bg-muted/40 p-3 font-mono text-[11.5px] whitespace-pre-wrap">
							{text}
						</pre>
					)}
				</MediaModal>
			</>
		);
	}

	return (
		<div
			onClick={stopRowClick}
			onKeyDown={(e) => e.stopPropagation()}
			className={cn(
				"overflow-hidden rounded-lg border border-border bg-card",
				className,
			)}
		>
			<div className="flex items-center justify-between gap-2 border-b border-border bg-background/60 px-3 py-1.5 text-[11px]">
				<Badge
					variant="outline"
					className={cn(
						"h-4 px-1.5 font-mono text-[10px]",
						TONE_BADGE_SOFT.neutral,
					)}
				>
					markdown
				</Badge>
				<div className="flex items-center gap-1.5">
					<span className="inline-flex rounded border border-border p-0.5 text-[10px]">
						<button
							type="button"
							onClick={() => setMode("rendered")}
							className={cn(
								"cursor-pointer rounded px-1.5 py-0.5",
								mode === "rendered" && "bg-secondary font-medium",
							)}
						>
							Rendered
						</button>
						<button
							type="button"
							onClick={() => setMode("raw")}
							className={cn(
								"cursor-pointer rounded px-1.5 py-0.5",
								mode === "raw" && "bg-secondary font-medium",
							)}
						>
							Raw
						</button>
					</span>
					<CopyButton value={text} label="markdown" />
				</div>
			</div>
			<div className="max-h-96 overflow-auto p-3">
				{mode === "rendered" ? (
					<SafeMarkdown text={text} />
				) : (
					<pre className="m-0 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words">
						{text}
					</pre>
				)}
			</div>
		</div>
	);
}

function CodeRenderer({
	source,
	variant,
	className,
}: {
	source: ResolvedMediaSource;
	variant: "cell" | "card";
	className?: string;
}) {
	const [open, setOpen] = useState(false);
	const text = source.text ?? "";
	const lang = source.language ?? "code";

	if (variant === "cell") {
		const firstLine = text.split("\n")[0] ?? "";
		return (
			<>
				<span
					onClick={stopRowClick}
					onKeyDown={(e) => e.stopPropagation()}
					className={cn("inline-flex items-center gap-1.5", className)}
				>
					<Badge variant="outline" className="h-4 px-1 font-mono text-[10px]">
						{lang}
					</Badge>
					<code className="max-w-48 truncate font-mono text-[11px]">
						{firstLine || "—"}
					</code>
					{(text.includes("\n") || text.length > 48) && (
						<Button size="xs" variant="ghost" onClick={() => setOpen(true)}>
							Open
						</Button>
					)}
				</span>
				<MediaModal
					open={open}
					onOpenChange={setOpen}
					title={source.label ?? `Code (${lang})`}
					actions={<CopyButton value={text} label="code" />}
				>
					<pre className="m-0 overflow-auto rounded border border-border bg-muted/40 p-3 font-mono text-[11.5px] leading-relaxed">
						{text}
					</pre>
				</MediaModal>
			</>
		);
	}

	return (
		<div
			onClick={stopRowClick}
			onKeyDown={(e) => e.stopPropagation()}
			className={cn(
				"overflow-hidden rounded-lg border border-border bg-card",
				className,
			)}
		>
			<div className="flex items-center justify-between gap-2 border-b border-border bg-background/60 px-3 py-1.5 text-[11px]">
				<span className="inline-flex items-center gap-1.5">
					<Code2 aria-hidden className="size-3.5 text-accent" />
					<Badge variant="outline" className="h-4 px-1.5 font-mono text-[10px]">
						{lang}
					</Badge>
				</span>
				<CopyButton value={text} label="code" />
			</div>
			<pre className="m-0 max-h-96 overflow-auto p-3 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words">
				{text}
			</pre>
		</div>
	);
}

/* ============================================================
   Unified <MediaValue> / <ContentRenderer>
   ============================================================ */

export interface MediaValueProps {
	value: unknown;
	descriptor?: ContentDescriptor;
	variant?: "cell" | "card";
	baseRef?: string;
	className?: string;
}

export function MediaValue({
	value,
	descriptor,
	variant = "cell",
	baseRef,
	className,
}: MediaValueProps) {
	const resolved = resolveMediaSource(value, { descriptor, baseRef });
	if (!resolved) {
		if (value == null || value === "") {
			return <span className="text-xs text-muted-foreground">—</span>;
		}
		const fallback =
			typeof value === "object" ? JSON.stringify(value) : String(value);
		return <span className={cn("text-xs", className)}>{fallback}</span>;
	}

	switch (resolved.kind) {
		case "image":
			return (
				<ImageRenderer
					source={resolved}
					variant={variant}
					className={className}
				/>
			);
		case "video":
			return (
				<VideoRenderer
					source={resolved}
					variant={variant}
					className={className}
				/>
			);
		case "audio":
			return (
				<AudioRenderer
					source={resolved}
					variant={variant}
					className={className}
				/>
			);
		case "pdf":
			return (
				<PdfRenderer
					source={resolved}
					variant={variant}
					className={className}
				/>
			);
		case "markdown":
			return (
				<MarkdownRenderer
					source={resolved}
					variant={variant}
					className={className}
				/>
			);
		case "code":
			return (
				<CodeRenderer
					source={resolved}
					variant={variant}
					className={className}
				/>
			);
		case "text":
			return (
				<span
					className={cn(
						variant === "card"
							? "block rounded-md border border-border bg-card p-3 text-xs whitespace-pre-wrap"
							: "text-xs",
						className,
					)}
				>
					{resolved.text ?? String(value)}
				</span>
			);
	}
}

export const ContentRenderer = MediaValue;

/* ============================================================
   Schema-driven <StructuredContentView> for Dataset & Run Result
   ============================================================ */

export interface TabularMediaPreview {
	rows: Record<string, unknown>[];
	columns: string[];
	columnDescriptors: Map<string, ContentDescriptor>;
	collectionKey?: string;
}

/** Extract tabular rows + column ContentDescriptors from an array or single-collection object. */
export function extractTabularMediaPreview(
	data: unknown,
	rootSchema?: unknown,
): TabularMediaPreview | null {
	let rawRows: unknown[] | null = null;
	let pathPrefix: (string | number)[] = [];
	let collectionKey: string | undefined;

	if (Array.isArray(data)) {
		rawRows = data;
		pathPrefix = [0];
	} else if (isPlainRecord(data)) {
		const arrayEntries = Object.entries(data).filter(([, v]) =>
			Array.isArray(v),
		);
		// Pick the array entry that holds object records
		const target = arrayEntries.find(
			([, v]) => Array.isArray(v) && v.length > 0 && isPlainRecord(v[0]),
		);
		if (target) {
			collectionKey = target[0];
			rawRows = target[1] as unknown[];
			pathPrefix = [collectionKey, 0];
		}
	}

	if (!rawRows || rawRows.length === 0 || !rawRows.every(isPlainRecord)) {
		return null;
	}
	const rows = rawRows as Record<string, unknown>[];
	const colSet = new Set<string>();
	for (const r of rows) {
		for (const k of Object.keys(r)) colSet.add(k);
	}
	const columns = [...colSet];
	const leafMap = collectLeafContentDescriptors(rootSchema);
	const columnDescriptors = new Map<string, ContentDescriptor>();

	for (const col of columns) {
		const exactNode = rootSchema
			? resolveSchemaNodeAtPath(rootSchema, [...pathPrefix, col])
			: undefined;
		const exactDesc = exactNode
			? extractContentDescriptor(exactNode)
			: undefined;
		if (exactDesc) {
			columnDescriptors.set(col, exactDesc);
			continue;
		}
		const leaf = leafMap.get(col);
		if (leaf && leaf !== "conflict") {
			columnDescriptors.set(col, leaf);
			continue;
		}
		// Check if observed values in this column carry MediaBlobRef or data: URIs
		const sample = rows.find((r) => r[col] != null)?.[col];
		if (isMediaBlobRef(sample)) {
			const kind = contentKindFromMediaType(sample.__media.mediaType);
			if (kind) {
				columnDescriptors.set(col, {
					kind,
					mediaType: sample.__media.mediaType,
				});
			}
		} else if (typeof sample === "string" && sample.startsWith("data:")) {
			const m = /^data:([^;,]+)/i.exec(sample);
			const kind = m?.[1] ? contentKindFromMediaType(m[1]) : undefined;
			if (kind && m?.[1]) {
				columnDescriptors.set(col, { kind, mediaType: m[1], source: "uri" });
			}
		}
	}

	return {
		rows,
		columns,
		columnDescriptors,
		...(collectionKey ? { collectionKey } : {}),
	};
}

function formatCellFallback(val: unknown): string {
	if (val == null || val === "") return "—";
	if (Array.isArray(val)) {
		return val
			.map((v) => (typeof v === "object" ? JSON.stringify(v) : String(v)))
			.join(", ");
	}
	if (typeof val === "object") return JSON.stringify(val);
	return String(val);
}

export function StructuredContentView({
	data,
	schema,
	baseRef,
	previewN = 12,
}: {
	data: unknown;
	schema?: unknown;
	baseRef?: string;
	previewN?: number;
}) {
	const [expanded, setExpanded] = useState(false);
	const rootDesc = schema ? extractContentDescriptor(schema) : undefined;
	if (rootDesc || isMediaBlobRef(data)) {
		return (
			<MediaValue
				value={data}
				descriptor={rootDesc}
				variant="card"
				baseRef={baseRef}
			/>
		);
	}

	const tabular = extractTabularMediaPreview(data, schema);
	if (tabular) {
		const shown = expanded ? tabular.rows : tabular.rows.slice(0, previewN);
		const cols: Column<Record<string, unknown>>[] = tabular.columns.map(
			(col) => {
				const desc = tabular.columnDescriptors.get(col);
				return {
					key: col,
					label: col,
					render: (row) => {
						const cellVal = row[col];
						if (desc || isMediaBlobRef(cellVal)) {
							return (
								<MediaValue
									value={cellVal}
									descriptor={desc}
									variant="cell"
									baseRef={baseRef}
								/>
							);
						}
						return (
							<span className="text-xs">{formatCellFallback(cellVal)}</span>
						);
					},
				};
			},
		);

		return (
			<div className="space-y-2">
				{tabular.collectionKey && (
					<div className="font-mono text-[11px] text-muted-foreground">
						{tabular.collectionKey} ({tabular.rows.length} items)
					</div>
				)}
				<DataTable
					columns={cols}
					rows={shown}
					rowKey={(_, i) => `row-${i}`}
					size="sm"
					total={tabular.rows.length}
					footer={
						tabular.rows.length > previewN ? (
							<Button
								size="xs"
								variant="outline"
								onClick={() => setExpanded((e) => !e)}
							>
								{expanded ? "Collapse" : `Show all (${tabular.rows.length})`}
							</Button>
						) : undefined
					}
				/>
			</div>
		);
	}

	if (isPlainRecord(data)) {
		const leafMap = collectLeafContentDescriptors(schema);
		return (
			<div className="space-y-2">
				{Object.entries(data).map(([key, val]) => {
					const exactNode = schema
						? resolveSchemaNodeAtPath(schema, [key])
						: undefined;
					const leaf = leafMap.get(key);
					const desc =
						(exactNode ? extractContentDescriptor(exactNode) : undefined) ??
						(leaf && leaf !== "conflict" ? leaf : undefined);
					return (
						<div
							key={key}
							className="rounded-md border border-border bg-card p-3"
						>
							<div className="mb-1.5 font-mono text-xs font-semibold text-secondary-foreground">
								{key}
							</div>
							{desc || isMediaBlobRef(val) ? (
								<MediaValue
									value={val}
									descriptor={desc}
									variant="card"
									baseRef={baseRef}
								/>
							) : (
								<pre className="m-0 overflow-auto font-mono text-[11.5px] whitespace-pre-wrap">
									{typeof val === "string" ? val : JSON.stringify(val, null, 2)}
								</pre>
							)}
						</div>
					);
				})}
			</div>
		);
	}

	return (
		<pre className="m-0 overflow-auto rounded-md border border-border bg-card p-3 font-mono text-[11.5px] whitespace-pre-wrap">
			{typeof data === "string" ? data : JSON.stringify(data, null, 2)}
		</pre>
	);
}
