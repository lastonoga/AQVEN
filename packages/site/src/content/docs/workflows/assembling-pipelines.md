---
title: Assembling proven probes into end-to-end pipelines
description: Compose reusable sub-workflows inside a probe with chain.andWorkflow, or orchestrate independently proven probes across multi-item campaigns with definePipeline—inheriting stage checks, quantile metric rollups, HITL gates, and in-place stage retry.
---

## The problem

In most AI stacks, prompt experiments live in throwaway evaluation scripts while production orchestration is rewritten from scratch in a separate job runner. During that rewrite, stage-level invariants disappear, a single malformed record aborts a 500-item campaign, and fixing one downstream bug forces you to re-run (and re-pay for) every earlier stage.

AQVEN eliminates the rewrite by separating composition into two clean, typed layers built on the exact same `@voltagent/core` engine:

1. **Intra-probe sub-workflow composition (`chain.andWorkflow`)** — embed reusable pure `DefinedWorkflow` modules inside a single probe's DAG.
2. **First-class Multi-Stage Pipelines (`definePipeline` in `pipelines/<name>/pipeline.ts`)** — orchestrate independently proven `Probe`s across multi-item datasets (`prepareItems`) with automatic per-stage `checks` and `metrics` quantile rollups (`min / p50 / mean / max`), item funnels, conditional `when` guards, parallel `chain.andAll` branches, [Human-in-the-Loop](/workflows/human-in-the-loop/) suspension, [Asynchronous Batch Inference](/workflows/batch-inference/) (`--batch` / `--batch-detach`), and durable in-place recovery (`aqven pipeline retry`).

```mermaid
flowchart LR
    subgraph RD["Isolated R&D (probes/*)"]
        P1["Probe 1: Extract<br/>(Checks + Golden + Stability)"]
        P2["Probe 2: Normalize & Dedup<br/>(Checks + Golden + Stability)"]
        P3["Probe 3: Compliance Audit<br/>(Checks + Golden + Stability)"]
    end
    subgraph PIPE["Multi-Stage Campaign (pipelines/<name>/pipeline.ts)"]
        D["definePipeline<br/>chain.andProbe(P1) -> adapt -> chain.andProbe(P2) -> when -> chain.andProbe(P3)"]
        R["Automatic Stage Rollups (min/p50/mean/max)<br/>Item Funnel · HITL Suspend · In-Place Stage Retry"]
        D --> R
    end
    P1 --> D
    P2 --> D
    P3 --> D
```

---

## Layer 1: Intra-probe sub-workflow composition (`chain.andWorkflow`)

When a single probe shares a multi-step sub-routine (for example, normalizing raw documents before scoring), keep shared handoff Zod schemas in `schemas/` and compose pure `DefinedWorkflow` modules inside `defineWorkflow` via `chain.andWorkflow`:

```ts
import { defineWorkflow } from "@aqven/patterns";
import { parseDocumentWorkflow } from "../parse-document/workflow";
import { classifyClausesWorkflow } from "../classify-clauses/workflow";
import { bundleInputSchema, bundleResultSchema } from "../../schemas/contracts";

export const contractReviewWorkflow = defineWorkflow({
  id: "contracts.review-bundle",
  name: "Contract Review Sub-Workflow",
  input: bundleInputSchema,
  result: bundleResultSchema,
  inferences: {},
  build: (_deps, { chain }) =>
    chain
      .andWorkflow(parseDocumentWorkflow)
      .andThen({
        id: "adapt-clauses",
        execute: ({ data, initialInput }) => ({
          policyId: initialInput.policyId,
          clauses: data.extractedClauses,
        }),
      })
      .andWorkflow(classifyClausesWorkflow),
});
```

Use `chain.andWorkflow` when you want **one atomic `Probe`** evaluated against a single end-to-end Golden benchmark and Stability Matrix. You can also override nested inferences non-destructively via `chain.andWorkflow(subWorkflow, { inferences: { classify: alternateInference } })`.

---

## Layer 2: Multi-stage pipelines (`definePipeline`)

Once individual `Probe`s (`probes/<name>/index.ts`) are each proven against their own datasets, Golden sets, and `pass^m` stability gates, assemble them in `pipelines/<name>/pipeline.ts` using `definePipeline` from `@aqven/runtime`. Any folder under `pipelines/` exporting `pipeline` is auto-discovered by the CLI, Studio UI, REST API, and MCP server.

### Minimal multi-probe pipeline

When Stage $N$'s output type already satisfies Stage $N+1$'s input type, `chain.andProbe` connects them with zero glue; when types differ, TypeScript requires a typed `adapt` callback at compile time:

```ts
import { definePipeline } from "@aqven/runtime";
import { z } from "zod";
import { probe as intakeProbe } from "../../probes/vendor-intake";
import { probe as riskAuditProbe } from "../../probes/vendor-risk-audit";
import { probe as summaryProbe } from "../../probes/vendor-summary";

const vendorDossierSchema = z.object({
  vendorId: z.string(),
  companyName: z.string(),
  documents: z.array(z.object({ id: z.string(), text: z.string() })),
});

export const pipeline = definePipeline({
  id: "vendor.onboarding",
  name: "Vendor Onboarding & Compliance Pipeline",
  version: 1,
  description: "Extracts vendor facts, runs risk checks, and drafts an approval brief.",
  input: vendorDossierSchema,
  prepareItems: async (dataset) => {
    const rows = await loadVendorJsonl(dataset.path);
    return rows.map((row) => ({
      key: row.vendorId,
      label: row.companyName,
      input: row,
    }));
  },
  execution: {
    mode: "settle",          // "settle" (default) | "fail_fast" | "auto"
    onCheckFail: "block",    // "block" (default) | "suspend" | "continue"
    haltOnSuspend: false,
  },
  build: ({ chain }) =>
    chain
      .andProbe(intakeProbe)
      .andProbe(riskAuditProbe, {
        id: "risk-audit",
        onCheckFail: "suspend", // Pause item for human review if an audit check fails
        adapt: ({ data, initialInput }) => ({
          vendorId: initialInput.vendorId,
          extractedFacts: data.facts,
        }),
      })
      .andProbe(summaryProbe, {
        id: "executive-summary",
        when: ({ data }) => data.riskTier !== "rejected",
        adapt: ({ data, steps, initialInput }) => ({
          companyName: initialInput.companyName,
          facts: steps["vendor.intake"].facts,
          audit: data,
        }),
      }),
});
```

### Full DAG composition primitives on `chain`

Every builder method threads `PipelineStepContext<TInitial, TCurrent, TSteps>` (`{ data, initialInput, steps }`) with strict compile-time types:

| Builder method | Purpose | Typing & runtime behavior |
|---|---|---|
| `chain.andProbe(probe, opts?)` | Run a verified `Probe` as a pipeline stage and automatically execute its `probe.evaluate` (`checks` + `metrics`). | Enforces `adapt` when `TCurrent` is not assignable to `ProbeInputType<P>`. Adding `when` widens the stage output to `ProbeResultType<P> \| null` and marks skipped items `"skipped"`. Pass `{ batch: false }` to force this stage onto live `LlmQueue` during `--batch` campaigns. |
| `chain.andAll({ id, branches })` | Fan out into concurrent sub-chains (`{ branchA: (sub) => sub.andProbe(...), branchB: (sub) => ... }`) and join their results. | Produces `{ [K in keyof Branches]: BranchResult }` under both `data` and `steps[id]`. |
| `chain.andPipeline(subPipeline, opts?)` | Embed an entire child `PipelineDefinition` as a reusable stage group (`prefix/stageId`). | Supports `id`, `adapt`, `when`, `{ batch: false }`, and inherited `onCheckFail` policies across all nested stages. |
| `chain.andThen({ id, execute })` | Run a pure, deterministic TypeScript transformation or aggregation step (`kind: "step"`). | Persists durable step output into the item checkpoint and `steps[id]` without spending LLM tokens. |

### Parallel branches & nested pipelines example

```ts
export const fullAuditPipeline = definePipeline({
  id: "enterprise.full-audit",
  version: 2,
  input: dossierSchema,
  prepareItems: loadDossierItems,
  build: ({ chain }) =>
    chain
      .andProbe(intakeProbe, { id: "intake" })
      .andAll({
        id: "parallel-reviews",
        branches: {
          security: (sub) =>
            sub.andProbe(securityProbe, {
              id: "security-scan",
              adapt: ({ data }) => ({ controls: data.securityControls }),
            }),
          financial: (sub) =>
            sub.andPipeline(financialSubPipeline, {
              id: "financial-due-diligence",
              adapt: ({ data }) => ({ statements: data.financials }),
            }),
        },
      })
      .andThen({
        id: "merge-verdict",
        execute: ({ data, initialInput }) => ({
          entityId: initialInput.entityId,
          securityClear: data.security.passed,
          financialScore: data.financial.score,
        }),
      }),
});
```

---

## Execution modes & stage check policies

Configure defaults in `execution` on `definePipeline`, override per-stage `onCheckFail` on `andProbe` / `andPipeline`, or override per-campaign on the CLI (`--mode`, `--on-check-fail`):

- **`execution.mode`**:
  - `"settle"` *(default)* — isolates every item in `prepareItems`. If item `#14` fails a check or suspends for human review, the remaining items finish normally under `aqven.config.ts` concurrency governance.
  - `"fail_fast"` — stops launching new items as soon as any item errors or blocks on a failed check.
  - `"auto"` — automatically applies `execution.autoResumeData` once when a stage suspends (useful for automated policy fallbacks or unattended smoke runs).
- **`onCheckFail`**:
  - `"block"` *(default)* — halts that item at the failing stage (`StageBlockedError`), preventing corrupted intermediate data from flowing into downstream stages.
  - `"suspend"` — parks the item in `"suspended"` status with the failed check details so a reviewer can inspect and approve or skip it via [Human-in-the-Loop](/workflows/human-in-the-loop/).
  - `"continue"` — records the failed stage checks in the journal rollup but allows the item to proceed downstream.
- **`haltOnSuspend: true`** — stops launching additional items as soon as any item enters `"suspended"`.

---

## `$0` validation, mock self-test & running campaigns

Follow the exact same free-checks-first discipline as single probes before spending live tokens:

```bash
# 1. List discovered pipelines, stage counts, modes, and check policies ($0)
npm run aqven -- pipelines

# 2. Static DAG, stage contract & optional --batch readiness validation ($0, 0 LLM calls)
npm run aqven -- pipeline validate vendor.onboarding
npm run aqven -- pipeline validate vendor.onboarding --batch

# 3. Deterministic end-to-end mock run in an isolated temp DB ($0; add --batch --simulate-disconnect for async batch waves)
npm run aqven -- pipeline test vendor.onboarding --dataset datasets/vendors.jsonl --limit 2 --auto-action continue

# 4. Live synchronous smoke run on 3 items (required before --full by the Smoke Gate)
npm run aqven -- pipeline run vendor.onboarding --dataset datasets/vendors.jsonl --smoke 3

# 5. Full multi-item campaign (or cut high-volume token spend ~50% with --batch / --batch-detach)
npm run aqven -- pipeline run vendor.onboarding --dataset datasets/vendors.jsonl --full
npm run aqven -- pipeline run vendor.onboarding --dataset datasets/vendors.jsonl --full --batch-detach
```

Every `pipeline run` persists a campaign record (`pipeline_runs`) and per-item stage outcomes (`pipeline_stage_results`), giving you out-of-the-box:
- **Per-stage item funnel:** exact counts of `done`, `waiting_batch` (when detached on asynchronous provider batches via `--batch-detach`), `skipped` (`when` returned `false`), `blocked`, `suspended`, and `error` items at every stage node.
- **Automatic stage check & metric rollups:** every stage probe's `probe.evaluate` runs automatically per item, aggregating check pass rates and numeric metric quantiles (**`min` / `p50` / `mean` / `max`**) across the entire campaign.

---

## Durable in-place checkpoint recovery (`aqven pipeline retry`)

When transient upstream outages, rate-limit exhaustion, or a downstream stage bug leave 4 items out of 200 in `error`, `blocked`, or `aborted`, **you never re-run the 196 healthy items or re-pay completed upstream stages**.

`aqven pipeline retry` (and the **Retry Drawer** in Studio UI on `/pipeline-runs/:id`) mutates the campaign **in place** from durable stage checkpoints—preserving completed stage outputs and even completed sibling branches inside `chain.andAll`:

```bash
# Retry only failed/blocked/aborted items from their exact failed stage checkpoint
npm run aqven -- pipeline retry <pipeline-run-id>

# Re-run a specific stage (and its downstream dependents) across selected items
npm run aqven -- pipeline retry <pipeline-run-id> --stage risk-audit --items vendor-04,vendor-19

# Retry across an intentional downstream code/prompt fix when pipeline_hash changed
npm run aqven -- pipeline retry <pipeline-run-id> --stage risk-audit --force-danger
```

> [!IMPORTANT]
> **Hash-mismatch safety (`--force-danger`):** By default, `aqven pipeline retry` (and `POST /api/pipeline-runs/:id/retry`) refuses with `PIPELINE_HASH_MISMATCH` if your pipeline or child probe source code changed since the campaign ran. After verifying that upstream checkpoint schemas remain compatible with your fix, pass `--force-danger` on the CLI or confirm the hash-diff prompt in Studio's **Pipeline Retry Drawer**.

---

## Outcomes

- **Zero production rewrite:** Every `Probe` proven during R&D plugs straight into `definePipeline` with its `checks` and `metrics` intact.
- **Blast-radius containment:** Item-level `"settle"` isolation, stage-gate `"block"` / `"suspend"` policies, and `aqven.config.ts` concurrency lanes keep noisy datasets from crashing campaigns.
- **Surgical recovery:** In-place stage and branch checkpointing turns partial failures into pennies of targeted retries instead of full-dataset reruns.

## See also

- [Asynchronous Batch Inference (`--batch` & `--batch-detach`)](/workflows/batch-inference/)
- [Human-in-the-Loop (HITL) workflows](/workflows/human-in-the-loop/)
- [Studio UI & Pipeline Campaign Inspector](/tooling/)
- [CLI command reference](/reference/cli/)
- [MCP server reference (`aqven_pipeline_*`)](/reference/mcp/)
