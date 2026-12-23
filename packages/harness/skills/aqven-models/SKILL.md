---
name: aqven-models
description: Evaluates and configures provider-agnostic AI SDK LanguageModelV3, embedding models, and asynchronous BatchTransport pipelines across any backend (direct APIs, cloud platforms, inference hosts, aggregators, and local engines): representation separability (ROC-AUC micro-benchmarks before threshold tuning), heterogeneous fallback chains, VLM safety content_blocked & batch-poisoning prevention, AI SDK v6 server-side ProviderTools, full I/O modality contracts, quantization, temperature, reasoning budget, p-queue concurrency, and batch routing/media staging in aqven.config.ts. Use before choosing or changing any LLM, embedder, or BatchTransport, editing agents/ or aqven.config.ts, tuning similarity thresholds, or debugging modality/safety rejections, overlapping embeddings, truncation, 429s, or slow/flaky runs.
---

# Provider-Agnostic `LanguageModelV3` Selection, Fallbacks, Tools & Queues (`aqven-models`)

## MUST

1. **Instantiate typed AI SDK `LanguageModelV3` objects in `agents/providers.ts` — stay 100% provider-agnostic:** Pass live AI SDK model instances (`@openrouter/ai-sdk-provider`, `@ai-sdk/openai`, `@ai-sdk/anthropic`, `@ai-sdk/google`, `@ai-sdk/openai-compatible`, Bedrock, Vertex, etc.) into `defineAgent({ model })` rather than scattering raw router strings. Respect `Owner's rules` in `AGENTS.md` (allowed providers, ZDR/privacy policy, cost & latency ceilings) and query live provider catalogues/endpoints — never pick from memory.
2. **Verify the full Input & Output Interface Contract before selecting any model:** Never assume "multimodal" or "128k context" means a model accepts your exact MIME format, resolution, duration, server-side tool, or JSON schema depth. Map every I/O constraint first (Step 1).
3. **Lock execution variables during experiments:** Pin the exact backend/snapshot, quantization floor, `temperature`, and `reasoning` settings on the `LanguageModelV3` instance so A/B comparisons never mix different precisions or hidden defaults.
4. **Isolate multimodal assets (`batchSize = 1` over `LlmQueue`) & wire permissive VLM fallbacks:** Never let 1 safety-flagged image poison a multi-image batch, and never retry deterministic `content_blocked` failures on the same model.
5. **Catalogue metadata suggests; one live call on the real probe node proves:** Verify any candidate primary or fallback model on 1 real item of each input modality with your actual output Zod schema before running a dataset.

---

## Step 1: Audit the Model's Input & Output Interface Contract

Before writing or changing an agent, verify every applicable row from current provider documentation / API metadata:

### 1A. Input Modalities & Physical Limits

| Modality | What you MUST check per model & provider | Classic failure if ignored |
|---|---|---|
| **Text / Context** | Nominal `context_length`, `max_prompt_tokens`, effective quality window (long-context recall drop-off), tokenization ratio on non-Latin scripts / JSON / code. | Sending a 200-page document whole because it fits nominal context -> model silently ignores the middle/tail (`ContextLengthExceededError` at hard ceiling). |
| **Images** | Accepted MIME types (`jpeg`, `png`, `webp`, `gif` — `heic`, `tiff`, `bmp`, `svg`, `avif` are often rejected with `InvalidRequestError`!), max images per request, max MB, **provider auto-resize edge** (e.g. downscaling >`1568px` or >`1024px`), tile token formula, upstream safety filter sensitivity. | Sending a `4000px` blueprint whole -> downscaled fine print becomes unreadable (send EXIF-upright crops via `sharp` instead); or packing 8 images in 1 call -> 1 flagged image triggers `PROHIBITED_CONTENT` and kills all 8 (**Batch Poisoning**). |
| **Video** | Accepted containers & codecs (`video/mp4` H.264, `webm` vs `.mov`/HEVC), **max duration**, max MB (inline base64 vs file-upload URI), **internal frame sampling rate (fps)**, and **whether embedded audio is processed or dropped**. | Provider samples video at `1 fps` and misses a `0.3s` defect, or silently drops the spoken audio track inside an `.mp4`. |
| **Audio** | Accepted formats (`wav`, `mp3`, `flac`, `ogg`, `aac`), **max duration** & MB, sample-rate handling, **mono vs stereo channel preservation**, timestamp accuracy vs dedicated STT first. | Provider mixes a 2-channel call down to mono, destroying speaker attribution. |
| **PDF / Docs** | Native vision PDF (`application/pdf` page renders + text) vs text-only extraction, **max pages & max MB**, page rotation handling. | Scanned PDF with no text layer sent to a text-only document parser -> empty content. |

### 1B. Output Interface, Error Classification & Portable Schema Subset

Every model call classifies cleanly via `@aqven/core` `classifyError()` before JSON repair:
- **Deterministic non-retryable on same model (`retryable: false`):**
  - `ContentBlockedError` (`content_blocked`: `PROHIBITED_CONTENT`, `IMAGE_SAFETY`, `content_filter`, `SAFETY`) -> skips wasted same-model retries, immediately triggers `llm_fallback` if a fallback chain is configured.
  - `ContextLengthExceededError` (`context_length_exceeded` / HTTP `413`) -> skips same-model retry, fails over to larger-window fallback if configured.
  - `InvalidRequestError` (`invalid_request`: 401/403/404/422, unsupported modality or unsupported parameter) -> fails fast; fix credentials, MIME prep, or fallback parameter mismatch.
- **Transient / repairable (`retryable: true`):** `rate_limited` (`429`), `provider_unavailable`, `upstream_error` (`5xx`/`52x`), `timeout`, `network`, `truncated` (`finish_reason: "length"`), `schema_validation`, `parse`. **Never treat `truncated` or `content_blocked` as a schema bug** — fix token/reasoning budgets or VLM safety fallbacks instead.

| Output Dimension | What you MUST check | Classic failure if ignored |
|---|---|---|
| **Structured Outputs** | Native constrained JSON (`structured_outputs` / `response_format`), tool-calling JSON, or text-only. | Requesting `structured_outputs` on an endpoint without grammar support -> `MODEL_FEATURE_UNSUPPORTED` / `invalid_request`. |
| **Schema State Space & Portability** | Max nesting (`<= 2–3` levels safe everywhere), `anyOf` + literal discriminator (avoid `oneOf`: rejected by OpenAI strict, ignored by Gemini; Anthropic does not enforce numeric/length bounds in grammar), state ceiling (`maxItems` × enum count). | Large enum × array (`60` values × `50` items) exceeds grammar compiler (`XGrammar` / `llguidance` / hosted strict mode) -> `OUTPUT_SCHEMA_REJECTED`. |
| **Token Ceiling & Reasoning** | `max_output_tokens` / `max_completion_tokens`, and **whether hidden `reasoning` / `thinking` tokens share that budget**. | Reasoning tokens eat `3,800 / 4,096` tokens -> JSON cuts off mid-string (`OutputTruncatedError` / `finish_reason: length`). |

---

## Step 2: Provider-Agnostic `LanguageModelV3` Wiring, Fallback Chains & VLM Safety

### 2A. Instantiate `LanguageModelV3` Providers Once in `agents/providers.ts`

AQVEN runs natively on any AI SDK `LanguageModelV3` instance without vendor lock-in. `@aqven/runtime` (`serializeModelSpec`, `resolveProviderRouteKey`) inspects `model.provider`, `model.modelId`, and `model.settings` deterministically (stripping secrets/headers) for `probe_hash`, `LlmQueue` route keys, Studio definitions, and `$0` mock interception (`probe test` / `pipeline test`):

- **Direct First-Party SDKs:** `@ai-sdk/openai`, `@ai-sdk/anthropic`, `@ai-sdk/google`, `@ai-sdk/mistral`, `@ai-sdk/xai`, `@ai-sdk/deepseek` (pin dated snapshots, e.g. `openai("gpt-5.4-mini-2026-...")`, `anthropic("claude-sonnet-4-6")`, `google("gemini-2.5-flash")`).
- **Cloud Enterprise & Dedicated Hosts:** AWS Bedrock, Google Vertex AI, Azure, DeepInfra, Fireworks, Together, Groq, Cerebras (verify regional modality availability and exact host quantization `bf16` / `fp8` / `int4`).
- **Multi-Backend Aggregators & Gateways** (`@openrouter/ai-sdk-provider`, LiteLLM, Vercel AI Gateway):
  - Query live endpoints before choosing (e.g. `curl -s 'https://openrouter.ai/api/v1/models/<author>/<slug>/endpoints'` for `quantization`, `uptime_last_30m`, `throughput_last_30m`, `max_completion_tokens`, `supported_parameters`).
  - **Prevent the "Routing Lottery":** Always set `require_parameters: true`. Lock **one** upstream (`provider: { only: [tag], allow_fallbacks: false, require_parameters: true }`) during A/B experiments; use ordered upstreams with a quantization floor (`quantizations: ["bf16", "fp16", "fp8"]`) in production.
- **Local / Self-Hosted Engines** (`vLLM`, `SGLang`, `TensorRT-LLM`, `Ollama`, `llama.cpp`): connect via `@ai-sdk/openai-compatible` (`baseURL`), enable guided JSON decoding, and match `aqven.config.ts` capacity to GPU batch slots.

### 2B. Heterogeneous Fallback Chains & VLM Batch-Poisoning Prevention

Configure cross-model or cross-provider resilience directly on `defineAgent({ model })` using `PlatformModelFallbackEntry[]`:

```ts
// agents/index.ts — heterogeneous VLM fallback chain
export const visionExtractorAgent = defineAgent({
  name: "vision-extractor",
  model: [
    { id: "primary", model: primaryPinnedVlm, maxRetries: 2 },
    { id: "safety-fallback", model: permissiveCostCappedVlm, maxRetries: 1 },
  ],
  instructions: "Extract structured fields from the attached image.",
  callDefaults: { temperature: 0 },
});
```

**Three mandatory rules for multimodal / VLM pipelines:**
1. **`content_blocked` triggers immediate `llm_fallback`:** Upstream safety blocks (`PROHIBITED_CONTENT`, `IMAGE_SAFETY`, `content_filter`) are deterministic on the rejecting model (`ContentBlockedError`, `retryable: false`). AQVEN skips wasteful same-model retries and fails over immediately to the next entry in `model: [...]` (recording `llm_fallback` in the run trace) — choose a permissive, cost-capped fallback VLM verified on your output schema.
2. **Prevent Batch Poisoning with 1-image batching (`batchSize = 1` over `LlmQueue`):** Never bundle multiple independent images into a single VLM call when any asset could trip a safety filter — **1 flagged image poisons the entire multi-image request**, wasting tokens and forcing fallback or error on every clean image in that batch. Send **1 image per inference call** (`andForEach` with `1` asset per item) and let `LlmQueue` execute calls concurrently at full provider throughput.
3. **Omit unsupported `reasoning` parameters on non-reasoning fallbacks:** When `require_parameters: true` is active on an aggregator, passing `reasoning: { effort: "none" }` (or agent-level `providerOptions` containing `reasoning`) to a non-reasoning fallback VLM causes the gateway to reject the fallback with `InvalidRequestError` (`"No endpoints found that can handle the requested parameters"`). Configure `reasoning` per model instance in `agents/providers.ts` (or override per fallback entry via `providerOptions`), omitting `reasoning` entirely on models whose `supported_parameters` exclude `"reasoning"`.

### 2C. AI SDK v6 Server-Side `ProviderTool`s

When an agent needs provider-hosted execution (such as grounded web search or code execution, e.g. `openrouter.tools.webSearch({ maxResults: 5 })` or first-party OpenAI/Anthropic/Google provider tools):
- Pass server-side `ProviderTool`s directly in `defineAgent({ tools: [...], maxSteps: 3 })` or `defineInference({ tools: [...] })`.
- `@aqven/patterns` (`deduplicateTools`) automatically normalizes AI SDK v6 `{ type: "provider", id: "<namespace>.<tool>" }` objects that omit `.name` so VoltAgent registers them in `providerTools` instead of silently dropping them.
- Keep tool-enabled steps focused: separate grounded retrieval/search from heavy downstream formatting if your provider cannot combine server-side tools and strict `structured_outputs` in a single turn.

---

## Step 3: Quantization, Temperature, Reasoning & Unified `p-queue` Concurrency

- **Quantization (`bf16` / `fp16` vs `fp8` vs `int8` / `int4`):**
  - `bf16` / `fp16`: Reference baseline; zero quantization logit drift.
  - `fp8`: Hopper/Ada sweet spot (~2× faster/cheaper than `bf16` with near-identical structured-output fidelity).
  - `int8` / `int4` (AWQ/GPTQ/GGUF): Compresses next-token logit gaps, increasing borderline flip rates and nested schema errors. Never ship `int4` without a 10-run `stabilize` comparison against `bf16`/`fp8`.
- **Temperature & Reasoning:**
  - Default to `callDefaults: { temperature: 0 }` and reasoning disabled/`"none"` for deterministic extraction, classification, and routing. Test `"low"` / `"medium"` reasoning as an isolated `--matrix` variant and size `maxOutputTokens` for `reasoning + JSON`.
- **Unified `p-queue` Concurrency & In-Flight Memory Governance (`aqven.config.ts`):**
  Every LLM call and `wrapEmbedderWithQueue` embedding call acquires a route slot (`provider|model`) from `LlmQueue` (`providers[providerId].models[modelId] -> providers[providerId] -> defaultLimit`):
  - **`strategy: "auto"` (AIMD + header awareness):** Starts at `initialCapacity`, scales up to `maxCapacity` every `increaseEvery` clean calls, backs off smoothly on congestion, and honors `Retry-After` / `x-ratelimit-*` headers proactively.
  - **`strategy: "max"` (window saturation):** Runs immediately at `maxCapacity` (with optional `ratePerMinute` sliding window), pauses the route until window reset on `429` *without* shrinking concurrency, and replays `429` requests head-of-line (`priority: 1`) up to `maxQuotaWaitMs`.
  - **`strategy: "fixed"`:** Strict constant concurrency (`capacity`) + optional `ratePerMinute`.
  - **`workflows: { maxInFlight }`:** Bounds how many item workflows stay active in host memory simultaneously across `definePipeline` campaigns and `stabilize` pools (auto-derived from summed provider capacities clamped to `16` when omitted):
  ```ts
  // aqven.config.ts
  import { defineAqvenConfig } from "@aqven/runtime";
  import { AiSdkEmbeddingAdapter } from "@voltagent/core";

  export default defineAqvenConfig({
    providers: {
      "deepinfra/fp8": {
        strategy: "auto",
        initialCapacity: 4,
        maxCapacity: 12,
        ratePerMinute: 240,
        models: { "deepseek/deepseek-v4.1-flash-1017": { strategy: "max", maxCapacity: 8 } },
      },
      "anthropic.messages": { strategy: "fixed", capacity: 4, ratePerMinute: 60 },
    },
    defaultLimit: { strategy: "auto", initialCapacity: 4, maxCapacity: 16 },
    workflows: { maxInFlight: 12 },
    resources: { embedder: new AiSdkEmbeddingAdapter(embeddingModel, { maxBatchSize: 128 }) },
  });
  ```

---

## Step 4: Embedding Models & Representation Separability (`resources.embedder`)

**Fundamental Law — Separability Precedes Threshold Tuning:** A similarity threshold $\tau$ cannot create separability; it only slices an existing score distribution. If an embedder maps unrelated concepts above real equivalents (`ROC-AUC < 0.85` or `meanPos <= meanNeg`), **no threshold edit (`0.75 -> 0.80 -> 0.85`), clustering mode swap (`connected` / `bounded` / `complete`), or compensatory punctuation-stripping hack will work** — you will only get a Precision–Recall seesaw.

### 1. Run a `< $0.001` 12-Pair Separability Micro-Benchmark Before Tuning Cutoffs
Whenever choosing `resources.embedder` in `aqven.config.ts` or diagnosing false merges / missed equivalents in `andMerge`, `probe.stability.fields`, or `metric.redundancy`:

1. **Sample 12 real boundary pairs from traces (24 unique strings):**
   - **6 Positive pairs (`P1..P6`):** true equivalents of varying surface length (concise 2-word head label vs 6-word parenthetically qualified variant, abbreviations, paraphrases).
   - **6 Hard-Negative pairs (`N1..N6`):** distinct entities sharing grammatical shape, part-of-speech pattern, or adjacent vocabulary ("false friends" that must *not* merge).
2. **Query live embedding catalogues & endpoints** (first-party SDKs or gateway `/api/v1/embeddings/models` + `/endpoints` for uptime, context length, dimensions, and pricing).
3. **Measure threshold-free separability across 3–5 candidate embedders:**
   - **`ROC-AUC`:** fraction of all $6 \times 6 = 36$ `(pos, neg)` pairs where $\text{cos}(P_i) > \text{cos}(N_j)$ (`1.0` = perfect; `0.5` = random; `< 0.5` = inverted!).
   - **`meanGap`:** $\text{mean}(P) - \text{mean}(N)$ and **`strictMargin`:** $\min(P) - \max(N)$.
4. **Gate:** Require **`ROC-AUC >= 0.85`** and a clear positive `meanGap` before selecting $\tau$ near $(\max(N), \min(P)]$. If the active embedder fails, present the benchmark table to the owner and upgrade `resources.embedder` instead of patching probe code.

### 2. Known Embedder Failure Modes to Audit
- **Asymmetric instruction-tuned decoder trap on bare entity labels:** LLM-backbone embedders trained for asymmetric `Instruct/Query -> Document` retrieval often cluster bare `2–5` word labels by **syntactic template and token length** (`ROC-AUC < 50%`). Always test symmetric bare-phrase `ROC-AUC` on your actual string shape.
- **Response index alignment:** Multi-backend gateways do not always return `data[]` sorted by `index`. Validate `data.length === input.length`, check unique indices `0..N-1`, and sort by `index` before aligning vectors.

---

## Step 5: Provider-Agnostic Asynchronous `BatchTransport` (`aqven.config.ts`)

AQVEN's `--batch` / `--batch-detach` pipeline engine has **zero provider lock-in**: any batch backend (OpenRouter `/api/v1/batches`, OpenAI Files + Batches, Anthropic Message Batches, Google Gemini / Vertex Batch, Together `/v1/batches`, DashScope, or `$0` `createMockBatchTransport`) plugs into `batch` in `aqven.config.ts` via the `BatchTransport` interface (`@aqven/runtime`):

1. **`BatchTransport` & `BatchTransportCapabilities`:**
   - Declare exact transport capabilities so `$0` `aqven pipeline validate <id> --batch` catches incompatibilities before submission: `structuredOutputs` (must be `true` for `defineInference` schemas), `embeddings`, modality delivery flags (`imageUrls`, `inlineBase64Images`, `fileUrls`, `inlineBase64Files`, `videoUrls`, `inlineVideo`, `audioUrls`, `inlineAudio`), and automatic wave-chunking ceilings (`maxRequestsPerBatch`, `maxBytesPerBatch`, `maxMediaItemsPerBatch`).
   - Use `createHttpBatchTransport({ id, baseUrl, apiKey, capabilities, supportsModel?, resolveBatchModelId?, buildProviderField? })` for standard `/v1/batches` REST APIs (guarantees streaming-safe field ordering before `requests[]`), or implement `BatchTransport` (`submitBatch`, `getBatchStatus`, `getBatchResults`, `cancelBatch?`) for custom provider SDKs. Return `offendingCustomId` on `getBatchStatus` validation/screening refusals so AQVEN quarantines only the poison-pill item to sync fallback and resubmits clean items automatically.
2. **Multimodal Blob Staging (`batch.stageMedia`) & `onUnsupportedMedia`:**
   - Many batch APIs reject huge inline base64 JSONL payloads or require public `https://` URLs (`imageUrls: true`, `inlineBase64Images: false`). Supply `stageMedia: async ({ bytes, mediaType, sha256, filename }) => presignedHttpsUrl` to upload `.aqven/blobs` assets (e.g. to presigned S3/R2/GCS with 24–48h TTL, deduplicated by `sha256` per wave) so large image/PDF campaigns never hit batch byte ceilings.
   - `onUnsupportedMedia`: `"fallback_sync"` *(default)* routes stages with unstageable/unsupported media through live `LlmQueue` automatically; `"error"` fails pre-flight and submission loudly.
3. **Route Mapping, Batch-to-Batch Failover & `onBatchFail` (`batch.routes` & `batch.onBatchFail`):**
   - Key overrides by `"provider|model"`, `"model"`, `"provider"`, or `"*"` -> `{ enabled?, transport?, batchModelId?, providerPin?, fallbackProviderPins? }` to pin healthy upstream batch providers, declare ordered **batch-to-batch failover pins** (`fallbackProviderPins`) if a primary upstream rejects batch intake with `0` completed requests (preserving `batchModelId` across failovers and distinguishing batch-wide configuration/schema errors from single-item poison pills), remap sync model IDs to batch slugs, or disable batching for specific routes (`enabled: false`).
   - `onBatchFail`: `"park"` *(default)* keeps failed waves parked in `waiting_batch` (`0` silent full-price sync calls) so you can switch providers via `aqven batch retry <id> --provider <slug>` or Studio's **`Retry…` Drawer**; `"fallback_sync"` falls back automatically onto live `LlmQueue`:

```ts
// aqven.config.ts (batch excerpt)
import { createHttpBatchTransport, defineAqvenConfig } from "@aqven/runtime";

const openrouterBatch = createHttpBatchTransport({
  id: "openrouter",
  baseUrl: "https://openrouter.ai/api/v1",
  apiKey: () => process.env.OPENROUTER_API_KEY,
  buildProviderField: (pin) => ({ only: [pin], allow_fallbacks: false, require_parameters: true }),
  capabilities: {
    structuredOutputs: true,
    embeddings: false,
    imageUrls: true,
    inlineBase64Images: false,
    fileUrls: true,
    inlineBase64Files: false,
    videoUrls: false,
    inlineVideo: false,
    audioUrls: false,
    inlineAudio: false,
    maxRequestsPerBatch: 5_000,
    maxBytesPerBatch: 150 * 1024 * 1024,
    maxMediaItemsPerBatch: 300,
  },
});

export default defineAqvenConfig({
  // ...providers, defaultLimit, workflows, resources
  batch: {
    transports: { openrouter: openrouterBatch },
    defaultTransport: "openrouter",
    stageMedia: async ({ bytes, mediaType, sha256 }) => uploadBlobToPresignedUrl(sha256, bytes, mediaType),
    onUnsupportedMedia: "fallback_sync", // or "error" for strict batch-only pre-flight
    onBatchFail: "park",                 // default: stay in batch mode ("fallback_sync" opts into live sync fallback)
    minBatchSize: 2,                     // default & floor 2: 1-request buckets bypass Batch API -> sync LlmQueue
    waveMaxItems: 256,
    maxConcurrentBatches: 8,
    routes: {
      "morph/fp8|deepseek/deepseek-v4.1-flash-1017": {
        transport: "openrouter",
        providerPin: "morph/fp8",
        fallbackProviderPins: ["sail-research/fp4", "ambient/fp4"],
      },
      "anthropic.messages": { enabled: false }, // keep route on live sync LlmQueue
    },
  },
});
```
