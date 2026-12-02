---
title: Quickstart
description: Scaffold an AQVEN workspace, build a single-step classification probe in ~50 lines of TypeScript, validate it for free, and inspect your first live smoke run in Studio UI.
---

## What you'll have at the end

In under 10 minutes you will have a working TypeScript probe with compile-time prompt checks, dynamic allowed ID sets, 100% input completeness enforcement, a passing mock self-test, and a live 3-item smoke run visible in **AQVEN Studio**.

## Before you start

- Node.js `20.19+`
- An OpenRouter API key (or any VoltAgent-supported AI SDK provider key) in `.env`

## 1. Scaffold a workspace (`npm create @aqven@latest`)

Create a standalone AQVEN project with published `@aqven/*` packages, pre-wired MCP configs (`.mcp.json`, `opencode.json`, `.codex/config.toml`), `AGENTS.md` / `CLAUDE.md`, and the 6-skill `@aqven/harness` suite:

```bash
npm create @aqven@latest my-project -- --install
cd my-project
cp .env.example .env
# Add OPENROUTER_API_KEY=... (or your provider key) to .env
```

Your scaffolded project has a clean, auto-discovered layout:

```text
my-project/
  aqven.config.ts       # Provider rate limits, embedder, workflow config
  AGENTS.md             # Coding-agent rules & skill routing table
  .agents/skills/       # 6-skill @aqven/harness suite (aqven-docs, aqven-loop, ...)
  .mcp.json             # Pre-wired stdio MCP server (`aqven mcp`)
  agents/               # Shared defineAgent(...) declarations & .with() variants
  datasets/             # Input JSON fixtures
  probes/
    example/
      schema.ts         # Zod schemas (single source of truth)
      prompt.ts         # Compile-time checked prompt template
      inferences.ts     # Declarative LLM calls + constraints
      workflow.ts       # Pure defineWorkflow(...) DAG (zero I/O)
      probe.ts          # prepareInput + workflow + stability + golden + evaluate
```

## 2. Inspect your first single-step probe

A minimal probe stays under ~50 lines of business logic:

```ts
// probes/example/schema.ts
import { allowedField, nonBlankString, promptedEnum } from "@aqven/patterns";
import { z } from "zod";

export const priorityEnum = promptedEnum("priority", [
  { value: "urgent", description: "Service outage, security incident, or blocked revenue" },
  { value: "normal", description: "Standard customer request or non-blocking bug" },
  { value: "low", description: "Feature idea, feedback, or informational message" },
]);

export const ticketSchema = z.object({
  id: z.string(),
  subject: z.string(),
  body: z.string(),
});

export const decisionSchema = z.object({
  ticketId: allowedField("ticketId"),
  priority: priorityEnum.schema,
  summary: nonBlankString,
}).strict();

export const inputSchema = z.object({ items: z.array(ticketSchema) });
export const outputSchema = z.object({ decisions: z.array(decisionSchema) }).strict();
export const resultSchema = z.object({
  universe: z.array(z.string()),
  records: z.array(decisionSchema),
});
```

```ts
// probes/example/inferences.ts
import { defineInference, definePrompt, withCompleteness } from "@aqven/patterns";
import { defaultAgent } from "../../agents";
import { inputSchema, outputSchema } from "./schema";

export const triagePrompt = definePrompt({
  template: "Classify every support ticket in {{items}}.",
  vars: { items: (input: { items: unknown[] }) => input.items },
});

export const triageTickets = defineInference({
  agent: defaultAgent,
  input: inputSchema,
  prompt: triagePrompt,
  allowedSets: { ticketId: (input) => input.items.map((t) => t.id) },
  // allowedField prevents invented IDs (subset); withCompleteness guarantees every input ID appears once (no silent drops or duplicates)
  output: withCompleteness(outputSchema, {
    universe: "ticketId",
    refs: (out) => out.decisions.map((d) => d.ticketId),
  }),
});
```

```ts
// probes/example/workflow.ts & probe.ts
import { defineWorkflow, prepareJsonItems } from "@aqven/patterns";
import { defineProbe, errorRate, exactCoverCheck } from "@aqven/runtime";
import * as R from "remeda";
import { triageTickets } from "./inferences";
import { inputSchema, resultSchema } from "./schema";

export const triageWorkflow = defineWorkflow({
  id: "example.triage",
  name: "Ticket Triage",
  input: inputSchema,
  result: resultSchema,
  inferences: { triageTickets },
  build: (deps, { chain }) =>
    chain.andAgent({
      id: "triage",
      inference: deps.triageTickets,
      map: (out, { initialInput }) => ({
        universe: initialInput.items.map((t) => t.id),
        records: out.decisions,
      }),
    }),
});

export const probe = defineProbe({
  version: 1,
  description: "Assign priority and concise summary to each incoming ticket.",
  workflow: triageWorkflow,
  prepareInput: prepareJsonItems({ select: (dataset: { items: unknown[] }) => dataset.items }),
  evaluate: {
    checks: [
      exactCoverCheck({
        name: "ticket-id-conservation",
        universe: ({ result }) => result.universe,
        refs: ({ result }) => result.records.map((r) => r.ticketId),
      }),
    ],
    metrics: [
      errorRate(),
      {
        name: "priority-counts",
        primary: true,
        run: ({ result }) => R.countBy(result.records, (r) => r.priority),
      },
    ],
  },
});
```

## 3. Validate for free before spending a cent

Always run static validation (`0` LLM calls) and the deterministic mock self-test before hitting a live provider:

```bash
npm run validate
npm run test:probe -- --chaos 1
```

### Check

Both commands exit with code `0`. `probe validate` verifies prompt variables, `allowedField` wiring, strict output schemas, and workflow dry-build; `probe test` proves input delivery, prompt determinism, and retry logging on a local mock model.

## 4. Run your first live smoke test and open Studio

```bash
npm run smoke
npx aqven conclude <run-id>
```

Launch **AQVEN Studio** to inspect the interactive workflow graph, full rendered prompt (including auto-appended `promptedEnum` descriptions and `allowedSets`), Golden coverage (`10/10`), Partition agreement (`ARI` / `F1`), parsed JSON, and token cost:

```bash
npm run studio
```

![AQVEN Studio — Verified support ticket triage run showing 10/10 Golden coverage, ARI 1.00 partition agreement, 5 incident clusters, and 2/2 contract checks](/screenshots/studio-run-golden.webp)

## What's next

- [Your first scientific iteration](/start/first-iteration/) — Diagnose a failure with `conclude`, change one variable, and measure the delta.
- [Schema-first contracts](/core/schemas/) — Dive deeper into constraints and variations.
