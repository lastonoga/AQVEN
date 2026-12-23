---
name: aqven-debug
description: Diagnoses AQVEN probe and pipeline validation errors, failed mock tests, HITL suspensions, asynchronous batch campaigns (waiting_batch, batch-* readiness issues, poison-pill quarantine), checkpoint retries, VLM content_blocked / batch poisoning, aborted or slow runs, schema rejections, and Golden regressions using CLI, REST, and MCP trace tools (aqven_probe_validate, aqven_pipeline_validate, aqven_pipeline_run_get, aqven_batches_list, aqven_batch_sync, aqven_run_conclude, aqven_run_trace, aqven_step_get, aqven_step_query, aqven_step_content). Use first whenever any check, validation, probe run, or pipeline campaign fails, suspends, parks in waiting_batch, stalls, or diverges.
---

# Validation Diagnostics, Pipeline/HITL Recovery & Trace Investigation (`aqven-debug`)

## MUST

1. **Never edit a prompt, probe, or pipeline before reading the failing trace:** Eyeballing final JSON or guessing from `status=done` / `status=error` / `status=blocked` leads to blind edits. Read the exact rendered `prompt` + `raw` model output + `errorDetails` first.
2. **Use bounded MCP / CLI trace tools — never read `.aqven/` SQLite files directly** and never spawn subagents to run 100 individual `run_get` calls.
3. **Separate dataset/test bugs from probe bugs:** When a check fails on every model or contradicts clear raw text, audit the dataset item, `prepareInput` / `prepareItems`, and Golden label before blaming the LLM.
4. **Never kill shared Studio/API processes with `pkill`:** Use the project's managed dev scripts or MCP read tools.
5. **Fix root causes bottom-up & recover from checkpoints in place:** Never play heuristic whack-a-mole (thrashing thresholds, stripping punctuation to hide weak embeddings, or swallowing errors), and never restart a multi-stage campaign from stage 1 when upstream checkpoints are valid.

---

## Fast 3-Step Probe Investigation Protocol (MCP & CLI)

Diagnose any probe run in **at most 3 calls**:

### 1. One-call run conclusion & tree overview — find what failed first
- **MCP (start here):** `aqven_run_conclude({ runId })` — returns checks (failed-first), metrics, delta vs previous run, persisted Golden summary + bounded `missing`/`runOnly`/`partitionMoved`, attempt/runaway stats, per-step rollup, and notes in **1 call**.
- **MCP (execution tree):** `aqven_run_trace({ runId, includeAttempts: true })`
- **CLI:** `npm run aqven -- conclude <runId>` / `npm run aqven -- run <runId> --trace`
- *What to look for:* First red/repaired step in the hierarchy (`parentStepId`, loop `iteration`), `modelObserved` vs requested model, `providerObserved`, `error.code` / `errorDetails.class`, `retryTrace`, `llm_fallback`, and token/latency outliers.

### 2. Inspect the failing step or query payloads across steps/runs
- **MCP (single step):** `aqven_step_get({ runId, step: "<stepId>#<iter>", includeAttempts: true })`
- **MCP (cross-step / cross-matrix JSON search):** `aqven_step_query({ runId | matrixId, stepId?, part: "output" | "input", jsonPath?, match?, fields?, limit?, offset? })` — traces where a specific entity or field value appeared, changed, or dropped across workflow stages or matrix repeats without writing ad-hoc scripts.
- **CLI:** `npm run aqven -- step <runId>:<stepId>[#<N>] --input --output --attempts`
- *Note:* Append `#1`, `#2`, … for cyclic `andCriticLoop` iterations so you inspect the full progression across writer/critic turns rather than only the last turn.

### 3. Read exact `prompt`, `raw`, or `errorDetails` slices on the failing attempt
- **MCP:** `aqven_attempt_content({ attemptId, field: "prompt" | "raw" | "parsed" | "errorDetails", encoding: "utf8", jsonPath?, offset: 0, limit: 16384 })` (same `encoding: "utf8"` + optional `jsonPath` works on `aqven_step_content`, `aqven_artifact_get`, and `aqven_matrix_content`).
- **Golden diff, run A/B comparison & stability matrix (all via MCP):**
  - `aqven_run_get({ runId, selectors: ["golden"], goldenSlice: "summary" | "missing" | "runOnly" | "matched" | "fields" | "partition" | "confusion", limit?, offset? })` (or CLI `aqven run <runId> --golden --json`; add `--recompute` if `state === "stale"`).
  - `aqven_run_compare({ runA, runB })` — side-by-side comparability checks, `metricsAB`, `checkFlips`, `stepDiffs`, and `goldenDiff`.
  - `aqven_matrix_get({ matrixId, selectors: ["summary", "metrics", "flaky", "intraRunSplits"], match?, minPresent?, maxPresent?, limit?, offset? })` (run `aqven stability recompute <matrixId>` if `reportState === "stale"`). For raw streaming, use `aqven_matrix_content`.
  - `aqven_history({ probeId })` & `aqven_note_add({ runId, text })` — inspect the iteration chain and record falsifiable hypotheses.

---

## Pipeline, HITL & Checkpoint Retry Diagnostics

### 1. Diagnosing a Multi-Stage `definePipeline` Campaign
1. **`$0` Pre-flight validation:** Run `aqven_pipeline_validate({ pipelineId })` (or `npm run aqven -- pipeline validate <id>`) + `$0` mock `npm run aqven -- pipeline test <id> --dataset <path> [--auto-action <name>]` before spending tokens.
2. **Campaign funnel & stage rollup:** Call `aqven_pipeline_run_get({ pipelineRunId, status?, limit?, offset? })` (and `aqven_pipelines_list` / `aqven_pipeline_get` for topology). Inspect `stages[]` for per-stage funnel drop-offs (`blocked`, `suspended`, `error`), `checks[].failedItems` (`{ itemKey, runId, message }`), `metrics[]` quantiles (`min`, `p50`, `mean`, `max` + `minItem`/`maxItem`), `hitlGroups`, and `hashMismatch`.
3. **Drill into the failing item `runId`:** Pass any failing or outlier item's `runId` directly to `aqven_run_conclude({ runId })` and `aqven_run_trace({ runId, includeAttempts: true })`.

### 2. Resolving `suspended` Human-in-the-Loop (HITL) Campaigns
Suspended items hold `$0` active CPU/tokens while waiting for an action from `availableActions` (e.g. `["retry_with_note", "continue", "block"]` on `reasonCode: "stage_check_failed"`, or custom step actions), grouped by `(stageId, reasonCode)` in `hitlGroups`:
- **Studio UI:** Click the header **Notifications** bell or open the pipeline run's **`Human-in-the-loop`** tab to inspect `suspendData`, click **Continue with comment** (`retry_with_note`, re-running the stage agent immediately on live `LlmQueue` with human guidance injected into `modelMessages`), or apply bulk/per-item decisions.
- **CLI:** `npm run aqven -- pipeline resume <pipeline-run-id> --action <name> [--resume-data '<json>'] [--stage <stage-id>] [--reason <code>] [--items k1,k2]` (standalone probe run: `npm run aqven -- resume <run-id> --action <name> [--resume-data '<json>']`).
- **REST API:** `GET /api/hitl/notifications`, `POST /api/pipeline-runs/:id/hitl/resume`, `POST /api/runs/:id/hitl/resume` (plus `POST /api/runs/:id/resume` for UI-owned process resume).

### 3. In-Place Checkpoint Recovery (`pipeline retry` & `resume --force-danger`)
Recover `blocked`, `error`, or `aborted` items **in place** without re-paying completed upstream stages or healthy parallel `andAll` sibling branches:
- **Pipeline campaign:** `npm run aqven -- pipeline retry <pipeline-run-id> [--stage <stage-id>] [--items k1,k2] [--model <id>] [--force-danger] [--json]` (REST: `POST /api/pipeline-runs/:id/retry`).
- **Standalone multi-step probe:** `npm run aqven -- resume <run-id> --step <step-id> [--force-danger]` (or `--restart` after confirming an orphaned `running` process died).
- **`--force-danger` safety contract:** By default, `pipeline retry` and `resume` reject runs whose `pipeline_hash` / `probe_hash` changed on disk. Pass `--force-danger` **only** when your edit modified a *downstream* stage/prompt/model and every hydrated *upstream* checkpoint's output schema remains 100% compatible with the downstream `input` / `adapt` contract. If an upstream output schema changed, re-run from that upstream stage instead.

### 4. Asynchronous Batch Pre-Flight, `waiting_batch` Sync & Poison-Pill Triage
1. **`$0` Batch Pre-Flight & Disconnect Selftest (mandatory before any `--batch` / `--batch-detach` spend):**
   - Static readiness: `aqven_pipeline_validate({ pipelineId, checkBatch: true })` or `npm run aqven -- pipeline validate <id> --batch [--json]` (REST: `GET /api/pipelines/:id/batch-readiness`). Inspect per-stage `mode` (`"batch"`, `"non_llm_step"`, `"sync_disabled"`, `"sync_tools"`, `"sync_no_transport"`, `"sync_unsupported_media"`) and `mediaFields`.
   - End-to-end mock selftest: `npm run aqven -- pipeline test <id> --dataset <path> --batch --simulate-disconnect` (`$0` `MockBatchTransport` verifying wave collection, `waiting_batch` detach, and `syncPipelineBatches` checkpoint resumption).
2. **Inspecting, Retrying & Advancing `waiting_batch` Campaigns (never restart from Stage 1!):**
   - **List batch jobs:** MCP `aqven_batches_list({ pipelineRunId?, status?, activeOnly? })` or CLI `npm run aqven -- batch list [--pipeline-run <id>] [--active] [--json]` (REST: `GET /api/batches`, `GET /api/batches/notifications`).
   - **Poll, ingest & resume:** MCP `aqven_batch_sync({ pipelineRunId?, batchJobId?, resumeWaitingPipelines?: true })` or CLI `npm run aqven -- batch sync [--pipeline-run <id>] [--batch <batch-job-id>] [--no-resume] [--json]` (REST: `POST /api/batches/sync`). Completed batch items hydrate directly into journaled attempts/steps and automatically advance downstream stages or next waves.
   - **Switch provider & retry a parked failed batch (`onBatchFail: "park"`):** If a batch fails after exhausting `fallbackProviderPins`, switch to a healthy batch provider without leaving batch mode via CLI `npm run aqven -- batch retry <batch-job-id> --provider <slug>` (or `--auto-provider` / `--fallback-sync`), REST `POST /api/batches/:id/retry`, or Studio's **`Batches` table -> `Retry…` Drawer**.
   - **Cancel an active batch job:** CLI `npm run aqven -- batch cancel <batch-job-id>` (REST: `POST /api/batches/:id/cancel`).
3. **Poison-Pill Quarantine (`offendingCustomId` & Failed Media URLs) vs Batch-Wide Config Failover:**
   - **Single-item poison pills:** When a provider rejects a batch submission during validation/screening due to 1 flagged request (`offendingCustomId`, e.g., prohibited image safety) OR fails downloading a specific unreachable/geo-blocked external `http(s)://` media URL (`failed to download image`), AQVEN maps the failure back to the offending `custom_id`(s), quarantines **only** those requests onto the live sync fallback path (`LlmQueue` + heterogeneous VLM fallback chain), and resubmits all remaining clean requests in a fresh batch job. Inspect quarantined items via `aqven_run_trace({ runId, includeAttempts: true })`.
   - **Batch-wide configuration / grammar errors:** When an upstream batch backend rejects intake across requests (e.g., `"cannot share an upstream input with the requests before it"` on heterogeneous per-request `response_format` schemas), AQVEN classifies it as a batch-wide configuration error (never misclassifying a mentioned `req_*` ID as a poison pill) and fails over across `fallbackProviderPins` while preserving `route.batchModelId` (or parks cleanly under `onBatchFail: "park"`).

### 5. Unified Control Plane Diagnostics (`aqven controller` & Studio `/system`)
- **Controller status & diagnostic check:** `npm run aqven -- controller status [--json]` and `npm run aqven -- controller check [--json]` (REST: `GET /api/controller/health`, `POST /api/controller/reconcile`).
- **Durable multi-epoch event log & jobs:** `npm run aqven -- controller logs [--level info,warn,error] [--component reconciler,worker,batch,llm_broker,lease,daemon] [--epoch <N>] [--job <id>] [--limit 100] [--json]` (REST: `GET /api/controller/logs`, `GET /api/controller/jobs`), or open Studio's **`System`** page (`/system`) to inspect live reconciler checks, `CrashLoopBackOff` restarts, Worker Pod PIDs, and Central `LlmBroker` route states.

---

## Symptom -> Root Cause -> Exact Fix Matrix

| Observed Symptom | Root Cause Class | Exact Action |
|---|---|---|
| Item text is missing or empty inside `attempt.prompt` | **Wiring bug** | Fix `prepareInput` / `prepareItems`, `definePrompt` `vars`, `andProbe({ adapt })`, or `andAgent({ input })` selector. Do **not** touch prompt instructions. |
| `attempt.raw` is cut off mid-JSON (`finish_reason: length`) | **Token / Reasoning truncation** | Check `usage`: if hidden reasoning ate `max_tokens`, lower reasoning effort or raise `maxOutputTokens` (`aqven-models`), configure bounded clean retry `retry: { truncated: 1 }`, and guard regressions with `check.attempts({ maxRunaway: 0 })`. |
| `ContentBlockedError` (`[content_blocked]` / `PROHIBITED_CONTENT`, `IMAGE_SAFETY`, `content_filter`) or clean images failing alongside 1 flagged image | **VLM safety block / Batch Poisoning** | `content_blocked` is `retryable: false` (skips wasted same-model retries). Switch multi-image calls to **1-image batching (`batchSize = 1` over `LlmQueue`)** so 1 flagged asset never poisons a batch, configure a permissive VLM fallback chain (`model: [primary, fallback]`), and omit unsupported `reasoning` parameters on non-reasoning fallbacks when `require_parameters: true` (`aqven-models`). |
| `OUTPUT_SCHEMA_REJECTED` ("too many states" / grammar error) | **Schema state-space** | Shrink enum list to consumer's real needs, flatten deeply nested objects, batch items via `andForEach`, or pin an upstream with full `structured_outputs` support (`aqven-models`). |
| `allowed-set` or `exact-cover` repair loop exhausted | **ID / Coverage failure** | Inspect `raw`: if model invented IDs, ensure source IDs are clearly rendered in `prompt`; if tail items were dropped on a huge list, split into smaller batches (`andForEach`). |
| Cyclic `mergeIntoId`, self-merge, or merge into `"drop"` node | **Broken merge graph** | Wire `validate: ({ output }) => validateMergeGraph(output.decisions, spec)` on `defineInference` so structural graph errors trigger bounded LLM auto-repair before `resolveMergeGraph`. |
| `check.attempts` fails (`failedAttempts > 0` or `runawayAttempts > 0`) | **Hidden retry / truncation debt** | Inspect `aqven_run_trace` for repaired/retried attempts or `finish_reason: "length"` runaways — fix schema/token budget so runs pass cleanly on attempt 1. |
| `modelObserved` or `providerObserved` differs from agent config | **Unpinned routing** | Pin the upstream provider/snapshot explicitly on the `LanguageModelV3` instance in `agents/providers.ts` (`aqven-models`). |
| Run or campaign aborted mid-way on `429`, `502`, or timeout | **Transient infra abort** | Tune `LlmQueue` strategy/limits in `aqven.config.ts`, then recover in place via `aqven pipeline retry <id>` or `aqven resume <id> --step <stepId>` instead of restarting from stage 1. |
| `pipeline retry` or `resume` refuses due to `pipeline_hash` / `probe_hash` mismatch after fixing a downstream stage | **Checkpoint hash guard** | Confirm all hydrated upstream checkpoint schemas still match the downstream `input`/`adapt` contract; if compatible, pass `--force-danger`. If an upstream schema changed, re-run from that upstream stage. |
| `andCriticLoop` hits `stalled` or `exhausted` repeating same critique | **Critic overloop** | Inspect `#1`, `#2`, `#3` steps: either critic asks for something the schema/input forbids (fix spec) or `shouldStop` needs repeat-critique detection. |
| Output is valid and reasonable on real text, but `golden_match` failed | **Matcher or Stale Golden** | Check whether wording is an acceptable synonym (relax `stability.fields` matcher) or Golden label is wrong (`golden fork` with owner sign-off). |
| Lowering a matcher `threshold` merges unrelated items while raising it splits real equivalents (Precision–Recall seesaw) | **Overlapping embedding space (`ROC-AUC < 0.85`), NOT a threshold bug** | Stop tuning `threshold` or `clustering` modes. Run a 12-pair (`6 pos + 6 hard neg`) `ROC-AUC` micro-benchmark across 3–5 candidate embedders (`aqven-models`) and upgrade `resources.embedder`. |
| Valid schema & clean prompt, but 3–4 items flip answers across 10 runs | **Boundary ambiguity or `int4` drift** | Add 1 crisp boundary rule with 1–2 examples to `promptedEnum` / `prompt.ts`, or test `fp8`/`bf16` vs `int4` (`aqven-models`). |

---

## Pre-Flight `$0` Validation Codes (`aqven_probe_validate` & `aqven_pipeline_validate`)

Always run `aqven_probe_validate({ probeId })` / `aqven_pipeline_validate({ pipelineId })` after every code edit before spending tokens:

| Diagnostic Code | Fix |
|---|---|
| `prompt-missing-var` / `prompt-unused-var` / `prompt-malformed-braces` | Align `{{var}}` placeholders (exact double braces, no spaces) with `definePrompt({ vars })`. |
| `allowed-set-mismatch` / `universe-ref-missing` | Align `allowedField("x")`, `allowedSets.x`, and `withCompleteness({ universe: "x" })`. |
| `bare-enum-in-output` / `output-object-not-strict` / `prompted-enum-duplicated` | Use `promptedEnum`, add `.strict()` to every output `z.object(...)`, and delete hand-copied enum lists from `prompt.ts`. |
| `schema-json-unrepresentable` / `non-durable-workflow-schema` | Replace `z.date()`, `z.map()`, `z.set()`, `z.bigint()`, `z.transform()` with pure JSON Zod types. |
| `output-inline-media-forbidden` / `PIPELINE_STAGE_OUTPUT_INLINE_MEDIA_FORBIDDEN` / `PIPELINE_OUTPUT_INLINE_MEDIA_FORBIDDEN` | Never emit `mediaBase64()` or inline base64/binary blobs in `workflow.result`, `pipeline.result`, or HITL schemas; persist files/blobs and pass `mediaPath()` / `mediaUrl()` references instead (`aqven-build`). |
| `batch-invalid-min-batch-size` | Keep `batch.minBatchSize >= 2` (default `2`) in `aqven.config.ts`; single-request buckets automatically bypass Batch API onto live `LlmQueue` (`aqven-models`). |
| `missing-embedder-resource` | Configure `resources.embedder` (`AiSdkEmbeddingAdapter`) in `aqven.config.ts`. |
| `critic-loop-unbounded` / `critic-same-as-writer` / `divergent-writers-check` | Add `shouldStop` / iteration bound to `andCriticLoop`, give critic distinct instructions, and use >=2 distinct writers in `andDivergent`. |
| `matcher-threshold-range` / `stability-fields` | Keep thresholds in `[0, 1]` (e.g. `0.85`, never `85`) and align `stability.fields` keys with `stability.items` return shape. |
| `PIPELINE_DUPLICATE_STAGE_ID` / `PIPELINE_STAGE_MISSING_WORKFLOW` / `PIPELINE_STAGE_NO_EVALUATE` | Pass unique `{ id }` when reusing a probe across `definePipeline` stages, ensure every stage probe defines `workflow`, and attach `probe.evaluate` checks/metrics. |
| `batch-not-configured` / `batch-unknown-default-transport` / `batch-no-transport` / `batch-unknown-route-transport` | Register at least one `BatchTransport` in `aqven.config.ts` (`batch.transports`) and align `batch.defaultTransport` and `batch.routes[*].transport` keys (`aqven-models`). |
| `batch-route-disabled` | Stage matched `batch.routes[key].enabled = false` and will run on sync `LlmQueue` (error only under `onUnsupportedMedia: "error"`). Re-enable route or pass `{ batch: false }` intentionally on `andProbe`. |
| `batch-structured-outputs-unsupported` / `batch-unsupported-model` | Use a `BatchTransport` with `capabilities.structuredOutputs: true` and verify `supportsModel` / `batch.routes[key].batchModelId` (`aqven-models`). |
| `batch-untyped-custom-messages` | Annotate multimodal fields in `schema.ts` with `mediaUrl()`, `mediaPath()`, `mediaBase64()`, or `withContent()` so `$0` `--batch` validation can verify transport media capabilities statically (`aqven-build`). |
| `batch-unsupported-media` / `batch-media-sync-fallback` | Transport lacks inline/URL support for a stage's media field: configure `batch.stageMedia` (`blob -> https://` presigned URL) in `aqven.config.ts`, use `mediaUrl()`, or let `onUnsupportedMedia: "fallback_sync"` route that stage over live `LlmQueue` (`aqven-models`). |
