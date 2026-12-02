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

## 2. Declarative probes (`defineProbe`)

`defineProbe` connects your pure `workflow` to dataset loading (`prepareInput`), evaluation (`evaluate`), and optional `stability`, `golden`, and `resume` contracts. TypeScript infers `TInput`, `TResult`, and `TItem` end-to-end with zero manual casts:

```ts
import { exactMatcher, normalizedMatcher } from "@aqven/matching";
import { prepareJsonItems } from "@aqven/patterns";
import { defineProbe, errorRate, exactCoverCheck, fail, pass } from "@aqven/runtime";
import { auditWorkflow } from "./workflow";

export const probe = defineProbe({
  // `id` defaults to `workflow.id` ("compliance.audit")
  version: 1,
  description: "Audit contract clauses and flag high-risk obligations.",
  workflow: auditWorkflow,
  prepareInput: prepareJsonItems({ select: (d: { clauses: unknown[] }) => d.clauses }),
  stability: {
    items: (result) => result.findings.map((f) => ({ clauseId: f.clauseId, tier: f.tier, rationale: f.rationale })),
    identity: "clauseId",
    fields: {
      clauseId: exactMatcher(),
      tier: exactMatcher(),
      rationale: normalizedMatcher(),
    },
  },
  golden: {
    set: "compliance-audit-v1",
    adapt: (payload: { clauseId?: string; tier?: "high" | "medium" | "low"; rationale?: string }, key) => ({
      clauseId: payload.clauseId ?? key,
      tier: payload.tier ?? "low",
      rationale: payload.rationale ?? "",
    }),
  },
  evaluate: {
    checks: [
      exactCoverCheck({
        name: "clause-conservation",
        universe: ({ result }) => result.universe,
        refs: ({ result }) => result.findings.map((f) => f.clauseId),
      }),
      {
        name: "nonempty-rationales",
        run: ({ result }) => {
          const bad = result.findings.filter((f) => !f.rationale.trim()).map((f) => f.clauseId);
          return bad.length === 0 ? pass() : fail({ bad });
        },
      },
    ],
    metrics: [
      errorRate(),
      { name: "high-risk-count", primary: true, run: ({ result }) => result.highRiskCount },
    ],
  },
});
```

No manual registry file is required—AQVEN automatically discovers every `probes/*/probe.ts` in your `PROBE_DIR`.

## See also

- [Extensibility & overrides](/core/extensibility/)
- [Assembling proven probes into pipelines](/workflows/assembling-pipelines/)
