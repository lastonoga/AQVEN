import type { ConcurrencyPolicy, RetryPolicyName } from "@aqven/core";
import { createPlatformDb } from "@aqven/db";
import { ensureControllerRunning } from "../../controller/ensure-controller";
import {
	discoverPipelines,
	resolvePipelinesDir,
	resumePipelineHitl,
} from "../../pipeline";
import { discoverProbes } from "../../registry";
import { SmokeGateError, createProbeRuntime } from "../../runtime";
import {
	type ParsedArgs,
	installSignalHandlers,
	parseVariant,
	resolveCliDbUrl,
	resolveCliWorkspaceRoot,
	resolveProbesDir,
	shouldDelegateToController,
} from "../env";

export async function runCommand(parsed: ParsedArgs): Promise<number> {
	const probeId = parsed.positionals[0];
	const dataset = parsed.flags.get("--dataset");
	if (!probeId || !dataset) {
		console.error("run requires <probe-id> and --dataset <path>");
		return 1;
	}
	const probesDir = resolveProbesDir();
	const discovered = await discoverProbes(probesDir);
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

	const dbUrl = resolveCliDbUrl();
	const variant = parseVariant(parsed.flags.get("--variant"));

	if (shouldDelegateToController(parsed)) {
		const client = await ensureControllerRunning({
			workspaceRoot: resolveCliWorkspaceRoot(),
			dbUrl,
			probesDir,
		});
		let submittedJobId: string | undefined;
		const removeSignals = installSignalHandlers(async () => {
			if (submittedJobId) {
				await client
					.setDesiredState(submittedJobId, "cancelled")
					.catch(() => {});
			}
			client.close();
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
			const submitted = await client.submitJob({
				kind: "probe_run",
				probeId,
				datasetRef: dataset,
				runKind: kind,
				...(limit !== undefined ? { limit } : {}),
				...(parsed.flags.has("--force") ? { force: true } : {}),
				...(parsed.flags.get("--matrix")
					? { matrixId: parsed.flags.get("--matrix") }
					: {}),
				...(variant ? { variant } : {}),
				...(parsed.flags.get("--model")
					? { modelOverride: parsed.flags.get("--model") }
					: {}),
				...(policyOverride ? { policyOverride } : {}),
				probesDir,
			});
			submittedJobId = submitted.jobId;
			const settled = await client.waitForJob(submitted.jobId);
			if (!settled.runId) {
				const errText = settled.error ?? "probe run failed before run binding";
				console.error(errText);
				return errText.includes("Smoke gate") || errText.includes("smoke run")
					? 2
					: 1;
			}
			const db = await createPlatformDb(dbUrl);
			try {
				const row = (
					await db.execute({
						sql: "SELECT probe_hash, status, error FROM runs WHERE run_id = ?",
						args: [settled.runId],
					})
				).rows[0];
				const probeHash = String(row?.probe_hash ?? "");
				const status = String(row?.status ?? "error");
				console.log(
					`run ${settled.runId} probe=${probeId} hash=${probeHash.slice(0, 12)} status=${status}`,
				);
				if (row?.error) console.error(`error: ${String(row.error)}`);
				console.log(
					`next: aqven conclude ${settled.runId.slice(0, 8)} — analyze this run and record a conclusion`,
				);
				return status === "done" ? 0 : 1;
			} finally {
				db.close();
			}
		} finally {
			removeSignals();
			client.close();
		}
	}

	const runtime = await createProbeRuntime({
		dbUrl,
		probesDir,
	});
	const removeSignals = installSignalHandlers(async () => {
		await runtime.abortCurrentRun();
		await runtime.close();
		process.exit(130);
	});
	try {
		const summary = await runtime.runProbe(loaded.definition, {
			datasetRef: dataset,
			limit,
			kind,
			force: parsed.flags.has("--force"),
			matrixId: parsed.flags.get("--matrix"),
			variant,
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
		removeSignals();
		await runtime.close();
	}
}

export async function resumeCommand(parsed: ParsedArgs): Promise<number> {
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
	const dbUrl = resolveCliDbUrl();
	const client = await createPlatformDb(dbUrl);
	let run: Record<string, unknown>;
	try {
		const found = await client.execute({
			sql: `SELECT run_id, probe_id, status, pipeline_run_id, pipeline_id, item_key FROM runs
			      WHERE run_id = ? OR substr(run_id, 1, ?) = ? ORDER BY started_at DESC`,
			args: [runPrefix, runPrefix.length, runPrefix],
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
		if (shouldDelegateToController(parsed)) {
			const ctl = await ensureControllerRunning({
				workspaceRoot: resolveCliWorkspaceRoot(),
				dbUrl,
				probesDir,
			});
			let submittedJobId: string | undefined;
			const removeSignals = installSignalHandlers(async () => {
				if (submittedJobId) {
					await ctl
						.setDesiredState(submittedJobId, "cancelled")
						.catch(() => {});
				}
				ctl.close();
				process.exit(130);
			});
			try {
				if (run.pipeline_run_id && run.pipeline_id && run.item_key) {
					const resumed = await ctl.resumeHitl(
						"pipeline_run",
						String(run.pipeline_run_id),
						{
							...(hitlAction ? { action: hitlAction } : {}),
							...(resumeData !== undefined ? { resumeData } : {}),
							itemKeys: [String(run.item_key)],
							probesDir,
							pipelinesDir: resolvePipelinesDir(probesDir),
						},
					);
					console.log(
						`pipeline_run ${String(run.pipeline_run_id)} matched=${resumed.matchedCount} status=${resumed.status}`,
					);
					return resumed.status === "done" ||
						resumed.status === "suspended" ||
						resumed.status === "waiting_batch"
						? 0
						: 1;
				}
				const resumed = await ctl.resumeHitl("run", String(run.run_id), {
					...(hitlAction ? { action: hitlAction } : {}),
					...(resumeData !== undefined ? { resumeData } : {}),
					probesDir,
				});
				console.log(
					`run ${String(run.run_id)} probe=${String(run.probe_id)} status=${resumed.status}`,
				);
				return resumed.status === "done" || resumed.status === "suspended"
					? 0
					: 1;
			} finally {
				removeSignals();
				ctl.close();
			}
		}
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
			const runtime = await createProbeRuntime({ dbUrl, probesDir });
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
		const runtime = await createProbeRuntime({ dbUrl, probesDir });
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

	const probesDir = resolveProbesDir();
	const discovered = await discoverProbes(probesDir);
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
	if (shouldDelegateToController(parsed)) {
		const ctl = await ensureControllerRunning({
			workspaceRoot: resolveCliWorkspaceRoot(),
			dbUrl,
			probesDir,
		});
		let submittedJobId: string | undefined;
		const removeSignals = installSignalHandlers(async () => {
			if (submittedJobId) {
				await ctl.setDesiredState(submittedJobId, "cancelled").catch(() => {});
			}
			ctl.close();
			process.exit(130);
		});
		try {
			const wirePolicyOverride =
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
				kind: "checkpoint_retry",
				targetType: restart ? "run_restart" : "run_replay",
				targetId: String(run.run_id),
				...(!restart && explicitStep ? { stepId: explicitStep } : {}),
				...(!restart && forceDanger ? { forceDanger: true } : {}),
				...(parsed.flags.get("--model")
					? { modelOverride: parsed.flags.get("--model") }
					: {}),
				...(wirePolicyOverride ? { policyOverride: wirePolicyOverride } : {}),
				probesDir,
			});
			submittedJobId = submitted.jobId;
			const settled = await ctl.waitForJob(submitted.jobId);
			const targetRunId = settled.runId ?? (restart ? String(run.run_id) : "");
			if (!targetRunId) {
				console.error(settled.error ?? "resume failed");
				return 1;
			}
			const readDb = await createPlatformDb(dbUrl);
			try {
				const row = (
					await readDb.execute({
						sql: "SELECT probe_hash, status, error FROM runs WHERE run_id = ? LIMIT 1",
						args: [targetRunId],
					})
				).rows[0];
				const probeHash = String(row?.probe_hash ?? "");
				const status = String(row?.status ?? "error");
				console.log(
					`run ${targetRunId} probe=${String(run.probe_id)} hash=${probeHash} status=${status} ${restart ? "restart=true" : `resumedFrom=${String(run.run_id)} step=${stepId}`}`,
				);
				if (row?.error) console.error(String(row.error));
				else if (settled.error) console.error(settled.error);
				return status === "done" ? 0 : 1;
			} finally {
				readDb.close();
			}
		} catch (error) {
			console.error(error instanceof Error ? error.message : String(error));
			return 1;
		} finally {
			removeSignals();
			ctl.close();
		}
	}
	const runtime = await createProbeRuntime({
		dbUrl,
		probesDir,
	});
	const removeSignals = installSignalHandlers(async () => {
		await runtime.abortCurrentRun();
		await runtime.close();
		process.exit(130);
	});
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
		removeSignals();
		await runtime.close();
	}
}
