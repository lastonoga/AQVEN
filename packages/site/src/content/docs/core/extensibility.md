---
title: Extensibility & overrides
description: Customize or override any layer of AQVEN—clone agents and inferences, match any data type including images or geo-coordinates via customMatcher, and drop down to native VoltAgent APIs.
---

## The problem

Rigid AI frameworks work great on toy text examples and collapse the moment you need to match images, compare geospatial coordinates, plug in custom tools or memory, or override one sub-workflow model for an experiment.

AQVEN follows **library-first extensibility**: sensible defaults for the 80% case, clean overrides and generic escape hatches everywhere else.

## 1. Match ANY data type—including images, geo, vectors, or ASTs

`@aqven/matching` is generic over `FieldMatcher<TValue, TPrepared>`. Values do not have to be strings. Both `customMatcher` and `customExtractor` support an optional async batched `prepare(values, resources)` hook that `andMerge` and `stability` deduplicate and cache in a durable `<id>-prepare` step automatically.

### Example: Matching images with CLIP vectors or perceptual hashes

```ts
import { cosineSimilarity, customMatcher } from "@aqven/matching";

interface ImageRef {
  path: string;
  sha256: string;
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

## 2. Override any declaration without copy-pasting

Every core declaration supports clean, non-mutating overrides:

| Surface | How to override |
|---|---|
| **Agent** | `baseAgent.with({ model, temperature, providerOptions, inputGuardrails, attemptTimeoutMs })` |
| **Inference** | `baseInference.with({ agent, prompt, validate, repair, messages })` |
| **Sub-workflow deps** | `chain.andWorkflow(subWorkflow, { inferences: { classify: customInference } })` |
| **Workflow config** | Global `config` or per-probe `probes["probe.id"]` in `aqven.config.ts` |
| **CLI run overrides** | `--model <m>`, `--concurrency max\|safe\|sequential\|manual:N`, `--retry standard\|aggressive\|none` |

## 3. Native VoltAgent escape hatches

Because AQVEN workflows run on `@voltagent/core`, you can use any VoltAgent capability directly inside a probe:

- **Control-flow steps:** `chain.andThen`, `andTap`, `andMap`, `andWhen`, `andBranch`, `andAll`, `andRace`, `andGuardrail`.
- **Rich VoltAgent agents:** attach `tools`, `memory`, `subagents`, `inputGuardrails`, or `outputGuardrails` to `defineAgent`, or invoke a native VoltAgent `Workflow` via `chain.andWorkflow(nativeWorkflow)`.

## 4. Custom evaluation, clustering & lifecycle hooks

- **Custom `evaluate(ctx)`:** Pass an async function instead of `{ checks, metrics }` when you need custom artifacts or external verification logic.
- **Custom partition stability:** Provide a `CustomPartitionSpec` in `stability.partition` when grouping logic cannot be expressed as a single field key.
- **Custom embedder & hooks:** Supply any `Embedder` or `EmbeddingAdapterLike` (text or multimodal) in `aqven.config.ts` `resources.embedder` (or per-probe `stability.embedder`), and attach `hooks` (`runCompleted`, `matrixCompleted`, `goldenChanged`) for custom notifications or warehouse exports.

## See also

- [Composable matching & merging](/workflows/matching-and-merge/)
- [Platform architecture](/start/architecture/)
- [Provider governance & aqven.config.ts](/tooling/config-and-queues/)
