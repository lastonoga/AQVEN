---
title: AQVEN Studio UI
description: Inspect interactive workflow graphs, side-by-side run comparisons, full LLM message traces, stability heatmaps, and Golden review queues visually in your browser.
---

## Why Studio exists

Raw megabyte JSON logs make it hard for humans to spot step diffs, flaky boundary items, or prompt bloat across 15 iterations. **AQVEN Studio** (`@aqven/studio`) is a schema-driven local web app that adapts automatically to any probe's fields, checks, and enums—zero custom UI code required.

## Starting Studio

Inside any project created with `npm create @aqven@latest`:

```bash
npm run studio
# Or pass an explicit port:
npx aqven studio --port 4174
```

![AQVEN Studio Overview — Probe health, 10/10 Golden coverage, incident-clusters metric, and run history](/screenshots/studio-overview.webp)

## Screen-by-screen tour

| Route | Screen | What you inspect |
|---|---|---|
| `/` | **Overview** | Active probes, recent smoke/full runs, status badges, dataset list, and cost summary. |
| `/probes/:id` | **Probe Hub** | Interactive **WorkflowGraph** DAG (click any node for step contract & prompt), live **ValidationStrip** (`✓ Build clean`), Partition & Identity rules, **VersionsTable** + **VersionDiffDrawer**, and run matrices. |
| `/runs/:id` | **Run Inspector** | **RunCard** (status, duration, tokens, provider cost breakdown), **StepsTab** (hierarchical step tree + **LlmMessageTrace** showing rendered prompt, `allowedSets`, raw output, parsed JSON, and retry traces), **GoldenTab** (`ChecksTable`, semantic match tables, and Partition `ARI`/`F1`). |
| `/compare` | **Compare Runs** | Side-by-side Run A vs. Run B diff showing metric `Δ`, check flips, Golden coverage delta, and Partition `ARI`/`F1` gains. |
| `/matrix/:id` | **Stability & Variant Matrix** | **DecisionKpis**, **FieldsTab** (`FieldStabilityCard`, `PresenceStrip`, `RepSquares`, `ItemDrawer`), **PartitionTab** (ARI & pairwise F1 heatmap), **IssuesTab** (actionable flaky items), and **RunsTab**. |
| `/golden/:id` | **Golden Benchmark** | Versioned Golden items and human verdict review (`keep` / `drop` / `fix` with rationale). |
| `/datasets` | **Datasets** | Input manifest inspection and run usage history. |

![AQVEN Studio Probe Definition — Build clean validation, 2-step workflow graph, Partition spec, and contract checks](/screenshots/studio-probe-definition.webp)

## See also

- [One-command CLI trace triage & resume](/tooling/cli-debugging/)
- [Connecting coding agents (MCP & Skills)](/tooling/coding-agents/)
