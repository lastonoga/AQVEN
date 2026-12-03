---
title: Multi-run stability matrices
description: Quantify non-determinism across N identical runs in three separate layers—infrastructure health, strict 1-entity-1-state flakiness + intra-run splits, and semantic field or clustering consistency (ARI / F1).
---

## The problem

Even at `temperature: 0`, LLM outputs vary across runs. Passing one test run proves nothing if a workflow silently drops key records, splits one entity into two duplicate rows within the same run, or flips cluster assignments in 3 out of 10 identical executions.

## Running a stability matrix

`aqven stabilize` executes `N` full runs of the exact same `probe_hash` and dataset under one `matrix_id` inside a single process (shaped by `LlmQueue` route limits), then persists the derived stability report via the built-in `platform.stability` lifecycle hook:

```bash
npm run aqven -- stabilize example.triage --dataset datasets/triage.json -n 10
```

> **Smoke Gate & Human Acceptance:** Never launch `aqven stabilize` until a smoke run on the exact same `probe_hash` + dataset has been reviewed and accepted.

## Three separated diagnostic layers

AQVEN never mixes network/provider noise with semantic model instability:

1. **Layer 1 — Infrastructure stability:** Attempt error rate, `llm_retry` counts, timeouts, `finish_reason="length"` runaways, circuit-breaker trips, and duration/cost spread (`min / avg / max`).
2. **Layer 2 — Structural stability & strict entity accounting:**
   - **`pass@1` vs. `pass^m`:** Average per-run presence rate (`pass@1`) vs. fraction of entities present across **all** `m` runs (`pass^m`). The gap `pass@1 - pass^m` directly quantifies between-run instability.
   - **Strict 1-entity-1-state accounting:** Every tracked entity belongs to exactly one mutually exclusive state (`"stable" | "flaky" | "never"`), guaranteeing `stableCount + flakyCount + neverCount === itemsTotal` when bound to a Golden reference (or `stableCount + flakyCount === itemsTotal` with `neverCount: null` when reference-free).
   - **Intra-run duplicate splits (`intraRunSplits`):** Separates *within-run* duplication (a single run emitting 2+ items that align to the same entity cluster, reported with `{ entityId, text, runsWithDuplicates, totalRuns, examples }`) from *between-run* flakiness (`0 < present < m`).
   - **Check flips:** `evaluate.checks` oscillating between pass and fail across repetitions.
3. **Layer 3 — Semantic field & partition stability:**
   - Aligns and scores items across runs using your probe's `stability.fields` (`@aqven/matching` algebra—tolerating harmless wording drift while vetoing conflicting identifiers).
   - Measures label-free clustering agreement across runs via **Adjusted Rand Index (`ARI`)** and **pairwise `F1`**.

## Configuring `stability` on `defineProbe`

Use `identifierSafeEmbeddingMatcher` and `aliasField` from `@aqven/matching` so semantic paraphrases align cleanly across runs without falsely merging numbered/lettered siblings (`"Unit 2"` vs. `"Unit 3"`, `"Phase II"` vs. `"Phase III"`):

```ts
import {
  aliasField,
  exactMatcher,
  identifierSafeEmbeddingMatcher,
  normalizedMatcher,
} from "@aqven/matching";

stability: {
  items: (result) =>
    result.items.map((x) => ({
      title: x.title,
      aliases: x.aliases,
      category: x.category,
      group: x.group,
    })),
  identity: "title", // Autocompleted against keyof TItem; aligned via its field rule across runs
  fields: {
    category: exactMatcher(),
    // Matches [primary, ...aliases] via best-pair ("any") comparison with per-pair identifier veto:
    title: aliasField({
      primary: (item) => item.title,
      aliases: (item) => item.aliases,
      matcher: identifierSafeEmbeddingMatcher({ threshold: 0.85 }),
    }),
    group: normalizedMatcher(),
  },
  // Homogeneous items share one kind, so `of` can be omitted:
  partition: {
    clusterBy: "group",
  },
}
```

### Key matching & partition options

- **`identifierSafeEmbeddingMatcher({ threshold?, numbersOnly?, nullish? })`** (also `match.identifierSafeEmbedding`): Combines `identifierStemExtractor` + `embeddingMatcher` (default `threshold: 0.85`) with an AND-gate `identifiersExtractor` + `exactSetMatcher()` veto over numbers, standalone identifier letters, and Roman numerals.
- **`aliasField({ primary, aliases?, matcher?, nullish? })`**: Collects deduplicated surface forms via `surfaceFormsOf(primary, aliases)` (keeping `primary` first for identity/display) and compares `[primary, ...aliases]` with `arrayMatcher(matcher, { mode: "any" })` (defaulting `matcher` to `identifierSafeEmbeddingMatcher()`).
- **Optional `partition.of`:** Omit `of` (`partition: { clusterBy: "group" }`) whenever every item returned by `stability.items` represents a single homogeneous entity kind. Specify `of` (and optional `discriminatorField`, default `"kind"`) only when `items` mixes multiple entity kinds and partition ARI/F1 should measure a specific subset (e.g., `{ of: "member", discriminatorField: "kind", clusterBy: "groupId" }`).

Inspect stability reports visually in **Studio UI → Matrix (`/matrix/:id`)** (`FieldsTab`, `PartitionTab`, `IssuesTab`, `IntraRunSplits`, `PresenceStrip`, `RepSquares`) or recompute reports after tuning matchers with `aqven stability recompute <matrix-id>`.

### Per-field repeatability heatmap (`Fields` tab)

![AQVEN Studio 10-Run Stability Matrix — Per-field stability KPIs and 10-repeat heatmap highlighting Rep 4 and Rep 9 priority flips](/screenshots/studio-matrix-fields.webp)

### Label-free clustering & partition stability (`Partition` tab — `ARI` & `F1`)

![AQVEN Studio Partition Stability — Mean ARI 0.980, pairwise F1 0.982, 10-run entity presence squares, and worst-pair table](/screenshots/studio-matrix-partition.webp)

![AQVEN Studio 10x10 Pairwise ARI Heatmap — Comparing clustering agreement across every run pair](/screenshots/studio-matrix-heatmap.webp)

## See also

- [Checks & metrics](/evaluate/checks-and-metrics/)
- [Golden datasets](/evaluate/golden-datasets/)
- [Composable matching & merging](/workflows/matching-and-merge/)
- [Variant matrices & the Smoke Gate](/evaluate/experiments-and-gates/)
