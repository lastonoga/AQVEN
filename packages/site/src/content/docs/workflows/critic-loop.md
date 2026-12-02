---
title: Bounded Writer–Critic loops (andCriticLoop)
description: Decouple drafting from orthogonal invariant verification inside a bounded, stall-protected loop—either generating from scratch (Track A) or critiquing upstream outputs (Track B).
---

## When you need this

Use `chain.andCriticLoop` when single-prompt edits hit a plateau because dozens of nuanced domain exceptions compete inside one prompt, or when you need structured rubric-driven verification instead of an uncalibrated LLM-as-a-judge.

## Track A vs. Track B

- **Track A (Generate & Critique):** Omit `initialOutput`. On iteration 1, `writer.inference` produces the initial draft, then `critic.inference` reviews it and triggers bounded revisions until approved.
- **Track B (Critique Upstream Output):** Provide `initialOutput: ({ data }) => ...`. Skips the initial writer LLM call, journals `<id>-initial` (`stepType: "initial-adapt"`), and lets the critic verify the upstream output directly—only calling the writer if the critic finds concrete issues.

## Example (Track B with stall protection & salvage)

```ts
chain.andCriticLoop({
  id: "policy-review-loop",
  maxIterations: 3,
  stopOnRepeat: { critic: (review) => review.issues },
  onStopped: "salvage",
  initialOutput: ({ data }) => data.initialDraft,
  writer: {
    inference: deps.reviseDecisions,
    input: ({ data }) => ({ records: data.records }),
  },
  critic: {
    inference: deps.critiqueDecisions,
    input: ({ data, state }) => ({
      records: data.records,
      draft: state.writerOutput,
      conflicts: data.conflicts,
    }),
    isComplete: ({ output }) => output.verdict === "approved",
  },
  finalize: ({ data, state }) => ({
    decisions: foldVerifiedDecisions(data.records, state.writerOutput),
    critic: state.critic,
  }),
});
```

## Safety guarantees & observability

- `probe validate` rejects unbounded loops (`critic-loop-unbounded`) and warns if the critic reuses the writer's instructions (`critic-same-as-writer`).
- `exit.outcome` reports `"approved" | "writer_only" | "stalled" | "exhausted" | "stopped"`—record it in `evaluate.metrics` so you track convergence across runs.
- Inspect every loop round in one CLI call with `aqven step <run-id>:policy-review-loop#1` and `#2`, or expand the nested rounds in **Studio UI → StepsTab**.

## See also

- [Divergent proposals & consensus (`andDivergent`)](/workflows/divergent/)
- [Playbook B: Policy auditing & code review](/playbooks/auditing-and-review/)
