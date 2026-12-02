---
title: Welcome to AQVEN
description: Turn fragile prompts into verified, composable AI workflows. Test hypotheses fast as isolated probes, prove every step with Golden benchmarks and stability matrices, and assemble them into production pipelines.
---

## The problem with building AI workflows

Most AI features start in a prompt playground or a quick script. They look impressive on three hand-picked examples, then silently break on real data:

- Editing a prompt to fix one edge case quietly regresses five others.
- Evaluation scripts live in a separate YAML harness, forcing you to rewrite everything for production and lose your checks.
- Teams jump straight into multi-agent loops before proving whether a single constrained LLM call already solves the problem.
- Passing one test run hides stochastic flakiness, silent provider fallbacks, and dropped input items.

## What AQVEN does

**AQVEN** is a TypeScript platform—built on top of **VoltAgent**—for engineers and AI coding agents who build reliable LLM workflows.

Instead of separating "evaluation tests" from "production code", AQVEN treats every LLM step as a **Probe**: a self-contained, versioned workflow unit (`InputSchema -> Pure Workflow -> ResultSchema`) paired with deterministic invariant checks, metrics, Golden benchmarks, and multi-run stability analytics.

```mermaid
flowchart LR
    A["1. Slice<br/>Break business process<br/>into typed steps"] --> B["2. Prove Each Probe<br/>Start small, check coverage,<br/>Golden & stability"]
    B --> C["3. Snap Together<br/>Unite proven workflows<br/>with proofs out of the box"]
```

## The 3-Act workflow

1. **Slice the business process:** Separate deterministic TypeScript logic from the exact steps where neural reasoning is needed. Give each step a strict Zod `Input -> Output` contract.
2. **Prove each probe in isolation:** Start with a single `andAgent` call. Run free static validation and mock self-tests, inspect smoke runs in **AQVEN Studio**, bootstrap a **Golden Dataset**, and measure run-to-run **Stability**. Escalate to batching, semantic merging, critic loops, or multi-model divergence *only* when metrics prove a simple call hit a ceiling.
3. **Assemble without rewriting:** Because every probe is already a pure `DefinedWorkflow`, you snap proven probes together (`chain.andWorkflow`) into one end-to-end pipeline—keeping shared rate-limit queues, durable checkpoints, hierarchical traces, and Studio visibility out of the box.

## Built for humans and AI coding agents together

- **Humans** own domain meaning: reviewing visual traces in Studio, adjudicating ambiguous items into Golden datasets, and gating full runs.
- **Coding agents** (Claude Code, Cursor, Codex, Antigravity) own rapid iteration: editing one variable at a time, running zero-cost checks, inspecting bounded traces via `aqven mcp`, and drafting candidate verdicts.

## Where to go next

- [Platform architecture](/start/architecture/) — How AQVEN builds on VoltAgent and how its 4 parts fit together.
- [Mental model & complexity ladder](/start/mental-model/) — How to decompose processes and decide when to escalate patterns.
- [Quickstart](/start/quickstart/) — Scaffold a workspace, write your first probe, and inspect a live smoke run in 10 minutes.
