---
title: MCP server reference
description: Input contracts, payload caps, offset pagination, and byte-range content reads for all aqven_* probe and pipeline tools exposed by aqven mcp to AI coding agents.
---

## Starting the MCP stdio server

```bash
npx aqven mcp [--enable-finalize]
# Or via the pre-wired package.json script:
npm run --silent mcp
```

All read-only tools return `{ schemaVersion: 1, data, page }` with a `128 KiB` summary cap and `32 KiB` maximum chunk size (`16 KiB` default) for byte-ranged content reads. List, detail, and trace tools accept `offset` (default `0`) alongside `limit` for deterministic pagination without blowing context windows. Content tools support `encoding: "base64" | "utf8"` (default `"base64"`) and optional `jsonPath` extraction so agents can inspect structured slices directly.

## Probe, run, step & matrix inspection tools

| Tool | Key arguments | Purpose |
|---|---|---|
| `aqven_runs_list` | `probe?`, `matrix?`, `matrixOnly?`, `statuses?`, `kind?`, `dataset?`, `hash?`, `since?`, `limit?`, `offset?` | Filter and paginate experiment runs (`limit <= 100`, default `25`). |
| `aqven_run_conclude` | `runId`, `failedLimit?`, `goldenLimit?` | One-call diagnosis kit: run metadata, checks (failed-first), metrics (enriched with `polarity`, `target`, `unit`, `desc`, `targetMet`), polarity-aware `deltaVsPrevious` (`improved`), persisted Golden summary + bounded `missing`/`runOnly`/`partitionMoved`, attempt/runaway stats, per-step rollup, and notes. |
| `aqven_run_compare` | `runA`, `runB`, `limit?`, `offset?` | Side-by-side comparison with comparability guards, polarity-aware `metricsAB` (`improved` across all 5 metric shapes), `checkFlips`, `stepDiffs`, and `goldenDiff` (`newlyMatched`, `newlyMissing`, `partitionDelta`). |
| `aqven_run_get` | `runId`, `selectors?` (`steps`, `attempts`, `checks`, `metrics`, `notes`, `artifacts`, `events`, `golden`), `goldenSlice?` (`summary\|missing\|runOnly\|matched\|fields\|partition\|confusion`), `attemptStatuses?`, `item?`, `stage?`, `eventTypes?`, `limit?`, `offset?` | Fetch structured run summary, paginated detail collections (`limit <= 100`, default `50`), and multi-dimensional slices of the persisted Run-vs-Golden report. |
| `aqven_run_trace` | `runId`, `includeAttempts?`, `limit?`, `offset?` | Hierarchical execution trace (`parentStepRowId`, `parentStepId`, loop `iteration`, `providerObserved`, `error.code`, `retryTrace`, `llm_fallback`; `limit <= 500`, default `200`). |
| `aqven_step_get` | `step` (`stepRowId` or `<runId>:<stepId>[#<N>]`), `runId?`, `includeAttempts?`, `previewBytes?` | Step metadata, hierarchy, attempts, retry/fallback traces, and bounded previews (`previewBytes <= 4096`, default `512`). |
| `aqven_step_query` | `runId? \| matrixId?`, `stepId?`, `part?` (`"output" \| "input"`), `jsonPath?`, `match?`, `fields?`, `limit?`, `offset?` | Search, slice, and project JSON payloads across all steps of a run or across a named step in every run of a matrix. |
| `aqven_step_content` | `step`, `runId?`, `part` (`"input" \| "output" \| "attempts"`), `encoding?`, `jsonPath?`, `offset?`, `limit?` | Bounded byte-range reads (`base64` or `utf8`, optional `jsonPath`) of full step payloads or linked attempts with `sha256` descriptor. |
| `aqven_attempt_get` | `attemptId` | Attempt metadata, usage, cost, `providerObserved`, and body descriptors. |
| `aqven_attempt_content` | `attemptId`, `field` (`input\|prompt\|messages\|raw\|parsed\|errorDetails\|usage`), `encoding?`, `jsonPath?`, `offset?`, `limit?` | Bounded byte-range reads (`base64` or `utf8`, optional `jsonPath`) of large attempt fields with `sha256` descriptor. |
| `aqven_artifact_get` | `runId`, `name`, `encoding?`, `jsonPath?`, `offset?`, `limit?` | Artifact descriptor; supplying `limit` also returns a bounded byte range (`base64` or `utf8`, optional `jsonPath`). |
| `aqven_matrices_list` | `probe?`, `limit?`, `offset?` | List stability and variant matrices (`limit <= 100`, default `25`). |
| `aqven_matrix_get` | `matrixId`, `selectors?` (`runs`, `infra`, `report`, `items`, `summary`, `metrics`, `flaky`, `intraRunSplits`), `match?`, `minPresent?`, `maxPresent?`, `limit?`, `offset?` | Matrix summary and compact multi-dimensional stability slices (`probeMetrics` with `pooledValue`, `targetMetRuns`, `polarity`, `stats`, and `byRun`; check pass rates; filtered flaky items; intra-run splits) without exceeding the 128 KiB cap. |
| `aqven_matrix_compare` | `matrixA`, `matrixB` | Side-by-side comparison of two stability/variant matrices across `repeatabilityAB` (`pass@1`, `pass^m`, `gap`), `goldenAB`, `partitionAB`, `infraAB`, `checksAB`, and `probeMetricsAB` (pooled ratios & cross-rep means with polarity-aware `improved` flags). |
| `aqven_matrix_content` | `matrixId`, `part?` (`"full" \| "report" \| "goldenReport" \| "items" \| "betweenValues"`), `encoding?`, `jsonPath?`, `byteOffset?`, `maxBytes?` | Bounded byte-range reads (`base64` or `utf8`, optional `jsonPath`) of large stored matrix stability reports with `sha256` descriptor. |
| `aqven_history` | `probeId`, `limit?`, `offset?` | Probe iteration chain with metrics, check pass/fail counts, Golden totals, and notes. |
| `aqven_probe_validate` | `probeId`, `checkGoldenSet?` | Run zero-cost static & dry-build validation (`validateProbeDefinition`) with loaded `AqvenConfig`. |

## Multi-stage pipeline, HITL & Batch Inference tools

| Tool | Key arguments | Purpose |
|---|---|---|
| `aqven_pipelines_list` | *(none)* | List all discovered `definePipeline` definitions (`pipelines/<name>/pipeline.ts`), stage counts, execution modes, `onCheckFail` policies, latest campaign summaries, and any load errors. |
| `aqven_pipeline_get` | `pipelineId` | Read a pipeline definition, its compiled Stage DAG (`nodes`, `edges`, `branchGroup`, `conditional`, inherited stage `checks` and `metrics` contracts), and recent campaign runs. |
| `aqven_pipeline_run_get` | `pipelineRunId`, `status?`, `limit?`, `offset?` | Inspect a pipeline campaign run: per-stage item funnel (including `waitingBatch` counts), stage `probe.evaluate` metric quantiles (`min`, `p50`, `mean`, `max`), stage check pass rates, `batches` summaries, **`hitlGroups`** grouped by `(stageId, reasonCode)` with `availableActions`, `hashMismatch` flag, and paginated item runs (`limit <= 100`, default `50`). |
| `aqven_pipeline_validate` | `pipelineId`, `checkBatch?` | Run `$0` static validation (`validatePipelineDefinition`); when `checkBatch: true`, also evaluates `batchReadiness` (`stages` `BatchStageMode`, Zod multimodal `mediaFields`, `BatchTransportCapabilities`, and `batch-*` issues). |
| `aqven_batches_list` | `pipelineRunId?`, `status?`, `activeOnly?` | List durable provider batch jobs (`batch_jobs`) across pipeline runs with status, wave index, stage, transport, model, request progress (`completedRequests / totalRequests`), `mediaItemsCount`, `payloadBytes`, and `estimatedCostUsd` / `actualCostUsd`. |
| `aqven_batch_sync` | `pipelineRunId?`, `batchJobId?`, `resumeWaitingPipelines?` | Poll remote provider `BatchTransport` jobs, ingest completed or failed results (with poison-pill `offendingCustomId` quarantine) into `.aqven/platform.db`, and automatically advance `waiting_batch` pipeline runs (default `resumeWaitingPipelines: true`). |

## Append-only & write-gated tools

- `aqven_note_add`: `{ runId, text, kind?: "human" | "auto" }` — append an iteration note/hypothesis directly to a run in the journal (non-destructive).
- `aqven_run_finalize_orphaned` (`--enable-finalize`): `{ runId, orphaned: true, reason, apply? }` — dry-run by default; requires interactive human form elicitation when `--enable-finalize` and `apply: true` are set.
