---
title: Platform architecture
description: How AQVEN builds on top of VoltAgent (@voltagent/core) and Vercel AI SDK LanguageModelV3 for provider-agnostic LLM execution, multi-stage pipelines, HITL checkpoints, and guardrails.
---

## In short

AQVEN does not reinvent LLM networking, model SDKs, or workflow execution. It builds on **[VoltAgent](https://github.com/VoltAgent/voltagent)** (`@voltagent/core`) and standard **Vercel AI SDK (`LanguageModelV3`)** providers for execution infrastructure—adding an experiment runtime, declarative constraint layer, multi-stage pipeline orchestrator, append-only trace journal, **Studio UI**, and **MCP/CLI** harness on top.

```mermaid
flowchart TB
    subgraph Top["AQVEN Surfaces"]
        Studio["Studio UI<br/>(@aqven/studio)"]
        CLI["CLI & JSON API<br/>(aqven / /api/*)"]
        MCP["MCP Server & Skills<br/>(aqven mcp / harness)"]
    end
    subgraph Mid["AQVEN Platform Layer"]
        Runtime["Experiment & Pipeline Runtime + Journal<br/>(@aqven/runtime, journal, db, core)"]
        SDK["Patterns & Matching SDK<br/>(@aqven/patterns, matching)"]
    end
    subgraph Base["VoltAgent & AI SDK Foundation (@voltagent/core + ai)"]
        VA["Agent · Any AI SDK LanguageModelV3 & Heterogeneous Fallbacks · ProviderTools<br/>createWorkflowChain · Durable HITL Checkpoints & timeTravel · Guardrails · Embedders"]
    end
    Studio --> Runtime
    CLI --> Runtime
    MCP --> Runtime
    Runtime --> SDK
    SDK --> VA
```

## What comes from VoltAgent & AI SDK

Under the hood, AQVEN uses `@voltagent/core` and AI SDK v6 contracts directly for core AI runtime infrastructure:

- **100% provider-agnostic `LanguageModelV3` & fallbacks:** Pass any `@ai-sdk/*` (`@ai-sdk/anthropic`, `@ai-sdk/google`, `@ai-sdk/openai`, `@ai-sdk/amazon-bedrock`, …) or `@openrouter/ai-sdk-provider` model instance—or a heterogeneous fallback chain mixing multiple providers—alongside `ModelMessage[]` multimodal turns, `AiSdkEmbeddingAdapter`, server-side AI SDK v6 `ProviderTool`s (such as web search), custom tools, memory, and subagents.
- **DAG orchestration, HITL & durable checkpoints:** `createWorkflowChain`, native steps (`andThen`, `andAll`, `andRace`, `andBranch`, `andWhen`, `andTap`, `andGuardrail`), zero-idle-compute `suspend` / `resume` checkpoints, and `timeTravel` step replay.
- **Built-in safety & PII guardrails:** Ready-to-use `inputGuardrails` and `outputGuardrails` for prompt injection blocking, PII redaction (emails, phones, sensitive numbers), HTML sanitization, and length limits.

Because AQVEN is a library—not a closed sandbox—you can drop down to native VoltAgent and AI SDK features at any point inside a probe or pipeline.

## The four parts of AQVEN

| Part | Packages | What it gives you |
|---|---|---|
| **1. Patterns & Matching SDK** | `@aqven/patterns`, `@aqven/matching` | Declarative `defineAgent` (any `LanguageModelV3`, heterogeneous fallback arrays, AI SDK v6 `ProviderTool`s), `definePrompt`, `defineInference` (`promptedEnum`, `allowedField`, `withCompleteness`, bounded schema `repair`), higher-order patterns (`andForEach`, `andMerge`, `andCriticLoop`, `andDivergent`), and an extensible `FieldMatcher` algebra for any data type. |
| **2. Experiment & Pipeline Runtime** | `@aqven/runtime`, `@aqven/journal`, `@aqven/db`, `@aqven/core` | `defineProbe` and multi-stage `definePipeline` (`chain.andProbe`, `chain.andAll`, `chain.andPipeline`), secret-free `probe_hash` / `pipeline_hash` versioning, `$0` `probe/pipeline validate` & mock `test`, Smoke Gate, `p-queue` `LlmQueue` (`auto` AIMD / `max` / `fixed` + V8 pull-backpressure), durable HITL `suspend`/`resume`, in-place `pipeline retry`, Golden datasets, and 3-layer Stability matrices. |
| **3. AQVEN Studio UI** | `@aqven/studio` (`aqven studio`) | Local web control plane featuring interactive probe & pipeline DAGs, stage funnel & quantile rollups, fixed header HITL **Notifications** bell, **`Human-in-the-loop`** batch review tab, in-place **Pipeline Retry Drawer**, collapsible step trees (`↺ N older runs`), side-by-side run diffs, and stability heatmaps (`PresenceStrip`, `RepSquares`). |
| **4. CLI, API & Agent Harness** | `aqven` CLI, `aqven api`, `aqven mcp`, `@aqven/harness`, `@aqven/boilerplate` | One-command trace triage (`conclude`, `run --trace`, `step`), pipeline campaign & HITL commands (`aqven pipeline *`), paginated MCP server (`aqven_*`), 6-skill coding-agent harness, and one-command project scaffolding. |

## Domain- and language-agnostic by design

Every shared package in AQVEN is strictly domain-, provider-, and language-agnostic. No niche dictionaries, hardcoded entity types, or single-gateway assumptions live in the library. Domain schemas, prompts, `agents/providers.ts` model instances, and custom matchers live strictly in your project (`aqven.config.ts`, `agents/`, `probes/*`, `pipelines/*`).

## See also

- [Mental model & complexity ladder](/start/mental-model/)
- [Assembling proven probes into end-to-end pipelines](/workflows/assembling-pipelines/)
- [Extensibility & overrides](/core/extensibility/)
- [Packages API reference](/reference/)
