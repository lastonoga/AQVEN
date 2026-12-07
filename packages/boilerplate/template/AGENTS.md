<!-- aqven:begin 0.1.6 -->
# Rules for Coding Agents (AQVEN)

This project runs on **AQVEN** (TypeScript + Zod v4 + VoltAgent).
`.mcp.json`, `opencode.json`, and `.codex/config.toml` connect the local `aqven` MCP server automatically.

## 1. Load the Right Skill Before You Act

Never guess `@aqven/*` APIs, OpenRouter quantizations, or diagnostic codes from memory or compaction summaries. Load the skill for your current stage (from `.agents/skills/<skill>/SKILL.md` or `.claude/skills/<skill>/SKILL.md`), and reload it after context compaction:

| Before you… | Load skill |
|---|---|
| Look up an `@aqven/*`, `@voltagent/core`, `ai`, `zod`, or `remeda` contract / doc page | `aqven-docs` |
| Start/resume a task, decompose a workflow, form a hypothesis, or cross a gate | `aqven-loop` |
| Choose or edit LLM or embedding models/providers, audit separability (`ROC-AUC`) before tuning thresholds, or check input/output modality limits (image/video/PDF/context), quantization, temperature, or reasoning | `aqven-models` |
| Write or edit `schemas/`, `probes/<name>/*.ts`, workflow steps, or custom matchers | `aqven-build` |
| Build datasets, manage Golden benchmarks, configure `stability`, or run `--matrix` A/B tests | `aqven-evaluate` |
| Fix `probe validate` errors, failed/slow runs, or inspect traces via CLI / MCP | `aqven-debug` |

---

## 2. Hard Invariants

- **Sequential decomposition:** Slice processes into small `Input -> Output` probes. Finish Step `N` to production quality before starting Step `N+1`.
- **Start at Level 1, then Observe -> Instrument -> Improve:** Every probe starts as one constrained `andAgent` call. Run a small `--smoke` first, inspect the raw emitted items for duplicates, child-array bloat, field echo, verbosity, and unstable boundaries, and attach targeted `metric.*` / `check.*` primitives (`$0` `aqven evaluate recompute`) **before** editing prompts, schemas, or escalating to `andForEach`, `andMerge`, `andCriticLoop` (2-step `writer` + `critic` only — never add a 3rd revision agent), or `andDivergent`.
- **One variable per iteration:** Change at most one axis (`schema` | `prompt` | `model/provider` | `workflow` | `dataset`) per run, and record `aqven note --run <id>` before launching the next run.
- **Root cause over symptom patching (Separability before thresholds & 2-Strike Seesaw Rule):** Diagnose failures bottom-up (**data/context hygiene -> model/embedder capacity -> workflow shape -> thresholds & fine prompt rules**). A threshold cannot manufacture separability: before nudging matcher cutoffs, flipping clustering modes, or adding string/punctuation normalizers, measure threshold-free separability (`ROC-AUC` on 6 positive + 6 hard-negative trace pairs, `< $0.001`). If 2 consecutive local tweaks trade Precision for Recall without lifting `F1` (a seesaw), **stop tuning that knob**, revert compensatory band-aids, and benchmark candidate models/embedders (`aqven-models`).
- **Zero deterministic semantic rewriting in AI workflows:** Never write code that renames canonical entities, inserts/strips domain words, or deduplicates LLM outputs by naive string equality. Code (`remeda`) owns validation, ID conservation, counts, and math; semantic naming and merge decisions belong to prompts, matchers, and models.
- **Semantic coverage > exact wording:** Naming variants are acceptable unless downstream code keys on an enum/ID. Never overfit prompts merely to match Golden strings verbatim.
- **Derive once, validate strictly:** Declare closed enums once via `promptedEnum` (auto-injected into prompts), constrain IDs via `allowedField` + `allowedSets` + `withCompleteness`, express invariants/metrics via `@aqven/runtime` `check.*` and `metric.*`, and make every output `z.object(...)` `.strict()`.
- **Workflows stay pure:** Zero file/network I/O inside `workflow.ts` (all dataset loading lives in `probe.prepareInput`), and zero hardcoded `slice(0, N)` truncation in library/evaluation layers.

---

## 3. Spend, Gates, Traces & Server Safety

- **Free checks before paid tokens:** Run `npm run aqven -- probe validate <id>` (or MCP `aqven_probe_validate`) and `$0` mock `npm run aqven -- probe test <id> --dataset <path>` before any paid live smoke.
- **Smoke gate & owner approval:** Never launch `aqven stabilize` or a full dataset run without the owner's explicit personal acceptance of the latest `--smoke` run for that probe + dataset. A green smoke is not automatic approval.
- **Read traces via MCP/CLI — never `.aqven/` files:** Diagnose runs in <=3 calls (`aqven_run_trace` -> `aqven_step_get` -> `aqven_attempt_content`). Never open `.aqven/` SQLite files directly or fan out dozens of individual run reads.
- **Resume, do not restart:** On mid-pipeline provider `429`/timeout aborts, resume from the failed step checkpoint (`--resume`) instead of re-paying earlier completed steps.
- **Immutable Golden benchmarks:** Golden datasets are evaluation-only (never inference input) and never edited in place — always `aqven golden fork` with owner sign-off.
- **Respect scope & process boundaries:** Never kill shared Studio/API processes with `pkill`. When the owner says *"discuss options"*, *"keep it simple"*, or *"do not edit yet"*, make zero edits and run zero paid calls until approved.
<!-- aqven:end -->

## Owner's rules

Document project-specific constraints here as soon as the owner states them (target languages, allowed providers/models, max cost per run, latency SLA, domain invariants). Keep this section intact when syncing skills.
