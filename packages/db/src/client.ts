import { mkdirSync } from "node:fs";
import path from "node:path";
import { contentHash } from "@aqven/core";
import { type Client, createClient } from "@libsql/client";
import { REPORT_KINDS } from "./enums";
import {
	ACCEPTANCE_DDL,
	EMBEDDING_CACHE_DDL,
	PLATFORM_DDL,
	STABILITY_REPORTS_DDL,
	STABILITY_REPORTS_KIND_INDEX_DDL,
} from "./schema";

const [REPORT_KIND_MATRIX] = REPORT_KINDS;

export const DEFAULT_DB_URL = "file:./.aqven/platform.db";

/**
 * Opens (and migrates) the platform database. The runtime owns the single
 * write connection; readers (UI, CLI list) open their own connections.
 */
export async function createPlatformDb(
	url: string = DEFAULT_DB_URL,
): Promise<Client> {
	if (url.startsWith("file:")) {
		const filePath = url.slice("file:".length);
		mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
	}
	const client = createClient({ url });
	await client.execute("PRAGMA journal_mode = WAL");
	await client.execute("PRAGMA foreign_keys = ON");
	// Two concurrent runs are two writers in one file: without busy_timeout
	// the second fails with SQLITE_BUSY instead of waiting its turn
	// (incident 2026-11-20: parallel images-full + service-smoke).
	await client.execute("PRAGMA busy_timeout = 30000");
	await client.executeMultiple(PLATFORM_DDL);
	await migrateVerdictsCandidateColumn(client);
	await migrateAttemptsErrorDetailsColumn(client);
	await migrateRunsWorkflowLineage(client);
	await migrateStabilityReports(client);
	await migrateStabilityReportInputsColumn(client);
	await migrateArtifactsResultHash(client);
	await client.executeMultiple(ACCEPTANCE_DDL);
	await client.executeMultiple(EMBEDDING_CACHE_DDL);
	return client;
}

/** Idempotent micro-migration + ONE-TIME backfill (owner @669/@676 perf):
 * artifacts.result_hash is the contentHash of the stored json, persisted at
 * write time (journal.addArtifact) so freshness reads never re-hash the
 * ~315KB result blob per request. Old rows are backfilled once, gated by a
 * meta flag so later startups pay only a cheap key lookup. The hash is
 * byte-identical to contentHash(String(json)) computed on the read path. */
async function migrateArtifactsResultHash(client: Client): Promise<void> {
	const info = await client.execute("PRAGMA table_info(artifacts)");
	if (!info.rows.some((row) => row.name === "result_hash")) {
		await client.execute("ALTER TABLE artifacts ADD COLUMN result_hash TEXT");
	}
	const flag = await client.execute(
		"SELECT 1 FROM meta WHERE key = 'artifacts_result_hash_backfill'",
	);
	if (flag.rows.length > 0) return;
	const rows = await client.execute(
		"SELECT run_id, name, json FROM artifacts WHERE result_hash IS NULL",
	);
	for (const row of rows.rows) {
		await client.execute({
			sql: "UPDATE artifacts SET result_hash = ? WHERE run_id = ? AND name = ?",
			args: [contentHash(String(row.json)), row.run_id, row.name],
		});
	}
	await client.execute(
		"INSERT OR REPLACE INTO meta (key, value) VALUES ('artifacts_result_hash_backfill', '1')",
	);
}

/** Idempotent micro-migration: fingerprint INPUTS persist per report (§8 P2,
 * data-reconciliation §4.2) so staleReasons can diff concrete inputs instead
 * of guessing from evidence. Old rows keep NULL — reads fall back honestly. */
async function migrateStabilityReportInputsColumn(
	client: Client,
): Promise<void> {
	const info = await client.execute("PRAGMA table_info(stability_reports)");
	if (!info.rows.some((row) => row.name === "fingerprint_inputs_json")) {
		await client.execute(
			"ALTER TABLE stability_reports ADD COLUMN fingerprint_inputs_json TEXT",
		);
	}
}

/** Additive migration for existing platform DBs; no live report backfill.
 * Pre-scope databases (matrix_id PK, no report_kind) are rebuilt into the
 * generalized kind-scoped table, preserving stored matrix reports. */
async function migrateStabilityReports(client: Client): Promise<void> {
	const info = await client.execute("PRAGMA table_info(stability_reports)");
	const columns = new Set(info.rows.map((row) => String(row.name)));
	if (columns.size > 0 && !columns.has("report_kind")) {
		await client.execute(
			"ALTER TABLE stability_reports RENAME TO stability_reports_pre_scope",
		);
		await client.executeMultiple(STABILITY_REPORTS_DDL);
		await client.execute(
			`INSERT INTO stability_reports
			 (scope_id, report_kind, probe_id, fingerprint, report_json, computed_at)
			 SELECT matrix_id, '${REPORT_KIND_MATRIX}', probe_id, fingerprint, report_json, computed_at
			 FROM stability_reports_pre_scope`,
		);
		await client.execute("DROP TABLE stability_reports_pre_scope");
	} else {
		await client.executeMultiple(STABILITY_REPORTS_DDL);
	}
	await client.executeMultiple(STABILITY_REPORTS_KIND_INDEX_DDL);
}

/** Idempotent lineage migration for runs created before durable replay. */
async function migrateRunsWorkflowLineage(client: Client): Promise<void> {
	const info = await client.execute("PRAGMA table_info(runs)");
	const columns = new Set(info.rows.map((row) => String(row.name)));
	for (const column of [
		"workflow_execution_id",
		"resumed_from",
		"replay_from_step",
		"restart_claim_pid",
		"restart_claimed_at",
		"restart_claim_token",
	]) {
		if (!columns.has(column)) {
			await client.execute(`ALTER TABLE runs ADD COLUMN ${column} TEXT`);
		}
	}
	await client.execute(
		"CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_workflow_execution ON runs(workflow_execution_id)",
	);
	await client.execute(
		"CREATE INDEX IF NOT EXISTS idx_runs_resumed_from ON runs(resumed_from)",
	);
}

/** Idempotent micro-migration for DBs created before error_details_json existed. */
async function migrateAttemptsErrorDetailsColumn(
	client: Client,
): Promise<void> {
	const info = await client.execute("PRAGMA table_info(attempts)");
	if (!info.rows.some((row) => row.name === "error_details_json")) {
		await client.execute(
			"ALTER TABLE attempts ADD COLUMN error_details_json TEXT",
		);
	}
}

/** Idempotent micro-migration for DBs created before candidate_json existed. */
async function migrateVerdictsCandidateColumn(client: Client): Promise<void> {
	const info = await client.execute("PRAGMA table_info(verdicts)");
	const hasColumn = info.rows.some((row) => row.name === "candidate_json");
	if (!hasColumn) {
		await client.execute("ALTER TABLE verdicts ADD COLUMN candidate_json TEXT");
	}
}
