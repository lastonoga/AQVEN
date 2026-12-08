---
title: CLI trace triage, pipeline retry & time-travel resume
description: Diagnose failed, blocked, or suspended runs in a single CLI command and recover single probes or multi-stage pipeline campaigns in place from durable checkpoints—even across code fixes with --force-danger.
---

## The problem

Guessing why an LLM call failed wastes iterations, and re-running four heavy extraction stages across 200 items just to verify a fix in stage five wastes hours and API credits.

## 1. One-command trace diagnostics

```bash
# Full diagnosis kit: checks, metrics, failed attempts (prompt/raw), notes, delta vs previous run
npm run aqven -- conclude <run-id>

# Full hierarchical step tree, durations, costs, observed providers, retryTrace & llm_fallback
npm run aqven -- run <run-id> --trace

# Inspect one step (or cyclic loop iteration #N) with input, output, and linked attempts in 1 call
npm run aqven -- step <run-id>:critic-loop#2 --input --output --attempts
```

When you inspect a resumed or retried run in **AQVEN Studio** (`/runs/:id` → **StepsTab**), the collapsible hierarchical step tree automatically groups historical execution attempts on the same step node behind a **`↺ N older runs`** toggle—keeping the latest active execution tree clean while preserving full forensic history one click away.

## 2. Evidence-based failure classification

Always open the failing item's prompt/raw pair before editing code:

![AQVEN Studio Attempt #1 Trace — Rendered user prompt with auto-appended enum glossary and allowedSets alongside cost and token telemetry](/screenshots/crop-attempt-trace.webp)

| Symptom in `conclude` / `--trace` | Root cause | Fix |
|---|---|---|
| Raw output violates schema, repair exhausted | **Schema** | Tighten schema descriptions or flatten nested structures |
| Valid JSON, semantically wrong on specific items | **Prompt** | Add one targeted rule backed by 1–2 generic examples |
| Item content missing from `modelMessages` | **Wiring** | Fix `definePrompt` vars or `prepareInput`—do not tune prompt |
| `[content_blocked]` (`PROHIBITED_CONTENT` / `IMAGE_SAFETY`) | **Moderation filter** | Configure heterogeneous VLM fallback array on `defineAgent` + 1-item batching |
| `modelObserved !== requested` | **Routing** | Pin exact upstream & precision on your AI SDK `LanguageModelV3` settings |
| Same item fails intermittently (`520–530`, `429`, stream drop) | **Infra flake** | Tune `LlmQueue` strategy in `aqven.config.ts` and run `aqven pipeline retry` |
| Output correct, Golden differs | **Stale Golden** | `aqven golden fork`, do not touch the probe |

## 3. Time-travel probe resume (`aqven resume`)

VoltAgent checkpoints every top-level workflow step. Resume from a specific historical step without re-billing earlier stages, resolve a suspended HITL run, or recover after fixing downstream code:

```bash
# Replay from a specific top-level step without re-running upstream stages
npm run aqven -- resume <run-id> --step reduce

# Resume across an intentional downstream code/prompt fix (probe_hash changed, upstream checkpoint compatible)
npm run aqven -- resume <run-id> --step reduce --force-danger

# Resolve a suspended Human-in-the-Loop run from the terminal
npm run aqven -- resume <run-id> --action continue

# Recover a crashed running execution after confirming its OS process exited
npm run aqven -- resume <run-id> --restart

# Mark a permanently dead execution as orphaned
npm run aqven -- run finalize <run-id> --orphaned --reason "host rebooted" --yes
```

## 4. Surgical in-place pipeline recovery (`aqven pipeline retry`)

For multi-item `definePipeline` campaigns, `aqven pipeline retry` recovers failed, blocked, or aborted items **in place** inside the existing `pipeline_run`—reusing completed upstream stages and completed sibling branches inside `chain.andAll`:

```bash
# Retry all failed/blocked/aborted items in a campaign from their failed stage
npm run aqven -- pipeline retry <pipeline-run-id>

# Re-run a specific stage (and downstream dependents) for selected items after fixing stage code
npm run aqven -- pipeline retry <pipeline-run-id> \
  --stage risk-audit \
  --items vendor-04,vendor-19 \
  --force-danger
```

> [!WARNING]
> **When to pass `--force-danger`:** AQVEN compares the stored `probe_hash` / `pipeline_hash` against your live code before rehydrating checkpoints so incompatible schema edits never corrupt state silently. Pass `--force-danger` (or confirm the hash-diff warning in Studio's **Pipeline Retry Drawer**) only when the output schemas of *already-completed upstream checkpoints* remain compatible with your downstream edit.

## See also

- [Assembling proven probes into end-to-end pipelines](/workflows/assembling-pipelines/)
- [Human-in-the-Loop (HITL) checkpoints](/workflows/human-in-the-loop/)
- [Connecting coding agents (`aqven mcp`)](/tooling/coding-agents/)
- [CLI command reference](/reference/cli/)
