---
title: Diagnostic & error code catalog
description: Lookup table for static probe validate warnings and errors, deterministic probe test mock assertions, and runtime PlatformError classifications.
---

## 1. Static `aqven probe validate` codes (`0` LLM calls)

| Code | Severity | Meaning & fix |
|---|---|---|
| `prompt-missing-var` / `prompt-unused-var` | ERROR / WARN | Align `definePrompt` template `{{var}}` placeholders with `vars`. |
| `prompt-no-placeholders` / `prompt-malformed-braces` | WARN | Fix missing placeholders on non-empty input or malformed `{{ var }}` / `{{{var}}}` syntax. |
| `agent-contract` | ERROR | Set both non-empty `model` and `instructions` on `defineAgent`. |
| `allowed-set-mismatch` / `universe-ref-missing` | ERROR | Keep `allowedField("x")`, `allowedSets.x`, and `withCompleteness` universe aligned. |
| `prompted-enum-collision` / `prompted-enum-blank-desc` | ERROR / WARN | Resolve conflicting entries for shared `promptedEnum` names and fill blank descriptions. |
| `bare-enum-in-output` / `output-object-not-strict` / `prompted-enum-duplicated` | WARN | Replace bare `z.enum` with `promptedEnum`, add `.strict()` to output objects, and remove hand-copied enum lists from prompts. |
| `schema-json-unrepresentable` / `non-durable-workflow-schema` | ERROR / WARN | Use JSON-serializable Zod types only (avoid `z.date()`, `z.map()`, `z.set()`, `z.transform()`). |
| `unused-inference` / `duplicate-step-id` / `invalid-resume-step` / `workflow-dry-build` | WARN / ERROR | Wire declared inferences, ensure unique step IDs, verify `resume.stepId`, and fix dry-build throws. |
| `missing-embedder-resource` | ERROR | Wire `resources.embedder` in `aqven.config.ts` (or `probe.stability.embedder`) when using deferred `embeddingMatcher()`. |
| `workflow-config-invalid` / `no-dead-project-config` | ERROR / WARN | Ensure `aqven.config.ts` matches `workflow.config` and drop unconsumed config keys. |
| `critic-loop-unbounded` / `critic-same-as-writer` / `divergent-writers-check` | ERROR / WARN | Bound `andCriticLoop`, use orthogonal critic instructions, and provide >= 2 distinct writers in `andDivergent`. |
| `matcher-threshold-range` / `stability-fields` / `golden-alignment` / `evaluate-contract` | ERROR / WARN | Keep thresholds in `[0, 1]`, align `stability.fields`/`identity`/`golden`, and declare checks + one `primary: true` metric. |

## 2. Mock `aqven probe test` assertions

Runs on a deterministic mock model in an isolated temp DB and verifies:
`run-completed`, `attempts-exist`, `steps-journaled`, `non-empty-result`, `input-coverage`, `request-contains-item`, `observed-model`, `structured-output`, `retry-rows` (with `--chaos`), `checks-declared`, `prompt-deterministic`, `no-unresolved-placeholders`, `prompted-enums-delivered`, `allowed-sets-healthy`, and `result-matches-schema`.

## 3. Runtime `PlatformError` classes (`@aqven/core`)

`rate_limited`, `provider_unavailable`, `upstream_error`, `timeout`, `network`, `abort`, `schema_validation`, `parse`, `unknown`.
