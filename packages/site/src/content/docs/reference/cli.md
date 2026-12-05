---
title: CLI command reference
description: Every AQVEN CLI subcommand, flag, semantic step selector, and JSON output option for authoring, running, debugging, benchmarking, and serving Studio UI or MCP.
---

## Invocation

Inside any AQVEN project:

```bash
npx aqven <command> [args]
# Or via package.json script:
npm run aqven -- <command> [args]
```

## Authoring, validation & execution

```bash
aqven probes
aqven probe validate <id>
aqven probe test <id> --dataset <path> [--limit N] [--chaos N] [--keep-db]
aqven run <id> --dataset <path> [--smoke N | --full] [--model <m>] \
  [--concurrency max|safe|sequential|manual:N] [--retry standard|aggressive|none] \
  [--matrix <id>] [--variant k=v,...] [--force]
aqven resume <run-id> [--step <id> | --restart]
aqven stabilize <id> --dataset <path> [-n 10]
aqven evaluate recompute [<run-id>] [--probe <id>] [--all] [--json]
aqven stability recompute <matrix-id>
aqven run finalize <id> --orphaned --reason "..." [--yes] [--json]
```

## Inspection, traces & iteration history

```bash
aqven runs [--probe <id>] [--matrix [id]] [--status a,b] [--kind smoke|full] \
  [--dataset <ref>] [--hash <prefix>] [--since <iso>] [--limit N] [--json]
aqven run <run-id> [--trace] [--steps] [--attempts] [--checks] [--metrics] \
  [--notes] [--artifacts] [--result] [--input] [--events] [--recompute] [--golden [--recompute]] [--json]
aqven step <step-row-id | run-id:step-id[#N]> [--input] [--output] [--attempts] [--out <path>] [--json]
aqven attempt <id> [--input] [--prompt] [--messages] [--raw] [--parsed] [--error-details] [--usage] [--out <path>] [--json]
aqven artifact <run-id> <name> [--out <path>] [--json]
aqven conclude <run-id>
aqven note --run <id> "<learning + hypothesis + ONE next variable>"
aqven history <probe-id>
aqven definitions [--probe <id>] [--kind probe|agent] [--json]
aqven definition <hash> [--content | --graph] [--out <path>] [--json]
aqven definition diff <hash-a> <hash-b> [--json]
aqven matrices [--probe <id>] [--limit N] [--json]
aqven matrix <id> [--runs] [--infra] [--report] [--items] [--json]
```

## Golden datasets, servers & storage

```bash
aqven golden list | show | verdicts | queue | ingest | build | approve | fork
aqven compare --run <run-id> --golden <name> [--version N]
aqven db info [--counts] [--json]
aqven db prune-checkpoints [--older-than 7d] [--dry-run]
aqven studio [--port 4174]
aqven ui [--port 4173]
aqven api [--port 4174]
aqven mcp [--enable-finalize]
```
