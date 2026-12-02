---
title: Golden datasets
description: Bootstrap a human-verified Golden Dataset from your first smoke run, compare runs semantically instead of by exact string match, and evolve benchmarks safely with immutable forks.
---

## The problem

Teams delay building evaluations because hand-writing 300 ground-truth JSON items from scratch feels impossibly slow. Worse, once they build a benchmark, strict string equality flags valid LLM paraphrases as failures—and editing benchmarks in place destroys historical comparisons.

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

## 2. Semantic comparison (`golden.adapt` + `stability.fields`)

Exact canonical wording is rarely the real product goal—naming variants are often valid while missing items, hallucinated extras, or wrong decisions are real defects.

When you declare `golden` alongside `stability.fields` on `defineProbe`, AQVEN reuses your exact `@aqven/matching` rules to compare runs against Golden items semantically—and TypeScript checks `golden.adapt`'s return type directly against `TItem`:

```ts
export const probe = defineProbe({
  workflow: triageWorkflow,
  prepareInput,
  stability: {
    items: (result) => result.records.map((r) => ({ id: r.ticketId, priority: r.priority, summary: r.summary })),
    identity: "id",
    fields: {
      id: exactMatcher(),
      priority: exactMatcher(),
      summary: embeddingMatcher({ threshold: 0.85 }),
    },
  },
  golden: {
    // Use DB-managed set OR repo-tracked JSON file:
    set: "triage-golden", // or file: "datasets/golden/triage-golden.json"
    adapt: (payload: { id?: string; priority?: "urgent" | "normal" | "low"; summary?: string }, key) => ({
      id: payload.id ?? key,
      priority: payload.priority ?? "normal",
      summary: payload.summary ?? "",
    }),
  },
});
```

## 3. Inspecting Golden coverage, field gates & run comparisons in Studio

In **AQVEN Studio**, every run bound to a Golden dataset automatically displays per-field gate pass/fail diagnostics (`matched`, `missing`, `run-only` near-misses) alongside **Partition agreement (`ARI` and `F1`)**:

![AQVEN Studio Golden Diff — Highlighting field-gate failures on incidentGroup and priority while contract checks pass](/screenshots/studio-run-diff.webp)

Compare baseline vs. candidate runs side-by-side in `/compare` to verify metric deltas, Golden coverage gains, and Partition `ARI`/`F1` improvements before approving:

![AQVEN Studio Run Comparison — Coverage improving from 8/10 to 10/10 and partition ARI improving from 0.9009 to 1.0000](/screenshots/studio-compare-runs.webp)

## 4. Two non-negotiable Golden rules

1. **Evaluation reference only:** Never inject Golden data into inference prompts or treat it as a hidden allowlist of answers.
2. **Immutable evolution (`golden fork`):** When a review reveals that the benchmark itself was wrong, never overwrite an approved version in place. Create a new version with `aqven golden fork` so every past run remains comparable against the exact benchmark it was evaluated on.

## See also

- [Multi-run stability matrices](/evaluate/stability/)
- [Studio UI visual review](/tooling/)
