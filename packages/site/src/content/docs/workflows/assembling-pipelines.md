---
title: Assembling proven probes into end-to-end workflows
description: Snap independently proven Input -> Output probes together via chain.andWorkflow without rewriting code—carrying shared queues, durable checkpoints, traces, checks, and metrics into production.
---

## The payoff of Probe-Driven Development

In most AI toolkits, evaluations live in throwaway scripts and engineers rewrite everything from scratch for production. In AQVEN, **every Probe already wraps a pure, typed `DefinedWorkflow` (`InputSchema -> ResultSchema`)**.

Once Probe 1, Probe 2, and Probe 3 are each proven against their own datasets, Golden benchmarks, and stability matrices, you snap them together into one unified workflow—zero rewrites.

```mermaid
flowchart LR
    subgraph RD["Isolated R&D (Proven Separately)"]
        P1["Probe 1<br/>Extract<br/>(Checks + Golden + Stability)"]
        P2["Probe 2<br/>Clean & Dedup<br/>(Checks + Golden + Stability)"]
        P3["Probe 3<br/>Multimodal Map<br/>(Checks + Golden + Stability)"]
    end
    subgraph PROD["Unified Pipeline (chain.andWorkflow)"]
        U["stage1Workflow -> adapt -> stage2Workflow -> adapt -> stage3Workflow<br/>Shared LlmQueue · Durable Checkpoints · End-to-End Checks & Metrics"]
    end
    P1 --> U
    P2 --> U
    P3 --> U
```

## 1. Design chainable `Input -> Output` contracts during R&D

Keep shared handoff Zod schemas in your project's top-level `schemas/` folder:

- During isolated R&D, **Probe 2's** `prepareInput` reads an approved `.result.json` artifact produced by **Probe 1**. You can run 30 fast iterations on Probe 2 without re-paying for Probe 1.
- Because `stage2Workflow` accepts pure typed data (never file paths), the exact same workflow object plugs straight into the assembled pipeline.

## 2. Snap proven workflows together (`chain.andWorkflow`)

```ts
import { defineWorkflow } from "@aqven/patterns";
import { stage1Workflow } from "../stage-1/workflow";
import { stage2Workflow } from "../stage-2/workflow";
import { stage3Workflow } from "../stage-3/workflow";
import { pipelineInputSchema, pipelineResultSchema } from "./schema";

export const fullPipelineWorkflow = defineWorkflow({
  id: "catalog.end-to-end",
  name: "Verified End-to-End Pipeline",
  input: pipelineInputSchema,
  result: pipelineResultSchema,
  inferences: {},
  build: (_deps, { chain }) =>
    chain
      .andWorkflow(stage1Workflow)
      .andThen({
        id: "adapt-1-to-2",
        execute: ({ data }) => adaptStage1ToStage2(data),
      })
      .andWorkflow(stage2Workflow)
      .andThen({
        id: "adapt-2-to-3",
        execute: ({ data, initialInput }) => adaptStage2ToStage3(data, initialInput.assets),
      })
      .andWorkflow(stage3Workflow)
      .andThen({
        id: "assemble-final",
        execute: ({ data, steps, initialInput }) => ({
          inputUniverse: initialInput.ids,
          stage1: steps["stage.1"],
          stage2: steps["stage.2"],
          finalOutput: data,
        }),
      }),
});
```

What works automatically out of the box:
- **Type safety:** `steps["stage.1"]` and `steps["stage.2"]` carry the exact `z.infer` result types of each sub-workflow.
- **Shared governance:** All nested LLM calls obey your single `aqven.config.ts` `LlmQueue` limits, circuit breakers, and shared `resources.embedder`.
- **Full observability & resume:** Every nested step journals with `parentStepRowId`, renders in **Studio UI → WorkflowGraph**, and supports `aqven resume <run-id> --step <step-id>`.

## 3. Carry proofs, checks & metrics into the composite probe

Export reusable check and metric builders from each stage probe and attach them alongside end-to-end conservation checks on the assembled `defineProbe`:

```ts
export const probe = defineProbe({
  workflow: fullPipelineWorkflow,
  prepareInput: loadFullDataset,
  evaluate: {
    checks: [
      ...stage1Checks(({ result }) => result.stage1),
      ...stage2Checks(({ result }) => result.stage2),
      exactCoverCheck({
        name: "end-to-end-id-conservation",
        universe: ({ result }) => result.inputUniverse,
        refs: ({ result }) => collectFinalIds(result.finalOutput),
      }),
    ],
    metrics: [
      errorRate(),
      ...stage1Metrics(({ result }) => result.stage1),
      ...stage2Metrics(({ result }) => result.stage2),
      { name: "final-count", primary: true, run: ({ result }) => result.finalOutput.items.length },
    ],
  },
});
```

> **On the [Roadmap](/roadmap/):** First-class `chain.andProbe(stageProbe)` / `composeProbes` is planned so uniting probes automatically inherits and namespaces every sub-probe's `checks`, `metrics`, and stage-level Golden contracts with zero glue.

## 4. Run in production

Invoke the exact same verified workflow programmatically via `createProbeRuntime` (or mount it in a VoltAgent Hono server / background worker) while keeping rate limits, retries, and `.aqven/` trace auditing intact.

## See also

- [Studio UI & daily tooling](/tooling/)
- [Playbook C & D: Multi-stage pipelines](/playbooks/extraction-and-multimodal/)
