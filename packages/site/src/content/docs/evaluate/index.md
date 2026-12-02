---
title: Evaluation & analytics overview
description: Pair hard binary Checks with directional Metrics so you never confuse 100% processing coverage or a green status with true domain quality.
---

## The problem

A run with `status: "done"` and 100% input coverage can still hallucinate records, misclassify critical items, or triple your token bill. Evaluating an LLM probe requires two distinct instruments: **Checks** (non-negotiable invariants) and **Metrics** (quantitative quality, volume, and cost signals).

## Checks vs. Metrics

| Dimension | Checks (`evaluate.checks`) | Metrics (`evaluate.metrics`) |
|---|---|---|
| **Purpose** | Binary invariant gates that must never silently regress | Directional numbers and breakdowns compared across runs |
| **Return values** | `pass()`, `fail(details)`, `skip(reason)`, `boolean`, or `{ passed, details?, message? }` | Number or structured record; mark one headline metric `primary: true` |
| **Built-ins** | `coverage()`, `exactCoverCheck()`, `resultsCarryInputId()`, `noFailedAttempts()` | `errorRate()` |

## Writing checks and metrics

```ts
import { defineProbe, errorRate, exactCoverCheck, fail, pass, skip } from "@aqven/runtime";
import * as R from "remeda";

export const probe = defineProbe({
  workflow: triageWorkflow,
  prepareInput,
  evaluate: {
    checks: [
      exactCoverCheck({
        name: "exact-id-conservation",
        universe: ({ result }) => result.universe,
        refs: ({ result }) => result.records.map((r) => r.ticketId),
      }),
      {
        name: "urgent-has-rationale",
        run: ({ result }) => {
          const urgent = result.records.filter((r) => r.priority === "urgent");
          if (urgent.length === 0) return skip("No urgent tickets in this slice");
          const missing = urgent.filter((r) => r.summary.length < 10).map((r) => r.ticketId);
          return missing.length === 0 ? pass() : fail({ missing });
        },
      },
    ],
    metrics: [
      errorRate(),
      {
        name: "priority-distribution",
        primary: true,
        run: ({ result }) => R.countBy(result.records, (r) => r.priority),
      },
    ],
  },
});
```

## Choosing metrics by task archetype

- **Classification & routing:** class distribution, `errorRate()`, Golden agreement, class-flip rate in stability matrices.
- **Extraction & reconciliation:** input vs. cited coverage, exact ID conservation, duplicate/merge rates, Golden recall/precision.
- **Auditing & review:** invariant pass rate, critic convergence iterations, unresolved issue counts.
- **Transformation & generation:** structural contract pass rate, latency, provider-reported cost.

## Next in this section

- [Golden datasets](/evaluate/golden-datasets/) — Cold-start benchmarking, semantic diffs, and `golden fork`.
- [Multi-run stability matrices](/evaluate/stability/) — Measuring `pass@1`, `pass^m`, flaky items, and partition ARI/F1.
- [Variant matrices & the Smoke Gate](/evaluate/experiments-and-gates/) — Fair A/B testing and budget safety.
