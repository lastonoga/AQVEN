---
title: "Playbooks C & D: Multi-stage extraction, reconciliation & multimodal assembly"
description: Walk through the complete Slice -> Prove Each Probe -> Snap Together lifecycle—from noisy unstructured text and entity deduplication to multimodal image mapping united via chain.andWorkflow.
---

## When these playbooks fit

- Building verified entity/product/service catalogs from noisy web pages, logs, tickets, or multilingual customer reviews (**Playbook C**)
- Matching uploaded photos, receipts, or visual assets against a structured catalog (**Playbook D**)

## Act 1: Slice into sequential `Input -> Output` probes

Instead of one brittle mega-prompt, decompose the business process into three sequential probes:

1. **Probe 1 — Batched Extraction (`andForEach`):** Pack long documents/reviews with `chunkByBudget`, isolate failures with `containment: "collect"` + sequential second-chance retry, and verify `sourceCoverage` + `exactCoverCheck`.
2. **Probe 2 — Clean & Entity Reconciliation (`andMerge -> andDivergent -> andMerge -> andCriticLoop`):**
   - Pre-collapse obvious duplicates with `chain.andMerge` using `features({ stem: by(stemExtractor(), embeddingMatcher({ threshold: 0.92 })), numbers: by(numbersExtractor(), exactSetMatcher()) })`—calibrating the threshold so distinct numbered items never collide.
   - Run two diverse model families in `chain.andDivergent`, converge proposals via `andMerge`, and resolve residual edge cases in a bounded Track B `andCriticLoop`.
   - Prove against a human-approved Golden benchmark and `aqven stabilize` (tracking `pass@1`, `pass^m`, and clustering ARI).
3. **Probe 3 — Multimodal Visual Classification (`andAgent` + `messages`):**
   - Feed Probe 2's verified catalog IDs as dynamic `allowedSets` into a multimodal `defineInference({ messages })`.
   - Keep this workflow intentionally simple (**Level 1 single `andAgent` call**) once smoke and Golden accuracy hit target—never add complex patterns where a single call already wins.

## Act 2: Snap all proven probes together (`chain.andWorkflow`)

Once Probes 1, 2, and 3 each pass their Golden and Stability gates independently, unite `stage1Workflow`, `stage2Workflow`, and `stage3Workflow` in one composite `defineWorkflow` via `chain.andWorkflow`—preserving shared `LlmQueue` rate limits, durable step checkpoints, end-to-end ID conservation checks, and full Studio DAG visibility out of the box.

## See also

- [Assembling proven probes into end-to-end workflows](/workflows/assembling-pipelines/)
- [Composable matching & merging (`andMerge`)](/workflows/matching-and-merge/)
- [Extensibility & matching images](/core/extensibility/)
