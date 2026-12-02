---
title: Mental model & complexity ladder
description: How to decompose a business process into sequential probes, start with a single LLM call, escalate architecture only on evidence, and split work between humans and AI agents.
---

## In short

Never build a complex multi-agent workflow before proving a single constrained LLM call cannot solve the task. Slice your business process into typed steps, prove Step `N` against real data before starting Step `N+1`, and escalate patterns only when trace metrics reveal a structural ceiling.

## 1. Decompose the business process

A reliable AI workflow puts deterministic code around small, sharply defined neural steps:

- **Keep in TypeScript:** arithmetic, totals, ID lookups, payload joins, filtering by exact rules, formatting, and schema assembly.
- **Give to an LLM Probe:** classification, unstructured extraction, ambiguity resolution, policy interpretation, or semantic synthesis.

Work **strictly sequentially**: do not design Step `N+1` until Step `N`'s probe passes its checks, Golden benchmark, and stability threshold. Step `N`'s real output reveals edge cases that change how Step `N+1` should be designed—and frozen Step `N` results double as fast local input datasets for Step `N+1`.

## 2. The Complexity Ladder: start small

Jump straight to a reflection loop or multi-model ensemble and you multiply latency, cost, and debugging surface area before knowing whether a clearer enum description would have fixed the bug.

| Stage | Primitive | When to use it | Typical cost multiplier |
|---|---|---|---|
| **Level 1: Single call** | `chain.andAgent` + `promptedEnum` + `allowedField` + `withCompleteness` | Default starting point for every probe. Solves ~80% of tasks. | `1x` |
| **Level 2: Batched Map-Reduce** | `chunkByBudget` + `chain.andForEach` | Context saturation ("lost in the middle") or large input collections cause recall drops or timeouts. | `1x–1.3x` (parallelized) |
| **Level 3: Algorithmic & Vector Merge** | `@aqven/matching` + `chain.andMerge` | Cross-batch duplicates or paraphrased items need deterministic/vector reconciliation before LLM reasoning. | Embeddings only (pennies) |
| **Level 4: Multi-Model & Reflexive** | `chain.andCriticLoop`, `chain.andDivergent` | Single-prompt iterations plateau due to conflicting rules or single-model blind spots on the hardest 5–10% of cases. | `2x–4x` |

## 3. Change one variable per iteration

Every experiment follows one disciplined loop:

1. Run `aqven conclude <run-id>` and inspect the actual failing prompt/raw pair.
2. Classify the failure by evidence (*wiring, schema, prompt, coverage, routing,* or *infra flake*).
3. Record **one hypothesis and one variable** with `aqven note --run <id> "..."`.
4. Edit that single variable, run free checks (`probe validate` + `probe test`), run `--smoke`, and read the automatic metric delta.

## 4. Human + AI agent division of labor

| Responsibility | Owner | Why |
|---|---|---|
| Write/edit probe files, run `validate`, `probe test`, `--smoke` | **AI Agent** | Fast, mechanical, zero human drudgery. |
| Triage traces (`conclude`, `run --trace`, `aqven mcp`) | **AI Agent** | Reads structured JSON and pinpoints root causes in seconds. |
| Draft candidate Golden verdicts (`keep / drop / fix`) | **AI Agent** | Prepares full context + rationale per item. |
| Define domain truth & adjudicate ambiguous verdicts | **Human** | Business semantics belong to the owner, never guesswork. |
| Approve Golden sets & unlock `--full` / `stabilize` runs | **Human** | Prevents silent benchmark drift and unapproved API spend. |

## See also

- [Quickstart](/start/quickstart/)
- [Universal LLM failure modes](/core/llm-failure-modes/)
- [Escalating workflow patterns](/workflows/)
