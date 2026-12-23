# ToDo: Production Mode & Next Steps

AQVEN currently ships an end-to-end **local R&D and calibration workbench (`dev mode`)** alongside a self-healing Unified Controller, isolated Worker Pods, durable Asynchronous Batch Inference, and Human-in-the-Loop (HITL) orchestration.

This document defines the engineering roadmap for **AQVEN Production Mode (`aqven serve --prod`)** — turning the exact same verified `defineProbe` and `definePipeline` definitions into an always-on, authenticated, resource-bounded production runtime that external services can invoke over HTTP while operators manage HITL reviews, batches, and incidents in **AQVEN Studio**.

---

## Development Mode vs. Production Mode

| Axis | Development Mode (Current Default) | Production Mode (`--prod` Target) |
|---|---|---|
| **Code & Module Loading** | On-the-fly TypeScript via `tsx`, `withHotImportScope` (`module.registerHooks`), and `2.5s` filesystem mtime checks. | Pre-compiled, immutable JS bundle per release (`0` `tsx` startup overhead, `0` filesystem watchers, frozen `probe_hash` / `pipeline_hash`). |
| **Controller Lifecycle** | On-demand detached daemon (`ensureControllerRunning`) with `15 min` `DEFAULT_IDLE_TTL_MS` auto-shutdown and laptop sleep guards. | Always-on supervisor (`idleTtlMs = Infinity`), explicit container CPU/heap quotas, and bounded step-boundary **Graceful Drain** on `SIGTERM`. |
| **Ingestion & Integration** | File-driven CLI / Studio launches (`--dataset path/to/file.json`, local `prepareItems`). | Idempotent HTTP JSON ingestion (`POST /api/v1/pipelines/:id/enqueue` with `Idempotency-Key`), optional micro-batch windowing, and outbound **Webhooks**. |
| **Network & Security** | Loopback-only (`127.0.0.1`), unauthenticated local API & Studio, full dev mutation controls (`--force-danger`, Golden edits). | Configurable bind (`0.0.0.0` behind TLS/reverse proxy), Bearer API keys + Studio session auth, **RBAC** (`service` / `reviewer` / `admin`), and `--headless` API mode. |
| **Storage & Trace Retention** | Full raw prompt, `model_messages`, and intermediate step retention on disk (`.aqven/platform.db` + `.aqven/runs/*.steps/`), manual compaction. | Configurable `traceRetention` (`"errors_and_hitl" \| "minimal" \| "full"`), automatic background compaction/TTL GC in the Controller, and **S3 / R2 / MinIO** media blob adapter. |
| **Gates, Spend & Observability** | Interactive local `SmokeGate` (`pipeline_acceptance` table) and local log files (`.aqven/api.log`). | CI/release hash verification, hard financial circuit breakers (`maxCostUsdPerItem` / `maxCostUsdPerCampaign` / `maxDailySpendUsd`), `/api/livez`, `/api/readyz`, `/metrics` (Prometheus / OTel), and structured JSON `stdout` logs. |

---

## Phase 1: Single-Node Production Appliance (`aqven serve --prod`)

A single Docker container or VM with fast NVMe storage + SQLite WAL + optional S3/R2 object storage can orchestrate dozens of concurrent workflows and thousands of async provider batch requests without external broker dependencies.

### 1. Immutable Build & Frozen Release Execution
- [ ] **`aqven build` project compiler:** Bundle user `probes/`, `pipelines/`, shared modules, and `aqven.config.ts` into a deterministic build manifest (`dist/aqven-manifest.json`) with pre-computed `probe_hash` and `pipeline_hash` values.
- [ ] **Pure Node.js Worker Pods in `--prod`:** Spawn Worker Pods directly on `node` against compiled artifacts instead of `tsx --conditions=@aqven/source` (3–5x faster cold worker startup and lower per-pod RSS).
- [ ] **Disable runtime hot-import hooks:** Bypass `ensureFreshApiDefinitions` filesystem polling and `withHotImportScope` when running in `--prod`.
- [ ] **CI / Release Gate mode:** Allow production deployments to trust the pre-verified release manifest hash (verified in CI via `$0` `validate`, `test`, and approved benchmark gates) without requiring manual interactive `pipeline_acceptance` clicks on a fresh production database.

### 2. Always-On Controller Supervisor & Graceful Drain
- [ ] **Unified `aqven serve --prod` entrypoint:** Run the Unified Controller, JSON API, and optional Studio static server under a coordinated lifecycle with `idleTtlMs = Infinity`.
- [ ] **Graceful `SIGTERM` / Rolling-Deploy Drain:**
  - Transition controller state to `draining` on `SIGTERM` / `SIGINT` (reject new non-idempotent launches or queue them durably as `pending` for the next container).
  - Broadcast `drain` directive via `WorkerHeartbeatSidecar` so active Worker Pods finish their in-flight step checkpoint cleanly within `drainTimeoutMs` instead of aborting mid-stream and burning `CrashLoopBackOff` attempts or LLM tokens.
- [ ] **Container-aware resource governance:** Make `workerMaxOldSpaceMb` (currently `8192 MB` default), `maxConcurrentWorkers`, and V8 heap backpressure thresholds configurable via `aqven.config.ts` and environment variables (`AQVEN_WORKER_MAX_OLD_SPACE_MB`, `AQVEN_MAX_WORKERS`).

### 3. HTTP Payload Ingestion, Micro-Batching & Outbound Webhooks
- [ ] **Inline Payload Enqueue API (`POST /api/v1/pipelines/:id/enqueue` & `POST /api/v1/probes/:id/invoke`):**
  - Accept `{ items: [{ key, label?, input }], executionMode?: "sync" | "batch", webhookUrl?, metadata? }` directly in the HTTP request body without writing `--dataset` files to disk.
  - Enforce `Idempotency-Key` deduplication so upstream application retries never double-spend tokens.
- [ ] **Optional Micro-Batch Accumulation Window:** Allow high-throughput callers to push individual items continuously while AQVEN groups them into periodic async batch waves (`flushIntervalMs` / `minBatchSize`) for ~50% batch token discounts.
- [ ] **Signed Outbound Webhooks (HMAC-SHA256 + retry outbox):**
  - `item.completed` / `item.failed` — stream individual completed items back to the product backend immediately without waiting for the slowest item in a large campaign.
  - `pipeline.completed` / `pipeline.paused` — campaign-level settlement notifications.
  - `hitl.suspended` — notify human review channels (Slack, Telegram, internal ticketing) with a deep link to the Studio HITL card.
  - `incident.active` / `incident.resolved` — push level-triggered watchdog alerts (`CrashLoopBackOff`, `batch_failed_parked`, budget circuit breaker, provider outage).

### 4. Network Binding, Authentication & Role-Based Access Control (RBAC)
- [ ] **Explicit production host binding:** Support `--host 0.0.0.0` (with startup refusal if `--host` is non-loopback and authentication is unconfigured, unless `--allow-unauthenticated` is explicitly passed for private VPC sidecars).
- [ ] **Scoped Bearer Tokens & Studio Session Auth:**
  - **`service` role:** Enqueue runs/pipelines, poll run status, query `results`, and stream exports (`/api/v1/*`, `/api/pipeline-runs/:id/export`).
  - **`reviewer` role (HITL operator):** Read-only campaign visibility + permission to submit HITL decisions (`/api/pipeline-runs/:id/hitl/resume`, `/api/runs/:id/hitl/resume`); zero access to controller stop, batch cancel, or destructive retries.
  - **`admin` role:** Full operational controls (`pause`, `resume`, `stop`, `retry`, batch recovery, controller restart).
- [ ] **Lock down dev-only mutations in `--prod`:** Disable `--force-danger` hash overrides and in-place Golden dataset editing in production mode; support `--headless` to serve `/api/*` without mounting Studio static assets when UI is hosted separately.

### 5. Journal Slimming, Scheduled Compaction & S3 / R2 Blob Storage
- [ ] **Tiered Trace Retention (`traceRetention` in `aqven.config.ts`):**
  - `"full"` *(dev default)*: Persist every prompt, `model_messages` array, raw output, and intermediate step payload.
  - `"errors_and_hitl"` *(recommended prod default)*: For clean `done` items, persist final outputs, `checks`, `metrics`, token usage, cost, and compact lineage; retain full raw prompts, `model_messages`, and intermediate step bodies **only** for failed/retried attempts, failed checks, and HITL-suspended runs (~85–95% SQLite & disk write reduction).
  - `"minimal"`: Final item outputs + aggregate telemetry only (for strict PII / zero-retention compliance).
- [ ] **Automated Background Compaction & TTL Retention in Controller:**
  - Graduate the lossless compaction pipeline (`pruneSettledCheckpoints` on `voltagent_memory_workflow_states`, deduplicating settled `batch_job_items` request/response blobs, `.steps/*.json.zst` Zstandard compression, binary `embedding_cache` packing, and `PRAGMA wal_checkpoint(TRUNCATE)`) into a scheduled, non-blocking Controller maintenance job governed by `retention` TTL policies.
- [ ] **Pluggable S3 / Cloudflare R2 / MinIO Blob Store (`BlobStorageAdapter`):**
  - Offload content-addressed media blobs (`.aqven/blobs`) and exported archives to S3-compatible object storage.
  - Automatically reuse the same S3/R2 adapter to mint presigned `https://` URLs for `batch.stageMedia`, unlocking ~50% async batch discounts on multimodal vision/document stages without custom staging scripts.

### 6. Spend Circuit Breakers & Cloud-Native Observability
- [ ] **Hard Financial Guardrails (`budgets` in `aqven.config.ts`):**
  - Enforce `maxCostUsdPerItem`, `maxCostUsdPerCampaign`, and `maxDailySpendUsd` inside `LlmBroker` and `BatchSubmitter`.
  - Automatically transition runaway items/campaigns to `paused` and open a `critical` `budget_exceeded` incident before further tokens are spent.
- [ ] **Health Probes & Telemetry Endpoints:**
  - `GET /api/livez` (process event-loop responsiveness) and `GET /api/readyz` (active `controller_lease`, writable DB connection, minimum free disk headroom).
  - `GET /metrics` (Prometheus / OpenTelemetry counters and histograms for queue wait time, active slots per provider/model, token burn rate, batch wave latency, retry/fallback rates, and active incidents).
  - Structured JSON logging (`AQVEN_LOG_FORMAT=json`) with `pipelineRunId`, `runId`, `jobId`, `stageId`, and `workerId` correlation fields.
- [ ] **Reference Production Packaging:** Official multi-stage `Dockerfile`, `docker-compose.prod.yml` (with persistent `/data` volume, healthcheck, and graceful `stop_grace_period`), and deployment guide.

---

## Phase 2: Distributed Multi-Node Cluster (Horizontal Scale-Out)

When a single vertical machine is saturated by CPU/RAM-heavy workloads (for example, hundreds of concurrent headless browser crawlers or local media transcoders):

- [ ] **Remote Relational State Backend (PostgreSQL):** Implement Postgres drivers behind `@aqven/db`, `@aqven/journal`, and `JobStore` (`SELECT ... FOR UPDATE SKIP LOCKED` job claiming, advisory/row-level `controller_lease`).
- [ ] **Distributed `LlmBroker` Rate & Concurrency Coordination:** Share AIMD concurrency windows, RPM token buckets, and provider circuit-breaker states across stateless worker nodes (via the central Controller RPC over mTLS/TCP or Redis).
- [ ] **Remote Worker Pod Pool & Autoscaling:** Decouple `WorkerHost` from local `child_process.fork` so stateless worker containers on separate hosts can register, lease jobs by capability tags (e.g., `browser`, `gpu`, `default`), stream heartbeats, and read/write checkpoints via Postgres + S3.
