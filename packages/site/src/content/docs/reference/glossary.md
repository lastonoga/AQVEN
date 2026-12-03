---
title: Plain-English glossary
description: Clear, domain-agnostic definitions of every AQVEN term for engineers and AI agents jumping directly into any page.
---

## Core & evaluation terms

- **Probe (`defineProbe`):** A self-contained experimental unit combining a pure `DefinedWorkflow`, dataset adapter (`prepareInput`), evaluation `checks` & `metrics`, and optional `stability` / `golden` contracts.
- **Pure Workflow (`defineWorkflow`):** A typed, JSON-serializable DAG built on VoltAgent's `createWorkflowChain` that never reads files directly, making it replayable and composable via `chain.andWorkflow`.
- **`probe_hash`:** Content hash of all `.ts` files in a probe folder plus materialized agent configs. Any prompt, schema, model, or workflow edit automatically creates a new version without overwriting prior runs (`checks.json` sidecar edits keep `probe_hash` unchanged).
- **Inference (`defineInference`):** A declarative structured LLM call binding an agent, input schema, prompt (or multimodal `messages`), dynamic `allowedSets`, output schema, custom `validate()`, and bounded schema `repair`.
- **`promptedEnum`:** A Zod enum paired with descriptions that AQVEN automatically renders into every inference prompt as the single source of truth.
- **`allowedField` & `allowedSets`:** Dynamic per-request foreign-key constraint ensuring the model can only output IDs actually present in the current input.
- **Exact Cover (`withCompleteness` / `check.setCover({ mode: "bijection" })`):** Mathematical 1-to-1 invariant proving every input ID appears once and only once across output decisions—zero silent drops or duplicates.
- **Smoke Gate:** Safety guard requiring a completed smoke run on the exact same `probe_hash` and dataset before `--full` or `aqven stabilize` can run.
- **Golden Dataset & `golden fork`:** Human-approved evaluation benchmark compared semantically against probe runs. Never injected into inference prompts; updated only via immutable forks.
- **Recall (`matched / golden`):** Fraction of Golden reference items matched across all applicable field gates in a run.
- **Precision (`matched / (matched + runOnlyClusters)`):** Fraction of distinct run output clusters that match a Golden reference item—penalizing surplus or hallucinated extractions.
- **F1:** Harmonic mean $2 \cdot \text{Precision} \cdot \text{Recall} / (\text{Precision} + \text{Recall})$ balancing Golden coverage against precision.
- **Unlinked extra (`unlinkedRunOnly`):** A run-only output cluster not linked as the nearest candidate to any missing Golden reference item ($\text{runOnlyClusters} - \text{runOnlyLinked}$), distinguishing true extra/hallucinated items from `runOnlyLinked` near-misses that failed a specific field gate.
- **Confusion matrix (`confusionMatrices`):** Automatic Golden-label vs. predicted-label contingency table computed for categorical `exact` fields (`2..20` distinct labels) in a Golden report, pinpointing systematic class-pair misclassifications.
- **Stability Matrix (`aqven stabilize`):** `N` identical full runs of one `probe_hash` + dataset measuring infra health, structural consistency (`pass@1`, `pass^m`, strict `stable + flaky + never == total` accounting), and semantic field/partition agreement (**ARI** / pairwise **F1**).
- **`pass@1` vs. `pass^m`:** Average single-run presence rate (`pass@1`) vs. the fraction of entities stable across **all** `m` runs (`pass^m`). The gap `pass@1 - pass^m` quantifies between-run flakiness.
- **Intra-run split (`intraRunSplits`):** Within-run duplication where a single run emits two or more items that align to the same entity cluster—tracked separately from between-run flakiness so duplicate extraction bugs are never confused with cross-run variance.
- **Escape Hatch:** First-class extension hooks (`customMatcher`, `customExtractor`, `.with()`, `messages()`, custom `pass`/`fail`/`skip` checks, and native VoltAgent steps/guardrails/tools) so the library never locks you in.
