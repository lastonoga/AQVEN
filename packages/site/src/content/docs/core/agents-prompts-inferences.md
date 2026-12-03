---
title: Agents, prompts & inferences
description: Declare immutable agents with .with() cloning, compile-time checked prompts, declarative inferences with custom validators, bounded schema repair, and multimodal messages.
---

## The problem

Copy-pasting model calls across files makes swapping models, testing reasoning effort, adding safety guardrails, or sending multimodal payloads error-prone. Worse, when a structured output fails one cross-field rule, blind retries discard the response without telling the model what went wrong.

## 1. Agents (`defineAgent` & `.with()`)

`defineAgent(config: PlatformAgentConfig)` declares an immutable agent configuration. Use `.with(overrides)` to clone variants with deep-merged `providerOptions`, `callDefaults`, and `hooks`:

```ts
import { defineAgent } from "@aqven/patterns";
import { createDefaultInputSafetyGuardrails, createDefaultPIIGuardrails } from "@voltagent/core";

export const baseAgent = defineAgent({
  name: "triage-fast",
  model: "deepseek/deepseek-v4.1-flash-1017",
  instructions: "Classify each record accurately. Return structured JSON only.",
  callDefaults: { temperature: 0 },
  attemptTimeoutMs: 120_000,
  retryPolicy: "standard",
  inputGuardrails: createDefaultInputSafetyGuardrails(),
  outputGuardrails: createDefaultPIIGuardrails(),
});

// One-line clone overriding model or reasoning parameters
export const reasoningAgent = baseAgent.with({
  name: "triage-reasoning",
  model: "google/gemini-2.5-pro",
});
```

Key `PlatformAgentConfig` fields:

| Field | Required | Notes |
|---|---|---|
| `name`, `model`, `instructions` | Yes | `model` accepts any VoltAgent `AgentModelValue` (router ID string, `LanguageModel`, or fallback array). |
| `providerOptions`, `callDefaults` | No | Deep-merged across `.with()`. Use project helpers (e.g. `pinOpenRouter`) to pin providers. |
| `attemptTimeoutMs` | No | Default `300_000` ms so stalled upstream connections fail cleanly instead of hanging. |
| `retryPolicy`, `maxRetries` | No | Platform-owned retries (`standard`, `aggressive`, `none`) journal every `llm_retry` event. |
| `inputGuardrails`, `outputGuardrails` | No | Native `@voltagent/core` guardrails (PII, prompt injection, profanity, length, custom). |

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

> **Note:** The actual prompt sent to the model (and recorded in the trace journal) automatically appends input schema format, `promptedEnum` glossaries, and dynamic `allowedSets`. Always inspect the journaled prompt in Studio or `aqven step` rather than reading `prompt.ts` alone.

## 3. Declarative inferences (`defineInference`) — 3 variations

### Variation A: Minimal inline prompt

When your input keys match the template placeholders, you can use an inline prompt:

```ts
import { defineInference } from "@aqven/patterns";

export const classifySimple = defineInference({
  agent: baseAgent,
  input: inputSchema,
  prompt: { template: "Classify all items in {{items}}." },
  output: outputSchema,
});
```

### Variation B: Dynamic `allowedSets`, custom `validate()` & schema repair

Inference-level **schema repair is ON by default** (`repair: { maxRounds: 2 }`; set `0` to disable). Both Zod errors and custom `validate({ output, input, allowed, valuesOf })` issues are grouped and fed back to the model in a targeted repair turn:

```ts
export const auditClauses = defineInference({
  agent: baseAgent,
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

// Clone an inference to test another model on the exact same contract
export const auditClausesReasoning = auditClauses.with({ agent: reasoningAgent });
```

`validate()` accepts flexible return shapes: `undefined`, `boolean`, `string`, `ValidateIssue`, `ValidateIssue[]`, or `{ valid | pass | ok, issues? }`.

### Variation C: Multimodal & interleaved media turns (`buildInterleavedMediaMessages`)

Use `messages: (input, renderedPrompt) => ModelMessage[]` with `buildInterleavedMediaMessages(renderedPrompt, items, options)` from `@aqven/patterns` to interleave per-item labels with typed `ImagePart` (`image/*`) or `FilePart` (PDF, audio, video) payloads—while keeping input schema format, `promptedEnum` glossaries, dynamic `allowedSets`, and automatic schema repair intact:

```ts
import { buildInterleavedMediaMessages, defineInference } from "@aqven/patterns";

export const inspectAssets = defineInference({
  agent: visionAgent,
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

`defineAgent` and `defineInference` run on VoltAgent (`@voltagent/core`) `Agent` and Vercel AI SDK `ModelMessage[]` turns. AQVEN wraps model execution to enforce `LlmQueue` rate limits, record `modelObserved` / `providerObserved` / cost, and drive bounded schema repair.

## See also

- [Workflows & probes](/core/workflows-and-probes/)
- [Extensibility & overrides](/core/extensibility/)
