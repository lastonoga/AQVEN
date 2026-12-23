---
name: aqven-build
description: Builds AQVEN schemas, prompts, inferences, workflows, custom matchers, multi-probe pipelines (definePipeline), and Human-in-the-Loop (HITL) suspension gates in TypeScript: promptedEnum, allowedField vs withCompleteness, evidence-gated workflow escalation (Level 1 single call to batching, merge, 2-step critic loop, and divergent), multimodal messages, remeda transforms, and durable pipeline DAGs. Use before creating or editing schemas/, probes/<name>/*.ts, pipelines/<name>/*.ts, or custom matchers.
---

# Building Schemas, Inferences, Workflows & Pipelines (`aqven-build`)

## MUST

1. **Start at Level 1 (1 LLM Call -> Inspect -> Instrument -> Improve):** Every probe starts as **one constrained `andAgent` call**. Run a small `--smoke` first, inspect the raw emitted items for duplicates, child bloat, field echo, verbosity, and unstable boundaries, and **lock in `probe.evaluate` metrics (`$0` `aqven evaluate recompute`) BEFORE tuning prompts or adding workflow steps**. Never build multi-agent loops, splitters, or divergent ensembles until instrumented trace evidence proves a single call hit a real ceiling.
2. **Derive deterministic facts in TypeScript (`remeda`), never in the LLM:** Never ask the model to compute character offsets, array lengths, sums, occurrence ordinals, or copy input text verbatim. Ask the model only for semantic choices + source IDs; compute everything else with `R.indexBy`, `R.groupBy`, `R.unique`, `R.countBy`, `R.sumBy`.
3. **Workflows and pipeline stages never perform file or network I/O:** Dataset loading/slicing belongs exclusively in `probe.prepareInput` and `pipeline.prepareItems` / `pipeline.prepareInput`. `defineWorkflow` and `definePipeline` take pure JSON-serializable inputs and return pure data so proven probes compose directly into multi-stage campaigns and production services.
4. **Declare enums once with `promptedEnum`:** Never hand-copy enum lists or descriptions into prompt templates — AQVEN injects `promptedEnum` values + descriptions automatically.
5. **Every output `z.object(...)` is `.strict()` and flat by default:** Only require fields decidable from the step's actual input; include explicit `"other"` or `"cannot_tell"` enum states instead of forcing guesses.

---

## Probe & Pipeline Folder Anatomy

Keep every probe and pipeline folder self-contained so AQVEN hashes revisions deterministically:

```text
probes/<probe-name>/
  schema.ts       # Input/output Zod schemas, promptedEnum, allowedField (single source of truth; types via z.infer)
  prompt.ts       # definePrompt({ template, vars }) — compile-time {{var}} checked
  inferences.ts   # 1-arg defineInference({ agent, input, prompt, messages?, tools?, allowedSets?, output, validate? })
  workflow.ts     # defineWorkflow({ id, name, input, result, config?, inferences, build })
  probe.ts        # export const probe = defineProbe({ workflow, prepareInput, stability, golden?, evaluate })

pipelines/<pipeline-name>/
  pipeline.ts     # export const pipeline = definePipeline({ id, version, input?, result?, prepareItems, execution?, build, evaluate? })
```

---

## Schema Contract Primitives (`@aqven/patterns`)

Know the exact invariant each primitive enforces — do not confuse or duplicate them:

| Primitive | What it guarantees | Typical usage |
|---|---|---|
| `promptedEnum(name, entries)` | Closed vocabulary with auto-injected prompt definitions. | `category: categoryEnum.schema` (include `"other"` / `"cannot_tell"` when real inputs vary). |
| `allowedField("itemId")` | **Subset (`output IDs ⊆ input IDs`)**: zero hallucinated/invented IDs. Already returns a `z.ZodString` (do **not** append `.pipe(z.string())`). | Paired with `allowedSets: { itemId: (input) => input.items.map((x) => x.id) }` on `defineInference`. |
| `withCompleteness(schema, { universe, refs })` | **Exact 1-to-1 cover (`output IDs = input IDs`)**: zero silent drops AND zero duplicates. | Wrap `defineInference({ output: withCompleteness(...) })` whenever every input item must be answered once. |
| `nonBlankString` | Rejects empty or whitespace-only strings. | Summaries, rationales, extracted labels. |
| `mediaPath(mime, opts?)` / `mediaUrl(mime, opts?)` / `mediaBase64(mime, opts?)` | Attaches `x-content` multimodal metadata (`image/*`, `video/*`, `audio/*`, `application/pdf`; `timeRange?: true` for `#t=start,end` / `#page=N`). `mediaBase64` automatically offloads payloads to `.aqven/blobs` on journal write! | Dataset/input media fields; omit `description` on fields passed to `renderSchemaFormat` when preserving existing prompt text. |
| `contentText(kind, opts?)` / `withContent(schema, meta)` | Marks `"markdown" | "code" | "plain"` strings (`language?`, `allowEmpty?`) or attaches `WithContentMeta` to existing `allowedField` / `z.object` schemas. | Rich Studio rendering; provider-strict JSON Schema sanitization strips `x-*` / unsupported keywords automatically before LLM calls. |
| `validate: ({ output, input }) => issues` | Cross-field deterministic business invariants triggering bounded auto-repair on failure. | Checking non-overlapping spans, `validateMergeGraph(output.decisions, spec)`, or evidence conservation. |

> **State-space caution:** Huge arrays × huge enums (`maxItems: 100` × 60 enum values) can exceed provider grammar limits (`OUTPUT_SCHEMA_REJECTED`). Keep enums sized to the real downstream decision (~5–15 values) or batch large `input_scaling` corpora via `andForEach`.

### JSON Schema Physics Checklist (Mandatory Before Saving `schema.ts`)
1. **`evidence` / `rationale` BEFORE `label` / `decision`:** Constrained decoding emits keys strictly left-to-right. Putting `label` first forces a zero-shot guess on token 1 and turns `rationale` into post-hoc rationalization (3–9 pp "Format Tax").
2. **Model the 5 states of an answer (`present`, `absent`, `cannot_tell`, `other`):** Never require a non-nullable field when the input may omit it (causes forced hallucination; use `.nullable()`). Separate `absent` from `cannot_tell` (illegible/cut-off input) and add `"other"` for real-world out-of-scope inputs. Ask about content directly — never *"Can you read this?"*.
3. **Depth & width ceilings:** Keep nesting `<= 2–3` levels (`4+` levels drop accuracy by `17–30+ pp`) and `<= 20` fields per step; build nested trees in TypeScript (`remeda`) after parsing.
4. **Empty-array (`[]`) permission:** Grammar automata bias models against closing `[]` immediately, causing phantom extractions on clean inputs. Always state *"Return `[]` when zero items match"* in `.describe(...)`.
5. **Portable unions:** Use `z.discriminatedUnion("<discriminator>", [...])` (e.g. `"type"` or `"action"`) with `z.literal(...)` tags (`anyOf` + discriminator; bare `oneOf` fails on OpenAI strict mode and is ignored by Gemini).
6. **Final vs Intermediate schemas:** Minimal fields apply to *final* outputs. When Step A feeds Step B, include the discriminating fields that separate Step B's confusion pairs (pilot on ~10 cases: fields constant on `>80%` of cases carry no signal).

---

## The Evidence-Gated Escalation Ladder (Inside a Probe)

**When to split steps (Lusser's Law: $0.95^5 \approx 77\%$, $0.95^{10} \approx 59\%$):** Split ONLY where uncertainty type changes (extraction -> classification -> judgment), where a deterministic gate checks the intermediate artifact, or where error cost / model tier changes. Never chain `> 5–7` sequential LLM steps without hard gates; do not split short homogeneous tasks that benefit from shared context.

Offer complex shapes as **options backed by an experiment** (and compare multi-call shapes against an **equal-budget baseline**), never as a default:

| Level | Combinator | Add ONLY when trace evidence shows… | Key rules & empirical bounds |
|---|---|---|---|
| **L1 (Default)** | `chain.andAgent({ id, inference, input?, map? })` | Baseline for ~80% of tasks. Always build and measure L1 first. | Use `andAgent` (there is no `andInference`). Keep deterministic mapping inside `map`. |
| **L2 (Scale)** | `chain.andForEach({ id, items, concurrency?, step, map })` | Output scales with input (`input_scaling`), long batches suffer context rot/tail drops, or multimodal assets risk VLM safety batch poisoning. | Text batch bounds: **`b ≈ 4–16`** simple, **`b < 8`** reasoning-heavy. Multimodal VLM safety: **`b = 1`** image per call over `LlmQueue` (`aqven-models`). |
| **L3 (Reconcile)** | `chain.andMerge({ items?, fields \| strategy, clustering?, output? })` | Parallel batches (L2) or divergent writers (L4) produce duplicate/overlapping semantic entities. | Use `@aqven/matching` (`identifierSafeEmbeddingMatcher`, `aliasField`) and `@aqven/patterns` graph/shard helpers (`packMergeShards`, `validateMergeGraph`, `resolveMergeGraph`, `selectCrossShardGroups`). Never deduplicate LLM concepts by naive string equality! |
| **L4a (Verify)** | `chain.andCriticLoop({ writer, critic, shouldStop, finalize, ... })` | Rubric violations persist after tightening `promptedEnum` & `validate()`, **AND** an external signal or asymmetric (prefer cross-family) critic exists. | **Intrinsic self-critique (same model + same context, no external check) degrades accuracy (ICLR 2024)!** Use **2 roles ONLY (`writer` + `critic`)**, localize errors by item/span, cap at **`2–3` iterations**, enforce **Scope-Lock on rounds 2+** (never reverse accepted round-1 edits), and keep critic context compact. |
| **L4b (Recall)** | `chain.andDivergent({ writers, ... })` -> `andMerge` | Single model family consistently misses hard recall items or exhibits high variance. | Diversity rank: **different model families / distinct prompt angles `>>` temperature alone**. Reduces *variance*, never systematic prompt *bias*; keep `N = 2–5` writers. |

---

## Multimodal Inputs, L3 Reconciliation & Custom Matchers

- **Multimodal Messages & Media Schemas (`@aqven/patterns`):**
  - Annotate every binary/multimodal field in `schema.ts` with `mediaPath`, `mediaUrl`, `mediaBase64` (input-only; auto-offloaded to `.aqven/blobs` — never place `mediaBase64` / inline base64 in `workflow.result`, `pipeline.result`, or HITL schemas, enforced by `output-inline-media-forbidden`), `contentText`, or `withContent` — AQVEN sanitizes `x-content` / non-portable JSON Schema keys automatically for strict provider grammars, **and `$0` `aqven pipeline validate <id> --batch` inspects these Zod media tags statically** against `BatchTransportCapabilities` + `batch.stageMedia` (avoiding `batch-untyped-custom-messages` warnings when `defineInference({ messages })` is used).
  - Assemble attachments in `defineInference({ messages })` via `buildInterleavedMediaMessages(renderedPrompt, items, { label?, data | src, mediaType, filename?, epilogue? } | { toParts, epilogue? })`, which interleaves per-item text headers with `ImagePart` (`image/*`) or `FilePart` (PDF, audio, video). Ensure prompt wording matches the exact number of attached items. For deterministic pixel-level image technical gating (aspect-crop visible resolution, active-edge `acutance`, `patchSharpnessP95`, `8x8` DCT `blockiness`, `technicalGrade`) in `prepareInput` / `prepareItems`, use `assessImageQuality` / `readImageHeaderDimensions` from `@aqven/patterns`.
- **L3 Graph, Shard & Schedule Primitives (`@aqven/patterns`):**
  - **Directed `keep | merge | drop` graphs:** Validate in `defineInference({ validate })` with `validateMergeGraph(decisions, spec)`, then materialize roots/members deterministically with `resolveMergeGraph(decisions, spec)`.
  - **Bounded merge sharding & aggregation:** `packMergeShards(mergeResult, items, { idOf, maxShardSize, sortKey? })`, `selectCrossShardGroups(mergeResult, { shardOf, idOf? })`, `uniqueByKey(lists, keyOf)`, `pickMostFrequent(candidates)`.
- **Matchers & Alias Rules (`@aqven/matching`):**
  - Use `identifierSafeEmbeddingMatcher({ threshold: 0.85, numbersOnly?, nullish? })` whenever labels carry numbers/codes/Roman numerals, and `aliasField({ primary, aliases, matcher?, nullish? })` for `[primary, ...aliases]` best-pair matching.
  - Pass only genuine surface names/aliases into `aliasField` (never raw multi-entity evidence quotes), and audit 12-pair `ROC-AUC >= 0.85` in `aqven-models` before tuning `threshold` or `clustering`. Deferred `embeddingMatcher()` binds `resources.embedder` from `aqven.config.ts`.

---

## Composing Proven Probes into Pipelines (`definePipeline`), Batch Readiness & Human-in-the-Loop (HITL)

**Hard Prerequisite — Standalone Probe First:** Never write or execute `pipelines/<name>/pipeline.ts` to test an uncalibrated probe. Every stage probe MUST first pass standalone `probe validate`, `probe test`, `--smoke` metric instrumentation (`$0` `evaluate recompute`), and `stabilize` repeatability in `probes/<name>/`. Only then compose proven probes into `definePipeline` -> run `$0` `pipeline validate <id> --batch` + `pipeline test <id> --dataset <path> --batch --simulate-disconnect` -> run synchronous `pipeline run <id> --dataset <path> --smoke` -> launch full batch execution (`pipeline run <id> --dataset <path> --full --batch` / `--batch-detach`).

Never copy-paste tested probe logic into a separate "production" codebase. Choose the right composition layer:

- **Intra-probe sub-workflow (`chain.andWorkflow(subWorkflow)` in `probes/<name>/workflow.ts`):** Embeds a helper `DefinedWorkflow` inside **one** probe that shares a single evaluation & Golden benchmark.
- **Multi-stage campaign orchestration (`definePipeline` in `pipelines/<name>/pipeline.ts`):** Connects independently proven `ProbeDefinition`s into a typed stage DAG across `prepareItems(ref) -> PipelineItem<TInput>[]` (`{ key, label?, input }`), automatically running every stage probe's `probe.evaluate` (`checks` + `metrics`), persisting per-stage checkpoints for in-place `retryPipelineRun`, and governing stage failures via `execution`:

```ts
import { definePipeline } from "@aqven/runtime";
import { probe as extractProbe } from "../../probes/extract/probe";
import { probe as auditProbe } from "../../probes/audit/probe";

export const pipeline = definePipeline({
  id: "document-review",
  version: 1,
  prepareItems: async (ref) => loadCampaignItems(ref), // [{ key, label, input }]
  execution: {
    mode: "settle",          // "settle" (isolate item faults) | "fail_fast" | "auto"
    onCheckFail: "block",    // default stage check gate: "block" | "suspend" | "continue"
  },
  build: ({ chain }) =>
    chain
      .andProbe(extractProbe, { id: "extract", onCheckFail: "block" })
      .andAll({
        id: "enrichment",
        branches: {
          audit: (sub) =>
            sub.andProbe(auditProbe, {
              id: "audit",
              onCheckFail: "suspend", // pauses item for HITL if audit checks fail
              adapt: ({ data, initialInput }) => ({ docId: initialInput.id, items: data.items }),
              when: ({ data }) => data.items.length > 0, // false -> stage skipped, returns null
            }),
        },
      })
      .andThen({
        id: "assemble", // deterministic pure TypeScript/remeda "step" node (zero I/O)
        execute: ({ data, steps }) => ({ extracted: steps.extract.items, audit: data.audit }),
      }),
  evaluate: ({ check, metric }) => ({
    checks: [check.coverage()],
    metrics: [metric.errorRate()],
  }),
});
```

- **Pipeline Chain Combinators (`PipelineChainBuilder`, context `{ data, initialInput, steps }`):**
  - `chain.andProbe(probe, { id?, name?, onCheckFail?, batch?, adapt?, when? })` — `adapt` is compile-time required whenever `TCurrent` is not assignable to `ProbeInputType<P>`; `when` makes the stage conditional (`TOut | null`, recorded as `"skipped"` when `false`). Pass explicit `{ id }` if the same probe appears twice in one DAG. Pass `{ batch: false }` (`mode: "sync_disabled"`) on stages requiring real-time interaction or external side effects during `--batch` campaigns (note: stages declaring tools/MCP/subagents auto-classify as `"sync_tools"` and fall back to live `LlmQueue` automatically).
  - `chain.andAll({ id, name?, branches })` — parallel DAG branches; completed sibling branches are preserved on `aqven pipeline retry`.
  - `chain.andPipeline(subPipeline, { id?, name?, onCheckFail?, batch?, adapt?, when? })` — composes a nested `PipelineDefinition` (`{ batch: false }` disables batching across the sub-pipeline).
  - `chain.andBarrier({ id, name?, mode?: "auto" | "pause", onErrors?: "continue" | "pause" })` / `chain.andBreakpoint({ id, name? })` — durable `$0`-RAM cohort synchronization point (`"waiting_barrier"` when `mode: "auto"`, `"suspended"` with `reasonCode: "breakpoint"` when `mode: "pause"`). Pairs with `execution.stageBarrier: "batch" | "all" | "none"` (default `"batch"` whenever batching is active, synchronizing items across multi-wave upstream batch stages before the next stage's batch submission) and `workflows.maxInFlight` in `aqven.config.ts`.
  - `chain.andThen({ id, name?, execute })` — pure deterministic data transform (`kind: "step"`, `mode: "non_llm_step"` in the pipeline graph).

### Designing Batch-Ready Probes & Pipelines (`--batch` / `--batch-detach`)

1. **Multimodal Media in Sync vs `--batch`:**
   - **Sync & `stabilize` runs (`mediaPath`):** Local `mediaPath("image/*")` defers disk reads into lightweight `file://` URL handles until the exact `LlmQueue` execution slot is leased, keeping V8 heap bounded even across multi-thousand-image `andForEach` and `stabilize` matrices.
   - **Async `--batch` campaigns (`mediaUrl` / `batch.stageMedia`):** Many Batch APIs set `capabilities.inlineBase64Images = false` and require public `https://` image/file URLs. In `pipeline.prepareItems`, pass public `https://` `mediaUrl("image/*")` when remote URLs already exist, or configure `batch.stageMedia` (`({ bytes, mediaType, sha256 }) => presignedHttpsUrl`) in `aqven.config.ts` so local `mediaPath()` / `.aqven/blobs` assets upload automatically during batch wave construction.
2. **Batch-Homogeneous Output JSON Schemas:**
   - Some upstream batch engines (e.g., Google Vertex Batch) compile a single shared grammar per batch file and reject waves where individual requests carry distinct per-request `response_format` JSON Schemas (such as dynamic per-item `allowedField` enum arrays when batching variable-length lists per call). Keep per-call `output` schemas structurally identical across requests in a wave (e.g., `1` asset per `andForEach` call, or check dynamic ID membership inside `validate()` / `probe.evaluate`), or configure `fallbackProviderPins` to batch providers supporting heterogeneous schemas.
3. **Stage Barriers & Per-Stage Sync Opt-Out:**
   - `execution.stageBarrier` defaults to `"batch"` whenever `--batch` / `--batch-detach` is active, parking fast items at `$0` RAM (`"waiting_barrier"`) until all upstream waves complete so the next stage submits maximally coalesced batch waves. Pass `{ batch: false }` on `andProbe` for any stage that must execute immediately via live `LlmQueue`.

### Designing Human-in-the-Loop (HITL) Suspension Points (`$0` Durable Pause & Resume)

1. **Declarative check-gate suspension (`onCheckFail: "suspend"`):** Set `onCheckFail: "suspend"` on `andProbe` (or pipeline `execution`). Whenever a check in that stage's `probe.evaluate` fails, AQVEN checkpoints the stage output & metrics and suspends the item at `$0` idle cost with `reasonCode: "stage_check_failed"` and `availableActions: ["retry_with_note", "continue", "block"]` (`"retry_with_note"` / Studio **Continue with comment** re-runs the stage agent immediately on live `LlmQueue` with `resumeData.note` + prior pause diagnostics injected into `modelMessages` and re-evaluates checks; `"continue"` promotes the checkpointed output downstream at `$0`; `"block"` halts the item cleanly).
2. **Programmatic step suspension (`await suspend(reason, suspendData)` inside `defineWorkflow`):** For domain-level operational decisions inside a step, declare JSON-representable `suspendSchema` / `resumeSchema` on `chain.andThen({ ..., execute })` and branches:
   - When `resumeData` is absent and ambiguity is detected, call `return await suspend("Manual review required", { reasonCode: "ambiguous_match", availableActions: ["approve", "reject"], candidate })` (Studio groups items by `(stageId, reasonCode)` and renders `availableActions` buttons).
   - When resumed (`aqven pipeline resume <id> --action approve` or `--resume-data '{...}'`), `execute` receives `resumeData` (`{ action: "approve" }`) and completes deterministically while upstream steps replay from durable checkpoints at `$0`.
3. **Never swallow VoltAgent control signals:** Any `try / catch` inside custom step code MUST check `if (isWorkflowControlSignal(err)) throw err;` (`@aqven/patterns`), and any custom `SuspendController` must use `createStepSuspendController()` to avoid timer leaks.
