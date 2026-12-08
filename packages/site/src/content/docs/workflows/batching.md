---
title: Parallel batching & Map-Reduce (andForEach)
description: Partition large workloads deterministically with chunkByBudget, isolate per-batch failures with containment, recover failed batches sequentially, and reduce results cleanly.
---

> [!TIP]
> **Prompt chunking (`andForEach`) vs. Provider Batch APIs (`--batch`):** This page covers **L2 prompt-level chunking**—packing `N` records into a single LLM prompt (`chunkByBudget` / `chunkBySize`) to prevent context rot and share system-prompt tokens. To submit entire pipeline stage waves to asynchronous provider Batch APIs (OpenRouter, OpenAI, Anthropic, Gemini/Vertex, Together) for a **~50% token discount** and detached `waiting_batch` execution, see [Asynchronous Batch Inference](/workflows/batch-inference/). Both compose seamlessly together.

## When you need this

Use `andForEach` when input volume triggers "lost in the middle" recall drops, context-window limits, or unacceptable blast radius on a single provider timeout.

## Deterministic chunking

Partition inputs before the workflow runs (in `prepareInput`) or in an early `andThen` step using deterministic helpers:

- `chunkByBudget(items, { maxChars })` — greedily packs items up to a character budget in deterministic order.
- `chunkBySize(items, size)` — splits items into fixed-size batches.

## Variation A: Fail-fast parallel processing

```ts
chain.andForEach({
  id: "score-batches",
  pattern: "batch",
  items: ({ data }) => data.batches,
  itemKey: (batch) => batch.id,
  containment: "fail",
  step: {
    id: "score-item",
    execute: async ({ data: batch, initialInput }) =>
      deps.scoreBatch.run({ policy: initialInput.policy, records: batch.records }),
  },
});
```

## Variation B: Fault containment + second-chance sequential retry

When processing dozens of batches, transient upstream `500`s (~1–2% per call) should not throw away 98% of completed work. Use `containment: "collect"`, retry only failed batch keys sequentially at `concurrency: 1`, then reduce with `successfulOutputs(items)`:

```ts
import { successfulOutputs } from "@aqven/patterns";

chain
  .andForEach({
    id: "process",
    pattern: "batch",
    items: ({ data }) => data.batches,
    itemKey: (b) => b.id,
    containment: "collect",
    step: {
      id: "process-item",
      execute: async ({ data: batch, initialInput }) => runBatch(batch, initialInput),
    },
  })
  .andForEach({
    id: "process-retry",
    pattern: "batch",
    items: ({ data }) => data.filter((item) => item.status !== "ok"),
    itemKey: (item) => item.itemKey,
    containment: "collect",
    concurrency: 1,
    step: {
      id: "process-retry-item",
      execute: async ({ data: failed, initialInput }) => {
        const batch = initialInput.batches.find((b) => b.id === failed.itemKey)!;
        return runBatch(batch, initialInput);
      },
    },
  })
  .andThen({
    id: "reduce",
    pattern: "reduce",
    execute: async ({ data: retryResults, getStepData }) => {
      const firstPass = getStepData?.("process-retry")?.input as BatchEnvelope[];
      const merged = mergeRetryEnvelopes(firstPass, retryResults);
      return {
        batchResults: merged,
        items: successfulOutputs(merged).flatMap((o) => o.items),
      };
    },
  });
```

## Watch out for decomposition side effects

Batching improves recall inside each window, but independent batches can emit duplicate entities under slightly different phrasings. Follow Map-Reduce extraction with a clean/dedup probe or `chain.andMerge`.

## See also

- [Asynchronous Batch Inference (`--batch` & `--batch-detach`)](/workflows/batch-inference/)
- [Composable matching & merging (`andMerge`)](/workflows/matching-and-merge/)
- [Provider governance & `LlmQueue`](/tooling/config-and-queues/)
