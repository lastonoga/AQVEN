---
title: Platform architecture
description: How AQVEN builds on top of VoltAgent (@voltagent/core) for LLM execution, DAG orchestration, and guardrails—and how its four modular parts work together.
---

## In short

AQVEN does not reinvent LLM networking, model routing, or workflow execution. It builds on **[VoltAgent](https://github.com/VoltAgent/voltagent)** (`@voltagent/core`) for execution infrastructure and adds an experiment runtime, declarative constraint layer, append-only trace journal, **Studio UI**, and **MCP/CLI** harness on top.

```mermaid
flowchart TB
    subgraph Top["AQVEN Surfaces"]
        Studio["Studio UI<br/>(@aqven/studio)"]
        CLI["CLI & JSON API<br/>(platform)"]
        MCP["MCP Server & Skills<br/>(aqven mcp / harness)"]
    end
    subgraph Mid["AQVEN Platform Layer"]
        Runtime["Experiment Runtime & Journal<br/>(@aqven/runtime, journal, db, core)"]
        SDK["Patterns & Matching SDK<br/>(@aqven/patterns, matching)"]
    end
    subgraph Base["VoltAgent Foundation (@voltagent/core)"]
        VA["Agent · Model Router & Fallbacks · createWorkflowChain<br/>Durable Checkpoints & timeTravel · Input/Output Guardrails · Embedders"]
    end
    Studio --> Runtime
    CLI --> Runtime
    MCP --> Runtime
    Runtime --> SDK
    SDK --> VA
```

## What comes from VoltAgent

Under the hood, AQVEN uses `@voltagent/core` directly for core AI runtime infrastructure:

- **LLM & multimodal calls:** `Agent`, AI SDK model routing (`provider/model` or fallback arrays), `ModelMessage[]` turns (text, images, audio, files), `AiSdkEmbeddingAdapter`, tools, memory, and subagents.
- **DAG orchestration & durable checkpoints:** `createWorkflowChain`, native steps (`andThen`, `andAll`, `andRace`, `andBranch`, `andWhen`, `andTap`, `andGuardrail`), and `timeTravel` step replay.
- **Built-in safety & PII guardrails:** Ready-to-use `inputGuardrails` and `outputGuardrails` for prompt injection blocking, PII redaction (emails, phones, sensitive numbers), HTML sanitization, and length limits.

Because AQVEN is a library—not a closed sandbox—you can drop down to native VoltAgent features at any point inside a probe.

## The four parts of AQVEN

| Part | Packages | What it gives you |
|---|---|---|
| **1. Patterns & Matching SDK** | `@aqven/patterns`, `@aqven/matching` | Declarative `defineAgent`, `definePrompt`, `defineInference` (with `promptedEnum`, `allowedField`, `withCompleteness`, bounded schema `repair`), higher-order patterns (`andForEach`, `andMerge`, `andCriticLoop`, `andDivergent`), and an extensible `FieldMatcher` algebra for any data type. |
| **2. Experiment Runtime & Journal** | `@aqven/runtime`, `@aqven/journal`, `@aqven/db`, `@aqven/core` | `defineProbe`, content-hashed `probe_hash` versioning, zero-cost `probe validate`, deterministic mock `probe test`, Smoke Gate, `LlmQueue` rate limiting + circuit breakers, append-only SQLite + file trace journaling (`.aqven/`), Golden dataset versioning, and 3-layer Stability matrices. |
| **3. AQVEN Studio UI** | `@aqven/studio` (`aqven ui`) | Local web control plane showing interactive workflow DAGs, side-by-side run diffs, full rendered prompts vs. raw/parsed LLM outputs, stability heatmaps (`PresenceStrip`, `RepSquares`), and human Golden verdict queues. |
| **4. CLI, API & Agent Harness** | `aqven` CLI, `aqven api`, `aqven mcp`, `@aqven/harness`, `@aqven/boilerplate` | One-command trace triage (`conclude`, `run --trace`, `step`), paginated MCP server, 6-skill coding-agent harness (`aqven-loop`, `aqven-models`, `aqven-build`, …), and one-command project scaffolding. |

## Domain- and language-agnostic by design

Every shared package in AQVEN is strictly domain- and language-agnostic. No niche dictionaries or hardcoded entity types live in the library. Domain schemas, prompts, provider pins, and custom matchers live strictly in your project (`aqven.config.ts`, `agents/`, `probes/*`).

## See also

- [Mental model & complexity ladder](/start/mental-model/)
- [Extensibility & overrides](/core/extensibility/)
- [Packages API reference](/reference/)
