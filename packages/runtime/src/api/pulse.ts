/**
 * Runtime Live Pulse watermark (`/api/pulse`), dynamic loopback + configured
 * CORS origin guard, and shared background batch poller for both `aqven api`
 * and `aqven studio`.
 *
 * Design invariants:
 * - Idle `/api/pulse` polls execute `PRAGMA data_version` only (`0` table reads)
 *   and throttle filesystem definition mtime checks to once per 2,500 ms.
 * - Domain stamps (`runs`, `pipelines`, `batches`, `hitl`, `reports`,
 *   `definitions`) recompute only when `data_version` or the filesystem
 *   definitions watermark changes, advancing solely on real persisted changes
 *   in each domain.
 * - CORS permits any `http:` / `https:` loopback origin on any port (`localhost`,
 *   `127.0.0.1`, `::1`, `[::1]`, `*.localhost` per RFC 6761) plus explicit
 *   entries in `STUDIO_ORIGINS` (exact origin or `https://*.domain` wildcard),
 *   never `*` or arbitrary cross-site domains.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import {
	PIPELINE_RUN_STATUSES,
	PIPELINE_STAGE_STATUSES,
	type PipelineRunStatus,
	type PipelineStageStatus,
	RUN_STATUSES,
	type RunStatus,
} from "@aqven/db";
import type { ApiPulseSnapshot } from "@aqven/shared";
import {
	readControllerInfo,
	resolveControllerPaths,
} from "../controller/paths";
import {
	TERMINAL_BATCH_JOB_STATUSES,
	evaluateControllerWatchdog,
	hasPendingBatchSyncWork,
	isProcessAlive,
} from "../repositories";
import { syncBatchesViaApi } from "./batches";
import { type ApiContext, reloadApiDefinitions } from "./context";

type Row = Record<string, unknown>;

export const DEFINITIONS_FS_CHECK_INTERVAL_MS = 2_500;
export const PULSE_WATCHDOG_BUCKET_MS = 30_000;

const ACTIVE_RUN_STATUSES: readonly RunStatus[] = RUN_STATUSES.filter(
	(status): status is "running" | "evaluating" =>
		status === "running" || status === "evaluating",
);
const DONE_RUN_STATUS: RunStatus =
	RUN_STATUSES.find((status) => status === "done") ?? "done";
const ERROR_RUN_STATUS: RunStatus =
	RUN_STATUSES.find((status) => status === "error") ?? "error";
const ABORTED_RUN_STATUS: RunStatus =
	RUN_STATUSES.find((status) => status === "aborted") ?? "aborted";
const SUSPENDED_RUN_STATUS: RunStatus =
	RUN_STATUSES.find((status) => status === "suspended") ?? "suspended";

const RUNNING_PIPELINE_STATUS: PipelineRunStatus =
	PIPELINE_RUN_STATUSES.find((status) => status === "running") ?? "running";
const WAITING_BATCH_PIPELINE_STATUS: PipelineRunStatus =
	PIPELINE_RUN_STATUSES.find((status) => status === "waiting_batch") ??
	"waiting_batch";
const SUSPENDED_PIPELINE_STATUS: PipelineRunStatus =
	PIPELINE_RUN_STATUSES.find((status) => status === "suspended") ?? "suspended";
const DONE_PIPELINE_STATUS: PipelineRunStatus =
	PIPELINE_RUN_STATUSES.find((status) => status === "done") ?? "done";
const FAILED_PIPELINE_STATUSES: readonly PipelineRunStatus[] =
	PIPELINE_RUN_STATUSES.filter(
		(status): status is "error" | "aborted" =>
			status === "error" || status === "aborted",
	);

const SUSPENDED_STAGE_STATUS: PipelineStageStatus =
	PIPELINE_STAGE_STATUSES.find((status) => status === "suspended") ??
	"suspended";
const WAITING_BATCH_STAGE_STATUS: PipelineStageStatus =
	PIPELINE_STAGE_STATUSES.find((status) => status === "waiting_batch") ??
	"waiting_batch";
const WAITING_BARRIER_STAGE_STATUS: PipelineStageStatus =
	PIPELINE_STAGE_STATUSES.find((status) => status === "waiting_barrier") ??
	"waiting_barrier";

const IGNORED_DEFINITION_DIRS = new Set([
	"node_modules",
	".git",
	"__tests__",
	".aqven",
	"dist",
]);

function shortDigest(input: string): string {
	return createHash("sha256").update(input).digest("hex").slice(0, 16);
}

/* ---------- Dynamic Loopback + Configured Studio CORS Origins ---------- */

function normalizeDefaultPort(protocol: string, port: string): string {
	if (protocol === "http:" && port === "80") return "";
	if (protocol === "https:" && port === "443") return "";
	return port;
}

function isLoopbackHostname(hostname: string): boolean {
	const host = hostname.toLowerCase();
	if (
		host === "localhost" ||
		host === "127.0.0.1" ||
		host === "::1" ||
		host === "[::1]"
	) {
		return true;
	}
	// RFC 6761 §6.3: any `*.localhost` subdomain resolves to loopback.
	if (host.endsWith(".localhost") && host.length > ".localhost".length) {
		return true;
	}
	return false;
}

function parseEnvStudioOrigins(): string[] {
	const raw = process.env.STUDIO_ORIGINS;
	if (!raw) return [];
	return raw
		.split(",")
		.map((entry) => entry.trim())
		.filter(Boolean);
}

function matchesConfiguredOrigin(url: URL, rawRule: string): boolean {
	const rule = rawRule.trim();
	if (!rule || rule === "*") return false;

	const wildcardMatch = /^(https?:)\/\/\*\.([a-z0-9.-]+)(?::(\d+))?\/?$/i.exec(
		rule,
	);
	if (wildcardMatch) {
		const scheme = (wildcardMatch[1] ?? "").toLowerCase();
		const baseDomain = (wildcardMatch[2] ?? "")
			.toLowerCase()
			.replace(/^\.+|\.+$/g, "");
		const expectedPort = normalizeDefaultPort(scheme, wildcardMatch[3] ?? "");
		if (!baseDomain || url.protocol !== scheme || url.port !== expectedPort) {
			return false;
		}
		const host = url.hostname.toLowerCase();
		return (
			host.endsWith(`.${baseDomain}`) && host.length > baseDomain.length + 1
		);
	}

	let allowedUrl: URL;
	try {
		allowedUrl = new URL(rule);
	} catch {
		return false;
	}
	if (allowedUrl.protocol !== "http:" && allowedUrl.protocol !== "https:") {
		return false;
	}
	if (
		allowedUrl.username !== "" ||
		allowedUrl.password !== "" ||
		allowedUrl.pathname !== "/" ||
		allowedUrl.search !== "" ||
		allowedUrl.hash !== ""
	) {
		return false;
	}
	return url.origin === allowedUrl.origin;
}

/**
 * Validate a browser `Origin` header for AQVEN Studio / JSON API requests.
 * Allows `http:` / `https:` loopback origins on any port plus explicit origins
 * from `process.env.STUDIO_ORIGINS` and optional `extraOrigins`.
 */
export function isAllowedStudioOrigin(
	origin: string,
	extraOrigins?: readonly string[],
): boolean {
	if (!origin || typeof origin !== "string") return false;
	const trimmed = origin.trim();
	if (
		!trimmed ||
		trimmed === "*" ||
		trimmed === "null" ||
		trimmed.endsWith("/")
	) {
		return false;
	}

	let url: URL;
	try {
		url = new URL(trimmed);
	} catch {
		return false;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		return false;
	}
	if (
		url.username !== "" ||
		url.password !== "" ||
		url.pathname !== "/" ||
		url.search !== "" ||
		url.hash !== ""
	) {
		return false;
	}

	if (isLoopbackHostname(url.hostname)) {
		return true;
	}

	const configured = extraOrigins
		? [...parseEnvStudioOrigins(), ...extraOrigins]
		: parseEnvStudioOrigins();
	for (const entry of configured) {
		if (matchesConfiguredOrigin(url, entry)) {
			return true;
		}
	}
	return false;
}

/* ---------- ETag / If-None-Match helper ---------- */

function stripWeakPrefix(tag: string): string {
	const t = tag.trim();
	return t.startsWith("W/") || t.startsWith("w/") ? t.slice(2).trim() : t;
}

export function matchesIfNoneMatch(
	ifNoneMatchHeader: string | undefined,
	etag: string,
): boolean {
	if (!ifNoneMatchHeader) return false;
	const raw = ifNoneMatchHeader.trim();
	if (!raw) return false;
	if (raw === "*") return true;
	const target = stripWeakPrefix(etag);
	for (const candidate of raw.split(",")) {
		if (stripWeakPrefix(candidate) === target) {
			return true;
		}
	}
	return false;
}

/* ---------- Filesystem Definitions Watermark & Live Refresh ---------- */

interface FsWalkAcc {
	dirs: number;
	files: number;
	maxMtimeMs: number;
	sumMtimeMs: number;
	sumSize: number;
	names: string[];
}

async function walkDefinitionTree(
	dir: string,
	depth: number,
	maxDepth: number,
	acc: FsWalkAcc,
): Promise<void> {
	let entries: import("node:fs").Dirent[];
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return;
	}
	entries.sort((a, b) => a.name.localeCompare(b.name));
	for (const entry of entries) {
		if (IGNORED_DEFINITION_DIRS.has(entry.name)) continue;
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			acc.dirs += 1;
			acc.names.push(`d:${depth}:${entry.name}`);
			if (depth < maxDepth) {
				await walkDefinitionTree(full, depth + 1, maxDepth, acc);
			}
			continue;
		}
		if (!entry.isFile()) continue;
		try {
			const info = await stat(full);
			acc.files += 1;
			const mtime = Math.trunc(info.mtimeMs);
			if (mtime > acc.maxMtimeMs) acc.maxMtimeMs = mtime;
			acc.sumMtimeMs += mtime;
			acc.sumSize += info.size;
			acc.names.push(`f:${depth}:${entry.name}:${mtime}:${info.size}`);
		} catch {
			/* ignore transient atomic-rename races */
		}
	}
}

async function computeSingleDirStamp(dir: string | undefined): Promise<string> {
	if (!dir || !existsSync(dir)) return "absent";
	const acc: FsWalkAcc = {
		dirs: 0,
		files: 0,
		maxMtimeMs: 0,
		sumMtimeMs: 0,
		sumSize: 0,
		names: [],
	};
	await walkDefinitionTree(dir, 0, 2, acc);
	return `${acc.dirs}:${acc.files}:${acc.maxMtimeMs}:${shortDigest(acc.names.join("|"))}`;
}

async function computeWatchedFilesStamp(
	watchedFiles: ReadonlySet<string> | undefined,
): Promise<string> {
	if (!watchedFiles || watchedFiles.size === 0) return "none";
	const sorted = [...watchedFiles].sort();
	const parts = await Promise.all(
		sorted.map(async (filePath) => {
			try {
				const info = await stat(filePath);
				return `${filePath}:${Math.trunc(info.mtimeMs)}:${info.size}`;
			} catch {
				return `${filePath}:absent`;
			}
		}),
	);
	return `${sorted.length}:${shortDigest(parts.join("|"))}`;
}

async function computeDefinitionsFsStamp(ctx: ApiContext): Promise<string> {
	const [probesStamp, pipelinesStamp, depsStamp] = await Promise.all([
		computeSingleDirStamp(ctx.probeDir),
		computeSingleDirStamp(ctx.pipelineDir),
		computeWatchedFilesStamp(ctx.watchedDefinitionFiles),
	]);
	return `p=${probesStamp};pl=${pipelinesStamp};d=${depsStamp}`;
}

const refreshLocks = new WeakMap<ApiContext, Promise<void>>();
const standaloneFsMemo = new WeakMap<
	ApiContext,
	{ stamp: string; lastCheckMs: number }
>();

async function refreshDefinitionsOnDiskChange(ctx: ApiContext): Promise<void> {
	const existing = refreshLocks.get(ctx);
	if (existing) {
		await existing;
		return;
	}
	const task = (async () => {
		try {
			await reloadApiDefinitions(ctx);
		} finally {
			refreshLocks.delete(ctx);
		}
	})();
	refreshLocks.set(ctx, task);
	await task;
}

/**
 * Lightweight debounced check (`<= 1` filesystem stat pass per `1,000 ms`) so
 * direct API reads (`/api/probes*`, `/api/pipelines*`, `/api/health`) reflect
 * hot-reloaded definitions even when no browser tab is polling `/api/pulse`.
 */
export async function ensureFreshApiDefinitions(
	ctx: ApiContext,
	options?: { force?: boolean; nowMs?: number },
): Promise<void> {
	const nowMs = options?.nowMs ?? Date.now();
	const pulseState = pulseMemo.get(ctx);
	const memo = standaloneFsMemo.get(ctx);
	const lastChecked = Math.max(
		pulseState?.lastFsCheckMs ?? 0,
		memo?.lastCheckMs ?? 0,
	);
	if (
		!options?.force &&
		lastChecked > 0 &&
		nowMs - lastChecked < DEFINITIONS_FS_CHECK_INTERVAL_MS
	) {
		return;
	}
	const currentStamp = await computeDefinitionsFsStamp(ctx);
	const prevStamp = memo?.stamp ?? pulseState?.definitionsFsStamp;
	if (prevStamp !== undefined && currentStamp !== prevStamp) {
		await refreshDefinitionsOnDiskChange(ctx);
		const postReloadStamp = await computeDefinitionsFsStamp(ctx);
		standaloneFsMemo.set(ctx, { stamp: postReloadStamp, lastCheckMs: nowMs });
		if (pulseState) {
			pulseState.definitionsFsStamp = postReloadStamp;
			pulseState.lastFsCheckMs = nowMs;
			// Force next /api/pulse read to emit updated definitionsMemDigest & ETag
			pulseMemo.delete(ctx);
		}
		return;
	}
	standaloneFsMemo.set(ctx, { stamp: currentStamp, lastCheckMs: nowMs });
}

/* ---------- Stateless Watermark Pulse (`GET /api/pulse`) ---------- */

interface PulseMemoState {
	dataVersion: number;
	definitionsFsStamp: string;
	timeBucket: number;
	hasActiveWork: boolean;
	lastFsCheckMs: number;
	snapshot: ApiPulseSnapshot;
	etag: string;
}

interface PulseSchemaCache {
	tables: Set<string>;
	hasPipelineRunIdCol: boolean;
	hasSuspendJsonCol: boolean;
}

const FULL_PLATFORM_PULSE_TABLES = [
	"runs",
	"steps",
	"attempts",
	"pipeline_runs",
	"pipeline_stage_results",
	"batch_jobs",
	"controller_lease",
	"orchestrator_jobs",
	"controller_events",
	"controller_incidents",
] as const;

const pulseSchemaMemo = new WeakMap<ApiContext["client"], PulseSchemaCache>();
const pulseMemo = new WeakMap<ApiContext, PulseMemoState>();
const pulseInFlight = new WeakMap<
	ApiContext,
	Promise<{ snapshot: ApiPulseSnapshot; etag: string }>
>();

function hasLiveControllerProcess(ctx: ApiContext): boolean {
	if (ctx.controller) return true;
	try {
		const paths = resolveControllerPaths({
			workspaceRoot: ctx.cwd ?? process.cwd(),
			dbUrl: ctx.dbUrl,
		});
		const info = readControllerInfo(paths.infoFile);
		if (info && isProcessAlive(info.pid)) {
			return true;
		}
	} catch {
		// Ignore filesystem inspection errors
	}
	return false;
}

export async function readApiPulse(
	ctx: ApiContext,
	options?: { nowMs?: number; forceFsCheck?: boolean },
): Promise<{ snapshot: ApiPulseSnapshot; etag: string }> {
	if (!options?.nowMs && !options?.forceFsCheck) {
		const existing = pulseInFlight.get(ctx);
		if (existing) return existing;
		const task = readApiPulseInternal(ctx, options).finally(() => {
			if (pulseInFlight.get(ctx) === task) {
				pulseInFlight.delete(ctx);
			}
		});
		pulseInFlight.set(ctx, task);
		return task;
	}
	return readApiPulseInternal(ctx, options);
}

async function resolvePulseSchema(
	client: ApiContext["client"],
): Promise<PulseSchemaCache> {
	const cachedSchema = pulseSchemaMemo.get(client);
	if (cachedSchema) return cachedSchema;

	const tablesRes = await client.execute(
		"SELECT name FROM sqlite_master WHERE type = 'table'",
	);
	const tables = new Set(tablesRes.rows.map((r) => String(r.name)));

	let hasPipelineRunIdCol = false;
	let hasSuspendJsonCol = false;
	if (tables.has("runs")) {
		const runsInfo = await client.execute("PRAGMA table_info(runs)");
		const runCols = new Set(runsInfo.rows.map((r) => String(r.name)));
		hasPipelineRunIdCol = runCols.has("pipeline_run_id");
		hasSuspendJsonCol = runCols.has("suspend_json");
	}

	const resolved: PulseSchemaCache = {
		tables,
		hasPipelineRunIdCol,
		hasSuspendJsonCol,
	};
	if (
		hasPipelineRunIdCol &&
		hasSuspendJsonCol &&
		FULL_PLATFORM_PULSE_TABLES.every((t) => tables.has(t))
	) {
		pulseSchemaMemo.set(client, resolved);
	}
	return resolved;
}

async function readApiPulseInternal(
	ctx: ApiContext,
	options?: { nowMs?: number; forceFsCheck?: boolean },
): Promise<{ snapshot: ApiPulseSnapshot; etag: string }> {
	const nowMs = options?.nowMs ?? Date.now();
	const timeBucket = Math.floor(nowMs / PULSE_WATCHDOG_BUCKET_MS);
	const dvRes = await ctx.client.execute("PRAGMA data_version");
	const dvRow = dvRes.rows[0] as unknown as Row | undefined;
	const dataVersion = Number(
		dvRow?.data_version ?? (dvRow ? Object.values(dvRow)[0] : 0) ?? 0,
	);

	const cached = pulseMemo.get(ctx);
	let definitionsFsStamp: string;
	let lastFsCheckMs: number;

	if (
		cached &&
		!options?.forceFsCheck &&
		nowMs - cached.lastFsCheckMs < DEFINITIONS_FS_CHECK_INTERVAL_MS
	) {
		definitionsFsStamp = cached.definitionsFsStamp;
		lastFsCheckMs = cached.lastFsCheckMs;
	} else {
		definitionsFsStamp = await computeDefinitionsFsStamp(ctx);
		lastFsCheckMs = nowMs;
		if (cached && definitionsFsStamp !== cached.definitionsFsStamp) {
			await refreshDefinitionsOnDiskChange(ctx);
			definitionsFsStamp = await computeDefinitionsFsStamp(ctx);
		}
		standaloneFsMemo.set(ctx, {
			stamp: definitionsFsStamp,
			lastCheckMs: nowMs,
		});
	}

	// Fast path: 0 table reads when SQLite data_version and definitions fs stamp are unchanged
	// AND either the workspace is idle or we are within the current 30,000 ms watchdog bucket.
	if (
		cached &&
		dataVersion === cached.dataVersion &&
		definitionsFsStamp === cached.definitionsFsStamp &&
		(!cached.hasActiveWork || timeBucket === cached.timeBucket)
	) {
		cached.lastFsCheckMs = lastFsCheckMs;
		return { snapshot: cached.snapshot, etag: cached.etag };
	}

	// Recompute path: inspect existing schema tables so older/minimal DBs degrade cleanly.
	const { tables, hasPipelineRunIdCol, hasSuspendJsonCol } =
		await resolvePulseSchema(ctx.client);

	const terminalBatchList = [...TERMINAL_BATCH_JOB_STATUSES];
	const terminalBatchPlaceholders = terminalBatchList.map(() => "?").join(", ");
	const activeRunPlaceholders = ACTIVE_RUN_STATUSES.map(() => "?").join(", ");
	const failedPipelinePlaceholders = FAILED_PIPELINE_STATUSES.map(
		() => "?",
	).join(", ");

	const runsPromise = tables.has("runs")
		? ctx.client.execute({
				sql: `SELECT
				        COUNT(*) AS total,
				        COALESCE(MAX(rowid), 0) AS max_rowid,
				        COALESCE(SUM(CASE WHEN status IN (${activeRunPlaceholders}) THEN 1 ELSE 0 END), 0) AS running_runs,
				        COALESCE(SUM(CASE WHEN status = ? THEN 1 ELSE 0 END), 0) AS done_runs,
				        COALESCE(SUM(CASE WHEN status = ? THEN 1 ELSE 0 END), 0) AS error_runs,
				        COALESCE(SUM(CASE WHEN status = ? THEN 1 ELSE 0 END), 0) AS aborted_runs,
				        COALESCE(SUM(CASE WHEN status = ? THEN 1 ELSE 0 END), 0) AS suspended_runs,
				        COALESCE(SUM(CASE WHEN status = ? AND ${hasPipelineRunIdCol ? "pipeline_run_id IS NULL" : "1=1"} THEN 1 ELSE 0 END), 0) AS standalone_suspended_runs,
				        COALESCE(MAX(started_at), '') AS max_started_at,
				        COALESCE(MAX(finished_at), '') AS max_finished_at
				      FROM runs`,
				args: [
					...ACTIVE_RUN_STATUSES,
					DONE_RUN_STATUS,
					ERROR_RUN_STATUS,
					ABORTED_RUN_STATUS,
					SUSPENDED_RUN_STATUS,
					SUSPENDED_RUN_STATUS,
				],
			})
		: Promise.resolve(null);

	const activeRunsSubquery = `SELECT run_id FROM runs WHERE status IN (${activeRunPlaceholders}, ?)`;
	const activeRunsArgs = [...ACTIVE_RUN_STATUSES, SUSPENDED_RUN_STATUS];

	const runChildrenSelects = [
		tables.has("steps")
			? "(SELECT COALESCE(MAX(rowid), 0) FROM steps) AS steps_max_rowid"
			: "0 AS steps_max_rowid",
		tables.has("steps") && tables.has("runs")
			? `(SELECT COUNT(*) || ':' || COALESCE(SUM(status = 'success'), 0) || ':' || COALESCE(SUM(status = 'error'), 0) || ':' || COALESCE(SUM(status = 'suspended'), 0) FROM steps WHERE run_id IN (${activeRunsSubquery})) AS active_steps_wm`
			: "'0' AS active_steps_wm",
		tables.has("attempts")
			? "(SELECT COALESCE(MAX(rowid), 0) FROM attempts) AS attempts_max_rowid"
			: "0 AS attempts_max_rowid",
		tables.has("attempts") && tables.has("runs")
			? `(SELECT COUNT(*) || ':' || COALESCE(SUM(status = 'ok'), 0) || ':' || COALESCE(SUM(status = 'error'), 0) || ':' || COALESCE(SUM(status = 'retried'), 0) FROM attempts WHERE run_id IN (${activeRunsSubquery})) AS active_attempts_wm`
			: "'0' AS active_attempts_wm",
		tables.has("checks")
			? "(SELECT COALESCE(MAX(rowid), 0) FROM checks) AS checks_wm"
			: "0 AS checks_wm",
		tables.has("metrics")
			? "(SELECT COALESCE(MAX(rowid), 0) FROM metrics) AS metrics_wm"
			: "0 AS metrics_wm",
		tables.has("run_events")
			? "(SELECT COALESCE(MAX(event_id), 0) FROM run_events) AS events_wm"
			: "0 AS events_wm",
		tables.has("run_notes")
			? "(SELECT COALESCE(MAX(rowid), 0) FROM run_notes) AS notes_wm"
			: "0 AS notes_wm",
		tables.has("acceptance")
			? `(SELECT COUNT(*) || ':' || COALESCE(MAX(rowid), 0) || ':' || COALESCE(MAX(accepted_at), '') FROM acceptance) AS acceptance_wm`
			: "'0' AS acceptance_wm",
	];
	const runChildrenArgs = [
		...(tables.has("steps") && tables.has("runs") ? activeRunsArgs : []),
		...(tables.has("attempts") && tables.has("runs") ? activeRunsArgs : []),
	];
	const runChildrenPromise = ctx.client.execute({
		sql: `SELECT ${runChildrenSelects.join(", ")}`,
		args: runChildrenArgs,
	});

	const pipelineRunsPromise = tables.has("pipeline_runs")
		? ctx.client.execute({
				sql: `SELECT
				        COUNT(*) AS total,
				        COALESCE(MAX(rowid), 0) AS max_rowid,
				        COALESCE(SUM(CASE WHEN status = ? THEN 1 ELSE 0 END), 0) AS running_pipelines,
				        COALESCE(SUM(CASE WHEN status = ? THEN 1 ELSE 0 END), 0) AS waiting_batch_pipelines,
				        COALESCE(SUM(CASE WHEN status = ? THEN 1 ELSE 0 END), 0) AS suspended_pipelines,
				        COALESCE(SUM(CASE WHEN status = ? THEN 1 ELSE 0 END), 0) AS done_pipelines,
				        COALESCE(SUM(CASE WHEN status IN (${failedPipelinePlaceholders}) THEN 1 ELSE 0 END), 0) AS failed_pipelines,
				        COALESCE(MAX(started_at), '') AS max_started_at,
				        COALESCE(MAX(finished_at), '') AS max_finished_at
				      FROM pipeline_runs`,
				args: [
					RUNNING_PIPELINE_STATUS,
					WAITING_BATCH_PIPELINE_STATUS,
					SUSPENDED_PIPELINE_STATUS,
					DONE_PIPELINE_STATUS,
					...FAILED_PIPELINE_STATUSES,
				],
			})
		: Promise.resolve(null);

	const pipelineStagesPromise = tables.has("pipeline_stage_results")
		? ctx.client.execute(
				`SELECT
				   COUNT(*) AS total,
				   COALESCE(MAX(rowid), 0) AS max_rowid,
				   COALESCE(SUM(status = 'done'), 0) AS done_cnt,
				   COALESCE(SUM(status = 'running'), 0) AS running_cnt,
				   COALESCE(SUM(status = 'waiting_batch'), 0) AS waiting_cnt,
				   COALESCE(SUM(status = 'suspended'), 0) AS suspended_cnt,
				   COALESCE(SUM(status = 'blocked'), 0) AS blocked_cnt,
				   COALESCE(SUM(status = 'skipped'), 0) AS skipped_cnt,
				   COALESCE(SUM(status = 'error'), 0) AS error_cnt,
				   COALESCE(MAX(started_at), '') AS max_started_at,
				   COALESCE(MAX(finished_at), '') AS max_finished_at
				 FROM pipeline_stage_results`,
			)
		: Promise.resolve(null);

	const batchJobsPromise = tables.has("batch_jobs")
		? ctx.client.execute({
				sql: `SELECT
				        COUNT(*) AS total,
				        COALESCE(MAX(rowid), 0) AS max_rowid,
				        COALESCE(SUM(CASE WHEN status NOT IN (${terminalBatchPlaceholders}) THEN 1 ELSE 0 END), 0) AS active_batches,
				        COALESCE(SUM(completed_requests), 0) AS completed_requests,
				        COALESCE(SUM(failed_requests), 0) AS failed_requests,
				        COALESCE(MAX(created_at), '') AS max_created_at,
				        COALESCE(MAX(submitted_at), '') AS max_submitted_at,
				        COALESCE(MAX(last_polled_at), '') AS max_polled_at,
				        COALESCE(MAX(completed_at), '') AS max_completed_at
				      FROM batch_jobs`,
				args: terminalBatchList,
			})
		: Promise.resolve(null);

	const notWaitingBatchClause = [
		hasSuspendJsonCol
			? `COALESCE(CASE WHEN json_valid(suspend_json) THEN json_extract(suspend_json, '$.reasonCode') END, '') NOT IN ('${WAITING_BATCH_STAGE_STATUS}', '${WAITING_BARRIER_STAGE_STATUS}')`
			: "1=1",
		tables.has("pipeline_stage_results")
			? `NOT EXISTS (SELECT 1 FROM pipeline_stage_results psr WHERE psr.run_id = runs.run_id AND psr.status IN ('${WAITING_BATCH_STAGE_STATUS}', '${WAITING_BARRIER_STAGE_STATUS}'))`
			: "1=1",
	].join(" AND ");

	const hitlRunsPromise = tables.has("runs")
		? ctx.client.execute({
				sql: `SELECT
				        COUNT(*) AS cnt,
				        COALESCE(MAX(rowid), 0) AS max_rowid,
				        COALESCE(MAX(started_at), '') AS max_started_at
				      FROM runs
				      WHERE status = ? AND ${notWaitingBatchClause}`,
				args: [SUSPENDED_RUN_STATUS],
			})
		: Promise.resolve(null);

	const hitlStagesPromise = tables.has("pipeline_stage_results")
		? ctx.client.execute({
				sql: `SELECT
				        COUNT(*) AS total_stage_susp,
				        COALESCE(SUM(CASE WHEN ${
									tables.has("runs")
										? "NOT EXISTS (SELECT 1 FROM runs r WHERE r.run_id = pipeline_stage_results.run_id AND r.status = ?)"
										: "1=1"
								} THEN 1 ELSE 0 END), 0) AS extra_stage_susp,
				        COALESCE(MAX(rowid), 0) AS max_rowid,
				        COALESCE(MAX(started_at), '') AS max_started_at
				      FROM pipeline_stage_results
				      WHERE status = ?`,
				args: tables.has("runs")
					? [SUSPENDED_RUN_STATUS, SUSPENDED_STAGE_STATUS]
					: [SUSPENDED_STAGE_STATUS],
			})
		: Promise.resolve(null);

	const reportSelects = [
		tables.has("stability_reports")
			? "(SELECT COALESCE(MAX(rowid), 0) FROM stability_reports) AS sr_wm"
			: "0 AS sr_wm",
		tables.has("golden_sets")
			? `(SELECT COUNT(*) || ':' || COALESCE(MAX(rowid), 0) || ':' || COALESCE(MAX(version), 0) || ':' || COALESCE(SUM(status = 'approved'), 0) || ':' || COALESCE(MAX(created_at), '') FROM golden_sets) AS gs_wm`
			: "'0' AS gs_wm",
		tables.has("golden_items")
			? "(SELECT COALESCE(MAX(rowid), 0) FROM golden_items) AS gi_wm"
			: "0 AS gi_wm",
		tables.has("verdicts")
			? "(SELECT COALESCE(MAX(rowid), 0) FROM verdicts) AS verdicts_wm"
			: "0 AS verdicts_wm",
		tables.has("acceptance")
			? `(SELECT COUNT(*) || ':' || COALESCE(MAX(rowid), 0) || ':' || COALESCE(MAX(accepted_at), '') FROM acceptance) AS acceptance_wm`
			: "'0' AS acceptance_wm",
	];
	const reportsPromise = ctx.client.execute(
		`SELECT ${reportSelects.join(", ")}`,
	);

	const definitionsDbPromise = tables.has("definitions")
		? ctx.client.execute(
				"SELECT COALESCE(MAX(rowid), 0) AS max_rowid FROM definitions",
			)
		: Promise.resolve(null);

	const controllerSelects = [
		tables.has("controller_lease")
			? `(SELECT COALESCE(MAX(epoch), 0) || ':' || COALESCE(MAX(code_generation), 0) || ':' || COALESCE(MAX(pid), 0) FROM controller_lease) AS lease_wm`
			: "'0' AS lease_wm",
		tables.has("controller_lease")
			? "(SELECT pid FROM controller_lease WHERE lease_key = 'singleton' LIMIT 1) AS lease_pid"
			: "0 AS lease_pid",
		tables.has("controller_lease")
			? "(SELECT expires_at FROM controller_lease WHERE lease_key = 'singleton' LIMIT 1) AS lease_expires_at"
			: "'' AS lease_expires_at",
		tables.has("orchestrator_jobs")
			? `(SELECT COUNT(*) || ':' || COALESCE(MAX(rowid), 0) || ':' || COALESCE(MAX(updated_at), '') || ':' || COALESCE(SUM(phase = 'running'), 0) || ':' || COALESCE(SUM(phase = 'crash_loop_backoff'), 0) || ':' || COALESCE(SUM(phase = 'waiting_batch'), 0) || ':' || COALESCE(SUM(phase = 'network_wait'), 0) FROM orchestrator_jobs) AS jobs_wm`
			: "'0' AS jobs_wm",
		tables.has("orchestrator_jobs")
			? "(SELECT COALESCE(SUM(phase NOT IN ('succeeded', 'failed', 'cancelled')), 0) FROM orchestrator_jobs) AS active_orch_jobs"
			: "0 AS active_orch_jobs",
		tables.has("controller_events")
			? "(SELECT COALESCE(MAX(event_id), 0) FROM controller_events) AS ctl_events_wm"
			: "0 AS ctl_events_wm",
		tables.has("controller_incidents")
			? `(SELECT COUNT(*) || ':' || COALESCE(SUM(status = 'active'), 0) || ':' || COALESCE(MAX(last_transition_at), '') FROM controller_incidents) AS incidents_wm`
			: "'0' AS incidents_wm",
	];
	const controllerPromise = ctx.client.execute(
		`SELECT ${controllerSelects.join(", ")}`,
	);

	const [
		runsRes,
		runChildrenRes,
		pipelineRunsRes,
		pipelineStagesRes,
		batchJobsRes,
		hitlRunsRes,
		hitlStagesRes,
		reportsRes,
		definitionsDbRes,
		controllerRes,
	] = await Promise.all([
		runsPromise,
		runChildrenPromise,
		pipelineRunsPromise,
		pipelineStagesPromise,
		batchJobsPromise,
		hitlRunsPromise,
		hitlStagesPromise,
		reportsPromise,
		definitionsDbPromise,
		controllerPromise,
	]);

	const runsRow = (runsRes?.rows[0] ?? {}) as unknown as Row;
	const rcRow = (runChildrenRes.rows[0] ?? {}) as unknown as Row;
	const prRow = (pipelineRunsRes?.rows[0] ?? {}) as unknown as Row;
	const psRow = (pipelineStagesRes?.rows[0] ?? {}) as unknown as Row;
	const bjRow = (batchJobsRes?.rows[0] ?? {}) as unknown as Row;
	const hrRow = (hitlRunsRes?.rows[0] ?? {}) as unknown as Row;
	const hsRow = (hitlStagesRes?.rows[0] ?? {}) as unknown as Row;
	const repRow = (reportsRes.rows[0] ?? {}) as unknown as Row;
	const defRow = (definitionsDbRes?.rows[0] ?? {}) as unknown as Row;
	const ctlRow = (controllerRes.rows[0] ?? {}) as unknown as Row;

	const totalRuns = Number(runsRow.total ?? 0);
	const runningRuns = Number(runsRow.running_runs ?? 0);
	const totalPipelines = Number(prRow.total ?? 0);
	const runningPipelines = Number(prRow.running_pipelines ?? 0);
	const waitingBatchPipelines = Number(prRow.waiting_batch_pipelines ?? 0);
	const totalBatches = Number(bjRow.total ?? 0);
	const activeBatches = Number(bjRow.active_batches ?? 0);
	const hitlRunsCnt = Number(hrRow.cnt ?? 0);
	const extraStageSuspCnt = Number(hsRow.extra_stage_susp ?? 0);
	const suspendedHitl = hitlRunsCnt + extraStageSuspCnt;

	const runsRaw = [
		totalRuns,
		runsRow.max_rowid ?? 0,
		runningRuns,
		runsRow.done_runs ?? 0,
		runsRow.error_runs ?? 0,
		runsRow.aborted_runs ?? 0,
		runsRow.suspended_runs ?? 0,
		runsRow.standalone_suspended_runs ?? 0,
		runsRow.max_started_at ?? "",
		runsRow.max_finished_at ?? "",
		rcRow.steps_max_rowid ?? 0,
		rcRow.active_steps_wm ?? "0",
		rcRow.attempts_max_rowid ?? 0,
		rcRow.active_attempts_wm ?? "0",
		rcRow.checks_wm ?? 0,
		rcRow.metrics_wm ?? 0,
		rcRow.events_wm ?? 0,
		rcRow.notes_wm ?? 0,
		rcRow.acceptance_wm ?? "0",
	].join("|");

	const pipelinesRaw = [
		totalPipelines,
		prRow.max_rowid ?? 0,
		runningPipelines,
		waitingBatchPipelines,
		prRow.suspended_pipelines ?? 0,
		prRow.done_pipelines ?? 0,
		prRow.failed_pipelines ?? 0,
		prRow.max_started_at ?? "",
		prRow.max_finished_at ?? "",
		psRow.total ?? 0,
		psRow.max_rowid ?? 0,
		psRow.done_cnt ?? 0,
		psRow.running_cnt ?? 0,
		psRow.waiting_cnt ?? 0,
		psRow.suspended_cnt ?? 0,
		psRow.blocked_cnt ?? 0,
		psRow.skipped_cnt ?? 0,
		psRow.error_cnt ?? 0,
		psRow.max_started_at ?? "",
		psRow.max_finished_at ?? "",
	].join("|");

	const batchesRaw = [
		totalBatches,
		bjRow.max_rowid ?? 0,
		activeBatches,
		bjRow.completed_requests ?? 0,
		bjRow.failed_requests ?? 0,
		bjRow.max_created_at ?? "",
		bjRow.max_submitted_at ?? "",
		bjRow.max_polled_at ?? "",
		bjRow.max_completed_at ?? "",
	].join("|");

	const hitlRaw = [
		suspendedHitl,
		hitlRunsCnt,
		hrRow.max_rowid ?? 0,
		hrRow.max_started_at ?? "",
		hsRow.total_stage_susp ?? 0,
		extraStageSuspCnt,
		hsRow.max_rowid ?? 0,
		hsRow.max_started_at ?? "",
	].join("|");

	const reportsRaw = [
		repRow.sr_wm ?? "0",
		repRow.gs_wm ?? "0",
		repRow.gi_wm ?? "0",
		repRow.verdicts_wm ?? "0",
		repRow.acceptance_wm ?? "0",
	].join("|");

	const loadedProbeSummary = [...ctx.probes.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([id, entry]) => `${id}@${entry.definition.sourceHash ?? ""}`)
		.join(",");
	const loadedPipelineSummary = [...(ctx.pipelines?.entries() ?? [])]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(
			([id, entry]) =>
				`${id}@${entry.definition.version ?? ""}:${entry.definition.sourceHash ?? ""}`,
		)
		.join(",");
	const definitionsMemDigest = shortDigest(
		[
			loadedProbeSummary,
			ctx.probeErrors.map((e) => `${e.dir}:${e.error}`).join(";"),
			loadedPipelineSummary,
			(ctx.pipelineErrors ?? []).map((e) => `${e.dir}:${e.error}`).join(";"),
		].join("||"),
	);
	const dbDefinitionsMaxRowid = Number(defRow.max_rowid ?? 0);
	const definitionsStamp = `${definitionsFsStamp}:${dbDefinitionsMaxRowid}:${definitionsMemDigest}`;

	const controllerRaw = [
		ctlRow.lease_wm ?? "0",
		ctlRow.jobs_wm ?? "0",
		ctlRow.ctl_events_wm ?? 0,
	].join("|");

	const activeOrchJobs = Number(ctlRow.active_orch_jobs ?? 0);
	const leasePid = Number(ctlRow.lease_pid ?? 0);
	const leaseExpMs = ctlRow.lease_expires_at
		? Date.parse(String(ctlRow.lease_expires_at))
		: Number.NaN;
	const isLeaseAlive =
		leasePid > 0 &&
		isProcessAlive(leasePid) &&
		Number.isFinite(leaseExpMs) &&
		leaseExpMs >= nowMs;
	const isControllerLikelyAlive = hasLiveControllerProcess(ctx) || isLeaseAlive;

	const watchdog = await evaluateControllerWatchdog(ctx.client, {
		nowMs,
		controllerRunning: isControllerLikelyAlive,
		maxConcurrentBatches: ctx.config?.batch?.maxConcurrentBatches,
		persist: false,
	}).catch(() => ({
		healthState: (isControllerLikelyAlive
			? "healthy"
			: "stopped") as NonNullable<
			ApiPulseSnapshot["active"]["controllerHealth"]
		>,
		ok: isControllerLikelyAlive,
		alerts: [],
		newlyActivated: [],
		newlyResolvedKeys: [],
	}));

	const criticalAlerts = watchdog.alerts.filter(
		(a) => a.severity === "critical",
	).length;
	const warningAlerts = watchdog.alerts.filter(
		(a) => a.severity === "warning",
	).length;
	const incidentsRaw = [
		watchdog.healthState,
		ctlRow.incidents_wm ?? "0",
		...watchdog.alerts.map((a) => `${a.incidentKey}:${a.code}:${a.severity}`),
	].join("|");

	const stamps: ApiPulseSnapshot["stamps"] = {
		runs: `${totalRuns}:${runningRuns}:${shortDigest(runsRaw)}`,
		pipelines: `${totalPipelines}:${runningPipelines}:${waitingBatchPipelines}:${shortDigest(pipelinesRaw)}`,
		batches: `${totalBatches}:${activeBatches}:${shortDigest(batchesRaw)}`,
		hitl: `${suspendedHitl}:${shortDigest(hitlRaw)}`,
		reports: shortDigest(reportsRaw),
		definitions: shortDigest(definitionsStamp),
		controller: shortDigest(controllerRaw),
		incidents: shortDigest(incidentsRaw),
	};

	const active: ApiPulseSnapshot["active"] = {
		runningRuns,
		runningPipelines,
		waitingBatchPipelines,
		activeBatches,
		suspendedHitl,
		criticalAlerts,
		warningAlerts,
		controllerHealth: watchdog.healthState,
	};

	const snapshot: ApiPulseSnapshot = {
		ok: true,
		dataVersion,
		stamps,
		active,
		serverTime: new Date(nowMs).toISOString(),
	};

	const etag = `W/"pulse-${shortDigest(
		JSON.stringify([dataVersion, stamps, active]),
	)}"`;

	const hasActiveWork =
		runningRuns > 0 ||
		runningPipelines > 0 ||
		waitingBatchPipelines > 0 ||
		activeBatches > 0 ||
		activeOrchJobs > 0 ||
		watchdog.alerts.length > 0;

	pulseMemo.set(ctx, {
		dataVersion,
		definitionsFsStamp,
		timeBucket,
		hasActiveWork,
		lastFsCheckMs,
		snapshot,
		etag,
	});

	return { snapshot, etag };
}

/* ---------- Shared Background Batch Poller ---------- */

export function startBackgroundBatchPoller(
	ctx: ApiContext,
	options?: {
		label?: string;
		pollIntervalMs?: number;
		initialDelayMs?: number;
	},
): { stop: () => void } {
	const pollIntervalMs = Math.max(
		2_000,
		Number(
			options?.pollIntervalMs ?? ctx.config?.batch?.pollIntervalMs ?? 20_000,
		),
	);
	const initialDelayMs = Math.max(
		50,
		Number(options?.initialDelayMs ?? Math.min(1_500, pollIntervalMs)),
	);
	const logLabel = options?.label ?? "[api]";
	let batchSyncInFlight = false;
	let stopped = false;

	const runTick = () => {
		if (stopped || batchSyncInFlight) return;
		batchSyncInFlight = true;
		void (async () => {
			try {
				if (hasLiveControllerProcess(ctx)) {
					return;
				}
				if (!(await hasPendingBatchSyncWork(ctx.client, ctx.config?.batch))) {
					return;
				}
				await syncBatchesViaApi(ctx, { resumeWaitingPipelines: true });
			} catch (err) {
				if (!stopped) {
					console.error(
						`${logLabel} background batch sync error:`,
						err instanceof Error ? err.message : String(err),
					);
				}
			} finally {
				batchSyncInFlight = false;
			}
		})();
	};

	const bootTimer = setTimeout(runTick, initialDelayMs);
	bootTimer.unref?.();
	const timer = setInterval(runTick, pollIntervalMs);
	timer.unref?.();

	return {
		stop: () => {
			stopped = true;
			clearTimeout(bootTimer);
			clearInterval(timer);
		},
	};
}
