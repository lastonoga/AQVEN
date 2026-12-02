---
name: aqven-build
description: Builds AQVEN schemas, prompts, inferences, workflows, and custom matchers in TypeScript: promptedEnum, allowedField vs withCompleteness, evidence-gated workflow escalation (Level 1 single call to batching, merge, 2-step critic loop, and divergent), multimodal messages, and remeda transforms. Use before creating or editing schemas/, probes/<name>/*.ts, or custom matchers.
---

# Building Schemas, Inferences & Minimal Workflows (`aqven-build`)

## MUST

1. **Start at Level 1 (Keep It Simple):** Every probe starts as **one constrained `andAgent` call**. Never build multi-agent loops, splitters, or divergent ensembles until trace evidence proves a single call hit a real ceiling.
2. **Derive deterministic facts in TypeScript (`remeda`), never in the LLM:** Never ask the model to compute character offsets, array lengths, sums, occurrence ordinals, or copy input text verbatim. Ask the model only for semantic choices + source IDs; compute everything else with `R.indexBy`, `R.groupBy`, `R.unique`, `R.countBy`, `R.sumBy`.
3. **Workflows never perform file or network I/O:** Dataset loading/slicing belongs exclusively in `probe.prepareInput`. `defineWorkflow` takes pure JSON-serializable input and returns pure data so proven steps compose directly in production.
4. **Declare enums once with `promptedEnum`:** Never hand-copy enum lists or descriptions into prompt templates — AQVEN injects `promptedEnum` values + descriptions automatically.
5. **Every output `z.object(...)` is `.strict()` and flat by default:** Only require fields decidable from the step's actual input; include explicit `"other"` or `"cannot_tell"` enum states instead of forcing guesses.

---

## Probe Folder Anatomy

Keep every probe folder self-contained so AQVEN hashes revisions deterministically:

```text
probes/<probe-name>/
  schema.ts       # Input/output Zod schemas, promptedEnum, allowedField (single source of truth; types via z.infer)
  prompt.ts       # definePrompt({ template, vars }) — compile-time {{var}} checked
  inferences.ts   # 1-arg defineInference({ agent, input, prompt, messages?, allowedSets?, output, validate? })
  workflow.ts     # defineWorkflow({ id, name, input, result, config?, inferences, build })
  probe.ts        # export const probe = defineProbe({ workflow, prepareInput, stability, golden?, evaluate })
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
| `validate: ({ output, input }) => issues` | Cross-field deterministic business invariants triggering bounded auto-repair on failure. | Checking non-overlapping spans, valid parent-child references, or evidence conservation. |

> **State-space caution:** Huge arrays × huge enums (`maxItems: 100` × 60 enum values) can exceed provider grammar limits (`OUTPUT_SCHEMA_REJECTED`). Keep enums sized to the real downstream decision (~5–15 values) or batch large `input_scaling` corpora via `andForEach`.

### JSON Schema Physics Checklist (Mandatory Before Saving `schema.ts`)
1. **`evidence` / `rationale` BEFORE `label` / `decision`:** Constrained decoding emits keys strictly left-to-right. Putting `label` first forces a zero-shot guess on token 1 and turns `rationale` into post-hoc rationalization (3–9 pp "Format Tax").
2. **Model the 5 states of an answer (`present`, `absent`, `cannot_tell`, `other`):** Never require a non-nullable field when the input may omit it (causes forced hallucination; use `.nullable()`). Separate `absent` from `cannot_tell` (illegible/cut-off input) and add `"other"` for real-world out-of-scope inputs. Ask about content directly — never *"Can you read this?"*.
3. **Depth & width ceilings:** Keep nesting `<= 2–3` levels (`4+` levels drop accuracy by `17–30+ pp`) and `<= 20` fields per step; build nested trees in TypeScript (`remeda`) after parsing.
4. **Empty-array (`[]`) permission:** Grammar automata bias models against closing `[]` immediately, causing phantom extractions on clean inputs. Always state *"Return `[]` when zero items match"* in `.describe(...)`.
5. **Portable unions:** Use `z.discriminatedUnion("kind", [...])` with `z.literal(...)` tags (`anyOf` + discriminator; bare `oneOf` fails on OpenAI strict mode and is ignored by Gemini).
6. **Final vs Intermediate schemas:** Minimal fields apply to *final* outputs. When Step A feeds Step B, include the discriminating fields that separate Step B's confusion pairs (pilot on ~10 cases: fields constant on `>80%` of cases carry no signal).

---

## The Evidence-Gated Escalation Ladder

**When to split steps (Lusser's Law: $0.95^5 \approx 77\%$, $0.95^{10} \approx 59\%$):** Split ONLY where uncertainty type changes (extraction -> classification -> judgment), where a deterministic gate checks the intermediate artifact, or where error cost / model tier changes. Never chain `> 5–7` sequential LLM steps without hard gates; do not split short homogeneous tasks that benefit from shared context.

Offer complex shapes as **options backed by an experiment** (and compare multi-call shapes against an **equal-budget baseline**), never as a default:

| Level | Combinator | Add ONLY when trace evidence shows… | Key rules & empirical bounds |
|---|---|---|---|
| **L1 (Default)** | `chain.andAgent({ id, inference, input?, map? })` | Baseline for ~80% of tasks. Always build and measure L1 first. | Use `andAgent` (there is no `andInference`). Keep deterministic mapping inside `map`. |
| **L2 (Scale)** | `chain.andForEach({ id, items, concurrency?, step, map })` | Output scales with input (`input_scaling`) and long batches suffer context rot, drop tail items, or hit `max_tokens`. | Batch size bounds: **`b ≈ 4–16`** for simple extraction/triage, **`b < 8`** for reasoning-heavy items. Reconcile cross-batch duplicates at L3 if needed. |
| **L3 (Reconcile)** | `chain.andMerge({ items?, fields \| strategy, clustering?, output? })` | Parallel batches (L2) or divergent writers (L4) produce duplicate/overlapping semantic entities. | Use `@aqven/matching` factories (`features` with `identifierStemExtractor -> embeddingMatcher` + `identifiersExtractor -> exactSetMatcher` AND-veto). Never deduplicate LLM concepts by naive string equality! |
| **L4a (Verify)** | `chain.andCriticLoop({ writer, critic, shouldStop, finalize, ... })` | Rubric violations persist after tightening `promptedEnum` & `validate()`, **AND** an external signal or asymmetric critic exists. | **Intrinsic self-critique (same model + same context, no external check) degrades accuracy (ICLR 2024)!** Use **2 roles ONLY (`writer` + `critic`)**, localize errors by item/span, and cap at **`2–3` iterations** (>80% of gain occurs in rounds 1–2; stop on repeat-critique stagnation). |
| **L4b (Recall)** | `chain.andDivergent({ writers, ... })` -> `andMerge` | Single model family consistently misses hard recall items or exhibits high variance. | Diversity rank: **different model families / distinct prompt angles `>>` temperature alone**. Reduces *variance*, never systematic prompt *bias*; keep `N = 2–5` writers. |

---

## Multimodal Inputs & Custom Matchers

- **Images, PDFs, Audio:** Pass attachments via `defineInference({ ..., messages: (input, renderedPrompt) => [...] })` using standard AI SDK `ModelMessage[]` content parts. Ensure prompt wording matches the exact number of attached files.
- **Custom Matchers (`@aqven/matching`):** Any domain/modality comparison (e.g. CLIP image embeddings, perceptual hashes, normalized unit extractors) plugs into both `andMerge` and `probe.stability.fields` via typed matcher/extractor factories (`by(extractor, matcher)` / `features({ ... })`). Deferred `embeddingMatcher()` automatically binds `resources.embedder` from `aqven.config.ts`.

## Chaining Proven Steps into Production

Once Probe A and Probe B each pass their production gates independently, import their `workflow` exports directly (`createWorkflowChain` + `.andWorkflow(stepAWorkflow)` / `.andThen(...)`) — **never copy-paste or rewrite tested probe logic into a separate "production" codebase**.
