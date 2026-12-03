# AQVEN

**Turn fragile prompts into verified, composable AI workflows.**  
Built on **[VoltAgent](https://github.com/VoltAgent/voltagent)** (`@voltagent/core`) · Local **Studio UI** · **CLI, MCP Server & 6-Skill Harness** for AI coding agents

- **Website & Docs:** [aqvenstudio.com](https://aqvenstudio.com/)
- **npm Organization:** [`@aqven`](https://www.npmjs.com/org/aqven)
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

---

## What AQVEN solves

Most AI teams separate "evaluation scripts" from "production code": someone tweaks prompts by eye, runs an ad-hoc benchmark script, and rewrites the logic for production—losing checks, retry invariants, and trace visibility.

**AQVEN** treats every LLM step as a **Probe**: a pure, typed `Input -> Output` workflow (`defineWorkflow`) paired with compile-time prompt checks (`definePrompt`), runtime subset/completeness guarantees (`promptedEnum`, `allowedField`, `withCompleteness`), invariant `checks`, `metrics`, immutable **Golden Datasets**, and **3-layer Stability Matrices** (`pass@1` vs `pass^m`).

1. **Slice** complex processes into small, sequential `Input -> Output` probes (keeping deterministic math, parsing, and I/O in TypeScript).
2. **Prove each probe in isolation**—starting with a single `andAgent` call, validating offline for `$0`, inspecting smoke traces in **AQVEN Studio**, and escalating to batching (`andForEach`), semantic deduplication (`andMerge`), critic loops (`andCriticLoop`), or multi-model synthesis (`andDivergent`) *only* when metrics prove a single call hits a ceiling.
3. **Compose proven probes (`chain.andWorkflow`)** into unified production workflows sharing `LlmQueue` rate-limit lanes, durable step checkpoints (`aqven resume`), traces, checks, and metrics.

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
| **`@aqven/patterns`** | Declarative agent/prompt/inference/workflow SDK (`defineAgent`, `definePrompt`, `defineInference`, `defineWorkflow`, `andForEach`, `andMerge`, `andCriticLoop`, `andDivergent`, `promptedEnum`, `allowedField`, `withCompleteness`, multimodal `mediaPath`/`mediaUrl`/`mediaBase64`, and merge-graph/shard helpers). |
| **`@aqven/matching`** | Type-agnostic `FieldMatcher` primitives (normalized text, token Jaccard, cosine embeddings, `identifierSafeEmbeddingMatcher`, `aliasField`, custom matchers) for deduplication and Golden alignment. |
| **`@aqven/runtime`** | `defineProbe`, relational `check.*` & typed `metric.*` algebras, `aqven` CLI, stdio MCP server (`aqven mcp`), local React Studio (`aqven studio`), `LlmQueue`, Golden evaluation (`Recall`/`Precision`/`F1`/`ARI`), and 3-layer `StabilityReport` (`pass^m`). |
| **`@aqven/harness`** | The 6-skill coding-agent suite (`aqven-docs`, `aqven-loop`, `aqven-models`, `aqven-build`, `aqven-evaluate`, `aqven-debug`) + `aqven-skills sync` CLI. |
| **`@aqven/docs`** | Compact single-file `llm.txt` library reference shipped inside `node_modules/@aqven/docs/llm.txt`. |
| **`@aqven/journal`** | Append-only LibSQL + `.aqven/` artifact & content-addressed media blob store for runs, steps, attempts, checkpoints, Golden versions, and stability matrices. |
| **`@aqven/db`** | Canonical database schemas and single-source-of-truth status/verdict enums (`VERDICTS`, `RUN_STATUSES`). |
| **`@aqven/shared`** | Shared TypeScript DTO contracts between `@aqven/runtime` and Studio UI. |
| **`@aqven/core`** | Content hashing, deterministic serialization, error classification, and concurrency/retry policies. |

---

## Contributing & License

Contributions and bug reports are welcome — see [CONTRIBUTING.md](./CONTRIBUTING.md) for workspace setup and architectural guidelines.

Source-available under the [AQVEN License 1.0.0](./LICENSE).
