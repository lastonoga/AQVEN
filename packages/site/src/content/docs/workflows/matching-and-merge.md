---
title: Composable matching & merging (andMerge)
description: Deduplicate or reconcile records across batches, runs, or models using @aqven/matching's type-agnostic FieldMatcher algebra and chain.andMerge clustering policies.
---

## When you need this

Use `@aqven/matching` and `chain.andMerge` when you need to collapse obvious duplicates before an LLM call, reconcile parallel model outputs, or align records across stability runs and Golden benchmarks—without brittle string hacks or transitive snowball merges.

## 1. The `FieldMatcher` algebra

Every matcher is immutable, branded, threshold-validated in `[0, 1]`, and works identically in `mergeItems`, `chain.andMerge`, and `probe.stability.fields`. Import individual factories or the grouped `match.*` and `extract.*` namespaces:

- **Primitives:** `exactMatcher()`, `normalizedMatcher()`, `setMatcher({ mode: "jaccard" | "overlap" })`, `exactSetMatcher()`, `embeddingMatcher({ threshold })` (deferred—bound automatically to `aqven.config.ts` `resources.embedder`).
- **Extractors:** `identityExtractor()`, `stemExtractor()`, `numbersExtractor()`, `tokensExtractor()`, `identifiersExtractor()`, `identifierStemExtractor()`.
- **Combinators:** `by(accessor, matcher)`, `features(record)` / `allOf`, `anyOf`, `weighted`, `objectMatcher`, `arrayMatcher(elMatcher, { mode: "bipartite" | "any" | "all" | "ordered" })`, `withNullish("mismatch" | "skip" | "bothNullMatch", matcher)`.
- **Custom escape hatches:** `customMatcher` and `customExtractor` for any type (images, geo-coordinates, ASTs, numeric tolerances).

### Example: Preventing false embedding merges on numbered entities

```ts
import { by, embeddingMatcher, exactSetMatcher, features, numbersExtractor, stemExtractor } from "@aqven/matching";

export const safeEntityTitleMatcher = (threshold = 0.9) =>
  features({
    stem: by(stemExtractor(), embeddingMatcher({ threshold })),
    numbers: by(numbersExtractor(), exactSetMatcher()),
  });
```

## 2. `chain.andMerge` clustering & materialization

`andMerge` automatically creates a durable `<id>-prepare` checkpoint step whenever any matcher uses `.prepare` (such as `embeddingMatcher` or a custom image matcher), then clusters items according to your `clustering` policy:

- `"connected"` (default): Union-Find connected components.
- `"complete"`: complete-linkage clustering—prevents transitive drift (`A~B, B~C => A~C`).
- `{ mode: "bounded", maxSize }`: caps cluster size deterministically.

```ts
chain.andMerge({
  id: "dedup-candidates",
  items: ({ data }) => data.candidates, // Optional; lets andMerge follow andDivergent directly
  clustering: "complete",
  fields: {
    title: {
      select: (item) => item.title,
      matcher: safeEntityTitleMatcher(config.mergeThreshold),
    },
  },
  output: (mergeResult) => materializeMergedUnits(mergeResult),
});
```

> **Reserved key:** `output` (or `outputById({ by, schema })`) returns a non-array object; AQVEN attaches `merge: { stats, comparisons }` automatically.

## See also

- [Extensibility & matching custom types (including images)](/core/extensibility/)
- [Divergent proposals & consensus (`andDivergent`)](/workflows/divergent/)
- [Multi-run stability matrices](/evaluate/stability/)
