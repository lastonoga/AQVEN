# AQVEN Project

TypeScript probe & AI workflow project built on **AQVEN** (`@aqven/patterns`, `@aqven/matching`, `@aqven/runtime`) and **VoltAgent** (`@voltagent/core`).

## Layout

```text
aqven.config.ts   # Provider rate-limit lanes, shared embedding adapter, workflow config
agents/           # Shared agent declarations, OpenRouter pinning/quantization helpers
schemas/          # Shared Zod v4 domain schemas (single source of truth; types via z.infer)
utils/            # Project-level deterministic helpers
probes/example/   # Probe module: schema.ts, prompt.ts, inferences.ts, workflow.ts, probe.ts
datasets/         # Input datasets & Golden benchmark references
AGENTS.md         # Rules & skill routing table for coding agents (OpenCode, Codex, Cursor, AGY)
CLAUDE.md         # Entry point for Claude Code (@AGENTS.md)
.mcp.json         # MCP server config for Claude Code & Cursor
opencode.json     # MCP server config for OpenCode & OpenChamber
.codex/           # MCP server config for Codex CLI
.agents/skills/   # Synced AQVEN 6-skill suite (aqven-docs, aqven-loop, aqven-models, ...)
```

## Quickstart

1. Configure environment keys:
   ```bash
   cp .env.example .env
   ```
2. Run `$0` offline validation & mock selftest before spending tokens:
   ```bash
   npm run validate
   npm run test:probe
   ```
3. Run a small live smoke slice & inspect in local AQVEN Studio:
   ```bash
   npm run smoke
   npm run studio
   ```

## Coding Agents & Skills

This project ships pre-configured with the **AQVEN MCP server** and the **6-skill harness** (`@aqven/harness`):
- `aqven-docs` — documentation & contract lookup across `@aqven/*`, `@voltagent/core` (`node_modules/@voltagent/core/docs/`), `ai`, `zod`, and data/media libraries (`remeda`, `sharp`, etc.)
- `aqven-loop` — hypothesis-driven engineering loop, workflow decomposition & gates
- `aqven-models` — provider-agnostic model selection, full input/output modality contracts (image/video/audio/PDF/context), quantization (`bf16`/`fp8`/`int4`), uptime, speed, temperature & pinning
- `aqven-build` — Zod contracts (`promptedEnum`, `allowedField`, `withCompleteness`) & escalation ladder
- `aqven-evaluate` — datasets, immutable Golden benchmarks, `pass^m` stability & `--matrix` experiments
- `aqven-debug` — 3-call MCP/CLI trace investigation & validation diagnostics

Refresh skills after upgrading `@aqven/harness`:
```bash
npm run skills:sync
```
