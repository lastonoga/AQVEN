---
title: Escalating workflow complexity
description: A quantitative decision framework for decomposing LLM workflows, respecting Lusser's Law of compounding errors, and escalating from a single call to batching, merging, critic loops, or divergent ensembles only when evidence pays for the extra calls.
---

## Start at Level 1: complexity must earn its keep

Splitting a task into more nodes, parallel branches, or critic loops **never buys reliability automatically**—every added call costs latency, tokens, and new failure surfaces. Most tasks (~80%) finish cleanly as **one constrained `andAgent` call** surrounded by deterministic TypeScript (`remeda`) preparation and validation.

Every multi-call construct below is a **hypothesis about your task** that must beat the simpler baseline (and an **equal-budget control**, such as $k$ simple calls) on your Golden benchmark and Stability Matrix.

---

## 1. When to split a task into multiple steps (and when NOT to)

By **Lusser's Law** ($R_{\text{total}} = p^n$), sequential unverified steps compound errors rapidly: at `95%` per-step reliability, 5 steps drop to **`77%`** end-to-end, and 10 steps drop to **`59%`**.

| Task characteristic | Decision | Why |
|---|---|---|
| **Uncertainty type changes** (e.g., grounded extraction -> closed-set classification -> open-ended synthesis) | **Split at the boundary** | Mixing distinct cognitive tasks in one mega-prompt degrades all of them. |
| **A deterministic gate can verify the intermediate artifact** (schema, `exactCover`, code/SQL check) | **Split + gate between steps** | Catches bad outputs before errors compound downstream; `>50%` cheaper to retry one sub-step than a monolith. |
| **Error cost or model tier changes** (fast cheap model for bulk extraction -> reasoning model on flagged items) | **Split + route** | Concentrates budget and human checkpoints on high-stakes decisions. |
| **Subtasks are homogeneous, short, and benefit from shared holistic context** | **Do NOT split** | Over-decomposition loses cross-item context and multiplies latency. |
| **Chain already exceeds `5–7` sequential LLM steps without hard gates** | **STOP adding steps** | Merge adjacent compatible steps and invest in per-step validation/recovery instead. |

---

## 2. Symptom-to-pattern escalation ladder

| Level & Pattern | Escalate ONLY when traces/metrics show… | Payoff rules & empirical bounds |
|---|---|---|
| **L1: Single Call** (`andAgent`) | **Default baseline for every probe.** | Place `rationale/evidence` before `label`, enforce `allowedField` + `withCompleteness`, lock `temperature: 0`. |
| **L2: Batching / Map** (`[andForEach](/workflows/batching/)`) | `input_scaling` payload hits context rot, drops tail items, or exceeds `maxOutputTokens`. | Keep batch size **`b ≈ 4–16`** for simple extraction/triage and **`b < 8`** for reasoning-heavy items; accuracy drops sharply past these bounds on long items. |
| **L3: Semantic Merge** (`[andMerge](/workflows/matching-and-merge/)`) | Parallel batches (L2) or divergent writers (L4) emit duplicate/paraphrased entities. | Combine `identifierStemExtractor -> embeddingMatcher` with `identifiersExtractor -> exactSetMatcher` (AND-veto prevents merging `"Building 1"` with `"Building 2"`). |
| **L4a: Writer–Critic Loop** (`[andCriticLoop](/workflows/critic-loop/)`) | Nuanced rubric violations persist after tightening `promptedEnum` and `validate()`, **AND** you have an external check or asymmetric critic. | **Never run intrinsic self-critique with the same model + same context and no external rubric** (degrades accuracy — Huang et al., ICLR 2024). Use strictly **2 roles (`writer` + `critic`)**, require span/item error localization, and cap at **`2–3` iterations** (>80% of gain happens in rounds 1–2; stop early on repeat-critique stagnation). |
| **L4b: Divergent Ensemble** (`[andDivergent](/workflows/divergent/)`) | A single model family exhibits uncorrelated recall blind spots on hard cases, or closed-form answers suffer variance. | Diversity rank: **different model families / distinct prompt angles `>>` temperature sampling on one prompt** (DIPPER, NeurIPS 2024). Divergent voting reduces *variance*, never systematic prompt *bias*; keep `N = 2–5` writers and reconcile via `andMerge`. |
| **Pipeline Assembly** (`[andWorkflow](/workflows/assembling-pipelines/)`) | Each individual stage probe has already passed its Golden & `pass^m` stability gates. | Chain proven `probe.workflow` modules directly on VoltAgent with durable checkpoints (`aqven resume`). |

---

## Under the hood

All AQVEN workflow patterns compile directly onto VoltAgent's `createWorkflowChain`, persisting hierarchical `steps` rows (`parentStepRowId`, `parentStepId`, loop `iteration`), durable step checkpoints for zero-recomputation `aqven resume`, and interactive DAG views in **AQVEN Studio**.
