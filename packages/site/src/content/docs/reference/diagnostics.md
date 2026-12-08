---
title: Diagnostic & error code catalog
description: Lookup table for static probe validate and pipeline validate diagnostics, deterministic mock test assertions, and runtime PlatformError classifications.
---

## 1. Static `aqven probe validate` codes (`0` LLM calls)

| Code | Severity | Meaning & fix |
|---|---|---|
| `prompt-missing-var` / `prompt-unused-var` | ERROR / WARN | Align `definePrompt` template `{{var}}` placeholders with `vars`. |
| `prompt-no-placeholders` / `prompt-malformed-braces` | WARN | Fix missing placeholders on non-empty input or malformed `{{ var }}` / `{{{var}}}` syntax. |
| `agent-contract` | ERROR | Set both non-empty `model` (`LanguageModelV3`, fallback array, or router ID) and `instructions` on `defineAgent`. |
| `allowed-set-mismatch` / `universe-ref-missing` | ERROR | Keep `allowedField("x")`, `allowedSets.x`, and `withCompleteness` universe aligned. |
| `prompted-enum-collision` / `prompted-enum-blank-desc` | ERROR / WARN | Resolve conflicting entries for shared `promptedEnum` names and fill blank descriptions. |
| `bare-enum-in-output` / `output-object-not-strict` / `prompted-enum-duplicated` | WARN | Replace bare `z.enum` with `promptedEnum`, add `.strict()` to output objects, and remove hand-copied enum lists from prompts. |
| `schema-json-unrepresentable` / `non-durable-workflow-schema` | ERROR / WARN | Use JSON-serializable Zod types only (avoid `z.date()`, `z.map()`, `z.set()`, `z.transform()`). |
| `unused-inference` / `duplicate-step-id` / `invalid-resume-step` / `workflow-dry-build` | WARN / ERROR | Wire declared inferences, ensure unique step IDs, verify `resume.stepId`, and fix dry-build throws. |
| `missing-embedder-resource` | ERROR | Wire `resources.embedder` in `aqven.config.ts` (or `probe.stability.embedder`) when using deferred `embeddingMatcher()`. |
| `workflow-config-invalid` / `no-dead-project-config` | ERROR / WARN | Ensure `aqven.config.ts` matches `workflow.config` and drop unconsumed config keys. |
| `critic-loop-unbounded` / `critic-same-as-writer` / `divergent-writers-check` | ERROR / WARN | Bound `andCriticLoop`, use orthogonal critic instructions, and provide >= 2 distinct writers in `andDivergent`. |
| `matcher-threshold-range` / `stability-fields` / `golden-alignment` / `evaluate-contract` | ERROR / WARN | Keep thresholds in `[0, 1]`, align `stability.fields`/`identity`/`golden`, and declare checks + one `primary: true` metric. |

## 2. Static `aqven pipeline validate` & retry guard codes (`0` LLM calls)

| Code | Severity | Meaning & fix |
|---|---|---|
| `PIPELINE_EMPTY_ID` | ERROR | Provide a non-empty string `id` on `definePipeline`. |
| `PIPELINE_NO_STAGES` | ERROR | Add at least one stage (`chain.andProbe`, `chain.andPipeline`, `chain.andAll`, or `chain.andThen`) in `build`. |
| `PIPELINE_INVALID_MODE` | ERROR | Set `execution.mode` to `"settle"`, `"fail_fast"`, or `"auto"`. |
| `PIPELINE_INVALID_CHECK_POLICY` | ERROR | Set `onCheckFail` to `"block"`, `"suspend"`, or `"continue"`. |
| `PIPELINE_DUPLICATE_STAGE_ID` | ERROR | Two nodes in the compiled Stage DAG share an ID; pass `{ id: "..." }` when reusing the same probe across multiple stages. |
| `PIPELINE_STAGE_MISSING_WORKFLOW` | ERROR | Referenced stage probe is missing `workflow` / `build()`. |
| `PIPELINE_STAGE_NO_EVALUATE` | WARN | Stage probe declares no `evaluate` checks/metrics; add stage invariants so `onCheckFail` and quantile rollups can monitor the stage. |
| `PIPELINE_EMPTY_AND_ALL` | ERROR | `chain.andAll({ id, branches })` must declare at least one non-empty branch. |
| `PIPELINE_HASH_MISMATCH` | HTTP `409` / CLI guard | Pipeline or child probe source changed since the campaign ran; verify upstream checkpoint schema compatibility before passing `--force-danger` (`forceDanger: true`). |

## 3. Static `aqven pipeline validate --batch` readiness codes (`0` LLM calls)

| Code | Severity | Meaning & fix |
|---|---|---|
| `batch-not-configured` | ERROR | No `BatchTransport` entries are registered in `aqven.config.ts` (`batch.transports`); register at least one transport before running `--batch` or `--batch-detach`. |
| `batch-unknown-default-transport` | ERROR | `batch.defaultTransport` does not match any key or `transport.id` in `batch.transports`. |
| `batch-no-transport` | ERROR | Stage could not resolve a `BatchTransport`; configure `batch.transports` and `batch.defaultTransport` in `aqven.config.ts`. |
| `batch-unknown-route-transport` | ERROR | Matched `batch.routes[key].transport` references a transport key not registered in `batch.transports`. |
| `batch-route-disabled` | WARN / ERROR | Matched `batch.routes[key].enabled === false` (`WARN` under `onUnsupportedMedia: "fallback_sync"` as the stage falls back to sync `LlmQueue`; `ERROR` under `onUnsupportedMedia: "error"`). |
| `batch-structured-outputs-unsupported` | ERROR | Resolved `BatchTransport` declares `capabilities.structuredOutputs: false`, which cannot satisfy `defineInference` structured JSON output schemas. |
| `batch-unsupported-model` | ERROR | `transport.supportsModel(modelId, providerPin)` returned `false` for the stage's model route; map the route to a compatible transport or set `{ batch: false }` on the stage. |
| `batch-untyped-custom-messages` | WARN | Stage defines a custom `inference.messages` builder without Zod multimodal annotations (`mediaUrl`, `mediaPath`, `mediaBase64`, `withContent`), so static media readiness cannot inspect binary fields ahead of runtime. |
| `batch-media-sync-fallback` | WARN | Stage uses media unsupported by the transport (e.g., local binary payloads without `batch.stageMedia` on a URL-only transport) and will automatically execute via live `LlmQueue` (`onUnsupportedMedia: "fallback_sync"`). |
| `batch-unsupported-media` | ERROR | Same multimodal incompatibility as `batch-media-sync-fallback`, promoted to a hard pre-flight error because `batch.onUnsupportedMedia === "error"`; configure `batch.stageMedia`, use `mediaUrl()`, or switch to `"fallback_sync"`. |

## 4. Mock `aqven probe test` & `aqven pipeline test` assertions (`0` live tokens)

Runs against deterministic mock models in an isolated temp DB and verifies:
`run-completed`, `attempts-exist`, `steps-journaled`, `non-empty-result`, `input-coverage`, `request-contains-item`, `observed-model`, `structured-output`, `retry-rows` (with `--chaos`), `checks-declared`, `prompt-deterministic`, `no-unresolved-placeholders`, `prompted-enums-delivered`, `allowed-sets-healthy`, `result-matches-schema`, end-to-end multi-stage DAG handoffs (`--auto-action` for HITL checkpoints), and multi-poll asynchronous `BatchTransport` wave persistence + detached `waiting_batch` resumption (`--batch --simulate-disconnect`).

## 5. Runtime `PlatformError` classes (`@aqven/core`)

| `ErrorClass` | `retryable` (same model) | Model fallback (`llm_fallback`) | Typical upstream signals |
|---|---|---|---|
| `rate_limited` | `true` (respects `Retry-After` & `LlmQueue` head-of-line replay) | Yes (after retry budget) | HTTP `429`, `RESOURCE_EXHAUSTED`, Cloudflare `Error 1015`. |
| `provider_unavailable` | `true` | Yes | `"No allowed providers"`, `"No endpoints found"`, `model_not_ready`. |
| `upstream_error` | `true` (feeds route circuit breaker) | Yes | HTTP `500`/`502`/`503`, `529 Overloaded`, Cloudflare `520–530`, Envoy `disconnect/reset before headers`. |
| `timeout` | `true` | Yes | `attemptTimeoutMs`, HTTP `408`/`504`, Cloudflare `524`, `UND_ERR_*_TIMEOUT`. |
| `network` | `true` | Yes | `ECONNRESET`, `fetch failed`, Node/Undici `terminated`, `other side closed`, `UND_ERR_SOCKET`, `ERR_HTTP2_GOAWAY_SESSION`. |
| `content_blocked` | **`false`** (`0` wasted retries on blocking model) | **Immediate** | `PROHIBITED_CONTENT`, `IMAGE_SAFETY`, `content_filter`, `ResponsibleAIPolicyViolation`, moderation policy blocks. |
| `context_length_exceeded` | **`false`** | **Immediate** | HTTP `413`, `context_length_exceeded`, maximum context window overflow. |
| `invalid_request` | **`false`** | **Immediate** | `invalid_api_key`, unsupported media/modality, deterministic `4xx` parameter errors. |
| `schema_validation` / `parse` / `truncated` | `true` (paired with bounded inference `repair`) | Yes | `ZodError`, `AI_NoObjectGeneratedError`, `finishReason: "length"`. |
| `abort` | **`false`** | **`false`** | Intentional `SIGINT`/`SIGTERM` or Studio stop action (`AbortError`). |
| `unknown` | `true` | Yes | Unclassified transient errors. |
