---
name: aqven-loop
description: Drives the AQVEN hypothesis-driven engineering loop from task decomposition to multi-stage definePipeline campaigns: slicing workflows into sequential probes, formulating falsifiable single-variable hypotheses from traces, enforcing smoke and owner approval gates, evaluating Sync vs Async Batch (--batch / --batch-detach) economic ROI with mandatory user confirmation, managing HITL and checkpoint retries, and preventing semantic hardcoding. Use first when starting or resuming any AQVEN task, planning iterations, or reporting results.
---

# AQVEN Engineering Loop & Decision Protocol (`aqven-loop`)

## MUST (Non-Negotiable Invariants)

1. **Sequential probe discipline -> then pipeline composition:** Decompose a business process into small `Input -> Output` probes, finish **Step `N` to production quality in isolation before starting Step `N+1`**, and only then compose proven probes into a multi-stage `definePipeline` (`pipelines/<name>/pipeline.ts`). Downstream steps depend on real upstream output shapes and error modes.
2. **Observe -> Instrument (`$0` recompute) -> Improve (never tune blind):** Start every new probe as **one minimal Level-1 `andAgent` call**, run a small `--smoke`, and **inspect the raw output items** for duplicates, child-array bloat, field echo, verbosity/degeneration noise, ungrounded quotes, and boundary ambiguity. **Attach targeted `metric.*` and `check.*` primitives and run `$0` `aqven evaluate recompute` on that baseline smoke BEFORE editing `prompt.ts`, `schema.ts`, or `workflow.ts`.** Never "fix" a failure mode you cannot measure.
3. **One variable per iteration:** Change **at most one axis** per run (`schema` | `prompt` | `model/provider` | `workflow shape` | `dataset`). Bundled edits make metric deltas unattributable.
4. **Root cause over symptom patching (Bottom-Up Audit & 2-Strike Seesaw Rule):** Diagnose every failure **bottom-up** (`1. Data/context hygiene -> 2. Model/embedder separability -> 3. Workflow combinator -> 4. Thresholds & edge prompt rules LAST`). Never compensate for a blind embedder or weak model with threshold thrashing, punctuation/parenthetical stripping, or heuristic branches: a threshold $\tau$ cannot create separability (`ROC-AUC`). If **2 consecutive tweaks** on the same local knob merely trade Precision for Recall without lifting `F1` or shrinking the target defect metric (**Precision–Recall seesaw**), **STOP tuning that knob immediately**, revert the band-aid, and benchmark candidate models/embedders (`aqven-models`).
5. **Zero deterministic semantic rewriting in AI workflows:** Never write post-processing code that renames canonical entities, strips/inserts domain words, or deduplicates semantic strings by regex/equality to hide model mistakes. Code owns validation, ID conservation, counts, and deterministic math (`remeda`); semantic naming and merge decisions belong to prompts, matchers, and models.
6. **Semantic quality over exact string matching:** Naming variants are acceptable unless downstream code keys on an enum/ID. Optimize for semantic coverage, zero invented/hallucinated entities, and stable keep/drop/merge decisions across runs — never overfit prompts just to mimic exact Golden wording.
7. **Library & reusable helpers stay 100% domain/language agnostic:** Domain rules live only inside the specific probe (`probes/<name>/`) or pipeline (`pipelines/<name>/`), never in shared utilities.
8. **Free checks before paid tokens; smoke gate & batch economic ROI gate before scale:** Always run `$0` `probe validate` + `$0` `probe test` (and `$0` `pipeline validate` + `$0` `pipeline test` for pipelines) -> small paid synchronous `--smoke` (3–10 items; never `--batch` on `--smoke`). **Never launch `stabilize`, `--full`, or a full pipeline campaign without explicit owner review and approval of the latest `--smoke`** on that exact hash + dataset, and **never launch `--batch` / `--batch-detach` unprompted** without evaluating smoke-extrapolated dollar ROI and obtaining explicit owner confirmation.
9. **Recover from checkpoints & sync `waiting_batch` — never restart from stage/step 1 when upstream checkpoints are valid:** Poll/ingest and resume `waiting_batch` campaigns via `aqven batch sync [--pipeline-run <id>]` (or MCP `aqven_batch_sync`). On transient provider failures or downstream stage defects, recover in place via `aqven pipeline retry <pipeline-run-id> [--stage <id>] [--items k1,k2] [--force-danger]` (or `aqven resume <run-id> --step <id> [--force-danger]`). Pass `--force-danger` **only** when upstream checkpoint schemas remain compatible with the updated downstream stage.
10. **Respect scope limits:** When the owner says *"discuss options first"*, *"keep it simple"*, or *"do not edit yet"*, write zero probe/pipeline changes and launch zero paid runs — present options with trade-offs and wait.

---

## How to Decompose a Process into Probes

Before writing any code, separate **deterministic work** from **irreducible semantic work**:

```text
Raw Business Process
 ├── Deterministic (TypeScript + remeda, $0): parsing, filtering, ID minting, counts, offsets, joins, formatting
 └── Ambiguous / Semantic (AQVEN Probe): classification, extraction, entity resolution, rubric auditing
```

Ask five questions for each candidate LLM step (**Work Contract & Context Hygiene**):
1. **Input contract & Sufficient Context test:** Does every field exist at production runtime (zero benchmark leakage), AND *could a careful human answer using only the provided input*? If not, add missing upstream data/retrieval before touching the prompt.
2. **Context rot minimization:** Are you passing the **smallest set of high-signal tokens**? Strip unused fields and coherent distractors — accuracy degrades with length well before `200K–1M` nominal limits (*Lost in the Middle*).
3. **Decision scope & split boundary:** Split into separate probes **only** when uncertainty type changes (extraction -> classification -> judgment), when a deterministic gate can check the intermediate output, or when error cost / model tier changes (never chain `> 5–7` un-gated steps — Lusser's Law $p^n$).
4. **Output contract:** What is the minimal downstream decision this output feeds, and which error hurts more (missed item vs false alarm vs latency vs cost)?
5. **Simplicity check:** Can a **single Level-1 `andAgent` call** solve this? Start there; multi-step patterns require trace evidence first (`aqven-build`).

### Architectural Code Smells to Reject Immediately
- **Monolith mega-prompt** mixing extraction, classification, and formatting without intermediate gates.
- **Premature pipeline assembly** wiring 4 uncalibrated probes together before proving Stage 1 in isolation.
- **Over-decomposition** (`> 5–7` sequential LLM calls) losing holistic context and compounding errors.
- **Self-critique loop without an external signal or asymmetric model** (degrades accuracy via shared blind spots).
- **Divergence (`best-of-N`) against systematic prompt bias** (multiplies cost without fixing correlated errors).
- **"Schema valid = accurate" fallacy** (99% valid JSON regularly hides 10–20% semantic errors without Golden/trace review).

---

## The 6-Stage Probe Cycle -> Pipeline Progression

| Stage | Action | Exit Criterion |
|---|---|---|
| **0. Dataset & Minimal L1 Wire ($0)** | Assemble a representative starter slice (5–20 real cases with edge cases). Write **one minimal Level-1 `andAgent` probe** (`schema.ts`, `prompt.ts`, `inferences.ts`, `workflow.ts`, `probe.ts`) with basic ID/coverage checks. Run `aqven probe validate <id>` and `aqven probe test <id> --dataset <path>`. | Representative starter dataset ready, `0` validation errors, mock selftest green (`$0.00` spent). |
| **1. Single-Call Smoke & Raw Output Audit** | Run `aqven run <id> --dataset <path> --smoke 5`. **Do NOT edit prompts yet.** Inspect rendered prompts, raw model replies, and actual output items (`aqven_step_query`, `aqven_step_content`, `aqven_run_trace`) to catalogue real defects: duplicate/split items, child-array repetition, field echo, optional-field bloat, verbosity/looping, ungrounded quotes, and unstable boundaries. | Every concrete noise pattern, structural violation, and unstable boundary in the L1 output is catalogued from real items (never guessed). |
| **2. Instrument First ($0 Recompute) & Golden v1** | Before changing any prompt/schema/workflow, wire targeted `metric.*` and `check.*` detectors (`polarity`, `target`, clear `desc`) in `probe.ts` for every defect spotted in Stage 1 (`aqven-evaluate`), and run `$0` `aqven evaluate recompute <smokeRunId>` to lock in baseline numbers. Build/approve Golden v1 (`aqven golden queue -> ingest -> build -> approve`) with owner sign-off. | Baseline noise & quality metrics quantified on Run 1 at `$0`; frozen Golden v1 benchmark approved by the owner. |
| **3. Single-Variable Calibration Loop** | Run `aqven_run_conclude({ runId })` + `aqven_history({ probeId })`. Triage disagreements (*pipeline/context bug* vs *Golden gap* vs *over-strict matcher / valid alias* vs *generic prompt rule gap*). Record `aqven_note_add({ runId, text })` -> change **1 variable** -> verify on `--smoke` that target noise/error metrics improve (`improved: true`) without regressing recall/precision. | Every run has a recorded note (`evidence + falsifiable hypothesis + 1 changed variable`); instrumented metrics, Golden, and generic prompt converge cleanly. |
| **4. Smoke Gate & Full Run** | Run `aqven_run_compare({ runA, runB })` / `aqven_run_get({ runId, selectors: ["golden"] })`. Present metric deltas (including noise/redundancy metrics), cost, latency, and concrete item diffs to the owner. Once the owner approves `--smoke`, run `--full` to inspect tail/corpus-wide errors. | Owner explicitly accepts `--smoke`, and `--full` passes all checks and metric targets with clean Golden coverage. |
| **5. Stability, Matrix Compare & Unlock Next Probe / Pipeline** | After `--full` is clean and owner approves, run `aqven stabilize <id> ... -n 10` (compare matrices via `aqven_matrix_compare`). Audit `infra`, `pass^m`, `gap`, `ARI`, `targetMetRuns`, and per-stage losses. Once owner signs off -> unlock Step `N+1` or compose proven probes into `definePipeline`. | Consecutive clean runs, `pass^m`, Golden, and noise targets met across repeats, owner signs off. |

---

## Probe -> Pipeline Campaign Progression (`definePipeline`)

Once individual probes (`Probe 1`, `Probe 2`, …) pass their standalone Golden and stability gates, compose them into a multi-stage campaign in `pipelines/<name>/pipeline.ts` (`definePipeline` from `@aqven/runtime`):

1. **Stage-Level `onCheckFail` Gates (`"block" | "suspend" | "continue"`):**
   - `"block"` *(default)*: halts the failing item at that stage (`StageBlockedError`) so bad intermediate outputs never pollute downstream stages, while healthy items keep running under `execution.mode: "settle"`.
   - `"suspend"`: pauses the item durably at `$0` idle compute (`reasonCode: "stage_check_failed"`, `availableActions: ["retry_with_note", "continue", "block"]`) for Human-in-the-Loop review (including operator-guided re-execution via `retry_with_note`).
   - `"continue"`: records failed stage checks on `pipeline_stage_results` and continues downstream (for soft telemetry stages).
2. **`$0` Pipeline Pre-Flight & Campaign Smoke Gate:**
   - Run `$0` static validation: `aqven pipeline validate <id>` (or MCP `aqven_pipeline_validate`).
   - Run `$0` end-to-end mock selftest: `aqven pipeline test <id> --dataset <path> [--limit N] [--auto-action <action>]` (intercepts all `LanguageModelV3` calls and optionally auto-resolves HITL suspensions).
   - Run a small paid campaign smoke: `aqven pipeline run <id> --dataset <path> --smoke 3`. Inspect the stage funnel, stage check pass rates, and stage metric quantiles (`min`, `p50`, `mean`, `max`) via `aqven_pipeline_run_get`, and obtain **explicit owner approval** before launching `--full`.
3. **Sync vs Async Batch Campaign Gate (`--batch` / `--batch-detach` Economic ROI & Mandatory User Confirmation):**
   - **Never run `--smoke` in batch mode, and never launch `--batch` or `--batch-detach` unprompted.**
   - After the owner approves `--smoke` for a `definePipeline` campaign, compute the extrapolated synchronous full-run cost before proposing execution mode:
     $$\text{estSyncCostUsd} = \left(\frac{\text{smokeCostUsd}}{\text{smokeItems}}\right) \times \text{totalItems}$$
   - Weigh the **~50% async batch token discount** against **asynchronous queue turnaround (minutes to 24 hours vs immediate live `LlmQueue`)**:
     - **When NOT to batch (`estSyncCostUsd < ~$10`, e.g., `$1–$5` full runs where ~50% batch saves only `$0.50–$2.50`):** Recommend and run **immediate synchronous execution** (`aqven pipeline run <id> --dataset <path> --full`). Explain briefly if relevant that waiting in an async provider batch queue to save ~$1–$2 is poor engineering ROI. Do **not** push `--batch` on low-spend runs unless the owner explicitly requests it.
     - **When to propose `--batch` / `--batch-detach` (`estSyncCostUsd >= ~$15–$20+`, especially `$40–$100+` campaigns saving `$20–$50+`, or thousands of items hitting live RPM ceilings):** Present concrete numbers side-by-side and **ask the owner explicitly** before launching:
       > *"Extrapolated from `--smoke` (`$smokeCost` over `N` items), the `M`-item `--full` campaign will cost **`~$X` via immediate Sync** (`LlmQueue`) vs **`~$X/2` via Async `--batch` / `--batch-detach` (saving `~$S`, up to 24h provider batch window)**. Would you like immediate Sync or are you ready to wait for Async Batch (`--batch` attached vs `--batch-detach` zero-idle)?"*
   - **Mandatory `$0` Batch Pre-Flight (before any paid `--batch` / `--batch-detach` call):**
     1. `aqven pipeline validate <id> --batch` (or MCP `aqven_pipeline_validate({ pipelineId, checkBatch: true })`) — verifies `batch.transports`, stage modes, `structuredOutputs`, and multimodal Zod schema readiness.
     2. `aqven pipeline test <id> --dataset <path> --batch --simulate-disconnect` — `$0` end-to-end mock selftest proving multi-wave submission, `waiting_batch` disconnect parking, and `syncPipelineBatches` checkpoint resumption.
   - **Attached `--batch` vs Detached `--batch-detach`:**
     - `--batch`: submits coalesced stage waves across items and polls in-process until the campaign settles.
     - `--batch-detach`: submits the first pending batch wave, persists `batch_jobs` / `batch_job_items`, and exits immediately in `status=waiting_batch` (`0` idle CPU/RAM). Check progress with `aqven batch list` / MCP `aqven_batches_list`, switch providers in batch mode on parked upstream rejections via `aqven batch retry <id> --provider <slug>`, and ingest results + advance downstream stages via `aqven batch sync [--pipeline-run <id>]` / MCP `aqven_batch_sync` (or Studio's background poller / **Poll & Sync Now**). **Never restart a `waiting_batch` campaign from Stage 1!**
4. **Human-in-the-Loop (HITL) for Genuine Operational Ambiguities:**
   - Use `onCheckFail: "suspend"` or step-level `await suspend(reason, { reasonCode, availableActions, ... })` for genuine operational review (policy exceptions, low-confidence edge items, illegible inputs) — never as a substitute for calibrating a noisy prompt.
   - Resolve suspended items grouped by `(stageId, reasonCode)` via CLI `aqven pipeline resume <pipeline-run-id> --action <name> [--resume-data <json>] [--stage <id>] [--reason <code>] [--items k1,k2]` (standalone run: `aqven resume <run-id> --action <name>`) or Studio's HITL queue.
5. **In-Place Checkpoint Recovery (`aqven pipeline retry` & `--force-danger`):**
   - When items error, abort, or block at Stage $K$, recover **in place** without re-executing completed upstream stages or healthy parallel `andAll` branches:
     `aqven pipeline retry <pipeline-run-id> [--stage <stage-id>] [--items k1,k2] [--model <id>] [--force-danger]`
   - **Never restart a campaign from Stage 1 when upstream checkpoints are valid!**
   - **When `--force-danger` is safe:** Fixing code/prompts in Stage $K$ changes `pipeline_hash` / `probe_hash`, which `pipeline retry` and `resume` reject by default. Pass `--force-danger` **only** after verifying that every hydrated upstream checkpoint's output schema remains 100% compatible with Stage $K$'s `input` / `adapt` contract. If an upstream stage's output schema changed, re-run from that upstream stage instead.

---

## First-Smoke Output Audit: What to Inspect & Instrument Before Editing

After your very first Level-1 `--smoke` run, inspect the emitted items (`aqven_step_query` / `aqven_artifact_get`) across 6 failure axes and **attach `$0` metrics/checks in `probe.ts` before making your first prompt or schema edit**:

1. **Duplicate / split items & redundant child records:** Are two items or child entries expressing the same real-world fact, or is a partial `null` stub emitted alongside a fuller sibling? -> Add `metric.redundancy({ groupBy, key | matcher, nullSubsumes })` + `check.uniqueBy`.
2. **Cross-field echo & optional-field bloat:** Are free-text fields (`notes`, `conditions`, `summary`) repeating numbers, currencies, or labels already captured in structured fields, or filling nullable fields unnecessarily? -> Add `metric.fieldEcho`, `metric.fillRate`, and `check.implication` / `metric.violationRate`.
3. **Verbosity bloat & repetition loops:** Are rationales or descriptions wordy ("keep it short" violated) or repeating phrases? -> Add `metric.verbosity` (`words` / `chars`) and `metric.degeneration` (`rep-n` + compression ratio).
4. **Ungrounded citations:** Are `quote` spans paraphrased or absent from `sourceText`? -> Add `metric.quoteGrounding` and/or `check.groundedQuote`.
5. **Enum / category skew & retry churn:** Is the model collapsing everything into one safe enum bucket or burning schema-repair retries? -> Add `metric.distribution`, `metric.categoryEntropy`, and `metric.retryRate()`.
6. **Boundary ambiguity & flakiness candidates:** Spot items where two categories overlap or phrasing is borderline -> record them as Golden edge cases and verify `fieldStability` / `pass^m` once at the matrix stage.

Run `aqven evaluate recompute <smokeRunId>` (`$0`) immediately after adding these metrics so Run 1 has a complete quantitative baseline before Run 2!

---

## Run-Tier Decision Logic: When to Run `--smoke`, `--full`, Micro-A/B, Matrix, or Pipeline

Choose the **cheapest run tier** that can falsify your current hypothesis — never jump straight to `--full` or `-n 10` when a cheaper check answers the question:

| Run Tier | Cost / Scope | Run When… | Gate / Next Step |
|---|---|---|---|
| **`$0` Validate + Mock** (`probe/pipeline validate [--batch]` + `test [--batch --simulate-disconnect]`) | `$0`, seconds | After **every** edit to `schema.ts`, `prompt.ts`, `inferences.ts`, `workflow.ts`, `probe.ts`, `pipelines/<name>/pipeline.ts`, or `aqven.config.ts` `batch`. | Must pass with `0` errors before any live or batch LLM call. |
| **Separability Micro-Benchmark** (`12` trace pairs × `3–5` embedders/models) | `< $0.001`, `< 10 s` | **Before** tuning any similarity `threshold` or `clustering` mode, or whenever a Precision–Recall seesaw appears across 2 runs. | Require `ROC-AUC >= 0.85` & `meanPos > meanNeg`; otherwise swap model/embedder (`aqven-models`). |
| **Frozen Micro-A/B** (`1` targeted call on a saved failing step) | `~$0.01–0.02` | Testing a surgical prompt/critic/model hypothesis on a specific known failing case from a prior matrix. | If 1-to-1 diff improves the target case without regressions -> verify on `--smoke`. |
| **Smoke Run** (`run --smoke` / `pipeline run --smoke`, always sync) | Pennies, `< 1 min` | 1) First cold-start run of a probe or pipeline; 2) After **every** single-variable change; 3) Before **any** `--full` or `stabilize` run on a new hash or dataset. | Present metrics, cost, extrapolated `--full` `estSyncCostUsd`, and concrete trace diffs -> wait for **explicit owner approval**. |
| **Full Dataset Run (Sync)** (`--full`, `n = 1` via `LlmQueue`) | `1×` corpus cost, immediate | Owner approved `--smoke`, and either running a single probe or `estSyncCostUsd < ~$10` (where ~50% batch discount saves only `$0.50–$2`) or immediate turnaround is required. | Inspect `missing` / `runOnly` / `moved` or pipeline stage rollups; recover isolated stage failures via `pipeline retry`. |
| **Full Pipeline Campaign (Async Batch)** (`pipeline run --full --batch` / `--batch-detach`) | `~0.5×` corpus cost, minutes–24h | Owner approved `--smoke`, **`estSyncCostUsd >= ~$15–$20+`** (e.g., `$40–$100+` saving `$20–$50+`, or massive RPM-bound corpora), `$0` `--batch` pre-flight passed, **AND owner explicitly confirmed waiting for async batch**. | `--batch` polls attached; `--batch-detach` parks in `waiting_batch` (`$0` idle) -> sync/advance via `aqven batch sync` / `aqven_batch_sync`. |
| **Variant Matrix** (`--matrix`, `m = 1..3`) | `2–5×` variants | Comparing 2–5 candidate models, reasoning levels, or workflow/prompt variants head-to-head on the exact same dataset slice. | Pick winner on quality × cost × latency -> run `--smoke` / `stabilize` on the winner. |
| **Stability Matrix** (`stabilize -n 10`, `m = 8..12`) | `10×` corpus cost | `--full` is already clean (checks green, Golden & matcher calibrated, no obvious single-run defects) **and** owner approved — to measure true `pass@1`, `pass^m`, `gap`, `ARI`, and hidden flakiness/splits before shipping. | If `pass^m` / `gap` / Golden meet owner's bar -> ship & unlock Step `N+1` or wire into `definePipeline`. |

---

## How to Formulate Hypotheses, Diagnose Plateaus & Research Solutions

Never "tweak the prompt and hope." After reading `conclude` + failing attempt traces:

1. **Separate 4 root-cause classes bottom-up first (`aqven-debug`) — never jump straight to #4:**
   - *Wiring / Context bug* (missing item, truncated input, raw multi-entity evidence quotes polluting name aliases, duplicated payloads causing context rot) -> fix code immediately; no prompt or threshold experiment needed.
   - *Golden or Matcher mismatch* (model found a valid record missing from Golden, or emitted an acceptable synonym/equivalent form) -> propose `golden fork` or relax matcher (`aliasField` / semantic matcher) instead of overfitting the prompt.
   - *Representation / Model / Provider bottleneck* (overlapping embedding space where `ROC-AUC < 0.85` or `meanPos <= meanNeg`, LLM capacity ceiling, `content_blocked` VLM batch poisoning, `finish_reason: length`, `429`, `3×+` slow upstream, `int4` drift) -> run a 3–5 model micro-benchmark and fix in `aqven-models` before touching thresholds, clustering flags, or prompt hacks.
   - *Generic specification or architecture gap* (clean input + separable representation + right matcher, yet model still confuses classes, drops items, or oscillates) -> form an explicit single-variable hypothesis.
2. **Stage-by-Stage Attribution & Deterministic EDA (before adding complexity):**
   - In multi-stage workflows and `definePipeline` campaigns, measure recall/precision and check/metric rollups **before and after each stage** to see which boundary actually loses quality (e.g., upstream extraction vs merge/bucketing vs critic self-preference bias).
   - Before adding new heuristics or workflow steps, run a **deterministic EDA script** over past run artifacts to test whether structural features (input length, evidence/source count, cluster/bucket size) correlate with `present/m` or `missing`. If confirmed by data, pass the clean deterministic statistic as input context to the LLM — never hardcode semantic drop/rename rules in code.
3. **Plateau -> External Research -> Next Experiment:**
   - When 2–3 targeted generic prompt edits stop moving `F1`, `pass^m`, `gap`, or `ARI`, **stop guessing** and search external literature and engineering case studies for the exact failure class (e.g., *long-list attention dilution / blocking & ordering*, *pairwise vs listwise comparison*, *critic oscillation / scope-lock*, *cross-family judge bias*, *embedding pre-clustering*, *bucket-size bounds*).
   - Translate the strongest candidate approaches into 2–3 ranked, AQVEN-compliant experiment proposals, each naming: **target metric**, **expected mechanism**, **cost/risk trade-off**, and **cheapest validation tier** (micro-A/B -> `--smoke` -> `--full` -> `stabilize`).
4. **Write a falsifiable thesis before editing (`aqven_note_add({ runId, text })` or `aqven note --run <prevRunId>`):**
   > *"In run `<runId>`, 4/12 items (`item-7`, `item-12`, …) merged distinct categories because `categoryEnum` lacked boundary rules between X and Y. Hypothesis: clarifying `categoryEnum` descriptions will eliminate these 4 merges without increasing false splits on the remaining 8 items."*
5. **Prompt-edit preservation rule:** Before modifying `prompt.ts`, diff against the previous version and list every verified constraint carried forward so earlier fixes never silently vanish during rewording.

## Reporting Format to the Owner

Keep updates concise and evidence-first:
1. **Run & setup:** `<runId>` / `<pipelineRunId>` (`probe@vN`, dataset slice, `LanguageModelV3` + pinned provider, `$cost`, duration).
2. **Outcome vs baseline:** Primary metric & Golden diff (`+X / -Y` items) or per-stage funnel/rollup, check statuses, any HITL/flaky/infra issues.
3. **Root cause from traces:** 1–2 concrete item IDs showing *why* remaining failures happened.
4. **Proposed single next step (or 2–3 options with trade-offs):** Wait for owner approval when crossing a gate (Golden fork, model swap, workflow escalation, or full/stability/campaign run).
