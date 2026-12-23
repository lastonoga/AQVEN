import path from "node:path";
import { createPlatformDb } from "@aqven/db";
import { loadAqvenConfig, resolveWorkflowMaxInFlight } from "../../config";
import { ensureControllerRunning } from "../../controller/ensure-controller";
import { RuntimeConfigError } from "../../errors";
import {
	createLifecycleRegistry,
	markMatrixBatchRunning,
	readStabilityReport,
	unmarkMatrixBatchRunning,
} from "../../lifecycle";
import { discoverProbes } from "../../registry";
import { type RunSummary, createProbeRuntime } from "../../runtime";
import { AdaptiveRepPool, parseParallelReps } from "../../stability-pool";
import {
	type ParsedArgs,
	installSignalHandlers,
	resolveCliDbUrl,
	resolveCliWorkspaceRoot,
	resolveProbesDir,
	shouldDelegateToController,
} from "../env";

export async function stabilizeCommand(parsed: ParsedArgs): Promise<number> {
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
	const explicitParallelReps = parsed.flags.get("--parallel-reps");
	let parallelReps: number;
	try {
		parallelReps = parseParallelReps(explicitParallelReps);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		return 1;
	}
	const probesDir = resolveProbesDir();
	const dbUrl = resolveCliDbUrl();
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
	const runIds: string[] = [];
	let computedByControllerWorker = false;

	if (shouldDelegateToController(parsed)) {
		const ctl = await ensureControllerRunning({
			workspaceRoot: resolveCliWorkspaceRoot(),
			dbUrl,
			probesDir,
		});
		let submittedJobId: string | undefined;
		const removeSignals = installSignalHandlers(async (signal) => {
			console.error(
				`[stabilize] received ${signal} — cancelling controller matrix job ${matrixId}`,
			);
			if (submittedJobId) {
				await ctl.setDesiredState(submittedJobId, "cancelled").catch(() => {});
			}
			ctl.close();
			process.exit(130);
		});
		try {
			const policyOverride =
				parsed.flags.has("--concurrency") || parsed.flags.has("--retry")
					? {
							...(parsed.flags.get("--concurrency")
								? { concurrency: parsed.flags.get("--concurrency") }
								: {}),
							...(parsed.flags.get("--retry")
								? { retry: parsed.flags.get("--retry") }
								: {}),
						}
					: undefined;
			const submitted = await ctl.submitJob({
				kind: "matrix_run",
				probeId,
				datasetRef: dataset,
				matrixId,
				repeats: n,
				parallelReps,
				...(parsed.flags.get("--model")
					? { modelOverride: parsed.flags.get("--model") }
					: {}),
				...(policyOverride ? { policyOverride } : {}),
				...(parsed.flags.has("--force") ? { force: true } : {}),
				probesDir,
			});
			submittedJobId = submitted.jobId;
			const settled = await ctl.waitForJob(submitted.jobId);
			const readClient = await createPlatformDb(dbUrl);
			try {
				const rows = (
					await readClient.execute({
						sql: "SELECT run_id, status FROM runs WHERE matrix_id = ? ORDER BY started_at ASC",
						args: [matrixId],
					})
				).rows;
				if (rows.length === 0) {
					const errText =
						settled.error ?? `stabilize matrix ${matrixId} failed`;
					console.error(errText);
					return errText.includes("Smoke gate") || errText.includes("smoke run")
						? 2
						: 1;
				}
				rows.forEach((r, idx) => {
					const rid = String(r.run_id);
					runIds.push(rid);
					console.log(
						`rep ${idx + 1}/${n}: run ${rid.slice(0, 8)} ${String(r.status)}`,
					);
				});
				computedByControllerWorker = true;
			} finally {
				readClient.close();
			}
		} finally {
			removeSignals();
			ctl.close();
		}
	} else {
		const runtime = await createProbeRuntime({
			dbUrl,
			probesDir,
		});

		const poolAbort = new AbortController();
		const removeSignals = installSignalHandlers(async (signal) => {
			if (parallelReps === 1) {
				console.error(
					`[stabilize] received ${signal} — aborting the current rep of ${matrixId}`,
				);
				await runtime.abortCurrentRun();
			} else {
				console.error(
					`[stabilize] received ${signal} — aborting all in-flight reps of ${matrixId}`,
				);
				poolAbort.abort();
				const client = await createPlatformDb(dbUrl);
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
		});

		markMatrixBatchRunning(matrixId);
		try {
			if (parallelReps === 1) {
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
							const message =
								error instanceof Error ? error.message : String(error);
							preRunErrors.push(`rep ${rep}/${n}: ${message}`);
							console.error(`rep ${rep}/${n}: ${message}`);
							return { status: "error", error };
						}
						if (!launchEmitted) {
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
				for (const settled of results) {
					if (settled.result) runIds.push(settled.result.runId);
				}
				if (preRunErrors.length > 0) return 1;
			}
		} finally {
			unmarkMatrixBatchRunning(matrixId);
			removeSignals();
			await runtime.close();
		}
	}

	const client = await createPlatformDb(dbUrl);
	try {
		const config = projectConfig ?? (await loadAqvenConfig(probesDir));
		const ctx = {
			client,
			probes: discovered.probes,
			config,
			recomputeWorker: { dbUrl, probeDir: probesDir },
		};
		let result = computedByControllerWorker
			? await readStabilityReport(matrixId, ctx)
			: null;
		if (!result || result.state === "not_computed") {
			await createLifecycleRegistry(config?.hooks).matrixCompleted(
				matrixId,
				ctx,
			);
			result = await readStabilityReport(matrixId, ctx);
		}
		if (result.state === "not_computed") {
			throw new RuntimeConfigError(
				`Lifecycle hook did not persist matrix ${matrixId}`,
			);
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

export async function stabilityCommand(parsed: ParsedArgs): Promise<number> {
	const subcommand = parsed.positionals[0];
	const matrixId = parsed.positionals[1];
	if (subcommand !== "recompute" || !matrixId) {
		console.error("stability recompute requires <matrix-id>");
		return 1;
	}
	const dbUrl = resolveCliDbUrl();
	const probesDir = resolveProbesDir();
	const client = await createPlatformDb(dbUrl);
	try {
		const [discovered, config] = await Promise.all([
			discoverProbes(probesDir),
			loadAqvenConfig(probesDir),
		]);
		await createLifecycleRegistry(config?.hooks).matrixCompleted(matrixId, {
			client,
			probes: discovered.probes,
			config,
			recomputeWorker: { dbUrl, probeDir: probesDir },
		});
		const result = await readStabilityReport(matrixId, {
			client,
			probes: discovered.probes,
			config,
		});
		if (result.state === "not_computed") {
			throw new RuntimeConfigError(
				`No report persisted for matrix ${matrixId}`,
			);
		}
		console.log(
			`stability report ${matrixId}: state=${result.state} computed_at=${result.stored.computedAt} · pass@1=${result.stored.payload.report.passAt1.toFixed(3)} · pass^m=${result.stored.payload.report.passAtM.toFixed(3)}`,
		);
		return 0;
	} finally {
		client.close();
	}
}
