---
title: Production LLM failure modes & mitigations
description: An empirical, domain-agnostic reference of how LLM workflows fail in production—from context rot, schema state-space collapse, and moderation batch poisoning to CDN stream drops, routing lotteries, and compounding error math—paired with exact AQVEN solutions.
---

## Why read this page

Across fintech, customer support, legal review, e-commerce, and multimodal pipelines, domain bugs look unique—yet underneath, **LLM systems fail in a small set of universal, measurable ways**. Most production incidents are architectural or contract bugs, not "dumb model" bugs. Understanding the mechanics below saves weeks of blind prompt tweaking.

---

## Part A: Output Contract & Decoding Failures

### 1. Invented IDs, off-taxonomy labels & prompt–schema drift

- **Mechanism:** Autoregressive models sample foreign keys, SKU codes, and category names token-by-token—hallucinating plausible IDs or drifting when TypeScript enums and prompt prose fall out of sync.
- **Mitigation in AQVEN:**
  - Bind dynamic per-request foreign keys via `allowedField("id")` + `allowedSets` (`output IDs ⊆ input IDs`).
  - Declare closed vocabularies once with `promptedEnum(name, entries)` so enum values and boundary definitions auto-inject into prompts (`probe validate` flags bare enums or duplicated lists).

### 2. Silent item omissions & duplicate accounting ("Lazy LLM" drops)

- **Mechanism:** Given 50 records to classify or clean, a model returns 47 valid JSON objects and silently drops 3 ambiguous items—passing ordinary `z.array(...)` validation with zero errors.
- **Mitigation in AQVEN:** Wrap outputs in `withCompleteness(schema, { universe, refs })` and verify end-to-end conservation with `exactCoverCheck` (`missing = 0`, `extra = 0`, `duplicates = 0`).

### 3. Forced hallucination on unanswerable fields & missing `cannot_tell`

- **Mechanism:** Requiring a non-nullable field that the input may not show (e.g., `price: z.number()` on an unpriced brochure, or binary `present | absent` on a blurry scan) forces constrained decoding to fabricate a value. Similarly, optional fields read downstream as `false` turn skipped questions into silent `"no"` answers.
- **Mitigation in AQVEN:**
  - Keep every asked field **required**, model uncertainty explicitly (`present | absent | cannot_tell` plus `"other"` for out-of-scope real inputs), and use `.nullable()` whenever a scalar value may legitimately be absent.
  - Separate **call-level outcomes** (`ok`, `error`, `truncated` via `finish_reason: "length"`, `content_blocked`) from **semantic uncertainty** (`cannot_tell`). Never treat a truncated response as valid JSON to "repair."

### 4. Post-hoc rationalization (Answer-before-Reasoning field order) & the "Format Tax"

- **Mechanism:** Under constrained decoding, tokens are emitted strictly left-to-right. If `decision` or `category` appears *before* `rationale` or `evidence` in your Zod object, the model commits to a zero-shot label on the very first token and spends `rationale` rationalizing its guess—causing a documented **3–9 percentage-point accuracy drop ("Format Tax")** on reasoning tasks.
- **Mitigation in AQVEN:**
  - Always place `evidence` / `rationale` fields **before** `category` / `verdict` in output schemas (and keep `required` order aligned for Gemini `responseSchema`).
  - For heavy multi-step reasoning where grammar masking hurts accuracy, use a two-step chain: unconstrained reasoning first, followed by a fast structured extraction step.

### 5. Schema state-space explosion & empty-array (`[]`) pathology

- **Mechanism:**
  1. Providers compile JSON schemas into finite-state or pushdown automata. Deep nesting (`4+` levels degrades strict accuracy by `17–30+ pp` in DeepJSONEval), wide schemas (`50+` fields), or large enums inside bounded arrays (`60` enum values × `maxItems: 20`) blow up grammar compilation (`OUTPUT_SCHEMA_REJECTED`) or cause `MODEL_SCHEMA_MISMATCH`.
  2. Grammar automata weight object-producing transitions heavier than immediate `]` closure, biasing models to fabricate 1–2 phantom items instead of returning an honest empty array `[]`.
- **Mitigation in AQVEN:**
  - Keep LLM schemas **flat (`<= 2–3` levels), narrow (`<= 20` fields), and `.strict()`**; assemble nested domain trees in TypeScript (`remeda`) after parsing.
  - Keep closed enums `<= 20` values (for `50+` codes, retrieve top-K candidates + validate via `allowedField`).
  - Use portable `anyOf` + explicit literal discriminators (`z.discriminatedUnion`) instead of `oneOf` (rejected by OpenAI strict mode and ignored by Gemini).
  - Explicitly state *"Return `[]` when zero items match"* in array `.describe(...)` and test clean negative-control inputs in Golden sets.

### 6. Copy corruption & deterministic semantic rewriting traps

- **Mechanism:** Asking an LLM to echo long source text verbatim or compute sums/offsets corrupts payloads; conversely, writing post-processing regexes to rename or deduplicate wrong LLM concepts hides prompt/model flaws that break on unseen data.
- **Mitigation in AQVEN:** Model outputs carry compact IDs and semantic choices; TypeScript (`remeda`) owns counts, joins, offsets, and assembly; semantic naming and merge rules stay strictly in prompts, matchers, and models.

---

## Part B: Context, Decomposition & Multi-Step Failures

### 7. Context rot, "Lost in the Middle" & insufficient context

- **Mechanism:** Even on `200K–1M` context models, accuracy degrades continuously as input length grows (*Context Rot*, Chroma 2025) and drops sharply for facts buried in the middle of long payloads (*Lost in the Middle*, Liu et al. TACL 2024). Coherent-looking irrelevant text acts as a stronger distractor than random noise.
- **Mitigation in AQVEN:**
  - Curate the **smallest set of high-signal tokens** needed for the decision; strip unused metadata columns.
  - Run the **Sufficient Context test** (Joren et al., ICLR 2025) before tuning prompts: *Could a careful human answer using only the fields passed into this step?* If not, fix `prepareInput` or upstream fields first.
  - Partition `input_scaling` workloads via `andForEach` (`b ≈ 4–16` for simple items, `b < 8` for reasoning-heavy items).

### 8. Compounding pipeline errors (Lusser's Law) & over-decomposition

- **Mechanism:** End-to-end reliability multiplies across sequential unverified steps ($R_{\text{total}} = p^n$). At `95%` per-step accuracy, a 5-step chain drops to **`77%`**, and a 10-step chain collapses to **`59%`**. Splitting homogeneous tasks "just to be modular" adds latency, cost, and context loss.
- **Mitigation in AQVEN:**
  - Split into separate LLM nodes **only** where uncertainty type changes (extraction -> classification -> judgment), where a deterministic gate can verify the intermediate artifact, or where error cost / model tier changes.
  - Connect verified probes via `definePipeline` (`chain.andProbe`) with stage-level `onCheckFail: "block" | "suspend"`, [Human-in-the-Loop](/workflows/human-in-the-loop/) gates, and in-place checkpoint recovery (`aqven pipeline retry`).

### 9. Intrinsic self-critique degradation & infinite loop stalls

- **Mechanism:** Asking the same model with the same context to "review and improve its answer" without an external signal **often degrades accuracy** (Huang et al., ICLR 2024: models flip right answers to wrong ones faster than they fix errors due to shared blind spots). Unbounded loops burn `maxIterations` repeating identical critiques.
- **Mitigation in AQVEN:**
  - Use `chain.andCriticLoop` (strictly **2 roles: `writer` + `critic`**, no 3rd revision agent) **only** when backed by deterministic checks, grounding evidence, or an asymmetric critic model/rubric with error localization.
  - Over `80%` of gains occur in rounds `1–2` (plateau by round `3`): cap iterations tightly and stop early on repeat-critique stagnation in `shouldStop`.

### 10. Correlated ensemble errors & LLM-as-a-Judge biases

- **Mechanism:** Sampling the same prompt `N` times at `temperature > 0` fails when errors come from systematic prompt/context bias rather than variance. Meanwhile, single LLM judges suffer from **position bias**, **verbosity bias**, and **self-preference bias** (favoring their own model family).
- **Mitigation in AQVEN:**
  - Rank diversity sources properly in `chain.andDivergent`: **distinct model families / distinct prompt angles `>>` temperature alone**, and reconcile candidates via `@aqven/matching` (`features` stem + exact identifier veto so `"Unit 1"` and `"Unit 2"` never merge at `0.97` cosine).
  - Calibrate judges against human `verdicts` on planted defects + clean negative controls, require `rationale` before `verdict`, and always benchmark multi-call patterns against an **equal-budget baseline**.

---

## Part C: Provider, Routing, Moderation, Transport & Security Failures

### 11. Aggregator "routing lotteries," quantization drift & `temperature: 0` variance

- **Mechanism:**
  - On multi-backend gateways (e.g., OpenRouter), `structured_outputs` is treated as a *soft preference* unless `require_parameters: true` is set—silently routing requests to backends that drop grammar constraints or run heavy `int4` quantization (compressing logit gaps and spiking borderline flip rates).
  - Even at `temperature: 0`, non-batch-invariant GPU kernels cause run-to-run variance on identical inputs.
- **Mitigation in AQVEN:**
  - Pin exact upstreams + precision floors (`bf16`/`fp8`, `require_parameters: true`) on your AI SDK `LanguageModelV3` instances (`aqven-models`), verify `modelObserved` and `providerObserved` in traces, shape traffic via `LlmQueue` (`aqven.config.ts`), and measure real variance with 3-layer **Stability Matrices** (`pass@1`, `pass^m`, `gap = pass@1 - pass^m`).

### 12. Moderation & safety filter blocks (`content_blocked` & multimodal batch poisoning)

- **Mechanism:**
  - Cloud VLMs and safety gateways frequently reject benign real-world images or documents (medical/wellness imagery, ID scans, security logs, insurance damage photos) with `PROHIBITED_CONTENT`, `IMAGE_SAFETY`, `content_filter`, or `ResponsibleAIPolicyViolation`—often wrapped inside generic HTTP `400`, `422`, or `502 "Provider returned error"` envelopes.
  - Two cascading failures follow in naive stacks: (a) retry loops waste `3–5` attempts hitting the exact same deterministic filter, and (b) **batch poisoning**—if 12 images are packed into one multimodal turn, a single false-positive image kills the other 11 clean images in that batch.
- **Mitigation in AQVEN:**
  - **Pre-status inspection & zero wasted retries:** `@aqven/core`'s `classifyError` inspects `finishReason`, error codes, and upstream response bodies *before* generic `4xx`/`5xx` buckets, classifying safety blocks as `ContentBlockedError` (`class: "content_blocked"`, `retryable: false`; alongside `context_length_exceeded` and `invalid_request`).
  - **Immediate `llm_fallback`:** Because `content_blocked` is deterministic on the blocking upstream, AQVEN burns **`0` retries** on that model and immediately fails over to the next candidate in your agent's heterogeneous `model: [primaryVlm, costCappedFallbackVlm]` chain—journaling an `llm_fallback` event with the exact reason.
  - **1-item multimodal isolation:** Pair VLM fallback chains with **1-item multimodal batching** (`andForEach` over individual assets or pages with `containment: "collect"`) so a false-positive filter hit isolates to that single asset and resolves cleanly on the fallback VLM without poisoning neighboring items.

### 13. Transient CDN / Cloudflare (`520–530`, `529`, `1015`) & Node/Undici stream drops

- **Mechanism:** During multi-item campaigns, reverse proxies, Cloudflare edge nodes, and HTTP/2 gateways emit non-standard status codes (`520–530` origin/SSL/timeout errors, `524` gateway timeout, `529 Overloaded`, `Error 1015` WAF rate limit) or drop long-running streams mid-body (`TypeError: terminated`, `other side closed`, `UND_ERR_SOCKET`, `ERR_HTTP2_GOAWAY_SESSION`, Envoy `upstream connect error or disconnect/reset before headers`). Libraries that only retry standard `429`/`500`/`503` crash entire runs on routine edge blips.
- **Mitigation in AQVEN:** `classifyError` walks the full nested `cause` / `RetryError` chain and response body, mapping `1015` to `rate_limited`, `524` / `UND_ERR_*_TIMEOUT` to `timeout`, `520–530` / `529` / Envoy resets to `upstream_error`, and Undici/HTTP2 socket drops to `network`—all `retryable: true` under `LlmQueue` backoff and route circuit breakers, backed by in-place `aqven pipeline retry` if an upstream stays down longer than the retry window.

### 14. Silent multimodal reshaping (image downscaling, 1-fps video, mono audio)

- **Mechanism:** Providers auto-downscale high-resolution scans (turning `4000px` invoices into unreadable `1024px` thumbnails), ignore EXIF rotation, sample video at `1 fps` (missing sub-second events) or drop embedded video audio tracks, and mix stereo calls to mono (erasing speaker separation).
- **Mitigation in AQVEN:** Audit the model's exact Input/Output modality contract before coding, normalize EXIF orientation and cut native-resolution region crops or structural chunks deterministically in `prepareInput`, and verify actual attached payloads in step traces.

### 15. Prompt injection & PII leakage in untrusted inputs

- **Mechanism:** Customer tickets, scraped web pages, PDFs, and commits carry adversarial instructions or sensitive personal data (emails, phones, cards, IBANs).
- **Mitigation in AQVEN + VoltAgent:** Attach `@voltagent/core` built-in guardrails (`createPromptInjectionGuardrail`, `createDefaultPIIGuardrails`, `createHTMLSanitizerInputGuardrail`, `createDefaultInputSafetyGuardrails`) directly on agents or workflow chains, and route sensitive workloads only to zero-data-retention (`zdr: true`, `data_collection: "deny"`) endpoints.

---

## Part D: Planned First-Class Primitives ([Roadmap](/roadmap/))

| Item | Challenge | Today in AQVEN | Planned Primitive |
|---|---|---|---|
| **Model cascading** | Fast cheap models solve 85% of items; reasoning models are needed only on hard edge cases. | `chain.andBranch` or conditional `chain.andProbe(..., { when })` | First-class `chain.andCascade` (cheap pass -> check/confidence gate -> escalate hard subset). |
| **Prefix cache lint** | Placing dynamic per-item text above static instructions busts KV prompt caches (`5–10x` cost). | Keep static blocks first in `definePrompt` | Automatic cache-optimal prompt ordering + `cachedInputTokens` readout in Studio. |
| **Declarative CI gates & trace sampling** | Enforcing PR regression budgets and turning drifting prod traces into local Golden cases. | Script `aqven run --golden --json` & `aqven pipeline validate` | `aqven gate` PR budget runner and `dataset import-traces`. |

## See also

- [Schema-first contracts & decoding rules](/core/schemas/)
- [Agents, `LanguageModelV3` fallbacks & inferences](/core/agents-prompts-inferences/)
- [Assembling proven probes into end-to-end pipelines](/workflows/assembling-pipelines/)
- [Stability matrices & `pass^m`](/evaluate/stability/)
