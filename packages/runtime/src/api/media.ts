/**
 * Sandboxed multimodal media & blob streaming endpoints (`v0.1.1` Wave 3):
 *  - `GET /api/media/blob/:blobName`: content-addressed `.aqven/blobs/<aa>/<sha256>.<ext>`
 *    with `ETag` and `Cache-Control: public, max-age=31536000, immutable`.
 *  - `GET /api/media/file?path=<relPath>&base=<optionalBaseRef>`: resolves relative to
 *    `dirname(base)` then `ctx.cwd`, enforces `fs.realpath` containment inside allowed
 *    roots, hard `403` denylist (`.env*`, `.git/**`, `node_modules/**`, `*.pem`, `*.key`,
 *    `.aqven/*.db*`), safe extension allowlist, strict CSP + `nosniff`, and full
 *    RFC 9110 HTTP `Range` (`206 Partial Content` / `416 Range Not Satisfiable`).
 */
import { createReadStream } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import type { Hono } from "hono";
import type { ApiContext } from "./context";
import { ApiError } from "./routes";

export const MEDIA_CSP =
	"default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'";

const SAFE_MEDIA_MIMES: Readonly<Record<string, string>> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".avif": "image/avif",
	".svg": "image/svg+xml",
	".bmp": "image/bmp",
	".ico": "image/x-icon",
	".tif": "image/tiff",
	".tiff": "image/tiff",
	".mp4": "video/mp4",
	".webm": "video/webm",
	".mov": "video/quicktime",
	".m4v": "video/x-m4v",
	".ogv": "video/ogg",
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
	".ogg": "audio/ogg",
	".oga": "audio/ogg",
	".opus": "audio/opus",
	".m4a": "audio/mp4",
	".aac": "audio/aac",
	".flac": "audio/flac",
	".weba": "audio/webm",
	".pdf": "application/pdf",
	".md": "text/markdown; charset=utf-8",
	".markdown": "text/markdown; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
	".csv": "text/csv; charset=utf-8",
	".tsv": "text/tab-separated-values; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".jsonl": "application/x-ndjson; charset=utf-8",
	".vtt": "text/vtt; charset=utf-8",
	".srt": "text/plain; charset=utf-8",
	".bin": "application/octet-stream",
};

const SAFE_FILE_EXTENSIONS = new Set(
	Object.keys(SAFE_MEDIA_MIMES).filter((ext) => ext !== ".bin"),
);

const BLOB_NAME_RE = /^([0-9a-f]{64})(?:\.([a-z0-9]{1,12}))?$/i;

function isWithinRoot(candidate: string, root: string): boolean {
	const resolvedCandidate = path.resolve(candidate);
	const resolvedRoot = path.resolve(root);
	return (
		resolvedCandidate === resolvedRoot ||
		resolvedCandidate.startsWith(resolvedRoot + path.sep)
	);
}

function isDeniedRelativeOrSegments(relOrRaw: string): boolean {
	const normalized = relOrRaw.replace(/\\/g, "/");
	const segments = normalized.split("/").filter(Boolean);
	for (const seg of segments) {
		const lower = seg.toLowerCase();
		if (lower === ".env" || lower.startsWith(".env.")) return true;
		if (lower === ".git" || lower === "node_modules") return true;
		if (
			lower.endsWith(".pem") ||
			lower.endsWith(".key") ||
			lower.endsWith(".p12") ||
			lower.endsWith(".pfx")
		) {
			return true;
		}
	}
	if (
		/(?:^|\/)\.aqven\/[^/]*\.db(?:-wal|-shm|-journal)?$/i.test(normalized) ||
		/\.db(?:-wal|-shm|-journal)?$/i.test(normalized) ||
		/\.sqlite3?(?:-wal|-shm|-journal)?$/i.test(normalized)
	) {
		return true;
	}
	return false;
}

async function resolveAllowedRoots(ctx: ApiContext): Promise<string[]> {
	const rawRoots = new Set<string>();
	const primaryCwd = path.resolve(ctx.cwd ?? process.cwd());
	rawRoots.add(primaryCwd);
	if (ctx.dbUrl?.startsWith("file:")) {
		const withoutScheme = ctx.dbUrl.slice("file:".length).split("?")[0] ?? "";
		if (withoutScheme && withoutScheme !== ":memory:") {
			const dbFile = path.resolve(primaryCwd, withoutScheme);
			const dbDir = path.dirname(dbFile);
			const projectDir =
				path.basename(dbDir) === ".aqven" ? path.dirname(dbDir) : dbDir;
			rawRoots.add(projectDir);
		}
	}
	const realRoots: string[] = [];
	for (const r of rawRoots) {
		try {
			realRoots.push(await realpath(r));
		} catch {
			realRoots.push(r);
		}
	}
	return [...new Set(realRoots)];
}

export type ParsedByteRange =
	| { kind: "none" }
	| { kind: "ok"; start: number; end: number }
	| { kind: "unsatisfiable" };

/** RFC 9110 §14.1.2 single byte-range parser. */
export function parseHttpByteRange(
	rangeHeader: string | undefined,
	size: number,
): ParsedByteRange {
	if (!rangeHeader) return { kind: "none" };
	const match = /^\s*bytes=(\d*)-(\d*)\s*$/i.exec(rangeHeader);
	if (!match) return { kind: "unsatisfiable" };
	if (size <= 0) return { kind: "unsatisfiable" };
	const startStr = match[1] ?? "";
	const endStr = match[2] ?? "";
	if (startStr === "" && endStr === "") return { kind: "unsatisfiable" };

	if (startStr === "") {
		const suffixLength = Number(endStr);
		if (!Number.isInteger(suffixLength) || suffixLength <= 0) {
			return { kind: "unsatisfiable" };
		}
		const start = Math.max(0, size - suffixLength);
		return { kind: "ok", start, end: size - 1 };
	}

	const start = Number(startStr);
	if (!Number.isInteger(start) || start < 0 || start >= size) {
		return { kind: "unsatisfiable" };
	}
	if (endStr === "") {
		return { kind: "ok", start, end: size - 1 };
	}
	const parsedEnd = Number(endStr);
	if (!Number.isInteger(parsedEnd) || parsedEnd < start) {
		return { kind: "unsatisfiable" };
	}
	return { kind: "ok", start, end: Math.min(parsedEnd, size - 1) };
}

function streamFileResponse(opts: {
	realPath: string;
	size: number;
	contentType: string;
	cacheControl: string;
	etag?: string;
	rangeHeader: string | undefined;
	ifNoneMatch: string | undefined;
	method: string;
}): Response {
	const baseHeaders: Record<string, string> = {
		"content-type": opts.contentType,
		"accept-ranges": "bytes",
		"cache-control": opts.cacheControl,
		"x-content-type-options": "nosniff",
		"content-security-policy": MEDIA_CSP,
		...(opts.etag ? { etag: opts.etag } : {}),
	};

	if (
		opts.etag &&
		!opts.rangeHeader &&
		opts.ifNoneMatch &&
		opts.ifNoneMatch
			.split(",")
			.map((t) => t.trim())
			.includes(opts.etag)
	) {
		return new Response(null, { status: 304, headers: baseHeaders });
	}

	const parsedRange = parseHttpByteRange(opts.rangeHeader, opts.size);
	if (parsedRange.kind === "unsatisfiable") {
		return new Response(null, {
			status: 416,
			headers: {
				...baseHeaders,
				"content-range": `bytes */${opts.size}`,
			},
		});
	}

	if (parsedRange.kind === "ok") {
		const { start, end } = parsedRange;
		const length = end - start + 1;
		const headers: Record<string, string> = {
			...baseHeaders,
			"content-range": `bytes ${start}-${end}/${opts.size}`,
			"content-length": String(length),
		};
		if (opts.method === "HEAD") {
			return new Response(null, { status: 206, headers });
		}
		const nodeStream = createReadStream(opts.realPath, { start, end });
		return new Response(Readable.toWeb(nodeStream) as unknown as BodyInit, {
			status: 206,
			headers,
		});
	}

	const headers: Record<string, string> = {
		...baseHeaders,
		"content-length": String(opts.size),
	};
	if (opts.method === "HEAD" || opts.size === 0) {
		return new Response(null, { status: 200, headers });
	}
	const nodeStream = createReadStream(opts.realPath);
	return new Response(Readable.toWeb(nodeStream) as unknown as BodyInit, {
		status: 200,
		headers,
	});
}

export function mountMediaRoutes(app: Hono, ctx: ApiContext): void {
	app.on(["GET", "HEAD"], "/api/media/blob/:blobName", async (c) => {
		const blobName = c.req.param("blobName") ?? "";
		const match = BLOB_NAME_RE.exec(blobName);
		if (!match) {
			throw new ApiError(400, `Invalid blob identifier "${blobName}"`);
		}
		const sha256 = (match[1] ?? "").toLowerCase();
		const extPart = match[2] ? `.${match[2].toLowerCase()}` : "";
		const prefix = sha256.slice(0, 2);
		const roots = await resolveAllowedRoots(ctx);

		let foundRealPath: string | null = null;
		let resolvedExt = extPart;
		for (const root of roots) {
			const bucketDir = path.join(root, ".aqven", "blobs", prefix);
			if (extPart) {
				const candidate = path.join(bucketDir, `${sha256}${extPart}`);
				try {
					const rp = await realpath(candidate);
					if (isWithinRoot(rp, path.join(root, ".aqven", "blobs"))) {
						foundRealPath = rp;
						break;
					}
				} catch {
					/* try next root */
				}
			} else {
				try {
					const entries = await readdir(bucketDir);
					const matching = entries.find(
						(entry) =>
							entry === sha256 || entry.toLowerCase().startsWith(`${sha256}.`),
					);
					if (matching) {
						const rp = await realpath(path.join(bucketDir, matching));
						if (isWithinRoot(rp, path.join(root, ".aqven", "blobs"))) {
							foundRealPath = rp;
							resolvedExt = path.extname(matching).toLowerCase();
							break;
						}
					}
				} catch {
					/* try next root */
				}
			}
		}

		if (!foundRealPath) {
			throw new ApiError(404, `Media blob "${blobName}" not found`);
		}
		const fileStat = await stat(foundRealPath);
		if (!fileStat.isFile()) {
			throw new ApiError(404, `Media blob "${blobName}" not found`);
		}

		const contentType =
			SAFE_MEDIA_MIMES[resolvedExt] ?? "application/octet-stream";
		return streamFileResponse({
			realPath: foundRealPath,
			size: fileStat.size,
			contentType,
			cacheControl: "public, max-age=31536000, immutable",
			etag: `"${sha256}"`,
			rangeHeader: c.req.header("range"),
			ifNoneMatch: c.req.header("if-none-match"),
			method: c.req.method,
		});
	});

	app.on(["GET", "HEAD"], "/api/media/file", async (c) => {
		const url = new URL(c.req.url);
		const rawPath = url.searchParams.get("path") ?? "";
		const rawBase = url.searchParams.get("base") ?? undefined;
		if (!rawPath || rawPath.includes("\0") || rawBase?.includes("\0")) {
			throw new ApiError(400, "Query parameter ?path=<relPath> is required");
		}
		// Strip accidental media fragment (#t=..., #page=...) from path query parameter.
		const cleanRelPath = rawPath.split("#")[0] ?? "";
		if (!cleanRelPath || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(cleanRelPath)) {
			throw new ApiError(403, "External schemes and empty paths are forbidden");
		}
		if (path.isAbsolute(cleanRelPath)) {
			throw new ApiError(403, "Absolute media paths are forbidden");
		}
		if (
			isDeniedRelativeOrSegments(cleanRelPath) ||
			(rawBase !== undefined && isDeniedRelativeOrSegments(rawBase))
		) {
			throw new ApiError(403, "Access to sensitive files is forbidden");
		}

		const ext = path.extname(cleanRelPath).toLowerCase();
		if (!SAFE_FILE_EXTENSIONS.has(ext)) {
			throw new ApiError(
				403,
				`File extension "${ext || "(none)"}" is not permitted by /api/media/file`,
			);
		}

		const roots = await resolveAllowedRoots(ctx);
		const primaryRoot = roots[0] as string;
		const isAllowedCandidate = (target: string): boolean =>
			roots.some((r) => isWithinRoot(target, r));

		const candidatePaths: string[] = [];
		if (rawBase) {
			if (path.isAbsolute(rawBase)) {
				throw new ApiError(403, "Absolute base path is forbidden");
			}
			const resolvedBase = path.resolve(primaryRoot, rawBase);
			if (!isAllowedCandidate(resolvedBase)) {
				throw new ApiError(403, "Base path escapes allowed workspace root");
			}
			const fromBase = path.resolve(path.dirname(resolvedBase), cleanRelPath);
			if (!isAllowedCandidate(fromBase)) {
				throw new ApiError(403, "Resolved media path escapes workspace root");
			}
			candidatePaths.push(fromBase);
		}

		const fromRoot = path.resolve(primaryRoot, cleanRelPath);
		if (!isAllowedCandidate(fromRoot)) {
			throw new ApiError(403, "Resolved media path escapes workspace root");
		}
		if (!candidatePaths.includes(fromRoot)) {
			candidatePaths.push(fromRoot);
		}

		let resolvedRealPath: string | null = null;
		let containingRoot: string | null = null;
		for (const candidate of candidatePaths) {
			let rp: string;
			try {
				rp = await realpath(candidate);
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
				throw err;
			}
			const matchedRoot = roots.find((r) => isWithinRoot(rp, r));
			if (!matchedRoot) {
				throw new ApiError(
					403,
					"Resolved symlink target escapes workspace root",
				);
			}
			const relFromRoot = path.relative(matchedRoot, rp);
			if (isDeniedRelativeOrSegments(relFromRoot)) {
				throw new ApiError(403, "Access to sensitive files is forbidden");
			}
			const realExt = path.extname(rp).toLowerCase();
			if (!SAFE_FILE_EXTENSIONS.has(realExt)) {
				throw new ApiError(
					403,
					`Resolved file extension "${realExt || "(none)"}" is not permitted`,
				);
			}
			resolvedRealPath = rp;
			containingRoot = matchedRoot;
			break;
		}

		if (!resolvedRealPath || !containingRoot) {
			throw new ApiError(404, `Media file "${cleanRelPath}" not found`);
		}

		const fileStat = await stat(resolvedRealPath);
		if (!fileStat.isFile()) {
			throw new ApiError(404, `Media file "${cleanRelPath}" not found`);
		}

		const realExt = path.extname(resolvedRealPath).toLowerCase();
		const contentType =
			SAFE_MEDIA_MIMES[realExt] ??
			SAFE_MEDIA_MIMES[ext] ??
			"application/octet-stream";
		const etag = `W/"${fileStat.size.toString(16)}-${Math.trunc(fileStat.mtimeMs).toString(16)}"`;

		return streamFileResponse({
			realPath: resolvedRealPath,
			size: fileStat.size,
			contentType,
			cacheControl: "private, max-age=60",
			etag,
			rangeHeader: c.req.header("range"),
			ifNoneMatch: c.req.header("if-none-match"),
			method: c.req.method,
		});
	});
}
