---
title: Workflows & probes
description: Keep workflows pure with defineWorkflow, load data cleanly with prepareInput, and wire typed evaluation, stability, and Golden contracts in defineProbe.
---

## The problem

Reading dataset files or calling external storage inside workflow steps makes workflows impossible to replay from checkpoints, hard to unit test, and painful to compose into larger pipelines.

## 1. Pure workflows (`defineWorkflow`)

A `DefinedWorkflow` declares its `input`, `result`, optional `config`, and `inferences` in one place. `deps` types are inferred directly from `inferences`, and `build(deps, { chain, resources, config })` never performs file I/O:

```ts
import { defineWorkflow } from "@aqven/patterns";
import { z } from "zod";
import { auditClauses } from "./inferences";
import { auditInputSchema, auditResultSchema } from "./schema";

export const auditConfigSchema = z.object({
  minConfidence: z.number().min(0).max(1).default(0.8),
});

export const auditWorkflow = defineWorkflow({
  id: "compliance.audit",
  name: "Policy Audit",
  input: auditInputSchema,
  result: auditResultSchema,
  config: auditConfigSchema, // Never use .strict() here; aqven.config.ts is project-wide
  inferences: { auditClauses },
  build: (deps, { chain, config }) =>
    chain
      .andAgent({
        id: "audit",
        inference: deps.auditClauses,
      })
      .andThen({
        id: "summarize",
        execute: async ({ data, initialInput, steps, emit }) => {
          emit("audit.threshold", { minConfidence: config.minConfidence });
          return {
            universe: initialInput.clauses.map((c) => c.id),
            findings: data.findings,
            highRiskCount: steps.audit.findings.filter((f) => f.tier === "high").length,
          };
        },
      }),
});
```

Every step in `chain` receives typed `{ data, initialInput, steps, emit, getStepData }`:

- `initialInput` — original typed workflow input.
- `steps` — typed outputs of all prior steps keyed by step `id` (durable across checkpoint replay).
- `emit(type, payload)` — records structured events in the run journal without importing internal context helpers.

For deterministic assembly steps inside `andThen`, `@aqven/patterns` also provides domain-agnostic graph, deduplication, and 24-hour schedule helpers: `validateMergeGraph`, `resolveMergeGraph`, `packMergeShards`, `selectCrossShardGroups`, `uniqueByKey`, `pickMostFrequent`, `parseHhMmToMinute`, `formatMinuteToHhMm`, and `validateScheduleSlots` (see [Composable matching & merging](/workflows/matching-and-merge/)).

## 2. Declarative probes (`defineProbe`) & `DatasetRef.only`

`defineProbe` connects your pure `workflow` to dataset loading (`prepareInput`), evaluation (`evaluate`), and optional `stability`, `golden`, and `resume` contracts. TypeScript infers `TInput`, `TResult`, and `TItem` end-to-end with zero manual casts:

```ts
import { exactMatcher, normalizedMatcher } from "@aqven/matching";
import { prepareJsonItems } from "@aqven/patterns";
import { defineProbe } from "@aqven/runtime";
import { riskTierEnum } from "./schema";
import { auditWorkflow } from "./workflow";

export const probe = defineProbe({
  // `id` defaults to `workflow.id` ("compliance.audit")
  version: 1,
  description: "Audit contract clauses and flag high-risk obligations.",
  workflow: auditWorkflow,
  prepareInput: prepareJsonItems({
    select: (d: { clauses: { id: string; text: string }[] }) => d.clauses,
    keyOf: (clause) => clause.id,
  }),
  stability: {
    items: (result) =>
      result.findings.map((f) => ({
        clauseId: f.clauseId,
        tier: f.tier,
        rationale: f.rationale,
      })),
    identity: "clauseId",
    fields: {
      clauseId: exactMatcher(),
      tier: exactMatcher(),
      rationale: normalizedMatcher(),
    },
  },
  golden: {
    set: "compliance-audit-v1",
    adapt: (
      payload: { clauseId?: string; tier?: "high" | "medium" | "low"; rationale?: string },
      key,
    ) => ({
      clauseId: payload.clauseId ?? key,
      tier: payload.tier ?? "low",
      rationale: payload.rationale ?? "",
    }),
  },
  evaluate: ({ check, metric }) => ({
    checks: [
      check.setCover({
        name: "clause-conservation",
        mode: "bijection",
        observed: ({ result }) => result.findings.map((f) => f.clauseId),
        expected: ({ result }) => result.universe,
      }),
      check.everyItem({
        name: "nonempty-rationales",
        items: ({ result }) => result.findings,
        key: (f) => f.clauseId,
        where: (f) => Boolean(f.rationale.trim()),
      }),
    ],
    metrics: [
      metric.errorRate(),
      metric.scalar({
        name: "high-risk-count",
        primary: true,
        polarity: "neutral",
        value: ({ result }) => result.highRiskCount,
      }),
      metric.distribution({
        name: "tier-distribution",
        items: ({ result }) => result.findings,
        by: (f) => f.tier,
        domain: riskTierEnum.values,
      }),
    ],
  }),
});
```

### Subset slice filtering with `DatasetRef.only`

`prepareInput(ref: DatasetRef)` receives `{ datasetPath: string; limit?: number; only?: string[] }`:

- `only?: string[]` scopes execution to a specific list of item keys (used by `aqven resume <run-id>` and targeted subset runs so failed items can be re-executed without re-paying for already-succeeded items).
- `prepareJsonItems({ select, keyOf? })` automatically filters selected items against `ref.only` (before applying `ref.limit`), inferring item keys from `keyOf` or common ID fields (`id`, `key`, `itemId`, `slug`, `uuid`, `*Id`, `*Key`). If you write a custom `prepareInput`, honor `ref.only` before `ref.limit`.

No manual registry file is required—AQVEN automatically discovers every `probes/*/probe.ts` in your `PROBE_DIR`.

## See also

- [Checks & metrics](/evaluate/checks-and-metrics/)
- [Extensibility & overrides](/core/extensibility/)
- [Assembling proven probes into pipelines](/workflows/assembling-pipelines/)
