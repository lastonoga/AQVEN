---
title: Schema-first contracts
description: Design Zod v4 schemas that serve as the single source of truth for TypeScript types, rendered prompts, dynamic ID conservation, and reliable constrained decoding across providers.
---

## The problem

When TypeScript interfaces, JSON schemas, and prompt instructions live in separate files, they inevitably drift apart. Worse, naive JSON schemas fail in two subtle ways in production:
1. They validate syntactic *shape* while allowing invented IDs, silently skipped input records, or fabricated fallback values.
2. They violate constrained-decoding physics—putting labels before reasoning, nesting `5` levels deep, or multiplying large enums across arrays until providers reject the grammar (`OUTPUT_SCHEMA_REJECTED`) or accuracy drops.

## Core principles

1. **Derive types, never duplicate:** Every TypeScript domain type comes from `z.infer<typeof schema>`.
2. **Ask decisions, compute derivations:** Ask the LLM only for irreducible semantic choices (IDs, classifications, merge/drop verdicts); compute counts, offsets, totals, and nested trees deterministically in TypeScript (`remeda`).
3. **Keep workflow schemas JSON-durable & `.strict()`:** Use JSON-serializable Zod primitives (`object`, `array`, `string`, `number`, `boolean`, `nullable`, `discriminatedUnion`) so checkpoints and `aqven resume` replay losslessly—avoid `z.date()`, `z.map()`, `z.set()`, `z.bigint()`, and `z.transform()` in workflow I/O, and mark every LLM output object `.strict()`.

---

## Schema design rules for reliable decoding

### 1. Place `evidence` / `rationale` BEFORE `decision` / `label`
Under constrained decoding, models generate JSON keys strictly left-to-right. If `tier` comes first and `rationale` comes second, the model commits to `tier` on token 1 without thinking and uses `rationale` to rationalize its guess (paying a **3–9 pp "Format Tax"**). Always order supporting evidence/reasoning fields *before* the classification or verdict field.

### 2. Model the 5 states of an answer (`present`, `absent`, `cannot_tell`, `other`)
- **Only ask what the input can actually show:** Never require a non-nullable field (e.g., `paidAt` on an invoice PDF that shows only amount due) or the model will hallucinate a value. Use `.nullable()` when a scalar may legitimately be absent.
- **Separate `absent` from `cannot_tell`:** On blurry scans, truncated clips, or ambiguous snippets, binary `yes | no` forces the model to lie. Give real-world enums explicit `cannot_tell` (input is insufficient) and `other` (input falls outside nominal categories) values—and ensure retry checks accept `cannot_tell`.
- **Ask about the subject, not model ability:** Never ask *"Can you read this document?"* (models answer `"yes"` even on blank pages); ask for the concrete target property directly.

### 3. Keep state space flat, bounded & portable across providers
- **Nesting ceiling (`<= 2–3` levels) & field count (`<= 20` fields):** Deep nesting (`4+` levels) causes `17–30+ pp` accuracy drops; `50+` fields risk grammar compilation failure. Keep LLM schemas flat and reshape in code.
- **Enum sizing (`<= 20` values):** Keep closed `promptedEnum` sets tight (`~5–15` values). For `50+` database codes, pass narrowed candidates via `allowedField` + `allowedSets` instead of giant static enums.
- **Empty-array (`[]`) permission:** Constrained decoders statistically disfavor closing `[]` immediately, causing phantom extractions on clean inputs. Explicitly note *"Return `[]` if none exist"* in `.describe(...)`.
- **Portable unions:** Always use `z.discriminatedUnion("kind", [...])` with explicit `z.literal(...)` tags (compiles cleanly to `anyOf` + discriminator; bare `oneOf` fails on OpenAI strict mode and is ignored by Gemini).

### 4. Final outputs vs. intermediate step schemas
"Fewest possible fields" applies to **final** outputs. When Step A feeds Step B, design Step A's schema around **the exact pairs Step B confuses** (e.g., to stop Step B from confusing *refund request* vs. *billing error*, Step A must extract `moneyAlreadyCharged`). Pilot intermediate schemas on ~10 varied cases: any field taking the same constant value on `>80%` of cases carries near-zero signal.

---

## Variation A: Self-documenting enums (`promptedEnum`)

Never hand-copy enum lists into prompt templates. Declare values and decision boundaries once with `promptedEnum`; `defineInference` injects them automatically, and `probe validate` warns on bare enums or duplicated text.

```ts
import { promptedEnum } from "@aqven/patterns";
import { z } from "zod";

export const riskTierEnum = promptedEnum("riskTier", [
  { value: "high", description: "Immediate regulatory, financial, or security exposure" },
  { value: "medium", description: "Requires human review before release; no immediate block" },
  { value: "low", description: "Standard compliant clause with no material exposure" },
  { value: "cannot_tell", description: "Clause text is cut off, illegible, or references missing exhibits" },
]);

export type RiskTier = z.infer<typeof riskTierEnum.schema>;
```

## Variation B: Dynamic foreign keys & 100% completeness (`allowedField` vs. `withCompleteness`)

These two primitives enforce **two distinct mathematical invariants**:

- **`allowedField("key")` + `allowedSets.key` (Subset `⊆` — zero invented IDs):** Every returned ID must belong to the live request's input set. Use alone when partial selection is valid (e.g., citing `sourceId`s where some pages contain no findings).
- **`withCompleteness(schema, { universe, refs })` (Exact 1-to-1 cover `=` — zero silent drops or duplicates):** Every ID in `universe` must appear **once and only once**. Use whenever every input item requires a decision.

`allowedField("key")` already returns `z.string().meta(...)` (do not append `.pipe(z.string())`):

```ts
import { allowedField, nonBlankString, withCompleteness } from "@aqven/patterns";
import { z } from "zod";

const findingSchema = z.object({
  clauseId: allowedField("clauseId"),
  // Evidence/rationale BEFORE tier prevents post-hoc rationalization:
  rationale: nonBlankString.describe("Concrete clause evidence or reason why cannot_tell"),
  tier: riskTierEnum.schema,
}).strict();

const rawOutputSchema = z.object({
  findings: z.array(findingSchema),
}).strict();

export const auditOutputSchema = withCompleteness(rawOutputSchema, {
  universe: "clauseId",
  refs: (out) => out.findings.map((f) => f.clauseId),
});
```

## Variation C: Reusable `exactCover` & deterministic `verify`

Declare a partition invariant once with `exactCover` and reuse it across Zod validation, deterministic post-assembly checks, and `probe.evaluate`:

```ts
import { exactCover, nonBlankFields, referencesWithin, uniqueValues, verify } from "@aqven/patterns";

export const decisionCover = exactCover<{ universe: string[]; keep: string[]; drop: string[] }>({
  universe: (d) => d.universe,
  refs: (d) => [...d.keep, ...d.drop],
});

// Deterministic post-assembly invariant check (throws ViolationsError on failure)
verify(assembledResult, [
  uniqueValues((r) => r.records.map((x) => x.id), "duplicate-record-id"),
  referencesWithin((r) => r.records.map((x) => x.id), (r) => r.universe, "unknown-record-id"),
  nonBlankFields((r) => r.records.map((x) => x.rationale), "blank-rationale"),
]);
```

## Variation D: Schema-driven multimodal & rich-text content (`@aqven/patterns`)

Declare media and rich-text semantics directly in your Zod schemas so **AQVEN Studio** renders `<MediaValue>` previews automatically across Run traces, Step I/O, Golden tables, `/compare`, and Stability heatmaps—without leaking non-standard JSON Schema keywords to strict LLM providers:

- **`mediaPath(mediaType, { timeRange?, description? })`** — Workspace- or dataset-relative file path (e.g. `"images/01.jpg"`, `"clips/call.mp4#t=12.5,24"`).
- **`mediaUrl(mediaType, { timeRange?, description? })`** — `https://...`, `data:...`, or `/api/media/...` URI, supporting `#t=start,end` media fragments and `#page=N` PDF anchors.
- **`mediaBase64(mediaType, { description? })`** — Inline base64 payload; payloads exceeding `4096` chars are offloaded automatically on journal write to content-addressed `.aqven/blobs` (`{ __media: { sha256, mediaType, sizeBytes, href } }`) so SQLite and step JSON files stay fast.
- **`contentText("markdown" | "code" | "plain", { language?, allowEmpty?, description? })`** — Sanitized Markdown, syntax-highlighted source code, or plain text.
- **`withContent(schema, meta)`** — Attaches content metadata to an existing schema such as `allowedField("assetId")` or a composite `z.object(...)` clip descriptor (`fields: { src, mediaType?, startSec?, endSec?, page?, label? }`).

```ts
import {
  allowedField,
  contentText,
  mediaBase64,
  mediaPath,
  mediaUrl,
  withContent,
} from "@aqven/patterns";
import { z } from "zod";

export const mediaAssetInputSchema = z.object({
  assetId: z.string(),
  framePath: mediaPath("image/jpeg", { description: "Inspection camera frame" }),
  manualPdfUrl: mediaUrl("application/pdf", { description: "Reference manual (#page=N)" }),
  scanBase64: mediaBase64("image/png").optional(),
  clip: withContent(
    z.object({
      clipPath: z.string(),
      startSec: z.number(),
      endSec: z.number(),
      label: z.string(),
    }).strict(),
    {
      mediaType: "video/mp4",
      fields: { src: "clipPath", startSec: "startSec", endSec: "endSec", label: "label" },
    },
  ),
}).strict();

export const inspectionOutputSchema = z.object({
  assetId: allowedField("assetId"),
  reportMarkdown: contentText("markdown"),
  patchSnippet: contentText("code", { language: "typescript" }).nullable(),
}).strict();
```

> **Automatic provider sanitization (`sanitizeProviderJsonSchema`):** Before calling structured-output providers, `defineInference` strips UI/annotation-only JSON Schema keywords (`contentMediaType`, `contentEncoding`, `x-content`, `x-prompted-enum`, `x-allowed-set`, and `format: "uri-reference"` / content-annotated `format: "uri"`), preventing `OUTPUT_SCHEMA_REJECTED` errors on strict OpenAI, Gemini, and OpenRouter endpoints while keeping full `ContentDescriptor` metadata in the probe contract snapshot for Studio `<MediaValue>` (images, HTTP Range-streamed audio/video, PDFs, Markdown, and code).

## See also

- [Agents, prompts & inferences](/core/agents-prompts-inferences/)
- [Playbooks C & D: Extraction & multimodal assembly](/playbooks/extraction-and-multimodal/)
- [Production LLM failure modes & mitigations](/core/llm-failure-modes/)
