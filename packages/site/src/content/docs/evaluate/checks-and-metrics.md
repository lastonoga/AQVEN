---
title: Checks & metrics
description: Configure typed relational check.* invariants, quantitative metric.* factories, Studio visualization contracts, and hash-safe checks.json metadata in defineProbe.
---

## The problem

A probe run that finishes with `status: "done"` and valid per-item JSON schemas can still drop input IDs across batch boundaries, emit duplicate keys, violate cross-entity foreign keys, or skew output distributions. Hand-writing ad-hoc loops inside `evaluate` obscures violation diagnostics and produces untyped raw numbers that **AQVEN Studio** cannot render with target thresholds or directional deltas across runs.

AQVEN solves this by pairing **Checks** (hard binary relational invariants via `check.*`) with **Metrics** (structured quantitative signals via `metric.*`) inside `defineProbe`—backed by canonical structural hashing, Studio-native payload shapes, and hash-safe `checks.json` metadata.

## 1. Configuring `evaluate` in `defineProbe`

Pass a callback `({ check, metric }) => ({ checks, metrics, artifacts? })` to `defineProbe`. TypeScript automatically infers `TResult` and `TInput` from `workflow` with zero manual type annotations or casts:

```ts
import { defineProbe } from "@aqven/runtime";
import { categoryEnum } from "./schema";
import { classifyWorkflow } from "./workflow";

export const probe = defineProbe({
  workflow: classifyWorkflow,
  prepareInput,
  evaluate: ({ check, metric }) => ({
    checks: [
      check.attempts({ maxFailed: 0, maxRunaway: 0 }),
      check.setCover({
        name: "item-id-conservation",
        mode: "bijection",
        observed: ({ result }) => result.records.map((r) => r.itemId),
        expected: ({ input }) => input.items.map((item) => item.id),
      }),
      check.uniqueBy({
        name: "unique-item-id",
        items: ({ result }) => result.records,
        key: (r) => r.itemId,
      }),
    ],
    metrics: [
      metric.errorRate(),
      metric.ratio({
        name: "actionable-rate",
        primary: true,
        polarity: "higher",
        target: { min: 0.8 },
        over: ({ result }) => result.records,
        where: (r) => r.category !== "cannot_tell",
      }),
      metric.distribution({
        name: "category-mix",
        items: ({ result }) => result.records,
        by: (r) => r.category,
        domain: categoryEnum.values,
      }),
    ],
  }),
});
```

### Evaluation context & alternative wiring forms

Every check and metric callback receives a typed `CheckContext<TResult, TInput>`:

| Property | Type | Description |
|---|---|---|
| `result` | `TResult` | Typed output of `workflow`. |
| `input` | `TInput` | Typed pure input returned by `prepareInput`. |
| `items` | `CollectedItem[]` | Batch item envelopes (`{ itemKey, status: "ok" \| "error", output?, error? }`) auto-collected when `result` (or one of its top-level fields) comes from `andForEach({ containment: "collect" })`. |
| `runId` | `string` | Current run identifier. |
| `journal` | `Journal` | Append-only run journal instance (used by `check.attempts` to inspect attempt stats). |

You can also pass a plain `{ checks, metrics, artifacts? }` object (importing `check` and `metric` directly from `@aqven/runtime`) or wrap reusable evaluation suites with `evaluateProbe({ checks, metrics, artifacts })`.

### Hash-safe metadata updates (`checks.json` sidecar)

`probe_hash` hashes every `.ts` file in `probes/<name>/` plus materialized agent configs. Editing human-facing documentation fields (`desc`, `rule`, `threshold`, or `primary`) inside `probe.ts` would change `probe_hash` and split historical smoke/run lineages.

To add or refine display metadata **without changing `probe_hash`**, place an optional `checks.json` file alongside `probe.ts`:

```json
{
  "checks": [
    {
      "name": "item-id-conservation",
      "desc": "Every input item ID appears once and only once in output records.",
      "rule": "bijection(observed, expected)",
      "threshold": "0 missing, 0 unknown, 0 duplicates"
    }
  ],
  "metrics": [
    {
      "name": "actionable-rate",
      "primary": true
    }
  ]
}
```

Inline TypeScript metadata (`desc`, `rule`, `threshold`, `primary`) takes precedence when declared directly on a check or metric; `checks.json` fills omitted fields cleanly at discovery time.

---

## 2. Built-in relational `check.*` invariants (`@aqven/runtime`)

All relational checks share:

- **Canonical key & element comparison:** Backed by `stableStringify` hash buckets verified with `canonicalEquals`, so scalar strings, numbers, composite tuples (`[r.tenantId, r.externalKey]`), and plain objects work in `O(1)` expected time without delimiter collisions.
- **Contract metadata (`CheckContractMeta`):** Every named check accepts `{ name, desc?, rule?, threshold? }`—persisted into the probe definition snapshot so Studio's **Checks** tab displays the exact invariant formula alongside live run results.
- **Explicit empty-collection policy (`EmptyCollectionPolicy`):** `"pass" | "fail" | "skip"` controls what happens when a queried relation is empty on a small smoke slice vs. a full dataset.

### 2.1 `check.coverage(options?)` — Batch execution & keyed subset coverage

Verifies that batch items succeeded—or that `ok` batch outputs cover an expected set of keys.

- **Zero-config `check.coverage()`:** Requires every `CollectedItem` in `ctx.items` to have `status === "ok"`. **Fails loudly when `ctx.items.length === 0`** (`{ total: 0, reason: "no items collected" }`) so an empty dataset selection never passes silently.
  - Failure `details`: `{ total, succeeded, failed, failedItems: [{ itemKey, error }] }`.
- **Keyed `check.coverage({ expect, cover? })`:** Verifies that every key returned by `expect(ctx)` is covered by `ok` items (`cover` defaults to `[item.itemKey]`).
  - Failure `details`: `{ expected, covered, uncovered: string[] }`.

```ts
// Zero-config batch item success gate
check.coverage()

// Keyed coverage across multi-record batch outputs
check.coverage({
  expect: ({ input }) => input.documents.map((d) => d.docId),
  cover: (item) => (item.output as { coveredDocIds: string[] }).coveredDocIds,
})
```

> For batch envelopes whose `output` object must carry an input identifier field (default `"id"`), `@aqven/runtime` also exports `resultsCarryInputId({ field?: string })`.

### 2.2 `check.setCover(options)` — Universal set relations & ID conservation

Compares an `observed` collection against an `expected` universe under one of five mathematical set relations (`SetRelationMode`):

| `mode` | Invariant | Passes when |
|---|---|---|
| `"bijection"` | Exact 1-to-1 cover | `unknown.length === 0 && duplicates.length === 0 && missing.length === 0` |
| `"setEqual"` | Equal sets (duplicates allowed) | `unknown.length === 0 && missing.length === 0` |
| `"superset"` | Complete coverage ($\text{observed} \supseteq \text{expected}$) | `missing.length === 0` |
| `"subset"` | Zero invented elements ($\text{observed} \subseteq \text{expected}$) | `unknown.length === 0` |
| `"disjoint"` | Zero forbidden elements ($\text{observed} \cap \text{expected} = \emptyset$) | `overlap.length === 0` |

- `onEmptyExpected?: "pass" | "fail" | "skip"` overrides behavior when `expected` resolves to an empty set.
- Structured `details`: `{ mode, ok, universe, selected, missing, unknown, duplicates, overlap? }`.
- Shorthand: `exactCoverCheck({ name, universe, refs, desc?, rule?, threshold? })` wraps `mode: "bijection"` for string IDs.

```ts
// 1-to-1 ID conservation across an entire multi-step pipeline
check.setCover({
  name: "record-bijection",
  mode: "bijection",
  observed: ({ result }) => [
    ...result.accepted.map((r) => r.id),
    ...result.rejected.map((r) => r.id),
  ],
  expected: ({ input }) => input.records.map((r) => r.id),
  onEmptyExpected: "fail",
})

// Disjointness: redacted IDs must never appear in published records
check.setCover({
  name: "no-redacted-leaks",
  mode: "disjoint",
  observed: ({ result }) => result.published.map((r) => r.id),
  expected: ({ input }) => input.redactedIds,
})
```

### 2.3 `check.everyItem(options)` — Universal per-row predicate

Asserts that predicate `where(item, ctx)` holds for every item $x \in R$ ($\forall x \in R: P(x)$).

- `key: (item, index) => string | number` identifies offending rows in violation reports.
- `where` can return a `boolean`, `{ ok: boolean; reason?: string; details?: unknown }`, or `{ passed: boolean; reason?: string; details?: unknown }`.
- `onEmpty?: "pass" | "fail" | "skip"` (default `"pass"`).
- Structured `details`: `{ total, passed, failed, violations: [{ key, reason?, details? }] }`.

```ts
check.everyItem({
  name: "escalated-items-carry-evidence",
  items: ({ result }) => result.decisions.filter((d) => d.action === "escalate"),
  key: (d) => d.id,
  onEmpty: "skip",
  where: (d) =>
    d.evidenceQuotes.length > 0
      ? true
      : { ok: false, reason: "missing_evidence_quotes" },
})
```

### 2.4 `check.cardinality(options)` — Collection & per-item child count bounds

Enforces `min` and/or `max` count bounds on either a top-level collection (`of` omitted) or each item's child collection/count (`of` provided). At least one of `min` or `max` is required.

- **Collection mode (`of` omitted):** Checks `items(ctx).length` against `[min, max]`.
  - `details`: `{ count, min?, max?, ok }`.
- **Per-item child mode (`of: (item) => readonly unknown[] | ReadonlySet<unknown> | number`):** Checks each item's child size against `[min, max]` (`onEmpty` defaults to `"pass"`).
  - `details`: `{ total, passed, failed, min?, max?, violations: [{ key, count, min?, max? }] }`.

```ts
// Collection bound: cluster count stays within expected range
check.cardinality({
  name: "nonempty-clusters",
  items: ({ result }) => result.clusters,
  min: 1,
})

// Per-item child bound: every cluster has between 1 and 25 member IDs
check.cardinality({
  name: "cluster-member-bounds",
  items: ({ result }) => result.clusters,
  of: (cluster) => cluster.memberIds,
  key: (cluster) => cluster.clusterId,
  min: 1,
  max: 25,
})
```

### 2.5 `check.uniqueBy(options)` — Candidate key uniqueness & fan-out disjointness

Enforces SQL `UNIQUE` semantics over a scalar/composite `key` or cross-item (and intra-item) disjointness over fan-out `keys`:

- Pass **either** `key: (item) => TKey` (single scalar, tuple, or object per item) **or** `keys: (item) => readonly TKey[]` (array of keys per item—verifies no key is claimed twice within or across items).
- `itemId?: (item, index) => string | number` customizes item identifiers in duplicate reports (defaults to `item.id ?? item.itemKey ?? index`).
- `nullish?: "skip" | "ignore" | "equal" | "bothNullMatch" | "fail" | "mismatch"` (default `"skip"`, so multiple nullable keys do not collide unless `"equal"` or `"fail"` is set).
- Structured `details`: `{ total, uniqueKeys, duplicates: [{ key, count, items: string[], reason? }] }`.

```ts
// Composite candidate key uniqueness
check.uniqueBy({
  name: "unique-region-code-pair",
  items: ({ result }) => result.entries,
  key: (entry) => [entry.region, entry.code] as const,
  itemId: (entry) => entry.id,
})

// Fan-out disjointness: no source ID belongs to two merged groups
check.uniqueBy({
  name: "disjoint-group-members",
  items: ({ result }) => result.groups,
  keys: (group) => group.memberIds,
  itemId: (group) => group.groupId,
})
```

### 2.6 `check.foreignKey(options)` — Referential integrity & join consistency

Enforces an inclusion dependency (`from -> to`) over scalar `ref` or array `refs`, with an optional equi-join predicate `consistent(child, parent, ctx)` to verify cross-entity attribute agreement:

- Pass **either** `ref: (child) => TKey | null | undefined` **or** `refs: (child) => readonly (TKey | null | undefined)[] | null | undefined`.
- `toKey: (parent) => TKey` indexes target records in `to(ctx)`.
- `consistent?: (child, parent, ctx) => ItemPredicateResult` runs whenever the target exists, catching semantic join mismatches (e.g., child currency disagreeing with parent account currency).
- `nullish?: CheckNullishPolicy` defaults to `"skip"` (optional foreign keys pass; set `"fail"` to forbid `null`/`undefined` references).
- Structured `details`: `{ fromCount, toCount, checkedRefs, violations: [{ from, ref, reason, details? }] }` (`reason` is `"missing_target"`, `"nullish_ref"`, `"inconsistent_target"`, or your custom `reason`).

```ts
check.foreignKey({
  name: "assignment-references-valid-bucket",
  from: ({ result }) => result.assignments,
  fromId: (a) => a.itemId,
  ref: (a) => a.bucketId,
  to: ({ result }) => result.buckets,
  toKey: (b) => b.bucketId,
  nullish: "fail",
  consistent: (assignment, bucket) =>
    assignment.department === bucket.department
      ? true
      : {
          ok: false,
          reason: "department_mismatch",
          details: { childDept: assignment.department, bucketDept: bucket.department },
        },
})
```

### 2.7 `check.functionalDependency(options)` — Codd functional dependency ($X \to Y$)

Verifies that within `items(ctx)`, equal determinants always map to equal dependents ($\forall a, b \in R: X(a) = X(b) \implies Y(a) = Y(b)$):

- `determinant: (item) => TDet` and `dependent: (item) => TDep` accept scalars, tuples, or plain objects.
- `nullish?: "skip" | "equal"` (default `"skip"` ignores rows with `null`/`undefined` determinant).
- Structured `details`: `{ total, determinants, violations: [{ determinant, dependents: [{ value, count, items }] }] }`.

```ts
check.functionalDependency({
  name: "vendor-id-determines-tax-country",
  items: ({ result }) => result.lineItems,
  determinant: (row) => row.vendorId,
  dependent: (row) => row.taxCountry,
  itemId: (row) => row.lineId,
})
```

### 2.8 `check.implication(options)` — Conditional field-coupling & co-nullability ($P(x) \implies Q(x)$)

Enforces conditional tuple invariants across constrained-decoding outputs where provider JSON schemas rely on `.nullable()` instead of `if/then/else` ($\forall x \in R: \text{when}(x) \implies \text{then}(x)$):

- Items where `when(item, ctx)` returns `false` are skipped; `applicable` counts items where `when` is `true`.
- `then(item, ctx)` returns any `ItemPredicateResult` (`boolean` or `{ ok | passed, reason?, details? }`).
- Structured `details`: `{ total, applicable, passed, failed, violations: [{ key, reason?, details? }] }`.

```ts
check.implication({
  name: "unpriced-terms-clear-units",
  items: ({ result }) => result.services.flatMap((s) => s.terms),
  when: (term) => term.price === null,
  then: (term) => term.unit === null && term.unitNote === null,
})
```

### 2.9 `check.groundedQuote(options)` — Extractive quote faithfulness

Verifies that verbatim `quote(item)` snippets genuinely appear inside their cited `sourceText(item, ctx)` after Unicode (`NFKC`), smart-quote/dash, and whitespace normalization (with bounded-window ordered token containment when `minContainment < 1`):

- `quote: (item) => string | null | undefined` (`null`/`undefined` skipped; empty string fails with `"empty_quote"`).
- `sourceText: (item, ctx) => string | null | undefined`.
- `minContainment?: number` — defaults to `1` (exact normalized substring / contiguous token match).
- Structured `details`: `{ total, checked, passed, failed, violations: [{ key, score, reason }] }`.

```ts
check.groundedQuote({
  name: "verbatim-evidence-quotes",
  items: ({ result }) => result.claims,
  key: (c) => c.claimId,
  quote: (c) => c.quote,
  sourceText: (c, { input }) => input.sourcesById[c.sourceId]?.content,
})
```

### 2.10 `check.attempts(options?)` — Layer-1 LLM attempt & truncation gate

Inspects journaled LLM attempts for the current `runId` (`journal.runStats(runId)`) to gate unrecovered provider/schema errors, `finish_reason === "length"` output truncations, or excessive retry volume:

- `maxFailed?: number` — defaults to `0` when called as `check.attempts()` with no bounds.
- `maxRunaway?: number` — maximum `max_tokens` runaway/truncated attempts allowed (set `0` to catch silent output truncation budgets).
- `maxRetries?: number` — optional ceiling on transport + schema-repair retries.
- Structured `details`: `{ failedAttempts, runawayAttempts, retries, totalAttempts, maxFailed?, maxRunaway?, maxRetries?, violations? }`.
- Standalone equivalents: `attemptInvariant(options?)` and zero-arg `noFailedAttempts()`.

```ts
check.attempts({
  name: "clean-llm-execution",
  maxFailed: 0,
  maxRunaway: 0,
  maxRetries: 3,
})
```

### 2.11 Custom check escape hatch (`pass`, `fail`, `skip`)

When a domain invariant goes beyond relational algebra, write an inline `{ name, desc?, rule?, threshold?, run }` check using `pass`, `fail`, and `skip` from `@aqven/runtime` (or return a `boolean` / `{ passed, details?, message? }`):

```ts
import { fail, pass, skip } from "@aqven/runtime";

{
  name: "balanced-ledger-totals",
  desc: "Sum of line-item amounts equals statement header total within 0.01.",
  rule: "|sum(lines) - headerTotal| <= 0.01",
  threshold: "0 mismatched statements",
  run: ({ result }) => {
    if (result.statements.length === 0) return skip("No statements in slice");
    const mismatches = result.statements.flatMap((s) => {
      const lineSum = s.lines.reduce((acc, l) => acc + l.amount, 0);
      return Math.abs(lineSum - s.headerTotal) > 0.01
        ? [{ statementId: s.id, lineSum, headerTotal: s.headerTotal }]
        : [];
    });
    return mismatches.length === 0 ? pass() : fail({ mismatches });
  },
}
```

---

## 3. Quantitative `metric.*` factories & Studio visualization (`@aqven/runtime`)

Metrics track directional numbers, proportions, categorical mixes, stage funnels, and latency/score distributions across runs without failing a run on normal variance.

### Metric contract metadata (`MetricContractMeta`)

Every `metric.*` factory accepts optional contract metadata persisted into the probe definition snapshot:

| Field | Type | How Studio & CLI use it |
|---|---|---|
| `primary` | `boolean` | Selects the single headline KPI shown in Probe Overview, Run tables, Stability Matrix run rows, and `/compare` headers. |
| `headlineKey` | `string` | Picks which number represents a multi-value primary metric in headline slots (e.g. `"p95"` or `"mean"` on `metric.stats`, or a stage name on `metric.funnel`). |
| `polarity` | `"higher" \| "lower" \| "neutral"` | Directs how `/compare` colors $\Delta = \text{Run B} - \text{Run A}$ (e.g. `"lower"` marks reduced error/latency green and increases red). |
| `unit` | `"count" \| "ratio" \| "ms" \| "s" \| "usd" \| "tokens" \| "bytes" \| (string & {})` | Formats values consistently (`"ratio"` in `[0, 1]` renders as `0.0%–100.0%`; `"usd"` as currency; custom strings as `<value> <unit>`). |
| `target` | `number \| { min?: number; max?: number }` | Renders `target >= ...` / `target <= ...` / `target a..b` badges, places threshold ticks on proportion meters, and colors metric cards (`success` vs. `error`). |

### Core quantitative `metric.*` shapes

#### 1. `metric.errorRate()` — Batch item error rate
Computes `{ value: total === 0 ? 0 : failed / total, total, failed }` over `ctx.items`, pre-configured with `kind: "ratio"`, `unit: "ratio"`, `polarity: "lower"`, and `target: { max: 0 }`.

```ts
metric.errorRate()
```

#### 2. `metric.scalar(options)` — Direct scalar or reduced collection
Computes a single `number | null` (`kind: "scalar"`). Non-finite or empty `mean`/`min`/`max` reductions return `null` (rendered honestly as `"n/a"`, never coerced to `0`).

- **Direct value:** `{ name, value: (ctx) => number | null, ...meta }`
- **Collection reduction:** `{ name, items: (ctx) => readonly TItem[], of?: (item) => number, reduce: "count" | "sum" | "mean" | "min" | "max", ...meta }` (`reduce: "count"` defaults `unit` to `"count"`).
- **Studio rendering:** KPI scalar card with unit formatting, optional target badge, and polarity-colored Run A vs. Run B $\Delta$.

```ts
metric.scalar({
  name: "extracted-entities",
  items: ({ result }) => result.entities,
  reduce: "count",
  polarity: "neutral",
})

metric.scalar({
  name: "mean-citations-per-claim",
  items: ({ result }) => result.claims,
  of: (claim) => claim.citationIds.length,
  reduce: "mean",
  polarity: "higher",
  target: { min: 1.5 },
})
```

#### 3. `metric.ratio(options)` — Honest proportion with numerator & denominator
Computes `{ value: denominator === 0 ? null : numerator / denominator, numerator, denominator }` (`kind: "ratio"`, default `unit: "ratio"`).

- **Predicate over collection:** `{ name, over: (ctx) => readonly TItem[], where: (item, ctx) => boolean | Promise<boolean>, ...meta }`
- **Explicit counts:** `{ name, numerator: (ctx) => number, denominator: (ctx) => number, ...meta }`
- **Studio rendering:** Percentage headline paired with `(numerator / denominator)`, a horizontal proportion `<Meter>` with target threshold marker, and an explicit `n/a (0 / 0)` badge when `denominator === 0`.

```ts
metric.ratio({
  name: "auto-resolved-rate",
  primary: true,
  polarity: "higher",
  target: { min: 0.85 },
  over: ({ result }) => result.tickets,
  where: (t) => t.resolution === "resolved",
})
```

#### 4. `metric.distribution(options)` — Categorical breakdown with `0`-count domain preservation
Computes `{ total, counts: Record<string, number> }` (`kind: "distribution"`). `by(item, ctx)` may return a single category `string`, an array `readonly string[]` (for multi-label tags), or `null | undefined` (skipped).

- Pass `domain: myEnum.values` (from `promptedEnum`) so categories with `0` occurrences stay explicitly visible in `counts` instead of disappearing from charts and diffs.
- **Studio rendering:** Stacked horizontal distribution bar + per-category count & percentage legend, and a category-by-category Run A vs. Run B $\Delta$ table in `/compare`.

```ts
metric.distribution({
  name: "risk-tier-distribution",
  items: ({ result }) => result.findings,
  by: (f) => f.tier,
  domain: riskTierEnum.values,
})
```

#### 5. `metric.funnel(options)` — Ordered multi-stage conversion funnel
Computes `{ stages: [{ stage, value }] }` as an ordered array (`kind: "funnel"`).

- **Studio rendering:** Stage-by-stage horizontal funnel bars displaying each stage's raw `value` alongside automatic step-to-step retention (`stages[i].value / stages[i - 1].value`, highlighting stage drop-off) and cumulative top-of-funnel conversion (`stages[i].value / stages[0].value`).

```ts
metric.funnel({
  name: "reconciliation-funnel",
  headlineKey: "verified",
  stages: [
    { stage: "input_records", value: ({ input }) => input.records.length },
    { stage: "extracted_candidates", value: ({ result }) => result.candidatesCount },
    { stage: "deduplicated_clusters", value: ({ result }) => result.clusters.length },
    { stage: "verified", value: ({ result }) => result.verified.length },
  ],
})
```

#### 6. `metric.stats(options)` (`summaryStats`) — Quantiles & optional histogram bins
Computes `{ count, sum, mean, min, p50, p95, max, bins? }` over finite numbers (`kind: "stats"`). Also exported standalone as `summaryStats(options)`.

- `bins?: readonly number[]` computes cumulative-upper-bound histogram buckets `[{ le: number | "+Inf", count }]` sorted ascending.
- **Studio rendering:** 7-column summary quantile card (`count`, `sum`, `min`, `p50`, `mean`, `p95`, `max`), optional histogram distribution bars when `bins` is set, and an `empty sample (count = 0)` badge when `values` is empty.

```ts
metric.stats({
  name: "evidence-span-chars",
  unit: "bytes",
  polarity: "neutral",
  headlineKey: "p50",
  values: ({ result }) => result.findings.map((f) => f.rationale.length),
  bins: [50, 150, 300, 600],
})
```

---

## 4. Reference-free LLM generation noise & quality metrics (`@aqven/runtime`)

Between exact relational equality (`check.uniqueBy`) and 10-run stability matrices (`aqven stabilize`), LLM structured outputs exhibit characteristic **single-run (`n = 1`) pathologies**: near-duplicate array items, partial `null`-subsumed duplicates, sibling field echoing, repetition loops, optional-field bloat, enum collapse, and ungrounded quotes.

AQVEN ships **9 reference-free (`$0`) built-in `metric.*` primitives** that emit Studio-native `ratio`, `scalar`, and `stats` payloads—complete with auto-derived `desc`, `formula`, `polarity`, and `target` badges in **AQVEN Studio** and automatic run-over-run deltas in `aqven conclude`:

| Metric | Payload / Polarity | LLM Pathology Detected |
|---|---|---|
| `metric.violationRate(check \| options)` | `ratio` (`lower`, `target <= 0`) | Turns any `check.*` (`implication`, `everyItem`, `groundedQuote`, `foreignKey`, `uniqueBy`) into a soft violation rate (`failed / applicable`) before promoting it to a hard gate. |
| `metric.redundancy(options)` | `ratio` (`lower`, `target <= 0`) | Intra-run or per-parent (`groupBy`) duplicate, `@aqven/matching` near-duplicate (`matcher`), or `nullSubsumes` partial-record redundancy. |
| `metric.fieldEcho(options)` | `ratio` (`lower`, `target <= 0`) | Sibling / source echoing where free-text notes (`target`) repeat numbers or morphological stems already present in structured `sources` fields. |
| `metric.fillRate(options)` | `ratio` | Optional/nullable field bloat (e.g., over-populating `.nullable()` `conditions` or `notes`). |
| `metric.verbosity(options)` | `stats` (`words` \| `chars` \| `bytes`) | Text length quantiles (`min`, `p50`, `mean`, `p95`, `max`) across `rationale`, summaries, or descriptions. |
| `metric.degeneration(options)` | `ratio` (`lower`, `target <= 0`) | Autoregressive stuttering & repetition loops via Unicode word $n$-gram `rep-n` ($\ge 0.35$) and `node:zlib` `deflateRaw` compression ratio ($\ge 3.5$). |
| `metric.categoryEntropy(options)` | `scalar` (`higher`, `[0, 1]`) | Enum / mode collapse under constrained decoding via normalized Shannon entropy $H / \ln K$ (`0` = collapsed onto one label, `1` = uniform across `domain`). |
| `metric.quoteGrounding(options)` | `ratio` (`higher`, `target >= 1`) | Extractive citation drift: share of `quote` strings verified against their cited `sourceText`. |
| `metric.retryRate(options?)` | `ratio` (`lower`, `target <= 0`) | Hidden repair/provider retry tax (`retriedAttempts / totalAttempts` from the run journal). |

```ts
import { exactMatcher, objectMatcher } from "@aqven/matching";

const validTermCoupling = check.implication({
  name: "valid-term-coupling",
  items: ({ result }) => result.services.flatMap((s) => s.terms),
  when: (t) => t.price === null || t.inclusionStatus !== "limited",
  then: (t) =>
    (t.price !== null || (t.unit === null && t.unitNote === null)) &&
    (t.inclusionStatus === "limited" || t.quantityLimit === null),
});

// Inside evaluate: ({ check, metric }) => ({ ... })
metrics: [
  metric.errorRate(),
  metric.retryRate(),
  metric.violationRate(validTermCoupling),
  metric.redundancy({
    name: "redundant-service-terms",
    items: ({ result }) =>
      result.services.flatMap((s) =>
        s.terms.map((t) => ({ serviceId: s.serviceId, ...t })),
      ),
    groupBy: (t) => t.serviceId,
    key: (t) => [t.inclusionStatus, t.price?.amount ?? null, t.appliesTo ?? null],
    nullSubsumes: ["inclusionStatus", "price", "appliesTo"],
  }),
  metric.fieldEcho({
    name: "term-conditions-echo-rate",
    items: ({ result }) =>
      result.services.flatMap((s) =>
        s.terms.map((t) => ({ serviceName: s.name, term: t })),
      ),
    target: (x) => x.term.conditions,
    sources: (x) => [x.serviceName, x.term.price?.amount],
  }),
  metric.fillRate({
    name: "term-conditions-fill-rate",
    polarity: "lower",
    items: ({ result }) => result.services.flatMap((s) => s.terms),
    of: (t) => t.conditions,
  }),
  metric.degeneration({
    name: "rationale-degeneration-rate",
    items: ({ result }) => result.services,
    text: (s) => s.rationale,
  }),
  metric.verbosity({
    name: "rationale-words",
    items: ({ result }) => result.services,
    text: (s) => s.rationale,
    measure: "words",
  }),
  metric.categoryEntropy({
    name: "kind-entropy",
    items: ({ result }) => result.services,
    by: (s) => s.kind,
    domain: serviceKindEnum.values,
  }),
  metric.quoteGrounding({
    name: "evidence-quote-grounding",
    items: ({ result }) => result.services.flatMap((s) => s.evidence),
    quote: (ev) => ev.quote,
    sourceText: (ev, { result }) =>
      result.sources.find((src) => src.sourceId === ev.sourceId)?.content,
  }),
]
```

---

## 5. `$0` Recomputing `evaluate` on existing runs & matrices

When you add or refine `checks` or `metrics` in `probe.ts`, you **never** need to re-run paid LLM calls to populate historical runs or stability matrices:

- **In AQVEN Studio:** Click **Recompute** in the header of any **Run** (`/runs/:id`), **Probe** (`/probes/:id`), or **Stability Matrix** (`/matrices/:id`). Studio re-runs `probe.evaluate` against the persisted `"result"` artifact (using SQLite `embedding_cache` at `$0`), refreshes Golden/Matrix reports when bound, and displays live metric descriptions, formulas, polarities, and targets immediately.
- **Via CLI:**
  ```bash
  # Recompute checks + metrics (and Golden if bound) for one run
  npx aqven run <run-id> --recompute

  # Batch-recompute probe.evaluate ($0) for one probe or all probes
  npx aqven evaluate recompute --probe <probe-id>
  npx aqven evaluate recompute --all

  # Recompute all member runs' metrics/checks + the stability matrix report
  npx aqven stability recompute <matrix-id>
  ```

### Matrix cross-repeat comparison & MCP support

- **Across matrix repeats (`/matrices/:id` → `Runs`):** Every declared metric is aggregated automatically across completed repeats (`pooled` $\sum\text{num} / \sum\text{den}$ + `min..max` range for ratios; `mean`, `min`, `p50`, `max` for scalars; `meanOfMeans` + range for stats; bucket/stage means for distributions and funnels), alongside **`targetMetRuns / evaluatedRuns`** pass badges, expandable **`By repeat`** per-run links, and a 1-click **`Compare Rmin vs Rmax →`** link to `/compare`.
- **In MCP for AI agents:** `aqven_run_conclude`, `aqven_run_compare`, `aqven_matrix_get` (`selectors: ["metrics"]`), `aqven_matrix_compare` (`{ matrixA, matrixB }`), and `aqven_history` automatically return all 5 metric shapes enriched with `polarity`, `unit`, `target`, `desc`, `targetMet`, and polarity-aware `improved: boolean` delta flags.

## See also

- [Evaluation & analytics overview](/evaluate/) — How Conservation (Checks), Correctness (Golden), and Repeatability (Stability) fit together.
- [Golden datasets](/evaluate/golden-datasets/) — Precision, Recall, F1, near-misses vs. unlinked extras, and categorical confusion matrices.
- [Multi-run stability matrices](/evaluate/stability/) — Measuring `pass@1`, `pass^m`, intra-run splits, and partition `ARI` / `F1`.
