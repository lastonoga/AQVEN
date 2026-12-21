import { mkdirSync } from "node:fs";
import path from "node:path";
import { contentHash } from "@aqven/core";
import {
	type Client,
	type InStatement,
	type ResultSet,
	type Transaction,
	type TransactionMode,
	createClient,
} from "@libsql/client";
import {
	DEFINITION_KINDS,
	ORCHESTRATOR_DESIRED_STATES,
	ORCHESTRATOR_JOB_KINDS,
	ORCHESTRATOR_JOB_PHASES,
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

const SQLITE_BUSY_MAX_ATTEMPTS = 20;
const SQLITE_BUSY_BASE_DELAY_MS = 15;
const SQLITE_BUSY_MAX_DELAY_MS = 1_000;
const SQLITE_WRAPPED_SYMBOL = Symbol.for("aqven.db.sqliteResilientWrapped");

export function isSqliteBusyError(error: unknown): boolean {
	if (!error) return false;
	const code =
		typeof error === "object" && "code" in error
			? String((error as { code?: unknown }).code ?? "")
			: "";
	const rawCode =
		typeof error === "object" && "rawCode" in error
			? Number((error as { rawCode?: unknown }).rawCode)
			: Number.NaN;
	const msg =
		error instanceof Error
			? error.message
			: typeof error === "string"
				? error
				: String(error);
	return (
		code.startsWith("SQLITE_BUSY") ||
		code.startsWith("SQLITE_LOCKED") ||
		rawCode === 5 ||
		rawCode === 6 ||
		/SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(
			msg,
		)
	);
}

function stripLeadingSqlComments(sql: string): string {
	return sql.replace(/^(?:\s|--[^\r\n]*(?:\r?\n|$)|\/\*[\s\S]*?\*\/)+/g, "");
}

function isLikelyWriteSql(sql: string): boolean {
	const trimmed = stripLeadingSqlComments(sql);
	if (
		/^(INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|VACUUM|REINDEX|BEGIN\s+IMMEDIATE|BEGIN\s+EXCLUSIVE)/i.test(
			trimmed,
		)
	) {
		return true;
	}
	if (/^PRAGMA\s+\w+\s*=/i.test(trimmed)) {
		return true;
	}
	if (
		/^WITH\b/i.test(trimmed) &&
		/\b(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(trimmed)
	) {
		return true;
	}
	return false;
}

function statementSql(stmt: InStatement): string {
	if (typeof stmt === "string") return stmt;
	if (Array.isArray(stmt)) return String(stmt[0] ?? "");
	return String((stmt as { sql?: unknown }).sql ?? "");
}

async function withSqliteBusyRetry<T>(op: () => Promise<T>): Promise<T> {
	let attempt = 0;
	while (true) {
		try {
			return await op();
		} catch (err) {
			attempt += 1;
			if (!isSqliteBusyError(err) || attempt >= SQLITE_BUSY_MAX_ATTEMPTS) {
				throw err;
			}
			const exp = Math.min(
				SQLITE_BUSY_MAX_DELAY_MS,
				SQLITE_BUSY_BASE_DELAY_MS * 1.75 ** (attempt - 1),
			);
			const jitterMs = Math.round(exp * (0.7 + Math.random() * 0.6));
			await new Promise((resolve) => setTimeout(resolve, jitterMs));
		}
	}
}

/**
 * Decorates a `@libsql/client` `Client` with:
 * 1. Intra-connection FIFO serialization for write statements/batches/transactions
 *    so concurrent `Promise.all` workers never interleave transactions on one handle.
 * 2. Default `"write"` (`BEGIN IMMEDIATE`) mode on `batch()` when `mode` is omitted
 *    on a writable client (eliminating SQLite `BEGIN DEFERRED` instant read-upgrade
 *    `SQLITE_BUSY` deadlocks that bypass `PRAGMA busy_timeout`).
 * 3. Exponential jittered retry across transient cross-process `SQLITE_BUSY` /
 *    `SQLITE_LOCKED` contention peaks.
 */
export function wrapSqliteResilientClient(
	rawClient: Client,
	options?: { readOnly?: boolean },
): Client {
	if (
		(rawClient as unknown as Record<symbol, unknown>)[SQLITE_WRAPPED_SYMBOL] ===
		true
	) {
		return rawClient;
	}
	const readOnly = Boolean(options?.readOnly);
	const origExecute = rawClient.execute.bind(rawClient);
	const origBatch = rawClient.batch.bind(rawClient);
	const origExecuteMultiple = rawClient.executeMultiple.bind(rawClient);
	const origTransaction = rawClient.transaction.bind(rawClient);
	const origReconnect =
		typeof (rawClient as { reconnect?: unknown }).reconnect === "function"
			? (
					rawClient as unknown as {
						reconnect: (...a: unknown[]) => Promise<void>;
					}
				).reconnect.bind(rawClient)
			: undefined;
	const propOverrides = new Map<PropertyKey, unknown>();
	const interceptedProps = new Set<PropertyKey>([
		"execute",
		"batch",
		"executeMultiple",
		"transaction",
		"reconnect",
	]);

	let writeChain: Promise<void> = Promise.resolve();
	// `@libsql/client`'s `Sqlite3Client.transaction()` transfers `this.#db` to the
	// `Sqlite3Transaction` and sets `this.#db = null`, opening an unconfigured
	// `new Database(...)` (with `busy_timeout = 0` and `foreign_keys = OFF`!) on the
	// next `execute`/`batch`/`transaction` call. Track connection freshness so every
	// replacement handle receives `PRAGMA busy_timeout = 60000` before use.
	let connConfigured = false;
	let configPromise: Promise<void> | null = null;

	const ensureConnPragmas = async (): Promise<void> => {
		if (connConfigured) return;
		if (configPromise) {
			await configPromise;
			return;
		}
		configPromise = (async () => {
			try {
				await withSqliteBusyRetry(() =>
					origExecute("PRAGMA busy_timeout = 60000"),
				);
				await withSqliteBusyRetry(() =>
					origExecute("PRAGMA cache_size = -65536"),
				).catch(() => undefined);
				await withSqliteBusyRetry(() =>
					origExecute("PRAGMA temp_store = MEMORY"),
				).catch(() => undefined);
				if (readOnly) {
					await withSqliteBusyRetry(() =>
						origExecute("PRAGMA query_only = ON"),
					);
				} else {
					await withSqliteBusyRetry(() =>
						origExecute("PRAGMA synchronous = NORMAL"),
					);
					await withSqliteBusyRetry(() =>
						origExecute("PRAGMA foreign_keys = ON"),
					);
				}
				connConfigured = true;
			} catch {
				// Best effort for in-memory or non-SQLite mock clients
				connConfigured = true;
			} finally {
				configPromise = null;
			}
		})();
		await configPromise;
	};

	const enqueueWrite = <T>(fn: () => Promise<T>): Promise<T> => {
		const run = writeChain.then(fn, fn);
		writeChain = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	};

	const wrapped = new Proxy(rawClient, {
		set(target, prop, value, receiver) {
			if (interceptedProps.has(prop)) {
				propOverrides.set(prop, value);
				return true;
			}
			return Reflect.set(target, prop, value, receiver);
		},
		get(target, prop, receiver) {
			if (prop === SQLITE_WRAPPED_SYMBOL) return true;
			if (propOverrides.has(prop)) {
				return propOverrides.get(prop);
			}
			if (prop === "reconnect" && origReconnect) {
				return async (...a: unknown[]) => {
					connConfigured = false;
					await origReconnect(...a);
					await ensureConnPragmas();
				};
			}
			if (prop === "execute") {
				return (stmt: InStatement): Promise<ResultSet> => {
					const call = async () => {
						await ensureConnPragmas();
						return withSqliteBusyRetry(() => origExecute(stmt));
					};
					if (!readOnly && isLikelyWriteSql(statementSql(stmt))) {
						return enqueueWrite(call);
					}
					return call();
				};
			}
			if (prop === "batch") {
				return (
					stmts: InStatement[],
					mode?: TransactionMode,
				): Promise<ResultSet[]> => {
					const effectiveMode: TransactionMode =
						mode ?? (readOnly ? "read" : "write");
					const call = async () => {
						await ensureConnPragmas();
						return withSqliteBusyRetry(() => origBatch(stmts, effectiveMode));
					};
					if (!readOnly && effectiveMode !== "read") {
						return enqueueWrite(call);
					}
					return call();
				};
			}
			if (prop === "executeMultiple") {
				return (sql: string): Promise<void> => {
					const call = async () => {
						await ensureConnPragmas();
						return withSqliteBusyRetry(() => origExecuteMultiple(sql));
					};
					return readOnly ? call() : enqueueWrite(call);
				};
			}
			if (prop === "transaction") {
				return (mode?: TransactionMode): Promise<Transaction> => {
					const effectiveMode: TransactionMode =
						mode ?? (readOnly ? "read" : "write");
					if (readOnly || effectiveMode === "read") {
						return (async () => {
							await ensureConnPragmas();
							try {
								return await withSqliteBusyRetry(() =>
									origTransaction(effectiveMode),
								);
							} finally {
								connConfigured = false;
							}
						})();
					}
					// Hold the intra-connection write lock from BEGIN IMMEDIATE until commit/rollback/close
					let releaseLock!: () => void;
					const lockReleased = new Promise<void>((resolve) => {
						releaseLock = resolve;
					});
					const prev = writeChain;
					writeChain = prev.then(
						() => lockReleased,
						() => lockReleased,
					);
					return prev
						.catch(() => undefined)
						.then(async () => {
							try {
								await ensureConnPragmas();
								let tx: Transaction;
								try {
									tx = await withSqliteBusyRetry(() =>
										origTransaction(effectiveMode),
									);
								} finally {
									connConfigured = false;
								}
								let settled = false;
								const settle = () => {
									if (!settled) {
										settled = true;
										releaseLock();
									}
								};
								return new Proxy(tx, {
									get(txTarget, txProp, txReceiver) {
										if (
											txProp === "commit" ||
											txProp === "rollback" ||
											txProp === "close"
										) {
											const orig = Reflect.get(
												txTarget,
												txProp,
												txReceiver,
											) as (...a: unknown[]) => unknown;
											return async (...a: unknown[]) => {
												try {
													return await withSqliteBusyRetry(async () =>
														orig.apply(txTarget, a),
													);
												} finally {
													settle();
												}
											};
										}
										const v = Reflect.get(txTarget, txProp, txReceiver);
										return typeof v === "function" ? v.bind(txTarget) : v;
									},
								});
							} catch (err) {
								releaseLock();
								throw err;
							}
						});
				};
			}
			const value = Reflect.get(target, prop, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return wrapped;
}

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
	const client = wrapSqliteResilientClient(createClient({ url }));
	await client.execute("PRAGMA journal_mode = WAL");
	await client.execute("PRAGMA synchronous = NORMAL");
	await client.execute("PRAGMA foreign_keys = ON");
	// Multi-worker campaigns and controller heartbeats contend on one WAL file:
	// combine a 60s SQLite busy_timeout with wrapSqliteResilientClient's
	// BEGIN IMMEDIATE batch default + intra-process write queue + jittered retry.
	await client.execute("PRAGMA busy_timeout = 60000");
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
	await migrateBatchOutboxColumns(client);
	await client.executeMultiple(ORCHESTRATOR_DDL);
	await migrateOrchestratorV2Schema(client);
	await migrateCoveringReadIndexes(client);
	return client;
}

/**
 * Additive zero-overflow-page covering indexes for hot pulse, journal, batch-retry,
 * and step-supersession queries on multi-gigabyte databases where large JSON columns
 * sit after scalar metadata columns in SQLite's record format.
 */
export async function migrateCoveringReadIndexes(
	client: Client,
): Promise<void> {
	const tablesRes = await client.execute(
		"SELECT name FROM sqlite_master WHERE type = 'table'",
	);
	const tables = new Set(tablesRes.rows.map((r) => String(r.name)));
	const statements: string[] = [];

	if (tables.has("runs")) {
		const runCols = new Set(
			(await client.execute("PRAGMA table_info(runs)")).rows.map((r) =>
				String(r.name),
			),
		);
		if (runCols.has("pipeline_run_id")) {
			statements.push(
				"CREATE INDEX IF NOT EXISTS idx_runs_status_pipeline ON runs(status, pipeline_run_id, run_id)",
			);
		}
	}
	if (tables.has("steps")) {
		statements.push(
			"CREATE INDEX IF NOT EXISTS idx_steps_run_status ON steps(run_id, status)",
		);
	}
	if (tables.has("attempts")) {
		statements.push(
			"CREATE INDEX IF NOT EXISTS idx_attempts_run_status ON attempts(run_id, status, attempt_seq)",
			"CREATE INDEX IF NOT EXISTS idx_attempts_step_row ON attempts(step_row_id) WHERE step_row_id IS NOT NULL",
		);
	}
	if (tables.has("pipeline_stage_results")) {
		statements.push(
			"CREATE INDEX IF NOT EXISTS idx_psr_status_run ON pipeline_stage_results(status, pipeline_run_id, run_id)",
		);
	}
	if (tables.has("batch_job_items")) {
		statements.push(
			"CREATE INDEX IF NOT EXISTS idx_batch_job_items_job_cover ON batch_job_items(batch_job_id, status, run_id, stage_id, request_hash)",
			"CREATE INDEX IF NOT EXISTS idx_batch_job_items_failed_cover ON batch_job_items(batch_job_id, status, error_code, run_id, stage_id, request_hash) WHERE status IN ('failed', 'cancelled')",
			"CREATE INDEX IF NOT EXISTS idx_batch_job_items_supersede_cover ON batch_job_items(run_id, stage_id, status, request_hash, batch_job_id)",
		);
	}
	for (const sql of statements) {
		await client.execute(sql);
	}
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

	if (prSql) {
		const prInfo = await client.execute("PRAGMA table_info(pipeline_runs)");
		if (!prInfo.rows.some((r) => String(r.name) === "batch_mode")) {
			await client.execute(
				"ALTER TABLE pipeline_runs ADD COLUMN batch_mode TEXT",
			);
		}
	}

	const needPr = Boolean(prSql) && !prSql.includes("'waiting_batch'");
	const needPsr =
		Boolean(psrSql) &&
		(!psrSql.includes("'waiting_batch'") ||
			!psrSql.includes("'waiting_barrier'") ||
			!psrSql.includes("'barrier'"));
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
					batch_mode             TEXT,
					parent_pipeline_run_id TEXT,
					stats_json             TEXT,
					error                  TEXT,
					git_sha                TEXT,
					started_at             TEXT NOT NULL DEFAULT (${ts}),
					finished_at            TEXT
				);
				INSERT INTO pipeline_runs_rebuild_new (
					pipeline_run_id, pipeline_hash, pipeline_id, kind, status, dataset_ref,
					mode, on_check_fail, concurrency, items_total, batch_mode, parent_pipeline_run_id,
					stats_json, error, git_sha, started_at, finished_at
				)
				SELECT
					pipeline_run_id, pipeline_hash, pipeline_id, kind, status, dataset_ref,
					mode, on_check_fail, concurrency, items_total, batch_mode, parent_pipeline_run_id,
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

/** Idempotent additive migration for transactional outbox columns on `batch_jobs`. */
async function migrateBatchOutboxColumns(client: Client): Promise<void> {
	const info = await client.execute("PRAGMA table_info(batch_jobs)");
	if (info.rows.length === 0) return;
	const cols = new Set(info.rows.map((r) => String(r.name)));
	const additions: Array<[string, string]> = [
		["idempotency_key", "TEXT"],
		["submit_lease_epoch", "INTEGER"],
		["submit_claimed_at", "TEXT"],
		["submit_attempts", "INTEGER NOT NULL DEFAULT 0"],
		["next_submit_at", "TEXT"],
		["superseded_at", "TEXT"],
	];
	for (const [col, def] of additions) {
		if (!cols.has(col)) {
			await client.execute(`ALTER TABLE batch_jobs ADD COLUMN ${col} ${def}`);
		}
	}
	await client.execute(
		"CREATE INDEX IF NOT EXISTS idx_batch_jobs_outbox ON batch_jobs(status, next_submit_at, created_at)",
	);
}

/**
 * Idempotent migration for Controller v2 columns (`lock_key`, `attempt_seq`,
 * `spec_generation`, `observed_generation`, `spawned_at` on `orchestrator_jobs`,
 * deduplication columns on `controller_events`, and rebuild of `orchestrator_jobs`
 * CHECK constraints when `'network_wait'` or `'batch_sync'` are missing).
 */
async function migrateOrchestratorV2Schema(client: Client): Promise<void> {
	const jobsInfo = await client.execute("PRAGMA table_info(orchestrator_jobs)");
	if (jobsInfo.rows.length > 0) {
		const jobCols = new Set(jobsInfo.rows.map((r) => String(r.name)));
		const jobAdditions: Array<[string, string]> = [
			["lock_key", "TEXT"],
			["attempt_seq", "INTEGER NOT NULL DEFAULT 0"],
			["spec_generation", "INTEGER NOT NULL DEFAULT 1"],
			["observed_generation", "INTEGER NOT NULL DEFAULT 0"],
			["spawned_at", "TEXT"],
		];
		for (const [col, def] of jobAdditions) {
			if (!jobCols.has(col)) {
				await client.execute(
					`ALTER TABLE orchestrator_jobs ADD COLUMN ${col} ${def}`,
				);
			}
		}

		const sqlRes = await client.execute(
			"SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'orchestrator_jobs'",
		);
		const ddl = String(sqlRes.rows[0]?.sql ?? "");
		if (
			ddl &&
			(!ddl.includes("'network_wait'") || !ddl.includes("'batch_sync'"))
		) {
			const ts = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
			const checkIn = (col: string, vals: readonly string[]) =>
				`CHECK (${col} IN (${vals.map((v) => `'${v}'`).join(",")}))`;
			await client.execute("PRAGMA foreign_keys = OFF");
			try {
				await client.executeMultiple(`
					DROP TABLE IF EXISTS orchestrator_jobs_rebuild_new;
					CREATE TABLE orchestrator_jobs_rebuild_new (
						job_id               TEXT PRIMARY KEY,
						parent_job_id        TEXT REFERENCES orchestrator_jobs(job_id),
						kind                 TEXT NOT NULL ${checkIn("kind", ORCHESTRATOR_JOB_KINDS)},
						desired_state        TEXT NOT NULL DEFAULT 'running' ${checkIn("desired_state", ORCHESTRATOR_DESIRED_STATES)},
						target_id            TEXT NOT NULL,
						expected_hash        TEXT,
						priority             INTEGER NOT NULL DEFAULT 0,
						max_crashes          INTEGER NOT NULL DEFAULT 5,
						spec_json            TEXT NOT NULL CHECK (json_valid(spec_json)),
						phase                TEXT NOT NULL DEFAULT 'pending' ${checkIn("phase", ORCHESTRATOR_JOB_PHASES)},
						status_json          TEXT CHECK (status_json IS NULL OR json_valid(status_json)),
						run_id               TEXT REFERENCES runs(run_id),
						matrix_id            TEXT,
						pipeline_run_id      TEXT REFERENCES pipeline_runs(pipeline_run_id),
						item_key             TEXT,
						stage_id             TEXT,
						lock_key             TEXT,
						attempt_seq          INTEGER NOT NULL DEFAULT 0,
						spec_generation      INTEGER NOT NULL DEFAULT 1,
						observed_generation  INTEGER NOT NULL DEFAULT 0,
						spawned_at           TEXT,
						lease_epoch          INTEGER,
						worker_id            TEXT,
						worker_pid           INTEGER,
						worker_generation    INTEGER NOT NULL DEFAULT 0,
						heartbeat_at         TEXT,
						last_progress_at     TEXT,
						crash_count          INTEGER NOT NULL DEFAULT 0,
						next_retry_at        TEXT,
						last_exit_code       INTEGER,
						last_exit_signal     TEXT,
						error                TEXT,
						created_at           TEXT NOT NULL DEFAULT (${ts}),
						updated_at           TEXT NOT NULL DEFAULT (${ts}),
						started_at           TEXT,
						finished_at          TEXT
					);
					INSERT INTO orchestrator_jobs_rebuild_new (
						job_id, parent_job_id, kind, desired_state, target_id, expected_hash,
						priority, max_crashes, spec_json, phase, status_json, run_id, matrix_id,
						pipeline_run_id, item_key, stage_id, lock_key, attempt_seq,
						spec_generation, observed_generation, spawned_at, lease_epoch,
						worker_id, worker_pid, worker_generation, heartbeat_at, last_progress_at,
						crash_count, next_retry_at, last_exit_code, last_exit_signal, error,
						created_at, updated_at, started_at, finished_at
					)
					SELECT
						job_id, parent_job_id, kind, desired_state, target_id, expected_hash,
						priority, max_crashes, spec_json, phase, status_json, run_id, matrix_id,
						pipeline_run_id, item_key, stage_id, lock_key,
						COALESCE(attempt_seq, 0), COALESCE(spec_generation, 1),
						COALESCE(observed_generation, 0), spawned_at, lease_epoch,
						worker_id, worker_pid, worker_generation, heartbeat_at, last_progress_at,
						crash_count, next_retry_at, last_exit_code, last_exit_signal, error,
						created_at, updated_at, started_at, finished_at
					FROM orchestrator_jobs;
					DROP TABLE orchestrator_jobs;
					ALTER TABLE orchestrator_jobs_rebuild_new RENAME TO orchestrator_jobs;
					CREATE INDEX IF NOT EXISTS idx_orch_jobs_reconcile
						ON orchestrator_jobs(phase, desired_state, next_retry_at, priority DESC, created_at ASC);
					CREATE INDEX IF NOT EXISTS idx_orch_jobs_parent
						ON orchestrator_jobs(parent_job_id, phase);
					CREATE INDEX IF NOT EXISTS idx_orch_jobs_run
						ON orchestrator_jobs(run_id) WHERE run_id IS NOT NULL;
					CREATE INDEX IF NOT EXISTS idx_orch_jobs_matrix
						ON orchestrator_jobs(matrix_id) WHERE matrix_id IS NOT NULL;
					CREATE INDEX IF NOT EXISTS idx_orch_jobs_pipeline
						ON orchestrator_jobs(pipeline_run_id, stage_id) WHERE pipeline_run_id IS NOT NULL;
				`);
			} finally {
				await client.execute("PRAGMA foreign_keys = ON");
			}
		}
		await client.execute(
			"CREATE INDEX IF NOT EXISTS idx_orch_jobs_lock_key ON orchestrator_jobs(lock_key, phase) WHERE lock_key IS NOT NULL",
		);
	}

	const evInfo = await client.execute("PRAGMA table_info(controller_events)");
	if (evInfo.rows.length > 0) {
		const evCols = new Set(evInfo.rows.map((r) => String(r.name)));
		const evAdditions: Array<[string, string]> = [
			["fingerprint", "TEXT"],
			["repeat_count", "INTEGER NOT NULL DEFAULT 1"],
			["last_seen_at", "TEXT"],
		];
		for (const [col, def] of evAdditions) {
			if (!evCols.has(col)) {
				await client.execute(
					`ALTER TABLE controller_events ADD COLUMN ${col} ${def}`,
				);
			}
		}
		await client.execute(
			"CREATE INDEX IF NOT EXISTS idx_controller_events_fp ON controller_events(epoch, fingerprint, event_id DESC) WHERE fingerprint IS NOT NULL",
		);
	}
}
