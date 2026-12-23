---
name: aqven-docs
description: Looks up authoritative documentation and TypeScript contracts across AQVEN (@aqven/*), VoltAgent (@voltagent/core), AI SDK (ai LanguageModelV3), Zod, and data/media libraries (remeda, sharp, etc.). Use first whenever unsure of an API, checking what VoltAgent or installed dependencies already provide natively, choosing a data-manipulation library instead of hand-rolled loops, or resuming after context compaction.
---

# Project & Dependency Documentation Lookup (`aqven-docs`)

## MUST

1. **Check AQVEN + VoltAgent + installed dependencies before writing custom code:** Never reinvent retries, fallback chains, guardrails, workflow/pipeline checkpoints, HITL suspension, message formatting, or collection algorithms that `@aqven/*`, `@voltagent/core`, `ai`, `zod`, or `remeda` already provide natively.
2. **Verify against the exact installed version (`node_modules/` & local docs) — never guess from memory:** Training-cutoff memory frequently confuses Zod v3 vs v4, AI SDK v4 vs v6 (`LanguageModelV3`, server-side `ProviderTool`), or VoltAgent v1 vs v2. Inspect local bundled docs and `.d.ts` files first.
3. **Prefer proven data & media libraries over hand-rolled imperative code:** Use `remeda` for collection pipelines and dedicated media/document libraries in `prepareInput` / `prepareItems` rather than writing ad-hoc `reduce` loops, regex parsers, or raw byte hacks.
4. **Reload the stage skill + relevant doc page after context compaction** before editing probes, pipelines, schemas, or agents.

---

## Layer 1: AQVEN Platform Documentation (`@aqven/*`)

Lookup order:
1. **Installed single-file reference:** `node_modules/@aqven/docs/llm.txt` (or `packages/docs/llm.txt` inside the AQVEN monorepo)
2. **Published AI-ready docs:** `https://aqvenstudio.com/llms.txt` -> `https://aqvenstudio.com/llms/<path>.md` (full bundle: `/llms-full.txt`)
3. **Exact TS types:** `node_modules/@aqven/{core,patterns,matching,runtime,shared}`

| Task | AQVEN doc page (`/llms/<path>.md`) | Companion skill |
|---|---|---|
| Architecture, Probes vs Workflows vs Pipelines, VoltAgent boundary | `start/architecture.md`, `start/mental-model.md`, `core/workflows-and-probes.md` | `aqven-loop` |
| Quickstart, `$0` validation, first iteration | `start/quickstart.md`, `start/first-iteration.md` | `aqven-loop` |
| Zod contracts (`promptedEnum`, `allowedField`, `withCompleteness`, `mediaPath`/`mediaUrl`/`mediaBase64`/`contentText`/`withContent`) | `core/schemas.md`, `core/llm-failure-modes.md` | `aqven-build` |
| Agents (`LanguageModelV3`, fallback lists, `ProviderTool`), prompts, inferences, `buildInterleavedMediaMessages` | `core/agents-prompts-inferences.md` | `aqven-models`, `aqven-build` |
| Matchers (`identifierSafeEmbeddingMatcher`, `aliasField`) & L3 merge/shard/schedule helpers (`validateMergeGraph`, `resolveMergeGraph`, `packMergeShards`, `validateScheduleSlots`) | `core/extensibility.md`, `workflows/matching-and-merge.md` | `aqven-build` |
| Escalation ladder (`andAgent`, `andForEach`, `andMerge`, `andCriticLoop`, `andDivergent`) | `workflows/index.md`, `workflows/batching.md`, `workflows/critic-loop.md`, `workflows/divergent.md` | `aqven-build` |
| Multi-probe `definePipeline` (`pipelines/<name>/pipeline.ts`), stage `onCheckFail` gates, HITL `suspend`/`resume`, `retryPipelineRun` (`--force-danger`) | `workflows/assembling-pipelines.md` | `aqven-build`, `aqven-loop`, `aqven-debug` |
| Asynchronous Batch Inference (`--batch` / `--batch-detach`, `BatchTransport`, `batch.stageMedia`, `waiting_batch`, `aqven batch *`, economic ROI gate) | `workflows/batch-inference.md` | `aqven-loop`, `aqven-models`, `aqven-debug` |
| Relational `check.*` & `metric.*` algebras, pipeline stage rollups, Golden benchmarks, `pass^m` stability, `--matrix` | `evaluate/checks-and-metrics.md`, `evaluate/golden-datasets.md`, `evaluate/stability.md`, `evaluate/experiments-and-gates.md` | `aqven-evaluate` |
| `aqven.config.ts` (`LlmQueue` `p-queue` strategies, `workflows.maxInFlight`), CLI (`pipeline`, `resume`), HITL REST endpoints & MCP tools | `tooling/config-and-queues.md`, `tooling/cli-debugging.md`, `reference/cli.md`, `reference/mcp.md`, `reference/diagnostics.md` | `aqven-models`, `aqven-debug` |

### First-Stop `@aqven/*` Native Exports & Interfaces (Check Before Hand-Rolling!)
- **`@aqven/core`:** `classifyError`, `PlatformError`, deterministic non-retryable error classes (`ContentBlockedError` / `"content_blocked"`, `ContextLengthExceededError` / `"context_length_exceeded"`, `InvalidRequestError` / `"invalid_request"`, `AbortRunError`), and retryable transient classes (`RateLimitedError`, `ProviderUnavailableError`, `UpstreamServerError`, `AttemptTimeoutError`, `NetworkError`, `OutputTruncatedError`, `SchemaValidationError`, `OutputParseError`).
- **`@aqven/patterns`:** `defineAgent`, `definePrompt`, `defineInference`, `defineWorkflow`, `createWorkflowChain`, `createStepSuspendController`, `isWorkflowControlSignal`, `isWorkflowSuspendedSignal`, `deduplicateTools` (auto-normalizes AI SDK v6 server-side `ProviderTool` descriptors omitting `.name`), `promptedEnum`, `allowedField`, `withCompleteness`, `mediaPath`, `mediaUrl`, `mediaBase64`, `contentText`, `withContent`, `buildInterleavedMediaMessages`, `assessImageQuality`, `assessImageQualityFromGrayscale`, `readImageHeaderDimensions`, `computeVisibleAspectDimensions`, `classifyImageOrientation`, `validateMergeGraph`, `resolveMergeGraph`, `packMergeShards`, `selectCrossShardGroups`, `uniqueByKey`, `pickMostFrequent`, `parseHhMmToMinute`, `formatMinuteToHhMm`, `validateScheduleSlots`.
- **`@aqven/matching`:** `identifierSafeEmbeddingMatcher`, `aliasField`, `surfaceFormsOf`, `features`, `by`, `withNullish`, `arrayMatcher`, `exactMatcher`, `normalizedMatcher`, `embeddingMatcher`.
- **`@aqven/runtime`:**
  - **Probes & Pipelines:** `defineProbe`, `definePipeline` (`chain.andProbe`, `chain.andAll`, `chain.andPipeline`, `chain.andThen`), `validatePipelineDefinition`, `selfTestPipeline`, `runPipeline`, `resumePipelineHitl`, `retryPipelineRun` (`forceDanger` / `--force-danger`), `StageBlockedError`.
  - **Async Batch Inference:** `BatchTransport`, `BatchTransportCapabilities`, `AqvenBatchConfig`, `BatchMediaStager`, `BatchRouteRule` (`providerPin`, `fallbackProviderPins`), `createHttpBatchTransport`, `createMockBatchTransport`, `validatePipelineBatchReadiness`, `inspectZodMediaFields`, `evaluateMediaFieldOnTransport`, `selfTestPipelineBatch`, `syncPipelineBatches`, `retryFailedBatchJob`, `candidateProvidersForModel`, `hasUnrecoveredFailedBatchItems`, `isBatchPendingSignal`, plus HITL operator guidance (`withOperatorGuidance`, `injectOperatorGuidanceIntoModelMessages`).
  - **Models & Queues:** `defineAqvenConfig`, `LlmQueue` (`strategy: "auto" | "max" | "fixed"`), `wrapEmbedderWithQueue`, `resolveWorkflowMaxInFlight`, `serializeModelSpec` & `resolveProviderRouteKey` (secret-free AI SDK `LanguageModelV3` inspection & route-lane resolution).
  - **Evaluation:** `check` (`coverage`, `everyItem`, `cardinality`, `uniqueBy`, `foreignKey`, `functionalDependency`, `implication`, `groundedQuote`, `setCover`, `attempts`), `metric` (`errorRate`, `retryRate`, `scalar`, `ratio`, `distribution`, `funnel`, `stats`, `violationRate`, `redundancy`, `fieldEcho`, `fillRate`, `verbosity`, `degeneration`, `categoryEntropy`, `quoteGrounding`).
- **Pipeline, Async Batch, HITL & Checkpoint Recovery Surfaces:**
  - **MCP Tools:** `aqven_pipelines_list`, `aqven_pipeline_get`, `aqven_pipeline_run_get`, `aqven_pipeline_validate` (`checkBatch?: true` -> `batchReadiness`), `aqven_batches_list`, `aqven_batch_sync` (alongside probe/run/matrix tools `aqven_probe_validate`, `aqven_run_conclude`, `aqven_run_trace`, `aqven_step_get`, `aqven_step_query`, `aqven_attempt_content`, `aqven_matrix_get`, `aqven_matrix_compare`, `aqven_matrix_content`).
  - **CLI:** `aqven pipelines`, `aqven pipeline validate <id> [--batch] [--json]`, `aqven pipeline test <id> --dataset <path> [--auto-action <name>] [--batch] [--simulate-disconnect]`, `aqven pipeline run <id> --dataset <path> [--smoke N|--full] [--batch|--batch-detach]`, `aqven batch list [--pipeline-run <id>] [--active] [--json]`, `aqven batch sync [--pipeline-run <id>] [--batch <id>] [--no-resume] [--json]`, `aqven batch retry <batch-job-id> [--provider <slug>|--auto-provider|--fallback-sync] [--json]`, `aqven batch cancel <batch-job-id>`, `aqven pipeline resume <pipeline-run-id> --action <name> [--resume-data <json>] [--stage <id>] [--reason <code>] [--items k1,k2]`, `aqven pipeline retry <pipeline-run-id> [--stage <id>] [--items k1,k2] [--model <id>] [--force-danger]`, `aqven resume <run-id> [--action <name>] [--step <id>] [--restart] [--force-danger]`.
  - **Studio REST API:** `GET /api/pipelines/:id/batch-readiness`, `GET /api/batches`, `GET /api/batches/notifications`, `POST /api/batches/sync`, `POST /api/batches/:id/retry`, `POST /api/batches/:id/cancel`, `GET /api/hitl/notifications`, `POST /api/pipeline-runs/:id/hitl/resume`, `POST /api/pipeline-runs/:id/retry`, `POST /api/runs/:id/hitl/resume`, `POST /api/runs/:id/resume`.

---

## Layer 2: VoltAgent Capabilities (`@voltagent/core`)

**`@voltagent/core` ships version-matched documentation directly inside `node_modules/@voltagent/core/docs/`!**
Always inspect `node_modules/@voltagent/core/docs/` before building custom agent/workflow infrastructure:

| Need | Where to read in `node_modules/@voltagent/core/docs/` |
|---|---|
| Workflow chains (`createWorkflowChain`, `.andThen`, `.andAll`, `.andRace`, `suspend`/`resume`, state) | `workflows/` |
| Agent options, instructions, model fallback entries, memory, dynamic context, hooks, subagents | `agents/` |
| Built-in input/output guardrails (PII redaction, prompt-injection defense, moderation, custom guardrails) | `guardrails/` |
| Embedding adapters (`AiSdkEmbeddingAdapter`), vector stores, chunkers, retrievers | `rag/`, `models-docs/` |
| Tool definitions, `ProviderTool`, tool routing, approval gates, workspaces | `tools/`, `workspaces/` |
| Logging, OpenTelemetry spans, server deployment (`@voltagent/server-hono`) | `observability/`, `deployment-docs/` |

---

## Layer 3: Core Runtime Dependencies (`ai`, `zod`)

Inspect exact installed TypeScript definitions in `node_modules/` whenever wiring `LanguageModelV3` instances, multimodal payloads, provider tools/options, or schemas:

- **AI SDK v6 (`node_modules/ai/dist/index.d.ts`, `@ai-sdk/provider`, & provider packages):**
  - `LanguageModelV3` instances (`@openrouter/ai-sdk-provider`, `@ai-sdk/openai`, `@ai-sdk/anthropic`, `@ai-sdk/google`, `@ai-sdk/openai-compatible`, etc.), server-side provider tools (`{ type: "provider", id }`), multimodal `ModelMessage` parts (`TextPart`, `ImagePart`, `FilePart` for PDFs/audio/video), `providerOptions`, `LanguageModelUsage`, and `FinishReason`.
- **Zod v4 (`node_modules/zod/`):**
  - JSON-serializable schema primitives (`z.object(...).strict()`, `z.discriminatedUnion`, `z.array`, `z.enum`), `.meta()` / `.describe()`. Remember: workflow, HITL `suspendSchema`/`resumeSchema`, & LLM schemas must stay JSON-representable (no `z.date()`, `z.map()`, `z.set()`, `z.transform()`).

---

## Layer 4: Use Proven Data & Media Libraries (Do Not Hand-Roll)

1. **Collection & Data Transforms -> `remeda` (`import * as R from "remeda"`):**
   - **Rule:** Never write imperative `for` loops, nested `.reduce(...)` accumulators, or manual `new Map()` grouping in probe, pipeline `adapt`, mapping, or evaluation code when a typed `remeda` function expresses it cleanly.
   - Standard toolkit (check `node_modules/remeda/dist/` for exact signatures):
     - Indexing & deduplication: `R.indexBy`, `R.unique`, `R.uniqueBy`
     - Grouping & counting: `R.groupBy`, `R.countBy`, `R.partition`, `R.entries`, `R.mapValues`
     - Aggregation & slicing: `R.sumBy`, `R.firstBy`, `R.sortBy`, `R.chunk`, `R.flatMap`, `R.pipe`
2. **Deterministic Media, Document & Table Preparation (in `prepareInput` / `prepareItems` or project scripts):**
   - Before writing fragile custom parsers, check `package.json` for installed libraries or propose standard, well-typed packages to the owner (verifying their docs/types first):
     - **Images:** `sharp` (EXIF auto-orientation `.rotate()`, metadata inspection, lossless cropping, format conversion)
     - **PDFs / Documents:** `pdfjs-dist` / `pdftoppm` (page count, text-layer check, per-page rendering)
     - **Audio / Video:** `ffprobe` / `ffmpeg` (codec, duration, fps, channel layout, silence/scene slicing)
     - **Tables / CSV:** `csv-parse` / `papaparse` (typed headers, locale decimals, ragged-row checks)
