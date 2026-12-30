# Changelog

All notable changes to the `@aqven/*` platform are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.4.9] - 2026-12-30

### Added

- **Official MCP Registry Manifest & Automated OIDC Publishing (`@aqven/runtime`):**
  - Added root `server.json` (`io.github.lastonoga/aqven`, schema `2025-12-11`) and `"mcpName": "io.github.lastonoga/aqven"` in `@aqven/runtime/package.json` for discovery in the Official MCP Registry (`registry.modelcontextprotocol.io`), VS Code, GitHub Copilot MCP Marketplace, and MCP clients.
  - Extended `scripts/set-version.mjs` to synchronize and validate `server.json` versions in lockstep with workspace packages, and wired Sigstore-verified `mcp-publisher` GitHub OIDC publishing into `.github/workflows/release.yml`.

## [0.4.8] - 2026-12-23

### Added

- **Domain-Agnostic No-Reference Image Quality Assessment (`NR-IQA`) Primitives (`@aqven/patterns`, `@aqven/harness`):**
  - Added `assessImageQuality`, `assessImageQualityFromGrayscale`, `readImageHeaderDimensions`, `computeVisibleAspectDimensions`, and `classifyImageOrientation` (`packages/patterns/src/image-quality.ts`, exported from `@aqven/patterns`), computing target-aspect visible crop resolution, scale-invariant active-edge `acutance` (`mean(|Laplacian|) / mean(|Sobel|)` on active edges), 95th-percentile `16x16` block sharpness (`patchSharpnessP95`), native `8x8` DCT `blockiness`, composite `0..100` `technicalScore`, and `technicalGrade` (`"full_bleed" | "grid_tile" | "thumb_only" | "degraded"`) with zero-dependency binary PNG/GIF/WebP/JPEG header fallback when `sharp` is absent (`image-quality.test.ts`).
- **End-to-End `Standalone Probe -> Sync Pipeline Smoke -> Batch Pipeline Campaign` Skill & Rule Playbooks (`@aqven/harness`, `@aqven/boilerplate`):**
  - Codified the mandatory 3-phase execution ladder (`Standalone Probe` with metrics & `stabilize` -> `definePipeline` `$0` `--batch` pre-flight & synchronous `--smoke` -> full `--batch` / `--batch-detach` pipeline campaign & `pipeline export`), multimodal sync `mediaPath` vs batch `mediaUrl` / `stageMedia` rules, homogeneous wave `response_format` guidance, and batch poison-pill vs batch-wide failover triage across `aqven-loop`, `aqven-build`, `aqven-models`, `aqven-debug`, `aqven-docs`, and managed `AGENTS.md` templates.

### Fixed

- **`LlmQueue`-Slot-Gated Deferred `mediaPath()` Byte Loading (`@aqven/patterns`, `@aqven/runtime`):**
  - Deferred local `mediaPath()` and `file://` string file reads out of pre-queue `prepareInitialRoundMessages` into lightweight `file://` `URL` handles whenever running against an execution-wrapped model/agent (`DEFERRED_LOCAL_FILE_URLS_SYMBOL`, `agentSupportsDeferredLocalFileUrls`, `hydrateDeferredLocalFileUrlsInPrompt` in `media-loader.ts` & `runner.ts`), augmenting `supportedUrls` on wrapped `LanguageModelV3` instances and hydrating raw `Uint8Array` bytes strictly inside the leased `LlmQueue` slot in `doGenerate` and `doStream` (`model-middleware.ts`, `agent-builder.ts`, plus batch wave support in `batch/converter.ts`) so high-fan-out multimodal `andForEach` and `stabilize` runs only hold active in-flight media buffers in V8 heap (`image-quality.test.ts`, `batch-multimodal-hardening.test.ts`).
- **Batch Poller Poison-Pill Loop Guard, Failed Media-URL Quarantine & Failover `batchModelId` Preservation (`@aqven/runtime`):**
  - Added `isBatchWideConfigurationError` (`batch/collector.ts`, `batch/poller.ts`) so batch-wide configuration/schema errors (such as heterogeneous per-request `response_format` rejections) never misclassify a mentioned `req_*` identifier as a single-item poison pill or trigger $O(N)$ resubmission loops.
  - Added `extractOffendingCustomIdsByFailedMediaUrl` (`batch/poller.ts`) to quarantine individual requests referencing unreachable/timed-out external `http(s)://` media URLs when upstream batch validators omit `req_*` IDs, and added `resolveReroutedBatchModelId` so `fallbackProviderPins` auto-failover preserves configured `route.batchModelId` overrides (`batch-multimodal-hardening.test.ts`).
- **Zero-Restart `/api/overview` & Studio `/probes` Discovery for Newly Created Probes (`@aqven/runtime`):**
  - Updated `probeSummariesOf` and `probeAggregatesOf` (`api/probes.ts`) to union live `ctx.probes.keys()` with historical `runs` rows and surface live `description` / `sourceHash` metadata for 0-run probes, and added `/api/overview` to `ensureFreshApiDefinitions` (`api/routes.ts`, `hot-reload.test.ts`).

## [0.4.7] - 2026-12-23

### Added

- **Lossless Storage Garbage Collector, Transparent Zstandard Step I/O & Binary `embedding_cache` (`@aqven/runtime`, `@aqven/journal`):**
  - Added transparent Zstandard external step I/O (`step-io-file.ts`, `volt-bootstrap.ts`, `checkpoints/tokens.ts`, `journal-read/inspection.ts`, `pipeline/checkpoint-helper.ts`, `pipeline/export.ts`, `ui.ts`): externalized step payloads write atomically as `<stepRowId>.<kind>.json.zst` while all checkpoint, journal, stage-hydration, export, and UI readers probe both `.json` and `.json.zst` variants and auto-detect Zstandard frames (`0xFD2FB528`) without rewriting database pointers; reduced externalized `steps` inline `head` previews from `256 KB` to `4 KB` (`journal.ts`).
  - Upgraded `createDbEmbeddingCache` (`embedding-cache.ts`) to store cached vectors as Zstandard-compressed little-endian IEEE-754 `Float64` BLOBs (`encodeEmbeddingVectorBlob`, ~3.5x–5x smaller than ASCII `JSON.stringify` with bit-for-bit `Object.is` parity) while dual-reading legacy `'text'` JSON and `'blob'` rows.
  - Added unified 5-layer storage garbage collection (`runStorageGc` in `checkpoints/storage-gc.ts`, CLI `aqven db gc [--keep-days N] [--done-keep-days N] [--dry-run] [--vacuum] [--json]`, and offline compactor `scripts/compact-storage.ts`), reclaiming settled `voltagent_memory_workflow_states` (including `${runId}::stage::*` stage checkpoints and transitive `replayedFromExecutionId` chains, also hardened in `scripts/prune-checkpoints.ts`) + orphaned `voltagent_checkpoint_payloads`, completed `batch_job_items` / `batch_sync_calls` payloads on `done` campaigns, oversized `> 4 KB` truncated `steps` heads, legacy `'text'` `embedding_cache` rows, and settled `.steps/*.json` files while protecting active, `suspended`, and `waiting_batch` runs.
  - Wired cooperative automatic idle GC into `Reconciler` and `ControllerDaemon` (`retention.gc.{enabled, intervalMs}` and `retention.checkpoints.doneOlderThanDays` in `aqven.config.ts`, plus a pre-`idle_ttl` sweep before daemon shutdown), yielding immediately when a Worker Pod or `batch_sync` starts (`controller-idle-gc.test.ts`).
- **Full CLI Delegation to `aqven controller` Across Pipelines, Checkpoint Retries, HITL Resumes & Stability Matrices (`@aqven/runtime`):**
  - Updated `aqven pipeline run`, `aqven pipeline resume`, `aqven pipeline retry`, `aqven resume` (`--hitl-action` / `--hitl-data` and `--step` / `--restart`), and `aqven stabilize` to auto-start and delegate execution to `aqven controller` Worker Pods by default (`--in-process` opt-out) with unified `SIGINT`/`SIGTERM` cancellation (`cli/commands/{pipeline,run,stabilize}.ts`).
  - Extended `pipeline_run` wire job specs (`ports/controller-port.ts`) and Worker Pod executors (`worker/executors.ts`) to forward `fromPipelineRunId`, `filterStageId`, `filterReasonCode`, `filterStatus`, and `policyOverride`, forward `stepId` / `modelOverride` on single-run HITL resumes, and bind `runId` on `run_replay` jobs.
- **String Shorthand Entries in Inference `validate()` Issue Arrays (`@aqven/patterns`):**
  - Extended `ValidateIssueEntry` / `ValidateResult` (`inference/types.ts`, `inference/contract.ts`) so `validate()` callbacks returning arrays or `{ valid | pass | ok, issues }` objects accept plain `string` issue messages alongside `{ path?, message, code? }` objects (`inference-modular.test.ts`).
- **Documentation & Site Refresh (`packages/site`):**
  - Refreshed landing, feature, comparison, roadmap, and use-case pages, `start/index.md` overview, and `llms.txt` / `llms-full.txt` bundles.

## [0.4.6] - 2026-12-22

### Fixed

- **Selective `module.registerHooks` Hot-Reload Singleton Preservation & Cross-Realm Brand Parity (`@aqven/runtime`, `@aqven/matching`):**
  - Upgraded `withHotImportScope` (`hot-import.ts`) to use Node's synchronous `module.registerHooks({ resolve })` alongside selective CommonJS `require.cache` eviction and `realpathSync` canonicalization, cache-busting strictly user project source files while sharing host `node_modules/*` (`zod`, `@voltagent/core`, `ai`, `remeda`, …) and `@aqven/*` singletons across reload epochs with full `instanceof z.ZodType` parity and zero duplicate-module memory bloat.
  - Switched internal runtime brands across `@aqven/matching` (`fieldExtractorBrand`, `fieldMatcherBrand`, `factoryDescriptorBrand`, `deferredEmbeddingMatcherBrand`) and `@aqven/runtime` (`runtimeRuleBrand`, `syntheticDisplayMarker`, `IMPERATIVE_EVALUATE`) to `Symbol.for(...)` so cross-realm and fallback scoped-loader instances preserve 100% brand identity, and wired `withHotImportScope` into CLI `probes`, `probe validate`, `pipelines`, and `pipeline validate` (`hot-reload.test.ts`).
- **Unified `golden.set` SQLite Validation & `withNullish("bothNullMatch", ...)` Alignment (`@aqven/runtime`):**
  - Updated `golden-alignment` validation (`stability.ts`) to accept `null` Golden field values whenever `stability.fields` uses `withNullish("bothNullMatch", ...)` alongside `"skip"` (`probe-validate.test.ts`).
  - Extracted shared `createApprovedGoldenSetLoader` (`probe-validate.ts`) and wired it into CLI `aqven probe validate` (`cli/commands/probe.ts`), Studio API (`api/probes.ts`), and MCP `aqven_probe_validate` (`mcp/content.ts`) so `golden.set` alignment checks run identically across all surfaces.

## [0.4.5] - 2026-12-22

### Added

- **Pipeline Campaign Results Inspection & Streaming ZIP / Directory Export (`@aqven/runtime`, `@aqven/shared`, `@aqven/studio`, `@aqven/harness`):**
  - Added domain-agnostic pipeline export primitives (`exportPipelineRunToDirectory`, `createPipelineRunExportZipStream`, `readPipelineRunResults`, and zero-dependency streaming PKWARE ZIP/ZIP64 writer `ZipStreamWriter` in `zip-stream.ts` & `export.ts`) producing `manifest.json` + per-item `items/<itemKey>.json` + optional schema-declared local media assets (`media/<itemKey>/...`, discovered via `inspectZodMediaFields` across pipeline/stage Zod schemas and `.aqven/blobs` with `fs.realpath` workspace containment).
  - Wired pipeline result access across all surfaces: CLI `aqven pipeline export <id> --out <dir> [--include-media] [--items <k1,k2>] [--compact] [--overwrite] [--json]`, MCP tools `aqven_pipeline_results` (paginated JSON / `jsonPath` item inspection) and `aqven_pipeline_export` (plus `AqvenError` code/message propagation in MCP `errorResult`), REST endpoint `GET /api/pipeline-runs/:id/export` (`application/zip` stream), and Studio's `Export (N)` popover on `PipelineRunScreen` (with `Include local media files` toggle, copyable CLI command, and direct `Download ZIP` action).
- **Project-Agnostic Zero-Restart Hot-Reload Loader Across JSON API, Studio & MCP (`@aqven/runtime`, `scripts/api-dev.sh`):**
  - Added `withHotImportScope` (`hot-import.ts`), isolating each probe, pipeline, and `aqven.config.*` reload epoch inside a scoped `tsx/esm/api` namespace (`onImport` dependency tracking + query-busted ESM fallback) so transitive edits anywhere in a user's import graph (including shared modules outside `PROBE_DIR` / `PIPELINE_DIR` in any directory layout) hot-reload in-process without restarting the HTTP API server or interrupting active Controller / Worker Pods.
  - Wired `reloadApiDefinitions`, `watchedDefinitionFiles` filesystem watermarks, and `ensureFreshApiDefinitions` middleware across `/api/pulse`, `/api/health`, `/api/probes*`, and `/api/pipelines*`, updated MCP probe/pipeline/batch/analytics loaders (`mcp/server.ts`, `mcp/content.ts`, `mcp/analytics.ts`) to use `withHotImportScope`, updated `scripts/api-dev.sh` to exclude user probe/pipeline/config trees from full-process `tsx watch` restarts, and added end-to-end transitive hot-reload coverage in `hot-reload.test.ts`.

### Fixed

- **Multimodal `Uint8Array` / `Buffer` Trace Serialization Heap OOM Guard & `8 GB` Worker Pod Heap Ceiling (`@aqven/patterns`, `@aqven/runtime`):**
  - Added `markBinaryJsonSafe` and `guardBinaryMediaInInput` (`media-loader.ts`, wired into local media loading and `builtAgent.generateText` in `hook-composer.ts`), attaching a non-enumerable `O(1)` `toJSON` descriptor (`{ __binary: "Uint8Array", byteLength }`) onto binary `ImagePart` / `FilePart` views so third-party tracing `JSON.stringify` / `safeStringify` passes never enumerate multi-megabyte byte arrays into V8 heap `SIGABRT` OOM while keeping `Uint8Array` buffers and `.aqven/blobs` SHA-256 offloading intact (`inference-modular.test.ts`).
  - Configured spawned Worker Pods (`resolveChildTsxExecArgs` in `worker-host.ts`) with a default `--max-old-space-size=8192` (`8 GB`) V8 heap ceiling whenever no explicit heap limit is set in `process.execArgv` or `NODE_OPTIONS`.
- **Targeted Failed-Shard Batch Cache Invalidation on In-Place Stage Retries (`@aqven/runtime`):**
  - Updated `deleteEvictedStageRecords` (`checkpoint-helper.ts`) so `status = 'completed'` rows in `batch_job_items` whose hydrated step or attempt failed schema/business `validate()`, required repair attempts, or settled as a failed `andForEach` shard (`$.status = "error"`) are selectively invalidated (`status = 'cancelled', error_code = 'stage_evicted'`) on `pipeline retry`, forcing a clean live regeneration of the broken shard while preserving `$0` cache hits for all healthy sibling shards (`sync-cache.test.ts`).

## [0.4.4] - 2026-12-21

### Fixed

- **Isolated `ControllerClient` Socket Pools & High-Fan-Out `RemoteLlmQueue` Deadlock Prevention (`@aqven/runtime`):**
  - Split `ControllerClient` into 3 independent `http.Agent` connection pools (`controlAgent` for non-blocking `/internal/llm/release`, `rate-limit`, `backpressure`, worker heartbeats, and health RPCs; `acquireAgent` for long-polling `/internal/llm/acquire`; `streamAgent` for SSE `/internal/jobs/:id/stream` watchers) and added an `AbortSignal`-aware priority semaphore (`LocalAcquireRpcGate`, `96` max concurrent in-flight `acquire` RPCs per Worker Pod) plus idempotent `POST /internal/llm/release` retries so hundreds of concurrent `andForEach` calls never starve slot-release sockets or exhaust OS file descriptors.
  - Preserved last-known live `llmRoutes` snapshots across brief passive SQLite health fallbacks in `readPassiveControllerStatusView` (`controller-actions.ts`), and scoped `Reconciler` auto-recovery `failedRetryCount` strictly to consecutive trailing failures rather than cumulative multi-day history.
- **Full-Cohort Multi-Shard `andForEach` Batch Wave Coalescing (`@aqven/runtime`):**
  - Cleared `Scope.waitForBackpressure` during batch wave collection passes (`stage-executor.ts`) and added immediate `checkUnblock()` wakeups plus a `15s` sibling-leaf settle bound in `createBatchStageStepTracker().onCollectorHit` (`batch/context.ts`), preventing live-queue backpressure IPC serialization in `andForEach.map` from truncating multi-shard batch waves to 1 shard per item per wave.

## [0.4.3] - 2026-12-21

### Fixed

- **Multi-Gigabyte SQLite Post-Sleep Main-Thread Responsiveness & Zero-Overflow Covering Indexes (`@aqven/db`, `@aqven/runtime`):**
  - Added additive zero-overflow-page covering indexes (`idx_runs_status_pipeline`, `idx_steps_run_status`, `idx_attempts_run_status`, `idx_attempts_step_row`, `idx_psr_status_run`, `idx_batch_job_items_job_cover`, `idx_batch_job_items_failed_cover`, `idx_batch_job_items_supersede_cover`), `ensurePlatformReadIndexes` pre-flight index check on `startApiServer`, `64 MB` SQLite page cache (`PRAGMA cache_size = -65536`), `PRAGMA temp_store = MEMORY`, and periodic `PRAGMA wal_checkpoint` maintenance in `Reconciler`.
  - Replaced `MAX(s.started_at)` full-run `steps` overflow scans across `Reconciler`, `run-leases.ts`, `run-repository.ts`, and `control.ts` with `latestStepActivitySql` (`0` `steps` reads on leased runs and `ORDER BY s.rowid DESC LIMIT 1` reverse index seeks on unleased runs), and made `anyCliRunAlive` lazy on `/api/control/runs`.
  - Added single-flight deduplication and cached schema discovery to `readApiPulse` (`/api/pulse`), covering-index signature memoization plus `pipeline_stage_results` cost aggregation for active pipeline runs in `loadRunIndex` (`journal.ts`), and non-blocking SQLite lease fallback in `readPassiveControllerStatusView` (`/api/controller/health`) when the controller IPC socket is busy.
- **Studio Post-Sleep Reconnection & Stale `inFlight` Request Recovery (`@aqven/studio`, `scripts/api-dev.sh`):**
  - Added `AbortController` timeouts to Studio GET/pulse requests, automatic supersession and abort of pre-sleep stalled `inFlight` requests in `PulseMonitor` and `LivePoller` across wall-clock sleep jumps (`focus`, `visibilitychange`, `online`, `pageshow`), transient retry hardening on `resolveApi()` `/api/health`, and HTTP `/api/health` verification in `scripts/api-dev.sh status`.

## [0.4.2] - 2026-12-21

### Added

- **Per-Provider / Per-Route Async Batch Bypass (`enabled: false`), `$0` Prior-Wave Hydration & Local Batch Detach (`@aqven/runtime`, `@aqven/shared`, `@aqven/studio`):**
  - `batch.routes[key].enabled = false` in `aqven.config.ts` now bypasses new `/v1/batches` submissions onto immediate live `LlmQueue` execution while preserving `$0` cache hydration of responses already completed in prior batch waves (`router.ts`, `interceptor.ts`).
  - `POST /api/batches/:id/cancel` (`BatchCancelRequest.fallbackToSync`) gracefully detaches locally when an upstream provider disables remote batch cancellation (`HTTP 400`), automatically quarantines non-completed `batch_job_items` to `manual_sync_fallback`, and schedules an isolated `batch_sync` Worker Pod; added a `"Run remaining requests immediately via live API"` toggle (enabled by default) to Studio's `Cancel Batch` confirmation popover.
- **Human-Centered Studio UX Redesign, Plain-English Error Diagnostics & `useHookAtTopLevel` Enforcement (`@aqven/studio`, `@aqven/shared`, `biome.json`):**
  - Simplified `PipelineRunScreen` and `SystemScreen` layouts (`1360px` container, zero-jitter `<LiveIndicator>`, zero-clip `<Badge>`/`<StatusBadge>`, consolidated secondary header actions, and deduplicated global vs page-level incident banners).
  - Added `humanizeTechnicalError` (`humanize-error.ts`) across `PipelineRunScreen`, `SystemScreen`, `RunScreen`, and `<StateBlock kind="error">`, translating provider credit/pin/rate-limit, SQLite contention, worker interruption, and socket errors into plain-English headlines with stage/step attribution, recovery hints, and collapsible verbatim `Technical details`.
  - Grouped multi-item pipeline runs by `pipelineRunId` into a single worker-owned campaign row in `SystemScreen` (`Active Runs & Process Ownership`), wired pipeline-aware links and `waiting_batch` badges on `DatasetScreen` (`runsUsing`), and enabled `lint/correctness/useHookAtTopLevel: "error"` across React packages in `biome.json`.

### Fixed

- **Worker-Controller Keep-Alive IPC `EPIPE` / `socket hang up` Resilience (`@aqven/runtime`):**
  - Raised `ControllerTransportServer` `keepAliveTimeout` (`65s`) and `headersTimeout` (`70s`) above Node's `5s` default so pooled worker keep-alive sockets do not close mid-flight across `10–60s` LLM requests, added automatic `ControllerClient.requestJson` retries on stale keep-alive socket drops (`EPIPE`, `ECONNRESET` / `socket hang up`), and added an explicit RPC timeout plus transient transport error isolation in `RemoteLlmQueue.waitForBackpressure` so advisory pull-gate blips never abort `andForEach` steps outside `containment: "collect"`.
- **Child-Stage Error Surfacing & Mixed Batch/Sync Step Journaling (`@aqven/runtime`):**
  - Updated `executeProbeStage` (`stage-executor.ts`) to extract and persist underlying `execRes.error`, cancellation reasons, and failed child-step diagnostics instead of generic `Stage "<id>" failed (error)` placeholders, and added `stage-error-resolver.ts` to resolve exact error messages and step names from `voltagent_memory_workflow_states` for historical and active runs on `/api/runs/:id` and `/api/pipeline-runs/:id`.
  - Updated `createBatchPassJournalProxy` (`wave-barrier.ts`) to suppress new `steps` rows only after a wave pass seals (`passControl.sealed`), ensuring concurrent `minBatchSize` sync-bypass shards journal real step rows instead of orphaning attempts into `(unassigned attempts)`.
- **Dormant `waiting_batch` Job Coalescing & Non-Blocking Recovery Worker Pods (`@aqven/runtime`):**
  - Restricted `JobStore.createJob` coalescing strictly to active worker/queued phases (`pending`, `spawning`, `running`, `network_wait`, `crash_loop_backoff` with matching `spec_json` on `checkpoint_retry`), superseding older dormant `waiting_batch` retry shells on the same `lock_key` so manual `Retry failed` and live fallback jobs always enqueue immediately.
  - Moved `daemon.ts` `retryBatch`, `recoverPipelineBatchesViaApi` (`mode: "fallback_sync"`), and `retryPipelineRunViaApi` (`async: true`) off the HTTP/daemon thread onto isolated Worker Pods.

## [0.4.1] - 2026-12-20

### Fixed

- **Admission-Queue Awareness in Studio Batch Recovery & Poll-Stale Heuristics (`@aqven/studio`):**
  - Updated `detectRecoverableBatchState` (`pipeline-run-screen.tsx`) so queued `'collecting'` chunks waiting behind an active remote (`validating` / `in_progress` / `finalizing`) or fresh `'submitting'` wave under `maxConcurrentBatches` admission limits are recognized as healthy queued waves rather than falsely triggering the `Provider batch wave stuck` recovery alert (unless the backend watchdog explicitly raises `batch_collecting_starved`).
  - Updated `summarizeRunBatches` (`pipeline-run-screen.tsx`) to distinguish in-flight remote waves from queued `'collecting'` waves (`Wave #N in progress · K queued (#M)`) while including settled chunks of the active stage in cumulative request progress, and restricted `isBatchPollStale` (`system-screen.tsx`) strictly to remote pollable statuses (`validating` | `in_progress` | `finalizing`).

## [0.4.0] - 2026-12-20

### Added

- **Self-Healing Control Plane v2, Durable Batch Outbox & Level-Triggered Watchdog (`@aqven/runtime`, `@aqven/db`, `@aqven/shared`, `@aqven/core`, `@aqven/matching`, `@aqven/studio`):**
  - **Durable `batch_jobs` Transactional Outbox & Submission Failover:** `flushBucket` persists waves in `'collecting'` before network I/O and claims submissions via CAS leases (`submit_lease_epoch`, `submit_claimed_at`, `submit_attempts`, `next_submit_at`, `superseded_at`, deterministic `idempotency_key` -> `X-Idempotency-Key`). Added automatic expired-lease reclamation (`reclaimStaleSubmittingBatchJobs`), submission-time `fallbackProviderPins` rotation (skipping account billing/auth errors), `AbortSignal.timeout(...)` guards on every transport HTTP call, and `batch_sync` Worker Pod isolation so batch wave hydration never blocks the daemon control loop.
  - **Monotonic Wall-Clock Sleep Guard, `PauseGate`, `lock_key` Exclusivity & `network_wait`:** Added `ClockJumpGuard` (detecting macOS/laptop sleep jumps without false lease loss or stale-heartbeat kills), `WorkerHeartbeatSidecar` directives (`continue | pause | drain | abort`) wired into `PauseGate` across `LlmQueue` and pipeline stages, per-resource `lock_key` + `attempt_seq` + `spec_generation` / `observed_generation` scheduling, `network_wait` outage holds that probe connectivity without burning `max_crashes`, `AbortSignal.timeout(...)` across all live LLM and embedding requests, and `controller_events` fingerprint deduplication (`repeat_count`, `last_seen_at`).
  - **Level-Triggered Watchdog (`controller_incidents`) & Verbatim Error Diagnostics:** Added `evaluateControllerWatchdog` (evaluating stuck/starved/expired batches, `waiting_batch` / `waiting_barrier` deadlocks, parked failed batches, `CrashLoopBackOff`, `network_wait`, stalled workers, open `LlmBroker` circuits, and stopped-controller active work with Kubernetes-style `last_transition_at` hygiene) and `listUnrecoveredFailedBatchJobs` surfacing full verbatim upstream provider and worker error reasons inline without truncation.
  - **Unified Recovery Controls Across REST API, CLI, MCP & Studio:** Added `POST /api/pipeline-runs/:id/batches/recover` (consolidating and deduplicating failed + orphaned `'submitting'` waves by `(run_id, stage_id, request_hash)` and slicing chunks by `maxRequestsPerBatch` / `maxBytesPerBatch` / `maxMediaItemsPerBatch`), `POST /api/pipeline-runs/:id/{pause,resume}`, `POST /api/controller/jobs/:id/retry`, CLI `aqven controller jobs | pause | resume | cancel | retry` & `aqven batch recover`, MCP `aqven_controller_status`, `aqven_controller_job_control`, & `aqven_batch_recover`, and Studio's global `CriticalIncidentBannerView`, `BatchRecoveryAlertView`, unified notification bell alerts, campaign `Pause / Resume` controls, `Hide worker stdio` toggle (`×N` repeat badges), and **Provider Batches** tab on `/system`.

### Changed

- **100% Typed Error Hierarchy Across All `@aqven/*` Packages (`@aqven/core`, `@aqven/shared`, `@aqven/db`, `@aqven/journal`, `@aqven/matching`, `@aqven/patterns`, `@aqven/runtime`, `@aqven/studio`):**
  - Introduced `AqvenError` (`@aqven/core`) and browser-safe `StudioError` (`@aqven/shared`) base hierarchies plus domain-specific subclasses across every workspace package, replacing all raw `new Error(...)` throws, ad-hoc `extends Error` classes, and fragile message-regex classification (`isPermanentJobDefinitionError`) with `instanceof` checks and structured Worker IPC `errorCode` serialization, enforced permanently by `agnostic-guard.test.ts`.

## [0.3.7] - 2026-12-09

### Added

- **Unified Page-Size Dropdown (`10 / 20 / 50 / 100 / All`) Across Studio Pagination (`@aqven/studio`):**
  - Added `size="xs"` (`24px` height, `12px` typography and chevron geometry matching `<Button size="xs">`) to `<SelectTrigger>` (`select.tsx`) and integrated an interactive page-size `<Select>` dropdown (with `"All"` unpaginated access, `slicePage`, `resolveQueryPerPage`, and automatic reset to page `1`) into the shared `<Pagination>` component (`controls.tsx`).
  - Wired dynamic page-size selection across `PipelineRunScreen` (`Items`), `PipelineScreen` (`Runs`), `OverviewScreen`, `ProbeScreen`, `DatasetsScreen`, `GoldenScreen`, `CompareScreen`, `SystemScreen` (`Controller Event Log` `20 / 50 / 100 / 250 / All`), and the design-system `Gallery`, with unit coverage in `controls.test.ts`.

## [0.3.6] - 2026-12-09

### Fixed

- **In-Flight Pipeline Checkpoint Retry While Sibling Items Are Running (`@aqven/runtime`, `@aqven/studio`):**
  - Updated `retryPipelineRun` (`retry.ts`) and `retryPipelineRunViaApi` (`POST /api/pipeline-runs/:id/retry`) to allow retrying settled failed (`error` / `blocked` / `aborted`) or explicitly targeted completed items immediately while sibling items in the same campaign are still actively `running` — skipping live sibling leases, rejecting with `409 Conflict` only when an explicitly requested `itemKey` is itself currently `running`, and deferring automatic cohort barrier release until all active sibling runs settle.
  - Updated `PipelineRunScreen` (`pipeline-run-screen.tsx`) so the campaign-header `Retry failed` action and per-item `Retry` buttons remain available whenever failed items exist instead of hiding while `status === "running"`, and added concurrent in-flight retry regression coverage in `pipeline-retry.test.ts`.

## [0.3.5] - 2026-12-09

### Fixed

- **Studio `waiting_barrier` Exclusion Across HITL Workbench, Item Tables & Status Filter Chips (`@aqven/studio`):**
  - Updated `HitlReviewWorkbench` (`hitl-workbench.tsx`), `PipelineRunScreen` (`pipeline-run-screen.tsx`), and `RunScreen` (`run-screen.tsx`) to exclude automatic `waiting_barrier` cohort-synchronization checkpoints alongside `waiting_batch`, preventing internal barrier items from appearing as human review cards in the `Human-in-the-loop` tab or inline item action strips.
  - Derived `Items`-tab status filter chips and counts via `resolveRunBadgeTarget(item)` ordered by `@aqven/db` `RUN_STATUSES` + `PIPELINE_STAGE_STATUSES`, surfaced `waitingBarrier` counts in stage funnel summaries and `Items done` KPI subtitles, and added regression coverage in `hitl-workbench.test.ts`.

## [0.3.4] - 2026-12-09

### Added

- **Durable Pipeline Cohort Barriers, Interactive Breakpoints & Default Inter-Stage Batch Sync (`@aqven/runtime`, `@aqven/db`, `@aqven/journal`, `@aqven/shared`, `@aqven/studio`):**
  - Added `chain.andBarrier({ id, name?, mode?: "auto" | "pause", onErrors?: "continue" | "pause" })` and `chain.andBreakpoint({ id, name? })` on `definePipeline` (`"barrier"` DAG node kind, `"waiting_barrier"` stage status, persisted `batch_mode` on `pipeline_runs`, and automatic SQLite 3.26+-safe table-rebuild migration): fast items completing variable-latency upstream stages (such as tool-calling crawlers) park durably at `$0` idle RAM/tokens until the full cohort arrives, then unleash together as one unified downstream batch cohort (or pause for human inspection and `Continue` release at breakpoints, with `--skip-breakpoints` override support).
  - Added `execution.stageBarrier: "batch" | "all" | "none"` (defaulting to `"batch"` whenever batching is active) so items completing multi-wave upstream batch stages (e.g. 1-iteration vs 2-iteration `andCriticLoop` items) automatically wait for remaining upstream waves before submitting one unified batch job for the next probe stage, plus `workflows.maxInFlight` in `aqven.config.ts` for bounded sliding-window pre-barrier concurrency.

### Fixed

- **Human-in-the-Loop (HITL) Reason Preservation, Barrier Notification Filtering & Live Controller Resume Fallback (`@aqven/runtime`, `@aqven/shared`):**
  - Excluded internal `waiting_barrier` synchronization items from `/api/pulse` pending HITL counters, `GET /api/hitl/notifications`, and single-run HITL resume (`409 Conflict`), and preserved true child-workflow / stage human suspension reasons across `stage-hitl.ts`, `barrier-coordinator.ts`, `run-finalizer.ts`, `pipelines.ts`, and `journal.ts` instead of VoltAgent's generic `"Step suspended during execution"` wrapper string.
  - Forwarded explicit `probesDir` and `pipelinesDir` across `HitlResumeRequest` and `PipelineRetryRequest` controller RPCs, surfaced detailed pipeline/probe discovery errors in `aqven controller`, and added a seamless in-process hot-reloaded fallback in `resumePipelineHitlViaApi` and `retryPipelineRunViaApi` when a long-lived controller daemon holds a pre-edit ESM cache during an active campaign.
  - Updated `loadPipelineRunListItems` (`GET /api/pipeline-runs`) to prioritize live SQL item/stage status counts over stale cached `counts_json` rollups while campaigns are actively running.

## [0.3.3] - 2026-12-09

### Added

- **AQVEN Studio Operational Control Plane & Launch Workbench (`@aqven/studio`, `@aqven/runtime`, `@aqven/db`, `@aqven/shared`):**
  - Added `PipelineRunConfigDrawer` for launching synchronous `--smoke` and production `--full` / `--batch` / `--batch-detach` pipeline campaigns directly from Studio, backed by the `pipeline_acceptance` table, `GET/POST /api/pipelines/:id/acceptance`, `POST /api/pipelines/:id/accept`, `POST /api/pipelines/:id/run`, and a live Sync vs ~50% Async Batch economic ROI calculator (`computePipelineBatchRoi`).
  - Added end-to-end operational controls across Studio and the JSON API: `Stop campaign` (`POST /api/pipeline-runs/:id/stop` with optional active provider batch cancellation), `$0` evaluation recompute of checks and metrics from persisted outputs without Golden (`POST /api/{runs,probes,pipeline-runs}/:id/evaluate/recompute`), passive controller status inspection (`GET /api/controller/health`) with `Start / Stop / Restart` daemon controls (`POST /api/controller/{start,stop,restart}`) and `Pause / Resume / Cancel` job controls (`POST /api/controller/jobs/:id/desired-state`) on `/system`, active run `Pause / Unpause / Stop` & inline hypothesis note composer (`POST /api/runs/:id/notes`), draft Golden set approval (`POST /api/golden-sets/:id/approve`), and anchored `ConfirmActionPopover` blast-radius guardrails.
- **High-Concurrency Multi-Stage Parallel Pipeline & Crash-Recovery Stress Suite (`@aqven/runtime`):**
  - Added a `$0` multi-process controller stress and fault-injection test suite (`controller-parallel-pipeline-stress.test.ts`) verifying 250+ concurrent LLM calls across multi-stage, multi-probe `definePipeline` campaigns, parallel standalone jobs, continuous API polling (`0` `SQLITE_BUSY` errors), and automatic `CrashLoopBackOff` in-place `resumePipelineRunId` recovery across `SQLITE_BUSY` and `SIGKILL` worker crashes.

### Fixed

- **SQLite High-Concurrency WAL Resilience & `@libsql/client` Transaction Pragma Preservation (`@aqven/db`, `@aqven/runtime`):**
  - Added `wrapSqliteResilientClient` across platform write/read connections and `PlatformMemoryAdapter` (`@voltagent/libsql`): enforces intra-connection FIFO write serialization (including `WITH ... INSERT|UPDATE|DELETE|REPLACE` CTE writes), defaults `client.batch()` to `"write"` (`BEGIN IMMEDIATE`) to eliminate `BEGIN DEFERRED` instant read-upgrade `SQLITE_BUSY` failures, applies jittered exponential retry across transient cross-process lock bursts, and automatically re-applies `PRAGMA busy_timeout = 60000`, `synchronous = NORMAL`, and `foreign_keys = ON` whenever `@libsql/client`'s `transaction()` or `reconnect()` swaps the underlying SQLite connection handle.
- **Automatic `pipeline_run` `CrashLoopBackOff` Recovery & Immediate Execution-Lease Liveness (`@aqven/runtime`):**
  - `runProbe` now stamps live OS `restart_claim_pid` execution leases from startup so dead-PID items settle in `0ms` after `SIGKILL` without colliding with the 30-second unclaimed-grace window; Worker Pods coalesce child `run_bound` IPC updates under `pipeline_run`, surface transient DB/runtime crashes to `Reconciler.handleWorkerExit`, and automatically resume interrupted `pipeline_run` jobs in place (`resumePipelineRunId`) without duplicate campaigns or re-execution of completed upstream stage checkpoints.
- **Unified Studio Button Geometry, Typography & Radix `asChild` Slot Preservation (`@aqven/studio`):**
  - Prevented Radix `TooltipTrigger` and `PopoverTrigger` `asChild` from overwriting `data-slot="button"`, stamped `data-button` across `<Button>`, and standardized `size="sm"` (`32px` height, `12px` font, `14px` icons, `12px` horizontal padding, 1px border box-model parity) and `size="xs"` (`24px` height, `12px` font, `12px` icons, `10px` horizontal padding) across all Studio headers, toolbars, drawers, popovers, and state blocks.

## [0.3.2] - 2026-12-09

### Added

- **Unified Pass-Scoped Step & Attempt Lifecycle Lineage (`@aqven/core`, `@aqven/db`, `@aqven/shared`, `@aqven/journal`, `@aqven/patterns`, `@aqven/runtime`, `@aqven/studio`):**
  - Added additive lineage columns (`stage_id`, `pass_id`, `superseded_by_pass_id`) and active partial indexes (`idx_steps_run_active`, `idx_attempts_run_active`) on `steps` and `attempts` so multi-wave `waiting_batch` barrier pauses, in-place `pipeline retry` evictions, and HITL `retry_with_note` re-executions deterministically supersede prior wave/stage trees without leaving phantom `WORKFLOW_CANCELLED` errors, duplicate `.andAll` stage rows, or stale telemetry.
  - Added `BatchPassJournalControl` (`sealed: boolean`) and `isBatchPendingControlSignal` cleanup so steps interrupted by internal batch wave barriers remove transient zero-attempt rows (`deleteStep`) and drop late post-abort cancellation writes.
- **Pipeline Item Run Support & Check-Gated Status Reconciliation in `$0` `evaluate recompute` (`@aqven/runtime`):**
  - `recomputeRunEvaluation`, CLI `aqven evaluate recompute` / `aqven run <id> --recompute`, and Studio's `POST /api/recompute` now discover and compile `definePipeline` item runs alongside standalone probes (`mergeRunnableDefinitions` / `runnableDefinitionsOf`).
  - Runs that persisted a `result` artifact and failed solely on `checks failed: ...` automatically promote to `status = 'done'` (refreshing `stats_json` and parent `pipeline_runs` campaign rollups) when all recomputed checks pass, while historical `done` runs never downgrade to `error`.

### Fixed

- **Unrecovered-Only `runaway` Attempt Semantics (`@aqven/journal`, `@aqven/runtime`):**
  - `Journal.runStats` and `computeStageTelemetrySlice` (`UNRECOVERED_RUNAWAY_ATTEMPT_SQL`) now count `finish_reason = 'length'` as a `runaway` only when unrecovered — excluding intermediate truncations recovered by a subsequent clean `'ok'` attempt in the same step or belonging to a superseded/retried stage execution.
- **Batch Wave Barrier Step Drain & Hydrated Attempt Re-Binding (`@aqven/journal`, `@aqven/runtime`):**
  - `BatchStageStepTracker` now drains both `activeCalls` and `activeSteps` (with a bounded `waitForInFlight` timeout) before aborting a suspended wave pass, and `dedupAttempt` hydration re-binds cached `batch_job_items` / `batch_sync_calls` attempts (`sourceAttemptId`) onto the winning wave's `step_row_id`.

## [0.3.1] - 2026-12-08

### Fixed

- **Durable Intra-Stage Synchronous Call Memoization for Hybrid `sync + batch` Multi-Wave Stages (`@aqven/runtime`, `@aqven/db`):**
  - Added durable SQLite memoization (`batch_sync_calls`, `computeSyncCallHash`, `findCachedBatchSyncCall`, and `storeCachedBatchSyncCall`) inside `createAmbientBatchCallInterceptor` so completed synchronous LLM sub-steps within a batch-enabled pipeline stage — including `batch.routes[model].enabled = false` sync-only models (e.g. `andCriticLoop` critics), `schema_validation` auto-repair rounds, `minBatchSize` sync-bypassed calls, tool-calling turns, and quarantined sync fallbacks — replay deterministically (`0ms`, `$0`, `dedupAttempt: true`) across `waiting_batch` wave resumptions instead of re-invoking live models and drifting downstream batch `requestHash` values into endless wave submissions.
  - Suppressed duplicate `llm_retry` `run_events` emission when replaying already-journaled batch repair passes (`dedupHydratedStepRowIds`), broadened `findCompletedBatchItem` attempt deduplication across `'ok'`, `'retried'`, and `'error'` attempt statuses, and wired `batch_sync_calls` eviction into `deleteEvictedStageRecords` + `hasActiveOperatorGuidance()` so explicit `aqven pipeline retry` and HITL `retry_with_note` re-execute cleanly.
- **Per-Execution Loop Iteration Isolation in `instrumentLoop` (`@aqven/patterns`):**
  - Eliminated a shared closure loop counter (`let iteration = 0`) on cached `defineWorkflow` definitions in `instrumentLoop`: `andCriticLoop` now derives `scope.itemKey` deterministically from `currentStep.iteration`, and generic loops isolate iteration state per execution (`WeakMap` on `context.state`), preventing step-key and sync-cache hash drift across concurrent items and multi-wave stage re-entries.

## [0.3.0] - 2026-12-08

### Added

- **Unified Control Plane (`aqven controller`) & Ephemeral Worker Pods Data Plane (`@aqven/runtime`, `@aqven/db`, `@aqven/shared`):**
  - Added an operator-style local control plane daemon (`aqven controller start | stop | status | check | logs`) backed by singleton SQLite CAS fencing (`controller_lease`, monotonic `epoch`, dead-PID takeover, self-fencing, 15-minute idle TTL, and stampede-safe auto-start via `ensureControllerRunning`).
  - Added declarative `orchestrator_jobs` desired-vs-observed reconciliation (`Reconciler` + `WorkerHost`): user probe and pipeline code executes inside isolated ephemeral Worker Pods (`dist/worker/entry.js`) with sub-50ms crash detection, exponential `CrashLoopBackOff` checkpoint recovery, rolling `code_generation` hot-reload isolation (editing files on disk never kills in-flight runs), and authenticated IPC/SSE streaming over Unix domain sockets, Windows Named Pipes, or loopback TCP.
  - Added self-healing API-to-Controller RPC reconnection (`withApiController`) so long-lived `aqven api` and `aqven studio` servers transparently reconnect or respawn the daemon across `SIGKILL` crashes or idle TTL shutdowns, plus fresh-workspace DB bootstrap before opening read-only connections.
- **Central `LlmBroker` & Central `BatchController` (`@aqven/runtime`):**
  - Added `LlmBroker` and `BrokeredLlmQueue` inside `aqven controller` so all concurrent Worker Pods, CLI runs, and Studio launches share one unified AIMD concurrency governor, `429` rate-limit cooldown state, priority queue, and automatic slot lease reclamation on worker exit.
  - Consolidated background `waiting_batch` polling and wave hydration into `aqven controller` (`BatchController` + `Reconciler`), eliminating duplicate background pollers across API/Studio instances.
- **Durable Multi-Epoch Controller Event Log & Studio `/system` Debug Page (`@aqven/studio`, `@aqven/runtime`, `@aqven/db`, `@aqven/shared`):**
  - Added SQLite `controller_events` (`ControllerEventLogger` + `queryControllerLogs`) recording structured `daemon`, `lease`, `reconciler`, `worker`, `batch`, `llm_broker`, `definitions`, and `rpc` events that survive `SIGKILL` crashes and epoch transitions.
  - Added `GET /api/controller/logs`, `POST /api/controller/reconcile` (on-demand diagnostic reconciliation check), `/api/pulse` `stamps.controller` live invalidation, CLI `aqven controller check` & filtered `aqven controller logs`, and the **System & Controller** debug page (`/system`) in AQVEN Studio (Controller Logs, Jobs & Worker Pods, Central LLM Broker & Active Run Leases, and Daemon Raw File views).

### Changed

- **SOLID / KISS / DRY Bounded-Context Module Decomposition (`@aqven/runtime`, `@aqven/patterns`):**
  - Decomposed legacy monolithic files into focused bounded-context modules (`ports/`, `repositories/`, `checkpoints/`, `llm/`, `execution/`, `batch/`, `pipeline/`, `controller/`, `worker/`, `cli/`, and `@aqven/patterns` `inference/` + `workflow/`) while preserving 100% backward compatibility on all public `@aqven/*` exports.

### Fixed

- **Execution Lease Awareness in Orphan Detection & Journal Suspension (`@aqven/runtime`, `@aqven/journal`):**
  - `settleOrphanedRuns` (`GET /api/control/runs`), `applyFinalize`, and `readActiveControllerSnapshot` now honor active controller jobs and live `restart_claim_pid` execution leases so hydrating runs are never falsely marked `orphaned` during worker recovery or batch hydration, and `journal.suspendRun` clears stale `error` fields cleanly.

## [0.2.1] - 2026-12-08

### Added

- **`minBatchSize` Small-Bucket Sync Bypass (`@aqven/runtime`):**
  - Added `batch.minBatchSize` (default `2`, minimum `2`) to `AqvenBatchConfig`: 1-request buckets and tail chunks below `minBatchSize` never submit a remote `/v1/batches` job or park in `waiting_batch` — they bypass Batch API submission automatically and execute directly via real-time sync `LlmQueue` (advancing `StageWaveSession` in-process without detach parking when `0` remote batches were created).
  - Added `$0` static pre-flight diagnostic `batch-invalid-min-batch-size` in `aqven pipeline validate <id> --batch` rejecting `minBatchSize < 2`.
- **Deterministic Inline-Media & Workflow-State Size Guards (`@aqven/runtime`):**
  - Added `$0` static validation diagnostics `output-inline-media-forbidden` (`aqven probe validate`), `PIPELINE_STAGE_OUTPUT_INLINE_MEDIA_FORBIDDEN`, and `PIPELINE_OUTPUT_INLINE_MEDIA_FORBIDDEN` (`aqven pipeline validate`) rejecting `mediaBase64()` / inline binary fields in `workflow.result`, `pipeline.result`, `suspendSchema`, and `resumeSchema`.
  - Added deterministic runtime checkpoint guards `WORKFLOW_STATE_INLINE_MEDIA_FORBIDDEN` (blocking raw `data:<mime>;base64,` strings and `Uint8Array` buffers) and `WORKFLOW_STATE_BLOAT_FORBIDDEN` (`512 KiB` cap on `workflowState` and `suspension.suspendData`).
- **Execution PID Leases & Automatic Orphan Recovery in Batch Campaigns (`@aqven/runtime`):**
  - Attached live PID + 60s heartbeat execution leases (`acquireRestartLease` -> `restart_claim_pid` / `restart_claimed_at` / `restart_claim_token`) across `runProbe`, `resumeProbe`, `retryProbeInPlace`, `resumeHitlProbe`, and `restartProbe`.
  - `hasPendingBatchSyncWork`, `syncPipelineBatches`, and `retryPipelineRun` now inspect `isRunExecutionLeaseAlive`: live sibling worker processes defer background sync safely without races, while dead-PID orphaned `running` items (e.g., after a dev-server reload or crash) are automatically finalized and resumed in place from their last completed stage checkpoint alongside `waiting_batch` siblings.

### Fixed

- **Lazy `completedStages` Journal Hydration & Multi-Wave Checkpoint OOM Elimination (`@aqven/runtime`, `@aqven/patterns`):**
  - Eliminated multi-GB V8 heap spikes (`>4 GiB -> <150 MiB`) during multi-wave `batch sync` and `pipeline retry`: `workflowState.completedStages` now stores compact stage metadata (~30 bytes) and `pendingCheckFailures` offloads `stageOutput` to journal artifacts, hydrating referenced `steps[...]` outputs lazily on demand from journal `steps` (including journaled `andAll` branch steps).
  - `CheckpointDedupStorage` now coalesces concurrent `$cp: 2` token reads (`resolveInFlight`), shares single JS object references across duplicate checkpoint/event pointers within a `getWorkflowState` pass, seeds `hashCache` on load (`snapshot: true`), and prunes historical `events[].metadata.suspension.checkpoint` snapshots.
  - `defineInference` lazily resolves `mediaPath()` and `file://` multimodal `ImagePart` / `FilePart` attachments into `Uint8Array` right at VLM invocation time, keeping `workflow.ts` and `pipeline.ts` 100% I/O-free.
- **Final-Turn Structured-Output Tool Stripping (`@aqven/patterns`):**
  - When `defineInference` forces a final synthesis turn (`toolChoice: "none"`), `guardedPrepareStep` now also passes `activeTools: []` so providers strip tool definitions (including server-side `ProviderTool`s such as `web_search`) and strictly enforce JSON Schema `response_format`.
- **Orphan Finalization, Wave-Batched Retry & Studio `waiting_batch` Retry Controls (`@aqven/runtime`, `@aqven/studio`):**
  - `aqven run finalize <id> --orphaned` now closes interrupted `pipeline_stage_results` rows and reconciles `pipeline_runs.status` inside the same write transaction.
  - `retryPipelineRun` attaches `CampaignWaveCoordinator` when retrying items inside batch campaigns and coerces stale `sourceState.status === "running"` checkpoints on finalized runs; AQVEN Studio now enables **Retry failed** directly on `waiting_batch` campaigns when sibling items fail.

## [0.2.0] - 2026-12-08

### Added

- **First-Class Multi-Probe Pipelines & DAG Orchestration (`@aqven/runtime`, `@aqven/db`, `@aqven/journal`, `@aqven/shared`, `@aqven/studio`):**
  - Added `definePipeline` (`pipelines/<name>/pipeline.ts` auto-discovery) and typed `PipelineChainBuilder` combinators: `.andProbe` (with compile-time `adapt` checking and conditional `when` guards), `.andAll` (concurrent multi-branch stage execution), `.andPipeline` (composable nested sub-pipelines), and `.andThen` (deterministic TypeScript transform stages).
  - Multi-item campaign execution (`prepareItems` + `runPipeline`) with smoke-gated `pipeline_hash` tracking, `execution.mode` (`"settle" | "fail_fast" | "auto"`), `haltOnSuspend`, automatic per-stage `probe.evaluate` execution (`checks` + `metrics`), and stage-level `onCheckFail` policies (`"block" | "suspend" | "continue"`).
  - Campaign rollups in SQLite (`pipeline_runs`, `pipeline_stage_results`), REST (`GET /api/pipelines`, `GET /api/pipelines/:id`, `GET /api/pipeline-runs`, `GET /api/pipeline-runs/:id`), Studio UI, and MCP (`aqven_pipelines_list`, `aqven_pipeline_get`, `aqven_pipeline_run_get`, `aqven_pipeline_validate`), surfacing per-stage item funnels, check pass/fail counts with failing item links, and metric quantiles (`min`, `p50`, `mean`, `max`).
  - `$0` offline pipeline validation (`aqven pipeline validate <id>`) and `$0` deterministic schema-driven mock DAG selftests (`aqven pipeline test <id> --dataset <path> [--limit N] [--auto-action <action>]`).
- **Asynchronous Batch Inference for Pipelines (`@aqven/runtime`, `@aqven/db`, `@aqven/shared`, `@aqven/studio`):**
  - Added provider-agnostic `BatchTransport` and `BatchTransportCapabilities` contracts (`structuredOutputs`, `embeddings`, URL vs inline base64 modality flags across images/files/video/audio, and `maxRequestsPerBatch` / `maxBytesPerBatch` / `maxMediaItemsPerBatch` chunking budgets) with built-in `createHttpBatchTransport` (ordered `/v1/batches` wire serialization + cursor pagination), `createMockBatchTransport`, and `createSelftestMockBatchTransport`.
  - Added `AqvenBatchConfig` (`aqven.config.ts` `batch`), SHA-256-deduplicated `stageMedia` (`BatchMediaStager`) presigned `https://` URL staging from `.aqven/blobs`, `onUnsupportedMedia` (`"fallback_sync"` default vs `"error"`), per-route `batch.routes` overrides (`provider|model`, `model`, `provider`, `*`), and stage-level `.andProbe(probe, { batch: false })` opt-out for hybrid sync/batch DAG execution (with automatic sync fallback on tool-calling stages).
  - Added wave-based batch collection (`BatchWaveCollector`), durable SQLite `batch_jobs` and `batch_job_items` persistence, attached polling (`--batch`) vs zero-idle-compute detached overnight queues (`--batch-detach` -> `status = "waiting_batch"`), and poison-pill `offendingCustomId` quarantine (isolating 1 content-blocked/rejected request to sync fallback while automatically resubmitting the remaining `N - 1` clean items, plus schema-repair and model-fallback routing on hydration).
  - Added `$0` static Zod media & transport batch readiness pre-flight (`aqven pipeline validate <id> --batch [--json]`, `validatePipelineBatchReadiness`, `inspectZodMediaFields`, per-stage `BatchStageMode`, and `batch-*` diagnostics) and `$0` multi-poll mock batch + disconnect recovery selftests (`aqven pipeline test <id> --dataset <path> --batch [--simulate-disconnect]`).
  - Added full batch operations across CLI (`aqven batch list|sync|cancel`), MCP (`aqven_pipeline_validate` `checkBatch`/`batchReadiness`, `aqven_batches_list`, `aqven_batch_sync`), REST (`GET /api/pipelines/:id/batch-readiness`, `GET /api/batches`, `GET /api/batches/notifications`, `POST /api/batches/sync`, `POST /api/batches/:id/cancel`), and AQVEN Studio (Header Batch Jobs Dropdown with 24h settled notifications + Pipeline Run Batch Monitor).
- **Human-in-the-Loop (HITL) Suspension & Governance (`@aqven/runtime`, `@aqven/patterns`, `@aqven/studio`):**
  - Durable zero-token suspension via declarative `onCheckFail: "suspend"` gates (`reasonCode: "stage_check_failed"`, `$0` / `0`-LLM-call resume on `"continue"`) or step-initiated `suspend(reason, { reasonCode, availableActions, ... })` powered by leak-free `createStepSuspendController()` with nested child workflow execution persistence.
  - Studio Header **Notifications** bell badge (`GET /api/hitl/notifications`) across standalone probe runs and pipeline campaigns, plus the Pipeline Run **`Human-in-the-loop` Workbench** tab grouping suspended items by `(stageId, reasonCode)` for 1-click bulk group actions or per-item custom JSON `resumeData`.
  - CLI & REST HITL resume endpoints: `aqven pipeline resume <pipeline-run-id> --action <name> [--resume-data <json>] [--stage <id>] [--reason <code>] [--items k1,k2]`, `aqven resume <run-id> --action <name>`, `POST /api/pipeline-runs/:id/hitl/resume`, and `POST /api/runs/:id/hitl/resume`.
- **In-Place Stage-Checkpoint Retry & `--force-danger` Cross-Fix Replay (`@aqven/runtime`, `@aqven/studio`):**
  - Added `aqven pipeline retry <pipeline-run-id> [--stage <stage-id>] [--items k1,k2] [--model <id>] [--force-danger] [--json]` (`retryPipelineRun` / `POST /api/pipeline-runs/:id/retry`) to retry failed, aborted, or explicitly targeted items in place while hydrating completed upstream stages and healthy sibling `andAll` branches from durable checkpoints (including `> 256 KiB` offloaded step files).
  - Added `--force-danger` hash-mismatch guard override on both `aqven pipeline retry` and `aqven resume <run-id> --step <step-id> --force-danger` (audited via `resume_force_danger` events) so downstream prompt/code fixes can replay from compatible upstream checkpoints without re-paying earlier LLM calls.
- **Collapsible Studio Step Tree with Superseded Retry Deduplication (`@aqven/studio`, `@aqven/runtime`):**
  - Interactive collapsible Step Tree in AQVEN Studio with automatic deduplication of superseded steps and attempts across in-place checkpoint retries while preserving full historical attempt provenance.
- **Provider-Agnostic AI SDK `LanguageModelV3` & Heterogeneous Fallback Chains (`@aqven/patterns`, `@aqven/runtime`):**
  - `defineAgent({ model })` natively accepts any AI SDK `LanguageModelV3` instance (`@ai-sdk/openai`, `@ai-sdk/anthropic`, `@ai-sdk/google`, `@openrouter/ai-sdk-provider`, local engines, etc.) and heterogeneous fallback arrays (`[{ id?, model, maxRetries?, enabled?, providerOptions? }, ...]`) — e.g. pairing a primary VLM/LLM with an open-weight fallback across distinct providers.
  - Per-candidate `providerOptions` isolation prevents primary provider namespaces from leaking onto fallback models, `serializeModelSpec` hashes model configurations without exposing SDK secrets/headers, and `$0` `probe test` / `pipeline test` automatically intercepts live `LanguageModelV3` instances.
- **AI SDK v6 Server-Side `ProviderTool` Support (`@aqven/patterns`, `@aqven/runtime`):**
  - `defineAgent({ tools })` and `defineInference({ tools })` normalize AI SDK v6 server-side `ProviderTool` descriptors (`{ type: "provider", id }`, such as `openrouter.tools.webSearch(...)`) for VoltAgent tool registration and automatically suppress guided JSON-schema `responseFormat` during active tool-call turns (`toolChoice !== "none"`) so open-weight vLLM/SGLang/XGrammar engines never mask `<tool_call>` tokens.
- **Expanded Platform Error Registry & Gateway/Stream Resiliency (`@aqven/core`):**
  - Added `ContentBlockedError` (`content_blocked`), `ContextLengthExceededError` (`context_length_exceeded`), and `InvalidRequestError` (`invalid_request`) with `retryable: false` so deterministic moderation blocks, context-window overflows, and modality rejections bypass wasted same-model retries and trigger immediate `llm_fallback`.
  - Classified transient Cloudflare/CDN `520–530`, `529 overloaded_error`, Cloudflare WAF `Error 1015` rate limits, Envoy upstream disconnects, and Node/Undici mid-stream transport drops (`terminated`, `other side closed`, `UND_ERR_SOCKET`, `ERR_HTTP2_GOAWAY_SESSION`, HTTP 200 SSE disconnects) with `retryable: true`, overriding spurious upstream `isRetryable: false` flags.
- **Unified `p-queue` Concurrency Strategies & V8 GC Pull-Backpressure (`@aqven/runtime`, `@aqven/patterns`):**
  - Rebuilt `LlmQueue` on `p-queue` with cascading `provider+model -> provider -> defaultLimit` route resolution (`resolveProviderRouteKey`, `resolveRouteLimit`), `wrapEmbedderWithQueue`, and three route strategies: `"auto"` (AIMD + debounced 429 backoff + proactive rate-limit header pausing), `"max"` (full-window saturation + pause-until-reset + head-of-line `priority: 1` 429 replay), and `"fixed"`.
  - Added `workflows.maxInFlight`, serialized `andForEach` pull-backpressure (`createPullBackpressureGate` + `llmQueue.waitForBackpressure()`), and immediate settled execution cache release (`releaseExecution`) so multi-item multimodal campaigns maintain flat V8 heap usage.
- **Studio Real-Time Live Mode, `O(log N)` Journal Watermarks & Zero-OOM Batch Hydration (`@aqven/runtime`, `@aqven/studio`, `@aqven/shared`):**
  - Added `GET /api/pulse` (`O(log N)` SQLite rowid/status watermarks across runs, steps, attempts, pipeline campaigns, HITL gates, and batch jobs), cross-tab `BroadcastChannel` leader coordination, dirty-form guards, and dynamic loopback + `STUDIO_ORIGINS` CORS.
  - Replaced full-table journal scans with indexed active-run subqueries, `loadSingleRunRecord`, `octet_length(...)` payload sizing, and sliced `request_json` batch hydration (`loadBatchRequestBodiesInSlices`) to eliminate multi-GB V8 heap spikes on large multimodal batch completions.
- **Redesigned Multi-Page Website & AI Documentation Bundle (`@aqven/site`, `@aqven/docs`, `@aqven/harness`):**
  - Expanded `aqvenstudio.com` with dedicated `/features/*` deep dives, `/use-cases/`, `/compare/`, `/roadmap/`, the Async Batch Inference guide (`/workflows/batch-inference/`), updated 6-skill `@aqven/harness` instructions, and synchronized `/llms.txt` + `/llms-full.txt` bundles.

## [0.1.6]

### Added

- Baseline public release of the `@aqven/*` monorepo (`@aqven/create`, `@aqven/patterns`, `@aqven/matching`, `@aqven/runtime`, `@aqven/harness`, `@aqven/docs`, `@aqven/journal`, `@aqven/db`, `@aqven/shared`, `@aqven/core`).
- Declarative Probe SDK (`defineAgent`, `definePrompt`, `defineInference`, `defineWorkflow`, `defineProbe`) with `promptedEnum`, `allowedField`, `withCompleteness`, multimodal schema annotations (`mediaPath`, `mediaUrl`, `mediaBase64`, `contentText`, `withContent`), and workflow escalation patterns (`andForEach`, `andMerge`, `andCriticLoop`, `andDivergent`).
- Relational `check.*` and reference-free `metric.*` evaluation algebras, `$0` static validation (`aqven probe validate`), `$0` deterministic mock selftests (`aqven probe test`), immutable Golden Datasets (`Recall`, `Precision`, `F1`, partition `ARI`), and 3-layer `StabilityReport` matrices (`pass@1`, `pass^m`).
- Local **AQVEN Studio** UI, bounded-context stdio MCP server (`aqven mcp`), and the 6-skill coding-agent harness (`aqven-docs`, `aqven-loop`, `aqven-models`, `aqven-build`, `aqven-evaluate`, `aqven-debug`).
