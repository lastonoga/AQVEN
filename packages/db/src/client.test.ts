import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createClient } from "@libsql/client";
import { createPlatformDb } from "./client";

test("createPlatformDb migrates legacy CHECK constraints for pipeline definitions and suspended runs/steps without breaking child foreign keys", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-db-mig-"));
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;

		const legacy = createClient({ url: dbUrl });
		await legacy.execute("PRAGMA foreign_keys = ON");
		await legacy.executeMultiple(`
			CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
			CREATE TABLE definitions (
				hash TEXT PRIMARY KEY,
				kind TEXT NOT NULL CHECK (kind IN ('probe', 'agent')),
				id TEXT NOT NULL,
				version TEXT NOT NULL,
				content_json TEXT NOT NULL,
				graph_json TEXT,
				created_at TEXT NOT NULL DEFAULT '2026-11-20T00:00:00.000Z'
			);
			CREATE TABLE runs (
				run_id TEXT PRIMARY KEY,
				probe_hash TEXT NOT NULL REFERENCES definitions(hash),
				probe_id TEXT NOT NULL,
				kind TEXT NOT NULL CHECK (kind IN ('smoke', 'full')),
				status TEXT NOT NULL CHECK (status IN ('running', 'evaluating', 'done', 'error', 'aborted')),
				dataset_ref TEXT NOT NULL,
				input_hash TEXT NOT NULL,
				matrix_id TEXT,
				variant_json TEXT,
				model_requested TEXT,
				resolved_policy_json TEXT NOT NULL,
				stats_json TEXT,
				error TEXT,
				git_sha TEXT,
				started_at TEXT NOT NULL DEFAULT '2026-11-20T00:00:00.000Z',
				finished_at TEXT
			);
			CREATE TABLE run_inputs (
				run_id TEXT PRIMARY KEY REFERENCES runs(run_id),
				input_json TEXT NOT NULL
			);
			CREATE TABLE steps (
				step_row_id TEXT PRIMARY KEY,
				run_id TEXT NOT NULL REFERENCES runs(run_id),
				step_id TEXT NOT NULL,
				step_type TEXT NOT NULL,
				name TEXT,
				parent_step_row_id TEXT,
				status TEXT NOT NULL CHECK (status IN ('running', 'success', 'error', 'skipped')),
				input_json TEXT,
				output_json TEXT,
				error TEXT,
				started_at TEXT NOT NULL DEFAULT '2026-11-20T00:00:00.000Z',
				finished_at TEXT
			);
			CREATE TABLE attempts (
				attempt_id TEXT PRIMARY KEY,
				run_id TEXT NOT NULL REFERENCES runs(run_id),
				step_row_id TEXT REFERENCES steps(step_row_id),
				stage TEXT,
				item_key TEXT,
				model_requested TEXT,
				model_observed TEXT,
				provider_observed TEXT,
				attempt_seq INTEGER NOT NULL,
				status TEXT NOT NULL CHECK (status IN ('running', 'ok', 'error', 'retried')),
				input_json TEXT,
				prompt TEXT,
				model_messages TEXT,
				raw_output TEXT,
				parsed_output TEXT,
				finish_reason TEXT,
				error TEXT,
				usage_json TEXT,
				started_at TEXT NOT NULL DEFAULT '2026-11-20T00:00:00.000Z',
				duration_ms INTEGER
			);
			CREATE TABLE checks (
				check_id TEXT PRIMARY KEY,
				run_id TEXT NOT NULL REFERENCES runs(run_id),
				name TEXT NOT NULL,
				status TEXT NOT NULL CHECK (status IN ('passed', 'failed', 'skipped')),
				details_json TEXT,
				created_at TEXT NOT NULL DEFAULT '2026-11-20T00:00:00.000Z'
			);
			CREATE TABLE artifacts (
				run_id TEXT NOT NULL REFERENCES runs(run_id),
				name TEXT NOT NULL,
				json TEXT NOT NULL,
				created_at TEXT NOT NULL DEFAULT '2026-11-20T00:00:00.000Z',
				PRIMARY KEY (run_id, name)
			);
			CREATE TABLE verdicts (
				verdict_id TEXT PRIMARY KEY,
				target_kind TEXT NOT NULL,
				target_key TEXT NOT NULL,
				run_id TEXT REFERENCES runs(run_id),
				verdict TEXT NOT NULL CHECK (verdict IN ('keep', 'drop', 'fix')),
				correction_json TEXT,
				rationale TEXT,
				created_at TEXT NOT NULL DEFAULT '2026-11-20T00:00:00.000Z'
			);
			CREATE TABLE acceptance (
				acceptance_id TEXT PRIMARY KEY,
				probe_id TEXT NOT NULL,
				probe_hash TEXT NOT NULL,
				dataset_ref TEXT NOT NULL,
				smoke_run_id TEXT NOT NULL REFERENCES runs(run_id),
				reviewer TEXT NOT NULL,
				rationale TEXT NOT NULL,
				accepted_at TEXT NOT NULL DEFAULT '2026-11-20T00:00:00.000Z'
			);

			INSERT INTO definitions (hash, kind, id, version, content_json)
			VALUES ('hash-probe-1', 'probe', 'demo.probe', '1.0.0', '{}');
			INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash, resolved_policy_json)
			VALUES ('run-1', 'hash-probe-1', 'demo.probe', 'smoke', 'done', 'ds', 'ih', '{}');
			INSERT INTO run_inputs (run_id, input_json) VALUES ('run-1', '{}');
			INSERT INTO steps (step_row_id, run_id, step_id, step_type, status)
			VALUES ('step-1', 'run-1', 'extract', 'agent', 'success');
			INSERT INTO attempts (attempt_id, run_id, step_row_id, attempt_seq, status)
			VALUES ('att-1', 'run-1', 'step-1', 1, 'ok');
			INSERT INTO checks (check_id, run_id, name, status)
			VALUES ('chk-1', 'run-1', 'cov', 'passed');
			INSERT INTO acceptance (acceptance_id, probe_id, probe_hash, dataset_ref, smoke_run_id, reviewer, rationale)
			VALUES ('acc-1', 'demo.probe', 'hash-probe-1', 'ds', 'run-1', 'owner', 'ok');
		`);
		legacy.close();

		const db = await createPlatformDb(dbUrl);
		try {
			const fkCheck = await db.execute("PRAGMA foreign_key_check");
			assert.equal(fkCheck.rows.length, 0);

			const schemas = await db.execute(
				"SELECT name, sql FROM sqlite_master WHERE type = 'table'",
			);
			for (const row of schemas.rows) {
				assert.equal(String(row.sql).includes("_rebuild_new"), false);
			}

			await db.execute({
				sql: `INSERT INTO definitions (hash, kind, id, version, content_json)
				      VALUES ('hash-pipe-1', 'pipeline', 'demo.pipeline', '1.0.0', '{}')`,
				args: [],
			});
			await db.execute({
				sql: `INSERT INTO pipeline_runs (
				        pipeline_run_id, pipeline_hash, pipeline_id, kind, status,
				        dataset_ref, mode, on_check_fail, concurrency, items_total
				      )
				      VALUES ('pr-1', 'hash-pipe-1', 'demo.pipeline', 'smoke', 'suspended', 'ds', 'settle', 'block', 2, 1)`,
				args: [],
			});
			await db.execute({
				sql: `INSERT INTO runs (
				        run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
				        pipeline_run_id, pipeline_id, item_key, item_label, suspend_json,
				        resolved_policy_json
				      )
				      VALUES ('run-2', 'hash-pipe-1', 'demo.pipeline', 'smoke', 'suspended', 'ds', 'ih2',
				        'pr-1', 'demo.pipeline', 'item-1', 'Item 1', '{"reason":"blocked"}', '{}')`,
				args: [],
			});
			await db.execute({
				sql: `INSERT INTO steps (step_row_id, run_id, step_id, step_type, status)
				      VALUES ('step-2', 'run-2', 'site.collect', 'probe', 'suspended')`,
				args: [],
			});
			await db.execute({
				sql: `INSERT INTO pipeline_stage_results (
				        pipeline_run_id, run_id, item_key, stage_id, node_kind,
				        probe_id, status, checks_json, metrics_json
				      )
				      VALUES ('pr-1', 'run-2', 'item-1', 'site.collect', 'probe', 'site.collect', 'suspended', '[]', '{}')`,
				args: [],
			});

			const fkCheckAfter = await db.execute("PRAGMA foreign_key_check");
			assert.equal(fkCheckAfter.rows.length, 0);
		} finally {
			db.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
