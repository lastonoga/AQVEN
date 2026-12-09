import { mkdirSync } from "node:fs";
import path from "node:path";
import { contentHash } from "@aqven/core";
import { type Client, createClient } from "@libsql/client";
import {
	DEFINITION_KINDS,
	PIPELINE_EXECUTION_MODES,
	PIPELINE_NODE_KINDS,
	PIPELINE_RUN_STATUSES,
	PIPELINE_STAGE_STATUSES,
	REPORT_KINDS,
	RUN_KINDS,
	RUN_STATUSES,
	STAGE_CHECK_POLICIES,
	STEP_STATUSES,
	checkIn,
} from "./enums";
import {
	ACCEPTANCE_DDL,
	BATCH_DDL,
	EMBEDDING_CACHE_DDL,
	ORCHESTRATOR_DDL,
	PIPELINE_DDL,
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
	// (incident 2026-11-20: parallel full + smoke runs).
	await client.execute("PRAGMA busy_timeout = 30000");
	await client.executeMultiple(PLATFORM_DDL);
	await migrateVerdictsCandidateColumn(client);
	await migrateAttemptsErrorDetailsColumn(client);
	await migrateRunsWorkflowLineage(client);
	await migrateRunsPipelineColumns(client);
	await migrateEnumCheckConstraints(client);
	await migrateStepAndAttemptLineageColumns(client);
	await migrateStabilityReports(client);
	await migrateStabilityReportInputsColumn(client);
	await migrateArtifactsResultHash(client);
	await client.executeMultiple(ACCEPTANCE_DDL);
	await client.executeMultiple(EMBEDDING_CACHE_DDL);
	await client.executeMultiple(PIPELINE_DDL);
	await migratePipelineWaitingBatchCheckConstraints(client);
	await client.executeMultiple(BATCH_DDL);
	await client.executeMultiple(ORCHESTRATOR_DDL);
	return client;
}

/**
 * Rebuilds pre-batch `pipeline_runs` and `pipeline_stage_results` tables whose
 * SQLite CHECK constraints predate `'waiting_batch'`, using `_rebuild_new` +
 * `DROP` + `RENAME TO` under `PRAGMA foreign_keys = OFF` so child FKs stay intact.
 */
async function migratePipelineWaitingBatchCheckConstraints(
	client: Client,
): Promise<void> {
	const tableSql = async (name: string): Promise<string> => {
		const res = await client.execute({
			sql: "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
			args: [name],
		});
		return String(res.rows[0]?.sql ?? "");
	};

	const [prSql, psrSql] = await Promise.all([
		tableSql("pipeline_runs"),
		tableSql("pipeline_stage_results"),
	]);

	const needPr = Boolean(prSql) && !prSql.includes("'waiting_batch'");
	const needPsr = Boolean(psrSql) && !psrSql.includes("'waiting_batch'");
	if (!needPr && !needPsr) return;

	const ts = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
	await client.execute("PRAGMA foreign_keys = OFF");
	try {
		if (needPr) {
			await client.executeMultiple(`
				DROP TABLE IF EXISTS pipeline_runs_rebuild_new;
				CREATE TABLE pipeline_runs_rebuild_new (
					pipeline_run_id        TEXT PRIMARY KEY,
					pipeline_hash          TEXT NOT NULL REFERENCES definitions(hash),
					pipeline_id            TEXT NOT NULL,
					kind                   TEXT NOT NULL ${checkIn("kind", RUN_KINDS)},
					status                 TEXT NOT NULL ${checkIn("status", PIPELINE_RUN_STATUSES)},
					dataset_ref            TEXT NOT NULL,
					mode                   TEXT NOT NULL ${checkIn("mode", PIPELINE_EXECUTION_MODES)},
					on_check_fail          TEXT NOT NULL ${checkIn("on_check_fail", STAGE_CHECK_POLICIES)},
					concurrency            INTEGER NOT NULL,
					items_total            INTEGER NOT NULL,
					parent_pipeline_run_id TEXT,
					stats_json             TEXT,
					error                  TEXT,
					git_sha                TEXT,
					started_at             TEXT NOT NULL DEFAULT (${ts}),
					finished_at            TEXT
				);
				INSERT INTO pipeline_runs_rebuild_new (
					pipeline_run_id, pipeline_hash, pipeline_id, kind, status, dataset_ref,
					mode, on_check_fail, concurrency, items_total, parent_pipeline_run_id,
					stats_json, error, git_sha, started_at, finished_at
				)
				SELECT
					pipeline_run_id, pipeline_hash, pipeline_id, kind, status, dataset_ref,
					mode, on_check_fail, concurrency, items_total, parent_pipeline_run_id,
					stats_json, error, git_sha, started_at, finished_at
				FROM pipeline_runs;
				DROP TABLE pipeline_runs;
				ALTER TABLE pipeline_runs_rebuild_new RENAME TO pipeline_runs;
				CREATE INDEX IF NOT EXISTS idx_pipeline_runs_pipeline ON pipeline_runs(pipeline_id, started_at DESC);
				CREATE INDEX IF NOT EXISTS idx_pipeline_runs_status ON pipeline_runs(status, started_at DESC);
			`);
		}

		if (needPsr) {
			await client.executeMultiple(`
				DROP TABLE IF EXISTS pipeline_stage_results_rebuild_new;
				CREATE TABLE pipeline_stage_results_rebuild_new (
					pipeline_run_id     TEXT NOT NULL REFERENCES pipeline_runs(pipeline_run_id),
					run_id              TEXT NOT NULL REFERENCES runs(run_id),
					item_key            TEXT NOT NULL,
					stage_id            TEXT NOT NULL,
					node_kind           TEXT NOT NULL ${checkIn("node_kind", PIPELINE_NODE_KINDS)},
					probe_id            TEXT,
					status              TEXT NOT NULL ${checkIn("status", PIPELINE_STAGE_STATUSES)},
					checks_json         TEXT,
					metrics_json        TEXT,
					suspend_json        TEXT,
					output_summary_json TEXT,
					error               TEXT,
					duration_ms         INTEGER,
					input_tokens        INTEGER,
					output_tokens       INTEGER,
					cost_usd            REAL,
					started_at          TEXT NOT NULL DEFAULT (${ts}),
					finished_at         TEXT,
					PRIMARY KEY (run_id, stage_id)
				);
				INSERT INTO pipeline_stage_results_rebuild_new (
					pipeline_run_id, run_id, item_key, stage_id, node_kind, probe_id,
					status, checks_json, metrics_json, suspend_json, output_summary_json,
					error, duration_ms, input_tokens, output_tokens, cost_usd,
					started_at, finished_at
				)
				SELECT
					pipeline_run_id, run_id, item_key, stage_id, node_kind, probe_id,
					status, checks_json, metrics_json, suspend_json, output_summary_json,
					error, duration_ms, input_tokens, output_tokens, cost_usd,
					started_at, finished_at
				FROM pipeline_stage_results;
				DROP TABLE pipeline_stage_results;
				ALTER TABLE pipeline_stage_results_rebuild_new RENAME TO pipeline_stage_results;
				CREATE INDEX IF NOT EXISTS idx_pipeline_stage_results_campaign ON pipeline_stage_results(pipeline_run_id, stage_id);
			`);
		}
	} finally {
		await client.execute("PRAGMA foreign_keys = ON");
	}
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

/** Idempotent migration adding pipeline & HITL columns on runs. */
async function migrateRunsPipelineColumns(client: Client): Promise<void> {
	const info = await client.execute("PRAGMA table_info(runs)");
	const columns = new Set(info.rows.map((row) => String(row.name)));
	for (const column of [
		"pipeline_run_id",
		"pipeline_id",
		"item_key",
		"item_label",
		"suspend_json",
	]) {
		if (!columns.has(column)) {
			await client.execute(`ALTER TABLE runs ADD COLUMN ${column} TEXT`);
		}
	}
	await client.execute(
		"CREATE INDEX IF NOT EXISTS idx_runs_pipeline ON runs(pipeline_run_id, item_key)",
	);
}

/**
 * Rebuilds pre-pipeline / pre-HITL tables whose baked-in SQLite CHECK
 * constraints lack 'pipeline' (definitions.kind) or 'suspended'
 * (runs.status, steps.status).
 *
 * CRITICAL SQLite 3.26+ rule: NEVER `ALTER TABLE <target> RENAME TO <old>`,
 * because SQLite rewrites every child table's `REFERENCES <target>` clause to
 * `<old>`. Instead, under `PRAGMA foreign_keys = OFF`, create `<target>_new`,
 * copy all rows, `DROP TABLE <target>`, and `ALTER TABLE <target>_new RENAME
 * TO <target>`, keeping every child foreign key intact.
 */
async function migrateEnumCheckConstraints(client: Client): Promise<void> {
	const tableSql = async (name: string): Promise<string> => {
		const res = await client.execute({
			sql: "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
			args: [name],
		});
		return String(res.rows[0]?.sql ?? "");
	};

	const [defSql, runsSql, stepsSql] = await Promise.all([
		tableSql("definitions"),
		tableSql("runs"),
		tableSql("steps"),
	]);

	const needDefinitions = Boolean(defSql) && !defSql.includes("'pipeline'");
	const needRuns = Boolean(runsSql) && !runsSql.includes("'suspended'");
	const needSteps = Boolean(stepsSql) && !stepsSql.includes("'suspended'");
	if (!needDefinitions && !needRuns && !needSteps) return;

	const ts = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
	await client.execute("PRAGMA foreign_keys = OFF");
	try {
		if (needDefinitions) {
			await client.executeMultiple(`
				DROP TABLE IF EXISTS definitions_rebuild_new;
				CREATE TABLE definitions_rebuild_new (
					hash         TEXT PRIMARY KEY,
					kind         TEXT NOT NULL ${checkIn("kind", DEFINITION_KINDS)},
					id           TEXT NOT NULL,
					version      TEXT NOT NULL,
					content_json TEXT NOT NULL,
					graph_json   TEXT,
					created_at   TEXT NOT NULL DEFAULT (${ts})
				);
				INSERT INTO definitions_rebuild_new
					(hash, kind, id, version, content_json, graph_json, created_at)
					SELECT hash, kind, id, version, content_json, graph_json, created_at
					FROM definitions;
				DROP TABLE definitions;
				ALTER TABLE definitions_rebuild_new RENAME TO definitions;
				CREATE INDEX IF NOT EXISTS idx_definitions_id ON definitions(id);
			`);
		}

		if (needRuns) {
			await client.executeMultiple(`
				DROP TABLE IF EXISTS runs_rebuild_new;
				CREATE TABLE runs_rebuild_new (
					run_id                TEXT PRIMARY KEY,
					probe_hash            TEXT NOT NULL REFERENCES definitions(hash),
					probe_id              TEXT NOT NULL,
					kind                  TEXT NOT NULL ${checkIn("kind", RUN_KINDS)},
					status                TEXT NOT NULL ${checkIn("status", RUN_STATUSES)},
					dataset_ref           TEXT NOT NULL,
					input_hash            TEXT NOT NULL,
					matrix_id             TEXT,
					pipeline_run_id       TEXT,
					pipeline_id           TEXT,
					item_key              TEXT,
					item_label            TEXT,
					suspend_json          TEXT,
					variant_json          TEXT,
					model_requested       TEXT,
					resolved_policy_json  TEXT NOT NULL,
					stats_json            TEXT,
					error                 TEXT,
					git_sha               TEXT,
					workflow_execution_id TEXT,
					resumed_from          TEXT,
					replay_from_step      TEXT,
					restart_claim_pid     INTEGER,
					restart_claimed_at    TEXT,
					restart_claim_token   TEXT,
					started_at            TEXT NOT NULL DEFAULT (${ts}),
					finished_at           TEXT
				);
				INSERT INTO runs_rebuild_new (
					run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
					matrix_id, pipeline_run_id, pipeline_id, item_key, item_label,
					suspend_json, variant_json, model_requested, resolved_policy_json,
					stats_json, error, git_sha, workflow_execution_id, resumed_from,
					replay_from_step, restart_claim_pid, restart_claimed_at,
					restart_claim_token, started_at, finished_at
				)
				SELECT
					run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
					matrix_id, pipeline_run_id, pipeline_id, item_key, item_label,
					suspend_json, variant_json, model_requested, resolved_policy_json,
					stats_json, error, git_sha, workflow_execution_id, resumed_from,
					replay_from_step, restart_claim_pid, restart_claimed_at,
					restart_claim_token, started_at, finished_at
				FROM runs;
				DROP TABLE runs;
				ALTER TABLE runs_rebuild_new RENAME TO runs;
				CREATE INDEX IF NOT EXISTS idx_runs_probe ON runs(probe_id, started_at DESC);
				CREATE INDEX IF NOT EXISTS idx_runs_matrix ON runs(matrix_id);
				CREATE INDEX IF NOT EXISTS idx_runs_gate ON runs(probe_hash, kind, status);
				CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_workflow_execution ON runs(workflow_execution_id);
				CREATE INDEX IF NOT EXISTS idx_runs_resumed_from ON runs(resumed_from);
				CREATE INDEX IF NOT EXISTS idx_runs_pipeline ON runs(pipeline_run_id, item_key);
			`);
		}

		if (needSteps) {
			await client.executeMultiple(`
				DROP TABLE IF EXISTS steps_rebuild_new;
				CREATE TABLE steps_rebuild_new (
					step_row_id        TEXT PRIMARY KEY,
					run_id             TEXT NOT NULL REFERENCES runs(run_id),
					step_id            TEXT NOT NULL,
					step_type          TEXT NOT NULL,
					name               TEXT,
					parent_step_row_id TEXT,
					status             TEXT NOT NULL ${checkIn("status", STEP_STATUSES)},
					input_json         TEXT,
					output_json        TEXT,
					error              TEXT,
					started_at         TEXT NOT NULL DEFAULT (${ts}),
					finished_at        TEXT
				);
				INSERT INTO steps_rebuild_new (
					step_row_id, run_id, step_id, step_type, name, parent_step_row_id,
					status, input_json, output_json, error, started_at, finished_at
				)
				SELECT
					step_row_id, run_id, step_id, step_type, name, parent_step_row_id,
					status, input_json, output_json, error, started_at, finished_at
				FROM steps;
				DROP TABLE steps;
				ALTER TABLE steps_rebuild_new RENAME TO steps;
				CREATE INDEX IF NOT EXISTS idx_steps_run ON steps(run_id);
			`);
		}
	} finally {
		await client.execute("PRAGMA foreign_keys = ON");
	}
}

/** Idempotent additive migration for pass-scoped stage/wave/retry supersession on steps & attempts. */
async function migrateStepAndAttemptLineageColumns(
	client: Client,
): Promise<void> {
	for (const table of ["steps", "attempts"] as const) {
		const info = await client.execute(`PRAGMA table_info(${table})`);
		const columns = new Set(info.rows.map((row) => String(row.name)));
		for (const column of [
			"stage_id",
			"pass_id",
			"superseded_by_pass_id",
		] as const) {
			if (!columns.has(column)) {
				await client.execute(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
			}
		}
	}
	await client.execute(
		"CREATE INDEX IF NOT EXISTS idx_steps_run_active ON steps(run_id, stage_id) WHERE superseded_by_pass_id IS NULL",
	);
	await client.execute(
		"CREATE INDEX IF NOT EXISTS idx_attempts_run_active ON attempts(run_id, stage_id) WHERE superseded_by_pass_id IS NULL",
	);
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
