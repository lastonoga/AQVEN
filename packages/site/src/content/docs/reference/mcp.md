---
title: MCP server reference
description: Input contracts, payload caps, and byte-range pagination for all aqven_* tools exposed by aqven mcp to AI coding agents.
---

## Starting the MCP stdio server

```bash
npx aqven mcp [--enable-finalize]
# Or via the pre-wired package.json script:
npm run --silent mcp
```

All read-only tools return `{ schemaVersion: 1, data, page }` with a `128 KiB` summary cap and `32 KiB` maximum chunk size for byte-ranged content reads.

## Read-only inspection & validation tools

| Tool | Key arguments | Purpose |
|---|---|---|
| `aqven_runs_list` | `probe?`, `matrix?`, `matrixOnly?`, `statuses?`, `kind?`, `dataset?`, `hash?`, `since?`, `limit?` | Filter and paginate experiment runs. |
| `aqven_run_get` | `runId`, selectors (`steps`, `attempts`, `checks`, `metrics`, `notes`, `artifacts`, `events`) | Fetch structured run summary and selected details. |
| `aqven_run_trace` | `runId`, `includeAttempts?`, `limit?` | Hierarchical execution trace (`parentStepRowId`, loop `iteration`, `providerObserved`, `error.code`, `retryTrace`, `llm_fallback`). |
| `aqven_step_get` | `step` (`stepRowId` or `runId:stepId[#N]`), `runId?`, `includeAttempts?`, `previewBytes?` | Step metadata, hierarchy, attempts, and truncated previews. |
| `aqven_step_content` | `step`, `part` (`"input" \| "output" \| "attempts"`), `offset?`, `limit?` | Bounded base64 byte-range reads of full step payloads or linked attempts. |
| `aqven_attempt_get` | `attemptId` | Attempt metadata, usage, cost, and error details. |
| `aqven_attempt_content` | `attemptId`, `field` (`input\|prompt\|messages\|raw\|parsed\|errorDetails\|usage`), `offset?`, `limit?` | Bounded base64 byte-range reads of large attempt fields. |
| `aqven_artifact_get` | `runId`, `name`, `offset?`, `limit?` | Artifact descriptor or bounded byte-range content. |
| `aqven_matrices_list` | `probe?`, `limit?` | List stability and variant matrices. |
| `aqven_matrix_get` | `matrixId` | Matrix summary and persisted stability report. |
| `aqven_probe_validate` | `probeId`, `checkGoldenSet?` | Run zero-cost static & dry-build validation with loaded `AqvenConfig`. |

## Write-gated tool (`--enable-finalize`)

- `aqven_run_finalize_orphaned`: `{ runId, orphaned: true, reason, apply? }` — dry-run by default; uses form elicitation when `--enable-finalize` is enabled.
