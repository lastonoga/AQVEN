---
title: Your first scientific iteration
description: Diagnose a smoke run with aqven conclude, record a single-variable hypothesis, edit your probe, and compare automatic deltas across versions.
---

## What you'll have at the end

You will complete one full AQVEN iteration loop: reading real trace evidence, logging a hypothesis, making a single targeted change, and verifying the delta between `Run 1` and `Run 2`.

## 1. Read the full diagnosis kit (`conclude`)

Never edit a prompt by guessing from the final JSON. Inspect the complete evidence bundle for your smoke run:

```bash
PROBE_DIR=my-project/probes npm run aqven -- conclude <run-id>
```

`conclude` prints checks, metrics, failed or repaired attempts (with rendered prompt and raw output), prior notes, and deltas against the previous run. To drill into a specific step and its attempts in one call:

```bash
PROBE_DIR=my-project/probes npm run aqven -- step <run-id>:triage --input --output --attempts
```

## 2. Classify the failure and pick ONE variable

Before touching code, check `aqven history <probe-id>` so you do not repeat a rejected hypothesis. Then record what you learned and the **single** variable you are changing:

```bash
PROBE_DIR=my-project/probes npm run aqven -- note --run <run-id> "Ticket #2 labeled urgent despite having a workaround. Hypothesis: clarify 'urgent' description in priorityEnum to exclude issues with an active workaround. Variable: promptedEnum description only."
```

## 3. Edit, validate, and re-run smoke

Update only that single enum description in `schema.ts`. Editing any `.ts` file inside the probe folder automatically computes a new `probe_hash`—you never overwrite prior runs.

```bash
PROBE_DIR=my-project/probes npm run aqven -- probe validate example.triage
PROBE_DIR=my-project/probes npm run aqven -- run example.triage --dataset my-project/datasets/example.json --smoke 3
```

## 4. Inspect the delta

Run `aqven conclude <new-run-id>` or open **Studio UI → Compare (`/compare`)** to compare the two runs side by side:

- Check statuses and `check flips`
- Primary metric `Δ`, latency, and provider-reported cost
- Structural diff between the two `probe_hash` versions in **VersionDiffDrawer**

## What's next

- [Golden datasets](/evaluate/golden-datasets/) — Turn your verified smoke output into an immutable benchmark.
- [Universal LLM failure modes](/core/llm-failure-modes/) — Learn which primitive fixes each class of model error.
