---
title: CLI command reference
description: Every AQVEN CLI subcommand, flag, pipeline campaign control, HITL action, semantic step selector, and JSON output option for authoring, running, debugging, benchmarking, and serving Studio UI or MCP.
---

## Invocation

Inside any AQVEN project:

```bash
npx aqven <command> [args]
# Or via package.json script:
npm run aqven -- <command> [args]
```

## Probes: authoring, validation & execution

```bash
aqven probes
aqven probe validate <id>
aqven probe test <id> --dataset <path> [--limit N] [--chaos N] [--keep-db]
aqven run <id> --dataset <path> [--smoke N | --full] [--model <m>] \
  [--concurrency max|safe|sequential|manual:N] [--retry standard|aggressive|none] \
  [--matrix <id>] [--variant k=v,...] [--force]
aqven resume <run-id> [--action <name>] [--resume-data '<json>'] \
  [--step <id> | --restart] [--force-danger]
aqven stabilize <id> --dataset <path> [-n 10]
aqven evaluate recompute [<run-id>] [--probe <id>] [--all] [--json]
aqven stability recompute <matrix-id>
aqven run finalize <id> --orphaned --reason "..." [--yes] [--json]
```

## Multi-stage pipelines, HITL & Asynchronous Batch Inference

```bash
aqven pipelines
aqven pipeline validate <id> [--batch] [--json]
aqven pipeline test <id> --dataset <path> [--limit N] [--auto-action <action>] [--batch] [--simulate-disconnect]
aqven pipeline run <id> --dataset <path> [--smoke N | --full] [--batch | --batch-detach] [--force] \
  [--mode settle|fail_fast|auto] [--on-check-fail block|continue|suspend] \
  [--only k1,k2] [--model <m>] [--from-run <id> [--stage <id>] [--reason <code>]]
aqven pipeline resume <pipeline-run-id> --action <name> [--resume-data '<json>'] \
  [--stage <id>] [--reason <code>] [--items k1,k2]
aqven pipeline retry <pipeline-run-id> [--stage <stage-id>] [--items k1,k2] \
  [--model <m>] [--force-danger] [--json]

aqven batch list [--pipeline-run <id>] [--active] [--json]
aqven batch sync [--pipeline-run <id>] [--batch <id>] [--no-resume] [--json]
aqven batch retry <batch-job-id> [--provider <slug> | --auto-provider | --fallback-sync] [--json]
aqven batch cancel <batch-job-id> [--json]
```

| Pipeline, batch & recovery command / flag | Purpose |
|---|---|
| `aqven pipelines` | List all discovered `pipelines/<name>/pipeline.ts` definitions, stage counts, execution modes, and `onCheckFail` defaults. |
| `aqven pipeline validate <id> [--batch]` | `$0` static DAG & contract check; pass `--batch` to also inspect Zod multimodal fields, `BatchTransportCapabilities`, per-stage `BatchStageMode`, and `batch-*` diagnostics. |
| `aqven pipeline test <id> --dataset <path> [--batch] [--simulate-disconnect]` | `$0` deterministic mock execution in an isolated temp DB (`--limit N`, `--auto-action <action>` for HITL steps; `--batch` exercises multi-poll `BatchTransport` waves, and `--simulate-disconnect` proves detached `waiting_batch` + `syncPipelineBatches` recovery). |
| `aqven pipeline run <id> --dataset <path> [--batch \| --batch-detach]` | Execute a multi-item campaign under `aqven.config.ts` governance (`--smoke N` required before `--full`; `--batch` submits & polls provider batch waves attached; `--batch-detach` submits the wave, parks in `waiting_batch` at `$0` idle CPU, and exits). |
| `aqven batch list` | List durable provider batch jobs (`batch_jobs`) with wave index, stage, status, `completed/total` request counts, media counts, provider pin, external batch ID, and cost (`--pipeline-run <id>`, `--active`, `--json`). |
| `aqven batch sync` | Poll active remote provider batches (supports full IDs or short prefixes on `--pipeline-run` and `--batch`), ingest completed/failed items (with `fallbackProviderPins` batch failover and `offendingCustomId` poison-pill quarantine), and resume `waiting_batch` pipeline runs unless `--no-resume` is passed. |
| `aqven batch retry <batch-job-id>` | Re-submit a parked `failed` / `expired` / `cancelled` batch job to a different batch provider (`--provider <slug>` or `--auto-provider`, keeping 100% batch mode), or pass `--fallback-sync` to execute that wave on live `LlmQueue`. |
| `aqven batch cancel <batch-job-id>` | Cancel an in-flight provider batch job (by full ID or unique prefix) and mark pending items `cancelled`. |
| `aqven pipeline resume <pipeline-run-id>` | Batch-resolve suspended HITL items by `--action <name>` (including `retry_with_note` with `--resume-data '{"note":"..."}'` to re-run a paused stage agent with human guidance) and/or `--resume-data '<json>'`, optionally scoped by `--stage`, `--reason`, or `--items`. |
| `aqven pipeline retry <pipeline-run-id>` | Recover failed, blocked, or aborted campaign items **in place** from durable stage/branch checkpoints (or re-run a specific `--stage` across `--items`). |
| `--force-danger` | Allow `aqven resume` or `aqven pipeline retry` to rehydrate upstream checkpoints after `probe_hash` / `pipeline_hash` changed (use only when upstream checkpoint schemas remain compatible). |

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
aqven history <probe-id> [--limit N]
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
