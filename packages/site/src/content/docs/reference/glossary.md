---
title: Plain-English glossary
description: Clear, domain-agnostic definitions of every AQVEN term for engineers and AI agents jumping directly into any page.
---

- **Probe (`defineProbe`):** A self-contained experimental unit combining a pure `DefinedWorkflow`, dataset adapter (`prepareInput`), evaluation `checks` & `metrics`, and optional `stability` / `golden` contracts.
- **Pure Workflow (`defineWorkflow`):** A typed, JSON-serializable DAG built on VoltAgent's `createWorkflowChain` that never reads files directly, making it replayable and composable via `chain.andWorkflow`.
- **`probe_hash`:** Content hash of all `.ts` files in a probe folder. Any prompt, schema, or workflow edit automatically creates a new version without overwriting prior runs.
- **Inference (`defineInference`):** A declarative structured LLM call binding an agent, input schema, prompt (or multimodal `messages`), dynamic `allowedSets`, output schema, custom `validate()`, and bounded schema `repair`.
- **`promptedEnum`:** A Zod enum paired with descriptions that AQVEN automatically renders into every inference prompt as the single source of truth.
- **`allowedField` & `allowedSets`:** Dynamic per-request foreign-key constraint ensuring the model can only output IDs actually present in the current input.
- **Exact Cover (`withCompleteness` / `exactCoverCheck`):** Mathematical 1-to-1 invariant proving every input ID appears once and only once across output decisions—zero silent drops or duplicates.
- **Smoke Gate:** Safety guard requiring a completed smoke run on the exact same `probe_hash` and dataset before `--full` or `aqven stabilize` can run.
- **Golden Dataset & `golden fork`:** Human-approved evaluation benchmark compared semantically against probe runs. Never injected into inference prompts; updated only via immutable forks.
- **Stability Matrix (`aqven stabilize`):** `N` identical full runs of one `probe_hash` + dataset measuring infra health, structural consistency (`pass@1`, `pass^m`, flaky items), and semantic field/partition agreement (**ARI** / pairwise **F1**).
- **`pass@1` vs. `pass^m`:** Average single-run success/presence rate (`pass@1`) vs. the fraction of items stable across **all** `m` runs (`pass^m`). The gap `pass@1 - pass^m` quantifies model flakiness.
- **Escape Hatch:** First-class extension hooks (`customMatcher`, `customExtractor`, `.with()`, `messages()`, custom `evaluate`, and native VoltAgent steps/guardrails/tools) so the library never locks you in.
