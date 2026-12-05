---
title: Your first scientific iteration
description: Diagnose a smoke run with aqven conclude, record a single-variable hypothesis, edit your probe, and compare automatic deltas across versions.
---

## What you'll have at the end

You will complete one full AQVEN iteration loop: reading real trace evidence, logging a hypothesis, making a single targeted change, and verifying the delta between `Run 1` and `Run 2`.

## 1. Read the full diagnosis kit (`conclude`)

Never edit a prompt by guessing from the final JSON. Inspect the complete evidence bundle for your smoke run:

```bash
npm run aqven -- conclude <run-id>
```

`conclude` prints checks, metrics, failed or repaired attempts (with rendered prompt and raw output), prior notes, and deltas against the previous run. To drill into a specific step and its attempts in one call:

```bash
npm run aqven -- step <run-id>:triage --input --output --attempts
```

## 2. Instrument observed noise at `$0` before editing prompts

Inspect the actual items emitted by your first single-call smoke run before changing any prompt or schema: check whether items or child records repeat, echo structured fields in free text, over-fill optional notes, or misclassify boundary cases. Attach the corresponding built-in `metric.*` / `check.*` detectors in `probe.ts` (`metric.redundancy`, `metric.fieldEcho`, `metric.fillRate`, `metric.verbosity`, `check.implication`) and quantify your Run 1 baseline at `$0` without re-calling the LLM:

```bash
npm run aqven -- evaluate recompute <run-id>
```

## 3. Classify the failure and pick ONE variable

Before touching prompt or schema logic, check `npm run aqven -- history <probe-id>` so you do not repeat a rejected hypothesis. Then record what you learned and the **single** variable you are changing:

```bash
npm run aqven -- note --run <run-id> "Ticket #2 labeled urgent despite having a workaround. Hypothesis: clarify 'urgent' description in priorityEnum to exclude issues with an active workaround. Variable: promptedEnum description only."
```

## 4. Edit, validate, and re-run smoke

Update only that single enum description in `schema.ts`. Editing any `.ts` file inside the probe folder automatically computes a new `probe_hash`—you never overwrite prior runs.

```bash
npm run aqven -- probe validate example.triage
npm run aqven -- run example.triage --dataset datasets/example.json --smoke 3
```

## 5. Inspect the delta

Run `aqven conclude <new-run-id>` (or MCP `aqven_run_conclude` / `aqven_run_compare`) or open **Studio UI → Compare (`/compare`)** to compare the two runs side by side:

- Check statuses and `check flips`
- Primary metric `Δ`, latency, and provider-reported cost
- Structural diff between the two `probe_hash` versions in **VersionDiffDrawer**

## What's next

- [Golden datasets](/evaluate/golden-datasets/) — Turn your verified smoke output into an immutable benchmark.
- [Universal LLM failure modes](/core/llm-failure-modes/) — Learn which primitive fixes each class of model error.
