# AQVEN

**Turn fragile prompts into verified, composable AI workflows.**  
Built on **[VoltAgent](https://github.com/VoltAgent/voltagent)** (`@voltagent/core`) · Local **Studio UI** · **CLI, MCP Server & 6-Skill Harness** for AI coding agents

- **Website & Docs:** [aqvenstudio.com](https://aqvenstudio.com/)
- **npm Organization:** [`@aqven`](https://www.npmjs.com/org/aqven)
- **Repository:** [github.com/lastonoga/AQVEN](https://github.com/lastonoga/AQVEN)
- **AI Agent Docs:** [`aqvenstudio.com/llms.txt`](https://aqvenstudio.com/llms.txt) · [`packages/docs/llm.txt`](./packages/docs/llm.txt)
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
npm run studio        # Launch bundled React Studio SPA + local API (127.0.0.1:4174)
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

## AQVEN Studio Tour (from `npm create @aqven@latest`)

Every project scaffolded with `@aqven/create` ships with a runnable **Support Ticket Triage & Incident Clustering** (`example.classify`) probe, an approved Golden dataset, and **AQVEN Studio** (`npm run studio`):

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

## Published `@aqven/*` Packages

All public packages are versioned and published in lockstep under [`@aqven`](https://www.npmjs.com/org/aqven):

| Package | Purpose |
|---|---|
| **`@aqven/create`** (`packages/boilerplate`) | Zero-dependency project scaffolder (`npm create @aqven@latest <dir>`), bundling starter probes, MCP configs, and the 6-skill suite. |
| **`@aqven/patterns`** (`packages/patterns`) | Declarative agent/prompt/inference/workflow SDK (`defineAgent`, `definePrompt`, `defineInference`, `defineWorkflow`, `andForEach`, `andMerge`, `andCriticLoop`, `andDivergent`, `promptedEnum`, `allowedField`, `withCompleteness`). |
| **`@aqven/matching`** (`packages/matching`) | Type-agnostic `FieldMatcher` primitives (normalized text, token Jaccard, cosine embeddings, custom matchers) for deduplication and Golden alignment. |
| **`@aqven/runtime`** (`packages/runtime`) | `defineProbe`, `aqven` CLI, stdio MCP server (`aqven mcp`), bundled React Studio server (`aqven studio`), SSR UI (`aqven ui`), `LlmQueue`, Golden evaluation (`ari`/`f1`), and 3-layer `StabilityReport` (`pass^m`). |
| **`@aqven/harness`** (`packages/harness`) | The 6-skill coding-agent suite (`aqven-docs`, `aqven-loop`, `aqven-models`, `aqven-build`, `aqven-evaluate`, `aqven-debug`) + `aqven-skills sync` CLI. |
| **`@aqven/docs`** (`packages/docs`) | Compact single-file `llm.txt` library reference shipped inside `node_modules/@aqven/docs/llm.txt`. |
| **`@aqven/journal`** (`packages/journal`) | Append-only LibSQL + `.aqven/` artifact store for runs, steps, attempts, checkpoints, Golden versions, and stability matrices. |
| **`@aqven/db`** (`packages/db`) | Canonical schemas and single-source-of-truth status/verdict enums (`VERDICTS`, `RUN_STATUSES`, etc.). |
| **`@aqven/shared`** (`packages/shared`) | Shared DTO contracts between `@aqven/runtime` and `@aqven/studio`. |
| **`@aqven/core`** (`packages/core`) | Low-level hashing, deterministic serialization, and Unicode-aware utilities. |

Private workspace apps in this monorepo:
- **`packages/studio`** — React 19 + Vite SPA bundled directly into `@aqven/runtime/studio-dist` during `npm run build`.
- **`packages/site`** — Astro + Starlight marketing pages & documentation site deployed to [aqvenstudio.com](https://aqvenstudio.com/) (`llms.txt` & `llms-full.txt` generated at build time).

---

## Monorepo Development & Release

```bash
npm install                        # Install monorepo workspaces
pnpm --dir packages/site install   # Install Astro + Starlight docs site

npm run version:check              # Verify lockstep versions across all packages
npm run typecheck                  # Strict TypeScript check
npm run build                      # Build all 10 @aqven/* packages + bundle Studio & skills
npm test                           # Run offline unit & integration tests
npm run release:dry-run            # Verify npm publish --dry-run tarballs

npm run docs:dev                   # Local docs & landing server (http://localhost:4321)
npm run docs:build                 # Generate /llms.txt, run astro check & build site
```

### Publishing a new release (`v*` git tag)

`.github/workflows/release.yml` builds, tests, verifies lockstep versions against the git tag, publishes all 10 `@aqven/*` packages in topological order with SLSA provenance (`--provenance`), and creates the GitHub Release:

```bash
npm run version:set 0.1.1
git commit -am "chore(release): v0.1.1"
git tag v0.1.1
git push origin main --tags
```

> **npm Trusted Publishing (OIDC) note:** For the very first `0.1.0` publish of brand-new packages under `@aqven`, add a granular `NPM_TOKEN` secret to the `npm` GitHub Environment so npm creates the package entries. Once created on npmjs.com, link `lastonoga/AQVEN` (`.github/workflows/release.yml`, environment `npm`) under each package's **Settings -> Publishing access (Trusted Publisher)** and remove `NPM_TOKEN` for 100% tokenless OIDC releases.
