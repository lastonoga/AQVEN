---
title: Core building blocks
description: Master Level 1 probe authoring—schema-first contracts, declarative agents and inferences, pure workflows, full extensibility, and solutions to universal LLM failure modes.
---

## Why Level 1 matters most

Roughly 80% of production LLM problems do not need multi-agent reflection loops or complex ensembles. They fail because of weak schemas, missing foreign-key constraints, desynchronized enum descriptions, or unmeasured prompt edits.

AQVEN gives you composable TypeScript primitives that solve structural reliability right at the single-call level—while letting you override or extend any piece whenever your domain requires it.

## What is in this section

- [Schema-first contracts](/core/schemas/) — Zod as the single source of truth, `promptedEnum`, `allowedField`, `withCompleteness`, and `exactCover`.
- [Agents, prompts & inferences](/core/agents-prompts-inferences/) — `defineAgent` + `.with()`, compile-time `definePrompt`, `defineInference`, custom `validate()`, automatic schema repair, and multimodal `messages()`.
- [Workflows & probes](/core/workflows-and-probes/) — Pure `defineWorkflow`, `prepareInput`, typed `workflow.config`, and end-to-end type inference in `defineProbe`.
- [Extensibility & overrides](/core/extensibility/) — Override anything with `.with()`, match any data type (including images via `customMatcher` + `prepare`), and drop down to native VoltAgent APIs.
- [Universal LLM failure modes](/core/llm-failure-modes/) — A domain-agnostic catalog of how LLMs fail in production, which AQVEN or VoltAgent primitive fixes each class, and upcoming [Roadmap](/roadmap/) primitives.
