/**
 * Safe, zero-data-loss AQVEN storage compactor:
 *
 * 1. `.aqven/runs/<probe>/<runId>.steps/*.json` -> `*.json.zst`:
 *    - Compresses ONLY internal `*.steps/*.json` files of settled runs (never
 *      touches `*.input.json` or `*.result.json`, never touches active /
 *      suspended / `waiting_batch` runs).
 *    - Atomic per-file replacement: verifies in-memory `zstdDecompressSync`
 *      byte-length + SHA-256 parity before writing `.json.zst.tmp` -> `rename` ->
 *      `unlink(.json)`. Peak extra disk usage = 1 file (~5 MB).
 *
 * 2. `.aqven/platform.db` lossless batched compaction + `PRAGMA wal_checkpoint(TRUNCATE)`:
 *    - Settled `voltagent_memory_workflow_states` (incl. `${runId}::stage::*`) +
 *      orphaned `voltagent_checkpoint_payloads` via `pruneSettledCheckpoints`.
 *    - Truncated `steps.input_json` / `steps.output_json` markers (`{truncated:true,file:...}`):
 *      trims redundant 256 KB inline `head` previews to 4 KB while keeping 100%
 *      valid JSON and external `.steps/` links intact.
 *    - Completed `batch_job_items` & `batch_sync_calls` of `done` `pipeline_runs`:
 *      clears duplicate `request_json = '{}'` / `response_json = NULL` while
 *      preserving all batch item metadata rows for Studio Batches UI.
 *    - `embedding_cache`: converts ASCII `JSON.stringify` vectors (`storage='text'`)
 *      to Zstandard-compressed IEEE-754 little-endian Float64 BLOBs with bit-for-bit
 *      `Object.is` verification before committing each batch.
 *    - Optional `--vacuum` (with freelist-aware disk headroom preflight + `PRAGMA quick_check`).
 *
 * Dry-run is the DEFAULT; writes require `--apply`.
 */
import { createHash, randomUUID } from "node:crypto";
import { statSync, statfsSync } from "node:fs";
import {
	readFile,
	readdir,
	rename,
	stat,
	unlink,
	writeFile,
} from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
	constants as zlibConstants,
	zstdCompressSync,
	zstdDecompressSync,
} from "node:zlib";
import { createPlatformJournalWriteDb, createPlatformReadDb } from "@aqven/db";
import type { Client } from "@libsql/client";
import {
	decodeEmbeddingVectorCell,
	encodeEmbeddingVectorBlob,
} from "../src/embedding-cache";
import { CheckpointStateError, RuntimeConfigError } from "../src/errors";
import { isZstdFrame } from "../src/step-io-file";
import {
	type PruneSettledReport,
	estimateVacuumFinalBytes,
	pruneSettledCheckpoints,
} from "./prune-checkpoints";

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;
const DEFAULT_HEAD_PREVIEW_CHARS = 4096;

function sha256Buffer(buf: Uint8Array): string {
	return createHash("sha256").update(buf).digest("hex");
}

function gib(bytes: number): string {
	return `${(bytes / GIB).toFixed(2)} GiB`;
}

async function tableExists(client: Client, table: string): Promise<boolean> {
	const res = await client.execute({
		sql: "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?",
		args: [table],
	});
	return res.rows.length === 1;
}

async function checkpointWal(
	client: Client,
	onProgress?: (msg: string) => void,
): Promise<void> {
	await client.execute("PRAGMA busy_timeout = 30000");
	const res = await client.execute("PRAGMA wal_checkpoint(TRUNCATE)");
	const row = res.rows[0];
	if (row && Number(row.busy) !== 0) {
		onProgress?.(
			"WARNING: wal_checkpoint busy (active DB readers open?) — stop ui-dev/api-dev before DB compaction",
		);
	}
}

export interface StepFilesCompressionReport {
	runsDir: string;
	dryRun: boolean;
	filesScanned: number;
	alreadyCompressed: number;
	protectedActiveFiles: number;
	protectedRecentFiles: number;
	candidateFiles: number;
	compressedFiles: number;
	bytesBefore: number;
	bytesAfter: number;
	bytesSaved: number;
}

export interface StepHeadsCompactionReport {
	candidates: number;
	updated: number;
	bytesBefore: number;
	bytesAfter: number;
	batches: number;
}

export interface SettledBatchesCompactionReport {
	itemCandidates: number;
	itemsCompacted: number;
	itemBytesSavedEstimate: number;
	syncCallCandidates: number;
	syncCallsDeleted: number;
	syncCallBytesSavedEstimate: number;
	batches: number;
}

export interface EmbeddingCacheCompactionReport {
	textRowsCandidates: number;
	convertedRows: number;
	bytesBefore: number;
	bytesAfter: number;
	batches: number;
}

export interface FullStorageCompactionReport {
	dryRun: boolean;
	stepFiles?: StepFilesCompressionReport;
	db?: {
		fileBytesBefore: number;
		fileBytesAfter: number;
		estimatedLiveBytesAfter: number;
		vacuumExecuted: boolean;
		integrityCheck: string | null;
		checkpoints: PruneSettledReport;
		stepHeads: StepHeadsCompactionReport;
		settledBatches: SettledBatchesCompactionReport;
		embeddingCache: EmbeddingCacheCompactionReport;
	};
}

export async function loadProtectedRunIds(
	client: Client,
): Promise<Set<string>> {
	const protectedIds = new Set<string>();
	if (!(await tableExists(client, "runs"))) return protectedIds;
	const hasPipelineRuns = await tableExists(client, "pipeline_runs");
	const sql = hasPipelineRuns
		? `SELECT r.run_id
		   FROM runs r
		   LEFT JOIN pipeline_runs pr ON pr.pipeline_run_id = r.pipeline_run_id
		   WHERE r.status IN ('running', 'evaluating', 'suspended')
		      OR pr.status IN ('running', 'suspended', 'waiting_batch')`
		: `SELECT run_id FROM runs WHERE status IN ('running', 'evaluating', 'suspended')`;
	const res = await client.execute(sql);
	for (const row of res.rows) {
		protectedIds.add(String(row.run_id));
	}
	return protectedIds;
}

export async function compressSettledStepFiles(
	client: Client,
	options: {
		runsDir: string;
		dryRun?: boolean;
		minAgeMs?: number;
		zstdLevel?: number;
		nowMs?: number;
		onProgress?: (msg: string) => void;
	},
): Promise<StepFilesCompressionReport> {
	const dryRun = options.dryRun ?? true;
	const minAgeMs = options.minAgeMs ?? 10_000;
	const zstdLevel = options.zstdLevel ?? 3;
	const nowMs = options.nowMs ?? Date.now();
	const runsRoot = path.resolve(options.runsDir);

	const report: StepFilesCompressionReport = {
		runsDir: runsRoot,
		dryRun,
		filesScanned: 0,
		alreadyCompressed: 0,
		protectedActiveFiles: 0,
		protectedRecentFiles: 0,
		candidateFiles: 0,
		compressedFiles: 0,
		bytesBefore: 0,
		bytesAfter: 0,
		bytesSaved: 0,
	};

	let probeEntries: import("node:fs").Dirent[];
	try {
		probeEntries = await readdir(runsRoot, { withFileTypes: true });
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return report;
		throw err;
	}

	const protectedRunIds = await loadProtectedRunIds(client);
	options.onProgress?.(
		`step-files scan starting in ${runsRoot} (protected active runs=${protectedRunIds.size}, dryRun=${dryRun})`,
	);

	for (const probeDirent of probeEntries) {
		if (!probeDirent.isDirectory()) continue;
		const probePath = path.join(runsRoot, probeDirent.name);
		const runEntries = await readdir(probePath, { withFileTypes: true });
		for (const runDirent of runEntries) {
			if (!runDirent.isDirectory() || !runDirent.name.endsWith(".steps")) {
				continue;
			}
			const runId = runDirent.name.slice(0, -".steps".length);
			const stepsDirPath = path.join(probePath, runDirent.name);
			const stepFiles = await readdir(stepsDirPath, { withFileTypes: true });
			const isProtectedRun = protectedRunIds.has(runId);

			for (const fileDirent of stepFiles) {
				if (!fileDirent.isFile()) continue;
				const fname = fileDirent.name;
				if (fname.endsWith(".tmp")) continue;
				report.filesScanned += 1;
				if (fname.endsWith(".json.zst")) {
					report.alreadyCompressed += 1;
					continue;
				}
				if (!fname.endsWith(".json")) continue;

				if (isProtectedRun) {
					report.protectedActiveFiles += 1;
					continue;
				}

				const fullJsonPath = path.join(stepsDirPath, fname);
				let fileStat: import("node:fs").Stats;
				try {
					fileStat = await stat(fullJsonPath);
				} catch (err) {
					if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
					throw err;
				}

				if (minAgeMs > 0 && nowMs - fileStat.mtimeMs < minAgeMs) {
					report.protectedRecentFiles += 1;
					continue;
				}

				report.candidateFiles += 1;
				report.bytesBefore += fileStat.size;

				if (dryRun) continue;

				const rawBytes = await readFile(fullJsonPath);
				const origSha = sha256Buffer(rawBytes);
				const zstPath = `${fullJsonPath}.zst`;

				// Crash-recovery idempotency: if a valid .zst already exists from an
				// interrupted run right before unlink(), verify SHA-256 and finish unlink.
				let reusedExistingZst = false;
				try {
					const existingZst = await readFile(zstPath);
					if (isZstdFrame(existingZst)) {
						const decompressed = zstdDecompressSync(existingZst);
						if (
							decompressed.byteLength === rawBytes.byteLength &&
							sha256Buffer(decompressed) === origSha
						) {
							await unlink(fullJsonPath);
							report.compressedFiles += 1;
							report.bytesAfter += existingZst.byteLength;
							report.bytesSaved += rawBytes.byteLength - existingZst.byteLength;
							reusedExistingZst = true;
						}
					}
				} catch {
					// Proceed to fresh atomic compression
				}
				if (reusedExistingZst) continue;

				const compressed = zstdCompressSync(rawBytes, {
					params: {
						[zlibConstants.ZSTD_c_compressionLevel]: zstdLevel,
					},
				});
				const verified = zstdDecompressSync(compressed);
				if (
					verified.byteLength !== rawBytes.byteLength ||
					sha256Buffer(verified) !== origSha
				) {
					throw new CheckpointStateError(
						`Zstandard round-trip verification failed for ${fullJsonPath}; aborting without deleting original`,
					);
				}

				const tmpPath = `${zstPath}.${randomUUID()}.tmp`;
				await writeFile(tmpPath, compressed);
				try {
					await rename(tmpPath, zstPath);
				} catch (err) {
					await unlink(tmpPath).catch(() => {});
					throw err;
				}
				await unlink(fullJsonPath);

				report.compressedFiles += 1;
				report.bytesAfter += compressed.byteLength;
				report.bytesSaved += rawBytes.byteLength - compressed.byteLength;

				if (report.compressedFiles % 1000 === 0) {
					options.onProgress?.(
						`step-files compressed ${report.compressedFiles}/${report.candidateFiles}: ${gib(report.bytesBefore)} -> ${gib(report.bytesAfter)} (saved ${gib(report.bytesSaved)})`,
					);
				}
			}
		}
	}

	options.onProgress?.(
		`step-files ${dryRun ? "DRY-RUN" : "DONE"}: candidates=${report.candidateFiles} (${gib(report.bytesBefore)}), compressed=${report.compressedFiles}, saved=${gib(report.bytesSaved)}, alreadyCompressed=${report.alreadyCompressed}, protectedActive=${report.protectedActiveFiles}`,
	);
	return report;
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

export async function compactTruncatedStepHeads(
	client: Client,
	options: {
		dryRun?: boolean;
		headCapChars?: number;
		batchRows?: number;
		onProgress?: (msg: string) => void;
	} = {},
): Promise<StepHeadsCompactionReport> {
	const dryRun = options.dryRun ?? true;
	const headCapChars = options.headCapChars ?? DEFAULT_HEAD_PREVIEW_CHARS;
	const batchRows = options.batchRows ?? 200;
	const report: StepHeadsCompactionReport = {
		candidates: 0,
		updated: 0,
		bytesBefore: 0,
		bytesAfter: 0,
		batches: 0,
	};
	if (!(await tableExists(client, "steps"))) return report;

	const minMarkerOctets = headCapChars + 256;
	const scan = await client.execute({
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
			minMarkerOctets,
			headCapChars,
			minMarkerOctets,
			headCapChars,
			minMarkerOctets,
			minMarkerOctets,
		],
	});

	const candidateIds: string[] = [];
	for (const row of scan.rows) {
		const inB = Number(row.in_bytes ?? 0);
		const outB = Number(row.out_bytes ?? 0);
		if (inB === 0 && outB === 0) continue;
		candidateIds.push(String(row.step_row_id));
		report.bytesBefore += inB + outB;
		if (dryRun) {
			const cols = (inB > 0 ? 1 : 0) + (outB > 0 ? 1 : 0);
			report.bytesAfter += cols * (headCapChars + 160);
		}
	}
	report.candidates = candidateIds.length;

	if (dryRun || candidateIds.length === 0) {
		options.onProgress?.(
			`step-heads DRY-RUN: candidates=${report.candidates} (~${gib(report.bytesBefore)} -> ~${gib(report.bytesAfter)})`,
		);
		return report;
	}

	for (let start = 0; start < candidateIds.length; start += batchRows) {
		const chunk = candidateIds.slice(start, start + batchRows);
		const placeholders = chunk.map(() => "?").join(",");
		const rows = (
			await client.execute({
				sql: `SELECT step_row_id, input_json, output_json
				      FROM steps WHERE step_row_id IN (${placeholders})`,
				args: chunk,
			})
		).rows;

		const updates: Array<{
			stepRowId: string;
			nextIn: string | null;
			nextOut: string | null;
		}> = [];

		for (const r of rows) {
			const rawIn = typeof r.input_json === "string" ? r.input_json : undefined;
			const rawOut =
				typeof r.output_json === "string" ? r.output_json : undefined;
			const nextIn = rawIn
				? shrinkTruncatedMarkerJson(rawIn, headCapChars)
				: null;
			const nextOut = rawOut
				? shrinkTruncatedMarkerJson(rawOut, headCapChars)
				: null;
			if (nextIn === null && nextOut === null) continue;
			if (nextIn !== null) {
				report.bytesAfter += Buffer.byteLength(nextIn, "utf8");
			}
			if (nextOut !== null) {
				report.bytesAfter += Buffer.byteLength(nextOut, "utf8");
			}
			updates.push({
				stepRowId: String(r.step_row_id),
				nextIn,
				nextOut,
			});
		}

		if (updates.length > 0) {
			const tx = await client.transaction("write");
			try {
				for (const u of updates) {
					if (u.nextIn !== null && u.nextOut !== null) {
						await tx.execute({
							sql: "UPDATE steps SET input_json = ?, output_json = ? WHERE step_row_id = ?",
							args: [u.nextIn, u.nextOut, u.stepRowId],
						});
					} else if (u.nextIn !== null) {
						await tx.execute({
							sql: "UPDATE steps SET input_json = ? WHERE step_row_id = ?",
							args: [u.nextIn, u.stepRowId],
						});
					} else if (u.nextOut !== null) {
						await tx.execute({
							sql: "UPDATE steps SET output_json = ? WHERE step_row_id = ?",
							args: [u.nextOut, u.stepRowId],
						});
					}
				}
				await tx.commit();
			} finally {
				tx.close();
			}
			report.updated += updates.length;
			report.batches += 1;
			await checkpointWal(client, options.onProgress);
			if (
				report.batches % 10 === 0 ||
				start + batchRows >= candidateIds.length
			) {
				options.onProgress?.(
					`step-heads batch ${report.batches}: ${report.updated}/${report.candidates} rows compacted`,
				);
			}
		}
	}

	return report;
}

export async function compactSettledBatchPayloads(
	client: Client,
	options: {
		dryRun?: boolean;
		batchRows?: number;
		onProgress?: (msg: string) => void;
	} = {},
): Promise<SettledBatchesCompactionReport> {
	const dryRun = options.dryRun ?? true;
	const batchRows = options.batchRows ?? 500;
	const report: SettledBatchesCompactionReport = {
		itemCandidates: 0,
		itemsCompacted: 0,
		itemBytesSavedEstimate: 0,
		syncCallCandidates: 0,
		syncCallsDeleted: 0,
		syncCallBytesSavedEstimate: 0,
		batches: 0,
	};
	if (!(await tableExists(client, "pipeline_runs"))) return report;

	if (await tableExists(client, "batch_job_items")) {
		const itemScan = await client.execute(`
			SELECT bji.batch_job_id, bji.custom_id,
			       COALESCE(octet_length(bji.request_json), 0) + COALESCE(octet_length(bji.response_json), 0) AS bytes
			FROM batch_job_items bji
			JOIN pipeline_runs pr ON pr.pipeline_run_id = bji.pipeline_run_id
			WHERE pr.status = 'done'
			  AND bji.status = 'completed'
			  AND (octet_length(bji.request_json) > 2 OR bji.response_json IS NOT NULL)
		`);
		report.itemCandidates = itemScan.rows.length;
		for (const r of itemScan.rows) {
			report.itemBytesSavedEstimate += Math.max(0, Number(r.bytes ?? 0) - 2);
		}

		if (!dryRun && itemScan.rows.length > 0) {
			for (let start = 0; start < itemScan.rows.length; start += batchRows) {
				const chunk = itemScan.rows.slice(start, start + batchRows);
				const tx = await client.transaction("write");
				try {
					for (const r of chunk) {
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
				report.itemsCompacted += chunk.length;
				report.batches += 1;
				await checkpointWal(client, options.onProgress);
			}
		}
	}

	if (await tableExists(client, "batch_sync_calls")) {
		const syncScan = await client.execute(`
			SELECT bsc.run_id, bsc.stage_id, bsc.call_hash,
			       COALESCE(octet_length(bsc.result_json), 0) AS bytes
			FROM batch_sync_calls bsc
			JOIN pipeline_runs pr ON pr.pipeline_run_id = bsc.pipeline_run_id
			WHERE pr.status = 'done'
		`);
		report.syncCallCandidates = syncScan.rows.length;
		for (const r of syncScan.rows) {
			report.syncCallBytesSavedEstimate += Number(r.bytes ?? 0);
		}

		if (!dryRun && syncScan.rows.length > 0) {
			for (let start = 0; start < syncScan.rows.length; start += batchRows) {
				const chunk = syncScan.rows.slice(start, start + batchRows);
				const tx = await client.transaction("write");
				try {
					for (const r of chunk) {
						await tx.execute({
							sql: "DELETE FROM batch_sync_calls WHERE run_id = ? AND stage_id = ? AND call_hash = ?",
							args: [String(r.run_id), String(r.stage_id), String(r.call_hash)],
						});
					}
					await tx.commit();
				} finally {
					tx.close();
				}
				report.syncCallsDeleted += chunk.length;
				report.batches += 1;
				await checkpointWal(client, options.onProgress);
			}
		}
	}

	options.onProgress?.(
		`settled-batches ${dryRun ? "DRY-RUN" : "DONE"}: items=${report.itemCandidates} (~${gib(report.itemBytesSavedEstimate)}), syncCalls=${report.syncCallCandidates} (~${gib(report.syncCallBytesSavedEstimate)})`,
	);
	return report;
}

export async function compactEmbeddingCache(
	client: Client,
	options: {
		dryRun?: boolean;
		batchRows?: number;
		onProgress?: (msg: string) => void;
	} = {},
): Promise<EmbeddingCacheCompactionReport> {
	const dryRun = options.dryRun ?? true;
	const batchRows = options.batchRows ?? 400;
	const report: EmbeddingCacheCompactionReport = {
		textRowsCandidates: 0,
		convertedRows: 0,
		bytesBefore: 0,
		bytesAfter: 0,
		batches: 0,
	};
	if (!(await tableExists(client, "embedding_cache"))) return report;

	const scan = await client.execute(`
		SELECT embedder_key, text_hash, octet_length(vector_json) AS bytes
		FROM embedding_cache
		WHERE typeof(vector_json) = 'text'
	`);
	report.textRowsCandidates = scan.rows.length;
	for (const r of scan.rows) {
		report.bytesBefore += Number(r.bytes ?? 0);
	}
	if (dryRun) {
		report.bytesAfter = Math.round(report.bytesBefore * 0.34);
		options.onProgress?.(
			`embedding-cache DRY-RUN: textRows=${report.textRowsCandidates} (~${gib(report.bytesBefore)} -> est ~${gib(report.bytesAfter)})`,
		);
		return report;
	}
	if (scan.rows.length === 0) return report;

	for (let start = 0; start < scan.rows.length; start += batchRows) {
		const chunk = scan.rows.slice(start, start + batchRows);
		const updates: Array<{
			embedderKey: string;
			textHash: string;
			blob: Uint8Array;
		}> = [];

		// Group by embedder_key so 400 rows load in 1 SELECT instead of 400
		const hashesByEmbedder = new Map<string, string[]>();
		for (const keyRow of chunk) {
			const ek = String(keyRow.embedder_key);
			const th = String(keyRow.text_hash);
			const list = hashesByEmbedder.get(ek) ?? [];
			list.push(th);
			hashesByEmbedder.set(ek, list);
		}

		for (const [embedderKey, hashes] of hashesByEmbedder) {
			const fetched = await client.execute({
				sql: `SELECT text_hash, CAST(vector_json AS BLOB) AS raw, typeof(vector_json) AS st
				      FROM embedding_cache
				      WHERE embedder_key = ? AND text_hash IN (${hashes.map(() => "?").join(",")})`,
				args: [embedderKey, ...hashes],
			});
			for (const cell of fetched.rows) {
				if (String(cell.st) !== "text") continue;
				const textHash = String(cell.text_hash);
				const vec = decodeEmbeddingVectorCell(cell.raw, "text");
				if (!vec) continue;
				const blob = encodeEmbeddingVectorBlob(vec);
				const roundtrip = decodeEmbeddingVectorCell(blob, "blob");
				if (
					!roundtrip ||
					roundtrip.length !== vec.length ||
					!roundtrip.every((v, idx) => Object.is(v, vec[idx]))
				) {
					throw new CheckpointStateError(
						`Bit-exact Float64 verification failed for embedding_cache(${embedderKey}, ${textHash})`,
					);
				}
				report.bytesAfter += blob.byteLength;
				updates.push({ embedderKey, textHash, blob });
			}
		}

		if (updates.length > 0) {
			const tx = await client.transaction("write");
			try {
				for (const u of updates) {
					await tx.execute({
						sql: `UPDATE embedding_cache
						      SET vector_json = ?
						      WHERE embedder_key = ? AND text_hash = ?`,
						args: [u.blob, u.embedderKey, u.textHash],
					});
				}
				await tx.commit();
			} finally {
				tx.close();
			}
			report.convertedRows += updates.length;
			report.batches += 1;
			await checkpointWal(client, options.onProgress);
			if (report.batches % 20 === 0 || start + batchRows >= scan.rows.length) {
				options.onProgress?.(
					`embedding-cache batch ${report.batches}: ${report.convertedRows}/${report.textRowsCandidates} vectors converted (now ${gib(report.bytesAfter)})`,
				);
			}
		}
	}

	return report;
}

// ---------- CLI ----------

interface CliFlags {
	db: string;
	runsDir: string | null;
	onlyRuns: boolean;
	onlyDb: boolean;
	apply: boolean;
	keepDays: number;
	vacuum: boolean;
}

function parseFlags(argv: string[]): CliFlags {
	const flags: CliFlags = {
		db: "",
		runsDir: null,
		onlyRuns: false,
		onlyDb: false,
		apply: false,
		keepDays: 0,
		vacuum: false,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		const next = (): string => {
			const val = argv[++i];
			if (val === undefined) {
				throw new RuntimeConfigError(`${arg} requires a value`);
			}
			return val;
		};
		switch (arg) {
			case "--db":
				flags.db = next();
				break;
			case "--runs-dir":
				flags.runsDir = next();
				break;
			case "--only-runs":
				flags.onlyRuns = true;
				break;
			case "--only-db":
				flags.onlyDb = true;
				break;
			case "--apply":
				flags.apply = true;
				break;
			case "--keep-days":
				flags.keepDays = Number(next());
				if (!Number.isSafeInteger(flags.keepDays) || flags.keepDays < 0) {
					throw new RuntimeConfigError(
						"--keep-days must be a non-negative integer",
					);
				}
				break;
			case "--vacuum":
				flags.vacuum = true;
				break;
			default:
				throw new RuntimeConfigError(`unknown flag: ${arg}`);
		}
	}
	if (!flags.db) {
		throw new RuntimeConfigError("--db <path|file:url> is required");
	}
	if (flags.onlyRuns && flags.onlyDb) {
		throw new RuntimeConfigError(
			"--only-runs and --only-db are mutually exclusive",
		);
	}
	if (flags.vacuum && !flags.apply) {
		throw new RuntimeConfigError("--vacuum requires --apply");
	}
	if (flags.vacuum && flags.onlyRuns) {
		throw new RuntimeConfigError(
			"--vacuum cannot be combined with --only-runs",
		);
	}
	return flags;
}

function clientUrl(db: string): string {
	return db.startsWith("file:") ? db : `file:${path.resolve(db)}`;
}

function dbFilePath(db: string): string {
	const raw = db.startsWith("file:") ? db.slice("file:".length) : db;
	return path.resolve(raw.split("?")[0] as string);
}

export async function main(argv: string[]): Promise<number> {
	let flags: CliFlags;
	try {
		flags = parseFlags(argv);
	} catch (err) {
		process.stderr.write(`${(err as Error).message}\n`);
		return 2;
	}
	const log = (msg: string) => process.stderr.write(`[compact] ${msg}\n`);
	const filePath = dbFilePath(flags.db);
	const resolvedRunsDir =
		flags.runsDir ?? path.join(path.dirname(filePath), "runs");

	const needsDbWrite = flags.apply && !flags.onlyRuns;
	const client = needsDbWrite
		? await createPlatformJournalWriteDb(clientUrl(flags.db))
		: await createPlatformReadDb(clientUrl(flags.db));

	try {
		const fullReport: FullStorageCompactionReport = {
			dryRun: !flags.apply,
		};

		if (!flags.onlyDb) {
			fullReport.stepFiles = await compressSettledStepFiles(client, {
				runsDir: resolvedRunsDir,
				dryRun: !flags.apply,
				onProgress: log,
			});
		}

		if (!flags.onlyRuns) {
			if (flags.apply) {
				const dirStat = statfsSync(path.dirname(filePath));
				const free = dirStat.bavail * dirStat.bsize;
				const minHeadroom = 512 * MIB + GIB;
				if (free < minHeadroom) {
					throw new CheckpointStateError(
						`insufficient disk headroom for DB --apply: free ${gib(free)} < required ${gib(minHeadroom)}`,
					);
				}
			}

			const fileBytesBefore = statSync(filePath).size;
			const checkpoints = await pruneSettledCheckpoints(client, {
				keepDays: flags.keepDays,
				dryRun: !flags.apply,
				onProgress: log,
			});
			const stepHeads = await compactTruncatedStepHeads(client, {
				dryRun: !flags.apply,
				onProgress: log,
			});
			const settledBatches = await compactSettledBatchPayloads(client, {
				dryRun: !flags.apply,
				onProgress: log,
			});
			const embeddingCache = await compactEmbeddingCache(client, {
				dryRun: !flags.apply,
				onProgress: log,
			});

			let vacuumExecuted = false;
			let integrityCheck: string | null = null;
			if (flags.vacuum) {
				await checkpointWal(client, log);
				const expectedFinal = await estimateVacuumFinalBytes(client);
				const dirStat = statfsSync(path.dirname(filePath));
				const free = dirStat.bavail * dirStat.bsize;
				const need = expectedFinal + 2 * GIB;
				if (free < need) {
					throw new CheckpointStateError(
						`insufficient disk space for VACUUM: free ${gib(free)} < required ${gib(need)} (expected final ~${gib(expectedFinal)}); DB compaction is committed, free more space and re-run with --apply --only-db --vacuum`,
					);
				}
				log(
					`VACUUM starting (file ${gib(fileBytesBefore)}, expected final ~${gib(expectedFinal)}, free ${gib(free)})`,
				);
				const startedAt = Date.now();
				await client.execute("VACUUM");
				await checkpointWal(client, log);
				vacuumExecuted = true;
				const qc = await client.execute("PRAGMA quick_check");
				integrityCheck = String(qc.rows[0]?.quick_check ?? "unknown");
				log(
					`VACUUM done in ${((Date.now() - startedAt) / 1000).toFixed(1)}s, file now ${gib(statSync(filePath).size)}, quick_check=${integrityCheck}`,
				);
			}

			const estimatedLiveBytesAfter = await estimateVacuumFinalBytes(client);
			fullReport.db = {
				fileBytesBefore,
				fileBytesAfter: statSync(filePath).size,
				estimatedLiveBytesAfter,
				vacuumExecuted,
				integrityCheck,
				checkpoints,
				stepHeads,
				settledBatches,
				embeddingCache,
			};
		}

		process.stdout.write(`${JSON.stringify(fullReport, null, 2)}\n`);
		return 0;
	} catch (err) {
		process.stderr.write(`[compact] ERROR: ${(err as Error).message}\n`);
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
		(err) => {
			process.stderr.write(`[compact] FATAL: ${String(err)}\n`);
			process.exit(1);
		},
	);
}
