---
title: Golden datasets
description: Bootstrap a human-verified Golden Dataset from your first smoke run, measure Recall, Precision, F1, near-misses vs. unlinked extras, and categorical confusion matrices, and evolve benchmarks safely with immutable forks.
---

## The problem

Teams delay building evaluations because hand-writing 300 ground-truth JSON items from scratch feels impossibly slow. Worse, once they build a benchmark, strict string equality flags valid LLM paraphrases as failures, raw recall hides hallucinated extra records, and editing benchmarks in place destroys historical comparisons.

## 1. Cold-start flow: bootstrap Golden v1 from a smoke run

You do not need a Golden dataset before your first probe run. The first smoke run is a **candidate** that becomes Golden v1 through human-verified review:

```bash
# 1. Run a small smoke test
npm run aqven -- run example.triage --dataset datasets/triage.json --smoke 10

# 2. Export a per-item review queue (JSONL)
npm run aqven -- golden queue --run <run-id>

# 3. Agent drafts verdicts (keep | drop | fix + correction + rationale); human confirms every line
# 4. Ingest, build, and approve Golden v1
npm run aqven -- golden ingest --file <queue.jsonl>
npm run aqven -- golden build --name triage-golden
npm run aqven -- golden approve --set triage-golden

# 5. Compare any run against the approved Golden set
npm run aqven -- compare --run <run-id> --golden triage-golden
```

## 2. Semantic comparison (`golden.adapt`, `targets` & `stability.fields`)

Exact canonical wording is rarely the real product goal—naming variants are often valid while missing items, hallucinated extras, or wrong classifications are real defects.

When you declare `golden` alongside `stability.fields` on `defineProbe`, AQVEN reuses your `@aqven/matching` rules to compare runs against Golden items semantically—and TypeScript checks `golden.adapt`'s return type directly against `TItem`:

```ts
import { exactMatcher, identifierSafeEmbeddingMatcher } from "@aqven/matching";
import { defineProbe } from "@aqven/runtime";

export const probe = defineProbe({
  workflow: triageWorkflow,
  prepareInput,
  stability: {
    items: (result) =>
      result.records.map((r) => ({
        id: r.ticketId,
        priority: r.priority,
        summary: r.summary,
      })),
    identity: "id",
    fields: {
      id: exactMatcher(),
      priority: exactMatcher(),
      summary: identifierSafeEmbeddingMatcher({ threshold: 0.85 }),
    },
  },
  golden: {
    // Use DB-managed set OR repo-tracked JSON file:
    set: "triage-golden", // or file: "datasets/golden/triage-golden.json"
    targets: { recall: 0.95, precision: 0.95, f1: 0.95 },
    adapt: (
      payload: { id?: string; priority?: "urgent" | "normal" | "low"; summary?: string },
      key,
    ) => ({
      id: payload.id ?? key,
      priority: payload.priority ?? "normal",
      summary: payload.summary ?? "",
    }),
  },
});
```

## 3. Recall, Precision, F1 & near-misses vs. unlinked extras

A model that extracts everything plus 30 invented records achieves 100% recall while failing in production. AQVEN computes full bipartite Golden alignment (`RunGoldenReport.totals`) and separates **near-misses** from **unlinked extras**:

| Metric / Counter | Formula / Meaning |
|---|---|
| **`Recall`** | $\text{matched} / \text{golden}$ — share of Golden items satisfied across all applicable field gates. |
| **`Precision`** | $\text{matched} / (\text{matched} + \text{runOnlyClusters})$ — share of distinct run clusters that match a Golden reference. |
| **`F1`** | $2 \cdot \text{Precision} \cdot \text{Recall} / (\text{Precision} + \text{Recall})$ — harmonic balance of coverage and precision (gated via optional `golden.targets`). |
| **`runOnlyLinked` (Near-misses)** | Unmatched run-only clusters that were the nearest candidate to at least one missing Golden item—carrying `nearestOf: [{ goldenId, score, failedFields }]` so you see the exact field gate that vetoed the match. |
| **`unlinkedRunOnly` (Unlinked extras)** | $\text{runOnlyClusters} - \text{runOnlyLinked}$ — surplus run outputs not linked as nearest candidate to any missing Golden item (true extra extractions or hallucinations). |

### `notApplicable` field gating on partitioned schemas

When a probe emits heterogeneous rows (for example, `kind: "group"` vs. `kind: "member"` with `stability.partition = { of: "member", discriminatorField: "kind", clusterBy: "groupId" }`), or when a field uses `withNullish("skip", matcher)` and both sides are nullish:

- The discriminator field (`kind`) is evaluated across **all** items.
- Non-discriminator fields outside `partition.of` (or nullish on both sides under `"skip"`) are marked `notApplicable: true`—they neither veto matches nor dilute similarity denominators.

### Automatic categorical `confusionMatrices`

For every non-identity `exact` field in `stability.fields` whose paired Golden/candidate rows span `2..20` distinct labels (such as `priority`, `severity`, or `action`), AQVEN automatically computes `confusionMatrices: [{ field, labels, matrix }]` and renders an interactive Golden-vs-predicted confusion matrix in **Studio → Run → Golden**—pinpointing systematic class-pair confusions (e.g., `"high"` predicted as `"medium"`) with zero extra configuration.

## 4. Inspecting Golden diffs & run comparisons in Studio

In **AQVEN Studio**, every run bound to a Golden dataset displays `Recall`, `Precision`, `F1`, per-field gate pass rates, `runOnlyLinked` near-misses vs. `unlinkedRunOnly` extras, categorical confusion matrices, and **Partition agreement (`ARI` and `F1`)**:

![AQVEN Studio Golden Diff — Highlighting field-gate failures on incidentGroup and priority while contract checks pass](/screenshots/studio-run-diff.webp)

Compare baseline vs. candidate runs side-by-side in `/compare` to verify metric deltas, Golden coverage gains, and Partition `ARI`/`F1` improvements before approving:

![AQVEN Studio Run Comparison — Coverage improving from 8/10 to 10/10 and partition ARI improving from 0.9009 to 1.0000](/screenshots/studio-compare-runs.webp)

## 5. Two non-negotiable Golden rules

1. **Evaluation reference only:** Never inject Golden data into inference prompts or treat it as a hidden allowlist of answers.
2. **Immutable evolution (`golden fork`):** When a review reveals that the benchmark itself was wrong, never overwrite an approved version in place. Create a new version with `aqven golden fork` so every past run remains comparable against the exact benchmark it was evaluated on.

## See also

- [Checks & metrics](/evaluate/checks-and-metrics/)
- [Multi-run stability matrices](/evaluate/stability/)
- [Studio UI visual review](/tooling/)
