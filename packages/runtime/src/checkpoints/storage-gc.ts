/**
 * Unified Storage Garbage Collector (`runStorageGc`) shared by:
 * - Automatic Idle-GC inside `Orchestrator Controller` (`Reconciler` & pre-`idle_ttl` sweep)
 * - First-class CLI `aqven db gc [--keep-days N] [--done-keep-days N] [--dry-run] [--vacuum] [--json]`
 *
 * Reclaims space across 5 layers with zero loss of active/replayable state:
 * 1. Settled `voltagent_memory_workflow_states` (including `${runId}::stage::*` and
 *    multi-wave `replayedFromExecutionId` chains) + mark-and-sweep orphan cleanup
 *    of `voltagent_checkpoint_payloads`, with separate retention windows for
 *    `done` vs `error`/`aborted` runs and full protection of active/suspended/`waiting_batch`
 *    runs and unfinished `pipeline_runs`.
 * 2. Settled `batch_job_items` (`request_json = '{}'`, `response_json = NULL`) &
 *    `batch_sync_calls` on completed (`done`) `pipeline_runs`.
 * 3. Truncated `steps` markers (`{truncated:true,file:...}`): trims redundant >4 KB
 *    inline `head` previews while keeping valid JSON and external `.steps/` links.
 * 4. Legacy `embedding_cache` ASCII JSON vectors -> bit-exact `zstd(Float64)` BLOBs.
 * 5. Settled `.aqven/runs/<probe>/<runId>.steps/*.json` -> SHA-256-verified `.json.zst`.
 *
 * Supports cooperative `shouldAbort()` yielding between batches so background
 * controller GC immediately yields if a new Worker Pod spawns.
 */
import { createHash, randomUUID } from "node:crypto";
import {
	readFile,
	readdir,
	rename,
	stat,
	unlink,
	writeFile,
} from "node:fs/promises";
import path from "node:path";
import {
	constants as zlibConstants,
	zstdCompressSync,
	zstdDecompressSync,
} from "node:zlib";
import { RUN_STATUSES } from "@aqven/db";
import type { Client } from "@libsql/client";
import {
	decodeEmbeddingVectorCell,
	encodeEmbeddingVectorBlob,
} from "../embedding-cache";
import { isZstdFrame } from "../step-io-file";

const WORKFLOW_STATES_TABLE = "voltagent_memory_workflow_states";
const CHECKPOINT_PAYLOADS_TABLE = "voltagent_checkpoint_payloads";
const NOT_IN_CHUNK = 900;
const ACTIVE_RUN_STATUSES = new Set(["running", "evaluating", "suspended"]);
const TERMINAL_RUN_SET = new Set<string>(
	RUN_STATUSES.filter((status) => !ACTIVE_RUN_STATUSES.has(status)),
);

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
	(col) => `COALESCE(LENGTH(CAST(ws.${col} AS BLOB)), 0)`,
).join(" + ");

export const DEFAULT_GC_DONE_OLDER_THAN_DAYS = 1;
export const DEFAULT_GC_FAILED_OLDER_THAN_DAYS = 7;
export const DEFAULT_GC_HEAD_CAP_CHARS = 4096;
export const DEFAULT_GC_BATCH_ROWS = 400;
export const DEFAULT_GC_BATCH_BYTES = 128 * 1024 * 1024;

export interface StorageGcOptions {
	dryRun?: boolean;
	/** Retention window (days) for `done` runs & `done` `pipeline_runs` (default 1; 0 = immediate). */
	doneOlderThanDays?: number;
	/** Retention window (days) for `error` / `aborted` runs so recent failures stay replayable (default 7; 0 = immediate). */
	failedOlderThanDays?: number;
	/** Optional `.aqven/runs` directory to compress settled `*.steps/*.json` -> `.json.zst`. */
	runsDir?: string | null;
	headCapChars?: number;
	batchRows?: number;
	batchBytes?: number;
	now?: Date;
	/** Cooperative yield hook checked between batches (e.g. when a controller worker spawns). */
	shouldAbort?: () => boolean;
	/** Run `PRAGMA wal_checkpoint(TRUNCATE)` after write batches (default true). */
	truncateWal?: boolean;
}

export interface StorageGcReport {
	dryRun: boolean;
	abortedEarly: boolean;
	doneOlderThanDays: number;
	failedOlderThanDays: number;
	doneCutoff: string;
	failedCutoff: string;
	reclaimedBytesEstimate: number;
	checkpoints: {
		statesTotal: number;
		statesCandidates: number;
		statesDeleted: number;
		statesProtected: {
			nonTerminal: number;
			recent: number;
			unlinked: number;
		};
		payloadsTotal: number;
		payloadsOrphanCandidates: number | null;
		payloadsOrphanDeleted: number;
		payloadsBytesSaved: number;
		skippedReason: string | null;
	};
	settledBatches: {
		itemCandidates: number;
		itemsCompacted: number;
		syncCallCandidates: number;
		syncCallsDeleted: number;
		bytesSaved: number;
	};
	stepHeads: {
		candidates: number;
		updated: number;
		bytesSaved: number;
	};
	embeddingCache: {
		textCandidates: number;
		converted: number;
		bytesSaved: number;
	};
	stepFiles: {
		candidates: number;
		compressed: number;
		bytesSaved: number;
	};
}

function sha256Buffer(buf: Uint8Array): string {
	return createHash("sha256").update(buf).digest("hex");
}

function baseExecutionId(wsId: string): string {
	const idx = wsId.indexOf("::");
	return idx > 0 ? wsId.slice(0, idx) : wsId;
}

async function tableExists(client: Client, table: string): Promise<boolean> {
	const res = await client.execute({
		sql: "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?",
		args: [table],
	});
	return res.rows.length === 1;
}

async function maybeTruncateWal(
	client: Client,
	enabled: boolean,
): Promise<void> {
	if (!enabled) return;
	await client.execute("PRAGMA busy_timeout = 15000").catch(() => {});
	await client.execute("PRAGMA wal_checkpoint(PASSIVE)").catch(() => {});
}

function collectStoreTokenHashes(value: unknown, out: Set<string>): void {
	if (Array.isArray(value)) {
		for (const entry of value) collectStoreTokenHashes(entry, out);
		return;
	}
	if (value === null || typeof value !== "object") return;
	const rec = value as Record<string, unknown>;
	if (rec.$cp === 2 && rec.t === "s" && typeof rec.h === "string") {
		out.add(rec.h);
		return;
	}
	for (const entry of Object.values(rec)) collectStoreTokenHashes(entry, out);
}

async function collectRemainingStoreReferences(
	client: Client,
	excludedWsIds: readonly string[],
	shouldAbort?: () => boolean,
): Promise<{ hashes: Set<string>; skippedReason: string | null }> {
	const hashes = new Set<string>();
	const columns = REFERENCE_COLUMNS.map((c) => `ws.${c}`).join(", ");
	const antiJoin: string[] = [];
	const antiJoinArgs: string[] = [];
	for (let start = 0; start < excludedWsIds.length; start += NOT_IN_CHUNK) {
		const chunk = excludedWsIds.slice(start, start + NOT_IN_CHUNK);
		antiJoin.push(`ws.id NOT IN (${chunk.map(() => "?").join(", ")})`);
		antiJoinArgs.push(...chunk);
	}
	const where = [...antiJoin, "ws.id > ?"].join(" AND ");
	let lastId = "";
	for (;;) {
		if (shouldAbort?.()) {
			return { hashes, skippedReason: "aborted_by_active_work" };
		}
		const page = await client.execute({
			sql: `SELECT ws.id, ${columns}
			      FROM ${WORKFLOW_STATES_TABLE} ws
			      WHERE ${where}
			      ORDER BY ws.id LIMIT 1`,
			args: [...antiJoinArgs, lastId],
		});
		if (page.rows.length === 0) break;
		const row = page.rows[0];
		lastId = String(row?.id ?? "");
		for (const col of REFERENCE_COLUMNS) {
			const text = row?.[col];
			if (text === null || text === undefined) continue;
			try {
				const parsed = JSON.parse(String(text)) as unknown;
				collectStoreTokenHashes(parsed, hashes);
			} catch {
				return {
					hashes,
					skippedReason: `remaining row ${lastId} column ${col} is not valid JSON`,
				};
			}
		}
	}
	return { hashes, skippedReason: null };
}

function shrinkTruncatedMarkerJson(
	rawJson: string,
	headCapChars: number,
): string | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawJson);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return null;
	}
	const rec = parsed as Record<string, unknown>;
	if (
		rec.truncated !== true ||
		typeof rec.file !== "string" ||
		rec.file.length === 0 ||
		typeof rec.head !== "string" ||
		rec.head.length <= headCapChars
	) {
		return null;
	}
	return JSON.stringify({
		...rec,
		head: rec.head.slice(0, headCapChars),
	});
}

export async function runStorageGc(
	client: Client,
	options: StorageGcOptions = {},
): Promise<StorageGcReport> {
	const dryRun = options.dryRun ?? false;
	const doneOlderThanDays = Math.max(
		0,
		Math.trunc(options.doneOlderThanDays ?? DEFAULT_GC_DONE_OLDER_THAN_DAYS),
	);
	const failedOlderThanDays = Math.max(
		0,
		Math.trunc(
			options.failedOlderThanDays ?? DEFAULT_GC_FAILED_OLDER_THAN_DAYS,
		),
	);
	const headCapChars = Math.max(
		512,
		Math.trunc(options.headCapChars ?? DEFAULT_GC_HEAD_CAP_CHARS),
	);
	const batchRows = Math.max(
		1,
		Math.trunc(options.batchRows ?? DEFAULT_GC_BATCH_ROWS),
	);
	const batchBytes = Math.max(
		1,
		Math.trunc(options.batchBytes ?? DEFAULT_GC_BATCH_BYTES),
	);
	const truncateWal = options.truncateWal ?? true;
	const now = options.now ?? new Date();
	const nowMs = now.getTime();
	const doneCutoff = new Date(
		nowMs - doneOlderThanDays * 86_400_000,
	).toISOString();
	const failedCutoff = new Date(
		nowMs - failedOlderThanDays * 86_400_000,
	).toISOString();

	const report: StorageGcReport = {
		dryRun,
		abortedEarly: false,
		doneOlderThanDays,
		failedOlderThanDays,
		doneCutoff,
		failedCutoff,
		reclaimedBytesEstimate: 0,
		checkpoints: {
			statesTotal: 0,
			statesCandidates: 0,
			statesDeleted: 0,
			statesProtected: { nonTerminal: 0, recent: 0, unlinked: 0 },
			payloadsTotal: 0,
			payloadsOrphanCandidates: null,
			payloadsOrphanDeleted: 0,
			payloadsBytesSaved: 0,
			skippedReason: null,
		},
		settledBatches: {
			itemCandidates: 0,
			itemsCompacted: 0,
			syncCallCandidates: 0,
			syncCallsDeleted: 0,
			bytesSaved: 0,
		},
		stepHeads: {
			candidates: 0,
			updated: 0,
			bytesSaved: 0,
		},
		embeddingCache: {
			textCandidates: 0,
			converted: 0,
			bytesSaved: 0,
		},
		stepFiles: {
			candidates: 0,
			compressed: 0,
			bytesSaved: 0,
		},
	};

	const checkAbort = (): boolean => {
		if (options.shouldAbort?.()) {
			report.abortedEarly = true;
			return true;
		}
		return false;
	};

	const hasRuns = await tableExists(client, "runs");
	const hasPipelineRuns = await tableExists(client, "pipeline_runs");

	// Build active/terminal run index once
	const nonTerminalPipelineIds = new Set<string>();
	const pipelineStatusById = new Map<
		string,
		{ status: string; finishedAt: string }
	>();
	if (hasPipelineRuns) {
		const prRows = await client.execute(
			"SELECT pipeline_run_id, status, COALESCE(finished_at, started_at, '') AS ts FROM pipeline_runs",
		);
		for (const r of prRows.rows) {
			const prId = String(r.pipeline_run_id);
			const st = String(r.status);
			pipelineStatusById.set(prId, { status: st, finishedAt: String(r.ts) });
			if (st === "running" || st === "suspended" || st === "waiting_batch") {
				nonTerminalPipelineIds.add(prId);
			}
		}
	}

	interface RunOwnerMeta {
		runId: string;
		status: string;
		pipelineStatus: string | null;
		nonTerminal: boolean;
		startedAt: string;
		finishedAt: string;
	}

	const ownerByExecKey = new Map<string, RunOwnerMeta>();
	const protectedRunIds = new Set<string>();
	if (hasRuns) {
		const runRows = await client.execute(
			"SELECT run_id, workflow_execution_id, status, pipeline_run_id, COALESCE(started_at, '') AS started_at, COALESCE(finished_at, '') AS finished_at FROM runs",
		);
		for (const r of runRows.rows) {
			const runId = String(r.run_id);
			const wfId =
				r.workflow_execution_id != null
					? String(r.workflow_execution_id)
					: null;
			const status = String(r.status);
			const prId = r.pipeline_run_id != null ? String(r.pipeline_run_id) : null;
			const prMeta = prId ? pipelineStatusById.get(prId) : undefined;
			const nonTerminal =
				!TERMINAL_RUN_SET.has(status) ||
				(prId !== null && nonTerminalPipelineIds.has(prId));
			if (nonTerminal) protectedRunIds.add(runId);
			const meta: RunOwnerMeta = {
				runId,
				status,
				pipelineStatus: prMeta?.status ?? null,
				nonTerminal,
				startedAt: String(r.started_at ?? ""),
				finishedAt: String(r.finished_at ?? ""),
			};
			ownerByExecKey.set(runId, meta);
			if (wfId) ownerByExecKey.set(wfId, meta);
		}
	}

	// 1. Prune settled workflow_states + orphaned checkpoint_payloads
	if (
		!checkAbort() &&
		hasRuns &&
		(await tableExists(client, WORKFLOW_STATES_TABLE))
	) {
		const wsRes = await client.execute(`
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

		interface WsNode {
			id: string;
			baseId: string;
			replayedFrom: string | null;
			updatedAt: string;
			bytes: number;
		}
		const wsList: WsNode[] = [];
		const wsById = new Map<string, WsNode>();
		const childrenByParent = new Map<string, string[]>();
		for (const row of wsRes.rows) {
			const id = String(row.id);
			const replayedFrom =
				typeof row.replayed_from === "string" && row.replayed_from.length > 0
					? row.replayed_from
					: null;
			const node: WsNode = {
				id,
				baseId: baseExecutionId(id),
				replayedFrom,
				updatedAt: String(row.updated_at ?? ""),
				bytes: Number(row.payload_bytes ?? 0),
			};
			wsList.push(node);
			wsById.set(id, node);
			if (replayedFrom) {
				const list = childrenByParent.get(replayedFrom) ?? [];
				list.push(id);
				childrenByParent.set(replayedFrom, list);
			}
		}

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
			for (const childId of childrenByParent.get(curId) ?? []) {
				if (!ownerByExecKey.has(childId)) {
					ownerByExecKey.set(childId, owner);
					queue.push(childId);
				}
			}
		}

		const eligibleWs: Array<{ id: string; bytes: number }> = [];
		let wsBytesEligible = 0;
		for (const ws of wsList) {
			report.checkpoints.statesTotal += 1;
			const owner = ownerByExecKey.get(ws.id) ?? ownerByExecKey.get(ws.baseId);
			if (!owner) {
				report.checkpoints.statesProtected.unlinked += 1;
				continue;
			}
			if (owner.nonTerminal) {
				report.checkpoints.statesProtected.nonTerminal += 1;
				continue;
			}
			const isCleanDone =
				owner.status === "done" &&
				(owner.pipelineStatus === null || owner.pipelineStatus === "done");
			const effectiveCutoff = isCleanDone ? doneCutoff : failedCutoff;
			const latestTs = [owner.finishedAt, ws.updatedAt, owner.startedAt].reduce(
				(m, c) => (c > m ? c : m),
				"",
			);
			if (latestTs >= effectiveCutoff) {
				report.checkpoints.statesProtected.recent += 1;
				continue;
			}
			report.checkpoints.statesCandidates += 1;
			wsBytesEligible += ws.bytes;
			eligibleWs.push({ id: ws.id, bytes: ws.bytes });
		}

		if (!dryRun && eligibleWs.length > 0) {
			let chunkIds: string[] = [];
			let chunkBytes = 0;
			const flushWs = async () => {
				if (chunkIds.length === 0) return;
				const tx = await client.transaction("write");
				try {
					await tx.execute({
						sql: `DELETE FROM ${WORKFLOW_STATES_TABLE} WHERE id IN (${chunkIds.map(() => "?").join(",")})`,
						args: chunkIds,
					});
					await tx.commit();
				} finally {
					tx.close();
				}
				report.checkpoints.statesDeleted += chunkIds.length;
				chunkIds = [];
				chunkBytes = 0;
				await maybeTruncateWal(client, truncateWal);
			};
			for (const item of eligibleWs) {
				if (checkAbort()) break;
				chunkIds.push(item.id);
				chunkBytes += item.bytes;
				if (chunkIds.length >= batchRows || chunkBytes >= batchBytes) {
					await flushWs();
				}
			}
			if (!report.abortedEarly) {
				await flushWs();
				report.reclaimedBytesEstimate += wsBytesEligible;
			}
		} else if (dryRun) {
			report.reclaimedBytesEstimate += wsBytesEligible;
		}

		// Orphaned checkpoint_payloads mark-and-sweep
		if (
			!checkAbort() &&
			(await tableExists(client, CHECKPOINT_PAYLOADS_TABLE))
		) {
			const pRows = await client.execute(
				`SELECT hash, LENGTH(CAST(payload AS BLOB)) AS bytes FROM ${CHECKPOINT_PAYLOADS_TABLE}`,
			);
			const payloads = pRows.rows.map((r) => ({
				hash: String(r.hash),
				bytes: Number(r.bytes ?? 0),
			}));
			report.checkpoints.payloadsTotal = payloads.length;
			if (payloads.length > 0) {
				const excludedForDry = dryRun ? eligibleWs.map((e) => e.id) : [];
				const refs = await collectRemainingStoreReferences(
					client,
					excludedForDry,
					options.shouldAbort,
				);
				if (refs.skippedReason !== null) {
					report.checkpoints.skippedReason = refs.skippedReason;
					if (refs.skippedReason === "aborted_by_active_work") {
						report.abortedEarly = true;
					}
				} else {
					const orphans = payloads.filter((p) => !refs.hashes.has(p.hash));
					report.checkpoints.payloadsOrphanCandidates = orphans.length;
					const orphanBytes = orphans.reduce((s, p) => s + p.bytes, 0);
					if (dryRun) {
						report.checkpoints.payloadsBytesSaved = orphanBytes;
						report.reclaimedBytesEstimate += orphanBytes;
					} else if (orphans.length > 0) {
						let deletedBytes = 0;
						for (let start = 0; start < orphans.length; start += batchRows) {
							if (checkAbort()) break;
							const slice = orphans.slice(start, start + batchRows);
							const tx = await client.transaction("write");
							try {
								await tx.execute({
									sql: `DELETE FROM ${CHECKPOINT_PAYLOADS_TABLE} WHERE hash IN (${slice.map(() => "?").join(",")})`,
									args: slice.map((p) => p.hash),
								});
								await tx.commit();
							} finally {
								tx.close();
							}
							report.checkpoints.payloadsOrphanDeleted += slice.length;
							deletedBytes += slice.reduce((s, p) => s + p.bytes, 0);
							await maybeTruncateWal(client, truncateWal);
						}
						report.checkpoints.payloadsBytesSaved = deletedBytes;
						report.reclaimedBytesEstimate += deletedBytes;
					}
				}
			}
		}
	}

	// 2. Compact settled batch_job_items & batch_sync_calls on done pipeline_runs
	if (!checkAbort() && hasPipelineRuns) {
		if (await tableExists(client, "batch_job_items")) {
			const itemScan = await client.execute({
				sql: `SELECT bji.batch_job_id, bji.custom_id,
				             COALESCE(octet_length(bji.request_json), 0) + COALESCE(octet_length(bji.response_json), 0) AS bytes
				      FROM batch_job_items bji
				      JOIN pipeline_runs pr ON pr.pipeline_run_id = bji.pipeline_run_id
				      WHERE pr.status = 'done'
				        AND COALESCE(pr.finished_at, pr.started_at, '') < ?
				        AND bji.status = 'completed'
				        AND (octet_length(bji.request_json) > 2 OR bji.response_json IS NOT NULL)`,
				args: [doneCutoff],
			});
			report.settledBatches.itemCandidates = itemScan.rows.length;
			const estItemSaved = itemScan.rows.reduce(
				(s, r) => s + Math.max(0, Number(r.bytes ?? 0) - 2),
				0,
			);
			if (dryRun) {
				report.settledBatches.bytesSaved += estItemSaved;
				report.reclaimedBytesEstimate += estItemSaved;
			} else if (itemScan.rows.length > 0) {
				let saved = 0;
				for (let start = 0; start < itemScan.rows.length; start += batchRows) {
					if (checkAbort()) break;
					const slice = itemScan.rows.slice(start, start + batchRows);
					const tx = await client.transaction("write");
					try {
						for (const r of slice) {
							await tx.execute({
								sql: `UPDATE batch_job_items
								      SET request_json = '{}', response_json = NULL
								      WHERE batch_job_id = ? AND custom_id = ? AND status = 'completed'`,
								args: [String(r.batch_job_id), String(r.custom_id)],
							});
						}
						await tx.commit();
					} finally {
						tx.close();
					}
					report.settledBatches.itemsCompacted += slice.length;
					saved += slice.reduce(
						(s, r) => s + Math.max(0, Number(r.bytes ?? 0) - 2),
						0,
					);
					await maybeTruncateWal(client, truncateWal);
				}
				report.settledBatches.bytesSaved += saved;
				report.reclaimedBytesEstimate += saved;
			}
		}

		if (!checkAbort() && (await tableExists(client, "batch_sync_calls"))) {
			const syncScan = await client.execute({
				sql: `SELECT bsc.run_id, bsc.stage_id, bsc.call_hash,
				             COALESCE(octet_length(bsc.result_json), 0) AS bytes
				      FROM batch_sync_calls bsc
				      JOIN pipeline_runs pr ON pr.pipeline_run_id = bsc.pipeline_run_id
				      WHERE pr.status = 'done'
				        AND COALESCE(pr.finished_at, pr.started_at, '') < ?`,
				args: [doneCutoff],
			});
			report.settledBatches.syncCallCandidates = syncScan.rows.length;
			const estSyncSaved = syncScan.rows.reduce(
				(s, r) => s + Number(r.bytes ?? 0),
				0,
			);
			if (dryRun) {
				report.settledBatches.bytesSaved += estSyncSaved;
				report.reclaimedBytesEstimate += estSyncSaved;
			} else if (syncScan.rows.length > 0) {
				let saved = 0;
				for (let start = 0; start < syncScan.rows.length; start += batchRows) {
					if (checkAbort()) break;
					const slice = syncScan.rows.slice(start, start + batchRows);
					const tx = await client.transaction("write");
					try {
						for (const r of slice) {
							await tx.execute({
								sql: "DELETE FROM batch_sync_calls WHERE run_id = ? AND stage_id = ? AND call_hash = ?",
								args: [
									String(r.run_id),
									String(r.stage_id),
									String(r.call_hash),
								],
							});
						}
						await tx.commit();
					} finally {
						tx.close();
					}
					report.settledBatches.syncCallsDeleted += slice.length;
					saved += slice.reduce((s, r) => s + Number(r.bytes ?? 0), 0);
					await maybeTruncateWal(client, truncateWal);
				}
				report.settledBatches.bytesSaved += saved;
				report.reclaimedBytesEstimate += saved;
			}
		}
	}

	// 3. Trim oversized >4 KB truncated step marker heads
	if (!checkAbort() && (await tableExists(client, "steps"))) {
		const minOctets = headCapChars + 256;
		const stepScan = await client.execute({
			sql: `SELECT step_row_id,
			             CASE WHEN input_json IS NOT NULL
			                   AND octet_length(input_json) > ?
			                   AND json_valid(input_json) = 1
			                   AND json_extract(input_json, '$.truncated') = 1
			                   AND json_extract(input_json, '$.file') IS NOT NULL
			                   AND length(json_extract(input_json, '$.head')) > ?
			                  THEN octet_length(input_json) ELSE 0 END AS in_bytes,
			             CASE WHEN output_json IS NOT NULL
			                   AND octet_length(output_json) > ?
			                   AND json_valid(output_json) = 1
			                   AND json_extract(output_json, '$.truncated') = 1
			                   AND json_extract(output_json, '$.file') IS NOT NULL
			                   AND length(json_extract(output_json, '$.head')) > ?
			                  THEN octet_length(output_json) ELSE 0 END AS out_bytes
			      FROM steps
			      WHERE (input_json IS NOT NULL AND octet_length(input_json) > ?)
			         OR (output_json IS NOT NULL AND octet_length(output_json) > ?)`,
			args: [
				minOctets,
				headCapChars,
				minOctets,
				headCapChars,
				minOctets,
				minOctets,
			],
		});
		const candidateIds: string[] = [];
		let drySaved = 0;
		for (const r of stepScan.rows) {
			const inB = Number(r.in_bytes ?? 0);
			const outB = Number(r.out_bytes ?? 0);
			if (inB === 0 && outB === 0) continue;
			candidateIds.push(String(r.step_row_id));
			const cols = (inB > 0 ? 1 : 0) + (outB > 0 ? 1 : 0);
			drySaved += Math.max(0, inB + outB - cols * (headCapChars + 160));
		}
		report.stepHeads.candidates = candidateIds.length;
		if (dryRun) {
			report.stepHeads.bytesSaved = drySaved;
			report.reclaimedBytesEstimate += drySaved;
		} else if (candidateIds.length > 0) {
			const stepChunkSize = Math.min(batchRows, 200);
			for (let start = 0; start < candidateIds.length; start += stepChunkSize) {
				if (checkAbort()) break;
				const slice = candidateIds.slice(start, start + stepChunkSize);
				const rows = (
					await client.execute({
						sql: `SELECT step_row_id, input_json, output_json
						      FROM steps WHERE step_row_id IN (${slice.map(() => "?").join(",")})`,
						args: slice,
					})
				).rows;
				const updates: Array<{
					id: string;
					nextIn: string | null;
					nextOut: string | null;
					saved: number;
				}> = [];
				for (const r of rows) {
					const rawIn =
						typeof r.input_json === "string" ? r.input_json : undefined;
					const rawOut =
						typeof r.output_json === "string" ? r.output_json : undefined;
					const nextIn = rawIn
						? shrinkTruncatedMarkerJson(rawIn, headCapChars)
						: null;
					const nextOut = rawOut
						? shrinkTruncatedMarkerJson(rawOut, headCapChars)
						: null;
					if (nextIn === null && nextOut === null) continue;
					let saved = 0;
					if (rawIn && nextIn) {
						saved += Math.max(
							0,
							Buffer.byteLength(rawIn, "utf8") -
								Buffer.byteLength(nextIn, "utf8"),
						);
					}
					if (rawOut && nextOut) {
						saved += Math.max(
							0,
							Buffer.byteLength(rawOut, "utf8") -
								Buffer.byteLength(nextOut, "utf8"),
						);
					}
					updates.push({
						id: String(r.step_row_id),
						nextIn,
						nextOut,
						saved,
					});
				}
				if (updates.length > 0) {
					const tx = await client.transaction("write");
					try {
						for (const u of updates) {
							if (u.nextIn !== null && u.nextOut !== null) {
								await tx.execute({
									sql: "UPDATE steps SET input_json = ?, output_json = ? WHERE step_row_id = ?",
									args: [u.nextIn, u.nextOut, u.id],
								});
							} else if (u.nextIn !== null) {
								await tx.execute({
									sql: "UPDATE steps SET input_json = ? WHERE step_row_id = ?",
									args: [u.nextIn, u.id],
								});
							} else if (u.nextOut !== null) {
								await tx.execute({
									sql: "UPDATE steps SET output_json = ? WHERE step_row_id = ?",
									args: [u.nextOut, u.id],
								});
							}
						}
						await tx.commit();
					} finally {
						tx.close();
					}
					const batchSaved = updates.reduce((s, u) => s + u.saved, 0);
					report.stepHeads.updated += updates.length;
					report.stepHeads.bytesSaved += batchSaved;
					report.reclaimedBytesEstimate += batchSaved;
					await maybeTruncateWal(client, truncateWal);
				}
			}
		}
	}

	// 4. Convert any legacy TEXT embedding_cache rows to zstd(Float64) BLOBs
	if (!checkAbort() && (await tableExists(client, "embedding_cache"))) {
		const embScan = await client.execute(`
			SELECT embedder_key, text_hash, octet_length(vector_json) AS bytes
			FROM embedding_cache
			WHERE typeof(vector_json) = 'text'
		`);
		report.embeddingCache.textCandidates = embScan.rows.length;
		if (dryRun && embScan.rows.length > 0) {
			const before = embScan.rows.reduce((s, r) => s + Number(r.bytes ?? 0), 0);
			const estSaved = Math.round(before * 0.75);
			report.embeddingCache.bytesSaved = estSaved;
			report.reclaimedBytesEstimate += estSaved;
		} else if (!dryRun && embScan.rows.length > 0) {
			for (let start = 0; start < embScan.rows.length; start += batchRows) {
				if (checkAbort()) break;
				const slice = embScan.rows.slice(start, start + batchRows);
				const byEmbedder = new Map<string, string[]>();
				for (const r of slice) {
					const ek = String(r.embedder_key);
					const list = byEmbedder.get(ek) ?? [];
					list.push(String(r.text_hash));
					byEmbedder.set(ek, list);
				}
				const updates: Array<{
					ek: string;
					th: string;
					blob: Uint8Array;
					saved: number;
				}> = [];
				for (const [ek, hashes] of byEmbedder) {
					const fetched = await client.execute({
						sql: `SELECT text_hash, CAST(vector_json AS BLOB) AS raw, typeof(vector_json) AS st, octet_length(vector_json) AS bytes
						      FROM embedding_cache
						      WHERE embedder_key = ? AND text_hash IN (${hashes.map(() => "?").join(",")})`,
						args: [ek, ...hashes],
					});
					for (const cell of fetched.rows) {
						if (String(cell.st) !== "text") continue;
						const vec = decodeEmbeddingVectorCell(cell.raw, "text");
						if (!vec) continue;
						const blob = encodeEmbeddingVectorBlob(vec);
						const roundtrip = decodeEmbeddingVectorCell(blob, "blob");
						if (
							!roundtrip ||
							roundtrip.length !== vec.length ||
							!roundtrip.every((v, idx) => Object.is(v, vec[idx]))
						) {
							continue;
						}
						updates.push({
							ek,
							th: String(cell.text_hash),
							blob,
							saved: Math.max(0, Number(cell.bytes ?? 0) - blob.byteLength),
						});
					}
				}
				if (updates.length > 0) {
					const tx = await client.transaction("write");
					try {
						for (const u of updates) {
							await tx.execute({
								sql: "UPDATE embedding_cache SET vector_json = ? WHERE embedder_key = ? AND text_hash = ?",
								args: [u.blob, u.ek, u.th],
							});
						}
						await tx.commit();
					} finally {
						tx.close();
					}
					const batchSaved = updates.reduce((s, u) => s + u.saved, 0);
					report.embeddingCache.converted += updates.length;
					report.embeddingCache.bytesSaved += batchSaved;
					report.reclaimedBytesEstimate += batchSaved;
					await maybeTruncateWal(client, truncateWal);
				}
			}
		}
	}

	// 5. Compress any settled plain `.steps/*.json` files on disk
	if (!checkAbort() && options.runsDir) {
		const runsRoot = path.resolve(options.runsDir);
		let probeDirents: import("node:fs").Dirent[] = [];
		try {
			probeDirents = await readdir(runsRoot, { withFileTypes: true });
		} catch {
			probeDirents = [];
		}
		for (const probeDir of probeDirents) {
			if (checkAbort()) break;
			if (!probeDir.isDirectory()) continue;
			const probePath = path.join(runsRoot, probeDir.name);
			let runDirents: import("node:fs").Dirent[] = [];
			try {
				runDirents = await readdir(probePath, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const runDir of runDirents) {
				if (checkAbort()) break;
				if (!runDir.isDirectory() || !runDir.name.endsWith(".steps")) continue;
				const runId = runDir.name.slice(0, -".steps".length);
				if (protectedRunIds.has(runId)) continue;
				const stepsPath = path.join(probePath, runDir.name);
				let files: import("node:fs").Dirent[] = [];
				try {
					files = await readdir(stepsPath, { withFileTypes: true });
				} catch {
					continue;
				}
				for (const f of files) {
					if (checkAbort()) break;
					if (!f.isFile() || !f.name.endsWith(".json")) continue;
					const fullPath = path.join(stepsPath, f.name);
					let st: import("node:fs").Stats;
					try {
						st = await stat(fullPath);
					} catch {
						continue;
					}
					if (nowMs - st.mtimeMs < 10_000) continue;
					report.stepFiles.candidates += 1;
					if (dryRun) {
						const estSaved = Math.round(st.size * 0.88);
						report.stepFiles.bytesSaved += estSaved;
						report.reclaimedBytesEstimate += estSaved;
						continue;
					}
					const raw = await readFile(fullPath);
					const origSha = sha256Buffer(raw);
					const zstPath = `${fullPath}.zst`;
					const compressed = zstdCompressSync(raw, {
						params: {
							[zlibConstants.ZSTD_c_compressionLevel]: 3,
						},
					});
					const verified = zstdDecompressSync(compressed);
					if (
						verified.byteLength !== raw.byteLength ||
						sha256Buffer(verified) !== origSha
					) {
						continue;
					}
					const tmpPath = `${zstPath}.${randomUUID()}.tmp`;
					await writeFile(tmpPath, compressed);
					try {
						await rename(tmpPath, zstPath);
					} catch (err) {
						await unlink(tmpPath).catch(() => {});
						throw err;
					}
					await unlink(fullPath);
					const saved = Math.max(0, raw.byteLength - compressed.byteLength);
					report.stepFiles.compressed += 1;
					report.stepFiles.bytesSaved += saved;
					report.reclaimedBytesEstimate += saved;
				}
			}
		}
	}

	if (!dryRun && truncateWal && !report.abortedEarly) {
		await client.execute("PRAGMA wal_checkpoint(TRUNCATE)").catch(() => {});
	}

	return report;
}
