import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Client } from "@libsql/client";
import { Sqlite3Client } from "@libsql/client/sqlite3";
import Database from "libsql";
import {
	DEFAULT_DB_URL,
	migrateCoveringReadIndexes,
	wrapSqliteResilientClient,
} from "./client";
import { DatabaseConfigError } from "./errors";

/**
 * Opens an existing local journal through SQLite URI mode=ro, then adds the
 * connection-level query_only guard. Unlike createPlatformDb this performs no
 * mkdir, WAL change, DDL or migration. SQLite URI filename modes are the
 * primary mechanism: https://www.sqlite.org/uri.html#recognized_query_parameters
 *
 * @libsql/client 0.15 does not expose mode=ro in its Config, so we supply its
 * own Sqlite3Client with the already read-only native connection. Keeping the
 * URI as the client path also makes an explicit reconnect read-only.
 */
export async function createPlatformReadDb(
	url: string = DEFAULT_DB_URL,
): Promise<Client> {
	const client = wrapSqliteResilientClient(openExistingLocalClient(url, "ro"), {
		readOnly: true,
	});
	try {
		await client.execute("PRAGMA query_only = ON");
		// Symmetric with the write path (client.ts): a reader that meets a
		// transient lock (WAL restart while a writer drains readers, checkpoint
		// I/O) must wait its turn, not fail the request with SQLITE_BUSY at
		// timeout=0 (owner WRITE-perf, 25.11.2026).
		await client.execute("PRAGMA busy_timeout = 60000");
		await client.execute("PRAGMA cache_size = -65536").catch(() => undefined);
		await client.execute("PRAGMA temp_store = MEMORY").catch(() => undefined);
		return client;
	} catch (error) {
		client.close();
		throw error;
	}
}

/**
 * The one journal-maintenance write path (orphan finalization). mode=rw still
 * requires an existing file; no schema or journal-mode setup is performed.
 */
export async function createPlatformJournalWriteDb(
	url: string = DEFAULT_DB_URL,
): Promise<Client> {
	const client = wrapSqliteResilientClient(openExistingLocalClient(url, "rw"));
	try {
		await client.execute("PRAGMA synchronous = NORMAL");
		await client.execute("PRAGMA foreign_keys = ON");
		await client.execute("PRAGMA busy_timeout = 60000");
		return client;
	} catch (error) {
		client.close();
		throw error;
	}
}

function openExistingLocalClient(url: string, mode: "ro" | "rw"): Client {
	if (!url.startsWith("file:")) {
		throw new DatabaseConfigError(
			`Journal CLI supports local file: databases, got "${url}"`,
			url,
		);
	}
	const rawPath = url.slice("file:".length);
	if (!rawPath || rawPath === ":memory:" || rawPath.includes("?")) {
		throw new DatabaseConfigError(
			`Journal CLI requires an existing plain SQLite file, got "${url}"`,
			url,
		);
	}
	const filePath = path.resolve(rawPath);
	const uri = `${pathToFileURL(filePath).href}?mode=${mode}`;
	const database = new Database(uri);
	return new Sqlite3Client(uri, {}, database, "number");
}

const REQUIRED_COVERING_READ_INDEXES = [
	"idx_runs_status_pipeline",
	"idx_steps_run_status",
	"idx_attempts_run_status",
	"idx_attempts_step_row",
	"idx_psr_status_run",
	"idx_batch_job_items_job_cover",
	"idx_batch_job_items_failed_cover",
	"idx_batch_job_items_supersede_cover",
] as const;

/**
 * Ensures additive covering read indexes exist on an already-created local
 * SQLite file before a read-only API server opens its `mode=ro` handle.
 * Checks `sqlite_master` read-only first (`< 1ms`, zero write locks when all
 * indexes already exist) and never runs synchronous WAL checkpoints on the API
 * thread.
 */
export async function ensurePlatformReadIndexes(
	url: string = DEFAULT_DB_URL,
): Promise<void> {
	if (!url.startsWith("file:")) return;
	const rawPath = url.slice("file:".length);
	if (!rawPath || rawPath === ":memory:" || rawPath.includes("?")) return;
	const filePath = path.resolve(rawPath);
	if (!existsSync(filePath)) return;

	const roClient = await createPlatformReadDb(url);
	try {
		const [tablesRes, idxRes] = await Promise.all([
			roClient.execute("SELECT name FROM sqlite_master WHERE type = 'table'"),
			roClient.execute("SELECT name FROM sqlite_master WHERE type = 'index'"),
		]);
		const tables = new Set(tablesRes.rows.map((r) => String(r.name)));
		const indexes = new Set(idxRes.rows.map((r) => String(r.name)));
		const expected: string[] = [];
		if (tables.has("runs")) expected.push("idx_runs_status_pipeline");
		if (tables.has("steps")) expected.push("idx_steps_run_status");
		if (tables.has("attempts")) {
			expected.push("idx_attempts_run_status", "idx_attempts_step_row");
		}
		if (tables.has("pipeline_stage_results")) {
			expected.push("idx_psr_status_run");
		}
		if (tables.has("batch_job_items")) {
			expected.push(
				"idx_batch_job_items_job_cover",
				"idx_batch_job_items_failed_cover",
				"idx_batch_job_items_supersede_cover",
			);
		}
		if (expected.every((idx) => indexes.has(idx))) {
			return;
		}
	} finally {
		roClient.close();
	}

	const client = await createPlatformJournalWriteDb(url);
	try {
		await migrateCoveringReadIndexes(client);
	} finally {
		client.close();
	}
}
