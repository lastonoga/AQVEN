---
title: Composable matching & merging (andMerge & merge graphs)
description: Deduplicate or reconcile records across batches, shards, runs, or models using @aqven/matching's FieldMatcher algebra, chain.andMerge clustering, and directed merge-graph helpers.
---

## When you need this

Use `@aqven/matching`, `chain.andMerge`, and `@aqven/patterns` merge-graph helpers when you need to collapse obvious duplicates before an LLM call, reconcile parallel model outputs, shard large entity sets safely within context budgets, or align records across stability runs and Golden benchmarks—without brittle string hacks or transitive snowball merges.

## 1. The `FieldMatcher` algebra (`@aqven/matching`)

Every matcher is immutable, branded, threshold-validated in `[0, 1]`, and works identically in `mergeItems`, `chain.andMerge`, and `probe.stability.fields`. Import individual factories or the grouped `match.*` and `extract.*` namespaces:

- **Primitives:** `exactMatcher()`, `normalizedMatcher()`, `setMatcher({ mode: "jaccard" | "overlap" })`, `exactSetMatcher()`, `embeddingMatcher({ threshold })` (deferred—bound automatically to `aqven.config.ts` `resources.embedder`), and `identifierSafeEmbeddingMatcher({ threshold?, numbersOnly?, nullish? })` (`match.identifierSafeEmbedding`).
- **Extractors:** `identityExtractor()`, `stemExtractor()`, `numbersExtractor()`, `tokensExtractor()`, `identifiersExtractor({ numbersOnly? })`, `identifierStemExtractor({ numbersOnly? })`.
- **Combinators:** `by(accessor, matcher)`, `features(record)` / `allOf`, `anyOf`, `weighted`, `objectMatcher`, `arrayMatcher(elMatcher, { mode: "bipartite" | "any" | "all" | "ordered" })`, `withNullish("mismatch" | "skip" | "bothNullMatch", matcher)`.
- **Alias & surface-form helpers:** `aliasField({ primary, aliases?, matcher?, nullish? })` and `surfaceFormsOf(primary, aliases?)`.
- **Custom escape hatches:** `customMatcher` and `customExtractor` for any type (images, geo-coordinates, ASTs, numeric tolerances).

### Preventing false embedding merges on numbered/lettered entities & aliases

Embeddings routinely assign `0.95+` cosine similarity to distinct siblings like `"Server Rack 2"` vs. `"Server Rack 3"` or `"Tier II"` vs. `"Tier III"`. Use `identifierSafeEmbeddingMatcher` and `aliasField` to combine semantic stem matching with an exact structural identifier veto:

```ts
import { aliasField, identifierSafeEmbeddingMatcher, surfaceFormsOf } from "@aqven/matching";

// Composite matcher: embedding on identifierStem + exactSetMatcher veto on numbers/letters/Roman numerals
export const titleMatcher = identifierSafeEmbeddingMatcher({ threshold: 0.9 });

// Best-pair ("any") matching across [primary, ...aliases] while keeping `primary` first
export const entityAliasRule = aliasField<{ title: string; aliases?: string[] }>({
  primary: (item) => item.title,
  aliases: (item) => item.aliases,
  matcher: titleMatcher,
});

// Deduplicate trimmed surface forms case-insensitively (NFKC), keeping primary at index 0
const forms = surfaceFormsOf("Main Warehouse", ["main warehouse", "Warehouse A"]);
```

### Verify embedder separability (`ROC-AUC`) before tuning thresholds

A similarity threshold $\tau$ cannot create separability—it only slices an existing score distribution. If lowering `threshold` merges unrelated concepts while raising it splits real equivalents (a Precision–Recall seesaw), **stop tuning `threshold` or `clustering` modes** and audit the embedding model itself (`resources.embedder` in `aqven.config.ts`):

1. Sample **6 real positive pairs** (true equivalents of varying length) and **6 hard-negative pairs** (distinct records sharing syntactic structure or adjacent terms) from probe traces.
2. Benchmark 3–5 candidate embedding models on those 24 strings (`< $0.001`) and compute threshold-free **`ROC-AUC`** (fraction of `(pos, neg)` pairs with $\text{cos}(P_i) > \text{cos}(N_j)$) plus `meanPos - meanNeg`.
3. Require **`ROC-AUC >= 0.85`** before picking $\tau$; note that asymmetric `Instruct: ... / Query: ...` decoder embedders often cluster bare 2–4 word entity labels by syntactic part-of-speech rather than semantic identity. Keep `aliasField` surface forms clean (never append raw multi-entity evidence quotes).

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
    title: entityAliasRule,
  },
  output: (mergeResult) => materializeMergedUnits(mergeResult),
});
```

> **Reserved key:** `output` (or `outputById({ by, schema })`) returns a non-array object; AQVEN attaches `merge: { stats, comparisons }` automatically.

## 3. Directed merge graphs & sharded reconciliation (`@aqven/patterns`)

When an LLM reconciles candidate entities via directed `keep | merge | drop` decisions—or when thousands of candidates exceed a single prompt's token budget—use the pure deterministic graph and sharding helpers from `@aqven/patterns`:

### Validating & resolving `keep | merge | drop` decision graphs

- **`validateMergeGraph(decisions, spec?)`:** Returns `ValidateIssue[]` (plugs directly into `defineInference({ validate })`), catching duplicate IDs, missing/unknown `universe` IDs, self-merges (`targetId === id`), empty targets, merges into `drop`ped nodes, and transitive cycles (`A -> B -> A`).
- **`resolveMergeGraph(decisions, spec?)`:** Validates and resolves every `keep` and transitive `merge` chain (`A -> B -> root`) to its canonical `keep` root, returning `{ rootById, membersByRootId, keptIds, droppedIds, groups, dropped }`.

```ts
import { defineInference, resolveMergeGraph, validateMergeGraph } from "@aqven/patterns";

export const reconcileDecisions = defineInference({
  agent: reconcilerAgent,
  input: shardInputSchema,
  prompt: reconcilePrompt,
  allowedSets: { candidateId: (input) => input.candidates.map((c) => c.id) },
  output: decisionsOutputSchema,
  // Invalid pointers or cycles trigger automatic bounded schema repair:
  validate: ({ output, input }) =>
    validateMergeGraph(output.decisions, {
      id: (d) => d.candidateId,
      action: (d) => d.action, // "keep" | "merge" | "drop"
      targetId: (d) => d.mergeIntoId,
      universe: input.candidates.map((c) => c.id),
      idField: "candidateId",
      targetField: "mergeIntoId",
    }),
});

// Inside an `andThen` step: transitively collapse all merge chains to their `keep` roots
const graph = resolveMergeGraph(data.decisions, {
  id: (d) => d.candidateId,
  action: (d) => d.action,
  targetId: (d) => d.mergeIntoId,
  universe: initialInput.candidates.map((c) => c.id),
});
```

### Bounded shard packing & cross-shard cluster selection

- **`packMergeShards(mergeResult, items, { idOf, maxShardSize, shardIdPrefix?, padWidth?, sortKey? })`:** Packs connected components from a pre-clustering `MergeResult` into bounded `MergeShard<TItem>[]` (`{ shardId, itemIds, items }`) via deterministic First-Fit bin packing so similar candidates land in the same shard, asserting an exact 1-to-1 bijection over `items`.
- **`selectCrossShardGroups(mergeResult, { shardOf, idOf?, groupIdPrefix?, padWidth? })`:** Filters a second-pass `MergeResult` down to `CrossShardGroup<TEntry>[]` spanning $\ge 2$ items across $\ge 2$ distinct shards, so a cross-shard LLM pass inspects only boundary overlaps instead of re-processing clean singletons.

### Deterministic materialization & 24-hour schedule helpers

When materializing merged clusters in TypeScript (without semantic string rewriting), `@aqven/patterns` provides pure deterministic helpers:

- **`uniqueByKey(lists, keyOf?)`:** Flattens item arrays and deduplicates by canonical `stableStringify(keyOf(item))` in first-seen order without delimiter collisions.
- **`pickMostFrequent(candidates)`:** Selects the non-blank candidate string (`string` or `{ value, weight? }`) with highest cumulative weight, breaking ties deterministically by shortest trimmed length, then first-input index.
- **`parseHhMmToMinute(value)` / `formatMinuteToHhMm(minute)` / `validateScheduleSlots(slots)`:** Strict 24-hour `"HH:mm"` (`00:00..23:59` $\leftrightarrow$ `0..1439`) conversion and `{ start, end? }` interval validation (`start < end`) for `defineInference({ validate })` or `check.everyItem`.

## See also

- [Extensibility & matching custom types (including images)](/core/extensibility/)
- [Divergent proposals & consensus (`andDivergent`)](/workflows/divergent/)
- [Multi-run stability matrices](/evaluate/stability/)
