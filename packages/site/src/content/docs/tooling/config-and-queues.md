---
title: Provider governance & aqven.config.ts
description: Control process-wide concurrency, per-provider and per-model RPM queues, circuit breakers, shared embedding adapters, lifecycle hooks, and local .aqven/ storage in aqven.config.ts.
---

## The problem

Parallel batch workflows and 10-run stability matrices quickly trigger provider `429` rate limits and transient `500` storms—corrupting latency measurements and failing otherwise healthy probes.

## Project configuration (`aqven.config.ts`)

Place `aqven.config.ts` at your project root using `defineAqvenConfig`:

```ts
import { defineAqvenConfig } from "@aqven/runtime";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { AiSdkEmbeddingAdapter } from "@voltagent/core";

const openrouter = createOpenRouter({ apiKey: process.env.OPENROUTER_API_KEY });

export default defineAqvenConfig({
  providers: {
    "deepinfra/fp8": {
      capacity: 8,
      ratePerMinute: 240,
      models: {
        "deepseek/deepseek-v4.1-flash-1017": { capacity: 4 },
      },
    },
    "google-ai-studio": { capacity: 4, ratePerMinute: 60 },
  },
  defaultLimit: { capacity: 4 },
  resources: {
    embedder: new AiSdkEmbeddingAdapter(
      openrouter.textEmbeddingModel("qwen/qwen3-embedding-8b"),
      { maxBatchSize: 128, timeout: 60_000 },
    ),
  },
  config: {
    mergeThreshold: 0.9,
  },
  probes: {
    "catalog.prepare": { mergeThreshold: 0.92 },
  },
  retention: {
    checkpoints: { olderThanDays: 7 },
  },
  hooks: [
    {
      id: "project.notify",
      async matrixCompleted(matrixId) {
        console.log(`Stability report persisted for ${matrixId}`);
      },
    },
  ],
});
```

## How `LlmQueue` & retries work

- **Route precedence:** `provider+model -> provider -> defaultLimit`.
- **Circuit breaker:** Opens automatically after repeated transient failures on a route, cools down, and runs a half-open probe before restoring full capacity.
- **Platform-owned retries:** VoltAgent agents run with `maxRetries: 0`; AQVEN's model wrapper handles retryable classes (`rate_limited`, `provider_unavailable`, `upstream_error`, `timeout`, `network`), respects `Retry-After`, and journals every `llm_retry` and `llm_fallback` with its `stepRowId`.

## Local storage layout (`.aqven/`)

- `.aqven/platform.db` — append-only LibSQL journal of runs, steps, attempts, checks, metrics, notes, Golden sets, verdicts, and stability reports.
- `.aqven/runs/<probe>/<runId>.input.json|result.json` — canonical run artifacts. Step I/O larger than `256 KiB` is written atomically to `.steps/<stepRowId>.<input|output>.json` with a preview marker in SQLite.
- Prune old checkpoints anytime with `aqven db prune-checkpoints --older-than 7d --dry-run`.

## See also

- [Platform architecture](/start/architecture/)
- [CLI command reference](/reference/cli/)
