/**
 * One-shot prune of SETTLED VoltAgent checkpoint rows + orphaned store payloads.
 *
 * Owner decision @96 (25.11.2026): «Prune settled + VACUUM». Legacy full-format
 * rows of settled runs dominate voltagent_memory_workflow_states (~18.4 GB of
 * ~22.8 GB); checkpoint dedup (src/checkpoint-dedup.ts) already keeps NEW rows
 * at ~10 KB. Resume of settled runs is explicitly NOT needed (owner confirmed),
 * so — unlike the conservative 7-day retention in src/checkpoint-retention.ts
 * (`aqven db prune-checkpoints`) — this script deletes EVERY settled row by
 * default (--keep-days 0), including resume-lineage members.
 *
 * Safety contract:
 * - Classification is journal-authoritative: runs.workflow_execution_id = ws.id
 *   (unique index, bound at first checkpoint write — src/workflow-memory.ts).
 *   Terminal statuses are derived from RUN_STATUSES (@aqven/db): everything
 *   except running/evaluating. Rows with NO journal run (unlinked) are unknown
 *   and NEVER deleted; running/evaluating rows are NEVER deleted.
 * - Batched write transactions, byte-budgeted; PRAGMA wal_checkpoint(TRUNCATE)
 *   after every batch so the WAL cannot grow to the size of the deleted data
 *   (the live disk has little headroom).
 * - Orphan cleanup of voltagent_checkpoint_payloads runs ONLY after a COMPLETE
 *   reference scan of every remaining ws row (all payload columns, recursive
 *   {$cp:2,t:"s"} token walk). If any remaining column is not valid JSON the
 *   reference set cannot be proven complete and the orphan phase is SKIPPED
 *   (guard) — payloads are kept.
 * - Dry-run is the DEFAULT; writes require --apply. Dry-run opens through
 *   createPlatformReadDb (native mode=ro + PRAGMA query_only), so ANY
 *   accidental write fails loudly instead of touching the database. --vacuum (requires --apply) runs a disk-space preflight and
 *   then VACUUM to actually shrink the file (DELETE alone frees pages inside
 *   the file, it does not shrink it).
 *
 * Usage:
 *   npx tsx packages/runtime/scripts/prune-checkpoints.ts --db .aqven/platform.db
 *   npx tsx packages/runtime/scripts/prune-checkpoints.ts --db .aqven/platform.db \
 *       --apply [--keep-days N] [--vacuum] [--batch-rows N] [--batch-mb N]
 * stdout: final JSON report. stderr: progress + human summary.
 */
import { statSync, statfsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
	RUN_STATUSES,
	createPlatformJournalWriteDb,
	createPlatformReadDb,
} from "@aqven/db";
import type { Client } from "@libsql/client";

// Adapter-pinned table contract (node_modules/@voltagent/libsql/dist/index.mjs
// and src/checkpoint-dedup.ts); duplicated here so this script stays importable
// from scratch clones without relative runtime-module imports.
const WORKFLOW_STATES_TABLE = "voltagent_memory_workflow_states";
const CHECKPOINT_PAYLOADS_TABLE = "voltagent_checkpoint_payloads";
// libsql's transaction() detaches the connection (sqlite3.js: this.#db = null,
// next execute lazily reconnects), so TEMP tables do NOT survive batch
// transactions. The remaining-row anti-join uses chunked NOT IN parameter
// lists instead (SQLite variable limit is 32766 on modern builds; 900 is safe
// everywhere and unbounded in total).
const NOT_IN_CHUNK = 900;

const ACTIVE_RUN_STATUSES = new Set(["running", "evaluating", "suspended"]);
const TERMINAL_RUN_STATUSES = RUN_STATUSES.filter(
	(status) => !ACTIVE_RUN_STATUSES.has(status),
);
const TERMINAL_PLACEHOLDERS = TERMINAL_RUN_STATUSES.map(() => "?").join(", ");

// Columns that can carry {$cp:2} tokens (src/checkpoint-dedup.ts compaction).
const REFERENCE_COLUMNS = [
	"input",
	"context",
	"workflow_state",
	"suspension",
	"events",
	"output",
	"cancellation",
	"metadata",
] as const;

const WORKFLOW_STATE_COLUMNS = [
	"id",
	"workflow_id",
	"workflow_name",
	"status",
	"input",
	"context",
	"workflow_state",
	"suspension",
	"events",
	"output",
	"cancellation",
	"user_id",
	"conversation_id",
	"metadata",
	"created_at",
	"updated_at",
] as const;

const PAYLOAD_BYTES_SQL = WORKFLOW_STATE_COLUMNS.map(
	(column) => `COALESCE(LENGTH(CAST(ws.${column} AS BLOB)), 0)`,
).join(" + ");

export const DEFAULT_BATCH_ROWS = 500;
export const DEFAULT_BATCH_BYTES = 256 * 1024 * 1024;
const GIB = 1024 * 1024 * 1024;

export type PruneProtectedReason = "non_terminal" | "recent" | "unlinked";

export interface PruneSettledReport {
	dryRun: boolean;
	keepDays: number;
	cutoff: string;
	tablePresent: boolean;
	total: number;
	candidates: number;
	deleted: number;
	/** Exact UTF-8 payload-byte sum of candidate rows; NOT a file-shrink promise. */
	estimatedBytes: number;
	protected: Record<PruneProtectedReason, number>;
	batches: number;
	payloads: {
		tablePresent: boolean;
		total: number;
		totalBytes: number;
		/** Store hashes referenced by at least one remaining ws row. */
		referenced: number;
		/** null when the reference scan was incomplete (guard skipped cleanup). */
		orphanCandidates: number | null;
		orphanBytes: number | null;
		orphanDeleted: number;
		skippedReason: string | null;
	};
}

export interface PruneSettledOptions {
	/** 0 (default, owner mandate) = every settled row; N = keep last N days. */
	keepDays?: number;
	/** Default TRUE — writes are opt-in. */
	dryRun?: boolean;
	now?: Date;
	batchRows?: number;
	batchBytes?: number;
	onProgress?: (message: string) => void;
}

function assertKeepDays(value: number): number {
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new Error("keepDays must be a non-negative integer number of days");
	}
	return value;
}

function assertPositiveInt(value: number, name: string): number {
	if (!Number.isSafeInteger(value) || value < 1) {
		throw new Error(`${name} must be a positive integer`);
	}
	return value;
}

async function tableExists(client: Client, table: string): Promise<boolean> {
	const result = await client.execute({
		sql: "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?",
		args: [table],
	});
	return result.rows.length === 1;
}

interface RunClassificationMeta {
	runId: string;
	workflowExecutionId: string | null;
	nonTerminal: boolean;
	startedAt: string;
	finishedAt: string;
}

interface WsMetaRow {
	id: string;
	baseId: string;
	replayedFrom: string | null;
	updatedAt: string;
	bytes: number;
}

const TERMINAL_RUN_SET = new Set<string>(TERMINAL_RUN_STATUSES);

function baseExecutionId(wsId: string): string {
	const idx = wsId.indexOf("::");
	return idx > 0 ? wsId.slice(0, idx) : wsId;
}

async function classifyWorkflowStates(
	client: Client,
	cutoff: string,
): Promise<
	Array<{
		id: string;
		bytes: number;
		reason: "eligible" | PruneProtectedReason;
	}>
> {
	const activePipelineIds = new Set<string>();
	if (await tableExists(client, "pipeline_runs")) {
		const prRows = await client.execute(
			"SELECT pipeline_run_id FROM pipeline_runs WHERE status IN ('running', 'suspended', 'waiting_batch')",
		);
		for (const r of prRows.rows) {
			activePipelineIds.add(String(r.pipeline_run_id));
		}
	}

	const runRows = await client.execute(
		"SELECT run_id, workflow_execution_id, status, pipeline_run_id, started_at, finished_at FROM runs",
	);
	const ownerByExecKey = new Map<string, RunClassificationMeta>();
	for (const r of runRows.rows) {
		const runId = String(r.run_id);
		const wfExecId =
			r.workflow_execution_id === null || r.workflow_execution_id === undefined
				? null
				: String(r.workflow_execution_id);
		const status = String(r.status);
		const pipelineRunId =
			r.pipeline_run_id === null || r.pipeline_run_id === undefined
				? null
				: String(r.pipeline_run_id);
		const nonTerminal =
			!TERMINAL_RUN_SET.has(status) ||
			(pipelineRunId !== null && activePipelineIds.has(pipelineRunId));
		const meta: RunClassificationMeta = {
			runId,
			workflowExecutionId: wfExecId,
			nonTerminal,
			startedAt: r.started_at ? String(r.started_at) : "",
			finishedAt: r.finished_at ? String(r.finished_at) : "",
		};
		ownerByExecKey.set(runId, meta);
		if (wfExecId) {
			ownerByExecKey.set(wfExecId, meta);
		}
	}

	const wsQuery = await client.execute(`
		SELECT ws.id,
		       COALESCE(ws.updated_at, '') AS updated_at,
		       CASE
		         WHEN ws.metadata IS NOT NULL AND json_valid(ws.metadata) = 1
		         THEN json_extract(ws.metadata, '$.replayedFromExecutionId')
		         ELSE NULL
		       END AS replayed_from,
		       ${PAYLOAD_BYTES_SQL} AS payload_bytes
		FROM ${WORKFLOW_STATES_TABLE} ws
	`);

	const wsList: WsMetaRow[] = [];
	const wsById = new Map<string, WsMetaRow>();
	const childrenByReplayParent = new Map<string, string[]>();
	for (const row of wsQuery.rows) {
		const id = String(row.id);
		const replayedFrom =
			typeof row.replayed_from === "string" && row.replayed_from.length > 0
				? row.replayed_from
				: null;
		const item: WsMetaRow = {
			id,
			baseId: baseExecutionId(id),
			replayedFrom,
			updatedAt: String(row.updated_at ?? ""),
			bytes: Number(row.payload_bytes ?? 0),
		};
		wsList.push(item);
		wsById.set(id, item);
		if (replayedFrom) {
			const arr = childrenByReplayParent.get(replayedFrom) ?? [];
			arr.push(id);
			childrenByReplayParent.set(replayedFrom, arr);
		}
	}

	// Propagate run ownership both backward (tip -> replayedFrom ancestors)
	// and forward (root -> replay descendants) in O(N).
	const queue: string[] = [];
	for (const ws of wsList) {
		const direct = ownerByExecKey.get(ws.id) ?? ownerByExecKey.get(ws.baseId);
		if (direct) {
			ownerByExecKey.set(ws.id, direct);
			queue.push(ws.id);
		}
	}
	while (queue.length > 0) {
		const curId = queue.pop() as string;
		const owner = ownerByExecKey.get(curId);
		if (!owner) continue;
		const curWs = wsById.get(curId);
		if (curWs?.replayedFrom && !ownerByExecKey.has(curWs.replayedFrom)) {
			ownerByExecKey.set(curWs.replayedFrom, owner);
			queue.push(curWs.replayedFrom);
		}
		for (const childId of childrenByReplayParent.get(curId) ?? []) {
			if (!ownerByExecKey.has(childId)) {
				ownerByExecKey.set(childId, owner);
				queue.push(childId);
			}
		}
	}

	return wsList.map((ws) => {
		const owner = ownerByExecKey.get(ws.id) ?? ownerByExecKey.get(ws.baseId);
		if (!owner) {
			return { id: ws.id, bytes: ws.bytes, reason: "unlinked" };
		}
		if (owner.nonTerminal) {
			return { id: ws.id, bytes: ws.bytes, reason: "non_terminal" };
		}
		const latestTs = [owner.finishedAt, ws.updatedAt, owner.startedAt].reduce(
			(max, cur) => (cur > max ? cur : max),
			"",
		);
		if (latestTs >= cutoff) {
			return { id: ws.id, bytes: ws.bytes, reason: "recent" };
		}
		return { id: ws.id, bytes: ws.bytes, reason: "eligible" };
	});
}

interface EligibleRow {
	id: string;
	bytes: number;
}

function emptyPayloads(): PruneSettledReport["payloads"] {
	return {
		tablePresent: false,
		total: 0,
		totalBytes: 0,
		referenced: 0,
		orphanCandidates: null,
		orphanBytes: null,
		orphanDeleted: 0,
		skippedReason: null,
	};
}

/** Recursive {$cp:2,t:"s",h} token walk — store references only (t:"j" is journal). */
function collectTokenHashes(value: unknown, out: Set<string>): void {
	if (Array.isArray(value)) {
		for (const entry of value) collectTokenHashes(entry, out);
		return;
	}
	if (value === null || typeof value !== "object") return;
	const record = value as Record<string, unknown>;
	if (record.$cp === 2 && record.t === "s" && typeof record.h === "string") {
		out.add(record.h);
		return;
	}
	for (const entry of Object.values(record)) collectTokenHashes(entry, out);
}

/**
 * Scan EVERY remaining ws row (NOT IN anti-join against the eligible ids; in
 * apply mode those rows are already deleted). One row per query: legacy rows
 * can be hundreds of MB, so the scan must never materialize a page of them.
 * A JSON parse failure aborts the scan with a reason — the caller must then
 * keep ALL payloads (the reference set would be unproven).
 */
async function collectStoreReferences(
	client: Client,
	eligibleIds: string[],
	onProgress?: (message: string) => void,
): Promise<{ hashes: Set<string>; skippedReason: string | null }> {
	const hashes = new Set<string>();
	const columns = REFERENCE_COLUMNS.map((c) => `ws.${c}`).join(", ");
	const antiJoin: string[] = [];
	const antiJoinArgs: string[] = [];
	for (let start = 0; start < eligibleIds.length; start += NOT_IN_CHUNK) {
		const chunk = eligibleIds.slice(start, start + NOT_IN_CHUNK);
		antiJoin.push(`ws.id NOT IN (${chunk.map(() => "?").join(", ")})`);
		antiJoinArgs.push(...chunk);
	}
	const where = [...antiJoin, "ws.id > ?"].join(" AND ");
	let lastId = "";
	let scanned = 0;
	for (;;) {
		const page = await client.execute({
			sql: `SELECT ws.id, ${columns}
				FROM ${WORKFLOW_STATES_TABLE} ws
				WHERE ${where}
				ORDER BY ws.id LIMIT 1`,
			args: [...antiJoinArgs, lastId],
		});
		if (page.rows.length === 0) break;
		const row = page.rows[0];
		lastId = String(row.id);
		for (const column of REFERENCE_COLUMNS) {
			const text = row[column];
			if (text === null || text === undefined) continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(String(text));
			} catch {
				return {
					hashes,
					skippedReason: `remaining row ${lastId} column ${column} is not valid JSON; reference set unproven`,
				};
			}
			collectTokenHashes(parsed, hashes);
		}
		scanned += 1;
		if (scanned % 100 === 0) onProgress?.(`reference scan: ${scanned} rows`);
	}
	onProgress?.(
		`reference scan complete: ${scanned} rows, ${hashes.size} store hashes`,
	);
	return { hashes, skippedReason: null };
}

async function checkpointWal(
	client: Client,
	onProgress?: (message: string) => void,
): Promise<void> {
	// libsql lazily reconnects after transaction(), dropping per-connection
	// PRAGMAs — re-arm busy_timeout on whatever connection is current.
	await client.execute("PRAGMA busy_timeout = 30000");
	const result = await client.execute("PRAGMA wal_checkpoint(TRUNCATE)");
	const row = result.rows[0];
	if (row && Number(row.busy) !== 0) {
		onProgress?.(
			"WARNING: wal_checkpoint busy (active readers?) — WAL may grow; stop API readers before prune",
		);
	}
}

async function deleteInBatches(
	client: Client,
	table: string,
	keyColumn: string,
	keys: string[],
	batchRows: number,
	label: string,
	onProgress?: (message: string) => void,
): Promise<{ deleted: number; batches: number }> {
	let deleted = 0;
	let batches = 0;
	for (let start = 0; start < keys.length; start += batchRows) {
		const batch = keys.slice(start, start + batchRows);
		const placeholders = batch.map(() => "?").join(", ");
		const transaction = await client.transaction("write");
		try {
			const result = await transaction.execute({
				sql: `DELETE FROM ${table} WHERE ${keyColumn} IN (${placeholders})`,
				args: batch,
			});
			if (result.rowsAffected !== batch.length) {
				throw new Error(
					`${label} batch changed under us: planned ${batch.length}, deleted ${result.rowsAffected}; rolling back this batch`,
				);
			}
			await transaction.commit();
		} finally {
			transaction.close();
		}
		deleted += batch.length;
		batches += 1;
		await checkpointWal(client, onProgress);
		onProgress?.(
			`${label} batch ${batches}: ${deleted}/${keys.length} rows deleted`,
		);
	}
	return { deleted, batches };
}

/**
 * Prune settled checkpoint rows (+ orphaned store payloads). Dry-run by default.
 * The caller owns the client; for dry-run pass a mode=ro connection.
 */
export async function pruneSettledCheckpoints(
	client: Client,
	options: PruneSettledOptions = {},
): Promise<PruneSettledReport> {
	const keepDays = assertKeepDays(options.keepDays ?? 0);
	const dryRun = options.dryRun ?? true;
	const batchRows = assertPositiveInt(
		options.batchRows ?? DEFAULT_BATCH_ROWS,
		"batchRows",
	);
	const batchBytes = assertPositiveInt(
		options.batchBytes ?? DEFAULT_BATCH_BYTES,
		"batchBytes",
	);
	const now = options.now ?? new Date();
	const cutoff = new Date(
		now.getTime() - keepDays * 24 * 60 * 60 * 1000,
	).toISOString();
	const onProgress = options.onProgress;

	const report: PruneSettledReport = {
		dryRun,
		keepDays,
		cutoff,
		tablePresent: false,
		total: 0,
		candidates: 0,
		deleted: 0,
		estimatedBytes: 0,
		protected: { non_terminal: 0, recent: 0, unlinked: 0 },
		batches: 0,
		payloads: emptyPayloads(),
	};
	if (!(await tableExists(client, WORKFLOW_STATES_TABLE))) return report;
	report.tablePresent = true;

	const classifiedRows = await classifyWorkflowStates(client, cutoff);
	const eligible: EligibleRow[] = [];
	for (const row of classifiedRows) {
		report.total += 1;
		if (row.reason === "eligible") {
			report.candidates += 1;
			report.estimatedBytes += row.bytes;
			eligible.push({ id: row.id, bytes: row.bytes });
		} else {
			report.protected[row.reason] += 1;
		}
	}
	onProgress?.(
		`classified ${report.total} rows: eligible=${report.candidates} (~${(report.estimatedBytes / GIB).toFixed(2)} GB), protected=${JSON.stringify(report.protected)}`,
	);

	const eligibleIds = eligible.map((row) => row.id);

	if (!dryRun && eligible.length > 0) {
		// Byte-budgeted batches: a count-only batch of 300 MB legacy rows
		// would journal gigabytes into the WAL between checkpoints.
		let batch: string[] = [];
		let bytes = 0;
		const flush = async () => {
			if (batch.length === 0) return;
			const result = await deleteInBatches(
				client,
				WORKFLOW_STATES_TABLE,
				"id",
				batch,
				batch.length,
				"workflow_states",
				onProgress,
			);
			report.deleted += result.deleted;
			report.batches += result.batches;
			batch = [];
			bytes = 0;
		};
		for (const row of eligible) {
			batch.push(row.id);
			bytes += row.bytes;
			if (batch.length >= batchRows || bytes >= batchBytes) await flush();
		}
		await flush();
		if (report.deleted !== report.candidates) {
			throw new Error(
				`prune plan changed: planned ${report.candidates}, deleted ${report.deleted}`,
			);
		}
	}

	// ---- orphaned store payloads ----
	if (await tableExists(client, CHECKPOINT_PAYLOADS_TABLE)) {
		report.payloads.tablePresent = true;
		const payloadRows = await client.execute(
			`SELECT hash, LENGTH(CAST(payload AS BLOB)) AS bytes FROM ${CHECKPOINT_PAYLOADS_TABLE}`,
		);
		const payloads = payloadRows.rows.map((row) => ({
			hash: String(row.hash),
			bytes: Number(row.bytes),
		}));
		report.payloads.total = payloads.length;
		report.payloads.totalBytes = payloads.reduce((sum, p) => sum + p.bytes, 0);

		const refs = await collectStoreReferences(client, eligibleIds, onProgress);
		if (refs.skippedReason !== null) {
			report.payloads.skippedReason = refs.skippedReason;
			onProgress?.(`orphan cleanup SKIPPED: ${refs.skippedReason}`);
		} else {
			report.payloads.referenced = payloads.filter((p) =>
				refs.hashes.has(p.hash),
			).length;
			const orphans = payloads.filter((p) => !refs.hashes.has(p.hash));
			report.payloads.orphanCandidates = orphans.length;
			report.payloads.orphanBytes = orphans.reduce(
				(sum, p) => sum + p.bytes,
				0,
			);
			onProgress?.(
				`payloads: total=${payloads.length} (~${(report.payloads.totalBytes / GIB).toFixed(2)} GB), orphan candidates=${orphans.length} (~${((report.payloads.orphanBytes ?? 0) / GIB).toFixed(2)} GB)`,
			);
			if (!dryRun && orphans.length > 0) {
				const result = await deleteInBatches(
					client,
					CHECKPOINT_PAYLOADS_TABLE,
					"hash",
					orphans.map((p) => p.hash),
					batchRows,
					"checkpoint_payloads",
					onProgress,
				);
				report.payloads.orphanDeleted = result.deleted;
				report.batches += result.batches;
			}
		}
	}
	return report;
}

/**
 * VACUUM final-size estimate from LIVE pages: (page_count - freelist_count) *
 * page_size. A prune committed by an EARLIER run leaves its freed pages on the
 * freelist, so this run's deleted-byte sum is NOT a valid basis (it would
 * estimate the whole file and reject a perfectly safe VACUUM).
 */
export async function estimateVacuumFinalBytes(
	client: Client,
): Promise<number> {
	const pageSize = Number(
		(await client.execute("PRAGMA page_size")).rows[0]?.page_size ?? 4096,
	);
	const pageCount = Number(
		(await client.execute("PRAGMA page_count")).rows[0]?.page_count ?? 0,
	);
	const freelist = Number(
		(await client.execute("PRAGMA freelist_count")).rows[0]?.freelist_count ??
			0,
	);
	return Math.max(0, pageCount - freelist) * pageSize;
}

// ---------- CLI ----------

interface CliFlags {
	db: string;
	apply: boolean;
	keepDays: number;
	batchRows: number;
	batchMb: number;
	vacuum: boolean;
}

function parseFlags(argv: string[]): CliFlags {
	const flags: CliFlags = {
		db: "",
		apply: false,
		keepDays: 0,
		batchRows: DEFAULT_BATCH_ROWS,
		batchMb: DEFAULT_BATCH_BYTES / (1024 * 1024),
		vacuum: false,
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const next = (): string => {
			const value = argv[++i];
			if (value === undefined) throw new Error(`${arg} requires a value`);
			return value;
		};
		switch (arg) {
			case "--db":
				flags.db = next();
				break;
			case "--apply":
				flags.apply = true;
				break;
			case "--keep-days":
				flags.keepDays = assertKeepDays(Number(next()));
				break;
			case "--batch-rows":
				flags.batchRows = assertPositiveInt(Number(next()), "--batch-rows");
				break;
			case "--batch-mb":
				flags.batchMb = assertPositiveInt(Number(next()), "--batch-mb");
				break;
			case "--vacuum":
				flags.vacuum = true;
				break;
			default:
				throw new Error(`unknown flag: ${arg}`);
		}
	}
	if (!flags.db) throw new Error("--db <path|file:url> is required");
	if (flags.vacuum && !flags.apply) {
		throw new Error("--vacuum requires --apply (dry-run never writes)");
	}
	return flags;
}

function clientUrl(db: string): string {
	return db.startsWith("file:") ? db : `file:${path.resolve(db)}`;
}

function dbFilePath(db: string): string {
	const raw = db.startsWith("file:") ? db.slice("file:".length) : db;
	return path.resolve(raw.split("?")[0]);
}

function gib(bytes: number): string {
	return `${(bytes / GIB).toFixed(2)} GB`;
}

export async function main(argv: string[]): Promise<number> {
	let flags: CliFlags;
	try {
		flags = parseFlags(argv);
	} catch (error) {
		process.stderr.write(`${(error as Error).message}\n`);
		return 2;
	}
	const log = (message: string) => process.stderr.write(`[prune] ${message}\n`);
	const filePath = dbFilePath(flags.db);
	// Platform conventions (packages/db/src/journal-client.ts): dry-run opens
	// native mode=ro + query_only; apply uses the maintenance write path
	// (mode=rw, no DDL/migrations). Both re-arm busy_timeout on reconnect.
	const client = flags.apply
		? await createPlatformJournalWriteDb(clientUrl(flags.db))
		: await createPlatformReadDb(clientUrl(flags.db));
	try {
		if (flags.apply) {
			// WAL headroom preflight: batched deletes checkpoint after every
			// batch, but a full disk mid-prune is a stop-and-restore event.
			const dirStat = statfsSync(path.dirname(filePath));
			const free = dirStat.bavail * dirStat.bsize;
			const headroom = flags.batchMb * 1024 * 1024 * 2 + GIB;
			if (free < headroom) {
				throw new Error(
					`insufficient disk headroom for --apply: free ${gib(free)} < required ${gib(headroom)}`,
				);
			}
		}
		const report = await pruneSettledCheckpoints(client, {
			keepDays: flags.keepDays,
			dryRun: !flags.apply,
			batchRows: flags.batchRows,
			batchBytes: flags.batchMb * 1024 * 1024,
			onProgress: log,
		});
		log(
			`${report.dryRun ? "DRY-RUN" : "APPLIED"}: total=${report.total} candidates=${report.candidates} (~${gib(report.estimatedBytes)}) deleted=${report.deleted} protected=${JSON.stringify(report.protected)}`,
		);
		if (flags.vacuum) {
			const fileSize = statSync(filePath).size;
			const expectedFinal = await estimateVacuumFinalBytes(client);
			const dirStat = statfsSync(path.dirname(filePath));
			const free = dirStat.bavail * dirStat.bsize;
			// VACUUM rebuilds the DB through a transient copy + WAL; require
			// ~2x the expected final size plus margin before starting it.
			const need = expectedFinal * 2 + GIB;
			if (free < need) {
				throw new Error(
					`insufficient disk space for VACUUM: free ${gib(free)} < required ${gib(need)} (expected final ~${gib(expectedFinal)}); prune is committed, VACUUM skipped — free space and re-run --apply --vacuum`,
				);
			}
			log(
				`VACUUM starting (file ${gib(fileSize)}, expected final ~${gib(expectedFinal)}, free ${gib(free)})`,
			);
			await client.execute("PRAGMA wal_checkpoint(TRUNCATE)");
			const started = Date.now();
			await client.execute("VACUUM");
			log(
				`VACUUM done in ${((Date.now() - started) / 1000).toFixed(1)}s, file now ${gib(statSync(filePath).size)}`,
			);
		}
		process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
		return 0;
	} catch (error) {
		process.stderr.write(`[prune] ERROR: ${(error as Error).message}\n`);
		return 1;
	} finally {
		client.close();
	}
}

const invokedDirectly =
	process.argv[1] !== undefined &&
	import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
	main(process.argv.slice(2)).then(
		(code) => process.exit(code),
		(error) => {
			process.stderr.write(`[prune] FATAL: ${String(error)}\n`);
			process.exit(1);
		},
	);
}
