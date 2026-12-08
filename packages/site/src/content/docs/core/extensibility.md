---
title: Extensibility & overrides
description: Customize or override any layer of AQVEN—plug in any AI SDK LanguageModelV3 or server-side ProviderTool, match images or geo-coordinates via customMatcher, and drop down to native VoltAgent APIs.
---

## The problem

Rigid AI frameworks work great on toy text examples and collapse the moment you need to mix direct cloud SDKs (`@ai-sdk/anthropic`, `@ai-sdk/google`, `@ai-sdk/amazon-bedrock`) with open-weights routers, attach server-side web search tools, match images or geospatial coordinates, or override one sub-workflow model for an A/B experiment.

AQVEN follows **library-first extensibility**: sensible defaults for the 80% case, clean overrides and generic escape hatches everywhere else.

## 1. Plug in any AI SDK `LanguageModelV3`, fallback chain, or `ProviderTool`

AQVEN never locks you into a proprietary model registry or single gateway. Any object implementing the Vercel AI SDK `LanguageModelV3` contract works natively in `defineAgent`, including heterogeneous multi-provider fallback lists and AI SDK v6 server-side `ProviderTool`s:

```ts
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { defineAgent } from "@aqven/patterns";

const anthropic = createAnthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const openrouter = createOpenRouter({ apiKey: process.env.OPENROUTER_API_KEY });

export const analystAgent = defineAgent({
  name: "policy-analyst",
  model: [
    { model: anthropic("claude-sonnet-4-5"), maxRetries: 2 },
    {
      model: openrouter("qwen/qwen3-235b-a22b-2507", {
        provider: { only: ["deepinfra/fp8"], require_parameters: true },
      }),
      maxRetries: 2,
    },
  ],
  tools: [openrouter.tools.webSearch({ maxResults: 5 })],
  maxSteps: 4,
  instructions: "Verify regulatory citations and output structured findings.",
});
```

AQVEN automatically extracts secret-free route metadata from `LanguageModelV3` instances for `probe_hash` versioning, maps each provider/model into its dedicated `LlmQueue` rate-limit lane, and intercepts live models during `$0` `aqven probe test` and `aqven pipeline test`.

## 2. Match ANY data type—including images, geo, vectors, or ASTs

`@aqven/matching` is generic over `FieldMatcher<TValue, TPrepared>`. Values do not have to be strings. Both `customMatcher` and `customExtractor` support an optional async batched `prepare(values, resources)` hook that `andMerge` and `stability` deduplicate and cache in a durable `<id>-prepare` step automatically.

### Example: Matching images with CLIP vectors or perceptual hashes

```ts
import { cosineSimilarity, customMatcher } from "@aqven/matching";

interface ImageRef {
  path: string,
  sha256: string,
}

export const imageVisualMatcher = customMatcher<ImageRef, Float32Array>({
  name: "image-clip-cosine",
  threshold: 0.9,
  nullish: "skip",
  // Runs once per unique image batch; persisted in a replayable checkpoint
  prepare: async (images) => computeClipImageEmbeddings(images),
  score: (_left, _right, { leftPrepared, rightPrepared }) =>
    cosineSimilarity(leftPrepared, rightPrepared),
});
```

Because `imageVisualMatcher` returns a standard branded `FieldMatcher`, it works identically across:
- `chain.andMerge({ fields: { photo: imageVisualMatcher } })`
- `defineProbe({ stability: { fields: { photo: imageVisualMatcher } } })`
- Run-vs-Golden semantic comparisons and **AQVEN Studio** inspection views.

The same contract works for geo-distance (Haversine), numeric tolerance windows, SQL AST structural equivalence, or audio fingerprints.

## 3. Override any declaration without copy-pasting

Every core declaration supports clean, non-mutating overrides:

| Surface | How to override |
|---|---|
| **Agent** | `baseAgent.with({ model, tools, temperature, providerOptions, inputGuardrails, attemptTimeoutMs })` |
| **Inference** | `baseInference.with({ agent, prompt, validate, repair, messages })` |
| **Sub-workflow deps** | `chain.andWorkflow(subWorkflow, { inferences: { classify: customInference } })` |
| **Pipeline stage gates** | `chain.andProbe(stageProbe, { id, adapt, when, onCheckFail: "suspend" \| "block" \| "continue" })` |
| **Workflow config** | Global `config` or per-probe `probes["probe.id"]` in `aqven.config.ts` |
| **CLI run overrides** | `--model <m>`, `--mode settle\|fail_fast\|auto`, `--on-check-fail block\|suspend\|continue`, `--retry standard\|aggressive\|none` |

## 4. Native VoltAgent escape hatches

Because AQVEN workflows and pipelines run on `@voltagent/core`, you can use any VoltAgent capability directly inside a probe:

- **Control-flow & HITL steps:** `chain.andThen` (with programmatic `await suspend(reason, payload)` and `resumeData`), `andTap`, `andMap`, `andWhen`, `andBranch`, `andAll`, `andRace`, `andGuardrail`.
- **Rich VoltAgent agents:** attach `tools` (including AI SDK v6 `ProviderTool`s, `VercelTool`, or `Toolkit`), `mcp`, `workspace`, `subAgents`, `inputGuardrails`, or `outputGuardrails` to `defineAgent`, or invoke a native VoltAgent `Workflow` via `chain.andWorkflow(nativeWorkflow)`.

## 5. Custom evaluation, clustering & lifecycle hooks

- **Custom `evaluate(ctx)`:** Pass an async function instead of `{ checks, metrics }` on `defineProbe` or `definePipeline` when you need custom artifacts or external verification logic.
- **Custom partition stability:** Provide a `CustomPartitionSpec` in `stability.partition` when grouping logic cannot be expressed as a single field key.
- **Custom embedder & hooks:** Supply any `Embedder` or `EmbeddingAdapterLike` (automatically wrapped in `LlmQueue` via `wrapEmbedderWithQueue`) in `aqven.config.ts` `resources.embedder`, and attach `hooks` (`runCompleted`, `matrixCompleted`, `goldenChanged`) for custom notifications or warehouse exports.

## See also

- [Agents, prompts & inferences](/core/agents-prompts-inferences/)
- [Composable matching & merging](/workflows/matching-and-merge/)
- [Assembling proven probes into end-to-end pipelines](/workflows/assembling-pipelines/)
- [Provider governance & aqven.config.ts](/tooling/config-and-queues/)
