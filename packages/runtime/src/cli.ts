import { existsSync } from "node:fs";
import path from "node:path";
import type { ConcurrencyPolicy, RetryPolicyName } from "@aqven/core";
import type { PipelineExecutionMode, StageCheckPolicy } from "@aqven/db";
import {
	DEFAULT_DB_URL,
	createPlatformDb,
	createPlatformJournalWriteDb,
	createPlatformReadDb,
} from "@aqven/db";
import { Journal } from "@aqven/journal";
import {
	cancelBatchJobById,
	listBatchJobsOf,
	retryBatchJobById,
} from "./api/batches";
import { selfTestPipelineBatch } from "./batch-selftest";
import { validatePipelineBatchReadiness } from "./batch-validate";
import {
	pruneWorkflowCheckpoints,
	resolveCheckpointRetentionDays,
} from "./checkpoint-retention";
import {
	type AqvenConfig,
	loadAqvenConfig,
	projectEmbedderOf,
	resolveWorkflowMaxInFlight,
} from "./config";
import { executeJournalCommand } from "./journal-read";
import { PROBE_DIR_CANDIDATES } from "./journal-read/commands";
import {
	type RecomputeEvaluationResult,
	createLifecycleRegistry,
	markMatrixBatchRunning,
	readStabilityReport,
	recomputeRunEvaluation,
	unmarkMatrixBatchRunning,
} from "./lifecycle";
import { startPlatformMcp } from "./mcp/stdio";
import { type ParsedArgs, parseArgs } from "./parse-args";
import {
	discoverPipelines,
	resolvePipelinesDir,
	resumePipelineHitl,
	retryPipelineRun,
	runPipeline,
	selfTestPipeline,
	syncPipelineBatches,
	validatePipelineDefinition,
} from "./pipeline";
import { discoverProbes } from "./registry";
import { type RunSummary, SmokeGateError, createProbeRuntime } from "./runtime";
import { AdaptiveRepPool, parseParallelReps } from "./stability-pool";

// CLI stays silent-exit on closed pipes (| head, | tail).
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
	if (error.code === "EPIPE") process.exit(0);
	throw error;
});

/** PROBE_DIR resolution (backend-gaps #12): explicit env wins; otherwise
 *  auto-discovery of the project conventions, ANNOUNCED on stderr — never
 *  the silent legacy src/probes fallback (pitfall ui-server--silent-legacy-
 *  probe-dir). No candidate exists → loud error, same as the JSON API.
 *  Memoized: one resolution (and one announcement) per process. */
let resolvedProbesDir: string | undefined;
function resolveProbesDir(): string {
	if (resolvedProbesDir) return resolvedProbesDir;
	if (process.env.PROBE_DIR) {
		const dir = path.resolve(process.env.PROBE_DIR);
		if (!existsSync(dir)) {
			throw new Error(
				`PROBE_DIR "${dir}" does not exist. Set PROBE_DIR to a readable probes directory.`,
			);
		}
		resolvedProbesDir = dir;
		return dir;
	}
	for (const candidate of PROBE_DIR_CANDIDATES) {
		const dir = path.resolve(candidate);
		if (existsSync(dir)) {
			console.error(
				`[aqven] PROBE_DIR unset — auto-discovered ${candidate} (set PROBE_DIR to override)`,
			);
			resolvedProbesDir = dir;
			return dir;
		}
	}
	throw new Error(
		`No probe directory found (tried: ${PROBE_DIR_CANDIDATES.join(", ")}). Set PROBE_DIR explicitly.`,
	);
}

const USAGE = `Usage:
  aqven run <probe-id> --dataset <path> [options]
  aqven run <run-id> [--trace] [--steps] [--attempts] [--recompute] [--golden [--recompute]] [--json]   read a run; --recompute refreshes probe.evaluate checks/metrics; --golden = persisted run-vs-golden report
  aqven step <step-row-id|run-id:step-id[#N]> [--input] [--output] [--attempts] [--out <path>] [--json]
  aqven list [--probe <probe-id>]
  aqven probes
  aqven probe test <id> --dataset <path> [--limit N] [--chaos N] [--keep-db]
  aqven probe validate <id>
  aqven pipelines
  aqven pipeline validate <id> [--batch] [--json]
  aqven pipeline test <id> --dataset <path> [--limit N] [--auto-action <action>] [--batch] [--simulate-disconnect]
  aqven pipeline run <id> --dataset <path> [--smoke N|--full] [--batch|--batch-detach] [--mode settle|fail_fast|auto] [--on-check-fail block|continue|suspend] [--only k1,k2] [--from-run <id> [--stage <id>] [--reason <code>]]
  aqven pipeline resume <pipeline-run-id> --action <name> [--stage <id>] [--reason <code>] [--items k1,k2]
  aqven pipeline retry <pipeline-run-id> [--stage <stage-id>] [--items <k1,k2>] [--model <id>] [--force-danger] [--json]
  aqven batch list [--pipeline-run <id>] [--active] [--json]
  aqven batch sync [--pipeline-run <id>] [--batch <id>] [--no-resume] [--json]
  aqven batch retry <batch-job-id> [--provider <slug>|--auto-provider|--fallback-sync] [--json]
  aqven batch cancel <batch-job-id>
  aqven resume <run-id> [--action <name>] [--step <id>] [--restart] [--force-danger]
  aqven evaluate recompute [<run-id>] [--probe <probe-id>] [--all] [--json]
  aqven note --run <run-id> <conclusion text>
  aqven history <probe-id> [--limit N]
  aqven compare --run <run-id> --golden <name> [--version N] [--artifact result]
  aqven golden queue --run <run-id> [--artifact result] [--kind item]
  aqven golden ingest --file <review.jsonl> [--kind item] [--run <run-id>]
  aqven golden build --name <name> [--kind item]
  aqven golden approve --set <golden-id>
  aqven golden fork --set <golden-id>
  aqven golden list
  aqven stabilize <probe-id> --dataset <path> [-n 10]
  aqven stability recompute <matrix-id>
  aqven db prune-checkpoints [--older-than Nd] [--dry-run]
  aqven studio [--port 4174] launch bundled AQVEN Studio SPA + JSON API
  aqven ui [--port 4173]
  aqven api [--port 4174]   read-only JSON API for studio (separate from ui)
  aqven mcp [--enable-finalize]

Options for run:
  --smoke N            smoke run (kind=smoke), input.limit = N
  --full               full run; requires a done smoke with the same probe_hash
  --force              bypass the smoke gate (recorded in the run)
  --model <id>         override the probe's model for this run
  --retry <p>          standard | aggressive | none
  --matrix <id>        matrix group id (compare columns in UI)
  --variant <k=v,..>   variant coordinates of this matrix cell

Concurrency & rate-limit strategies are configured once in aqven.config.ts
(providers, defaultLimit, and workflows.maxInFlight).

Review loop (human-in-the-loop, pre-UI):
  1. golden queue   → JSONL per run item; fill verdict/correction/rationale
  2. golden ingest  → writes verdicts (only lines with verdict keep|drop|fix)
  3. golden build   → draft golden set: keep → candidate, fix → correction
  4. golden approve → set becomes immutable (fork to change it later)
  5. compare        → run vs golden: artifact golden-comparison + metric golden_match
`;

function parseVariant(
	raw: string | undefined,
): Record<string, string> | undefined {
	if (!raw) return undefined;
	const variant: Record<string, string> = {};
	for (const pair of raw.split(",")) {
		const [key, value] = pair.split("=");
		if (!key || value === undefined) {
			throw new Error(`Invalid --variant entry: ${pair} (expected k=v)`);
		}
		variant[key] = value;
	}
	return variant;
}

async function runCommand(parsed: ParsedArgs): Promise<number> {
	const probeId = parsed.positionals[0];
	const dataset = parsed.flags.get("--dataset");
	if (!probeId || !dataset) {
		console.error("run requires <probe-id> and --dataset <path>");
		return 1;
	}
	const discovered = await discoverProbes(resolveProbesDir());
	const loaded = discovered.probes.get(probeId);
	if (!loaded) {
		console.error(
			`Unknown probe "${probeId}". Known probes: ${[...discovered.probes.keys()].join(", ") || "(none)"}`,
		);
		for (const error of discovered.errors) {
			console.error(`  ${error.dir}: failed to load — ${error.error}`);
		}
		return 1;
	}

	const smoke = parsed.flags.get("--smoke");
	const kind = smoke !== undefined ? "smoke" : "full";
	const limit =
		smoke !== undefined && smoke !== "true" ? Number(smoke) : undefined;
	if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
		console.error(`Invalid --smoke value: ${smoke}`);
		return 1;
	}

	const runtime = await createProbeRuntime({
		probesDir: resolveProbesDir(),
	});
	const onSignal = async () => {
		await runtime.abortCurrentRun();
		await runtime.close();
		process.exit(130);
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);
	try {
		const summary = await runtime.runProbe(loaded.definition, {
			datasetRef: dataset,
			limit,
			kind,
			force: parsed.flags.has("--force"),
			matrixId: parsed.flags.get("--matrix"),
			variant: parseVariant(parsed.flags.get("--variant")),
			modelOverride: parsed.flags.get("--model"),
			policyOverride: {
				concurrency: parsed.flags.get("--concurrency") as
					| ConcurrencyPolicy
					| undefined,
				retry: parsed.flags.get("--retry") as RetryPolicyName | undefined,
			},
		});
		console.log(
			`run ${summary.runId} probe=${probeId} hash=${summary.probeHash.slice(0, 12)} status=${summary.status}`,
		);
		if (summary.error) console.error(`error: ${summary.error}`);
		console.log(
			`next: aqven conclude ${summary.runId.slice(0, 8)} — analyze this run and record a conclusion`,
		);
		return summary.status === "done" ? 0 : 1;
	} catch (error) {
		if (error instanceof SmokeGateError) {
			console.error(error.message);
			return 2;
		}
		console.error(error instanceof Error ? error.message : String(error));
		return 1;
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		await runtime.close();
	}
}

async function listCommand(parsed: ParsedArgs): Promise<number> {
	const client = await createPlatformDb();
	try {
		const probe = parsed.flags.get("--probe");
		const result = await client.execute(
			probe
				? {
						sql: `SELECT run_id, probe_id, kind, status, started_at, model_requested
						      FROM runs WHERE probe_id = ? ORDER BY started_at DESC LIMIT 50`,
						args: [probe],
					}
				: `SELECT run_id, probe_id, kind, status, started_at, model_requested
				   FROM runs ORDER BY started_at DESC LIMIT 50`,
		);
		for (const row of result.rows) {
			console.log(
				[
					String(row.started_at),
					String(row.run_id).slice(0, 8),
					row.probe_id,
					row.kind,
					row.status,
					row.model_requested ?? "",
				].join("  "),
			);
		}
		return 0;
	} finally {
		client.close();
	}
}

async function probesCommand(): Promise<number> {
	const discovered = await discoverProbes(resolveProbesDir());
	for (const [id, loaded] of discovered.probes) {
		console.log(`${id}  (${loaded.dir})`);
	}
	for (const error of discovered.errors) {
		console.log(`ERROR  ${error.dir}: ${error.error}`);
	}
	return discovered.errors.length > 0 ? 1 : 0;
}

/** aqven resume <run-id> [--step <id>] [--force-danger] | --restart for a crashed running run. */
async function resumeCommand(parsed: ParsedArgs): Promise<number> {
	const restart = parsed.flags.has("--restart");
	const forceDangerVal = parsed.flags.get("--force-danger");
	const forceDanger = forceDangerVal !== undefined;
	const runPrefix =
		parsed.positionals[0] ??
		(forceDangerVal && forceDangerVal !== "true" ? forceDangerVal : undefined);
	if (!runPrefix) {
		console.error("resume requires <run-id> of the failed run");
		return 1;
	}
	const client = await createPlatformDb();
	let run: Record<string, unknown>;
	try {
		const found = await client.execute({
			sql: `SELECT run_id, probe_id, status, pipeline_run_id, pipeline_id, item_key FROM runs
			      WHERE run_id = ? OR run_id LIKE ? ORDER BY started_at DESC`,
			args: [runPrefix, `${runPrefix}%`],
		});
		if (found.rows.length !== 1) {
			console.error(`Run "${runPrefix}" not found (or ambiguous).`);
			return 1;
		}
		run = found.rows[0] as Record<string, unknown>;
	} finally {
		client.close();
	}
	const hitlAction = parsed.flags.get("--action");
	const hitlDataRaw = parsed.flags.get("--resume-data");
	if (
		run.status === "suspended" &&
		!restart &&
		(hitlAction !== undefined || hitlDataRaw !== undefined)
	) {
		const resumeData =
			hitlDataRaw !== undefined ? JSON.parse(hitlDataRaw) : undefined;
		const probesDir = resolveProbesDir();
		if (run.pipeline_run_id && run.pipeline_id && run.item_key) {
			const discoveredPipelines = await discoverPipelines(
				resolvePipelinesDir(probesDir),
				probesDir,
			);
			const loadedPipe = discoveredPipelines.pipelines.get(
				String(run.pipeline_id),
			);
			if (!loadedPipe) {
				console.error(`Pipeline "${String(run.pipeline_id)}" not found.`);
				return 1;
			}
			const runtime = await createProbeRuntime({ probesDir });
			try {
				const summary = await resumePipelineHitl(
					runtime,
					loadedPipe.definition,
					{
						pipelineRunId: String(run.pipeline_run_id),
						action: hitlAction,
						resumeData,
						itemKeys: [String(run.item_key)],
					},
					probesDir,
				);
				console.log(
					`pipeline_run ${summary.pipelineRunId} matched=${summary.matchedCount} status=${summary.status}`,
				);
				return summary.status === "done" || summary.status === "suspended"
					? 0
					: 1;
			} finally {
				await runtime.close();
			}
		}
		const discoveredProbes = await discoverProbes(probesDir);
		const loadedProbe = discoveredProbes.probes.get(String(run.probe_id));
		if (!loadedProbe) {
			console.error(`Probe "${String(run.probe_id)}" not found.`);
			return 1;
		}
		const runtime = await createProbeRuntime({ probesDir });
		try {
			const summary = await runtime.resumeHitlProbe(loadedProbe.definition, {
				runId: String(run.run_id),
				action: hitlAction,
				resumeData,
			});
			console.log(
				`run ${summary.runId} probe=${String(run.probe_id)} status=${summary.status}`,
			);
			if (summary.error) console.error(summary.error);
			return summary.status === "done" || summary.status === "suspended"
				? 0
				: 1;
		} finally {
			await runtime.close();
		}
	}
	if (run.status === "running" && !restart) {
		console.error(
			`run ${String(run.run_id)} is running; use --restart after confirming its process is dead`,
		);
		return 1;
	}

	const discovered = await discoverProbes(resolveProbesDir());
	const loaded = discovered.probes.get(String(run.probe_id));
	if (!loaded) {
		console.error(
			`Probe "${String(run.probe_id)}" is not in the registry anymore.`,
		);
		return 1;
	}
	const explicitStep = parsed.flags.get("--step");
	const stepId = explicitStep ?? loaded.definition.resume?.stepId;
	if (!restart && !stepId) {
		console.error(
			"resume requires --step <id> for a probe without a default trace-resume target",
		);
		return 1;
	}
	if (!restart && forceDanger) {
		console.error(
			`[FORCE-DANGER] Resuming run ${String(run.run_id)} across potential probe_hash changes — ensure upstream checkpoint schemas remain compatible.`,
		);
	}
	const runtime = await createProbeRuntime({
		probesDir: resolveProbesDir(),
	});
	const onSignal = async () => {
		await runtime.abortCurrentRun();
		await runtime.close();
		process.exit(130);
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);
	try {
		const policyOverride = {
			concurrency: parsed.flags.get("--concurrency") as never,
			retry: parsed.flags.get("--retry") as never,
		};
		const summary = restart
			? await runtime.restartProbe(loaded.definition, {
					runId: String(run.run_id),
					modelOverride: parsed.flags.get("--model"),
					policyOverride,
				})
			: await runtime.resumeProbe(loaded.definition, {
					runId: String(run.run_id),
					stepId: stepId as string,
					useProbeDefaultInput: !explicitStep,
					forceDanger,
					modelOverride: parsed.flags.get("--model"),
					policyOverride,
				});
		console.log(
			`run ${summary.runId} probe=${String(run.probe_id)} hash=${summary.probeHash} status=${summary.status} ${restart ? "restart=true" : `resumedFrom=${String(run.run_id)} step=${stepId}`}`,
		);
		if (summary.error) console.error(summary.error);
		return summary.status === "done" ? 0 : 1;
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		return 1;
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		await runtime.close();
	}
}

/** aqven stabilize <id> --dataset <p> [-n 10] — stability run:
 * N identical full runs of one version + cross-run report
 * (.aqven/stability/<probe>/<matrix>.json). Design: docs/stability-run.md. */
async function stabilizeCommand(parsed: ParsedArgs): Promise<number> {
	const probeId = parsed.positionals[0];
	const dataset = parsed.flags.get("--dataset");
	if (!probeId || !dataset) {
		console.error("stabilize requires <probe-id> and --dataset <path>");
		return 1;
	}
	const n = parsed.flags.get("-n") ? Number(parsed.flags.get("-n")) : 10;
	if (!Number.isInteger(n) || n < 2 || n > 100) {
		console.error(
			"-n must be an integer 2..100 (ICC convergence: 8–16 for structured tasks)",
		);
		return 1;
	}
	// Concurrency & parallel-reps pool size: governed by aqven.config.ts when
	// configured; legacy --parallel-reps K (1..10) remains tolerated for tests.
	const explicitParallelReps = parsed.flags.get("--parallel-reps");
	let parallelReps: number;
	try {
		parallelReps = parseParallelReps(explicitParallelReps);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		return 1;
	}
	const probesDir = resolveProbesDir();
	const [discovered, projectConfig] = await Promise.all([
		discoverProbes(probesDir),
		loadAqvenConfig(probesDir),
	]);
	const loaded = discovered.probes.get(probeId);
	if (!loaded) {
		console.error(`Unknown probe "${probeId}".`);
		return 1;
	}
	if (
		explicitParallelReps === undefined &&
		Boolean(
			projectConfig?.providers ||
				projectConfig?.defaultLimit ||
				projectConfig?.workflows?.maxInFlight,
		)
	) {
		parallelReps = Math.max(
			1,
			Math.min(10, n, resolveWorkflowMaxInFlight(projectConfig)),
		);
	}
	const matrixId = `stab-${probeId}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "")}`;
	const runtime = await createProbeRuntime({
		probesDir,
	});
	// Signal handlers mirror runCommand (battle defect 2026-11-25): without
	// them VoltAgent's sole SIGTERM handler shuts down and exit(0)s SILENTLY,
	// leaving the current rep orphaned as running. Abort finalizes the active
	// run as aborted and the death is logged to the launch log.
	const poolAbort = new AbortController();
	const onSignal = (signal: string) => async () => {
		if (parallelReps === 1) {
			console.error(
				`[stabilize] received ${signal} — aborting the current rep of ${matrixId}`,
			);
			await runtime.abortCurrentRun();
		} else {
			// The pool owns EVERY in-flight rep; abortCurrentRun only knows the
			// last active run. Stop new waves, then finalize all non-terminal
			// runs of this matrix from the journal truth (same aborted shape).
			console.error(
				`[stabilize] received ${signal} — aborting all in-flight reps of ${matrixId}`,
			);
			poolAbort.abort();
			const client = await createPlatformDb();
			try {
				const rows = await client.execute({
					sql: `SELECT run_id FROM runs
					      WHERE matrix_id = ? AND status IN ('running', 'evaluating')`,
					args: [matrixId],
				});
				for (const row of rows.rows) {
					await runtime.journal.finishRun(String(row.run_id), "aborted", {
						error: "aborted by signal",
					});
				}
			} finally {
				client.close();
			}
		}
		await runtime.close();
		process.exit(130);
	};
	const onSigint = onSignal("SIGINT");
	const onSigterm = onSignal("SIGTERM");
	process.on("SIGINT", onSigint);
	process.on("SIGTERM", onSigterm);
	const runIds: string[] = [];
	markMatrixBatchRunning(matrixId);
	try {
		if (parallelReps === 1) {
			// Sequential path — byte-identical to the pre-pool stabilize loop.
			for (let rep = 1; rep <= n; rep++) {
				const summary = await runtime.runProbe(loaded.definition, {
					datasetRef: dataset,
					kind: "full",
					matrixId,
					variant: { rep },
					policyOverride: {
						concurrency: parsed.flags.get("--concurrency") as never,
						retry: parsed.flags.get("--retry") as never,
					},
				});
				runIds.push(summary.runId);
				if (rep === 1) {
					// Persist the planned repeat count at launch (repeatsPlanned
					// source for CLI-launched matrices; UI/API launches persist it
					// in the registry + ui_stability_launch audit event).
					await runtime.journal.emit(summary.runId, "stability_launch", {
						matrixId,
						n,
						probeId,
						dataset,
					});
				}
				console.log(
					`rep ${rep}/${n}: run ${summary.runId.slice(0, 8)} ${summary.status}`,
				);
			}
		} else {
			// Parallel path (owner @101): ONE process owns the whole pool, so
			// ownership/stop-all and the signal handlers above cover every rep.
			// The adaptive limit backs off on 429 (verified policy) and never
			// exceeds the requested K.
			let launchEmitted = false;
			const preRunErrors: string[] = [];
			const pool = new AdaptiveRepPool<number, RunSummary>({
				maxLimit: parallelReps,
				executeRep: async (rep) => {
					let summary: RunSummary;
					try {
						summary = await runtime.runProbe(loaded.definition, {
							datasetRef: dataset,
							kind: "full",
							matrixId,
							variant: { rep },
							policyOverride: {
								concurrency: parsed.flags.get("--concurrency") as never,
								retry: parsed.flags.get("--retry") as never,
							},
						});
					} catch (error) {
						// Failed BEFORE a run existed (smoke gate, input prep):
						// no runId to report — surface as a rep error.
						const message =
							error instanceof Error ? error.message : String(error);
						preRunErrors.push(`rep ${rep}/${n}: ${message}`);
						console.error(`rep ${rep}/${n}: ${message}`);
						return { status: "error", error };
					}
					if (!launchEmitted) {
						// Flag set synchronously: concurrent completions emit once.
						launchEmitted = true;
						await runtime.journal.emit(summary.runId, "stability_launch", {
							matrixId,
							n,
							probeId,
							dataset,
							parallelReps,
						});
					}
					console.log(
						`rep ${rep}/${n}: run ${summary.runId.slice(0, 8)} ${summary.status}`,
					);
					return {
						status: summary.status === "done" ? "passed" : "error",
						...(summary.error !== undefined ? { error: summary.error } : {}),
						...(summary.rateLimitedRetries !== undefined
							? { rateLimitedRetries: summary.rateLimitedRetries }
							: {}),
						result: summary,
					};
				},
			});
			const results = await pool.run(
				Array.from({ length: n }, (_, index) => index + 1),
				{ signal: poolAbort.signal },
			);
			// runIds keep REP order even when reps complete out of order.
			for (const settled of results) {
				if (settled.result) runIds.push(settled.result.runId);
			}
			if (preRunErrors.length > 0) return 1;
		}
	} finally {
		unmarkMatrixBatchRunning(matrixId);
		process.off("SIGINT", onSigint);
		process.off("SIGTERM", onSigterm);
		await runtime.close();
	}

	const client = await createPlatformDb();
	try {
		const config = projectConfig ?? (await loadAqvenConfig(probesDir));
		const ctx = {
			client,
			probes: discovered.probes,
			config,
			// Owner @96: the finalize derive runs on a worker thread — the CLI
			// event loop stays free. Same DB + on-disk registry as this ctx.
			recomputeWorker: { dbUrl: DEFAULT_DB_URL, probeDir: probesDir },
		};
		// One computation owner: the built-in matrixCompleted adapter. Project
		// hooks run afterwards; no duplicate live computation in this command.
		await createLifecycleRegistry(config?.hooks).matrixCompleted(matrixId, ctx);
		const result = await readStabilityReport(matrixId, ctx);
		if (result.state === "not_computed") {
			throw new Error(`Lifecycle hook did not persist matrix ${matrixId}`);
		}
		const { report, goldenReport } = result.stored.payload;
		const { mkdir, writeFile } = await import("node:fs/promises");
		const outDir = path.resolve(".aqven", "stability", probeId);
		await mkdir(outDir, { recursive: true });
		const outPath = path.join(outDir, `${matrixId}.json`);
		await writeFile(
			outPath,
			JSON.stringify(
				{
					matrixId,
					probeId,
					dataset,
					runIds,
					// Load profile metadata only for a real pool launch — K=1
					// files stay byte-identical to the sequential form.
					...(parallelReps > 1 ? { parallelReps } : {}),
					report,
					goldenReport,
				},
				null,
				2,
			),
			"utf8",
		);
		console.log(
			`\nstability report (${outPath}, persisted in stability_reports):`,
		);
		console.log(
			`  pass@1 ${report.passAt1.toFixed(3)} · pass^${n} ${report.passAtM.toFixed(3)} · gap ${report.gap.toFixed(3)}`,
		);
		console.log(
			`  items ${report.itemsTotal}: stable ${report.stableCount}, flaky ${report.flakyCount}, never ${report.neverCount}`,
		);
		console.log(
			`  pairwise similarity ${report.meanPairwiseSimilarity?.toFixed(3) ?? "—"} (${report.identicalPairs}/${report.totalPairs} identical)`,
		);
		for (const field of report.fieldStability ?? []) {
			console.log(`    ${field.field}: ${field.mean.toFixed(3)}`);
		}
		if (goldenReport && loaded.definition.golden) {
			console.log(
				`  golden (${loaded.definition.golden.set ?? loaded.definition.golden.file}): all-runs ${goldenReport.allRunsRate.toFixed(3)} · coverage avg ${goldenReport.meanCoverage.toFixed(3)} · min ${goldenReport.minCoverage.toFixed(3)} · max ${goldenReport.maxCoverage.toFixed(3)}`,
			);
			const goldenPreview = goldenReport.flaky.slice(0, 5);
			if (goldenPreview.length > 0) {
				console.log(
					`    flaky golden (showing ${goldenPreview.length} of ${goldenReport.flaky.length}):`,
				);
			}
			for (const item of goldenPreview) {
				const text =
					item.text.length > 70 ? `${item.text.slice(0, 70)}…` : item.text;
				console.log(`    flaky golden ${item.present}/${item.runs} ${text}`);
			}
		}
		console.log(
			`  infra: done ${report.infra.done} error ${report.infra.error} retries ${report.infra.retries} runaway ${report.infra.runawayAttempts} cost $${report.infra.totalCost.toFixed(3)}`,
		);
		const flakyPreview = report.flaky.slice(0, 10);
		if (flakyPreview.length > 0) {
			console.log(
				`  flaky items (showing ${flakyPreview.length} of ${report.flaky.length}):`,
			);
		}
		for (const item of flakyPreview) {
			const text =
				item.text.length > 80 ? `${item.text.slice(0, 80)}…` : item.text;
			console.log(`    ${item.present}/${item.runs} ${text}`);
		}
		return report.infra.error > 0 ? 1 : 0;
	} finally {
		client.close();
	}
}

/** Recompute `probe.evaluate` (`checks` + `metrics`) at $0 from persisted `result` artifacts. */
async function evaluateCommand(parsed: ParsedArgs): Promise<number> {
	const subcommand = parsed.positionals[0];
	if (subcommand !== "recompute") {
		console.error(
			"evaluate recompute [<run-id>] [--probe <probe-id>] [--all] [--json]",
		);
		return 1;
	}
	const runIdArg = parsed.positionals[1];
	const probeFlag = parsed.flags.get("--probe");
	if (probeFlag === "true") {
		console.error("--probe requires a <probe-id> value");
		return 1;
	}
	const allFlag = parsed.flags.has("--all");
	const jsonFlag = parsed.flags.has("--json");
	const modeCount =
		(runIdArg ? 1 : 0) + (probeFlag ? 1 : 0) + (allFlag ? 1 : 0);
	if (modeCount !== 1) {
		console.error(
			"evaluate recompute requires exactly one of <run-id>, --probe <probe-id>, or --all",
		);
		return 1;
	}

	const probesDir = resolveProbesDir();
	const [discovered, config] = await Promise.all([
		discoverProbes(probesDir),
		loadAqvenConfig(probesDir),
	]);
	if (probeFlag && !discovered.probes.has(probeFlag)) {
		console.error(`Unknown probe "${probeFlag}".`);
		return 1;
	}

	const client = await createPlatformDb();
	try {
		if (runIdArg) {
			const res = await recomputeRunEvaluation(runIdArg, {
				client,
				probes: discovered.probes,
				config,
			});
			if (jsonFlag) {
				console.log(
					JSON.stringify({ recomputed: 1, skipped: 0, runs: [res] }, null, 2),
				);
			} else {
				console.log(
					`  [1] ${res.runId.slice(0, 8)} (${res.probeId}): checks=${res.checksCount} metrics=${res.metricsCount}`,
				);
				console.log("recomputed 1 runs (0 skipped without result artifact)");
			}
			return 0;
		}

		const targetProbes = probeFlag
			? [probeFlag]
			: [...discovered.probes.keys()];
		if (targetProbes.length === 0) {
			if (jsonFlag) {
				console.log(
					JSON.stringify({ recomputed: 0, skipped: 0, runs: [] }, null, 2),
				);
			} else {
				console.log("recomputed 0 runs (0 skipped without result artifact)");
			}
			return 0;
		}

		const placeholders = targetProbes.map(() => "?").join(",");
		const rows = (
			await client.execute({
				sql: `SELECT r.run_id, r.probe_id,
				             EXISTS (
				               SELECT 1 FROM artifacts a
				               WHERE a.run_id = r.run_id AND a.name = 'result'
				             ) AS has_result
				      FROM runs r
				      WHERE r.status = 'done' AND r.probe_id IN (${placeholders})
				      ORDER BY r.started_at ASC, r.run_id ASC`,
				args: targetProbes,
			})
		).rows;

		const recomputed: RecomputeEvaluationResult[] = [];
		let skipped = 0;
		for (const row of rows) {
			if (!Number(row.has_result)) {
				skipped += 1;
				continue;
			}
			const res = await recomputeRunEvaluation(String(row.run_id), {
				client,
				probes: discovered.probes,
				config,
			});
			recomputed.push(res);
			if (!jsonFlag) {
				console.log(
					`  [${recomputed.length}] ${res.runId.slice(0, 8)} (${res.probeId}): checks=${res.checksCount} metrics=${res.metricsCount}`,
				);
			}
		}

		if (jsonFlag) {
			console.log(
				JSON.stringify(
					{ recomputed: recomputed.length, skipped, runs: recomputed },
					null,
					2,
				),
			);
		} else {
			console.log(
				`recomputed ${recomputed.length} runs (${skipped} skipped without result artifact)`,
			);
		}
		return 0;
	} finally {
		client.close();
	}
}

/** Manual, explicit backfill/recompute for missing or stale matrix reports. */
async function stabilityCommand(parsed: ParsedArgs): Promise<number> {
	const subcommand = parsed.positionals[0];
	const matrixId = parsed.positionals[1];
	if (subcommand !== "recompute" || !matrixId) {
		console.error("stability recompute requires <matrix-id>");
		return 1;
	}
	const client = await createPlatformDb();
	try {
		const [discovered, config] = await Promise.all([
			discoverProbes(resolveProbesDir()),
			loadAqvenConfig(resolveProbesDir()),
		]);
		await createLifecycleRegistry(config?.hooks).matrixCompleted(matrixId, {
			client,
			probes: discovered.probes,
			config,
			recomputeWorker: { dbUrl: DEFAULT_DB_URL, probeDir: resolveProbesDir() },
		});
		const result = await readStabilityReport(matrixId, {
			client,
			probes: discovered.probes,
			config,
		});
		if (result.state === "not_computed") {
			throw new Error(`No report persisted for matrix ${matrixId}`);
		}
		console.log(
			`stability report ${matrixId}: state=${result.state} computed_at=${result.stored.computedAt} · pass@1=${result.stored.payload.report.passAt1.toFixed(3)} · pass^m=${result.stored.payload.report.passAtM.toFixed(3)}`,
		);
		return 0;
	} finally {
		client.close();
	}
}

async function dbCommand(parsed: ParsedArgs): Promise<number> {
	if (
		parsed.positionals.length !== 1 ||
		parsed.positionals[0] !== "prune-checkpoints"
	) {
		console.error(
			"db prune-checkpoints [--older-than Nd] [--dry-run] — remove old terminal standalone VoltAgent states",
		);
		return 1;
	}
	// DB maintenance needs no probes dir — config resolution stays best-effort
	// (env PROBE_DIR's parent, else cwd); never force probe discovery here.
	const config = await loadAqvenConfig(process.env.PROBE_DIR);
	const olderThanDays = resolveCheckpointRetentionDays(
		parsed.flags.get("--older-than"),
		config?.retention?.checkpoints?.olderThanDays,
	);
	const dryRun = parsed.flags.has("--dry-run");
	// A dry-run must not migrate, create or otherwise write the database.
	const client = dryRun
		? await createPlatformReadDb()
		: await createPlatformJournalWriteDb();
	try {
		const report = await pruneWorkflowCheckpoints(client, {
			olderThanDays,
			dryRun,
		});
		console.log(
			`checkpoint prune (${dryRun ? "dry-run" : "apply"}): olderThan=${olderThanDays}d cutoff=${report.cutoff} table=${report.tablePresent ? "present" : "absent"}`,
		);
		console.log(
			`voltagent_memory_workflow_states: total=${report.total} candidates=${report.candidates} deleted=${report.deleted} estimated_bytes=${report.estimatedBytes}`,
		);
		console.log(
			`protected: non_terminal=${report.protected.non_terminal} recent=${report.protected.recent} lineage=${report.protected.lineage} unlinked=${report.protected.unlinked}`,
		);
		if (dryRun) console.log("dry-run: no writes; omit --dry-run to apply");
		return 0;
	} finally {
		client.close();
	}
}

async function main(): Promise<number> {
	const parsed = parseArgs(process.argv.slice(2));
	const uiLaunchId = parsed.flags.get("--ui-launch");
	if (uiLaunchId) process.env.AQVEN_UI_LAUNCH_ID = uiLaunchId;
	switch (parsed.command) {
		case "run":
			if (parsed.flags.has("--dataset")) return runCommand(parsed);
			if (parsed.positionals[0] === "finalize") {
				return executeJournalCommand("finalize", parsed);
			}
			return executeJournalCommand("run", parsed);
		case "runs":
		case "list":
			return executeJournalCommand("runs", parsed);
		case "attempt":
			return executeJournalCommand("attempt", parsed);
		case "artifact":
			return executeJournalCommand("artifact", parsed);
		case "definitions":
			return executeJournalCommand("definitions", parsed);
		case "definition":
			if (parsed.positionals[0] === "diff") {
				return executeJournalCommand("definition-diff", {
					...parsed,
					positionals: parsed.positionals.slice(1),
				});
			}
			return executeJournalCommand("definition", parsed);
		case "step":
			return executeJournalCommand("step", parsed);
		case "matrices":
			return executeJournalCommand("matrices", parsed);
		case "matrix":
			return executeJournalCommand("matrix", parsed);
		case "resume":
			return resumeCommand(parsed);
		case "stabilize":
			return stabilizeCommand(parsed);
		case "stability":
			return stabilityCommand(parsed);
		case "evaluate":
			return evaluateCommand(parsed);
		case "db":
			if (parsed.positionals[0] === "info") {
				return executeJournalCommand("db-info", {
					...parsed,
					positionals: parsed.positionals.slice(1),
				});
			}
			return dbCommand(parsed);
		case "probes":
			return probesCommand();
		case "probe":
			return probeCommand(parsed);
		case "pipelines":
			return pipelinesListCommand();
		case "pipeline":
			return pipelineCommand(parsed);
		case "batch":
		case "batches":
			return batchCommand(parsed);
		case "note":
			return noteCommand(parsed);
		case "conclude":
			return concludeCommand(parsed);
		case "history":
			return historyCommand(parsed);
		case "golden":
			if (parsed.positionals[0] === "list") {
				return executeJournalCommand("golden-list", {
					...parsed,
					positionals: parsed.positionals.slice(1),
				});
			}
			if (parsed.positionals[0] === "show") {
				return executeJournalCommand("golden-show", {
					...parsed,
					positionals: parsed.positionals.slice(1),
				});
			}
			if (parsed.positionals[0] === "verdicts") {
				return executeJournalCommand("golden-verdicts", {
					...parsed,
					positionals: parsed.positionals.slice(1),
				});
			}
			return goldenCommand(parsed);
		case "compare":
			return compareCommand(parsed);
		case "studio":
			return studioCommand(parsed);
		case "ui":
			return uiCommand(parsed);
		case "api":
			return apiCommand(parsed);
		case "mcp":
			return startPlatformMcp(parsed);
		case "--help":
		case "-h":
		case "help":
			console.log(USAGE);
			return 0;
		default:
			console.error(USAGE);
			return 1;
	}
}

// ---------- probe selftest + validate ----------

async function probeCommand(parsed: ParsedArgs): Promise<number> {
	const subcommand = parsed.positionals[0];
	const probeId = parsed.positionals[1];
	if (!subcommand || !probeId) {
		console.error(
			"probe test <id> --dataset <path> [--limit N] [--chaos N]\n" +
				"probe validate <id>",
		);
		return 1;
	}
	const probesDir = resolveProbesDir();
	const discovered = await discoverProbes(probesDir);
	const loaded = discovered.probes.get(probeId);
	if (!loaded) {
		console.error(`Unknown probe "${probeId}".`);
		for (const error of discovered.errors) {
			console.error(`  ${error.dir}: failed to load — ${error.error}`);
		}
		return 1;
	}

	if (subcommand === "validate") {
		// ONE implementation shared with the API probe DTO (R75): the module
		// owns every check; the CLI renders its items as the exact FAIL/WARN
		// lines the former inline implementation printed (byte-identical).
		const { validateProbeDefinition, validationItemText } = await import(
			"./probe-validate"
		);
		const config = await loadAqvenConfig(probesDir);
		const result = await validateProbeDefinition(loaded.definition, {
			config,
			allProbes: [...discovered.probes.values()].map((e) => e.definition),
		});
		for (const note of result.notes) console.log(note);
		for (const warning of result.warnings) {
			console.log(`WARN ${validationItemText(warning)}`);
		}
		if (result.issues.length === 0) {
			console.log(`${probeId}: valid`);
			console.log(
				`iteration conclusions live in: aqven history ${probeId} (run chain, deltas, notes)`,
			);
			return 0;
		}
		for (const issue of result.issues) {
			console.log(`FAIL ${validationItemText(issue)}`);
		}
		return 1;
	}

	if (subcommand === "test") {
		const dataset = parsed.flags.get("--dataset");
		if (!dataset) {
			console.error("probe test requires --dataset <path>");
			return 1;
		}
		const limit = parsed.flags.get("--limit");
		const chaos = parsed.flags.get("--chaos");
		const { runProbeSelfTest } = await import("./selftest/selftest");
		const report = await runProbeSelfTest(loaded.definition, {
			datasetRef: dataset,
			limit: limit === undefined ? 2 : Number(limit),
			chaosFirstCalls: chaos === undefined ? undefined : Number(chaos),
			keepDb: parsed.flags.has("--keep-db"),
		});
		if (report.dbDir) {
			console.log(`selftest journal kept at: ${report.dbDir}/selftest.db`);
		}
		if (report.issues.length === 0) {
			console.log(
				`${probeId}: selftest passed (run ${report.runId.slice(0, 8)}, determinism run ${report.determinismRunId?.slice(0, 8)})`,
			);
			return 0;
		}
		for (const issue of report.issues) {
			console.log(`FAIL ${issue.check}: ${issue.detail}`);
			console.log(`  why: ${issue.why}`);
		}
		return 1;
	}

	console.error(`Unknown probe subcommand: ${subcommand}`);
	return 1;
}

// ---------- pipelines ----------

async function pipelinesListCommand(): Promise<number> {
	const probesDir = resolveProbesDir();
	const pipelinesDir = resolvePipelinesDir(probesDir);
	const discovered = await discoverPipelines(pipelinesDir, probesDir);
	for (const [id, loaded] of discovered.pipelines) {
		const def = loaded.definition;
		console.log(
			`${id}  (${loaded.dir})  stages=${def.graph.nodes.length}  mode=${def.execution?.mode ?? "settle"}  onCheckFail=${def.execution?.onCheckFail ?? "block"}`,
		);
	}
	for (const err of discovered.errors) {
		console.log(`ERROR  ${err.dir}: ${err.error}`);
	}
	return discovered.errors.length > 0 ? 1 : 0;
}

async function pipelineCommand(parsed: ParsedArgs): Promise<number> {
	const sub = parsed.positionals[0];
	const targetArg = parsed.positionals[1];
	const probesDir = resolveProbesDir();
	const pipelinesDir = resolvePipelinesDir(probesDir);
	const discovered = await discoverPipelines(pipelinesDir, probesDir);

	if (sub === "validate") {
		const checkBatch = parsed.flags.has("--batch");
		const jsonOut = parsed.flags.has("--json");
		const effectiveId =
			targetArg ??
			(() => {
				const bVal = parsed.flags.get("--batch");
				if (bVal && bVal !== "true") return bVal;
				const jVal = parsed.flags.get("--json");
				if (jVal && jVal !== "true") return jVal;
				return undefined;
			})();
		if (!effectiveId) {
			console.error(
				"pipeline validate requires <pipeline-id> [--batch] [--json]",
			);
			return 1;
		}
		const loaded = discovered.pipelines.get(effectiveId);
		if (!loaded) {
			console.error(
				`Unknown pipeline "${effectiveId}". Known: ${[...discovered.pipelines.keys()].join(", ") || "(none)"}`,
			);
			return 1;
		}
		const res = validatePipelineDefinition(loaded.definition);
		const config = checkBatch ? await loadAqvenConfig(probesDir) : undefined;
		const batchReport = checkBatch
			? validatePipelineBatchReadiness(loaded.definition, config)
			: undefined;

		if (jsonOut) {
			console.log(
				JSON.stringify(
					{
						...res,
						...(batchReport ? { batchReadiness: batchReport } : {}),
					},
					null,
					2,
				),
			);
			return res.valid && (!batchReport || batchReport.ready) ? 0 : 1;
		}

		for (const d of res.diagnostics) {
			console.log(
				`${d.severity === "error" ? "FAIL" : "WARN"} [${d.code}]${d.stageId ? ` (${d.stageId})` : ""}: ${d.message}`,
			);
		}
		if (batchReport) {
			console.log(
				`batch readiness: ${batchReport.ready ? "ready" : "NOT READY"} (configured=${batchReport.batchConfigured}, defaultTransport=${batchReport.defaultTransportId ?? "none"})`,
			);
			for (const st of batchReport.stages) {
				const mediaNote =
					st.mediaFields.length > 0
						? ` media=[${st.mediaFields.map((m) => `${m.path}:${m.mediaType}(${m.source}${m.requiresMediaStager ? "+stager" : ""})`).join(", ")}]`
						: "";
				console.log(
					`  stage ${st.stageId}: mode=${st.mode}${st.transportId ? ` transport=${st.transportId}` : ""}${st.models.length > 0 ? ` models=${[...new Set(st.models)].join(",")}` : ""}${mediaNote}`,
				);
				for (const issue of st.issues) {
					console.log(
						`    ${issue.severity === "error" ? "FAIL" : "WARN"} [${issue.code}]: ${issue.message}`,
					);
				}
			}
			for (const issue of batchReport.issues.filter((i) => !i.stageId)) {
				console.log(
					`  ${issue.severity === "error" ? "FAIL" : "WARN"} [${issue.code}]: ${issue.message}`,
				);
			}
		}
		if (res.valid && (!batchReport || batchReport.ready)) {
			console.log(`${effectiveId}: valid (${res.stageCount} stages)`);
			return 0;
		}
		return 1;
	}

	if (sub === "test") {
		const dataset = parsed.flags.get("--dataset");
		const useBatch = parsed.flags.has("--batch");
		const simulateDisconnect = parsed.flags.has("--simulate-disconnect");
		const effectiveId =
			targetArg ??
			(() => {
				const bVal = parsed.flags.get("--batch");
				if (bVal && bVal !== "true") return bVal;
				return undefined;
			})();
		if (!effectiveId || !dataset) {
			console.error(
				"pipeline test requires <pipeline-id> and --dataset <path> [--batch] [--simulate-disconnect]",
			);
			return 1;
		}
		const loaded = discovered.pipelines.get(effectiveId);
		if (!loaded) {
			console.error(`Unknown pipeline "${effectiveId}".`);
			return 1;
		}
		const limitRaw = parsed.flags.get("--limit");
		if (useBatch || simulateDisconnect) {
			const config = await loadAqvenConfig(probesDir);
			const report = await selfTestPipelineBatch(loaded.definition, {
				datasetRef: dataset,
				limit: limitRaw !== undefined ? Number(limitRaw) : 1,
				config,
				autoAction: parsed.flags.get("--auto-action"),
				simulateDisconnect,
			});
			if (report.passed) {
				console.log(
					`${effectiveId}: batch selftest passed (pipeline_run ${report.pipelineRunId.slice(0, 8)}, status=${report.status}, stages=${report.stageCount}, batch_jobs=${report.batchJobsCount}, batch_requests=${report.batchRequestsCount}, disconnectSimulated=${report.disconnectSimulated})`,
				);
				return 0;
			}
			for (const issue of report.issues) {
				console.error(`FAIL: ${issue}`);
			}
			return 1;
		}
		const report = await selfTestPipeline(loaded.definition, {
			datasetRef: dataset,
			limit: limitRaw !== undefined ? Number(limitRaw) : 1,
			autoAction: parsed.flags.get("--auto-action"),
		});
		if (report.passed) {
			console.log(
				`${effectiveId}: selftest passed (pipeline_run ${report.pipelineRunId.slice(0, 8)}, status=${report.status}, stages=${report.stageCount})`,
			);
			return 0;
		}
		for (const issue of report.issues) {
			console.error(`FAIL: ${issue}`);
		}
		return 1;
	}

	if (sub === "run") {
		const dataset = parsed.flags.get("--dataset");
		if (!targetArg || !dataset) {
			console.error("pipeline run requires <pipeline-id> and --dataset <path>");
			return 1;
		}
		const loaded = discovered.pipelines.get(targetArg);
		if (!loaded) {
			console.error(`Unknown pipeline "${targetArg}".`);
			return 1;
		}
		const smoke = parsed.flags.get("--smoke");
		const kind = smoke !== undefined ? "smoke" : "full";
		const limit =
			smoke !== undefined && smoke !== "true" ? Number(smoke) : undefined;
		const onlyRaw = parsed.flags.get("--only");
		const only = onlyRaw
			? onlyRaw
					.split(",")
					.map((s) => s.trim())
					.filter(Boolean)
			: undefined;
		const batchMode = parsed.flags.has("--batch-detach")
			? ("detach" as const)
			: parsed.flags.has("--batch")
				? true
				: undefined;
		const runtime = await createProbeRuntime({ probesDir });
		try {
			const summary = await runPipeline(
				runtime,
				loaded.definition,
				{
					datasetRef: dataset,
					kind,
					limit,
					only,
					force: parsed.flags.has("--force"),
					...(batchMode !== undefined ? { batch: batchMode } : {}),
					mode: parsed.flags.get("--mode") as PipelineExecutionMode | undefined,
					onCheckFail: parsed.flags.get("--on-check-fail") as
						| StageCheckPolicy
						| undefined,
					modelOverride: parsed.flags.get("--model"),
					fromPipelineRunId: parsed.flags.get("--from-run"),
					filterStageId: parsed.flags.get("--stage"),
					filterReasonCode: parsed.flags.get("--reason"),
					filterStatus: parsed.flags.get("--status") as never,
				},
				probesDir,
			);
			console.log(
				`pipeline_run ${summary.pipelineRunId} pipeline=${summary.pipelineId} hash=${summary.pipelineHash.slice(0, 12)} status=${summary.status} items=${summary.itemsTotal} (done=${summary.counts.done}, waiting_batch=${summary.counts.waitingBatch ?? 0}, suspended=${summary.counts.suspended}, error=${summary.counts.error})`,
			);
			return summary.status === "done" ||
				summary.status === "suspended" ||
				summary.status === "waiting_batch"
				? 0
				: 1;
		} catch (err) {
			if (err instanceof SmokeGateError) {
				console.error(err.message);
				return 2;
			}
			console.error(err instanceof Error ? err.message : String(err));
			return 1;
		} finally {
			await runtime.close();
		}
	}

	if (sub === "resume") {
		if (!targetArg) {
			console.error(
				"pipeline resume requires <pipeline-run-id> --action <name>",
			);
			return 1;
		}
		const action = parsed.flags.get("--action");
		const resumeDataRaw = parsed.flags.get("--resume-data");
		if (!action && resumeDataRaw === undefined) {
			console.error(
				"pipeline resume requires --action <name> or --resume-data <json>",
			);
			return 1;
		}
		const client = await createPlatformDb();
		let fullPipelineRunId: string;
		let pipelineId: string;
		try {
			const rows = (
				await client.execute({
					sql: `SELECT pipeline_run_id, pipeline_id FROM pipeline_runs
					      WHERE pipeline_run_id = ? OR pipeline_run_id LIKE ?
					      ORDER BY started_at DESC LIMIT 2`,
					args: [targetArg, `${targetArg}%`],
				})
			).rows;
			if (rows.length !== 1) {
				console.error(`Pipeline run "${targetArg}" not found (or ambiguous).`);
				return 1;
			}
			fullPipelineRunId = String(rows[0]?.pipeline_run_id);
			pipelineId = String(rows[0]?.pipeline_id);
		} finally {
			client.close();
		}
		const loaded = discovered.pipelines.get(pipelineId);
		if (!loaded) {
			console.error(`Pipeline "${pipelineId}" not found on disk.`);
			return 1;
		}
		const itemsRaw = parsed.flags.get("--items");
		const itemKeys = itemsRaw
			? itemsRaw
					.split(",")
					.map((s) => s.trim())
					.filter(Boolean)
			: undefined;
		const runtime = await createProbeRuntime({ probesDir });
		try {
			const summary = await resumePipelineHitl(
				runtime,
				loaded.definition,
				{
					pipelineRunId: fullPipelineRunId,
					action,
					resumeData:
						resumeDataRaw !== undefined ? JSON.parse(resumeDataRaw) : undefined,
					stageId: parsed.flags.get("--stage"),
					reasonCode: parsed.flags.get("--reason"),
					itemKeys,
				},
				probesDir,
			);
			console.log(
				`pipeline_run ${summary.pipelineRunId} matched=${summary.matchedCount} status=${summary.status} (done=${summary.counts.done}, suspended=${summary.counts.suspended}, error=${summary.counts.error})`,
			);
			return summary.status === "done" ||
				summary.status === "suspended" ||
				summary.status === "waiting_batch"
				? 0
				: 1;
		} finally {
			await runtime.close();
		}
	}

	if (sub === "retry") {
		const forceDangerVal = parsed.flags.get("--force-danger");
		const forceDanger = forceDangerVal !== undefined;
		const jsonVal = parsed.flags.get("--json");
		const jsonOut = jsonVal !== undefined;
		const retryRunArg =
			targetArg ??
			(forceDangerVal && forceDangerVal !== "true"
				? forceDangerVal
				: jsonVal && jsonVal !== "true"
					? jsonVal
					: undefined);
		if (!retryRunArg) {
			console.error(
				"pipeline retry requires <pipeline-run-id> [--stage <stage-id>] [--items <k1,k2>] [--model <id>] [--force-danger] [--json]",
			);
			return 1;
		}
		const client = await createPlatformDb();
		let fullPipelineRunId: string;
		let pipelineId: string;
		try {
			const rows = (
				await client.execute({
					sql: `SELECT pipeline_run_id, pipeline_id FROM pipeline_runs
					      WHERE pipeline_run_id = ? OR pipeline_run_id LIKE ?
					      ORDER BY started_at DESC LIMIT 2`,
					args: [retryRunArg, `${retryRunArg}%`],
				})
			).rows;
			if (rows.length !== 1) {
				console.error(
					`Pipeline run "${retryRunArg}" not found (or ambiguous).`,
				);
				return 1;
			}
			fullPipelineRunId = String(rows[0]?.pipeline_run_id);
			pipelineId = String(rows[0]?.pipeline_id);
		} finally {
			client.close();
		}
		const loaded = discovered.pipelines.get(pipelineId);
		if (!loaded) {
			console.error(`Pipeline "${pipelineId}" not found on disk.`);
			return 1;
		}
		if (forceDanger) {
			console.error(
				`[FORCE-DANGER] Retrying pipeline_run ${fullPipelineRunId} across potential code/hash changes — ensure upstream checkpoint schemas remain compatible.`,
			);
		}
		const itemsRaw = parsed.flags.get("--items");
		const itemKeys = itemsRaw
			? itemsRaw
					.split(",")
					.map((s) => s.trim())
					.filter(Boolean)
			: undefined;
		const runtime = await createProbeRuntime({ probesDir });
		const onSignal = async () => {
			await runtime.abortCurrentRun();
			await runtime.close();
			process.exit(130);
		};
		process.on("SIGINT", onSignal);
		process.on("SIGTERM", onSignal);
		try {
			const summary = await retryPipelineRun(
				runtime,
				loaded.definition,
				{
					pipelineRunId: fullPipelineRunId,
					stageId: parsed.flags.get("--stage"),
					itemKeys,
					forceDanger,
					modelOverride: parsed.flags.get("--model"),
					policyOverride: {
						concurrency: parsed.flags.get("--concurrency") as
							| ConcurrencyPolicy
							| undefined,
						retry: parsed.flags.get("--retry") as RetryPolicyName | undefined,
					},
				},
				probesDir,
			);
			if (jsonOut) {
				console.log(JSON.stringify(summary, null, 2));
			} else {
				console.log(
					`pipeline_run ${summary.pipelineRunId} pipeline=${summary.pipelineId} retried=${summary.matchedCount} status=${summary.status} cost=$${summary.costUsd.toFixed(4)} (done=${summary.counts.done}, suspended=${summary.counts.suspended}, error=${summary.counts.error}, aborted=${summary.counts.aborted})`,
				);
				for (const item of summary.retriedItems) {
					console.log(
						`  item ${item.itemKey} (${item.runId.slice(0, 8)}): ${item.status}${item.error ? ` — ${item.error}` : ""}`,
					);
				}
			}
			return summary.status === "done" ||
				summary.status === "suspended" ||
				summary.status === "waiting_batch"
				? 0
				: 1;
		} catch (err) {
			console.error(err instanceof Error ? err.message : String(err));
			return 1;
		} finally {
			process.off("SIGINT", onSignal);
			process.off("SIGTERM", onSignal);
			await runtime.close();
		}
	}

	console.error(
		`Unknown pipeline subcommand "${String(sub)}". Expected: validate | test | run | resume | retry`,
	);
	return 1;
}

async function batchCommand(parsed: ParsedArgs): Promise<number> {
	const sub = parsed.positionals[0] ?? "list";
	const targetArg = parsed.positionals[1];
	const jsonOut = parsed.flags.has("--json");

	if (sub === "list") {
		const pipelineRunId = parsed.flags.get("--pipeline-run");
		const activeOnly = parsed.flags.has("--active");
		const probesDir = resolveProbesDir();
		const config = await loadAqvenConfig(probesDir);
		const client = await createPlatformDb();
		try {
			const batches = await listBatchJobsOf(client, {
				...(pipelineRunId && pipelineRunId !== "true" ? { pipelineRunId } : {}),
				activeOnly,
				batchConfig: config?.batch,
			});
			if (jsonOut) {
				console.log(JSON.stringify({ batches }, null, 2));
				return 0;
			}
			if (batches.length === 0) {
				console.log("No batch jobs recorded.");
				return 0;
			}
			for (const b of batches) {
				const costPart =
					b.actualCostUsd != null
						? ` cost=$${b.actualCostUsd.toFixed(4)}`
						: b.estimatedCostUsd != null
							? ` est=$${b.estimatedCostUsd.toFixed(4)}`
							: "";
				const pinPart = b.providerPin ? ` pin=${b.providerPin}` : "";
				const extPart = b.externalBatchId ? ` ext=${b.externalBatchId}` : "";
				const retryPart = b.canRetry ? " [RETRYABLE]" : "";
				console.log(
					`batch ${b.shortBatchJobId} run=${b.shortPipelineRunId} pipeline=${b.pipelineId} stage=${b.stageId}#w${b.waveIndex} status=${b.status}${retryPart} reqs=${b.completedRequests}/${b.totalRequests}${b.failedRequests > 0 ? ` (failed=${b.failedRequests})` : ""}${b.mediaItemsCount > 0 ? ` media=${b.mediaItemsCount}` : ""} model=${b.batchModelId}${pinPart}${extPart}${costPart}`,
				);
				if (b.error) {
					console.log(`  error: ${b.error}`);
				}
			}
			return 0;
		} finally {
			client.close();
		}
	}

	if (sub === "sync") {
		const probesDir = resolveProbesDir();
		const pipelinesDir = resolvePipelinesDir(probesDir);
		const discovered = await discoverPipelines(pipelinesDir);
		const pipelineRunArg = parsed.flags.get("--pipeline-run");
		const batchJobArg = parsed.flags.get("--batch");
		const resumeWaitingPipelines = !parsed.flags.has("--no-resume");
		const runtime = await createProbeRuntime({ probesDir });
		try {
			const res = await syncPipelineBatches(runtime, discovered.pipelines, {
				...(pipelineRunArg && pipelineRunArg !== "true"
					? { pipelineRunId: pipelineRunArg }
					: {}),
				...(batchJobArg && batchJobArg !== "true"
					? { batchJobId: batchJobArg }
					: {}),
				resumeWaitingPipelines,
				probesDir,
			});
			if (jsonOut) {
				console.log(JSON.stringify(res, null, 2));
			} else {
				console.log(
					`batch sync: polled=${res.polledCount} completed=${res.completedJobIds.length} failed=${res.failedJobIds.length} resumed_runs=${res.resumedPipelines.length}`,
				);
				for (const resumed of res.resumedPipelines) {
					console.log(
						`  resumed pipeline_run ${resumed.pipelineRunId} status=${res.resumedPipelines.length > 0 ? resumed.status : ""}`.trimEnd(),
					);
				}
			}
			return 0;
		} catch (err) {
			console.error(err instanceof Error ? err.message : String(err));
			return 1;
		} finally {
			await runtime.close();
		}
	}

	if (sub === "cancel") {
		const idArg =
			targetArg ??
			(() => {
				const jVal = parsed.flags.get("--json");
				return jVal && jVal !== "true" ? jVal : undefined;
			})();
		if (!idArg) {
			console.error("batch cancel requires <batch-job-id>");
			return 1;
		}
		const probesDir = resolveProbesDir();
		const config = await loadAqvenConfig(probesDir);
		const client = await createPlatformDb();
		try {
			const res = await cancelBatchJobById({
				client,
				config,
				batchJobIdOrPrefix: idArg,
			});
			if (jsonOut) {
				console.log(JSON.stringify(res, null, 2));
			} else {
				console.log(`batch ${res.batchJobId} status=${res.status}`);
			}
			return 0;
		} catch (err) {
			console.error(err instanceof Error ? err.message : String(err));
			return 1;
		} finally {
			client.close();
		}
	}

	if (sub === "retry") {
		const idArg =
			targetArg ??
			(() => {
				for (const flag of ["--json", "--auto-provider", "--fallback-sync"]) {
					const val = parsed.flags.get(flag);
					if (val && val !== "true") return val;
				}
				return undefined;
			})();
		if (!idArg) {
			console.error(
				"batch retry requires <batch-job-id> [--provider <slug>|--auto-provider|--fallback-sync] [--json]",
			);
			return 1;
		}
		const probesDir = resolveProbesDir();
		const pipelinesDir = resolvePipelinesDir(probesDir);
		const [config, discovered] = await Promise.all([
			loadAqvenConfig(probesDir),
			discoverPipelines(pipelinesDir),
		]);
		const providerArg = parsed.flags.get("--provider");
		const autoProvider = parsed.flags.has("--auto-provider");
		const fallbackToSync = parsed.flags.has("--fallback-sync");
		const providerPin = autoProvider
			? null
			: providerArg && providerArg !== "true"
				? providerArg
				: undefined;
		const client = await createPlatformDb();
		try {
			const res = await retryBatchJobById({
				client,
				probeDir: probesDir,
				config,
				pipelines: discovered.pipelines,
				batchJobIdOrPrefix: idArg,
				body: {
					...(providerPin !== undefined ? { providerPin } : {}),
					fallbackToSync,
					resumeWaitingPipelines: true,
				},
			});
			if (jsonOut) {
				console.log(JSON.stringify(res, null, 2));
			} else if (res.mode === "fallback_sync") {
				console.log(
					`batch ${res.originalBatchJobId} switched to real-time sync queue (resumed_runs=${res.resumedPipelineRunIds.length})`,
				);
			} else {
				console.log(
					`batch ${res.originalBatchJobId} resubmitted -> ${res.newBatchJob?.batchJobId ?? "new"} status=${res.newBatchJob?.status ?? "submitted"} provider=${res.newBatchJob?.providerPin ?? "(auto)"} ext=${res.newBatchJob?.externalBatchId ?? "—"}`,
				);
			}
			return 0;
		} catch (err) {
			console.error(err instanceof Error ? err.message : String(err));
			return 1;
		} finally {
			client.close();
		}
	}

	console.error(
		`Unknown batch subcommand "${String(sub)}". Expected: list | sync | retry | cancel`,
	);
	return 1;
}

// ---------- iteration notes + history ----------

async function noteCommand(parsed: ParsedArgs): Promise<number> {
	const runIdArg = parsed.flags.get("--run");
	const text = parsed.positionals.join(" ").trim();
	if (!runIdArg || !text) {
		console.error(
			"note --run <run-id> <conclusion text> — human conclusion attached to the run (hypothesis, decision, what to change next)",
		);
		return 1;
	}
	const client = await createPlatformDb();
	const journal = new Journal(client);
	try {
		const runId = await resolveRunId(client, runIdArg);
		if (!runId) {
			console.error(`no unique run matches "${runIdArg}"`);
			return 1;
		}
		await journal.addNote(runId, "human", text);
		console.log(`note attached to run ${runId.slice(0, 8)}`);
		return 0;
	} finally {
		client.close();
	}
}

async function historyCommand(parsed: ParsedArgs): Promise<number> {
	const probeId = parsed.positionals[0];
	if (!probeId) {
		console.error(
			"history <probe-id> [--limit N] — iteration chain: runs, deltas, notes",
		);
		return 1;
	}
	const limitRaw = parsed.flags.get("--limit");
	let limit: number | undefined;
	if (limitRaw !== undefined) {
		const parsedLimit = Number(limitRaw);
		if (!Number.isInteger(parsedLimit) || parsedLimit < 1) {
			console.error(`Invalid --limit value: ${limitRaw}`);
			return 1;
		}
		limit = parsedLimit;
	}
	const client = await createPlatformDb();
	const journal = new Journal(client);
	try {
		const chain = await journal.getRunChain(probeId);
		if (chain.length === 0) {
			console.log(`no runs for probe "${probeId}"`);
			return 0;
		}
		// chain is newest-first from Journal.getRunChain; keep newest N and display chronologically.
		const selected = limit !== undefined ? chain.slice(0, limit) : chain;
		if (selected.length < chain.length) {
			console.log(
				`showing ${selected.length} of ${chain.length} runs (use --limit to adjust)`,
			);
		}
		for (const run of [...selected].reverse()) {
			console.log(
				`${run.startedAt}  ${run.runId.slice(0, 8)}  ${run.kind.padEnd(5)} ${run.status.padEnd(10)} hash=${run.probeHash.slice(0, 8)} ${run.modelRequested ?? ""}`,
			);
			for (const note of await journal.listNotes(run.runId)) {
				console.log(`    [${note.kind}] ${note.text}`);
			}
		}
		return 0;
	} finally {
		client.close();
	}
}

// ---------- conclusion kit (agent-facing) ----------

async function resolveRunId(
	client: Awaited<ReturnType<typeof createPlatformDb>>,
	runIdArg: string,
): Promise<string | null> {
	const matches = await client.execute({
		sql: "SELECT run_id FROM runs WHERE run_id = ? OR run_id LIKE ? LIMIT 2",
		args: [runIdArg, `${runIdArg}%`],
	});
	if (matches.rows.length !== 1) return null;
	return String(matches.rows[0].run_id);
}

/**
 * `aqven conclude <run-id>` — consolidated context for writing a run
 * conclusion (agent-facing: instructions, not reference). The agent should
 * not hand-craft journal queries to conclude a run.
 */
async function concludeCommand(parsed: ParsedArgs): Promise<number> {
	const runIdArg = parsed.positionals[0];
	if (!runIdArg) {
		console.error(
			"conclude <run-id> — consolidated context + steps for a run conclusion",
		);
		return 1;
	}
	const client = await createPlatformDb();
	const journal = new Journal(client);
	try {
		const runId = await resolveRunId(client, runIdArg);
		if (!runId) {
			console.error(`no unique run matches "${runIdArg}"`);
			return 1;
		}
		const run = (
			await client.execute({
				sql: "SELECT probe_id, kind, status, dataset_ref, model_requested, probe_hash, started_at, error FROM runs WHERE run_id = ?",
				args: [runId],
			})
		).rows[0];
		if (!run) {
			console.error(`run ${runId} not found`);
			return 1;
		}
		const checks = (
			await client.execute({
				sql: "SELECT name, status, details_json FROM checks WHERE run_id = ? ORDER BY (status = 'failed') DESC, name",
				args: [runId],
			})
		).rows;
		const metrics = (
			await client.execute({
				sql: "SELECT name, value_json FROM metrics WHERE run_id = ? ORDER BY name",
				args: [runId],
			})
		).rows;
		const notes = await journal.listNotes(runId);
		const failedAttempts = (
			await client.execute({
				sql: `SELECT item_key, error, substr(prompt, 1, 200) AS prompt, substr(raw_output, 1, 200) AS raw
				      FROM attempts WHERE run_id = ? AND status IN ('error', 'retried')
				      ORDER BY attempt_seq LIMIT 5`,
				args: [runId],
			})
		).rows;
		const stats = await journal.runStats(runId);

		console.log(`RUN ${runId.slice(0, 8)}`);
		console.log(
			`  probe=${run.probe_id} kind=${run.kind} status=${run.status} hash=${String(run.probe_hash).slice(0, 8)}`,
		);
		console.log(
			`  dataset=${run.dataset_ref} model=${run.model_requested ?? "?"} started=${run.started_at}`,
		);
		if (run.error) console.log(`  error=${run.error}`);
		console.log(
			`  attempts: total=${stats.attempts.total} ok=${stats.attempts.ok} retried=${stats.attempts.retried} error=${stats.attempts.error}${stats.attempts.runaway > 0 ? ` runaway=${stats.attempts.runaway}` : ""} tokens=${stats.usage.inputTokens}→${stats.usage.outputTokens}`,
		);

		console.log("\nCHECKS:");
		for (const check of checks) {
			console.log(
				`  ${check.status === "failed" ? "✗" : check.status === "skipped" ? "−" : "✓"} ${check.name}: ${check.status} ${check.details_json ?? ""}`,
			);
		}

		console.log("\nMETRICS:");
		for (const metric of metrics) {
			console.log(`  ${metric.name}: ${metric.value_json}`);
		}

		if (notes.length > 0) {
			console.log("\nNOTES (iteration conclusions so far):");
			for (const note of notes) {
				console.log(`  [${note.kind}] ${note.text}`);
			}
		}

		if (failedAttempts.length > 0) {
			const totalFailed = stats.attempts.error + stats.attempts.retried;
			const countLabel =
				totalFailed > failedAttempts.length
					? `showing ${failedAttempts.length} of ${totalFailed}, inspect first`
					: "inspect first";
			console.log(`\nFAILED ATTEMPTS (${countLabel}):`);
			for (const attempt of failedAttempts) {
				console.log(`  item=${attempt.item_key}`);
				console.log(`    error: ${attempt.error}`);
				if (attempt.prompt) console.log(`    prompt: ${attempt.prompt}…`);
				if (attempt.raw) console.log(`    raw: ${attempt.raw}…`);
			}
		}

		console.log("\nHOW TO CONCLUDE (steps):");
		console.log(
			"  1. Classify each failure above: prompt issue | schema issue | data issue | provider flake. Evidence is in prompt/raw pairs, not in guesses.",
		);
		console.log(
			"  2. Check the delta vs the previous run (auto note above) — what improved, what regressed. No delta line = first run in chain.",
		);
		console.log(
			`  3. If a golden set exists: npx tsx --env-file=.env packages/runtime/src/cli.ts compare --run ${runId.slice(0, 8)} --golden <name> — mismatches are your next fixes.`,
		);
		console.log(
			"  4. Decide ONE variable to change next (prompt | schema | batching | model). One run must isolate one variable.",
		);
		console.log(
			`  5. Record the conclusion: aqven note --run ${runId.slice(0, 8)} "<what you learned + hypothesis + the one change>"`,
		);
		console.log(
			"  6. Apply the change, bump probe version, run smoke again — the next run's auto note measures your decision.",
		);
		console.log(
			"  Methodology: packages/harness/skills/probe-iteration/SKILL.md in this repo.",
		);
		return 0;
	} finally {
		client.close();
	}
}

// ---------- golden datasets + human review loop ----------

type ItemLike = Record<string, unknown>;

function itemKeyOf(item: unknown, index: number): string {
	if (item && typeof item === "object") {
		const record = item as ItemLike;
		for (const field of ["itemKey", "id", "key"]) {
			const value = record[field];
			if (typeof value === "string" && value.length > 0) return value;
		}
	}
	return String(index);
}

function artifactItems(
	value: unknown,
): Array<{ key: string; payload: unknown }> {
	// Direct array, or look for an items array inside an object result
	// (preferring the itemKey shape, otherwise the first array of objects).
	const raw = Array.isArray(value)
		? value
		: value && typeof value === "object"
			? (Object.values(value).find(
					(entry) =>
						Array.isArray(entry) &&
						entry.length > 0 &&
						entry.every(
							(item) => item && typeof item === "object" && "itemKey" in item,
						),
				) ??
				Object.values(value).find(
					(entry) =>
						Array.isArray(entry) &&
						entry.length > 0 &&
						entry.every((item) => item && typeof item === "object"),
				) ??
				[])
			: [];
	return raw.map((item: unknown, index: number) => ({
		key: itemKeyOf(item, index),
		payload: item,
	}));
}

async function goldenCommand(parsed: ParsedArgs): Promise<number> {
	const subcommand = parsed.positionals[0];
	const client = await createPlatformDb();
	const journal = new Journal(client);
	const emitGoldenChanged = async (goldenId: string): Promise<void> => {
		const [discovered, config] = await Promise.all([
			discoverProbes(resolveProbesDir()),
			loadAqvenConfig(resolveProbesDir()),
		]);
		await createLifecycleRegistry(config?.hooks).goldenChanged(goldenId, {
			client,
			probes: discovered.probes,
			config,
			recomputeWorker: { dbUrl: DEFAULT_DB_URL, probeDir: resolveProbesDir() },
		});
	};
	try {
		switch (subcommand) {
			case "queue": {
				const runIdArg = parsed.flags.get("--run");
				if (!runIdArg) throw new Error("golden queue requires --run <run-id>");
				const runId = await resolveRunId(client, runIdArg);
				if (!runId) throw new Error(`no unique run matches "${runIdArg}"`);
				const artifactName = parsed.flags.get("--artifact") ?? "result";
				const artifact = await journal.getArtifact(runId, artifactName);
				if (artifact === undefined) {
					throw new Error(`Run ${runId} has no artifact "${artifactName}"`);
				}
				for (const item of artifactItems(artifact)) {
					console.log(
						JSON.stringify({
							target_key: item.key,
							candidate: item.payload,
							verdict: "",
							correction: null,
							rationale: "",
						}),
					);
				}
				return 0;
			}
			case "ingest": {
				const file = parsed.flags.get("--file");
				if (!file) throw new Error("golden ingest requires --file <path>");
				const { readFile } = await import("node:fs/promises");
				const lines = (await readFile(file, "utf8"))
					.split("\n")
					.filter((line) => line.trim().length > 0);
				const kind = parsed.flags.get("--kind") ?? "item";
				const runId = parsed.flags.get("--run");
				let ingested = 0;
				for (const line of lines) {
					const entry = JSON.parse(line) as {
						target_key?: string;
						verdict?: string;
						candidate?: unknown;
						correction?: unknown;
						rationale?: string;
					};
					if (
						!entry.target_key ||
						(entry.verdict !== "keep" &&
							entry.verdict !== "drop" &&
							entry.verdict !== "fix")
					) {
						continue;
					}
					await journal.golden.addVerdict({
						targetKind: kind,
						targetKey: entry.target_key,
						runId,
						verdict: entry.verdict,
						candidate: entry.candidate,
						correction: entry.correction ?? undefined,
						rationale: entry.rationale,
					});
					ingested += 1;
				}
				console.log(`ingested ${ingested} verdicts`);
				// Ingest may affect any probe's next build; no approved set id exists yet.
				await emitGoldenChanged("*");
				return 0;
			}
			case "build": {
				const name = parsed.flags.get("--name");
				if (!name) throw new Error("golden build requires --name <name>");
				const kind = parsed.flags.get("--kind") ?? "item";
				const verdicts = await journal.golden.listVerdicts({
					targetKind: kind,
				});
				const latestByKey = new Map<string, (typeof verdicts)[number]>();
				for (const verdict of verdicts) {
					latestByKey.set(verdict.targetKey, verdict);
				}
				const items = [...latestByKey.values()].flatMap((verdict) => {
					if (verdict.verdict === "drop") return [];
					if (verdict.verdict === "fix") {
						return [
							{
								itemKey: verdict.targetKey,
								payload: verdict.correction,
								sourceVerdictId: verdict.verdictId,
							},
						];
					}
					return [
						{
							itemKey: verdict.targetKey,
							payload: verdict.candidate,
							sourceVerdictId: verdict.verdictId,
						},
					];
				});
				if (items.length === 0) {
					throw new Error(`No usable verdicts of kind "${kind}"`);
				}
				const created = await journal.golden.createGoldenSet(name);
				await journal.golden.addGoldenItems(created.goldenId, items);
				await emitGoldenChanged(created.goldenId);
				console.log(
					`draft golden set ${created.goldenId} name=${name} version=${created.version} items=${items.length} (approve with: aqven golden approve --set ${created.goldenId})`,
				);
				return 0;
			}
			case "approve": {
				const goldenId = parsed.flags.get("--set");
				if (!goldenId) throw new Error("golden approve requires --set <id>");
				await journal.golden.approveGoldenSet(goldenId);
				console.log(`approved ${goldenId}`);
				return 0;
			}
			case "fork": {
				const goldenId = parsed.flags.get("--set");
				if (!goldenId) throw new Error("golden fork requires --set <id>");
				const fork = await journal.golden.forkGoldenSet(goldenId);
				console.log(`forked to draft ${fork.goldenId} version=${fork.version}`);
				return 0;
			}
			case "list": {
				for (const set of await journal.golden.listGoldenSets()) {
					console.log(
						`${set.name} v${set.version} ${set.status} ${set.goldenId}`,
					);
				}
				return 0;
			}
			default:
				console.error(USAGE);
				return 1;
		}
	} finally {
		client.close();
	}
}

// ---------- live UI ----------

/** Read-only JSON API for studio (Phase B) — separate server from ui.ts. */
async function studioCommand(parsed: ParsedArgs): Promise<number> {
	const { startStudioServer } = await import("./api/studio-server");
	const portRaw = parsed.flags.get("--port");
	const port = portRaw === undefined ? undefined : Number(portRaw);
	if (
		port !== undefined &&
		(!Number.isInteger(port) || port < 1 || port > 65535)
	) {
		console.error(`Invalid --port value: ${portRaw}`);
		return 1;
	}
	const server = await startStudioServer({ port });
	await new Promise<void>((resolve) => {
		process.on("SIGINT", () => {
			server.close();
			resolve();
		});
		process.on("SIGTERM", () => {
			server.close();
			resolve();
		});
	});
	return 0;
}

async function apiCommand(parsed: ParsedArgs): Promise<number> {
	const { startApiServer } = await import("./api/server");
	const portRaw = parsed.flags.get("--port");
	const port = portRaw === undefined ? undefined : Number(portRaw);
	if (
		port !== undefined &&
		(!Number.isInteger(port) || port < 1 || port > 65535)
	) {
		console.error(`Invalid --port value: ${portRaw}`);
		return 1;
	}
	const server = await startApiServer({ port });
	await new Promise<void>((resolve) => {
		process.on("SIGINT", () => {
			server.close();
			resolve();
		});
		process.on("SIGTERM", () => {
			server.close();
			resolve();
		});
	});
	return 0;
}

async function uiCommand(parsed: ParsedArgs): Promise<number> {
	const port = Number(parsed.flags.get("--port") ?? 4173);
	const { startUiServer } = await import("./ui");
	// Probe registry (stability specs on matrix page) + project embedder.
	const discovered = await discoverProbes(resolveProbesDir());
	const config = await loadAqvenConfig(resolveProbesDir());
	const server = await startUiServer({
		port,
		probes: discovered.probes,
		stabilityEmbedder: projectEmbedderOf(config),
	});
	console.log(`UI: http://localhost:${server.port}  (Ctrl+C to stop)`);
	await new Promise<void>((resolve) => {
		process.on("SIGINT", () => {
			server.close();
			resolve();
		});
		process.on("SIGTERM", () => {
			server.close();
			resolve();
		});
	});
	return 0;
}

async function compareCommand(parsed: ParsedArgs): Promise<number> {
	const runIdArg = parsed.flags.get("--run");
	const goldenName = parsed.flags.get("--golden");
	if (!runIdArg) {
		console.error("compare requires --run <run-id> [--golden <set-name>]");
		return 1;
	}
	const artifactName = parsed.flags.get("--artifact") ?? "result";
	const client = await createPlatformDb();
	const journal = new Journal(client);
	try {
		const runId = await resolveRunId(client, runIdArg);
		if (!runId) throw new Error(`no unique run matches "${runIdArg}"`);
		const artifact = await journal.getArtifact(runId, artifactName);
		if (artifact === undefined) {
			throw new Error(`Run ${runId} has no artifact "${artifactName}"`);
		}

		// File-first golden (owner 2026-11-24): the golden source of truth is the
		// probe's binding (file, or set for the review pipeline). Resolve it from
		// the run's probe instead of forcing a DB-only set lookup.
		const runRow = (
			await client.execute({
				sql: "SELECT probe_id FROM runs WHERE run_id = ?",
				args: [runId],
			})
		).rows[0];
		const probeId = runRow ? String(runRow.probe_id) : undefined;
		const discovered = await discoverProbes(resolveProbesDir());
		const loaded = probeId ? discovered.probes.get(probeId) : undefined;
		const binding = loaded?.definition.golden;
		const stability = loaded?.definition.stability;

		if (binding && stability?.items) {
			const {
				computeGoldenStability,
				loadGoldenItems,
				prepareCompareMatcher,
				resolveCompareRules,
				toStabilityItem,
			} = await import("./stability");
			const config = await loadAqvenConfig(resolveProbesDir());
			const embedder = projectEmbedderOf(config, stability?.embedder);
			// Write-through vector cache (owner WRITE-perf): recompute reuses
			// persisted embeddings instead of paying the embedder again.
			const { createDbEmbeddingCache } = await import("./embedding-cache");
			const embeddingCache = embedder
				? createDbEmbeddingCache(client, embedder)
				: undefined;
			const goldenItems = await loadGoldenItems(
				binding,
				async (setName) => {
					const set = (
						await client.execute({
							sql: "SELECT golden_id FROM golden_sets WHERE name = ? AND status = 'approved' ORDER BY version DESC LIMIT 1",
							args: [setName],
						})
					).rows[0];
					if (!set) return [];
					const rows = await client.execute({
						sql: "SELECT item_key, payload_json FROM golden_items WHERE golden_id = ?",
						args: [set.golden_id],
					});
					return rows.rows.map((row) => ({
						item_key: String(row.item_key),
						payload_json: row.payload_json,
					}));
				},
				stability,
			);
			const compareRules = resolveCompareRules(stability);
			const runItems = stability
				.items(artifact)
				.map((fields) => toStabilityItem(fields, stability));
			const derived = compareRules
				? await prepareCompareMatcher(
						compareRules,
						embedder,
						[...runItems, ...goldenItems],
						{
							...(typeof config?.config?.embeddingThreshold === "number"
								? { embeddingThreshold: config.config.embeddingThreshold }
								: {}),
							...(embeddingCache ? { cache: embeddingCache } : {}),
						},
					)
				: undefined;
			const report = computeGoldenStability(
				[{ runId, status: "done", result: artifact }],
				goldenItems,
				{
					items: stability.items,
					...(stability.identity ? { identity: stability.identity } : {}),
					...(stability.compare ? { compare: stability.compare } : {}),
					...(stability.fields ? { fields: stability.fields } : {}),
					...(derived?.match ? { match: derived.match } : {}),
				},
			);
			const missing = report.items
				.filter((item) => item.present === 0)
				.map((item) => item.text);
			console.log(
				JSON.stringify(
					{
						golden: binding.file ?? binding.set,
						coverage: report.meanCoverage,
						found: goldenItems.length - missing.length,
						total: goldenItems.length,
						missing,
					},
					null,
					2,
				),
			);
			return 0;
		}

		// Legacy DB-set path (review-pipeline golden) when the probe has no binding.
		if (!goldenName) {
			console.error(
				`probe "${probeId}" has no golden binding; pass --golden <set-name>`,
			);
			return 1;
		}
		const version = parsed.flags.get("--version");
		const summary = await journal.runGoldenComparison({
			runId,
			goldenRef: {
				name: goldenName,
				version: version === undefined ? undefined : Number(version),
			},
			actualItems: artifactItems(artifact),
		});
		console.log(JSON.stringify(summary, null, 2));
		return 0;
	} finally {
		client.close();
	}
}

main().then(
	(code) => {
		process.exitCode = code;
	},
	(error: unknown) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	},
);
