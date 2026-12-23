<!-- aqven:begin 0.4.8 -->
# Rules for Coding Agents (AQVEN)

This project runs on **AQVEN** (TypeScript + Zod v4 + VoltAgent).
`.mcp.json`, `opencode.json`, and `.codex/config.toml` connect the local `aqven` MCP server automatically.

## 1. Load the Right Skill Before You Act

Never guess `@aqven/*` APIs, provider/model contracts, or diagnostic codes from memory or compaction summaries. Load the skill for your current stage (from `.agents/skills/<skill>/SKILL.md` or `.claude/skills/<skill>/SKILL.md`), and reload it after context compaction:

| Before you… | Load skill |
|---|---|
| Look up an `@aqven/*`, `definePipeline`, `BatchTransport`, `@voltagent/core`, `ai` (`LanguageModelV3`), `zod`, or `remeda` contract / doc page | `aqven-docs` |
| Start/resume a task, decompose probes into `definePipeline` campaigns, evaluate Sync vs Async `--batch` / `--batch-detach` economic ROI, form a hypothesis, manage HITL, or cross a gate | `aqven-loop` |
| Choose or edit provider-agnostic `LanguageModelV3` / embedding models, async `BatchTransport` & `batch` routing/media staging (`aqven.config.ts`), fallback chains, VLM safety (`content_blocked`), `ProviderTool`s, `p-queue` concurrency, or `ROC-AUC` separability | `aqven-models` |
| Write or edit `schemas/` (including multimodal `mediaUrl` / `mediaPath` / `mediaBase64` / `withContent` tags), `probes/<name>/*.ts`, `pipelines/<name>/*.ts` (`{ batch: false }`), HITL `suspend` gates, workflow steps, or custom matchers | `aqven-build` |
| Build datasets, manage Golden benchmarks, configure `stability`, run `--matrix` A/B tests, or inspect pipeline stage & batch cost rollups | `aqven-evaluate` |
| Fix `probe validate` / `pipeline validate [--batch]` errors, HITL suspensions, `waiting_batch` campaigns (`aqven batch *` / `aqven_batches_list` / `aqven_batch_sync`), checkpoint retries (`pipeline retry`), or inspect traces via CLI / MCP | `aqven-debug` |

---

## 2. Hard Invariants

- **Mandatory 3-phase ladder (`Standalone Probe` -> `Sync Pipeline Smoke` -> `Batch Pipeline Campaign`):** Slice processes into small `Input -> Output` probes. **Never author or test logic inside `definePipeline` first** — prove each standalone probe (`probes/<name>/`) in isolation with `probe.evaluate` metrics, checks, `--smoke`, and `stabilize` (`pass^m`, `gap`, `flaky = 0`) before wiring `pipelines/<name>/pipeline.ts`. Once stage probes are proven, compose `definePipeline` with explicit stage `onCheckFail` gates (`"block" | "suspend" | "continue"`), pass `$0` `pipeline validate <id> --batch` + `pipeline test <id> --dataset <path> --batch --simulate-disconnect`, verify wiring via a synchronous `pipeline run <id> --dataset <path> --smoke`, and then execute full multi-item production campaigns in batch mode (`pipeline run <id> --dataset <path> --full --batch` or `--batch-detach`).
- **Start at Level 1, then Observe -> Instrument -> Improve:** Every probe starts as one constrained `andAgent` call. Run a small `--smoke` first, inspect the raw emitted items for duplicates, child-array bloat, field echo, verbosity, and unstable boundaries, and attach targeted `metric.*` / `check.*` primitives (`$0` `aqven evaluate recompute`) **before** editing prompts, schemas, or escalating to `andForEach`, `andMerge`, `andCriticLoop` (2-step `writer` + `critic` only — never add a 3rd revision agent), or `andDivergent`.
- **One variable per iteration:** Change at most one axis (`schema` | `prompt` | `model/provider` | `workflow` | `dataset`) per run, and record `aqven note --run <id>` before launching the next run.
- **Root cause over symptom patching (Separability before thresholds & 2-Strike Seesaw Rule):** Diagnose failures bottom-up (**data/context hygiene -> model/embedder capacity -> workflow shape -> thresholds & fine prompt rules**). A threshold cannot manufacture separability: before nudging matcher cutoffs, flipping clustering modes, or adding string/punctuation normalizers, measure threshold-free separability (`ROC-AUC` on 6 positive + 6 hard-negative trace pairs, `< $0.001`). If 2 consecutive local tweaks trade Precision for Recall without lifting `F1` (a seesaw), **stop tuning that knob**, revert compensatory band-aids, and benchmark candidate `LanguageModelV3` models/embedders (`aqven-models`).
- **Zero deterministic semantic rewriting in AI workflows:** Never write code that renames canonical entities, inserts/strips domain words, or deduplicates LLM outputs by naive string equality. Code (`remeda`) owns validation, ID conservation, counts, and math; semantic naming and merge decisions belong to prompts, matchers, and models.
- **Semantic coverage > exact wording:** Naming variants are acceptable unless downstream code keys on an enum/ID. Never overfit prompts merely to match Golden strings verbatim.
- **Derive once, validate strictly:** Declare closed enums once via `promptedEnum` (auto-injected into prompts), constrain IDs via `allowedField` + `allowedSets` + `withCompleteness`, express invariants/metrics via `@aqven/runtime` `check.*` and `metric.*`, and make every output `z.object(...)` `.strict()`.
- **Workflows & pipelines stay pure:** Zero file/network I/O inside `workflow.ts` or `pipelines/<name>/pipeline.ts` stages (all dataset loading lives in `prepareInput` / `prepareItems`), and zero hardcoded `slice(0, N)` truncation in library/evaluation layers.

---

## 3. Spend, Gates, Traces & Server Safety

- **Free checks before paid tokens:** Run `$0` `npm run aqven -- probe validate <id>` + `probe test <id> --dataset <path>` (for pipelines: `aqven pipeline validate <id>` + `aqven pipeline test <id> --dataset <path>`; before any `--batch` / `--batch-detach` run, also run `$0` `aqven pipeline validate <id> --batch` + `aqven pipeline test <id> --dataset <path> --batch --simulate-disconnect`) before any paid live call.
- **Smoke gate & owner approval:** Never launch `aqven stabilize`, a full dataset run, or a full `pipeline run` campaign without the owner's explicit personal acceptance of the latest `--smoke` run for that hash + dataset. A green smoke is not automatic approval, and `--smoke` runs are always synchronous (never `--batch`).
- **Batch pipeline execution & explicit user-confirmation gate (`--batch` / `--batch-detach`):** Never launch `--batch` or `--batch-detach` unprompted, and never run `--smoke` in batch mode. Once `pipeline run --smoke` passes all stage checks/metrics, extrapolate synchronous cost and call volume (`estSyncCostUsd = (smokeCostUsd / smokeItems) * totalItems`, `estTotalRequests`) and weigh the **~50% async batch token discount + zero live RPM pressure** against asynchronous queue latency (minutes to 24h vs immediate live `LlmQueue`):
  - **Tiny / urgent runs (`estSyncCostUsd < ~$2` and low request count):** Recommend immediate **synchronous** execution (`LlmQueue`) unless the owner explicitly prefers `--batch`.
  - **Multi-item / high-volume / material-spend campaigns (`estSyncCostUsd >= ~$2–$5+` with hundreds/thousands of requests, or `$15–$100+` campaigns):** Batch pipeline execution (`--batch` / `--batch-detach`) is the first-class scale path. Present concrete numbers side-by-side (**Sync `~$X` immediate vs Async `--batch` / `--batch-detach` `~$X/2` saving `~$S`, up to 24h provider batch window**) and **confirm with the owner** (or proceed directly to `--batch` when the owner has already authorized batch execution).
- **Read traces via MCP/CLI — never `.aqven/` files:** Diagnose runs in <=3 calls (`aqven_pipeline_run_get` / `aqven_run_conclude` -> `aqven_run_trace` / `aqven_step_get` -> `aqven_attempt_content`, plus `aqven_batches_list` for batch jobs). Never open `.aqven/` SQLite files directly or fan out dozens of individual run reads.
- **Recover from checkpoints & sync `waiting_batch`, do not restart:** Advance `waiting_batch` detached runs via `aqven batch sync [--pipeline-run <id>]` (or MCP `aqven_batch_sync`) — never restart a `waiting_batch` campaign from Stage 1. On mid-campaign aborts or downstream stage fixes, recover in place via `aqven pipeline retry <pipeline-run-id> [--stage <id>] [--items ...]` or `aqven resume <run-id> --step <id>` — never restart from stage 1 when upstream checkpoints are valid (pass `--force-danger` **only** when upstream checkpoint schemas remain compatible).
- **Immutable Golden benchmarks:** Golden datasets are evaluation-only (never inference input) and never edited in place — always `aqven golden fork` with owner sign-off.
- **Respect scope & process boundaries:** Never kill shared Studio/API processes with `pkill`. When the owner says *"discuss options"*, *"keep it simple"*, or *"do not edit yet"*, make zero edits and run zero paid calls until approved.
<!-- aqven:end -->

## Owner's rules

Document project-specific constraints here as soon as the owner states them (target languages, allowed providers/models, max cost per run, latency SLA, domain invariants). Keep this section intact when syncing skills.


## Owner's rules

Document project-specific constraints here as soon as the owner states them (target languages, allowed providers/models, max cost per run, latency SLA, domain invariants). Keep this section intact when syncing skills.


## Owner's rules

Document project-specific constraints here as soon as the owner states them (target languages, allowed providers/models, max cost per run, latency SLA, domain invariants). Keep this section intact when syncing skills.


## Owner's rules

Document project-specific constraints here as soon as the owner states them (target languages, allowed providers/models, max cost per run, latency SLA, domain invariants). Keep this section intact when syncing skills.


## Owner's rules

Document project-specific constraints here as soon as the owner states them (target languages, allowed providers/models, max cost per run, latency SLA, domain invariants). Keep this section intact when syncing skills.


# Repository Agent Instructions

## UI & API dev servers

- Do not launch long-running UI servers via session-bound background shells or kill shared processes via `pkill -f "cli.ts ui"`. Use `scripts/ui-dev.sh [start|stop|status|restart]` for the SSR UI and `scripts/api-dev.sh [start|stop|status|restart]` for the standalone JSON API.

## UI & platform invariants

- **No silent data truncation:** Never cap enums, `allowedSets`, or report arrays in library, report, or API layers (`slice(0, 25)` is a bug). Top-N truncation is permitted only in UI/CLI display with explicit full access (`expand`, `"showing N of M"`, `--json`, or downloadable file).
- **Single source of truth for enums:** Never hardcode domain or status literals in UI or rendering code. Derive filters, counts, labels, and badge tones from `packages/db/src/enums.ts` (`@aqven/db`). Unknown values must render as a neutral badge with the raw value — never silently dropped.
- **Data-first rendering:** Never hardcode entity or kind filters in derivation, mappers, or UI. Compared universes, field lists, and kinds come from the probe's TypeScript declaration (`stability`, output schemas, Golden adapter).
- **Domain & language agnosticism:** Shared platform code (`packages/core`, `packages/patterns`, `packages/matching`, `packages/runtime`, `packages/db`, `packages/shared`, `packages/journal`) must never contain language-, domain-, or niche-specific literals. Domain dictionaries and rules live strictly inside individual user probes.

## Probe experimentation rules

- Start every new probe as a single Level-1 `andAgent` call, run a small `--smoke`, inspect the raw emitted items for repetition, child-array bloat, field echo, verbosity, and unstable boundaries, and attach targeted `metric.*` / `check.*` primitives (`aqven evaluate recompute`) before editing prompts, schemas, or workflows.
- Diagnose failures bottom-up (**data/context hygiene -> model/embedder separability (`ROC-AUC`) -> workflow shape -> thresholds & fine prompt rules**). Before tuning similarity cutoffs or clustering policies, verify threshold-free separability (`ROC-AUC >= 0.85`) on real positive and hard-negative trace pairs; if two consecutive local tweaks trade Precision for Recall without lifting `F1`, stop tuning that parameter and benchmark candidate models or embedders.
- Never launch `aqven stabilize` (stability matrix) or a full dataset run without explicit review and acceptance of the latest `--smoke` run for that probe and dataset.
- Never deterministically rewrite semantic strings or deduplicate LLM output by naive string equality in AI workflows. Deterministic code owns validation, coverage, ID conservation, counts, and math; semantic naming and merge decisions belong to prompts, matchers, and models.
- Evaluate semantic coverage, absence of unsupported extra entities, and stable keep/drop/merge decisions across runs rather than overfitting prompts to match exact Golden wording verbatim.
- Golden datasets are evaluation references only — never inference input or a hidden list of allowed names.
- Change one variable per iteration, record hypotheses and learnings via `aqven note`, and verify checks, metrics, and traces before moving to the next change.
