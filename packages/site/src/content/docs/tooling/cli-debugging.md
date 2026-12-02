---
title: CLI trace triage & time-travel resume
description: Diagnose failed, stalled, or inconsistent runs in a single CLI command and resume multi-stage workflows from any historical step checkpoint without re-billing completed work.
---

## The problem

Guessing why a run failed wastes iterations, and re-running four heavy LLM stages just to test a fix in stage five wastes time and API credits.

## 1. One-command trace diagnostics

```bash
# Full diagnosis kit: checks, metrics, failed attempts (prompt/raw), notes, delta vs previous run
npm run aqven -- conclude <run-id>

# Full hierarchical step tree, durations, costs, observed providers, retryTrace & llm_fallback
npm run aqven -- run <run-id> --trace

# Inspect one step (or cyclic loop iteration #N) with input, output, and linked attempts in 1 call
npm run aqven -- step <run-id>:critic-loop#2 --input --output --attempts
```

## 2. Evidence-based failure classification

Always open the failing item's prompt/raw pair before editing code:

![AQVEN Studio Attempt #1 Trace — Rendered user prompt with auto-appended enum glossary and allowedSets alongside cost and token telemetry](/screenshots/crop-attempt-trace.webp)

| Symptom in `conclude` / `--trace` | Root cause | Fix |
|---|---|---|
| Raw output violates schema, repair exhausted | **Schema** | Tighten schema descriptions or prompt constraints |
| Valid JSON, semantically wrong on specific items | **Prompt** | Add one targeted rule backed by 1–2 generic examples |
| Item content missing from `modelMessages` | **Wiring** | Fix `definePrompt` vars or `prepareInput`—do not tune prompt |
| Many input items missing from attempts | **Coverage** | Check dataset selection, `--limit`, or `andForEach` items |
| `modelObserved !== requested` | **Routing** | Pin provider via project helper (e.g. `pinOpenRouter`) |
| Same item fails intermittently across runs | **Infra flake** | Tune `retryPolicy` / `LlmQueue` capacity, not the prompt |
| Output correct, Golden differs | **Stale Golden** | `aqven golden fork`, do not touch the probe |

## 3. Time-travel resume (`aqven resume`)

VoltAgent checkpoints every top-level workflow step. Resume from a specific historical step after fixing downstream logic—or recover a crashed run via DB lease:

```bash
# Replay from a specific top-level step without re-running upstream stages
npm run aqven -- resume <run-id> --step reduce

# Recover a crashed running/aborted execution
npm run aqven -- resume <run-id> --restart

# Mark a permanently dead execution as orphaned
npm run aqven -- run finalize <run-id> --orphaned --reason "host rebooted" --yes
```

## See also

- [Connecting coding agents (`aqven mcp`)](/tooling/coding-agents/)
- [CLI command reference](/reference/cli/)
