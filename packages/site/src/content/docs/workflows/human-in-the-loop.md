---
title: Human-in-the-Loop (HITL) checkpoints
description: Pause ambiguous, blocked, or borderline items durably at zero idle compute—and batch-approve, override, or skip them from AQVEN Studio UI, the CLI, or the JSON REST API.
---

## The problem

Real-world AI campaigns constantly hit **operational uncertainty** that no prompt tweak should guess through:
- An external document URL or partner endpoint is behind a firewall or temporarily unreachable.
- An extraction confidence score or borderline stage check (`onCheckFail: "suspend"`) needs compliance sign-off before updating downstream systems.
- High-value or anomalous records require a human reviewer to pick a resolution action or supply an explicit JSON override.

Without native suspension, teams either fail the entire batch, let the LLM hallucinate past missing context, or keep long-lived worker processes spinning in expensive polling loops.

AQVEN provides **durable, zero-idle-compute Human-in-the-Loop (HITL)** built on VoltAgent's checkpoint engine. Under `execution.mode: "settle"`, suspended items park cleanly in SQLite (`status = "suspended"`) while every healthy item in the campaign finishes at full speed.

```mermaid
flowchart LR
    Item["Campaign Item"] --> Stage["Pipeline Stage / Step"]
    Stage -- "Clean pass" --> Next["Downstream Stages -> done"]
    Stage -- "suspend() or onCheckFail: 'suspend'" --> DB["Durable Checkpoint (.aqven/platform.db)<br/>status = 'suspended' · 0 idle CPU/tokens"]
    DB --> Surface["Studio HITL Tab / Bell · CLI · REST API"]
    Surface -- "action + optional resumeData" --> Next
```

---

## Two ways to trigger HITL

### 1. Declarative stage-gate HITL (`onCheckFail: "suspend"`)

Any verified `Probe` can act as an automatic human review gate inside `definePipeline` without adding suspension logic to the probe itself. Set `onCheckFail: "suspend"` on the pipeline's `execution` block or on an individual `chain.andProbe(...)` stage:

```ts
import { definePipeline } from "@aqven/runtime";
import { probe as extractInvoiceProbe } from "../../probes/invoice-extract";
import { probe as reconcileLedgerProbe } from "../../probes/ledger-reconcile";

export const pipeline = definePipeline({
  id: "finance.invoice-reconcile",
  version: 1,
  input: invoiceInputSchema,
  prepareItems: loadInvoiceItems,
  execution: {
    mode: "settle", // Healthy invoices finish; flagged invoices suspend independently
    onCheckFail: "block",
  },
  build: ({ chain }) =>
    chain
      .andProbe(extractInvoiceProbe, {
        id: "extract",
        // If any check in extractInvoiceProbe.evaluate fails (e.g. line-item total mismatch),
        // park this item for human review instead of discarding the extraction
        onCheckFail: "suspend",
      })
      .andProbe(reconcileLedgerProbe, {
        id: "reconcile",
        adapt: ({ data }) => ({ invoice: data }),
      }),
});
```

When a stage check fails under `onCheckFail: "suspend"`, AQVEN persists the stage output, failed check diagnostics, and token telemetry in a durable checkpoint (`reasonCode: "stage_check_failed"`) and exposes three built-in resolution actions (`["retry_with_note", "continue", "block"]`):
- **`"retry_with_note"` (*Continue with comment*):** Re-runs the stage probe immediately on live `LlmQueue` (automatically bypassing async `--batch` queues) while injecting the prior pause reason, failed check diagnostics, and your human instruction (`resumeData.note`) into the agent's `modelMessages`—requiring zero edits to the probe's Zod input schema—and re-evaluates `probe.evaluate` afterward.
- **`"continue"`:** Accepts the already-computed stage output for `$0` / `0` LLM calls and promotes it downstream.
- **`"block"` (or `"skip_item"` / `"abort_item"`):** Marks the item `"blocked"` at this stage without affecting healthy items.

### 2. Programmatic step HITL (`suspend(...)` & `resumeData`)

Inside `defineWorkflow`, any step can declare typed `suspendSchema` and `resumeSchema` contracts on the workflow and call `await suspend(reason, suspendPayload)` when runtime data requires a human decision. When resumed, the exact step re-enters with typed `resumeData`:

```ts
import { defineWorkflow } from "@aqven/patterns";
import { z } from "zod";

export const sourceFetchWorkflow = defineWorkflow({
  id: "compliance.source-fetch",
  input: z.object({
    recordId: z.string(),
    sourceUrl: z.string(),
    cachedText: z.string().nullable(),
     firewallBlocked: z.boolean(),
  }),
  result: z.object({
    recordId: z.string(),
    verifiedText: z.string(),
    resolution: z.enum(["direct", "use_cached", "manual_override"]),
  }),
  suspendSchema: z.object({
    reasonCode: z.string(),
    sourceUrl: z.string(),
    availableActions: z.array(z.string()),
  }),
  resumeSchema: z.object({
    action: z.enum(["use_cached", "manual_override"]),
    overrideText: z.string().optional(),
  }),
  inferences: {},
  build: (_deps, { chain }) =>
    chain.andThen({
      id: "verify-source",
      execute: async ({ data, resumeData, suspend }) => {
        if (data.firewallBlocked && !resumeData) {
          return await suspend(`Source URL unreachable: ${data.sourceUrl}`, {
            reasonCode: "source_unreachable",
            sourceUrl: data.sourceUrl,
            availableActions: ["use_cached", "manual_override"],
          });
        }

        if (resumeData?.action === "manual_override") {
          return {
            recordId: data.recordId,
            verifiedText: resumeData.overrideText ?? "",
            resolution: "manual_override" as const,
          };
        }

        if (resumeData?.action === "use_cached") {
          return {
            recordId: data.recordId,
            verifiedText: data.cachedText ?? "",
            resolution: "use_cached" as const,
          };
        }

        return {
          recordId: data.recordId,
          verifiedText: data.cachedText ?? "",
          resolution: "direct" as const,
        };
      },
    }),
});
```

> [!TIP]
> **Containment-safe suspension:** AQVEN's `isWorkflowControlSignal` guard ensures `await suspend(...)` propagates cleanly even inside `andForEach` steps running with `containment: "collect"`—it is never swallowed as an ordinary item error.

---

## Managing & resolving HITL checkpoints across 3 surfaces

Suspended runs and pipeline items are grouped automatically by **`(stageId, reasonCode)`** so reviewers can either resolve an entire category in one batch action or supply custom data to a single item.

### 1. AQVEN Studio UI (`npx aqven studio`)

Studio provides two real-time visual entry points for human reviewers:

- **Fixed Header `Notifications` Bell:** Visible on every Studio screen, displaying the live global count of pending human decisions (`GET /api/hitl/notifications`) with one-click navigation straight to any suspended standalone run (`/runs/:id`) or pipeline campaign (`/pipeline-runs/:id`).
- **`Human-in-the-loop` Workbench Tab (on `/pipeline-runs/:id`):**
  - Groups suspended items into **`(stageId, reasonCode)` batch cards** showing item counts, human-readable suspension reasons, and `availableActions`.
  - Lets operators **Continue with comment** (`retry_with_note`, auto-focusing an inline instruction field with `Enter`-to-submit to re-run the paused agent with human guidance), **batch-approve or batch-block** an entire group in one click, select a subset of items, inspect per-item `suspendData` payloads, or open the **JSON `resumeData` editor** to pass structured overrides before resuming.

### 2. CLI (`aqven pipeline resume` & `aqven resume`)

Resolve suspended pipeline items in bulk—filtered by `--stage`, `--reason`, or `--items`—or resume a single standalone run from the terminal:

```bash
# Batch-resolve all items suspended with reasonCode="source_unreachable" in stage "fetch"
npm run aqven -- pipeline resume <pipeline-run-id> \
  --stage fetch \
  --reason source_unreachable \
  --action use_cached

# Resume specific items with a custom JSON resumeData payload
npm run aqven -- pipeline resume <pipeline-run-id> \
  --items rec-104,rec-209 \
  --action manual_override \
  --resume-data '{"action":"manual_override","overrideText":"Verified filings attached."}'

# Resume a single suspended run (standalone probe or individual pipeline item run)
npm run aqven -- resume <run-id> --action continue
```

For `$0` CI tests of pipelines that contain HITL checkpoints, pass `--auto-action <action>` to `aqven pipeline test`:

```bash
npm run aqven -- pipeline test finance.invoice-reconcile --dataset datasets/invoices.jsonl --auto-action continue
```

### 3. JSON REST API & MCP Server

Integrate external ticketing systems, Slack approval bots, or AI coding agents directly with AQVEN's HTTP and MCP contracts:

```bash
# 1. Poll global pending HITL notifications across all probes and pipelines
curl -s http://localhost:4174/api/hitl/notifications | jq

# 2. Batch-resume a suspended group on a pipeline campaign run
curl -s -X POST http://localhost:4174/api/pipeline-runs/<pipeline-run-id>/hitl/resume \
  -H "Content-Type: application/json" \
  -d '{
    "stageId": "fetch",
    "reasonCode": "source_unreachable",
    "action": "use_cached",
    "itemKeys": ["rec-104", "rec-209"]
  }'

# 3. Resume an individual suspended run ID with custom resumeData
curl -s -X POST http://localhost:4174/api/runs/<run-id>/hitl/resume \
  -H "Content-Type: application/json" \
  -d '{
    "action": "manual_override",
    "resumeData": { "action": "manual_override", "overrideText": "Approved by compliance." }
  }'
```

For coding agents connected via `aqven mcp`, call **`aqven_pipeline_run_get`** (`{ pipelineRunId, status: "suspended" }`) to inspect `hitlGroups`—including every `(stageId, reasonCode)` bucket, `availableActions`, item keys, and `suspendData` snapshots—within the `128 KiB` paginated MCP envelope.

---

## Outcomes

- **Zero wasted compute:** Suspended items exit memory cleanly and wait in `.aqven/platform.db` with zero open sockets or polling loops.
- **Unblocked throughput:** Clean items finish immediately under `"settle"` mode while ambiguous items queue into structured `(stageId, reasonCode)` buckets.
- **Full audit trail:** Every suspension payload, chosen human action, `resumeData` override, and downstream completion is permanently journaled on the run timeline.

## See also

- [Assembling proven probes into end-to-end pipelines](/workflows/assembling-pipelines/)
- [Studio UI & Notifications Bell](/tooling/)
- [CLI command reference](/reference/cli/)
- [MCP server reference](/reference/mcp/)
