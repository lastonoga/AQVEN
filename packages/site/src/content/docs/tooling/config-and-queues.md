---
title: Provider governance & aqven.config.ts
description: "Control adaptive AIMD concurrency, per-provider and per-model p-queue lanes, asynchronous BatchTransport waves (batch: AqvenBatchConfig), embedder queue wrapping, and V8 heap pull-backpressure in aqven.config.ts."
---

## The problem

Multi-item pipelines, parallel `andForEach` batches, and 10-run stability matrices can easily trigger upstream `429` storms, starve embedding endpoints, or blow up V8 heap memory by materializing hundreds of multimodal `ModelMessage[]` buffers faster than a rate-limited provider can drain them.

AQVEN solves traffic and memory governance in one project-root file (`aqven.config.ts`) backed by a unified **`p-queue` `LlmQueue`** and serialized **pull-backpressure**.

---

## Project configuration (`aqven.config.ts`)

Place `aqven.config.ts` at your project root using `defineAqvenConfig` from `@aqven/runtime`:

```ts
import { createHttpBatchTransport, defineAqvenConfig } from "@aqven/runtime";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { AiSdkEmbeddingAdapter } from "@voltagent/core";

const openrouter = createOpenRouter({ apiKey: process.env.OPENROUTER_API_KEY });

export default defineAqvenConfig({
  providers: {
    "deepinfra/fp8": {
      strategy: "auto",
      initialCapacity: 4,
      maxCapacity: 12,
      increaseEvery: 8,
      ratePerMinute: 240,
      models: {
        "qwen/qwen3-vl-30b-a3b-instruct": {
          strategy: "max",
          maxCapacity: 6,
          ratePerMinute: 120,
        },
      },
    },
    anthropic: {
      strategy: "auto",
      initialCapacity: 2,
      maxCapacity: 8,
      ratePerMinute: 60,
    },
    google: {
      strategy: "fixed",
      capacity: 4,
      ratePerMinute: 60,
    },
  },
  defaultLimit: {
    strategy: "auto",
    initialCapacity: 4,
    maxCapacity: 16,
    maxQuotaWaitMs: 30 * 60_000,
  },
  workflows: {
    // Bounds how many multi-stage item workflows stay resident in memory at once
    // (derived automatically from provider capacities up to 16 when omitted)
    maxInFlight: 12,
  },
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
  batch: {
    transports: {
      openrouter: createHttpBatchTransport({
        id: "openrouter",
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: () => process.env.OPENROUTER_API_KEY,
        capabilities: {
          inlineBase64Images: false,
          imageUrls: true,
          inlineBase64Files: false,
          fileUrls: true,
          videoUrls: true,
          inlineVideo: false,
          audioUrls: false,
          inlineAudio: false,
          structuredOutputs: true,
          embeddings: true,
          maxRequestsPerBatch: 10_000,
          maxBytesPerBatch: 150 * 1024 * 1024,
          maxMediaItemsPerBatch: 300,
        },
      }),
    },
    defaultTransport: "openrouter",
    onUnsupportedMedia: "fallback_sync",
    onBatchFail: "park",
    pollIntervalMs: 15_000,
    maxConcurrentBatches: 8,
    waveMaxItems: 256,
    routes: {
      "openrouter|deepseek/deepseek-chat-v3": {
        transport: "openrouter",
        providerPin: "morph/fp8",
        fallbackProviderPins: ["deepinfra/fp8", "parasail/fp8"],
      },
    },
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

---

## Unified `p-queue` `LlmQueue` & cascading route strategies

Every LLM and embedding request acquires a slot on `LlmQueue` keyed by `provider|model`. AQVEN extracts the route key automatically from any AI SDK `LanguageModelV3` instance (sub-provider pins such as `provider.only` / `provider.order` on `model.settings` or `providerOptions`, then `model.provider` vendor prefix, then `<provider>/<model>`).

Rules cascade from most specific to broadest—**`provider + model -> provider -> defaultLimit`**—while inheriting orthogonal knobs (`ratePerMinute`, `maxQuotaWaitMs`, `increaseEvery`) from parent layers:

| `RouteStrategy` | How concurrency behaves | When to use |
|---|---|---|
| **`"auto"`** *(default)* | **AIMD + proactive header tracking:** starts at `initialCapacity` (default `4`), steps `+1` every `increaseEvery` clean calls (default `8`) up to `maxCapacity` (default `16`), halves concurrency and establishes a soft ceiling on `429`, and proactively pauses the lane before hitting `429` when `x-ratelimit-remaining-requests` / `anthropic-ratelimit-requests-remaining` reaches `0`. | Shared API keys, variable upstream load, or unknown provider burst ceilings. |
| **`"max"`** | **Full window saturation:** immediately runs at `maxCapacity` (and strict `ratePerMinute` sliding window via `PQueue`), pauses the lane until `retry-after` / `x-ratelimit-reset*` on `429` **without** reducing concurrency, and replays `429` attempts head-of-line (`priority: 1`) within `maxQuotaWaitMs`. | Dedicated tier quotas with known hard RPM limits where you want maximum throughput right up to the reset boundary. |
| **`"fixed"`** | **Deterministic cap:** holds concurrency strictly at `capacity` (inferred automatically when `capacity` is set without `strategy` or `maxCapacity`). | Local GPU engines (vLLM / Ollama) or strict compliance sandboxes. |

### Circuit breakers, embedder wrapping & V8 pull-backpressure

- **Route circuit breakers:** After consecutive transient upstream faults (`provider_unavailable`, `upstream_error`, `timeout`, `network`; default `3`), the route opens its circuit, cools down with exponential backoff (`15s` up to `5m`), and admits a single half-open health probe before restoring traffic.
- **Embedder queue wrapping (`wrapEmbedderWithQueue`):** Project embedders (`resources.embedder`) can wrap onto `LlmQueue` so `andMerge`, Golden comparisons, and Stability Matrices respect concurrency lanes and replay `429` responses head-of-line (`priority: 1`) instead of crashing mid-derivation.
- **V8 heap & GC pull-backpressure:** Rather than eagerly mapping 1,000 items into huge `Promise.all` closures holding base64 images or PDF buffers, AQVEN applies two layers of pull-based memory backpressure:
  1. **Campaign item window (`workflows.maxInFlight`):** `runPipeline` and `aqven stabilize` admit at most `maxInFlight` concurrent item workflows into V8 memory at a time (derived automatically from configured provider capacities, clamped to `16` by default, with adaptive halving on `429` pressure).
  2. **Step-level pull gate (`createPullBackpressureGate`):** `andForEach` awaits `LlmQueue.waitForBackpressure()` one puller at a time (yielding a microtask between admissions). Waiting items stay as tiny unmapped dataset references on the heap until an upstream provider slot actually frees up—letting V8 GC reclaim finished payloads continuously.

---

## Asynchronous Batch Inference (`batch: AqvenBatchConfig`)

For high-volume multi-stage `definePipeline` campaigns (`$30–$100+` extrapolated spend or thousands of items), `aqven.config.ts` also governs provider-agnostic **Asynchronous Batch Inference** (`--batch` and `--batch-detach`):

- **`batch.transports` & `batch.defaultTransport`:** Register any `BatchTransport` implementation (`createHttpBatchTransport` for REST `/v1/batches` endpoints such as OpenRouter or Together, or custom SDK adapters for OpenAI Files + Batches, Anthropic Message Batches, Google Gemini / Vertex Batch, etc.).
- **`batch.stageMedia` & `batch.onUnsupportedMedia`:** Optionally upload content-addressed `.aqven/blobs` bytes (deduplicated by `sha256`) to presigned S3/R2/GCS `https://` URLs when a transport supports `imageUrls` / `fileUrls` rather than inline base64. Stages with active tools, `{ batch: false }`, or unsupported media under `onUnsupportedMedia: "fallback_sync"` automatically fall back to live `LlmQueue` concurrency lanes.
- **`batch.routes`, `fallbackProviderPins` & `batch.onBatchFail`:** Map `provider`, `model`, or `provider|model` keys to specific batch transports (`batchModelId`, `providerPin`, `fallbackProviderPins`, `enabled`). When a pinned upstream rejects batch intake with `0` completed requests, AQVEN automatically fails over **in batch mode** across `fallbackProviderPins`; if all configured pins fail, `onBatchFail: "park"` *(default)* parks the wave in `waiting_batch` for live provider switching in Studio / `aqven batch retry` without burning full-price sync tokens (set `onBatchFail: "fallback_sync"` to fall back automatically to live `LlmQueue`).
- **`waveMaxItems`, `pollIntervalMs` & chunking caps:** Bound active items per wave (`waveMaxItems`, default `256`) and auto-chunk submissions across `maxRequestsPerBatch`, `maxBytesPerBatch`, and `maxMediaItemsPerBatch` (default `300`).

See [Asynchronous Batch Inference](/workflows/batch-inference/) for full configuration, `$0` pre-flight validation (`aqven pipeline validate <id> --batch`), and poison-pill quarantine details.

---

## Local storage layout (`.aqven/`)

- `.aqven/platform.db` — append-only LibSQL journal of runs, pipeline campaigns (`pipeline_runs`, `pipeline_stage_results`), durable provider batch waves (`batch_jobs`, `batch_job_items`), steps, attempts, checks, metrics, notes, Golden sets, verdicts, and stability reports.
- `.aqven/blobs/` — content-addressed binary media store (`sha256`) keeping base64 images, PDFs, audio, and video out of SQLite rows and V8 JSON strings.
- `.aqven/runs/<probe>/<runId>.input.json|result.json` — canonical run artifacts. Step I/O larger than `256 KiB` offloads atomically to `.steps/<stepRowId>.<input|output>.json`.
- Prune old terminal VoltAgent checkpoints anytime with `aqven db prune-checkpoints --older-than 7d --dry-run`.

## See also

- [Asynchronous Batch Inference (`--batch` & `BatchTransport`)](/workflows/batch-inference/)
- [Assembling proven probes into end-to-end pipelines](/workflows/assembling-pipelines/)
- [Production LLM failure modes (`content_blocked` & CDN recovery)](/core/llm-failure-modes/)
- [CLI command reference](/reference/cli/)
