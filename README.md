# AQVEN

**Turn fragile prompts into verified, composable AI workflows.**  
Built on **[VoltAgent](https://github.com/VoltAgent/voltagent)** (`@voltagent/core`) · Local **Studio UI** · **CLI, MCP Server & 6-Skill Harness** for AI coding agents

- **Website & Docs:** [aqvenstudio.com](https://aqvenstudio.com/)
- **npm Organization:** [`@aqven`](https://www.npmjs.com/org/aqven)
- **MCP Server:** [`io.github.lastonoga/aqven`](https://registry.modelcontextprotocol.io/v0.1/servers?search=aqven) · [Glama MCP Directory](https://glama.ai/mcp/servers/lastonoga/AQVEN) [![AQVEN MCP server](https://glama.ai/mcp/servers/lastonoga/AQVEN/badges/score.svg)](https://glama.ai/mcp/servers/lastonoga/AQVEN)
- **Repository:** [github.com/lastonoga/AQVEN](https://github.com/lastonoga/AQVEN)
- **AI Agent Docs:** [`aqvenstudio.com/llms.txt`](https://aqvenstudio.com/llms.txt) · [`aqvenstudio.com/llms-full.txt`](https://aqvenstudio.com/llms-full.txt)
- **License:** [AQVEN License 1.0.0](./LICENSE)

![AQVEN Studio — Verified Support Ticket Triage run showing 10/10 Golden coverage, ARI 1.00 partition agreement, 5 incident clusters, and 2/2 contract checks](./packages/site/public/screenshots/crop-hero-run.png)

---

## Quickstart (`npm create @aqven@latest`)

Requires **Node.js 20.19+**. Scaffold a standalone TypeScript probe & workflow workspace with all 6 coding-agent skills and MCP server configs pre-wired:

```bash
npm create @aqven@latest my-project -- --install
cd my-project
cp .env.example .env
# Add OPENROUTER_API_KEY (or any AI SDK / VoltAgent provider key) to .env
```

Or with `npx` / `pnpm`:

```bash
npx @aqven/create@latest my-project --install
pnpm create @aqven my-project --install
```

### 1. Validate offline (`$0`, zero LLM calls)

```bash
npm run validate      # Static schema, prompt variable, allowedField & dry-build check
npm run test:probe    # Deterministic mock self-test + retry verification
```

### 2. Run a live smoke test & open AQVEN Studio

```bash
npm run smoke         # Run on 3 items before touching full datasets
npm run studio        # Launch local AQVEN Studio UI + JSON API (127.0.0.1:4174)
```

### 3. Open in your coding agent

Every scaffolded workspace includes out-of-the-box wiring for **Claude Code, Cursor, OpenCode / OpenChamber, Codex CLI, and Antigravity**:

- **`.mcp.json` / `opencode.json` / `.codex/config.toml`** — connects `aqven mcp` (`128 KiB` summary cap + `32 KiB` byte-range pagination so agent context windows never overflow).
- **`AGENTS.md` & `CLAUDE.md`** — enforces single-variable experiments, smoke gates, and zero deterministic semantic string rewriting.
- **`.agents/skills/` & `.claude/skills/`** — installs all 6 skills from `@aqven/harness` (`aqven-docs`, `aqven-loop`, `aqven-models`, `aqven-build`, `aqven-evaluate`, `aqven-debug`). Refresh anytime via `npm run skills:sync`.

### 4. Scale multi-probe Pipelines & Async Batch campaigns

```bash
npm run aqven -- pipeline validate invoice.audit --batch
npm run aqven -- pipeline test invoice.audit --dataset data/invoices.json --batch --simulate-disconnect
npm run aqven -- pipeline run invoice.audit --dataset data/invoices.json --full --batch-detach
npm run aqven -- batch list --active
npm run aqven -- batch sync             # Poll finished provider batches & resume waiting_batch stages
npm run aqven -- batch retry <id> --provider morph/fp8  # Switch batch provider in batch mode if an upstream fails
```

---

## What AQVEN solves

Most AI teams separate "evaluation scripts" from "production code": someone tweaks prompts by eye, runs an ad-hoc benchmark script, and rewrites the logic for production—losing checks, retry invariants, and trace visibility.

**AQVEN** treats every LLM step as a **Probe**: a pure, typed `Input -> Output` workflow (`defineWorkflow`) paired with compile-time prompt checks (`definePrompt`), runtime subset/completeness guarantees (`promptedEnum`, `allowedField`, `withCompleteness`), invariant `checks`, `metrics`, immutable **Golden Datasets**, and **3-layer Stability Matrices** (`pass@1` vs `pass^m`).

1. **Slice** complex processes into small, sequential `Input -> Output` probes (keeping deterministic math, parsing, and I/O in TypeScript).
2. **Prove each probe in isolation**—starting with a single `andAgent` call, validating offline for `$0`, inspecting smoke traces in **AQVEN Studio**, and escalating to batching (`andForEach`), semantic deduplication (`andMerge`), critic loops (`andCriticLoop`), or multi-model synthesis (`andDivergent`) *only* when metrics prove a single call hits a ceiling.
3. **Orchestrate proven probes into first-class Pipelines (`definePipeline`)**—connecting verified probes across `1..N` dataset items into a typed stage DAG (`.andProbe`, `.andAll`, `.andPipeline`, `.andThen`, plus intra-probe `chain.andWorkflow`) with per-stage `probe.evaluate` gates (`onCheckFail: "block" | "suspend" | "continue"`), zero-token **Human-in-the-Loop (HITL)** suspension & bulk resolution in **AQVEN Studio** (Header Notifications + HITL Workbench), **provider-agnostic Asynchronous Batch Inference (`--batch` / `--batch-detach`)** for ~50% batch token savings & zero-idle-compute `waiting_batch` overnight queues (with SHA-256-deduplicated `stageMedia` presigned blob staging, poison-pill `offendingCustomId` quarantine, and `$0` `pipeline validate --batch` / `pipeline test --batch` pre-flight), **in-place checkpoint retries** (`aqven pipeline retry` / `aqven resume --force-danger`), **provider-agnostic AI SDK `LanguageModelV3` + heterogeneous model fallbacks**, and **unified `p-queue` concurrency (`auto` | `max` | `fixed`)** with V8 GC pull-backpressure.

---

## AQVEN Studio Tour

Every project created with `npm create @aqven@latest` ships with a runnable **Support Ticket Triage & Incident Clustering** (`example.classify`) probe, an approved Golden dataset, and **AQVEN Studio** (`npm run studio`):

### 1. Golden Coverage, Field Gates & Partition Diff (`Missing from run`)
![AQVEN Studio Golden Diff](./packages/site/public/screenshots/studio-run-diff.png)

### 2. Side-by-Side Run Comparison (`Coverage 8/10 → 10/10`, `Partition ARI 0.9009 → 1.0000`)
![AQVEN Studio Compare Runs](./packages/site/public/screenshots/studio-compare-runs.png)

### 3. 10-Run Stability Matrix & Pairwise Partition `ARI` Heatmap
![AQVEN Studio Partition Stability](./packages/site/public/screenshots/studio-matrix-partition.png)

![AQVEN Studio Pairwise ARI Heatmap](./packages/site/public/screenshots/crop-ari-heatmap.png)

### 4. Rendered Prompt, `promptedEnum` Glossary & `allowedSets` Inspector
![AQVEN Studio Attempt Trace](./packages/site/public/screenshots/crop-attempt-trace.png)

---

## `@aqven/*` Packages

| Package | Purpose |
|---|---|
| **`@aqven/create`** | Zero-dependency project scaffolder (`npm create @aqven@latest <dir>`), bundling starter probes, MCP configs, and the 6-skill suite. |
| **`@aqven/patterns`** | Declarative agent/prompt/inference/workflow SDK (`defineAgent` with provider-agnostic AI SDK `LanguageModelV3`, heterogeneous fallback chains & AI SDK v6 `ProviderTool`s, `definePrompt`, `defineInference`, `defineWorkflow`, `andForEach`, `andMerge`, `andCriticLoop`, `andDivergent`, `promptedEnum`, `allowedField`, `withCompleteness`, multimodal `mediaPath`/`mediaUrl`/`mediaBase64`, and merge-graph/shard helpers). |
| **`@aqven/matching`** | Type-agnostic `FieldMatcher` primitives (normalized text, token Jaccard, cosine embeddings, `identifierSafeEmbeddingMatcher`, `aliasField`, custom matchers) for deduplication and Golden alignment. |
| **`@aqven/runtime`** | `defineProbe`, first-class `definePipeline` DAG orchestration & campaign rollups, provider-agnostic Asynchronous Batch Inference (`BatchTransport`, `--batch` / `--batch-detach`, `fallbackProviderPins`, `onBatchFail: "park"`, `aqven batch list\|sync\|retry\|cancel`), zero-token HITL suspension/resume & operator-guided `retry_with_note` (`aqven pipeline resume`), in-place checkpoint retries (`aqven pipeline retry`, `--force-danger`), relational `check.*` & typed `metric.*` algebras, `aqven` CLI, stdio MCP server (`aqven mcp`), local React Studio (`aqven studio`: Unified HITL & Batch Notifications, HITL Workbench, Pipeline Batch Monitor & Retry Drawer, collapsible Step Tree), unified `p-queue` `LlmQueue` (`auto` \| `max` \| `fixed`) with V8 GC backpressure, Golden evaluation (`Recall`/`Precision`/`F1`/`ARI`), and 3-layer `StabilityReport` (`pass^m`). |
| **`@aqven/harness`** | The 6-skill coding-agent suite (`aqven-docs`, `aqven-loop`, `aqven-models`, `aqven-build`, `aqven-evaluate`, `aqven-debug`) + `aqven-skills sync` CLI. |
| **`@aqven/docs`** | Compact single-file `llm.txt` library reference shipped inside `node_modules/@aqven/docs/llm.txt`. |
| **`@aqven/journal`** | Append-only LibSQL + `.aqven/` artifact & content-addressed media blob store for runs, pipeline campaigns, steps, attempts, checkpoints, Golden versions, and stability matrices. |
| **`@aqven/db`** | Canonical database schemas (`runs`, `pipeline_runs`, `batch_jobs`, `batch_job_items`) and single-source-of-truth status/verdict enums (`VERDICTS`, `RUN_STATUSES`, `BATCH_JOB_STATUSES`). |
| **`@aqven/shared`** | Shared TypeScript DTO contracts between `@aqven/runtime` and Studio UI (runs, pipelines, HITL, async batch jobs & readiness reports). |
| **`@aqven/core`** | Content hashing, deterministic serialization, unified `PlatformError` registry (`content_blocked`, `context_length_exceeded`, `invalid_request` immediate fallbacks + CDN/Undici resiliency), and concurrency/retry policies. |

---

## Roadmap & Next Steps

- **[ToDo: Production Mode & Next Steps](./docs/todo-production-mode.md)** — architectural roadmap for `aqven serve --prod` (immutable pre-compiled worker execution, graceful `SIGTERM` drain, idempotent HTTP payload ingestion & webhooks, RBAC, `errors_and_hitl` trace retention + automated compaction, S3/R2 blob storage, spend circuit breakers, and horizontal cluster scale-out).

---

## Contributing & License

Contributions and bug reports are welcome — see [CONTRIBUTING.md](./CONTRIBUTING.md) for workspace setup and architectural guidelines.

Source-available under the [AQVEN License 1.0.0](./LICENSE).
