---
title: Agents, prompts & inferences
description: Declare provider-agnostic agents on any AI SDK LanguageModelV3 with heterogeneous fallback chains and server-side ProviderTools, compile-time checked prompts, and self-repairing multimodal inferences.
---

## The problem

Hardcoding vendor-specific SDK calls or opaque router strings scatters provider credentials, breaks type safety for provider settings, leaves runs vulnerable to single-provider outages or safety-filter blocks, and discards entire responses when one output field fails a cross-field rule.

AQVEN standardizes every agent around **100% provider-agnostic Vercel AI SDK `LanguageModelV3` instances**, **heterogeneous multi-provider fallback chains**, **AI SDK v6 server-side `ProviderTool`s**, compile-time checked prompts, and bounded schema repair.

---

## 1. Agents (`defineAgent`, `LanguageModelV3` & fallbacks)

Centralize your AI SDK provider clients in `agents/providers.ts`. `defineAgent(config: PlatformAgentConfig)` accepts **any** AI SDK `LanguageModelV3` instance (`@ai-sdk/anthropic`, `@ai-sdk/google`, `@ai-sdk/openai`, `@ai-sdk/amazon-bedrock`, `@openrouter/ai-sdk-provider`, or local OpenAI-compatible engines) as well as **heterogeneous fallback chains** across distinct providers:

```ts
// agents/providers.ts
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";

export const anthropic = createAnthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
export const google = createGoogleGenerativeAI({ apiKey: process.env.GOOGLE_GENERATIVE_AI_API_KEY });
export const openrouter = createOpenRouter({ apiKey: process.env.OPENROUTER_API_KEY });
```

```ts
// agents/index.ts
import { defineAgent } from "@aqven/patterns";
import { createDefaultInputSafetyGuardrails, createDefaultPIIGuardrails } from "@voltagent/core";
import { anthropic, google, openrouter } from "./providers";

export const extractorAgent = defineAgent({
  name: "catalog-extractor",
  // Heterogeneous fallback chain: primary -> direct cloud fallback -> cost-capped open-weights fallback
  model: [
    {
      model: google("gemini-2.5-flash"),
      maxRetries: 2,
    },
    {
      model: openrouter("qwen/qwen3-vl-30b-a3b-instruct", {
        provider: { only: ["deepinfra/fp8"], require_parameters: true },
      }),
      maxRetries: 2,
    },
    {
      model: anthropic("claude-sonnet-4-5"),
      maxRetries: 1,
    },
  ],
  instructions: "Extract grounded facts from the provided records. Return structured JSON only.",
  callDefaults: { temperature: 0 },
  attemptTimeoutMs: 120_000,
  retryPolicy: "standard",
  inputGuardrails: createDefaultInputSafetyGuardrails(),
  outputGuardrails: createDefaultPIIGuardrails(),
});

// Immutable clone overriding model or adding server-side AI SDK v6 ProviderTools
export const researchAgent = extractorAgent.with({
  name: "catalog-researcher",
  model: openrouter("google/gemini-2.5-pro"),
  tools: [openrouter.tools.webSearch({ maxResults: 5 })],
  maxSteps: 4,
});
```

### How AQVEN handles `LanguageModelV3`, fallbacks & `ProviderTool`s

- **Secret-free content hashing & `$0` mock interception:** `serializeModelSpec` extracts only public `provider`, `modelId`, and `settings` metadata for `probe_hash` and `definitions` snapshots—never reading `apiKey` or HTTP headers—and `aqven probe test` automatically swaps live `LanguageModelV3` instances for deterministic mock models (`$0`).
- **Immediate fallback on non-retryable upstream blocks:** When a primary model hits a deterministic block (`content_blocked`, `context_length_exceeded`, or `invalid_request`), AQVEN skips wasted same-model retries (`0` retries on the blocking model) and immediately triggers `llm_fallback` to the next entry in `model: [...]`.
- **AI SDK v6 `ProviderTool` normalization:** Server-executed provider tools (such as `openrouter.tools.webSearch({ maxResults: 5 })`, `{ type: "provider", id: "openrouter.web_search" }`) are automatically normalized and registered into VoltAgent's `providerTools` alongside standard VoltAgent `Tool`, `Toolkit`, `VercelTool`, or `mcp` sources.

Key `PlatformAgentConfig` fields:

| Field | Required | Notes |
|---|---|---|
| `name`, `model`, `instructions` | Yes | `model` accepts any AI SDK `LanguageModelV3` instance, a heterogeneous `PlatformModelFallbackEntry[]` array (with per-entry `model`, `maxRetries`, `enabled`, `providerOptions`), or a router ID string. |
| `tools`, `toolkits`, `mcp`, `subAgents` | No | Accepts AI SDK v6 `ProviderTool`s, VoltAgent `Tool` / `Toolkit`, `VercelTool`, `MCPConfiguration`, or declarative `DefinedAgent` subagents. |
| `providerOptions`, `callDefaults` | No | Deep-merged across `.with()`. Configure provider pins either directly on the `LanguageModelV3` settings or via `providerOptions`. |
| `attemptTimeoutMs` | No | Default `300_000` ms so stalled upstream connections fail cleanly instead of hanging. |
| `retryPolicy`, `maxRetries` | No | Platform-owned retries (`standard`, `aggressive`, `none`) journal every `llm_retry` and `llm_fallback` event. |
| `inputGuardrails`, `outputGuardrails` | No | Native `@voltagent/core` guardrails (PII, prompt injection, profanity, HTML sanitizer, length, custom). |

---

## 2. Compile-time checked prompts (`definePrompt`)

`definePrompt` uses VoltAgent's `ExtractVariableNames<Template>` so every `{{key}}` in your template is checked against `vars` at compile time:

```ts
import { definePrompt } from "@aqven/patterns";

export const auditPrompt = definePrompt({
  template: "Evaluate every clause in {{clauses}} against policy {{policyName}}.",
  vars: {
    policyName: (input: AuditInput) => input.policyName,
    clauses: (input: AuditInput) => input.clauses,
  },
});
```

> [!NOTE]
> The actual prompt sent to the model (and recorded in the trace journal) automatically appends input schema format, `promptedEnum` glossaries, and dynamic `allowedSets`. Always inspect the journaled prompt in Studio or `aqven step` rather than reading `prompt.ts` alone.

---

## 3. Declarative inferences (`defineInference`) — 3 variations

### Variation A: Minimal inline prompt

When your input keys match the template placeholders, you can use an inline prompt:

```ts
import { defineInference } from "@aqven/patterns";

export const classifySimple = defineInference({
  agent: extractorAgent,
  input: inputSchema,
  prompt: { template: "Classify all items in {{items}}." },
  output: outputSchema,
});
```

### Variation B: Dynamic `allowedSets`, custom `validate()` & schema repair

Inference-level **schema repair is ON by default** (`repair: { maxRounds: 2 }`; set `0` to disable). Both Zod errors and custom `validate({ output, input, allowed, valuesOf })` issues are grouped and fed back to the model in a targeted repair turn:

```ts
export const auditClauses = defineInference({
  agent: extractorAgent,
  input: auditInputSchema,
  prompt: auditPrompt,
  allowedSets: { clauseId: (input) => input.clauses.map((c) => c.id) },
  output: auditOutputSchema,
  repair: { maxRounds: 2 },
  validate: ({ output }) =>
    output.findings.flatMap((finding, idx) =>
      finding.tier === "high" && finding.rationale.length < 20
        ? [{ path: ["findings", idx, "rationale"], message: "High-risk findings require a detailed rationale (>= 20 chars)." }]
        : [],
    ),
});

// Clone an inference to benchmark another model on the exact same contract
export const auditClausesResearch = auditClauses.with({ agent: researchAgent });
```

`validate()` accepts flexible return shapes: `undefined`, `boolean`, `string`, `ValidateIssue`, `ValidateIssue[]`, or `{ valid | pass | ok, issues? }`.

### Variation C: Multimodal & interleaved media turns (`buildInterleavedMediaMessages`)

Use `messages: (input, renderedPrompt) => ModelMessage[]` with `buildInterleavedMediaMessages(renderedPrompt, items, options)` from `@aqven/patterns` to interleave per-item labels with typed `ImagePart` (`image/*`) or `FilePart` (PDF, audio, video) payloads—while keeping input schema format, `promptedEnum` glossaries, dynamic `allowedSets`, and automatic schema repair intact:

```ts
import { buildInterleavedMediaMessages, defineInference } from "@aqven/patterns";

export const inspectAssets = defineInference({
  agent: extractorAgent,
  input: assetBatchInputSchema,
  prompt: { template: "Classify every visual asset against catalog {{catalogName}}." },
  allowedSets: {
    assetId: (input) => input.assets.map((a) => a.id),
    categoryId: (input) => input.categories.map((c) => c.id),
  },
  output: assetBatchOutputSchema,
  messages: (input, renderedPrompt) =>
    buildInterleavedMediaMessages(renderedPrompt, input.assets, {
      label: (asset, idx) => `Asset #${idx + 1} (assetId="${asset.id}"):`,
      data: (asset) => asset.bytesOrUrl, // string | Uint8Array | ArrayBuffer | URL (or `src`)
      mediaType: (asset) => asset.mimeType, // "image/*" -> ImagePart; PDF/audio/video -> FilePart
      filename: (asset) => asset.filename,
      epilogue: "Return one decision per assetId.",
    }),
});
```

- **Custom multi-part items:** Pass `toParts: (item, index) => InterleavedMediaPart[]` when a single item combines multiple images, PDFs, or text snippets.
- **Content-addressed `.aqven/blobs` offload & Studio `<MediaValue>`:** Large base64/binary payloads in journaled `modelMessages`, step I/O, and run results are offloaded automatically to `.aqven/blobs` (`{ __media: { sha256, mediaType, sizeBytes, href } }`) and rendered in Studio's `LlmMessageTrace` via `<MediaValue>` (images, HTTP Range-streamed audio/video, PDFs) instead of raw base64 walls.
- **Outbound schema sanitization:** `defineInference` runs `sanitizeProviderJsonSchema` automatically so `mediaPath` / `mediaUrl` / `mediaBase64` / `contentText` / `withContent` annotations never break strict provider JSON Schema grammars.

## Under the hood

`defineAgent` and `defineInference` run on VoltAgent (`@voltagent/core`) `Agent` and Vercel AI SDK `LanguageModelV3` + `ModelMessage[]` turns. AQVEN resolves each candidate model's provider route key (`resolveProviderRouteKey`) automatically to enforce `LlmQueue` rate and concurrency lanes, record `modelObserved` / `providerObserved` / cost, and drive bounded schema repair.

## See also

- [Workflows & probes](/core/workflows-and-probes/)
- [Production LLM failure modes (`content_blocked` & fallbacks)](/core/llm-failure-modes/)
- [Extensibility & overrides](/core/extensibility/)
