# Project agent instructions

## UI dev server

- NEVER run the UI via your own background shell or `pkill -f "cli.ts ui"` — session-bound processes die when your session ends and pattern-pkill kills instances you do not own (owner incident 2026-11-21). Use `scripts/ui-dev.sh [start|stop|status|restart]` for the SSR UI and `scripts/api-dev.sh [start|stop|status|restart]` for the standalone JSON API — both are session-independent and run `tsx watch` for real runtime/probe hot reload (pidfile + logs). Studio Vite HMR is separate.

## UI rendering rules

- No hardcoded data truncation in library/report/API layers (owner rule 2026-11-23): caps like `slice(0, 25)` on enums, allowed sets, report lists are bugs — 100 or 200 values must work. Top-N is allowed only in display (UI/CLI) with explicit full access (expand, "showing N of M", `--json`, downloadable file).

- Never hardcode domain/enum literals in UI or rendering code (verdicts, run/step/attempt/check statuses, kinds, stability states). Derive filters, counts, labels and badge tones from the single source of truth: `packages/db/src/enums.ts` (VERDICTS, RUN_STATUSES, etc., re-exported from `@aqven/db`). Unknown values must render as a neutral badge with the raw value — never silently dropped (owner decision 2026-11-21).

- No hardcoded entity/kind filters anywhere (derive, mapper, UI): the compared universe, field list and kinds come data-first from the probe's TypeScript declaration (stability spec compare rules/itemSetup, output schemas enums/allowedField, golden adapter). If the probe schema changes, derive and UI adapt without code edits; never filter rows by literals like 'zone'/'group' (owner decision 2026-11-25, @344).

- **Library is AGNOSTIC (permanent, owner @507/@509 2026-11-25)**: no language/domain/niche-specific literals in shared/platform code (packages/runtime, packages/patterns, packages/core). Support ALL languages, cases, niches. Domain/language rules live ONLY in the specific probe's TS config (probes/*), never in the library. Generic mechanics (Unicode-aware extraction, discriminator hooks) in the library; dictionaries in the probe. When building ANY library/framework: never target a specific domain/language/case.

## LLM probe experiment harness

- NEVER launch `aqven stabilize` (stability matrix) without the owner's explicit personal review/acceptance of the latest smoke for that probe+dataset. A green smoke is not an approval (owner rule 2026-11-22). The same applies to any new full dataset run. Present the smoke result and wait for explicit acceptance.
- Before changing a probe prompt, read the relevant experiment notes and quality metrics documentation in the project. Carry forward verified prompt invariants; do not reconstruct a prompt from memory and silently drop earlier rules.
- NEVER deterministically rewrite semantic strings or deduplicate LLM output in an AI workflow (owner rule 2026-11-26): no post-processing that renames canonical entities, inserts/removes words, or merges by string equality. The workflow must generalize across thousands of documents and domain records. Deterministic mechanics are limited to validation/coverage, ID expansion, evidence conservation and execution; semantic naming and dedup decisions belong to the AI/prompt/model. If prompt iterations plateau, stop and rethink the AI architecture — never hide semantic errors with string rewriting.
- Exact canonical wording is NOT the quality target (owner decision 2026-11-26): naming variants are acceptable. Evaluate semantic coverage, absence of unsupported extra entities, and stable keep/drop/merge decisions across runs. An exact-name mismatch alone is not a product defect; never optimize the prompt merely to make golden strings match.
- For every prompt experiment, record the hypothesis, prompt/version change, exact input artifact or source selection, output artifact, raw/parsed LLM output, metrics, semantic review, and resulting decision. Preserve prior runs; never overwrite their artifacts.
- Golden datasets are evaluation references only, never inference input or a hidden list of allowed names.
- Start with a small smoke and one relevant automated check. Expand or run the full dataset only after reviewing the smoke and explicitly deciding to continue.
- One change per iteration, then verify everything before the next change (owner rule 2026-11-27): run the library checks, metrics and matches; for a full run, compare against the Golden Dataset. If anything diverges, stop and determine whether the cause is the dataset, prompt, workflow or evaluation by inspecting traces, logs and every attempt. Do not proceed to another change until the checks pass.
