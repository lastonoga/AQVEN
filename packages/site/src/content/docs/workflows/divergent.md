---
title: Divergent proposals & consensus (andDivergent)
description: Run heterogeneous models or prompting perspectives in parallel and converge their independent proposals with andMerge to surface unanimous consensus and true conflicts.
---

## When you need this

Use `chain.andDivergent` only after single-model optimization and Critic Loops plateau due to systematic blind spots of a single model family on complex, ambiguous tasks.

## How it works

`andDivergent` runs multiple independent inferences in parallel and returns `{ input, variants: [{ writerId, output }], errors: [{ writerId, error }] }` in declaration order. Outer retries are disabled (`retries: 0`), replay is group-atomic, and outputs must be JSON-durable.

Pair `andDivergent` directly with `andMerge` (using `items`) to collapse agreed items and isolate conflicts for a downstream Critic Loop or human review:

```ts
chain
  .andDivergent({
    id: "multi-model-propose",
    containment: "fail",
    input: ({ data }) => buildProposalInput(data),
    writers: (writer) => [
      writer({ id: "model-a", inference: deps.proposeModelA }),
      writer({ id: "model-b", inference: deps.proposeModelB }),
    ],
  })
  .andMerge({
    id: "converge-proposals",
    items: ({ data }) => normalizeDivergentProposals(data),
    fields: {
      name: {
        select: (candidate) => candidate.canonicalName,
        matcher: safeEntityTitleMatcher(config.mergeThreshold),
      },
    },
    output: (mergeResult) => materializeConsensusAndConflicts(mergeResult),
  });
```

## Validation & metrics

- `probe validate` checks `divergent-writers-check` (at least 2 distinct, non-duplicate writers).
- Track `writerIds`, `candidateUnits`, `convergedUnits`, and `autoMergedUnits` in `evaluate.metrics` to confirm the second model actually adds value over a single writer.

## See also

- [Composable matching & merging (`andMerge`)](/workflows/matching-and-merge/)
- [Bounded Writer–Critic loops (`andCriticLoop`)](/workflows/critic-loop/)
