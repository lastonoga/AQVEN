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
