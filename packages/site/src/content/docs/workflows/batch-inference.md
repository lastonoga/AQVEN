---
title: Asynchronous Batch Inference
description: Cut large multi-stage pipeline campaign costs by ~50% and bypass live RPM limits with provider-agnostic BatchTransport waves, batch-to-batch provider failover, onBatchFail parking, detached waiting_batch checkpoints, multimodal blob staging, and poison-pill quarantine.
---

## Three orthogonal concepts: live `LlmQueue`, L2 prompt chunking, and Async Batch APIs

"Batching" means two completely different things in AI engineering. AQVEN keeps them orthogonal—and lets you combine them inside the same `definePipeline` campaign:

| Mechanism | Layer | What it groups | Latency & throughput | Token pricing | When to use |
|---|---|---|---|---|---|
| **Live `LlmQueue`** ([`aqven.config.ts`](/tooling/config-and-queues/)) | Transport (synchronous HTTP) | Concurrent live requests across `p-queue` AIMD lanes | Seconds to minutes (bound by live RPM/TPM quotas) | Standard `1x` live rate | Interactive `--smoke` runs, small/medium datasets, tool-calling agents, and bounded schema repair rounds. |
| **L2 Prompt Chunking** ([`andForEach`](/workflows/batching/)) | Prompt / workflow DAG | `4–16` domain records packed into **one** LLM prompt (`chunkByBudget` / `chunkBySize`) | Runs over either live `LlmQueue` or Async Batch APIs | Shares system-prompt tokens across `b` items | Preventing context rot and amortizing repeated instructions across short records. |
| **Async Provider Batch Inference** (`--batch` / `--batch-detach`) | Transport (asynchronous wave jobs) | Hundreds or thousands of independent inference calls across a pipeline stage wave | Minutes to `24h` provider completion window (bypasses live RPM caps) | **~`50%` discount** on supported providers | High-volume multi-item `definePipeline` campaigns once `--smoke` and stage invariants are proven. |

> [!TIP]
> **Orthogonal composition:** A stage probe that uses `andForEach` to pack `8` catalog records per prompt automatically submits all of its per-chunk requests across all `prepareItems` dossiers into a single provider batch wave when you run the pipeline with `--batch` or `--batch-detach`.

---

## Economic ROI & when to use `--batch`

Asynchronous batch queues trade immediate wall-clock feedback for ~`50%` lower token spend and separate high-volume quota pools. **Never start R&D in async batch mode**—always run a synchronous `--smoke` slice first, verify checks and traces in seconds, and extrapolate full-campaign synchronous spend:

```text
estSyncCost = (smokeCost / smokeItems) * totalItems
estBatchSavings ≈ 0.50 * estSyncCost
```

| Extrapolated `estSyncCost` | Estimated ~50% savings | Recommended execution mode | Why |
|---|---|---|---|
| **`< $5`** (e.g., `$1–$5` total) | **`$0.50–$2.50`** | **Synchronous `LlmQueue`** (`aqven pipeline run <id> --full`) | Waiting minutes to hours in an async provider queue is rarely worth saving `$1`. Live `LlmQueue` finishes in ~`1–3` minutes with instant feedback. |
| **`$5–$30`** | **`$2.50–$15`** | **Situational** (`--batch` if hitting strict live RPM limits or running unattended) | Use sync `LlmQueue` when iterating actively; switch to `--batch` if an upstream enforces low live RPM ceilings on multimodal or reasoning models. |
| **`$30–$100+`** (or thousands of items) | **`$15–$50+`** | **Async Batch** (`--batch` or `--batch-detach`) | Cuts inference spend in half, avoids live `429` throttling across thousands of calls, and parks cleanly at `$0` idle process compute with `--batch-detach`. |

> [!IMPORTANT]
> **Coding-agent ROI confirmation gate:** AQVEN's `@aqven/harness` skills compute `estSyncCost` from the approved `--smoke` run before any `--full` campaign, present the synchronous cost vs. ~`50%` `--batch-detach` trade-off, and wait for explicit owner approval before launching either mode.

---

## Provider-agnostic `BatchTransport` & `aqven.config.ts`

AQVEN enforces zero provider lock-in. Any batch endpoint—OpenRouter `/api/v1/batches`, Together `/v1/batches`, OpenAI Files + Batches, Anthropic Message Batches, Google Gemini / Vertex Batch, Alibaba DashScope, or a custom internal gateway—plugs into `batch.transports` in `aqven.config.ts` by implementing `BatchTransport` (or using the built-in zero-dependency `createHttpBatchTransport` helper for REST `/v1/batches` APIs).

```ts
import { createHttpBatchTransport, defineAqvenConfig } from "@aqven/runtime";
import type { BatchTransport } from "@aqven/runtime";

// 1. Built-in REST /v1/batches transport (OpenRouter, Together, or compatible gateways)
const openrouterBatch = createHttpBatchTransport({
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
    maxBytesPerBatch: 150 * 1024 * 1024, // 150 MB wire cap
    maxMediaItemsPerBatch: 300,          // Prevents multimodal screening timeouts
  },
});

// 2. Custom adapter for any SDK (OpenAI Files+Batches, Anthropic Message Batches, Vertex/Gemini, etc.)
const anthropicBatch: BatchTransport = {
  id: "anthropic",
  capabilities: {
    inlineBase64Images: true,
    imageUrls: true,
    inlineBase64Files: true,
    fileUrls: true,
    videoUrls: false,
    inlineVideo: false,
    audioUrls: false,
    inlineAudio: false,
    structuredOutputs: true,
    embeddings: false,
    maxRequestsPerBatch: 10_000,
    maxBytesPerBatch: 256 * 1024 * 1024,
  },
  supportsModel: (modelId) => modelId.startsWith("claude-"),
  async submitBatch(input) {
    // Translate input.requests -> provider SDK batch creation call
    const created = await submitAnthropicMessageBatch(input);
    return {
      externalBatchId: created.id,
      status: "in_progress",
      expiresAt: created.expires_at,
    };
  },
  async getBatchStatus(externalBatchId) {
    return pollAnthropicMessageBatch(externalBatchId);
  },
  async getBatchResults(externalBatchId) {
    return downloadAnthropicMessageBatchResults(externalBatchId);
  },
  async cancelBatch(externalBatchId) {
    await cancelAnthropicMessageBatch(externalBatchId);
  },
};

export default defineAqvenConfig({
  batch: {
    transports: {
      openrouter: openrouterBatch,
      anthropic: anthropicBatch,
    },
    defaultTransport: "openrouter",
    // Upload local .aqven/blobs bytes to presigned S3/R2/GCS URLs (24-48h TTL)
    // automatically when a transport requires https:// URLs instead of inline base64
    stageMedia: async ({ bytes, mediaType, sha256, filename }) => {
      return uploadPresignedBlob({
        key: `aqven-batch/${sha256}/${filename ?? "asset"}`,
        bytes,
        contentType: mediaType,
        expiresInSeconds: 48 * 3600,
      });
    },
    onUnsupportedMedia: "fallback_sync", // "fallback_sync" (default) | "error"
    onBatchFail: "park",                 // "park" (default: stay in batch mode) | "fallback_sync"
    pollIntervalMs: 15_000,
    maxConcurrentBatches: 8,
    waveMaxItems: 256,
    routes: {
      "anthropic|claude-sonnet-4-5": { transport: "anthropic" },
      "openrouter|deepseek/deepseek-chat-v3": {
        transport: "openrouter",
        providerPin: "morph/fp8",
        // Ordered batch-to-batch failover pins if the primary upstream rejects submission:
        fallbackProviderPins: ["deepinfra/fp8", "parasail/fp8"],
      },
      // Force latency-critical or batch-ineligible models onto live LlmQueue
      "local-vllm": { enabled: false },
    },
  },
});
```

---

## All four dimensions of batch execution modes

AQVEN governs batch behavior across four explicit orthogonal axes so you always know what runs in batch, what runs on live `LlmQueue`, and what happens when a provider rejects a batch job:

### 1. Campaign launch mode (`CLI` & `pipeline.execution.batch`)

| Mode | How to activate | Runtime behavior |
|---|---|---|
| **Synchronous** *(default)* | `aqven pipeline run <id>` (`execution.batch: false`) | All LLM calls execute immediately in real time through `LlmQueue` concurrency lanes. |
| **Batch Attached** | `--batch` (`execution.batch: true \| "attached" \| "auto"`) | Collects stage waves, submits remote batch jobs, and polls every `pollIntervalMs` inside the active CLI process. Crash/disconnect-safe: persisted `batch_jobs` and `batch_job_items` resume cleanly via `aqven batch sync` if the process is interrupted. |
| **Batch Detached** | `--batch-detach` (`execution.batch: "detached" \| "detach"`) | Submits the active stage wave, persists checkpoints with `status = "waiting_batch"`, and **exits `0` immediately (`$0` idle CPU/RAM)**. Subsequent waves are polled, hydrated, and advanced by Studio's background poller or `aqven batch sync`. |

### 2. Provider failure & batch-to-batch failover (`fallbackProviderPins` & `batch.onBatchFail`)

Multi-provider gateways (such as OpenRouter) often route unpinned `:batch` requests to whichever sub-provider advertises the lowest nominal batch price—even if that sub-provider's batch intake queue is degraded and rejects jobs with generic errors like `"Failed to submit batch to provider."`. AQVEN prevents both silent batch drops and surprise full-price sync bills:

1. **Automatic batch-to-batch provider failover (`fallbackProviderPins`):** When a remote batch job fails at intake/validation with `0` completed requests, AQVEN attributes the error to the observed upstream (`[provider=<name>] ...`) and automatically resubmits the saved requests **in batch mode** to the next untried provider in `routes[key].fallbackProviderPins`.
2. **Whole-batch failure policy (`batch.onBatchFail`)** — governs what happens *after* all configured `fallbackProviderPins` for that route are exhausted:

| `batch.onBatchFail` | Behavior |
|---|---|
| **`"park"`** *(default)* | **Strict batch cost protection.** Keeps the wave parked in `waiting_batch` with `0` silent full-price sync calls. Studio UI (`Batches` table `action required` badge + **`Retry…` Drawer**) and `aqven batch retry <id> --provider <slug>` let you switch to another healthy batch provider on the fly (or explicitly choose `--fallback-sync`). |
| **`"fallback_sync"`** | Automatically routes the failed batch wave's requests onto the real-time synchronous `LlmQueue` at standard `1x` token pricing so unattended pipelines finish without human intervention. |

> [!NOTE]
> **Provider-independent `request_hash`:** AQVEN hashes batch items by `{ modelRequested, body }` (independent of `providerPin` and transport-specific `batchModelId` aliases). Retrying a parked batch on a new provider (`morph/fp8` -> `deepinfra/fp8`) hydrates seamlessly into waiting workflow checkpoints at `$0` with zero upstream stage re-execution, while older failed batch rows automatically transition to `superseded` (`canRetry: false`).

### 3. Multimodal compatibility policy (`batch.onUnsupportedMedia` & `batch.stageMedia`)

| `batch.onUnsupportedMedia` | Behavior |
|---|---|
| **`"fallback_sync"`** *(default)* | If a stage sends binary media unsupported by the transport (and no `batch.stageMedia` hook can stage it to an `https://` URL), that stage transparently executes over live `LlmQueue` (`mode = "sync_unsupported_media"`) while eligible stages run via `BatchTransport`. |
| **`"error"`** | Fails `aqven pipeline validate <id> --batch` (`batch-unsupported-media`) and pre-submission checks immediately, enforcing 100% batch execution across every multimodal stage. |

- **Content-addressed blob staging (`stageMedia`):** Many batch endpoints reject multi-megabyte inline base64 data URIs (`inlineBase64Images: false`, `imageUrls: true`). When `batch.stageMedia` is configured, AQVEN hashes each `.aqven/blobs` payload by `sha256`, deduplicates identical assets across the entire wave, uploads once to your presigned S3/R2/GCS bucket, and rewrites the batch request part to an `https://` URL.

### 4. Per-stage routing (`BatchStageMode`) & single-turn interactive bypass

A single `definePipeline` campaign can mix asynchronous batch stages and live `LlmQueue` stages in one DAG:
- **`"batch"`** — coalesced into cross-item provider batch waves (`Wave #1`, `Wave #2`, …).
- **`"sync_tools"`** *(auto)* — inference or `DefinedAgent` declares active tools, `ProviderTool`s, sub-agents, or MCP servers (multi-turn tool loops execute live, then synchronize at the next downstream batch barrier).
- **`"sync_disabled"`** *(explicit)* — stage sets `chain.andProbe(probe, { batch: false })` or `chain.andPipeline(sub, { batch: false })`.
- **`"sync_no_transport"`** *(auto)* — `batch.routes[key]` sets `enabled: false` or no transport matches the model.
- **`"sync_unsupported_media"`** *(auto)* — stage media requires live fallback under `onUnsupportedMedia: "fallback_sync"`.
- **`"non_llm_step"`** *(auto)* — pure deterministic TypeScript `chain.andThen` stage (`0` LLM calls).
- **Automatic interactive round bypass:** Bounded Round-2 `validate()` schema/graph auto-repair calls and operator-guided HITL **`retry_with_note`** (*Continue with comment*) re-runs automatically bypass `BatchWaveCollector` and execute immediately over live `LlmQueue`—never creating a 24-hour remote batch job for a single repair turn.

---

## `$0` pre-flight validation & `$0` disconnect selftest

Before spending a cent on a 2,000-item batch campaign, verify your pipeline's Zod multimodal schemas, transport capabilities, and detached checkpoint recovery offline for `$0`:

### 1. Static batch readiness (`aqven pipeline validate <id> --batch`)

`aqven pipeline validate <id> --batch` walks every stage probe's Zod v4 input schemas (`inspectZodMediaFields` across `mediaUrl`, `mediaPath`, `mediaBase64`, and `withContent`), checks `BatchTransportCapabilities` and `batch.stageMedia`, and prints a per-stage execution mode table:

```bash
npm run aqven -- pipeline validate catalog.enrich --batch
```

```text
batch readiness: ready (configured=true, defaultTransport=openrouter)
  stage intake-vision: mode=batch transport=openrouter models=qwen/qwen3-vl-30b-a3b-instruct media=[images[]:image/jpeg(path+stager)]
  stage verify-web-facts: mode=sync_tools models=openai/gpt-5-mini
  stage normalize-taxonomy: mode=batch transport=openrouter models=openai/gpt-5-mini
  stage pack-output: mode=non_llm_step
catalog.enrich: valid (4 stages)
```

If `onUnsupportedMedia: "error"` is set (or `batch.transports` is missing, a route references an unknown transport, or `capabilities.structuredOutputs` is `false`), `pipeline validate --batch` exits non-zero with an actionable `batch-*` diagnostic code before any run starts.

### 2. `$0` multi-poll & disconnect selftest (`aqven pipeline test --batch --simulate-disconnect`)

`aqven pipeline test --batch` runs your entire pipeline DAG inside an isolated temporary SQLite database using schema-driven `$0` mock models and a deterministic 2-poll `BatchTransport` (`validating -> in_progress -> completed`). Adding `--simulate-disconnect` proves detached `waiting_batch` persistence and `syncPipelineBatches` resumption end-to-end:

```bash
npm run aqven -- pipeline test catalog.enrich \
  --dataset datasets/products.jsonl \
  --limit 3 \
  --batch \
  --simulate-disconnect
```

```text
catalog.enrich: batch selftest passed (pipeline_run 9f41c8a2, status=done, stages=4, batch_jobs=2, batch_requests=6, disconnectSimulated=true)
```

---

## Wave execution, detached mode (`waiting_batch`) & poison-pill quarantine

Because Stage `N+1` depends on Stage `N`'s structured outputs (and intra-stage workflows like `andCriticLoop` or sequential steps may issue multiple dependent LLM rounds), AQVEN executes batch pipelines in **synchronized waves** (`waveMaxItems`, default `256` items):

```mermaid
flowchart TD
    Wave["Open Wave (up to waveMaxItems items)"] --> Pass1["Collection Pass<br/>Capture eligible LLM calls into BatchWaveCollector"]
    Pass1 --> Chunk["Auto-Chunk & Persist to SQLite<br/>(batch_jobs + batch_job_items BEFORE network POST)"]
    Chunk --> Submit["transport.submitBatch()"]
    Submit -- "--batch-detach" --> Detach["Park Campaign in SQLite<br/>status = 'waiting_batch' · $0 idle CPU"]
    Detach -- "aqven batch sync / MCP / Studio Poller" --> Poll["Poll & Hydrate Results into Journal"]
    Submit -- "--batch (attached)" --> Poll
    Poll -- "Intake failure (0 completed)" --> Failover{"fallbackProviderPins<br/>remaining?"}
    Failover -- "Yes" --> ResubmitPin["Auto-reroute in batch mode<br/>to next providerPin"]
    ResubmitPin --> Poll
    Failover -- "No (onBatchFail: 'park')" --> Park["Park wave (action required)<br/>Switch provider in Studio / aqven batch retry"]
    Park --> Poll
    Poll -- "Poison-pill refusal (offendingCustomId)" --> Quarantine["Quarantine 1 item to sync fallback<br/>Auto-resubmit N-1 clean items"]
    Quarantine --> Poll
    Poll -- "Completed wave" --> Replay["Hydration Pass<br/>Consume cached batch outputs · Run stage checks & advance to Wave #2 or Stage N+1"]
```

### Attached (`--batch`) vs. Detached (`--batch-detach`)

```bash
# 1. Attached batch mode: submits waves, polls every pollIntervalMs, and advances stages until done
npm run aqven -- pipeline run catalog.enrich --dataset datasets/products.jsonl --full --batch

# 2. Detached batch mode: submits Wave #1, marks campaign status="waiting_batch", and exits immediately (0 idle CPU)
npm run aqven -- pipeline run catalog.enrich --dataset datasets/products.jsonl --full --batch-detach
```

- **Disconnect-safe by design:** Even in attached `--batch` mode, AQVEN writes `batch_jobs` and `batch_job_items` (keyed by deterministic `request_hash`) to `.aqven/platform.db` **before** calling `transport.submitBatch()`. If your laptop sleeps, SSH drops, or CI times out mid-poll, zero provider spend is lost—run `aqven batch sync` to ingest results and resume the remaining stages.
- **Zero-idle-compute `waiting_batch` & monotonic multi-wave stages:** With `--batch-detach`, the CLI submits the active wave and exits `0` with `status=waiting_batch`. Multi-round probe architectures (such as `andDivergent` writers in `Wave #1` -> `andMerge` embeddings -> `andCriticLoop` critic in `Wave #2`) advance across waves automatically, deriving `Wave #N` monotonically from persisted `batch_jobs` even across separate `aqven batch sync` OS processes.

### Automatic chunking, poison-pill quarantine & post-hydration repair

1. **Three-dimensional automatic chunking:** Before submission, `BatchWaveCollector` groups requests by `(transportId, endpoint, batchModelId, providerPin)` and splits chunks whenever adding a request would exceed the minimum of `aqven.config.ts` and `transport.capabilities` across **`maxRequestsPerBatch`**, **`maxBytesPerBatch`**, or **`maxMediaItemsPerBatch`** (default `300` media parts per job so provider safety screeners never time out on image-heavy waves).
2. **Poison-pill `offendingCustomId` quarantine:** On many multimodal batch APIs, a single image or document that trips upstream safety screening (`PROHIBITED_CONTENT` / `content_blocked`) rejects the entire batch file during `submitBatch` or `validating`. When the provider error identifies the offending `custom_id` (via `BatchStatusOutput.offendingCustomId` or `extractOffendingCustomId`), AQVEN marks **only** that item `status = "quarantined"` (`error_code = "content_blocked"`), **automatically resubmits the remaining `299` clean requests as a new batch job**, and routes the single quarantined item through your agent's live heterogeneous `LanguageModelV3` fallback chain on resume.
3. **Post-hydration schema repair & model fallback:** When a completed batch contains an individual failed item or an output that violates your Zod schema / `validate()` rules, AQVEN replays the bounded `repair` prompt or `llm_fallback` hop immediately over live `LlmQueue` during the hydration pass—giving you batch-API savings on ~`99%` of traffic without sacrificing AQVEN's strict completeness and schema guarantees.

---

## Operating batches across CLI, MCP, REST API & Studio UI

### 1. CLI (`aqven batch list | sync | retry | cancel`)

All `batch` subcommands accept full UUIDs or unique short ID prefixes (for example, `280f1c2f` or `bjob_4d8`):

```bash
# List all recorded batch jobs (or filter by --pipeline-run <id> and --active)
npm run aqven -- batch list --active
npm run aqven -- batch list --pipeline-run 9f41c8a2

# Poll open provider batches, hydrate results into .aqven/platform.db, and advance waiting_batch campaigns
npm run aqven -- batch sync
npm run aqven -- batch sync --pipeline-run 9f41c8a2
npm run aqven -- batch sync --batch bjob_4d8a1e90 --no-resume

# Retry a parked failed/expired/cancelled batch on a new provider pin (staying 100% in batch mode)
npm run aqven -- batch retry bjob_4d8a1e90 --provider morph/fp8
npm run aqven -- batch retry bjob_4d8a1e90 --auto-provider

# Or explicitly move a failed batch wave onto the live synchronous LlmQueue
npm run aqven -- batch retry bjob_4d8a1e90 --fallback-sync

# Cancel an in-flight remote batch job and mark pending items cancelled
npm run aqven -- batch cancel bjob_4d8a1e90
```

### 2. MCP Server (`aqven_pipeline_validate`, `aqven_batches_list`, `aqven_batch_sync`)

Coding agents connected via `aqven mcp` inspect readiness and drive detached campaigns without raw SQLite queries or shell polling loops:

- **`aqven_pipeline_validate`** (`{ pipelineId: "catalog.enrich", checkBatch: true }`) — returns static DAG validation plus the full `batchReadiness` report (`stages`, `mediaFields`, `issues`).
- **`aqven_batches_list`** (`{ pipelineRunId?, status?, activeOnly? }`) — lists durable batch jobs with wave index, transport, model, request progress (`completedRequests / totalRequests`), `mediaItemsCount`, `payloadBytes`, and `estimatedCostUsd` / `actualCostUsd`.
- **`aqven_batch_sync`** (`{ pipelineRunId?, batchJobId?, resumeWaitingPipelines?: true }`) — polls remote transports, ingests finished outputs, and advances `waiting_batch` pipeline runs.

### 3. JSON REST API (`aqven api` / `aqven studio`)

When `aqven studio` or `aqven api` is running, a background timer checks for active remote batches every `batch.pollIntervalMs` and syncs them automatically. External webhooks or schedulers can also call the JSON API directly:

```bash
# Static batch-readiness report for a pipeline
curl -s http://localhost:4174/api/pipelines/catalog.enrich/batch-readiness | jq

# List batch jobs (supports ?pipelineRunId=...&status=...&activeOnly=true)
curl -s "http://localhost:4174/api/batches?activeOnly=true" | jq

# Unified header notifications feed (all active batches + recent 24h terminal transitions)
curl -s http://localhost:4174/api/batches/notifications | jq

# Trigger an immediate poll, result ingestion, and waiting_batch pipeline resume
curl -s -X POST http://localhost:4174/api/batches/sync \
  -H "Content-Type: application/json" \
  -d '{"pipelineRunId":"9f41c8a2","resumeWaitingPipelines":true}' | jq

# Retry a failed/parked batch job on a different batch provider (or pass {"fallbackToSync":true})
curl -s -X POST http://localhost:4174/api/batches/bjob_4d8a1e90/retry \
  -H "Content-Type: application/json" \
  -d '{"providerPin":"morph/fp8","resumeWaitingPipelines":true}' | jq

# Cancel an active batch job by ID or unique prefix
curl -s -X POST http://localhost:4174/api/batches/bjob_4d8a1e90/cancel | jq
```

### 4. AQVEN Studio Batch Readiness & Batch Monitor

Studio surfaces static readiness and live batch controls across three integrated views:

- **Pipeline Definition `Batch readiness` Tab (`/pipelines/:id?tab=batch`):** Displays static `$0` readiness (`ready` / `not ready`), per-stage `BatchStageMode` badges, resolved transport & model routes, Zod multimodal delivery tags, and `batch-*` pre-flight diagnostics before launching a campaign.
- **Unified Header `Notifications` Bell:** Combines pending HITL decisions with **Batch Jobs In Progress** (`completed/total` progress meters) and **Recent Batch Updates**. Only genuinely actionable failed batches (`canRetry: true`) trigger urgent alert badges; historical failed batches already recovered via a replacement batch or sync fallback render neutrally as `Batch failed · Superseded`.
- **Pipeline Campaign `Batches` Tab (`/pipeline-runs/:id?tab=batches`):**
  - Displays a compact single-line status strip above the tabs (**Waiting on Provider Batch** with **Poll & Sync Now**, or a compact **Provider batch failed — N batches require action** alert linking directly to the `Batches` table).
  - Inside the **`Batches` table**, each job shows `Wave #N & Stage`, provider-attributed error details, **`Status`** (`action required` on parked failures vs. `superseded` on historical failures whose stage already advanced), model & `pin:<provider>` badges, request progress, payload bytes & media counts, reconciled `actualCostUsd` vs. `estimatedCostUsd`, elapsed timing, and row actions (**`Cancel`** on active jobs; **`Retry…`** on parked failures, opening the **`Retry provider batch` Drawer** to switch batch providers or trigger a targeted sync fallback).

## See also

- [Assembling proven probes into end-to-end pipelines](/workflows/assembling-pipelines/)
- [Parallel batching & Map-Reduce (`andForEach`)](/workflows/batching/)
- [Human-in-the-Loop (HITL) checkpoints](/workflows/human-in-the-loop/)
- [Provider governance & `aqven.config.ts`](/tooling/config-and-queues/)
- [CLI command reference](/reference/cli/)
- [Diagnostic & error code catalog (`batch-*`)](/reference/diagnostics/)
