---
title: MCP server reference
description: Input contracts, payload caps, offset pagination, and byte-range content reads for all aqven_* tools exposed by aqven mcp to AI coding agents.
---

## Starting the MCP stdio server

```bash
npx aqven mcp [--enable-finalize]
# Or via the pre-wired package.json script:
npm run --silent mcp
```

All read-only tools return `{ schemaVersion: 1, data, page }` with a `128 KiB` summary cap and `32 KiB` maximum chunk size (`16 KiB` default) for byte-ranged content reads. List, detail, and trace tools accept `offset` (default `0`) alongside `limit` for deterministic pagination without blowing context windows.

## Read-only inspection & validation tools

| Tool | Key arguments | Purpose |
|---|---|---|
| `aqven_runs_list` | `probe?`, `matrix?`, `matrixOnly?`, `statuses?`, `kind?`, `dataset?`, `hash?`, `since?`, `limit?`, `offset?` | Filter and paginate experiment runs (`limit <= 100`, default `25`). |
| `aqven_run_get` | `runId`, `selectors?` (`steps`, `attempts`, `checks`, `metrics`, `notes`, `artifacts`, `events`), `attemptStatuses?`, `item?`, `stage?`, `eventTypes?`, `limit?`, `offset?` | Fetch structured run summary and paginated detail collections (`limit <= 100`, default `50`). |
| `aqven_run_trace` | `runId`, `includeAttempts?`, `limit?`, `offset?` | Hierarchical execution trace (`parentStepRowId`, `parentStepId`, loop `iteration`, `providerObserved`, `error.code`, `retryTrace`, `llm_fallback`; `limit <= 500`, default `200`). |
| `aqven_step_get` | `step` (`stepRowId` or `<runId>:<stepId>[#<N>]`), `runId?`, `includeAttempts?`, `previewBytes?` | Step metadata, hierarchy, attempts, retry/fallback traces, and bounded previews (`previewBytes <= 4096`, default `512`). |
| `aqven_step_content` | `step`, `runId?`, `part` (`"input" \| "output" \| "attempts"`), `offset?`, `limit?` | Bounded base64 byte-range reads of full step payloads or linked attempts with `sha256` descriptor. |
| `aqven_attempt_get` | `attemptId` | Attempt metadata, usage, cost, `providerObserved`, and body descriptors. |
| `aqven_attempt_content` | `attemptId`, `field` (`input\|prompt\|messages\|raw\|parsed\|errorDetails\|usage`), `offset?`, `limit?` | Bounded base64 byte-range reads of large attempt fields with `sha256` descriptor. |
| `aqven_artifact_get` | `runId`, `name`, `offset?`, `limit?` | Artifact descriptor; supplying `limit` also returns a bounded base64 byte range. |
| `aqven_matrices_list` | `probe?`, `limit?`, `offset?` | List stability and variant matrices (`limit <= 100`, default `25`). |
| `aqven_matrix_get` | `matrixId`, `selectors?` (`runs`, `infra`, `report`, `items`), `limit?`, `offset?` | Matrix summary and paginated stored stability report collections (never recomputes). |
| `aqven_matrix_content` | `matrixId`, `part?` (`"full" \| "report" \| "goldenReport" \| "items" \| "betweenValues"`), `byteOffset?`, `maxBytes?` | Bounded base64 byte-range reads of large stored matrix stability reports (or a specific slice) with `sha256` descriptor. |
| `aqven_probe_validate` | `probeId`, `checkGoldenSet?` | Run zero-cost static & dry-build validation (`validateProbeDefinition`) with loaded `AqvenConfig`. |

## Write-gated tool (`--enable-finalize`)

- `aqven_run_finalize_orphaned`: `{ runId, orphaned: true, reason, apply? }` — dry-run by default; requires interactive human form elicitation when `--enable-finalize` and `apply: true` are set.
