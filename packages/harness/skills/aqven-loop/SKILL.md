---
name: aqven-loop
description: Drives the AQVEN hypothesis-driven engineering loop from task decomposition to production: slicing workflows into sequential probes, formulating falsifiable single-variable hypotheses from traces, enforcing smoke and owner approval gates, and preventing semantic hardcoding. Use first when starting or resuming any AQVEN task, planning iterations, or reporting results.
---

# AQVEN Engineering Loop & Decision Protocol (`aqven-loop`)

## MUST (Non-Negotiable Invariants)

1. **Sequential step discipline:** Decompose a business process into small `Input -> Output` probes, and finish **Step `N` to production quality before starting Step `N+1`**. Downstream steps depend on real upstream output shapes and error modes.
2. **One variable per iteration:** Change **at most one axis** per run (`schema` | `prompt` | `model/provider` | `workflow shape` | `dataset`). Bundled edits make metric deltas unattributable.
3. **Zero deterministic semantic rewriting in AI workflows:** Never write post-processing code that renames canonical entities, strips/inserts domain words, or deduplicates semantic strings by regex/equality to hide model mistakes. Code owns validation, ID conservation, counts, and deterministic math (`remeda`); semantic naming and merge decisions belong to prompts, matchers, and models.
4. **Semantic quality over exact string matching:** Naming variants are acceptable unless downstream code keys on an enum/ID. Optimize for semantic coverage, zero invented/hallucinated entities, and stable keep/drop/merge decisions across runs — never overfit prompts just to mimic exact Golden wording.
5. **Library & reusable helpers stay 100% domain/language agnostic:** Domain rules live only inside the specific probe (`probes/<name>/`), never in shared utilities.
6. **Free checks before paid tokens; smoke gate before scale:** Always run `$0` `probe validate` + `$0` `probe test` (mock) -> small paid `--smoke` (3–10 items). **Never launch `stabilize` or a full dataset run without explicit owner review and approval of the latest smoke** on that exact probe + dataset.
7. **Resume, do not restart:** When a multi-step run aborts on a transient provider/network failure, resume from the failed step checkpoint (`--resume`) rather than re-paying completed upstream steps.
8. **Respect scope limits:** When the owner says *"discuss options first"*, *"keep it simple"*, or *"do not edit yet"*, write zero probe changes and launch zero paid runs — present options with trade-offs and wait.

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
- **Over-decomposition** (`> 5–7` sequential LLM calls) losing holistic context and compounding errors.
- **Self-critique loop without an external signal or asymmetric model** (degrades accuracy via shared blind spots).
- **Divergence (`best-of-N`) against systematic prompt bias** (multiplies cost without fixing correlated errors).
- **"Schema valid = accurate" fallacy** (99% valid JSON regularly hides 10–20% semantic errors without Golden/trace review).

---

## The 6-Stage Engineering Cycle

| Stage | Action | Exit Criterion |
|---|---|---|
| **0. Wire ($0)** | Write minimal probe (`schema.ts`, `prompt.ts`, `inferences.ts`, `workflow.ts`, `probe.ts`). Run `aqven probe validate <id>` and `aqven probe test <id> --dataset <path>`. | `0` errors, warnings reviewed, mock selftest green (`$0.00` spent). |
| **1. Cold-Start Look** | Run `aqven run <id> --dataset <path> --smoke 5`. Inspect real rendered prompts + raw model replies via `aqven_run_trace` / `aqven_step_get` (`aqven-debug`). | Real input noise, length, format, and initial failure modes observed in traces (never guessed before running). |
| **2. Golden v1** | Generate review queue (`aqven golden queue --run <runId>`), propose keep/drop/fix + rationale per item, **get human confirmation**, then `ingest -> build -> approve`. | Frozen Golden v1 benchmark approved by the owner (`aqven-evaluate`). |
| **3. Hypothesis Loop** | Run `aqven conclude <runId>` + read `aqven history <probeId>`. Classify failures from traces -> rank by risk -> record `aqven note` -> change **1 variable** -> run `--smoke`. | Every run has a recorded note (`evidence + falsifiable hypothesis + 1 changed variable`) before the next run starts. |
| **4. Smoke Gate** | Run `aqven compare --run <runId> --golden <set>`. Present metric delta, cost, latency, and concrete item diffs to the owner. Adjudicate disagreements (fix probe vs `golden fork` vs fix check). | Owner explicitly accepts the smoke result and authorizes full/stability run. |
| **5. Prove & Ship** | Run full dataset + repeated-run stability (`aqven stabilize <id> ...`, e.g. 5–10 repeats). Verify `pass^m`, `infra_error_rate`, cost, and latency. Import `probe.workflow` into production pipeline. | Consecutive clean runs, `pass^m` & Golden match within target, owner signs off -> unlock Step `N+1`. |

---

## How to Formulate & Order Hypotheses

Never "tweak the prompt and hope." After reading `conclude` + failing attempt traces:

1. **Separate bug classes first (`aqven-debug`):**
   - *Wiring / Bug in code* (missing item in rendered prompt, bad selector) -> fix code immediately; no experiment needed.
   - *Specification gap* (prompt/schema never stated how to handle edge case `X`, or lacked `cannot_tell` / `other`) -> tighten schema/enum description once.
   - *Provider / Model bottleneck* (`finish_reason: length`, `429`, slow upstream, `int4` schema drift) -> fix in `aqven-models`.
   - *Generalization ceiling* (clear spec + clean input, yet single call still confuses or drops items) -> form an explicit hypothesis.
2. **Rank hypotheses by Risk × Impact:**
   - Test the assumption that could invalidate the architecture first, then order by failure count × downstream harm.
3. **Write a falsifiable thesis before editing (`aqven note --run <prevRunId>`):**
   > *"In run `<runId>`, 4/12 items (`item-7`, `item-12`, …) merged distinct categories because `categoryEnum` lacked boundary rules between X and Y. Hypothesis: clarifying `categoryEnum` descriptions will eliminate these 4 merges without increasing false splits on the remaining 8 items."*
4. **Prompt-edit preservation rule:** Before modifying `prompt.ts`, diff against the previous version and list every verified constraint carried forward so earlier fixes never silently vanish during rewording.

## Reporting Format to the Owner

Keep updates concise and evidence-first:
1. **Run & setup:** `<runId>` (`probe@vN`, dataset slice, model + pinned provider, `$cost`, duration).
2. **Outcome vs baseline:** Primary metric & Golden diff (`+X / -Y` items), check statuses, any flaky/infra issues.
3. **Root cause from traces:** 1–2 concrete item IDs showing *why* remaining failures happened.
4. **Proposed single next step (or 2–3 options with trade-offs):** Wait for owner approval when crossing a gate (Golden fork, model swap, workflow escalation, or full/stability run).
