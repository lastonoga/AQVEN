---
title: AQVEN Studio UI
description: Inspect interactive probe and pipeline DAGs, HITL notifications and provider Batch Monitors, in-place pipeline retry drawers, deduplicated step trees, side-by-side run diffs, and stability heatmaps locally in your browser.
---

## Why Studio exists

Raw megabyte JSON logs make it hard for engineers to spot stage drop-offs, pending human-in-the-loop approvals, flaky boundary items, or prompt bloat across 15 iterations. **AQVEN Studio** (`@aqven/studio`) is a schema-driven local web control plane that adapts automatically to any probe or multi-stage pipeline's fields, checks, and enums—zero custom UI code required.

## Starting Studio

Inside any project created with `npm create @aqven@latest`:

```bash
npm run studio
# Or pass an explicit port:
npx aqven studio --port 4174
```

![AQVEN Studio Overview — Probe health, 10/10 Golden coverage, incident-clusters metric, and run history](/screenshots/studio-overview.webp)

## Global header controls

Across every screen in Studio, the fixed top header keeps operational status one click away:

- **Unified `Notifications` & Batch Jobs Dropdown:** Combines the live global count of suspended HITL decisions (`GET /api/hitl/notifications`) with **Batch Jobs In Progress** and **Recent Batch Updates** from the last 24 hours (`GET /api/batches/notifications`). Opening the dropdown shows pending HITL `(stageId, reasonCode)` items alongside active provider batch waves (`wave #N`, transport, model, `completed/total` request progress meters) and unread terminal batch completions/failures—with one-click navigation straight to `/pipeline-runs/:id?tab=batches` or the HITL workbench.

## Screen-by-screen tour

| Route | Screen | What you inspect & operate |
|---|---|---|
| `/` | **Overview** | Active probes, attention alerts (regressions, stale reports, errors), recent smoke/full runs, dataset catalog, and cost summary. |
| `/pipelines` | **Pipelines Dashboard** | All discovered `definePipeline` definitions (`pipelines/<name>/pipeline.ts`), stage counts, execution modes (`settle` / `fail_fast` / `auto`), `onCheckFail` policies, and latest campaign run health. |
| `/pipelines/:id` | **Pipeline Hub** | Interactive connected **Stage DAG** (probes, parallel `andAll` branches, nested sub-pipelines, deterministic steps, conditional `when` edges), inherited stage check/metric contracts, and campaign run history. |
| `/pipeline-runs/:id` | **Pipeline Campaign Inspector** | Per-stage **item funnel** (`done`, `waiting_batch`, `skipped`, `blocked`, `suspended`, `error`), stage `probe.evaluate` metric quantile rollups (**`min` / `p50` / `mean` / `max`**), stage check pass rates, dedicated **`Batches` tab / Batch Monitor** (wave progress meters, serialized byte & media counters, reconciled `actualCostUsd` vs. `estimatedCostUsd`, **Poll & Sync Now**, and per-job **Cancel** buttons), **`Human-in-the-loop` workbench tab** (`(stageId, reasonCode)` batch approval/skip cards + custom JSON `resumeData` editor), in-place **Pipeline Retry Drawer** (target failed items or a specific stage with hash-diff `forceDanger` confirmation), and filterable item runs. |
| `/probes/:id` | **Probe Hub** | Interactive **WorkflowGraph** DAG (click any node for step contract & prompt), live **ValidationStrip** (`✓ Build clean`), Partition & Identity rules, **VersionsTable** + **VersionDiffDrawer**, and run matrices. |
| `/runs/:id` | **Run Inspector** | **RunCard** (status, duration, tokens, provider cost breakdown, inline HITL resume controls when suspended), **StepsTab** (collapsible hierarchical step tree with **`↺ N older runs`** lineage deduplication across in-place retries/resumes + **LlmMessageTrace** showing rendered prompt, `allowedSets`, `<MediaValue>` previews, raw/parsed JSON, and `retryTrace` / `llm_fallback`), and **GoldenTab** (`ChecksTable`, semantic match tables, and Partition `ARI`/`F1`). |
| `/compare` | **Compare Runs** | Side-by-side Run A vs. Run B diff showing polarity-aware metric `Δ`, check flips, Golden coverage delta, and Partition `ARI`/`F1` gains. |
| `/matrix/:id` | **Stability & Variant Matrix** | **DecisionKpis** (`pass@1`, `pass^m`, `gap`), **FieldsTab** (`FieldStabilityCard`, `PresenceStrip`, `RepSquares`, `ItemDrawer`), **PartitionTab** (ARI & pairwise F1 heatmap), **IssuesTab** (actionable flaky items & intra-run splits), and **RunsTab**. |
| `/golden/:id` | **Golden Benchmark** | Versioned Golden items and human verdict review (`keep` / `drop` / `fix` with rationale). |
| `/datasets` | **Datasets** | Input manifest inspection and run usage history. |

![AQVEN Studio Probe Definition — Build clean validation, 2-step workflow graph, Partition spec, and contract checks](/screenshots/studio-probe-definition.webp)

## See also

- [Assembling proven probes into end-to-end pipelines](/workflows/assembling-pipelines/)
- [Asynchronous Batch Inference (`--batch` & Batch Monitor)](/workflows/batch-inference/)
- [Human-in-the-Loop (HITL) checkpoints](/workflows/human-in-the-loop/)
- [One-command CLI trace triage & resume](/tooling/cli-debugging/)
- [Connecting coding agents (MCP & Skills)](/tooling/coding-agents/)
