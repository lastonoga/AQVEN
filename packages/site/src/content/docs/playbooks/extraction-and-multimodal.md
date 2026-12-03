---
title: "Playbooks C & D: Multi-stage extraction, reconciliation & multimodal assembly"
description: Walk through the complete Slice -> Prove Each Probe -> Snap Together lifecycle—from noisy unstructured text and sharded entity deduplication to schema-driven multimodal asset classification united via chain.andWorkflow.
---

## When these playbooks fit

- Building verified entity/product/service catalogs from noisy web pages, logs, tickets, or multilingual customer feedback (**Playbook C**)
- Classifying and linking uploaded photos, PDFs, audio/video clips, or scanned documents against a verified catalog (**Playbook D**)

## Act 1: Slice into sequential `Input -> Output` probes

Instead of one brittle mega-prompt, decompose the business process into three sequential probes:

1. **Probe 1 — Batched Extraction (`andForEach`):**
   - Pack long documents with `chunkByBudget`, isolate failures with `containment: "collect"`, and gate output integrity with `check.coverage()` + `check.setCover({ mode: "subset" })` over cited source IDs (plus `validateScheduleSlots` if extracting operating hours).
2. **Probe 2 — Sharded Entity Reconciliation (`andMerge -> andForEach / andDivergent -> resolveMergeGraph`):**
   - Pre-cluster candidates with `chain.andMerge` using `aliasField` + `identifierSafeEmbeddingMatcher({ threshold: 0.92 })` so numbered or Roman-numeral siblings never falsely collide.
   - For large catalogs, pack connected components into bounded context shards with `packMergeShards`, validate LLM `keep | merge | drop` decisions via `validateMergeGraph` (triggering automatic schema repair on cycles or invalid targets), resolve transitive chains with `resolveMergeGraph`, and reconcile cross-shard boundary clusters selected by `selectCrossShardGroups`.
   - Prove against a human-approved Golden benchmark (`Recall`, `Precision`, `F1`, `runOnlyLinked` vs. `unlinkedRunOnly`) and `aqven stabilize` (`pass@1`, `pass^m`, `intraRunSplits`, and partition `ARI`).
3. **Probe 3 — Schema-Driven Multimodal Classification (`andAgent` + `buildInterleavedMediaMessages`):**
   - Annotate input/output schemas with `mediaPath`, `mediaUrl`, `mediaBase64`, `contentText`, or `withContent` from `@aqven/patterns`. Outbound provider schemas are automatically cleaned via `sanitizeProviderJsonSchema`, large base64/binary payloads offload to content-addressed `.aqven/blobs`, and **AQVEN Studio** renders `<MediaValue>` previews (images, HTTP Range-streamed audio/video, PDFs, Markdown/code) across Run traces, Golden diffs, and Stability heatmaps.
   - Assemble multimodal turns cleanly with `buildInterleavedMediaMessages(renderedPrompt, items, options)` and feed Probe 2's verified catalog IDs as dynamic `allowedSets`.
   - Keep this workflow intentionally simple (**Level 1 single `andAgent` call**) once smoke and Golden accuracy hit target—never add complex patterns where a single call already wins.

## Act 2: Snap all proven probes together (`chain.andWorkflow`)

Once Probes 1, 2, and 3 each pass their Checks, Golden, and Stability gates independently, unite `stage1Workflow`, `stage2Workflow`, and `stage3Workflow` in one composite `defineWorkflow` via `chain.andWorkflow`—preserving shared `LlmQueue` rate limits, durable step checkpoints, end-to-end relational `check.*` invariants, and full Studio DAG visibility out of the box.

## See also

- [Schema-first contracts (Multimodal schemas)](/core/schemas/)
- [Agents, prompts & inferences (`buildInterleavedMediaMessages`)](/core/agents-prompts-inferences/)
- [Composable matching & merging (`andMerge` & merge graphs)](/workflows/matching-and-merge/)
- [Checks & metrics](/evaluate/checks-and-metrics/)
- [Assembling proven probes into end-to-end workflows](/workflows/assembling-pipelines/)
