/**
 * Domain-agnostic per-item Pipeline Run exporter (`manifest.json` + `items/<itemKey>.json`
 * + optional `media/<itemKey>/...`), streaming `.zip` generator for HTTP/Studio downloads,
 * and paginated/sliced result reader for MCP consumption.
 *
 * Memory & security invariants:
 * - Never loads all item `result` artifacts into memory simultaneously: metadata is queried
 *   once, and `artifacts` (`name = 'result'`) + optional stage media steps are loaded
 *   strictly one item at a time.
 * - `--include-media` discovers local media files 100% agnostically via `@aqven/patterns`
 *   Zod media schema annotations (`mediaPath`, `withContent`) on `pipeline.result` and
 *   participating stage probe schemas, plus content-addressed `.aqven/blobs` `__media`
 *   references (with a binary-extension fallback when definitions are absent on disk).
 * - Every local file copy enforces `fs.realpath` containment inside allowed workspace roots
 *   and denies sensitive files (`.env*`, `.git`, `node_modules`, `*.pem`, `*.key`, `*.db*`).
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
	copyFile,
	mkdir,
	readFile,
	readdir,
	realpath,
	rename,
	stat,
	writeFile,
} from "node:fs/promises";
import path from "node:path";
import type { PipelineRunStatus, RunStatus } from "@aqven/db";
import type {
	PipelineExportCounts,
	PipelineExportItemEntry,
	PipelineExportManifest,
	PipelineExportMediaFile,
	PipelineExportSkippedItem,
	PipelineExportSummary,
} from "@aqven/shared";
import type { Client } from "@libsql/client";
import {
	type ExtractedMediaField,
	inspectZodMediaFields,
} from "../batch/media-inspector";
import { RuntimeValidationError } from "../errors";
import {
	bodyBytes,
	bodyDescriptor,
	decodeStoredBody,
	storedJson,
} from "../journal-read/dto";
import { type ChunkEncoding, extractJsonPath } from "../mcp/query";
import { EntityNotFoundError, resolveEntityId } from "../repositories";
import {
	type InternalStageOp,
	type PipelineDefinition,
	isPlainRecord,
} from "./types";
import { createStreamingZipReadableStream } from "./zip-stream";

const BINARY_MEDIA_MIMES: Readonly<Record<string, string>> = {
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
};

const SAFE_EXPORT_MEDIA_MIMES: Readonly<Record<string, string>> = {
	...BINARY_MEDIA_MIMES,
	".vtt": "text/vtt",
	".srt": "text/plain",
};

const BLOB_SHA_RE = /^[0-9a-f]{64}$/i;
const WINDOWS_RESERVED_BASENAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export interface ResolvedPipelineRunExportHeader {
	readonly pipelineRunId: string;
	readonly pipelineId: string;
	readonly pipelineHash: string;
	readonly datasetRef: string;
	readonly status: PipelineRunStatus;
}

interface RawPipelineItemRow {
	readonly runId: string;
	readonly itemKey: string;
	readonly itemLabel: string;
	readonly status: RunStatus;
	readonly finishedAt: string | null;
	readonly error: string | null;
	readonly failedStageId: string | null;
}

interface StageMediaExtractionRule {
	readonly stageId: string;
	readonly probeId: string;
	readonly part: "output" | "input";
	readonly fields: readonly ExtractedMediaField[];
}

interface PipelineMediaExtractionPlan {
	readonly hasDefinition: boolean;
	readonly resultFields: readonly ExtractedMediaField[];
	readonly stageRules: readonly StageMediaExtractionRule[];
}

interface RawMediaCandidate {
	readonly kind: "path" | "blob";
	readonly rawPath?: string;
	readonly sha256?: string;
	readonly href?: string;
	readonly filename?: string;
	readonly id?: string;
	readonly mediaType?: string;
}

interface ResolvedMediaAsset {
	readonly realPath: string;
	readonly bytes: number;
	readonly mediaType: string;
	readonly preferredFileName: string;
	readonly id?: string;
}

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

async function resolveAllowedWorkspaceRoots(options: {
	cwd?: string;
	dbUrl?: string;
	probesDir?: string;
}): Promise<{ roots: string[]; blobsDirs: string[] }> {
	const rawRoots = new Set<string>();
	const primaryCwd = path.resolve(options.cwd ?? process.cwd());
	rawRoots.add(primaryCwd);

	if (options.probesDir) {
		const resolvedProbes = path.resolve(primaryCwd, options.probesDir);
		rawRoots.add(path.dirname(resolvedProbes));
	}

	if (options.dbUrl?.startsWith("file:")) {
		const withoutScheme =
			options.dbUrl.slice("file:".length).split("?")[0] ?? "";
		if (withoutScheme && withoutScheme !== ":memory:") {
			const dbFile = path.resolve(primaryCwd, withoutScheme);
			const dbDir = path.dirname(dbFile);
			const projectDir =
				path.basename(dbDir) === ".aqven" ? path.dirname(dbDir) : dbDir;
			rawRoots.add(projectDir);
		}
	}

	const realRoots: string[] = [];
	for (const candidate of rawRoots) {
		try {
			realRoots.push(await realpath(candidate));
		} catch {
			realRoots.push(candidate);
		}
	}
	const roots = [...new Set(realRoots)];
	const blobsDirs = roots.map((r) => path.join(r, ".aqven", "blobs"));
	return { roots, blobsDirs };
}

function stripControlCharacters(input: string): string {
	let out = "";
	for (let i = 0; i < input.length; i++) {
		const code = input.charCodeAt(i);
		out += code <= 0x1f ? "_" : input[i];
	}
	return out;
}

function sanitizeSegment(raw: string): string {
	const trimmed = stripControlCharacters(raw.trim())
		.replace(/[<>:"|?*\\]/g, "_")
		.replace(/^\.+/, "")
		.replace(/\.+$/, "")
		.trim();
	if (!trimmed) return "item";
	if (WINDOWS_RESERVED_BASENAME_RE.test(trimmed)) {
		return `_${trimmed}`;
	}
	return trimmed;
}

/**
 * Convert an arbitrary `itemKey` (e.g. `"invoices/2026-04-acme"` or `"doc:42"`)
 * into a safe, human-readable POSIX relative subpath without extension, disambiguating
 * collisions deterministically with a short SHA-256 suffix.
 */
export function sanitizeExportItemSubpath(
	itemKey: string,
	usedLowerPaths: Set<string>,
): string {
	const rawSegments = itemKey
		.replace(/\\/g, "/")
		.split("/")
		.map((s) => s.trim())
		.filter((s) => s.length > 0 && s !== "." && s !== "..");
	const cleanSegments =
		rawSegments.length > 0
			? rawSegments.map(sanitizeSegment)
			: [sanitizeSegment(itemKey)];
	const base = cleanSegments.join("/");
	const lowerBase = base.toLowerCase();
	if (!usedLowerPaths.has(lowerBase)) {
		usedLowerPaths.add(lowerBase);
		return base;
	}
	const shortHash = createHash("sha256")
		.update(itemKey)
		.digest("hex")
		.slice(0, 8);
	const disambiguated = `${base}-${shortHash}`;
	usedLowerPaths.add(disambiguated.toLowerCase());
	return disambiguated;
}

function sanitizeMediaFileName(
	preferredName: string,
	usedLowerNames: Set<string>,
): string {
	const ext = path.extname(preferredName);
	const stem = path.basename(preferredName, ext);
	const cleanStem = sanitizeSegment(stem || "asset");
	const cleanExt = ext.replace(/[^.a-zA-Z0-9_-]/g, "").slice(0, 16);
	const candidate = `${cleanStem}${cleanExt}`;
	const lower = candidate.toLowerCase();
	if (!usedLowerNames.has(lower)) {
		usedLowerNames.add(lower);
		return candidate;
	}
	let counter = 2;
	for (;;) {
		const next = `${cleanStem}-${counter}${cleanExt}`;
		const nextLower = next.toLowerCase();
		if (!usedLowerNames.has(nextLower)) {
			usedLowerNames.add(nextLower);
			return next;
		}
		counter += 1;
	}
}

function buildPipelineMediaExtractionPlan(
	pipeline: PipelineDefinition | undefined,
): PipelineMediaExtractionPlan {
	if (!pipeline) {
		return { hasDefinition: false, resultFields: [], stageRules: [] };
	}

	const filterPathFields = (
		fields: readonly ExtractedMediaField[],
	): ExtractedMediaField[] =>
		fields.filter(
			(f) =>
				(f.source === "path" || f.source === "object") &&
				!f.path.startsWith("$defs.") &&
				!f.path.startsWith("definitions."),
		);

	const resultFields = filterPathFields(inspectZodMediaFields(pipeline.result));
	const stageRules: StageMediaExtractionRule[] = [];

	const visitOps = (
		ops: readonly InternalStageOp[],
		prefix: string | undefined,
	): void => {
		for (const op of ops) {
			if (op.op === "probe") {
				const localId = op.id ?? op.probe.id;
				const stageId = prefix ? `${prefix}/${localId}` : localId;
				const outputFields = filterPathFields(
					inspectZodMediaFields(op.probe.workflow?.result),
				);
				if (outputFields.length > 0) {
					stageRules.push({
						stageId,
						probeId: op.probe.id,
						part: "output",
						fields: outputFields,
					});
				}
				const inputFields = filterPathFields(
					inspectZodMediaFields(op.probe.workflow?.input),
				);
				if (inputFields.length > 0 && outputFields.length === 0) {
					stageRules.push({
						stageId,
						probeId: op.probe.id,
						part: "input",
						fields: inputFields,
					});
				}
			} else if (op.op === "all") {
				for (const branchOps of Object.values(op.branches)) {
					visitOps(branchOps, prefix);
				}
			} else if (op.op === "pipeline") {
				const localId = op.id ?? op.pipeline.id;
				const nextPrefix = prefix ? `${prefix}/${localId}` : localId;
				visitOps(op.pipeline.stages, nextPrefix);
			}
		}
	};

	visitOps(pipeline.stages, undefined);
	return {
		hasDefinition: true,
		resultFields,
		stageRules,
	};
}

type PathToken =
	| { readonly kind: "prop"; readonly key: string }
	| { readonly kind: "array_all" }
	| { readonly kind: "array_index"; readonly index: number }
	| { readonly kind: "record_all" };

function parseExtractedFieldTokens(fieldPath: string): PathToken[] {
	if (!fieldPath || fieldPath === "$") return [];
	const trimmed = fieldPath.startsWith("$.")
		? fieldPath.slice(2)
		: fieldPath.startsWith("$")
			? fieldPath.slice(1)
			: fieldPath;
	const tokens: PathToken[] = [];
	for (const rawPart of trimmed.split(".")) {
		if (!rawPart) continue;
		if (rawPart === "*") {
			tokens.push({ kind: "record_all" });
			continue;
		}
		let cursor = 0;
		const bracketIdx = rawPart.indexOf("[");
		const propName = bracketIdx === -1 ? rawPart : rawPart.slice(0, bracketIdx);
		if (propName) {
			tokens.push({ kind: "prop", key: propName });
		}
		cursor = bracketIdx === -1 ? rawPart.length : bracketIdx;
		while (cursor < rawPart.length) {
			const open = rawPart.indexOf("[", cursor);
			const close = open !== -1 ? rawPart.indexOf("]", open + 1) : -1;
			if (open === -1 || close === -1) break;
			const inner = rawPart.slice(open + 1, close);
			if (inner === "") {
				tokens.push({ kind: "array_all" });
			} else {
				const idx = Number(inner);
				if (Number.isInteger(idx) && idx >= 0) {
					tokens.push({ kind: "array_index", index: idx });
				}
			}
			cursor = close + 1;
		}
	}
	return tokens;
}

function inferSiblingRecordMetadata(
	parentRecord: Record<string, unknown> | undefined,
): { id?: string; mediaType?: string } {
	if (!parentRecord) return {};
	const rawMime =
		typeof parentRecord.mediaType === "string"
			? parentRecord.mediaType.trim()
			: typeof parentRecord.mimeType === "string"
				? parentRecord.mimeType.trim()
				: typeof parentRecord.contentType === "string"
					? parentRecord.contentType.trim()
					: undefined;
	const mediaType =
		rawMime && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(rawMime)
			? rawMime
			: undefined;

	let id: string | undefined;
	if (typeof parentRecord.id === "string" && parentRecord.id.trim()) {
		id = parentRecord.id.trim();
	} else {
		const idKeys = Object.keys(parentRecord).filter(
			(k) =>
				/Id$/.test(k) &&
				typeof parentRecord[k] === "string" &&
				(parentRecord[k] as string).trim().length > 0,
		);
		if (idKeys.length === 1) {
			const key = idKeys[0] as string;
			id = (parentRecord[key] as string).trim();
		}
	}

	return {
		...(id ? { id } : {}),
		...(mediaType ? { mediaType } : {}),
	};
}

function collectMediaAtTokens(
	current: unknown,
	tokens: readonly PathToken[],
	tokenIndex: number,
	parentRecord: Record<string, unknown> | undefined,
	declaredMediaType: string,
	out: RawMediaCandidate[],
): void {
	if (current === null || current === undefined) return;
	if (tokenIndex >= tokens.length) {
		if (typeof current === "string" && current.trim().length > 0) {
			const sibling = inferSiblingRecordMetadata(parentRecord);
			const effectiveMime =
				sibling.mediaType ??
				(!declaredMediaType.includes("*") ? declaredMediaType : undefined);
			out.push({
				kind: "path",
				rawPath: current.trim(),
				...(sibling.id ? { id: sibling.id } : {}),
				...(effectiveMime ? { mediaType: effectiveMime } : {}),
			});
			return;
		}
		if (isPlainRecord(current)) {
			const rawSrc =
				typeof current.path === "string"
					? current.path
					: typeof current.src === "string"
						? current.src
						: undefined;
			if (rawSrc && rawSrc.trim().length > 0) {
				const sibling = inferSiblingRecordMetadata(current);
				const effectiveMime =
					sibling.mediaType ??
					(!declaredMediaType.includes("*") ? declaredMediaType : undefined);
				out.push({
					kind: "path",
					rawPath: rawSrc.trim(),
					...(sibling.id ? { id: sibling.id } : {}),
					...(effectiveMime ? { mediaType: effectiveMime } : {}),
				});
			}
		}
		return;
	}

	const tok = tokens[tokenIndex] as PathToken;
	if (tok.kind === "prop") {
		if (!isPlainRecord(current)) return;
		collectMediaAtTokens(
			current[tok.key],
			tokens,
			tokenIndex + 1,
			current,
			declaredMediaType,
			out,
		);
		return;
	}
	if (tok.kind === "array_all") {
		if (!Array.isArray(current)) return;
		for (const elem of current) {
			collectMediaAtTokens(
				elem,
				tokens,
				tokenIndex + 1,
				isPlainRecord(elem) ? elem : parentRecord,
				declaredMediaType,
				out,
			);
		}
		return;
	}
	if (tok.kind === "array_index") {
		if (!Array.isArray(current) || tok.index >= current.length) return;
		const elem = current[tok.index];
		collectMediaAtTokens(
			elem,
			tokens,
			tokenIndex + 1,
			isPlainRecord(elem) ? elem : parentRecord,
			declaredMediaType,
			out,
		);
		return;
	}
	if (tok.kind === "record_all") {
		if (!isPlainRecord(current)) return;
		for (const val of Object.values(current)) {
			collectMediaAtTokens(
				val,
				tokens,
				tokenIndex + 1,
				isPlainRecord(val) ? val : parentRecord,
				declaredMediaType,
				out,
			);
		}
	}
}

function scanValueForBlobsAndDirectoryHints(
	value: unknown,
	options: {
		scanUntypedBinaryPaths: boolean;
		blobsOut: RawMediaCandidate[];
		dirHintsOut: Set<string>;
	},
	parentRecord?: Record<string, unknown>,
): void {
	if (value === null || value === undefined) return;
	if (typeof value === "string") {
		const clean = (value.split("#")[0] ?? "").trim();
		if (!clean || clean.includes("\0")) return;
		if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(clean)) return;

		const ext = path.extname(clean).toLowerCase();
		if (ext === ".json" && clean.includes("/")) {
			options.dirHintsOut.add(path.dirname(clean));
		}
		if (options.scanUntypedBinaryPaths && ext in BINARY_MEDIA_MIMES) {
			const sibling = inferSiblingRecordMetadata(parentRecord);
			options.blobsOut.push({
				kind: "path",
				rawPath: clean,
				...(sibling.id ? { id: sibling.id } : {}),
				mediaType: sibling.mediaType ?? BINARY_MEDIA_MIMES[ext],
			});
		}
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) {
			scanValueForBlobsAndDirectoryHints(
				item,
				options,
				isPlainRecord(item) ? item : parentRecord,
			);
		}
		return;
	}
	if (!isPlainRecord(value)) return;

	if (
		isPlainRecord(value.__media) &&
		typeof value.__media.sha256 === "string" &&
		BLOB_SHA_RE.test(value.__media.sha256)
	) {
		const sibling = inferSiblingRecordMetadata(parentRecord);
		options.blobsOut.push({
			kind: "blob",
			sha256: value.__media.sha256.toLowerCase(),
			...(typeof value.__media.mediaType === "string"
				? { mediaType: value.__media.mediaType }
				: {}),
			...(typeof value.__media.href === "string"
				? { href: value.__media.href }
				: {}),
			...(typeof value.__media.filename === "string"
				? { filename: value.__media.filename }
				: {}),
			...(sibling.id ? { id: sibling.id } : {}),
		});
		return;
	}

	for (const child of Object.values(value)) {
		scanValueForBlobsAndDirectoryHints(child, options, value);
	}
}

async function readStepPayloadForExport(params: {
	client: Client;
	runId: string;
	pipelineId: string;
	stageId: string;
	probeId?: string;
	part: "output" | "input";
	allowedRoots: readonly string[];
}): Promise<unknown> {
	const col = params.part === "output" ? "output_json" : "input_json";
	const res = await params.client.execute({
		sql: `SELECT CAST(${col} AS BLOB) AS payload,
		             typeof(${col}) AS payload_storage
		      FROM steps
		      WHERE run_id = ? AND step_id = ? AND status = 'success'
		      ORDER BY rowid DESC LIMIT 1`,
		args: [params.runId, params.stageId],
	});
	const row = res.rows[0];
	if (!row || row.payload === null || row.payload === undefined) {
		return undefined;
	}
	const decoded = decodeStoredBody(row.payload, row.payload_storage);
	const parsed = storedJson(decoded);
	if (
		isPlainRecord(parsed) &&
		parsed.truncated === true &&
		typeof parsed.file === "string"
	) {
		const relFile = parsed.file;
		const ownerProbeIds = [
			params.pipelineId,
			...(params.probeId && params.probeId !== params.pipelineId
				? [params.probeId]
				: []),
		];
		const candidates: string[] = [];
		if (path.isAbsolute(relFile)) {
			candidates.push(relFile);
		} else {
			for (const root of params.allowedRoots) {
				for (const pid of ownerProbeIds) {
					candidates.push(path.join(root, ".aqven", "runs", pid, relFile));
				}
				candidates.push(path.join(root, relFile));
			}
		}
		const { decodeStepIoBytes, expandStepIoPathVariants } = await import(
			"../step-io-file"
		);
		for (const baseCandidate of candidates) {
			for (const candidate of expandStepIoPathVariants(baseCandidate)) {
				try {
					const rp = await realpath(candidate);
					if (!params.allowedRoots.some((r) => isWithinRoot(rp, r))) continue;
					const raw = await readFile(rp);
					const text = decodeStepIoBytes(raw).toString("utf8");
					return JSON.parse(text);
				} catch {
					// Try next candidate
				}
			}
		}
		return undefined;
	}
	return parsed;
}

async function resolveCandidateToRealAsset(
	candidate: RawMediaCandidate,
	allowedRoots: readonly string[],
	blobsDirs: readonly string[],
	dirHints: ReadonlySet<string>,
): Promise<ResolvedMediaAsset | null> {
	if (candidate.kind === "blob" && candidate.sha256) {
		const sha = candidate.sha256.toLowerCase();
		const prefix = sha.slice(0, 2);
		const hrefBase = candidate.href?.split("/").pop();
		for (const blobsRoot of blobsDirs) {
			const bucketDir = path.join(blobsRoot, prefix);
			let foundPath: string | null = null;
			if (hrefBase?.toLowerCase().startsWith(sha)) {
				const direct = path.join(bucketDir, hrefBase);
				try {
					const rp = await realpath(direct);
					if (isWithinRoot(rp, blobsRoot)) foundPath = rp;
				} catch {
					/* try directory scan */
				}
			}
			if (!foundPath) {
				try {
					const entries = await readdir(bucketDir);
					const match = entries.find(
						(e) => e === sha || e.toLowerCase().startsWith(`${sha}.`),
					);
					if (match) {
						const rp = await realpath(path.join(bucketDir, match));
						if (isWithinRoot(rp, blobsRoot)) foundPath = rp;
					}
				} catch {
					/* try next blobsRoot */
				}
			}
			if (foundPath) {
				const st = await stat(foundPath).catch(() => null);
				if (st?.isFile()) {
					const ext = path.extname(foundPath).toLowerCase();
					const mediaType =
						candidate.mediaType ??
						SAFE_EXPORT_MEDIA_MIMES[ext] ??
						"application/octet-stream";
					const preferredFileName = candidate.filename?.trim()
						? path.basename(candidate.filename.trim())
						: path.basename(foundPath);
					return {
						realPath: foundPath,
						bytes: st.size,
						mediaType,
						preferredFileName,
						...(candidate.id ? { id: candidate.id } : {}),
					};
				}
			}
		}
		return null;
	}

	if (candidate.kind !== "path" || !candidate.rawPath) return null;
	const cleanPath = (candidate.rawPath.split("#")[0] ?? "").trim();
	if (!cleanPath || cleanPath.includes("\0")) return null;
	if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(cleanPath)) return null;
	if (isDeniedRelativeOrSegments(cleanPath)) return null;

	const candidateFiles: string[] = [];
	if (path.isAbsolute(cleanPath)) {
		candidateFiles.push(cleanPath);
	} else {
		for (const hint of dirHints) {
			if (path.isAbsolute(hint)) {
				candidateFiles.push(path.resolve(hint, cleanPath));
			} else {
				for (const root of allowedRoots) {
					candidateFiles.push(path.resolve(root, hint, cleanPath));
				}
			}
		}
		for (const root of allowedRoots) {
			candidateFiles.push(path.resolve(root, cleanPath));
		}
	}

	for (const fileCandidate of candidateFiles) {
		let rp: string;
		try {
			rp = await realpath(fileCandidate);
		} catch {
			continue;
		}
		const matchedRoot = allowedRoots.find((r) => isWithinRoot(rp, r));
		if (!matchedRoot) continue;
		const relFromRoot = path.relative(matchedRoot, rp);
		if (isDeniedRelativeOrSegments(relFromRoot)) continue;

		const realExt = path.extname(rp).toLowerCase();
		if (!(realExt in SAFE_EXPORT_MEDIA_MIMES) && !candidate.mediaType) {
			continue;
		}
		const st = await stat(rp).catch(() => null);
		if (!st?.isFile()) continue;

		const mediaType =
			candidate.mediaType ??
			SAFE_EXPORT_MEDIA_MIMES[realExt] ??
			"application/octet-stream";
		return {
			realPath: rp,
			bytes: st.size,
			mediaType,
			preferredFileName: path.basename(rp),
			...(candidate.id ? { id: candidate.id } : {}),
		};
	}
	return null;
}

async function discoverItemMediaAssets(params: {
	client: Client;
	runId: string;
	pipelineId: string;
	datasetRef: string;
	resultJson: unknown;
	plan: PipelineMediaExtractionPlan;
	allowedRoots: readonly string[];
	blobsDirs: readonly string[];
}): Promise<ResolvedMediaAsset[]> {
	const rawCandidates: RawMediaCandidate[] = [];
	const dirHints = new Set<string>();
	if (
		params.datasetRef &&
		!params.datasetRef.startsWith("memory:") &&
		params.datasetRef.includes("/")
	) {
		dirHints.add(path.dirname(params.datasetRef));
	}

	scanValueForBlobsAndDirectoryHints(params.resultJson, {
		scanUntypedBinaryPaths: !params.plan.hasDefinition,
		blobsOut: rawCandidates,
		dirHintsOut: dirHints,
	});

	for (const field of params.plan.resultFields) {
		const tokens = parseExtractedFieldTokens(field.path);
		collectMediaAtTokens(
			params.resultJson,
			tokens,
			0,
			undefined,
			field.mediaType,
			rawCandidates,
		);
	}

	if (params.plan.hasDefinition) {
		for (const rule of params.plan.stageRules) {
			const stagePayload = await readStepPayloadForExport({
				client: params.client,
				runId: params.runId,
				pipelineId: params.pipelineId,
				stageId: rule.stageId,
				probeId: rule.probeId,
				part: rule.part,
				allowedRoots: params.allowedRoots,
			});
			if (stagePayload === undefined) continue;
			scanValueForBlobsAndDirectoryHints(stagePayload, {
				scanUntypedBinaryPaths: false,
				blobsOut: rawCandidates,
				dirHintsOut: dirHints,
			});
			for (const field of rule.fields) {
				const tokens = parseExtractedFieldTokens(field.path);
				collectMediaAtTokens(
					stagePayload,
					tokens,
					0,
					undefined,
					field.mediaType,
					rawCandidates,
				);
			}
		}
	} else {
		const stageRows = await params.client.execute({
			sql: `SELECT DISTINCT stage_id FROM pipeline_stage_results
			      WHERE run_id = ? AND status = 'done'`,
			args: [params.runId],
		});
		for (const sr of stageRows.rows) {
			const stageId = String(sr.stage_id ?? "");
			if (!stageId) continue;
			const stagePayload = await readStepPayloadForExport({
				client: params.client,
				runId: params.runId,
				pipelineId: params.pipelineId,
				stageId,
				part: "output",
				allowedRoots: params.allowedRoots,
			});
			if (stagePayload === undefined) continue;
			scanValueForBlobsAndDirectoryHints(stagePayload, {
				scanUntypedBinaryPaths: true,
				blobsOut: rawCandidates,
				dirHintsOut: dirHints,
			});
		}
	}

	const byRealPath = new Map<string, ResolvedMediaAsset>();
	for (const candidate of rawCandidates) {
		const resolved = await resolveCandidateToRealAsset(
			candidate,
			params.allowedRoots,
			params.blobsDirs,
			dirHints,
		);
		if (!resolved) continue;
		const existing = byRealPath.get(resolved.realPath);
		if (!existing) {
			byRealPath.set(resolved.realPath, resolved);
		} else if (!existing.id && resolved.id) {
			byRealPath.set(resolved.realPath, { ...existing, id: resolved.id });
		}
	}
	return [...byRealPath.values()];
}

export async function resolvePipelineRunExportHeader(
	client: Client,
	pipelineRunIdOrPrefix: string,
): Promise<ResolvedPipelineRunExportHeader> {
	const tableCheck = await client.execute(
		"SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'pipeline_runs'",
	);
	if (tableCheck.rows.length === 0) {
		throw new EntityNotFoundError(
			"pipeline_run",
			pipelineRunIdOrPrefix,
			`Pipeline run "${pipelineRunIdOrPrefix}" not found`,
		);
	}
	const fullId = await resolveEntityId(
		client,
		"pipeline_run",
		pipelineRunIdOrPrefix,
	);
	const res = await client.execute({
		sql: `SELECT pipeline_run_id, pipeline_id, pipeline_hash, dataset_ref, status
		      FROM pipeline_runs WHERE pipeline_run_id = ? LIMIT 1`,
		args: [fullId],
	});
	const row = res.rows[0];
	if (!row) {
		throw new EntityNotFoundError(
			"pipeline_run",
			pipelineRunIdOrPrefix,
			`Pipeline run "${pipelineRunIdOrPrefix}" not found`,
		);
	}
	return {
		pipelineRunId: String(row.pipeline_run_id),
		pipelineId: String(row.pipeline_id),
		pipelineHash: String(row.pipeline_hash ?? ""),
		datasetRef: String(row.dataset_ref ?? ""),
		status: String(row.status) as PipelineRunStatus,
	};
}

async function listPipelineRunItemsForExport(
	client: Client,
	header: ResolvedPipelineRunExportHeader,
	itemKeysFilter?: readonly string[],
): Promise<RawPipelineItemRow[]> {
	const res = await client.execute({
		sql: `SELECT r.run_id,
		             r.item_key,
		             r.item_label,
		             r.status,
		             r.finished_at,
		             r.error,
		             (SELECT psr.stage_id
		              FROM pipeline_stage_results psr
		              WHERE psr.pipeline_run_id = r.pipeline_run_id
		                AND psr.run_id = r.run_id
		                AND psr.status IN ('error', 'blocked', 'suspended')
		              ORDER BY psr.finished_at DESC, psr.started_at DESC
		              LIMIT 1) AS failed_stage_id
		      FROM runs r
		      WHERE r.pipeline_run_id = ? AND r.probe_id = ?
		      ORDER BY COALESCE(r.item_key, r.run_id) ASC, r.started_at ASC`,
		args: [header.pipelineRunId, header.pipelineId],
	});

	const requestedSet =
		itemKeysFilter && itemKeysFilter.length > 0
			? new Set(itemKeysFilter.map((k) => k.trim()).filter(Boolean))
			: null;

	const out: RawPipelineItemRow[] = [];
	for (const row of res.rows) {
		const runId = String(row.run_id);
		const itemKey =
			row.item_key !== null && row.item_key !== undefined
				? String(row.item_key)
				: runId;
		if (
			requestedSet &&
			!requestedSet.has(itemKey) &&
			!requestedSet.has(runId)
		) {
			continue;
		}
		const itemLabel =
			row.item_label !== null && row.item_label !== undefined
				? String(row.item_label)
				: itemKey;
		out.push({
			runId,
			itemKey,
			itemLabel,
			status: String(row.status) as RunStatus,
			finishedAt:
				row.finished_at !== null && row.finished_at !== undefined
					? String(row.finished_at)
					: null,
			error:
				row.error !== null && row.error !== undefined
					? String(row.error)
					: null,
			failedStageId:
				row.failed_stage_id !== null && row.failed_stage_id !== undefined
					? String(row.failed_stage_id)
					: null,
		});
	}
	return out;
}

async function readSingleRunResultArtifact(
	client: Client,
	runId: string,
	compact: boolean,
): Promise<{
	parsed: unknown;
	formattedBytes: Buffer;
	sha256: string;
} | null> {
	const res = await client.execute({
		sql: `SELECT CAST(json AS BLOB) AS json,
		             typeof(json) AS json_storage
		      FROM artifacts
		      WHERE run_id = ? AND name = 'result'
		      LIMIT 1`,
		args: [runId],
	});
	const row = res.rows[0];
	if (!row || row.json === null || row.json === undefined) {
		return null;
	}
	const decoded = decodeStoredBody(row.json, row.json_storage);
	const parsed = storedJson(decoded);
	const text = compact
		? `${JSON.stringify(parsed)}\n`
		: `${JSON.stringify(parsed, null, 2)}\n`;
	const formattedBytes = Buffer.from(text, "utf8");
	const sha256 = createHash("sha256").update(formattedBytes).digest("hex");
	return { parsed, formattedBytes, sha256 };
}

export interface ExportPipelineRunDirectoryOptions {
	readonly client: Client;
	readonly pipelineRunId: string;
	readonly outputDir: string;
	readonly pipeline?: PipelineDefinition;
	readonly includeMedia?: boolean;
	readonly itemKeys?: readonly string[];
	readonly compact?: boolean;
	readonly overwrite?: boolean;
	readonly cwd?: string;
	readonly dbUrl?: string;
	readonly probesDir?: string;
}

export async function exportPipelineRunToDirectory(
	options: ExportPipelineRunDirectoryOptions,
): Promise<PipelineExportSummary> {
	const rawOut = options.outputDir.trim();
	if (!rawOut || rawOut.includes("\0")) {
		throw new RuntimeValidationError("outputDir must be a non-empty path");
	}
	const baseCwd = path.resolve(options.cwd ?? process.cwd());
	const resolvedOutDir = path.resolve(baseCwd, rawOut);
	const manifestPath = path.join(resolvedOutDir, "manifest.json");

	if (existsSync(manifestPath) && !options.overwrite) {
		throw new RuntimeValidationError(
			`Export target "${resolvedOutDir}" already contains manifest.json. Pass overwrite (--overwrite) or choose a new output directory.`,
		);
	}

	const header = await resolvePipelineRunExportHeader(
		options.client,
		options.pipelineRunId,
	);
	const itemRows = await listPipelineRunItemsForExport(
		options.client,
		header,
		options.itemKeys,
	);
	const includeMedia = options.includeMedia === true;
	const compact = options.compact === true;
	const mediaPlan = includeMedia
		? buildPipelineMediaExtractionPlan(options.pipeline)
		: { hasDefinition: false, resultFields: [], stageRules: [] };
	const { roots: allowedRoots, blobsDirs } = includeMedia
		? await resolveAllowedWorkspaceRoots({
				cwd: options.cwd,
				dbUrl: options.dbUrl,
				probesDir: options.probesDir,
			})
		: { roots: [], blobsDirs: [] };

	await mkdir(path.join(resolvedOutDir, "items"), { recursive: true });

	const usedItemSubpaths = new Set<string>();
	const exportedItems: PipelineExportItemEntry[] = [];
	const skippedItems: PipelineExportSkippedItem[] = [];
	let totalJsonBytes = 0;
	let totalMediaBytes = 0;
	let mediaFilesCopied = 0;

	for (const row of itemRows) {
		if (row.status !== "done") {
			skippedItems.push({
				itemKey: row.itemKey,
				itemLabel: row.itemLabel,
				runId: row.runId,
				status: row.status,
				stageId: row.failedStageId,
				error: row.error,
			});
			continue;
		}

		const artifact = await readSingleRunResultArtifact(
			options.client,
			row.runId,
			compact,
		);
		if (!artifact) {
			skippedItems.push({
				itemKey: row.itemKey,
				itemLabel: row.itemLabel,
				runId: row.runId,
				status: row.status,
				stageId: row.failedStageId,
				error: "Missing final result artifact",
			});
			continue;
		}

		const safeSubpath = sanitizeExportItemSubpath(
			row.itemKey,
			usedItemSubpaths,
		);
		const relItemFile = `items/${safeSubpath}.json`;
		const absItemFile = path.join(resolvedOutDir, relItemFile);
		await mkdir(path.dirname(absItemFile), { recursive: true });
		const tmpItemFile = `${absItemFile}.tmp-${process.pid}`;
		await writeFile(tmpItemFile, artifact.formattedBytes);
		await rename(tmpItemFile, absItemFile);
		totalJsonBytes += artifact.formattedBytes.length;

		let mediaFiles: PipelineExportMediaFile[] | undefined;
		if (includeMedia) {
			const assets = await discoverItemMediaAssets({
				client: options.client,
				runId: row.runId,
				pipelineId: header.pipelineId,
				datasetRef: header.datasetRef,
				resultJson: artifact.parsed,
				plan: mediaPlan,
				allowedRoots,
				blobsDirs,
			});
			if (assets.length > 0) {
				mediaFiles = [];
				const usedNames = new Set<string>();
				const itemMediaDir = path.join(resolvedOutDir, "media", safeSubpath);
				await mkdir(itemMediaDir, { recursive: true });
				for (const asset of assets) {
					const fileName = sanitizeMediaFileName(
						asset.preferredFileName,
						usedNames,
					);
					const relMediaFile = `media/${safeSubpath}/${fileName}`;
					const absMediaFile = path.join(resolvedOutDir, relMediaFile);
					await copyFile(asset.realPath, absMediaFile);
					mediaFilesCopied += 1;
					totalMediaBytes += asset.bytes;
					mediaFiles.push({
						...(asset.id ? { id: asset.id } : {}),
						mediaType: asset.mediaType,
						file: relMediaFile,
						bytes: asset.bytes,
					});
				}
			}
		}

		exportedItems.push({
			itemKey: row.itemKey,
			itemLabel: row.itemLabel,
			runId: row.runId,
			status: row.status,
			finishedAt: row.finishedAt,
			file: relItemFile,
			bytes: artifact.formattedBytes.length,
			sha256: artifact.sha256,
			...(mediaFiles && mediaFiles.length > 0 ? { mediaFiles } : {}),
		});
	}

	const counts: PipelineExportCounts = {
		totalItems: itemRows.length,
		exportedItems: exportedItems.length,
		skippedItems: skippedItems.length,
		mediaFilesCopied,
		totalJsonBytes,
		totalMediaBytes,
	};

	const manifest: PipelineExportManifest = {
		schemaVersion: 1,
		exportedAt: new Date().toISOString(),
		pipelineRunId: header.pipelineRunId,
		pipelineId: header.pipelineId,
		pipelineHash: header.pipelineHash,
		datasetRef: header.datasetRef,
		status: header.status,
		includeMedia,
		counts,
		items: exportedItems,
		skippedItems,
	};

	const tmpManifest = `${manifestPath}.tmp-${process.pid}`;
	await writeFile(tmpManifest, `${JSON.stringify(manifest, null, 2)}\n`);
	await rename(tmpManifest, manifestPath);

	return {
		pipelineRunId: header.pipelineRunId,
		pipelineId: header.pipelineId,
		pipelineHash: header.pipelineHash,
		datasetRef: header.datasetRef,
		status: header.status,
		outputDir: resolvedOutDir,
		manifestPath,
		includeMedia,
		counts,
	};
}

export interface StreamPipelineRunZipOptions {
	readonly client: Client;
	readonly pipelineRunId: string;
	readonly pipeline?: PipelineDefinition;
	readonly includeMedia?: boolean;
	readonly itemKeys?: readonly string[];
	readonly compact?: boolean;
	readonly cwd?: string;
	readonly dbUrl?: string;
	readonly probesDir?: string;
}

export interface PreparedPipelineExportZipStream {
	readonly header: ResolvedPipelineRunExportHeader;
	readonly filename: string;
	readonly rootFolder: string;
	readonly stream: ReadableStream<Uint8Array>;
}

export async function createPipelineRunExportZipStream(
	options: StreamPipelineRunZipOptions,
): Promise<PreparedPipelineExportZipStream> {
	const header = await resolvePipelineRunExportHeader(
		options.client,
		options.pipelineRunId,
	);
	const itemRows = await listPipelineRunItemsForExport(
		options.client,
		header,
		options.itemKeys,
	);
	const includeMedia = options.includeMedia === true;
	const compact = options.compact === true;
	const mediaPlan = includeMedia
		? buildPipelineMediaExtractionPlan(options.pipeline)
		: { hasDefinition: false, resultFields: [], stageRules: [] };
	const { roots: allowedRoots, blobsDirs } = includeMedia
		? await resolveAllowedWorkspaceRoots({
				cwd: options.cwd,
				dbUrl: options.dbUrl,
				probesDir: options.probesDir,
			})
		: { roots: [], blobsDirs: [] };

	const safePipelineSlug = header.pipelineId
		.replace(/[^a-zA-Z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	const shortId = header.pipelineRunId.slice(0, 8);
	const rootFolder = `${safePipelineSlug || "pipeline"}-${shortId}`;
	const filename = `${rootFolder}-export.zip`;

	const stream = createStreamingZipReadableStream(async (writer, signal) => {
		const usedItemSubpaths = new Set<string>();
		const exportedItems: PipelineExportItemEntry[] = [];
		const skippedItems: PipelineExportSkippedItem[] = [];
		let totalJsonBytes = 0;
		let totalMediaBytes = 0;
		let mediaFilesCopied = 0;

		for (const row of itemRows) {
			if (signal.aborted) return;
			if (row.status !== "done") {
				skippedItems.push({
					itemKey: row.itemKey,
					itemLabel: row.itemLabel,
					runId: row.runId,
					status: row.status,
					stageId: row.failedStageId,
					error: row.error,
				});
				continue;
			}

			const artifact = await readSingleRunResultArtifact(
				options.client,
				row.runId,
				compact,
			);
			if (!artifact) {
				skippedItems.push({
					itemKey: row.itemKey,
					itemLabel: row.itemLabel,
					runId: row.runId,
					status: row.status,
					stageId: row.failedStageId,
					error: "Missing final result artifact",
				});
				continue;
			}

			const safeSubpath = sanitizeExportItemSubpath(
				row.itemKey,
				usedItemSubpaths,
			);
			const relItemFile = `items/${safeSubpath}.json`;
			await writer.writeBufferEntry(
				`${rootFolder}/${relItemFile}`,
				artifact.formattedBytes,
				{ compress: true },
			);
			totalJsonBytes += artifact.formattedBytes.length;

			let mediaFiles: PipelineExportMediaFile[] | undefined;
			if (includeMedia) {
				const assets = await discoverItemMediaAssets({
					client: options.client,
					runId: row.runId,
					pipelineId: header.pipelineId,
					datasetRef: header.datasetRef,
					resultJson: artifact.parsed,
					plan: mediaPlan,
					allowedRoots,
					blobsDirs,
				});
				if (assets.length > 0) {
					mediaFiles = [];
					const usedNames = new Set<string>();
					for (const asset of assets) {
						if (signal.aborted) return;
						const fileName = sanitizeMediaFileName(
							asset.preferredFileName,
							usedNames,
						);
						const relMediaFile = `media/${safeSubpath}/${fileName}`;
						const written = await writer.writeFileEntry(
							`${rootFolder}/${relMediaFile}`,
							asset.realPath,
							{ expectedSize: asset.bytes },
						);
						mediaFilesCopied += 1;
						totalMediaBytes += written;
						mediaFiles.push({
							...(asset.id ? { id: asset.id } : {}),
							mediaType: asset.mediaType,
							file: relMediaFile,
							bytes: written,
						});
					}
				}
			}

			exportedItems.push({
				itemKey: row.itemKey,
				itemLabel: row.itemLabel,
				runId: row.runId,
				status: row.status,
				finishedAt: row.finishedAt,
				file: relItemFile,
				bytes: artifact.formattedBytes.length,
				sha256: artifact.sha256,
				...(mediaFiles && mediaFiles.length > 0 ? { mediaFiles } : {}),
			});
		}

		const counts: PipelineExportCounts = {
			totalItems: itemRows.length,
			exportedItems: exportedItems.length,
			skippedItems: skippedItems.length,
			mediaFilesCopied,
			totalJsonBytes,
			totalMediaBytes,
		};

		const manifest: PipelineExportManifest = {
			schemaVersion: 1,
			exportedAt: new Date().toISOString(),
			pipelineRunId: header.pipelineRunId,
			pipelineId: header.pipelineId,
			pipelineHash: header.pipelineHash,
			datasetRef: header.datasetRef,
			status: header.status,
			includeMedia,
			counts,
			items: exportedItems,
			skippedItems,
		};

		await writer.writeBufferEntry(
			`${rootFolder}/manifest.json`,
			Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"),
			{ compress: true },
		);
	});

	return {
		header,
		filename,
		rootFolder,
		stream,
	};
}

export interface ReadPipelineRunResultsOptions {
	readonly client: Client;
	readonly pipelineRunId: string;
	readonly itemKey?: string;
	readonly status?: RunStatus;
	readonly match?: string;
	readonly jsonPath?: string;
	readonly limit?: number;
	readonly offset?: number;
	readonly chunkOffset?: number;
	readonly chunkLimit?: number;
	readonly encoding?: ChunkEncoding;
}

export async function readPipelineRunResults(
	options: ReadPipelineRunResultsOptions,
): Promise<{
	data: Record<string, unknown>;
	page: {
		limit: number;
		offset?: number;
		returned: number;
		hasMore: boolean;
	};
}> {
	const header = await resolvePipelineRunExportHeader(
		options.client,
		options.pipelineRunId,
	);
	const allItems = await listPipelineRunItemsForExport(options.client, header);

	if (options.itemKey !== undefined) {
		const targetKey = options.itemKey.trim();
		const matched = allItems.find(
			(item) => item.itemKey === targetKey || item.runId === targetKey,
		);
		if (!matched) {
			throw new EntityNotFoundError(
				"run",
				targetKey,
				`Item "${targetKey}" not found in pipeline run "${header.pipelineRunId}"`,
			);
		}
		const artifact = await readSingleRunResultArtifact(
			options.client,
			matched.runId,
			true,
		);
		if (!artifact) {
			throw new EntityNotFoundError(
				"run",
				targetKey,
				`Item "${matched.itemKey}" (status="${matched.status}") has no final result artifact`,
			);
		}
		const projectedValue = options.jsonPath
			? extractJsonPath(artifact.parsed, options.jsonPath)
			: artifact.parsed;
		const serialized = JSON.stringify(projectedValue);
		const bytes = bodyBytes(serialized);
		const cOffset = options.chunkOffset ?? 0;
		const cLimit = options.chunkLimit ?? 16 * 1024;
		const encoding = options.encoding ?? "utf8";
		const slice = bytes.subarray(
			Math.min(cOffset, bytes.length),
			Math.min(cOffset + cLimit, bytes.length),
		);
		const hasMore = cOffset + slice.length < bytes.length;
		const sha256 = createHash("sha256").update(bytes).digest("hex");

		return {
			data: {
				pipelineRunId: header.pipelineRunId,
				pipelineId: header.pipelineId,
				itemKey: matched.itemKey,
				itemLabel: matched.itemLabel,
				runId: matched.runId,
				status: matched.status,
				finishedAt: matched.finishedAt,
				...(options.jsonPath ? { jsonPath: options.jsonPath } : {}),
				body: {
					...bodyDescriptor(serialized, true),
					sha256,
				},
				chunk: {
					offset: cOffset,
					nextOffset: hasMore ? cOffset + slice.length : null,
					encoding,
					data:
						encoding === "base64"
							? slice.toString("base64")
							: slice.toString("utf8"),
				},
			},
			page: {
				limit: cLimit,
				...(cOffset > 0 ? { offset: cOffset } : {}),
				returned: slice.length,
				hasMore,
			},
		};
	}

	const effectiveStatus = options.status ?? "done";
	const needle = options.match?.trim().toLowerCase();
	const filtered = allItems.filter((item) => {
		if (item.status !== effectiveStatus) return false;
		if (needle) {
			return (
				item.itemKey.toLowerCase().includes(needle) ||
				item.itemLabel.toLowerCase().includes(needle)
			);
		}
		return true;
	});

	const offset = options.offset ?? 0;
	const limit = options.limit ?? 50;
	const pageSlice = filtered.slice(offset, offset + limit);

	const bytesByRunId = new Map<string, number>();
	if (pageSlice.length > 0) {
		const placeholders = pageSlice.map(() => "?").join(", ");
		const sizeRes = await options.client.execute({
			sql: `SELECT run_id, length(CAST(json AS BLOB)) AS bytes
			      FROM artifacts
			      WHERE name = 'result' AND run_id IN (${placeholders})`,
			args: pageSlice.map((i) => i.runId),
		});
		for (const sr of sizeRes.rows) {
			bytesByRunId.set(String(sr.run_id), Number(sr.bytes ?? 0));
		}
	}

	const itemsOut: Array<Record<string, unknown>> = [];
	for (const item of pageSlice) {
		const entry: Record<string, unknown> = {
			itemKey: item.itemKey,
			itemLabel: item.itemLabel,
			runId: item.runId,
			status: item.status,
			finishedAt: item.finishedAt,
			resultBytes: bytesByRunId.get(item.runId) ?? null,
			...(item.error ? { error: item.error } : {}),
		};
		if (options.jsonPath && (bytesByRunId.get(item.runId) ?? 0) > 0) {
			const artifact = await readSingleRunResultArtifact(
				options.client,
				item.runId,
				true,
			);
			if (artifact) {
				entry.projected = extractJsonPath(artifact.parsed, options.jsonPath);
			}
		}
		itemsOut.push(entry);
	}

	return {
		data: {
			pipelineRunId: header.pipelineRunId,
			pipelineId: header.pipelineId,
			pipelineHash: header.pipelineHash,
			datasetRef: header.datasetRef,
			campaignStatus: header.status,
			filterStatus: effectiveStatus,
			totalMatchingItems: filtered.length,
			...(options.jsonPath ? { jsonPath: options.jsonPath } : {}),
			items: itemsOut,
		},
		page: {
			limit,
			...(offset > 0 ? { offset } : {}),
			returned: pageSlice.length,
			hasMore: offset + pageSlice.length < filtered.length,
		},
	};
}
