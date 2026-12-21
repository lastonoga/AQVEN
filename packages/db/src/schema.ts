/**
 * Platform DB schema. Single SQLite (LibSQL) database, WAL mode.
 * Append-only: content fields are never updated; only lifecycle fields
 * (status, finished_at, output) change on the row written at start.
 * See docs/probe-harness-architecture.md §3.
 *
 * Every fixed-vocabulary CHECK constraint is built from the enum lists
 * in ./enums — extend the vocabulary there, never by editing literals
 * inside this DDL.
 */
import {
	ATTEMPT_STATUSES,
	BATCH_ITEM_STATUSES,
	BATCH_JOB_STATUSES,
	CHECK_STATUSES,
	CONTROLLER_LOG_COMPONENTS,
	CONTROLLER_LOG_LEVELS,
	CONTROLLER_TRANSPORTS,
	DEFINITION_KINDS,
	GOLDEN_SET_STATUSES,
	NOTE_KINDS,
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
	VERDICTS,
	checkIn,
} from "./enums";

export const PLATFORM_SCHEMA_VERSION = 1;

const TS = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

/** Also used by the additive migration for databases created before reports.
 * One persistence model for every derived report (owner 2026-11-24): the
 * report kind scopes the row — matrix_id for "matrix", run_id for
 * "run_golden". */
export const STABILITY_REPORTS_DDL = `
CREATE TABLE IF NOT EXISTS stability_reports (
  scope_id    TEXT PRIMARY KEY,
  report_kind TEXT NOT NULL ${checkIn("report_kind", REPORT_KINDS)},
  probe_id    TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  report_json TEXT NOT NULL CHECK (json_valid(report_json)),
  fingerprint_inputs_json TEXT,
  computed_at TEXT NOT NULL DEFAULT (${TS})
);
CREATE INDEX IF NOT EXISTS idx_stability_reports_probe ON stability_reports(probe_id);
`;

/** Owner decision §8.5 (24.11): acceptance is a SEPARATE append-only entity
 * (reviewer/acceptedAt/rationale/smokeRunId/probeHash/dataset), not only the
 * ui_smoke_accepted event. The launch gate reads the latest record for the
 * probe_hash + dataset; the event stays as the audit trail. */
export const ACCEPTANCE_DDL = `
CREATE TABLE IF NOT EXISTS acceptance (
  acceptance_id TEXT PRIMARY KEY,
  probe_id      TEXT NOT NULL,
  probe_hash    TEXT NOT NULL,
  dataset_ref   TEXT NOT NULL,
  smoke_run_id  TEXT NOT NULL REFERENCES runs(run_id),
  reviewer      TEXT NOT NULL,
  rationale     TEXT NOT NULL,
  accepted_at   TEXT NOT NULL DEFAULT (${TS})
);
CREATE INDEX IF NOT EXISTS idx_acceptance_gate ON acceptance(probe_id, probe_hash, dataset_ref, accepted_at DESC);
`;

/** Created only by the migration: on pre-scope databases the column does not
 * exist yet when PLATFORM_DDL runs, so this index cannot be part of it. */
export const STABILITY_REPORTS_KIND_INDEX_DDL = `
CREATE INDEX IF NOT EXISTS idx_stability_reports_kind ON stability_reports(report_kind);
`;

/** Write-through embedding vectors (owner WRITE-perf, 25.11.2026): the first
 * report computation persists the vectors it paid for; recompute reuses them
 * (no embedder call, deterministic reports). Keyed by embedder identity
 * (model label + implementation source hash) and text hash — never shared
 * across models. Additive: readers on pre-migration DBs simply miss. */
export const EMBEDDING_CACHE_DDL = `
CREATE TABLE IF NOT EXISTS embedding_cache (
  embedder_key TEXT NOT NULL,
  text_hash    TEXT NOT NULL,
  vector_json  TEXT NOT NULL,
  created_at   TEXT NOT NULL DEFAULT (${TS}),
  PRIMARY KEY (embedder_key, text_hash)
);
`;

export const PIPELINE_DDL = `
CREATE TABLE IF NOT EXISTS pipeline_runs (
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
  started_at             TEXT NOT NULL DEFAULT (${TS}),
  finished_at            TEXT
);
CREATE INDEX IF NOT EXISTS idx_pipeline_runs_pipeline ON pipeline_runs(pipeline_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_pipeline_runs_status ON pipeline_runs(status, started_at DESC);

CREATE TABLE IF NOT EXISTS pipeline_stage_results (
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
  started_at          TEXT NOT NULL DEFAULT (${TS}),
  finished_at         TEXT,
  PRIMARY KEY (run_id, stage_id)
);
CREATE INDEX IF NOT EXISTS idx_pipeline_stage_results_campaign ON pipeline_stage_results(pipeline_run_id, stage_id);
CREATE INDEX IF NOT EXISTS idx_psr_status_run ON pipeline_stage_results(status, pipeline_run_id, run_id);

CREATE TABLE IF NOT EXISTS pipeline_acceptance (
  acceptance_id          TEXT PRIMARY KEY,
  pipeline_id            TEXT NOT NULL,
  pipeline_hash          TEXT NOT NULL,
  dataset_ref            TEXT NOT NULL,
  smoke_pipeline_run_id  TEXT NOT NULL REFERENCES pipeline_runs(pipeline_run_id),
  reviewer               TEXT NOT NULL,
  rationale              TEXT NOT NULL,
  accepted_at            TEXT NOT NULL DEFAULT (${TS})
);
CREATE INDEX IF NOT EXISTS idx_pipeline_acceptance_gate
  ON pipeline_acceptance(pipeline_id, pipeline_hash, dataset_ref, accepted_at DESC);
`;

export const BATCH_DDL = `
CREATE TABLE IF NOT EXISTS batch_jobs (
  batch_job_id        TEXT PRIMARY KEY,
  pipeline_run_id     TEXT NOT NULL REFERENCES pipeline_runs(pipeline_run_id),
  pipeline_id         TEXT NOT NULL,
  stage_id            TEXT NOT NULL,
  wave_index          INTEGER NOT NULL DEFAULT 1,
  transport_id        TEXT NOT NULL,
  external_batch_id   TEXT,
  endpoint            TEXT NOT NULL,
  model_requested     TEXT NOT NULL,
  batch_model_id      TEXT NOT NULL,
  provider_pin        TEXT,
  status              TEXT NOT NULL ${checkIn("status", BATCH_JOB_STATUSES)},
  total_requests      INTEGER NOT NULL,
  completed_requests  INTEGER NOT NULL DEFAULT 0,
  failed_requests     INTEGER NOT NULL DEFAULT 0,
  media_items_count   INTEGER NOT NULL DEFAULT 0,
  payload_bytes       INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd  REAL,
  actual_cost_usd     REAL,
  error               TEXT,
  metadata_json       TEXT,
  idempotency_key     TEXT,
  submit_lease_epoch  INTEGER,
  submit_claimed_at   TEXT,
  submit_attempts     INTEGER NOT NULL DEFAULT 0,
  next_submit_at      TEXT,
  superseded_at       TEXT,
  created_at          TEXT NOT NULL DEFAULT (${TS}),
  submitted_at        TEXT,
  last_polled_at      TEXT,
  completed_at        TEXT,
  expires_at          TEXT
);
CREATE INDEX IF NOT EXISTS idx_batch_jobs_pipeline ON batch_jobs(pipeline_run_id, stage_id, created_at);
CREATE INDEX IF NOT EXISTS idx_batch_jobs_status ON batch_jobs(status, created_at);
CREATE INDEX IF NOT EXISTS idx_batch_jobs_external ON batch_jobs(transport_id, external_batch_id);

CREATE TABLE IF NOT EXISTS batch_job_items (
  batch_job_id        TEXT NOT NULL REFERENCES batch_jobs(batch_job_id),
  custom_id           TEXT NOT NULL,
  pipeline_run_id     TEXT NOT NULL REFERENCES pipeline_runs(pipeline_run_id),
  run_id              TEXT NOT NULL REFERENCES runs(run_id),
  item_key            TEXT NOT NULL,
  stage_id            TEXT NOT NULL,
  request_hash        TEXT NOT NULL,
  agent_name          TEXT,
  model_requested     TEXT NOT NULL,
  has_media           INTEGER NOT NULL DEFAULT 0,
  status              TEXT NOT NULL ${checkIn("status", BATCH_ITEM_STATUSES)},
  request_json        TEXT NOT NULL,
  response_json       TEXT,
  usage_json          TEXT,
  error_code          TEXT,
  error_message       TEXT,
  created_at          TEXT NOT NULL DEFAULT (${TS}),
  completed_at        TEXT,
  PRIMARY KEY (batch_job_id, custom_id)
);
CREATE INDEX IF NOT EXISTS idx_batch_job_items_lookup ON batch_job_items(run_id, stage_id, request_hash);
CREATE INDEX IF NOT EXISTS idx_batch_job_items_campaign ON batch_job_items(pipeline_run_id, stage_id, status);
CREATE INDEX IF NOT EXISTS idx_batch_job_items_job_cover ON batch_job_items(batch_job_id, status, run_id, stage_id, request_hash);
CREATE INDEX IF NOT EXISTS idx_batch_job_items_failed_cover ON batch_job_items(batch_job_id, status, error_code, run_id, stage_id, request_hash) WHERE status IN ('failed', 'cancelled');
CREATE INDEX IF NOT EXISTS idx_batch_job_items_supersede_cover ON batch_job_items(run_id, stage_id, status, request_hash, batch_job_id);

CREATE TABLE IF NOT EXISTS batch_sync_calls (
  run_id          TEXT NOT NULL REFERENCES runs(run_id),
  stage_id        TEXT NOT NULL,
  call_hash       TEXT NOT NULL,
  pipeline_run_id TEXT NOT NULL REFERENCES pipeline_runs(pipeline_run_id),
  item_key        TEXT NOT NULL,
  agent_name      TEXT,
  model_requested TEXT NOT NULL,
  result_json     TEXT NOT NULL CHECK (json_valid(result_json)),
  created_at      TEXT NOT NULL DEFAULT (${TS}),
  PRIMARY KEY (run_id, stage_id, call_hash)
);
CREATE INDEX IF NOT EXISTS idx_batch_sync_calls_campaign ON batch_sync_calls(pipeline_run_id, stage_id);
`;

export const PLATFORM_DDL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS definitions (
  hash         TEXT PRIMARY KEY,
  kind         TEXT NOT NULL ${checkIn("kind", DEFINITION_KINDS)},
  id           TEXT NOT NULL,
  version      TEXT NOT NULL,
  content_json TEXT NOT NULL,
  graph_json   TEXT,
  created_at   TEXT NOT NULL DEFAULT (${TS})
);
CREATE INDEX IF NOT EXISTS idx_definitions_id ON definitions(id);

CREATE TABLE IF NOT EXISTS runs (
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
  started_at            TEXT NOT NULL DEFAULT (${TS}),
  finished_at           TEXT
);
CREATE INDEX IF NOT EXISTS idx_runs_probe ON runs(probe_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_matrix ON runs(matrix_id);
CREATE INDEX IF NOT EXISTS idx_runs_gate ON runs(probe_hash, kind, status);
CREATE INDEX IF NOT EXISTS idx_runs_status_pipeline ON runs(status, pipeline_run_id, run_id);

CREATE TABLE IF NOT EXISTS run_inputs (
  run_id     TEXT PRIMARY KEY REFERENCES runs(run_id),
  input_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS steps (
  step_row_id           TEXT PRIMARY KEY,
  run_id                TEXT NOT NULL REFERENCES runs(run_id),
  step_id               TEXT NOT NULL,
  step_type             TEXT NOT NULL,
  name                  TEXT,
  parent_step_row_id    TEXT,
  stage_id              TEXT,
  pass_id               TEXT,
  superseded_by_pass_id TEXT,
  status                TEXT NOT NULL ${checkIn("status", STEP_STATUSES)},
  input_json            TEXT,
  output_json           TEXT,
  error                 TEXT,
  started_at            TEXT NOT NULL DEFAULT (${TS}),
  finished_at           TEXT
);
CREATE INDEX IF NOT EXISTS idx_steps_run ON steps(run_id);
CREATE INDEX IF NOT EXISTS idx_steps_run_status ON steps(run_id, status);

CREATE TABLE IF NOT EXISTS attempts (
  attempt_id            TEXT PRIMARY KEY,
  run_id                TEXT NOT NULL REFERENCES runs(run_id),
  step_row_id           TEXT REFERENCES steps(step_row_id),
  stage_id              TEXT,
  pass_id               TEXT,
  superseded_by_pass_id TEXT,
  stage                 TEXT,
  item_key              TEXT,
  agent_name            TEXT,
  model_requested       TEXT,
  model_observed        TEXT,
  provider_observed     TEXT,
  attempt_seq           INTEGER NOT NULL,
  status                TEXT NOT NULL ${checkIn("status", ATTEMPT_STATUSES)},
  input_json            TEXT,
  prompt                TEXT,
  model_messages        TEXT,
  raw_output            TEXT,
  parsed_output         TEXT,
  finish_reason         TEXT,
  error                 TEXT,
  error_details_json    TEXT,
  usage_json            TEXT,
  started_at            TEXT NOT NULL DEFAULT (${TS}),
  duration_ms           INTEGER
);
CREATE INDEX IF NOT EXISTS idx_attempts_run ON attempts(run_id);
CREATE INDEX IF NOT EXISTS idx_attempts_run_status ON attempts(run_id, status, attempt_seq);
CREATE INDEX IF NOT EXISTS idx_attempts_step_row ON attempts(step_row_id) WHERE step_row_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_attempts_item ON attempts(run_id, stage, item_key);

CREATE TABLE IF NOT EXISTS metrics (
  run_id     TEXT NOT NULL REFERENCES runs(run_id),
  name       TEXT NOT NULL,
  value_json TEXT NOT NULL,
  PRIMARY KEY (run_id, name)
);

CREATE TABLE IF NOT EXISTS artifacts (
  run_id     TEXT NOT NULL REFERENCES runs(run_id),
  name       TEXT NOT NULL,
  json       TEXT NOT NULL,
  result_hash TEXT,
  created_at TEXT NOT NULL DEFAULT (${TS}),
  PRIMARY KEY (run_id, name)
);

CREATE TABLE IF NOT EXISTS checks (
  check_id     TEXT PRIMARY KEY,
  run_id       TEXT NOT NULL REFERENCES runs(run_id),
  name         TEXT NOT NULL,
  status       TEXT NOT NULL ${checkIn("status", CHECK_STATUSES)},
  details_json TEXT,
  created_at   TEXT NOT NULL DEFAULT (${TS})
);
CREATE INDEX IF NOT EXISTS idx_checks_run ON checks(run_id);

CREATE TABLE IF NOT EXISTS run_events (
  event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id       TEXT NOT NULL REFERENCES runs(run_id),
  type         TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at   TEXT NOT NULL DEFAULT (${TS})
);
CREATE INDEX IF NOT EXISTS idx_events_run ON run_events(run_id, event_id);

-- Run notes: auto (metric/check deltas vs previous done run) and human
-- (research hypothesis/decision). The note chain per probe id serves as
-- iterative working memory across experiments.
CREATE TABLE IF NOT EXISTS run_notes (
  note_id    TEXT PRIMARY KEY,
  run_id     TEXT NOT NULL REFERENCES runs(run_id),
  kind       TEXT NOT NULL ${checkIn("kind", NOTE_KINDS)},
  text       TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (${TS})
);
CREATE INDEX IF NOT EXISTS idx_notes_run ON run_notes(run_id);

CREATE TABLE IF NOT EXISTS verdicts (
  verdict_id      TEXT PRIMARY KEY,
  target_kind     TEXT NOT NULL,
  target_key      TEXT NOT NULL,
  run_id          TEXT REFERENCES runs(run_id),
  verdict         TEXT NOT NULL ${checkIn("verdict", VERDICTS)},
  candidate_json  TEXT,
  correction_json TEXT,
  rationale       TEXT,
  created_at      TEXT NOT NULL DEFAULT (${TS})
);
CREATE INDEX IF NOT EXISTS idx_verdicts_target ON verdicts(target_kind, target_key);

CREATE TABLE IF NOT EXISTS golden_sets (
  golden_id   TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  version     INTEGER NOT NULL,
  status      TEXT NOT NULL ${checkIn("status", GOLDEN_SET_STATUSES)},
  created_at  TEXT NOT NULL DEFAULT (${TS}),
  UNIQUE (name, version)
);

CREATE TABLE IF NOT EXISTS golden_items (
  golden_id         TEXT NOT NULL REFERENCES golden_sets(golden_id),
  item_key          TEXT NOT NULL,
  payload_json      TEXT NOT NULL,
  source_verdict_id TEXT REFERENCES verdicts(verdict_id),
  PRIMARY KEY (golden_id, item_key)
);

-- Derived stability reports (matrix + run-vs-golden) are persisted by
-- lifecycle hooks. The UIs read this table instead of recomputing embeddings
-- during page loads.
${STABILITY_REPORTS_DDL}

-- Owner smoke acceptance (§8.5): the launch gate entity.
${ACCEPTANCE_DDL}

-- First-class pipelines & stage metrics/checks.
${PIPELINE_DDL}

-- Durable provider batch jobs & content-addressed batch items.
${BATCH_DDL}
`;

export const ORCHESTRATOR_DDL = `
CREATE TABLE IF NOT EXISTS controller_lease (
  lease_key          TEXT PRIMARY KEY CHECK (lease_key = 'singleton'),
  controller_id      TEXT NOT NULL,
  epoch              INTEGER NOT NULL DEFAULT 1,
  pid                INTEGER NOT NULL,
  start_signature    TEXT,
  transport          TEXT NOT NULL ${checkIn("transport", CONTROLLER_TRANSPORTS)},
  endpoint           TEXT NOT NULL,
  auth_token_hash    TEXT NOT NULL,
  code_generation    INTEGER NOT NULL DEFAULT 1,
  definitions_stamp  TEXT,
  acquired_at        TEXT NOT NULL DEFAULT (${TS}),
  heartbeat_at       TEXT NOT NULL DEFAULT (${TS}),
  expires_at         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS orchestrator_jobs (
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
  created_at           TEXT NOT NULL DEFAULT (${TS}),
  updated_at           TEXT NOT NULL DEFAULT (${TS}),
  started_at           TEXT,
  finished_at          TEXT
);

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

CREATE TABLE IF NOT EXISTS controller_events (
  event_id         INTEGER PRIMARY KEY AUTOINCREMENT,
  controller_id    TEXT NOT NULL,
  epoch            INTEGER NOT NULL DEFAULT 1,
  level            TEXT NOT NULL ${checkIn("level", CONTROLLER_LOG_LEVELS)},
  component        TEXT NOT NULL ${checkIn("component", CONTROLLER_LOG_COMPONENTS)},
  action           TEXT NOT NULL,
  message          TEXT NOT NULL,
  fingerprint      TEXT,
  repeat_count     INTEGER NOT NULL DEFAULT 1,
  last_seen_at     TEXT,
  job_id           TEXT,
  run_id           TEXT,
  pipeline_run_id  TEXT,
  worker_pid       INTEGER,
  details_json     TEXT CHECK (details_json IS NULL OR json_valid(details_json)),
  created_at       TEXT NOT NULL DEFAULT (${TS})
);

CREATE INDEX IF NOT EXISTS idx_controller_events_created
  ON controller_events(event_id DESC);
CREATE INDEX IF NOT EXISTS idx_controller_events_filter
  ON controller_events(component, level, event_id DESC);
CREATE INDEX IF NOT EXISTS idx_controller_events_job
  ON controller_events(job_id, event_id DESC) WHERE job_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS controller_incidents (
  incident_key        TEXT PRIMARY KEY,
  code                TEXT NOT NULL,
  severity            TEXT NOT NULL CHECK (severity IN ('critical', 'warning', 'info')),
  status              TEXT NOT NULL CHECK (status IN ('active', 'resolved')),
  target_type         TEXT NOT NULL,
  target_id           TEXT NOT NULL,
  pipeline_run_id     TEXT,
  run_id              TEXT,
  job_id              TEXT,
  batch_job_id        TEXT,
  summary             TEXT NOT NULL,
  details_json        TEXT CHECK (details_json IS NULL OR json_valid(details_json)),
  auto_healing_action TEXT,
  suggested_action    TEXT,
  occurrences         INTEGER NOT NULL DEFAULT 1,
  detected_at         TEXT NOT NULL DEFAULT (${TS}),
  last_transition_at  TEXT NOT NULL DEFAULT (${TS}),
  updated_at          TEXT NOT NULL DEFAULT (${TS}),
  resolved_at         TEXT
);

CREATE INDEX IF NOT EXISTS idx_controller_incidents_active
  ON controller_incidents(status, severity, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_controller_incidents_pipeline
  ON controller_incidents(pipeline_run_id, status) WHERE pipeline_run_id IS NOT NULL;
`;
