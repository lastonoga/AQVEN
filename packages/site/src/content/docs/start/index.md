---
title: Welcome to AQVEN
description: Let your AI coding agent build and tune multi-step TypeScript workflows from rough draft to 98% stability, verify visually on localhost in Studio, and run self-healing Batch API pipelines for 50–70% less.
---

## Why AI workflows stall between demo and production

A first AI script looks impressive on three clean files, then stalls around 75–85% accuracy on messy real customer data:

- At 80% accuracy, someone on your team still has to re-check 100% of the output by hand.
- Manual prompt edits fix one edge case while silently breaking three records that worked an hour ago.
- Left completely unguided, AI coding agents drown in raw JSON logs, tune settings in circles, or hardcode test strings to fake a high score.
- Separate Python or YAML evaluation scripts force you to rewrite everything for TypeScript production, losing your checks, checkpoints, and cost controls.
- High-volume runs hit live rate limits, lose paid progress when a worker crashes mid-run, and pay full `1x` token rates on background workloads.

## Built for two users at once: your AI agent and you

**AQVEN** is a TypeScript workflow harness, self-healing local orchestrator, and Visual Studio UI built on top of **VoltAgent** and the **Vercel AI SDK**. It handles **every modality your chosen model supports**—text, documents, images, audio, video, and structured JSON—and connects out of the box to **any AI coding agent** (`OpenCode`, `Claude Code`, `Cursor`, `Codex`, or any MCP and CLI agent).

```mermaid
flowchart LR
    A["1. Slice & Guard<br/>Coding agent splits work<br/>into typed Probes"] --> B["2. Tune & Verify<br/>$0 saved re-checks, 10x stability<br/>& 30s Visual Studio review"]
    B --> C["3. Scale & Self-Heal<br/>Checkpointed Pipelines &<br/>50-70% cheaper Batch APIs"]
```

## Two core building blocks

1. **Probe (`defineProbe` — a small, verifiable AI step):** Every LLM call starts as one pure `Input -> Output` TypeScript module paired with compile-time prompt checks, strict ID conservation (`allowedField`, `withCompleteness`), `$0.00` saved-output re-scoring (`aqven evaluate recompute`), immutable **Golden Datasets**, and **10-run Stability Matrices**. Your coding agent grinds through single-variable experiments under anti-cheat rules, escalating to chunking (`andForEach`), semantic deduplication (`andMerge`), 2-step critic loops (`andCriticLoop`), or multi-model divergence (`andDivergent`) *only* when metrics prove a single call hit a ceiling.
2. **Pipeline (`definePipeline` — a self-healing multi-stage workflow):** Snap proven probes directly into a production pipeline with zero rewrite. The local control plane (`aqven controller`) runs isolated worker pods with `< 50ms` crash detection and in-place SQLite stage checkpoint recovery, pauses only the rare ~2% borderline items for zero-token human review in Studio, exports verified `JSON + media` ZIP bundles, and routes high-volume waves through official 24-hour provider **Batch APIs** (`--batch-detach`) to cut total inference spend by **50–70%**.

## How humans and coding agents split the work

- **Your AI coding agent** handles ~85% of the iteration grind: running `$0.00` offline validations, reading compact 3-call failure diffs via `aqven mcp`, testing one variable per run without hardcoding domain words, and benchmarking candidate models in seconds when an active model hits a representation ceiling.
- **You** keep engineering judgment: reviewing visual field diffs and inline media in **AQVEN Studio** (`127.0.0.1:4174`), steering model/architecture choices in 30 seconds, approving Sync versus Batch API spend gates, and resolving rare paused edge cases.

## Where to go next

- [2-Minute Quickstart](/start/quickstart/) — Scaffold a workspace, connect your coding agent, and inspect your first live smoke run in Studio.
- [Platform architecture](/start/architecture/) — How AQVEN's SDK, self-healing controller, SQLite journal, MCP server, and Studio fit together.
- [Mental model & complexity ladder](/start/mental-model/) — How to slice tasks into sequential probes and know when to switch models versus escalate workflow patterns.
- [Working with coding agents](/tooling/coding-agents/) — Pre-wired MCP tools and the 6 engineering skills for OpenCode, Claude Code, Cursor, and Codex.
