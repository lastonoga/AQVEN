import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

export interface MediaBlobRef {
	__media: {
		sha256: string;
		mediaType: string;
		sizeBytes: number;
		href: string;
		filename?: string;
	};
}

export type MediaBlobWriter = (
	bytes: Uint8Array,
	mediaType: string,
	filename?: string,
) => Promise<MediaBlobRef> | MediaBlobRef;

export const INLINE_BASE64_CHAR_THRESHOLD = 4096;

const MIME_TO_EXT: Readonly<Record<string, string>> = {
	"image/jpeg": "jpg",
	"image/jpg": "jpg",
	"image/png": "png",
	"image/webp": "webp",
	"image/gif": "gif",
	"image/svg+xml": "svg",
	"image/avif": "avif",
	"image/bmp": "bmp",
	"image/tiff": "tiff",
	"image/heic": "heic",
	"image/heif": "heif",
	"video/mp4": "mp4",
	"video/webm": "webm",
	"video/quicktime": "mov",
	"video/x-matroska": "mkv",
	"video/mpeg": "mpeg",
	"video/ogg": "ogv",
	"audio/mpeg": "mp3",
	"audio/mp3": "mp3",
	"audio/wav": "wav",
	"audio/wave": "wav",
	"audio/x-wav": "wav",
	"audio/ogg": "ogg",
	"audio/webm": "weba",
	"audio/mp4": "m4a",
	"audio/x-m4a": "m4a",
	"audio/m4a": "m4a",
	"audio/flac": "flac",
	"audio/x-flac": "flac",
	"audio/aac": "aac",
	"application/pdf": "pdf",
	"application/json": "json",
	"text/markdown": "md",
	"text/x-markdown": "md",
	"text/plain": "txt",
	"text/html": "html",
	"text/csv": "csv",
};

export function isMediaBlobRef(value: unknown): value is MediaBlobRef {
	if (!value || typeof value !== "object") return false;
	const media = (value as { __media?: unknown }).__media;
	return (
		!!media &&
		typeof media === "object" &&
		typeof (media as { sha256?: unknown }).sha256 === "string" &&
		typeof (media as { mediaType?: unknown }).mediaType === "string" &&
		typeof (media as { sizeBytes?: unknown }).sizeBytes === "number" &&
		typeof (media as { href?: unknown }).href === "string"
	);
}

export function normalizeMediaType(raw: string | undefined): string {
	if (!raw) return "application/octet-stream";
	const base = raw.split(";")[0]?.trim().toLowerCase();
	return base && base.length > 0 ? base : "application/octet-stream";
}

export function extensionForMediaType(
	mediaType: string,
	filename?: string,
): string {
	const normalized = normalizeMediaType(mediaType);
	const known = MIME_TO_EXT[normalized];
	if (known) return known;

	if (filename) {
		const rawExt = path.extname(filename).slice(1).toLowerCase();
		if (/^[a-z0-9]{1,10}$/.test(rawExt)) {
			return rawExt;
		}
	}

	const slashIdx = normalized.indexOf("/");
	if (slashIdx >= 0) {
		let subtype = normalized.slice(slashIdx + 1);
		const plusIdx = subtype.indexOf("+");
		if (plusIdx > 0) subtype = subtype.slice(0, plusIdx);
		if (subtype.startsWith("x-")) subtype = subtype.slice(2);
		if (
			/^[a-z0-9]{1,10}$/.test(subtype) &&
			subtype !== "octet-stream" &&
			subtype !== "plain"
		) {
			return subtype;
		}
	}
	return "bin";
}

export function sniffMediaType(bytes: Uint8Array): string | undefined {
	if (bytes.byteLength >= 8) {
		if (
			bytes[0] === 0x89 &&
			bytes[1] === 0x50 &&
			bytes[2] === 0x4e &&
			bytes[3] === 0x47 &&
			bytes[4] === 0x0d &&
			bytes[5] === 0x0a &&
			bytes[6] === 0x1a &&
			bytes[7] === 0x0a
		) {
			return "image/png";
		}
	}
	if (bytes.byteLength >= 3) {
		if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
			return "image/jpeg";
		}
		if (
			bytes[0] === 0x49 &&
			bytes[1] === 0x44 &&
			bytes[2] === 0x33 // ID3
		) {
			return "audio/mpeg";
		}
	}
	if (bytes.byteLength >= 4) {
		if (
			bytes[0] === 0x47 &&
			bytes[1] === 0x49 &&
			bytes[2] === 0x46 &&
			bytes[3] === 0x38
		) {
			return "image/gif";
		}
		if (
			bytes[0] === 0x25 &&
			bytes[1] === 0x50 &&
			bytes[2] === 0x44 &&
			bytes[3] === 0x46 // %PDF
		) {
			return "application/pdf";
		}
		if (
			bytes[0] === 0x4f &&
			bytes[1] === 0x67 &&
			bytes[2] === 0x67 &&
			bytes[3] === 0x53 // OggS
		) {
			return "audio/ogg";
		}
	}
	if (bytes.byteLength >= 12) {
		if (
			bytes[0] === 0x52 &&
			bytes[1] === 0x49 &&
			bytes[2] === 0x46 &&
			bytes[3] === 0x46 // RIFF
		) {
			if (
				bytes[8] === 0x57 &&
				bytes[9] === 0x45 &&
				bytes[10] === 0x42 &&
				bytes[11] === 0x50
			) {
				return "image/webp";
			}
			if (
				bytes[8] === 0x57 &&
				bytes[9] === 0x41 &&
				bytes[10] === 0x56 &&
				bytes[11] === 0x45
			) {
				return "audio/wav";
			}
		}
		if (
			bytes[4] === 0x66 &&
			bytes[5] === 0x74 &&
			bytes[6] === 0x79 &&
			bytes[7] === 0x70 // ....ftyp
		) {
			return "video/mp4";
		}
	}
	return undefined;
}

/**
 * Creates a content-addressed filesystem writer storing blobs at
 * `<blobsDir>/<sha256[0..1]>/<sha256>.<ext>` via atomic temp-file + rename.
 */
export function createFsMediaBlobWriter(blobsDir: string): MediaBlobWriter {
	const root = path.resolve(blobsDir);
	return async (bytes, rawMediaType, filename) => {
		const mediaType = normalizeMediaType(
			rawMediaType || sniffMediaType(bytes) || "application/octet-stream",
		);
		const sha256 = createHash("sha256").update(bytes).digest("hex");
		const ext = extensionForMediaType(mediaType, filename);
		const fileNameOnDisk = `${sha256}.${ext}`;
		const shardDir = path.join(root, sha256.slice(0, 2));
		const target = path.join(shardDir, fileNameOnDisk);

		let exists = false;
		try {
			await access(target);
			exists = true;
		} catch {
			exists = false;
		}

		if (!exists) {
			await mkdir(shardDir, { recursive: true });
			const tmp = `${target}.${randomUUID()}.tmp`;
			await writeFile(tmp, bytes);
			try {
				await rename(tmp, target);
			} catch (err) {
				await unlink(tmp).catch(() => {});
				let nowExists = false;
				try {
					await access(target);
					nowExists = true;
				} catch {
					nowExists = false;
				}
				if (!nowExists) throw err;
			}
		}

		return {
			__media: {
				sha256,
				mediaType,
				sizeBytes: bytes.byteLength,
				href: `/api/media/blob/${fileNameOnDisk}`,
				...(filename !== undefined ? { filename } : {}),
			},
		};
	};
}

function isBase64DataUri(value: string): boolean {
	if (!value.startsWith("data:")) return false;
	const commaIdx = value.indexOf(",");
	if (commaIdx < 0) return false;
	const header = value.slice(5, commaIdx);
	return header
		.split(";")
		.some((part) => part.trim().toLowerCase() === "base64");
}

function parseDataUriBase64(
	value: string,
): { mediaType: string; bytes: Uint8Array } | undefined {
	if (!value.startsWith("data:")) return undefined;
	const commaIdx = value.indexOf(",");
	if (commaIdx < 0) return undefined;
	const header = value.slice(5, commaIdx);
	const parts = header.split(";");
	const hasBase64 = parts.some(
		(part) => part.trim().toLowerCase() === "base64",
	);
	if (!hasBase64) return undefined;
	const rawMime = parts[0]?.trim();
	const mediaType = rawMime?.includes("/")
		? rawMime.toLowerCase()
		: "application/octet-stream";
	const b64 = value.slice(commaIdx + 1);
	const buf = Buffer.from(b64, "base64");
	return {
		mediaType,
		bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
	};
}

function isLikelyRawBase64(value: string): boolean {
	if (value.length <= INLINE_BASE64_CHAR_THRESHOLD) return false;
	if (
		value.startsWith("http://") ||
		value.startsWith("https://") ||
		value.startsWith("/") ||
		value.startsWith("file:") ||
		value.startsWith("data:")
	) {
		return false;
	}
	return /^[A-Za-z0-9+/=\r\n_-]+$/.test(value);
}

function isBinaryValue(value: unknown): boolean {
	return (
		value instanceof Uint8Array ||
		value instanceof ArrayBuffer ||
		ArrayBuffer.isView(value)
	);
}

function toBytes(value: unknown): Uint8Array | undefined {
	if (value instanceof Uint8Array) {
		return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	}
	if (value instanceof ArrayBuffer) {
		return new Uint8Array(value);
	}
	if (ArrayBuffer.isView(value)) {
		return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	}
	return undefined;
}

function canOffloadPartPayload(payload: unknown): boolean {
	if (payload === null || payload === undefined) return false;
	if (isMediaBlobRef(payload)) return false;
	if (isBinaryValue(payload)) return true;
	if (typeof payload === "string") {
		return isBase64DataUri(payload) || isLikelyRawBase64(payload);
	}
	return false;
}

/**
 * Synchronous, cycle- and DAG-safe preflight check returning `true` iff any
 * descendant in `rootValue` could trigger media blob offloading.
 */
export function hasOffloadableMedia(rootValue: unknown): boolean {
	if (rootValue === null || rootValue === undefined) return false;
	if (typeof rootValue === "string") {
		return (
			rootValue.length > INLINE_BASE64_CHAR_THRESHOLD &&
			isBase64DataUri(rootValue)
		);
	}
	if (typeof rootValue !== "object") return false;
	if (isMediaBlobRef(rootValue)) return false;
	if (
		rootValue instanceof URL ||
		rootValue instanceof Date ||
		rootValue instanceof RegExp
	) {
		return false;
	}
	if (isBinaryValue(rootValue)) return true;

	const seen = new Set<object>();
	const stack: unknown[] = [rootValue];
	while (stack.length > 0) {
		const current = stack.pop();
		if (current === null || current === undefined) continue;
		if (typeof current === "string") {
			if (
				current.length > INLINE_BASE64_CHAR_THRESHOLD &&
				isBase64DataUri(current)
			) {
				return true;
			}
			continue;
		}
		if (typeof current !== "object") continue;
		if (isMediaBlobRef(current)) continue;
		if (
			current instanceof URL ||
			current instanceof Date ||
			current instanceof RegExp
		) {
			continue;
		}
		if (isBinaryValue(current)) return true;

		if (seen.has(current)) continue;
		seen.add(current);

		if (Array.isArray(current)) {
			for (let i = 0; i < current.length; i += 1) {
				stack.push(current[i]);
			}
			continue;
		}

		const record = current as Record<string, unknown>;
		const partType = record.type;
		if (
			(partType === "image" &&
				"image" in record &&
				canOffloadPartPayload(record.image)) ||
			(partType === "file" &&
				"data" in record &&
				canOffloadPartPayload(record.data))
		) {
			return true;
		}
		const keys = Object.keys(record);
		for (let i = 0; i < keys.length; i += 1) {
			stack.push(record[keys[i] as string]);
		}
	}
	return false;
}

function declaredPartMediaType(
	part: Record<string, unknown>,
): string | undefined {
	if (typeof part.mediaType === "string" && part.mediaType.trim().length > 0) {
		return part.mediaType.trim();
	}
	if (typeof part.mimeType === "string" && part.mimeType.trim().length > 0) {
		return part.mimeType.trim();
	}
	return undefined;
}

function setOwnProperty(
	target: Record<string, unknown>,
	key: string,
	value: unknown,
): void {
	if (key === "__proto__") {
		Object.defineProperty(target, key, {
			value,
			enumerable: true,
			configurable: true,
			writable: true,
		});
	} else {
		target[key] = value;
	}
}

async function offloadPartField(
	payload: unknown,
	declaredMime: string | undefined,
	fallbackMime: string,
	filename: string | undefined,
	writer: MediaBlobWriter,
): Promise<MediaBlobRef | undefined> {
	if (isMediaBlobRef(payload)) return undefined;

	const binary = toBytes(payload);
	if (binary) {
		const mime = declaredMime ?? sniffMediaType(binary) ?? fallbackMime;
		return await writer(binary, mime, filename);
	}

	if (typeof payload === "string") {
		const dataUri = parseDataUriBase64(payload);
		if (dataUri) {
			const mime =
				declaredMime ??
				(dataUri.mediaType !== "application/octet-stream"
					? dataUri.mediaType
					: (sniffMediaType(dataUri.bytes) ?? fallbackMime));
			return await writer(dataUri.bytes, mime, filename);
		}
		if (isLikelyRawBase64(payload)) {
			const normalized = payload.replace(/[\r\n]/g, "");
			const buf = Buffer.from(normalized, "base64");
			const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
			const mime = declaredMime ?? sniffMediaType(bytes) ?? fallbackMime;
			return await writer(bytes, mime, filename);
		}
	}

	return undefined;
}

/**
 * Walks an arbitrary input, step IO, or AI-SDK `ModelMessage[]` structure on a
 * copy-on-write clone — NEVER mutating any live object or array passed by the
 * caller — and offloads binary/base64 media payloads through `writer`.
 */
export async function offloadMediaInValue<T>(
	rootValue: T,
	writer: MediaBlobWriter,
): Promise<T> {
	if (!hasOffloadableMedia(rootValue)) return rootValue;

	const activeAncestors = new WeakSet<object>();
	const memo = new WeakMap<object, unknown>();

	const visit = async (value: unknown): Promise<unknown> => {
		if (value === null || value === undefined) return value;
		if (typeof value === "string") {
			if (
				value.length > INLINE_BASE64_CHAR_THRESHOLD &&
				value.startsWith("data:")
			) {
				const parsed = parseDataUriBase64(value);
				if (parsed) {
					const mime =
						parsed.mediaType !== "application/octet-stream"
							? parsed.mediaType
							: (sniffMediaType(parsed.bytes) ?? "application/octet-stream");
					return await writer(parsed.bytes, mime);
				}
			}
			return value;
		}
		if (typeof value !== "object") return value;
		if (isMediaBlobRef(value)) return value;
		if (
			value instanceof URL ||
			value instanceof Date ||
			value instanceof RegExp
		) {
			return value;
		}

		const bytes = toBytes(value);
		if (bytes) {
			const mime = sniffMediaType(bytes) ?? "application/octet-stream";
			return await writer(bytes, mime);
		}

		if (memo.has(value)) return memo.get(value);
		if (activeAncestors.has(value)) return value;
		activeAncestors.add(value);

		try {
			if (Array.isArray(value)) {
				let nextArr: unknown[] | undefined;
				for (let i = 0; i < value.length; i += 1) {
					const currentItem = value[i];
					const nextItem = await visit(currentItem);
					if (nextItem !== currentItem) {
						if (nextArr === undefined) {
							nextArr = value.slice(0, i);
							nextArr.length = value.length;
						}
						nextArr[i] = nextItem;
					} else if (nextArr !== undefined) {
						nextArr[i] = currentItem;
					}
				}
				const resolved = nextArr ?? value;
				memo.set(value, resolved);
				return resolved;
			}

			const record = value as Record<string, unknown>;
			const partType = record.type;

			if (partType === "image" && "image" in record) {
				const declaredMime = declaredPartMediaType(record);
				const ref = await offloadPartField(
					record.image,
					declaredMime,
					"image/octet-stream",
					undefined,
					writer,
				);
				let nextObj: Record<string, unknown> | undefined =
					ref !== undefined ? {} : undefined;
				const keys = Object.keys(record);
				for (let i = 0; i < keys.length; i += 1) {
					const k = keys[i] as string;
					const v = record[k];
					if (k === "image" && ref !== undefined) {
						setOwnProperty(nextObj as Record<string, unknown>, k, ref);
						continue;
					}
					const nextV = await visit(v);
					if (nextV !== v) {
						if (nextObj === undefined) {
							nextObj = {};
							for (let j = 0; j < i; j += 1) {
								const prevKey = keys[j] as string;
								setOwnProperty(nextObj, prevKey, record[prevKey]);
							}
						}
						setOwnProperty(nextObj, k, nextV);
					} else if (nextObj !== undefined) {
						setOwnProperty(nextObj, k, v);
					}
				}
				const resolved = nextObj ?? value;
				memo.set(value, resolved);
				return resolved;
			}

			if (partType === "file" && "data" in record) {
				const declaredMime = declaredPartMediaType(record);
				const filename =
					typeof record.filename === "string" ? record.filename : undefined;
				const ref = await offloadPartField(
					record.data,
					declaredMime,
					"application/octet-stream",
					filename,
					writer,
				);
				let nextObj: Record<string, unknown> | undefined =
					ref !== undefined ? {} : undefined;
				const keys = Object.keys(record);
				for (let i = 0; i < keys.length; i += 1) {
					const k = keys[i] as string;
					const v = record[k];
					if (k === "data" && ref !== undefined) {
						setOwnProperty(nextObj as Record<string, unknown>, k, ref);
						continue;
					}
					const nextV = await visit(v);
					if (nextV !== v) {
						if (nextObj === undefined) {
							nextObj = {};
							for (let j = 0; j < i; j += 1) {
								const prevKey = keys[j] as string;
								setOwnProperty(nextObj, prevKey, record[prevKey]);
							}
						}
						setOwnProperty(nextObj, k, nextV);
					} else if (nextObj !== undefined) {
						setOwnProperty(nextObj, k, v);
					}
				}
				const resolved = nextObj ?? value;
				memo.set(value, resolved);
				return resolved;
			}

			let nextObj: Record<string, unknown> | undefined;
			const keys = Object.keys(record);
			for (let i = 0; i < keys.length; i += 1) {
				const k = keys[i] as string;
				const v = record[k];
				const nextV = await visit(v);
				if (nextV !== v) {
					if (nextObj === undefined) {
						nextObj = {};
						for (let j = 0; j < i; j += 1) {
							const prevKey = keys[j] as string;
							setOwnProperty(nextObj, prevKey, record[prevKey]);
						}
					}
					setOwnProperty(nextObj, k, nextV);
				} else if (nextObj !== undefined) {
					setOwnProperty(nextObj, k, v);
				}
			}
			const resolved = nextObj ?? value;
			memo.set(value, resolved);
			return resolved;
		} finally {
			activeAncestors.delete(value);
		}
	};

	return (await visit(rootValue)) as T;
}
