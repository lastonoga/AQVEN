---
title: "Playbook B: Policy auditing, compliance & code review"
description: Audit long contracts, regulatory policies, or pull requests using batched extraction (andForEach) followed by a bounded Track B Critic Loop (andCriticLoop) to eliminate false positives.
---

## When this playbook fits

- Contract clause risk review and regulatory compliance checks
- Pull-request, infrastructure config, or SQL security auditing
- Technical specification verification against a rulebook

## Architecture: Level 2 Batching -> Level 4 Track B Critic Loop

Auditing tasks fail in two predictable ways:
1. **Recall collapse** when a 60-page contract or 40-file PR is crammed into one prompt.
2. **False-positive fatigue** when a single prompt tries to juggle 20 nuanced policy exceptions at once.

### Step 1 — Partition deterministically (`andForEach`)
Split clauses or files with `chunkByBudget(items, { maxChars: 16_000 })` and process chunks in parallel with `containment: "collect"` + `exactCoverCheck` so every clause/file ID is accounted for.

### Step 2 — Add a bounded Track B `andCriticLoop`
Pass the batched findings as `initialOutput` into `chain.andCriticLoop`:
- The **Critic** uses independent reviewer instructions focused strictly on checking whether each high-severity finding is truly backed by the clause text and not exempted by a known policy exception.
- Set `maxIterations: 3`, `stopOnRepeat: { critic: (r) => r.issues }`, and `onStopped: "salvage"`.
- Record `critic-loop` outcome and iteration count in `evaluate.metrics`.

### Step 3 — Inspect & calibrate
Use `aqven step <run-id>:audit-critic#1` and `#2` (or Studio's nested `StepsTab`) to verify that the Critic removes real false positives without silently dropping genuine risks.

## See also

- [Parallel batching (`andForEach`)](/workflows/batching/)
- [Bounded Writer–Critic loops (`andCriticLoop`)](/workflows/critic-loop/)
