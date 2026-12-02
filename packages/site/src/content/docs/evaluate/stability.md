---
title: Multi-run stability matrices
description: Quantify non-determinism across N identical runs in three separate layers—infrastructure health, pass@1 vs. pass^m item flakiness, and semantic field or clustering consistency (ARI / F1).
---

## The problem

Even at `temperature: 0`, LLM outputs vary across runs. Passing one test run proves nothing if a workflow silently drops key records or flips decisions in 3 out of 10 identical executions.

## Running a stability matrix

`aqven stabilize` executes `N` full runs of the exact same `probe_hash` and dataset under one `matrix_id` inside a single process (shaped by `LlmQueue` route limits), then persists the derived stability report via the built-in `platform.stability` lifecycle hook:

```bash
npm run aqven -- stabilize example.triage --dataset datasets/triage.json -n 10
```

> **Smoke Gate & Human Acceptance:** Never launch `aqven stabilize` until a smoke run on the exact same `probe_hash` + dataset has been reviewed and accepted.

## Three separated diagnostic layers

AQVEN never mixes network/provider noise with semantic model instability:

1. **Layer 1 — Infrastructure stability:** Attempt error rate, `llm_retry` counts, timeouts, `finish_reason="length"` runaways, circuit-breaker trips, and duration/cost spread (`min / avg / max`).
2. **Layer 2 — Structural stability:**
   - **`pass@1`**: average success/presence rate per run.
   - **`pass^m`**: fraction of items stable across **all** `m` runs. The gap `pass@1 - pass^m` directly measures instability.
   - **Flaky items (`presence-mask`)**: exact items appearing in `0 < c < m` runs—your highest-signal candidates for targeted prompt or Golden updates.
   - **Check flips**: `evaluate.checks` oscillating between pass and fail across repetitions.
3. **Layer 3 — Semantic field & partition stability:**
   - Compares items across runs using your probe's `stability.fields` (`@aqven/matching` algebra—tolerating harmless wording drift while catching semantic changes).
   - For grouping/clustering tasks, `stability.partition` computes **Adjusted Rand Index (ARI)** and **pairwise F1**.

## Configuring `stability` on `defineProbe`

```ts
import { by, embeddingMatcher, exactMatcher, exactSetMatcher, features, numbersExtractor, stemExtractor } from "@aqven/matching";

stability: {
  items: (result) => result.items.map((x) => ({ title: x.title, category: x.category, group: x.group, memberId: x.id })),
  identity: "title", // Autocompleted against keyof TItem; aligned via its field matcher across runs
  fields: {
    category: exactMatcher(),
    title: features({
      stem: by(stemExtractor(), embeddingMatcher({ threshold: 0.85 })),
      numbers: by(numbersExtractor(), exactSetMatcher()),
    }),
    group: normalizedMatcher(),
  },
  // Optional: measure clustering/grouping consistency across runs (ARI + pairwise F1)
  partition: {
    of: "memberId",
    clusterBy: "group",
  },
}
```

Inspect stability reports visually in **Studio UI → Matrix (`/matrix/:id`)** (`FieldsTab`, `PartitionTab`, `IssuesTab`, `PresenceStrip`, `RepSquares`) or recompute reports after tuning matchers with `aqven stability recompute <matrix-id>`.

### Per-field repeatability heatmap (`Fields` tab)

![AQVEN Studio 10-Run Stability Matrix — Per-field stability KPIs and 10-repeat heatmap highlighting Rep 4 and Rep 9 priority flips](/screenshots/studio-matrix-fields.webp)

### Label-free clustering & partition stability (`Partition` tab — `ARI` & `F1`)

![AQVEN Studio Partition Stability — Mean ARI 0.980, pairwise F1 0.982, 10-run entity presence squares, and worst-pair table](/screenshots/studio-matrix-partition.webp)

![AQVEN Studio 10x10 Pairwise ARI Heatmap — Comparing clustering agreement across every run pair](/screenshots/studio-matrix-heatmap.webp)

## See also

- [Composable matching & merging](/workflows/matching-and-merge/)
- [Variant matrices & the Smoke Gate](/evaluate/experiments-and-gates/)
