---
title: Variant matrices & the Smoke Gate
description: Benchmark models, prompts, and thresholds fairly with --matrix and --variant tags while the Smoke Gate protects your API budget from unverified full runs.
---

## The problem

Comparing runs launched on different datasets—or accidentally kicking off an untested prompt edit across 10,000 records—produces misleading benchmarks and surprise API bills.

## 1. Fair A/B comparisons (`--matrix` & `--variant`)

Tag comparable experiments up front so **Studio UI** and CLI reports group them cleanly into side-by-side columns:

```bash
npm run aqven -- run example.triage \
  --dataset datasets/triage.json --smoke 20 \
  --matrix model-bench-01 \
  --variant model=deepseek-flash,temp=0

npm run aqven -- run example.triage \
  --dataset datasets/triage.json --smoke 20 \
  --model google/gemini-2.5-flash \
  --matrix model-bench-01 \
  --variant model=gemini-flash,temp=0
```

Keep one locked dataset and Golden version per matrix and vary **one declared axis** at a time. Changing the dataset creates a new baseline, not a prompt or model delta.

## 2. How the Smoke Gate protects your budget

Every `--full` run (and every `aqven stabilize` group) requires an existing `done` smoke run on the **exact same `probe_hash` and dataset**. If you edited a prompt, schema, or workflow file since your last smoke, AQVEN throws `SmokeGateError` and prints the exact smoke command to run first.

The smoke run is a **content gate**, not a checkbox: inspect `aqven conclude <smoke-id>`, verify checks and actual prompt/output pairs, log a `aqven note`, and only then proceed to `--full`.

## See also

- [CLI trace triage & time-travel resume](/tooling/cli-debugging/)
- [Provider governance & LlmQueue](/tooling/config-and-queues/)
