---
title: Evaluation & analytics overview
description: Evaluate every AI workflow across three orthogonal axes—Conservation (relational Checks & Metrics), Correctness (Golden benchmarks), and Repeatability (multi-run Stability).
---

## The problem

A run with `status: "done"` and 100% input execution coverage can still silently drop IDs across batch joins, misclassify edge cases, hallucinate extra entities, or flip answers across identical repetitions.

Evaluating an AI probe reliably requires **three orthogonal axes**, because passing one axis never guarantees the other two:

| Axis | Question it answers | Primary AQVEN contract |
|---|---|---|
| **1. Conservation & Invariants** | Did every input ID survive? Are keys unique, foreign keys valid, and LLM attempts truncation-free? | [Checks & metrics (`/evaluate/checks-and-metrics/`)](/evaluate/checks-and-metrics/) (`check.*` + `metric.*`) |
| **2. Semantic Correctness** | Does the output match human-verified ground truth (`Recall`, `Precision`, `F1`, field gates, partition `ARI`)? | [Golden datasets (`/evaluate/golden-datasets/`)](/evaluate/golden-datasets/) (`probe.golden`) |
| **3. Multi-Run Repeatability** | Does the workflow produce the same entities, fields, and clusters across `N` identical runs (`pass@1` vs. `pass^m`)? | [Stability matrices (`/evaluate/stability/`)](/evaluate/stability/) (`probe.stability`) |

## Checks vs. Metrics

Within `defineProbe({ evaluate: ({ check, metric }) => ({ ... }) })`, **Checks** enforce non-negotiable binary invariants while **Metrics** track directional quality, volume, and funnel conversions across runs:

| Dimension | Checks (`evaluate.checks`) | Metrics (`evaluate.metrics`) |
|---|---|---|
| **Purpose** | Hard relational & execution gates that must never silently regress | Quantitative KPIs, ratios, distributions, funnels, and quantiles compared across runs |
| **Pre-bound factories** | `check.coverage()`, `check.setCover()`, `check.everyItem()`, `check.cardinality()`, `check.uniqueBy()`, `check.foreignKey()`, `check.functionalDependency()`, `check.attempts()` | `metric.errorRate()`, `metric.scalar()`, `metric.ratio()`, `metric.distribution()`, `metric.funnel()`, `metric.stats()` |
| **Escape hatch & metadata** | `pass()`, `fail(details)`, `skip(reason)`; hash-safe `desc`/`rule`/`threshold` via `checks.json` | Custom `{ name, run }`; `primary: true`, `headlineKey`, `polarity`, `unit`, `target` |

👉 **Read the full guide:** [Checks & metrics (`check.*` & `metric.*`)](/evaluate/checks-and-metrics/) covers every relational check option, empty/nullish policy, failure payload, metric shape, and Studio widget.

## Minimal `evaluate` example

```ts
import { defineProbe } from "@aqven/runtime";
import { priorityEnum } from "./schema";
import { triageWorkflow } from "./workflow";

export const probe = defineProbe({
  workflow: triageWorkflow,
  prepareInput,
  evaluate: ({ check, metric }) => ({
    checks: [
      check.attempts({ maxFailed: 0, maxRunaway: 0 }),
      check.setCover({
        name: "exact-id-conservation",
        mode: "bijection",
        observed: ({ result }) => result.records.map((r) => r.ticketId),
        expected: ({ result }) => result.universe,
      }),
      check.everyItem({
        name: "urgent-has-rationale",
        items: ({ result }) => result.records.filter((r) => r.priority === "urgent"),
        key: (r) => r.ticketId,
        onEmpty: "skip",
        where: (r) => (r.summary.length >= 10 ? true : { ok: false, reason: "summary_too_short" }),
      }),
    ],
    metrics: [
      metric.errorRate(),
      metric.ratio({
        name: "urgent-rate",
        primary: true,
        polarity: "neutral",
        over: ({ result }) => result.records,
        where: (r) => r.priority === "urgent",
      }),
      metric.distribution({
        name: "priority-distribution",
        items: ({ result }) => result.records,
        by: (r) => r.priority,
        domain: priorityEnum.values,
      }),
    ],
  }),
});
```

## Choosing checks & metrics by task archetype

- **Classification & routing:** `check.setCover({ mode: "bijection" })`, `metric.distribution({ domain })`, `metric.errorRate()`, Golden `confusionMatrices`, and stability class-flip rate.
- **Extraction & entity reconciliation:** `check.uniqueBy`, `check.foreignKey`, `metric.funnel`, Golden `Recall` / `Precision` / `F1` (`runOnlyLinked` vs. `unlinkedRunOnly`), and partition `ARI`.
- **Auditing & review:** `check.everyItem` evidence invariants, `check.attempts({ maxRunaway: 0 })`, `metric.ratio` pass rate, and critic convergence iterations.
- **Transformation & generation:** `check.functionalDependency`, `metric.stats` length/latency quantiles, and provider-reported cost.

## Next in this section

- [Checks & metrics](/evaluate/checks-and-metrics/) — Authoritative reference for all 8 `check.*` relational invariants, 6 `metric.*` shapes, and `checks.json` sidecars.
- [Golden datasets](/evaluate/golden-datasets/) — Cold-start benchmarking, `Recall` / `Precision` / `F1`, near-misses vs. unlinked extras, `confusionMatrices`, and `golden fork`.
- [Multi-run stability matrices](/evaluate/stability/) — Measuring `pass@1`, `pass^m`, `intraRunSplits`, identifier-safe matching, and partition `ARI` / `F1`.
- [Variant matrices & the Smoke Gate](/evaluate/experiments-and-gates/) — Fair A/B testing and budget safety.
