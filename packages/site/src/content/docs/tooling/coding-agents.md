---
title: Connecting coding agents (MCP, Skills & AGENTS.md)
description: Give Claude Code, OpenCode / OpenChamber, Cursor, Codex, or Antigravity bounded MCP trace tools, the 6-skill @aqven/harness suite, AGENTS.md rules, and /llms.txt Markdown endpoints.
---

## The problem

Without purpose-built guardrails, AI coding agents overflow context windows reading raw JSON logs, guess SDK signatures or OpenRouter quantizations from memory, bundle multiple edits into one run, or launch full dataset runs without checking a small smoke slice first.

When you scaffold a project with `npm create @aqven@latest <dir>`, AQVEN configures **MCP**, **`AGENTS.md` / `CLAUDE.md`**, and the **6-skill `@aqven/harness` suite** out of the box.

## 1. Pre-wired MCP configs (`aqven mcp`)

AQVEN's stdio MCP server enforces a `128 KiB` summary cap and `32 KiB` byte-range chunking so agents inspect runs in at most 3 calls without overflowing context:

- **`.mcp.json`** (Claude Code & Cursor)
- **`opencode.json`** (OpenCode & OpenChamber)
- **`.codex/config.toml`** (Codex CLI)

```json
{
  "mcpServers": {
    "aqven": {
      "type": "stdio",
      "command": "npm",
      "args": ["run", "--silent", "mcp"]
    }
  }
}
```

Key tools exposed: `aqven_probe_validate`, `aqven_pipeline_validate` (including `checkBatch: true` for `$0` `batchReadiness`), `aqven_pipelines_list`, `aqven_pipeline_get`, `aqven_pipeline_run_get`, `aqven_batches_list`, `aqven_batch_sync`, `aqven_runs_list`, `aqven_run_conclude`, `aqven_run_get`, `aqven_run_trace`, `aqven_step_get`, `aqven_step_content`, `aqven_attempt_get`, `aqven_attempt_content`, `aqven_matrices_list`, and `aqven_matrix_get`.

## 2. The 6-skill `@aqven/harness` suite

`aqven-skills sync .` (run automatically during project creation) installs six focused skills into `.agents/skills/` and `.claude/skills/`, routed by `AGENTS.md`:

| Skill | When the coding agent loads it |
|---|---|
| `aqven-docs` | Looking up authoritative contracts across `@aqven/*` (`/llms.txt`), `@voltagent/core` (`node_modules/@voltagent/core/docs/`), `ai`, `zod`, and proven data/media libraries (`remeda`, `sharp`, etc.). |
| `aqven-loop` | Decomposing processes into sequential probes, forming single-variable hypotheses from traces, enforcing smoke & owner gates (including the Batch ROI confirmation gate), and avoiding semantic hardcoding. |
| `aqven-models` | Provider-agnostic model & backend selection across direct APIs, cloud platforms, aggregators, and local engines: verifying input/output modality contracts (images, video duration/fps/audio, PDFs, context, JSON state space), quantization (`bf16`/`fp8`/`int4`), uptime, speed, `temperature`, and `reasoning`. |
| `aqven-build` | Designing Zod schemas (`promptedEnum`, `allowedField`, `withCompleteness`), multimodal inputs, custom matchers, and escalating from Level 1 (`andAgent`) only on evidence. |
| `aqven-evaluate` | Building leak-free datasets, managing immutable Golden benchmarks (`golden fork`), configuring `pass^m` stability, and running `--matrix` A/B comparisons. |
| `aqven-debug` | Diagnosing `probe validate` errors, mock selftests, slow/aborted runs (`--resume`), and 3-step MCP trace investigation. |

## 3. Smoke, owner approval & Batch ROI confirmation gates

AQVEN's skills prevent coding agents from burning API credits prematurely or trapping small runs in slow asynchronous queues:

1. **`$0` offline checks first:** Agents always run `probe validate` + `probe test` (and `pipeline validate [--batch]` + `pipeline test [--batch --simulate-disconnect]`) before any paid `--smoke` call.
2. **Smoke gate + Batch ROI calculation:** After you review and accept a live `--smoke` run, the agent extrapolates full-campaign synchronous spend (`estSyncCost = (smokeCost / smokeItems) * totalItems`):
   - On small **`$1–$5`** runs (~`$0.50–$2.50` batch discount), the agent recommends synchronous `LlmQueue` execution (`--full`) rather than waiting in an asynchronous provider queue.
   - On high-volume **`$30–$100+`** campaigns (or thousands of items hitting live RPM caps), the agent presents the ~`50%` [Asynchronous Batch Inference](/workflows/batch-inference/) savings (`--batch` / `--batch-detach`), asks for your explicit approval, and monitors or resumes detached `waiting_batch` waves via `aqven_batches_list` and `aqven_batch_sync`.

## 4. Agent-ready documentation (`/llms.txt` & `llm.txt`)

- **Web docs index:** `https://aqvenstudio.com/llms.txt` maps every page to clean Markdown at `/llms/<slug>.md`, plus a single-file bundle at `https://aqvenstudio.com/llms-full.txt`.
- **Local single-file guide (`@aqven/docs`):** `node_modules/@aqven/docs/llm.txt` provides a compact, version-matched library reference coding agents can read offline in one call.

## See also

- [Asynchronous Batch Inference (`aqven_batches_list` & `aqven_batch_sync`)](/workflows/batch-inference/)
- [MCP server tools reference](/reference/mcp/)
- [Mental model & Human + Agent loop](/start/mental-model/)
