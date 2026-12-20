import { existsSync, readFileSync } from "node:fs";
import { createPlatformDb, createPlatformReadDb } from "@aqven/db";
import {
	CONTROLLER_LOG_COMPONENTS,
	CONTROLLER_LOG_LEVELS,
	type ControllerHealthState,
	type ControllerLogComponent,
	type ControllerLogLevel,
	type OrchestratorDesiredState,
	isOneOf,
} from "@aqven/db/enums";
import type {
	ControllerAlertItem,
	LlmRouteLiveStats,
	OrchestratorJobSummary,
} from "@aqven/shared";
import { ControllerClient, ControllerRpcError } from "../../controller/client";
import {
	ensureControllerRunning,
	readControllerStatus,
	stopControllerIfRunning,
} from "../../controller/ensure-controller";
import { queryControllerLogs } from "../../controller/event-log";
import { JobStore } from "../../controller/job-store";
import { resolveControllerPaths } from "../../controller/paths";
import type { ControllerClientPort } from "../../ports/controller-port";
import { evaluateControllerWatchdog, isProcessAlive } from "../../repositories";
import {
	type ParsedArgs,
	resolveCliDbUrl,
	resolveCliWorkspaceRoot,
} from "../env";

function resolveExistingDbFilePath(dbUrl: string): string | null {
	if (!dbUrl.startsWith("file:")) return null;
	const filePath = dbUrl.slice("file:".length).split("?")[0] ?? "";
	if (!filePath || filePath === ":memory:" || !existsSync(filePath)) {
		return null;
	}
	return filePath;
}

async function evaluatePassiveCliWatchdog(options: {
	dbUrl: string;
	controllerRunning: boolean;
	llmRoutes?: readonly LlmRouteLiveStats[];
}): Promise<{
	healthState: ControllerHealthState;
	alerts: ControllerAlertItem[];
}> {
	const fallbackState: ControllerHealthState = options.controllerRunning
		? "healthy"
		: "stopped";
	if (!resolveExistingDbFilePath(options.dbUrl)) {
		return { healthState: fallbackState, alerts: [] };
	}
	const readClient = await createPlatformReadDb(options.dbUrl);
	try {
		const wd = await evaluateControllerWatchdog(readClient, {
			controllerRunning: options.controllerRunning,
			llmRoutes: options.llmRoutes,
			persist: false,
		});
		const healthState: ControllerHealthState = options.controllerRunning
			? wd.healthState
			: wd.alerts.some(
						(a) =>
							a.severity === "critical" ||
							a.code === "controller_stopped_with_active_work",
					)
				? "critical"
				: "stopped";
		return { healthState, alerts: wd.alerts };
	} catch {
		return { healthState: fallbackState, alerts: [] };
	} finally {
		readClient.close();
	}
}

function extractPositionalTarget(
	parsed: ParsedArgs,
	flagNames: readonly string[],
): string | undefined {
	if (parsed.positionals[1]) return parsed.positionals[1];
	for (const flag of flagNames) {
		const val = parsed.flags.get(flag);
		if (val && val !== "true") return val;
	}
	return undefined;
}

function printAlerts(alerts: readonly ControllerAlertItem[]): void {
	if (alerts.length === 0) return;
	console.log(`  alerts (${alerts.length}):`);
	for (const a of alerts) {
		console.log(`    [${a.severity.toUpperCase()}] ${a.code}: ${a.summary}`);
	}
}

export async function controllerCommand(parsed: ParsedArgs): Promise<number> {
	const sub = parsed.positionals[0] ?? "status";
	const jsonOut = parsed.flags.has("--json");
	const workspaceRoot = resolveCliWorkspaceRoot();
	const dbUrl = resolveCliDbUrl();
	const paths = resolveControllerPaths({ workspaceRoot, dbUrl });

	if (sub === "status") {
		const status = await readControllerStatus({ workspaceRoot, dbUrl });
		let healthState: ControllerHealthState;
		let alerts: ControllerAlertItem[];

		if (
			status.running &&
			status.health?.healthState &&
			Array.isArray(status.health.alerts)
		) {
			healthState = status.health.healthState;
			alerts = status.health.alerts;
		} else {
			const passive = await evaluatePassiveCliWatchdog({
				dbUrl: paths.dbUrl,
				controllerRunning: status.running,
				llmRoutes: status.health?.llmRoutes,
			});
			healthState = status.health?.healthState ?? passive.healthState;
			alerts = status.health?.alerts ?? passive.alerts;
		}

		const enrichedHealth = status.health
			? {
					...status.health,
					healthState,
					alerts,
				}
			: null;

		if (jsonOut) {
			console.log(
				JSON.stringify(
					{
						ok: true,
						running: status.running,
						healthState,
						staleInfoFile: status.staleInfoFile,
						info: status.info,
						health: enrichedHealth,
						alerts,
						logFile: status.logFile,
					},
					null,
					2,
				),
			);
			return 0;
		}
		if (!status.running || !enrichedHealth || !status.info) {
			console.log(
				status.staleInfoFile
					? `controller: stopped (health=${healthState}, stale info file at ${status.infoFile})`
					: `controller: stopped (health=${healthState})`,
			);
			printAlerts(alerts);
			return 0;
		}
		console.log(
			`controller: running (health=${healthState} pid=${enrichedHealth.pid} id=${enrichedHealth.controllerId} epoch=${enrichedHealth.epoch} codeGen=${enrichedHealth.codeGeneration})`,
		);
		console.log(
			`  transport=${status.info.transport} endpoint=${status.info.endpoint}`,
		);
		console.log(
			`  activeWorkers=${enrichedHealth.activeWorkers} activeJobs=${enrichedHealth.activeJobs} uptimeMs=${enrichedHealth.uptimeMs}`,
		);
		printAlerts(alerts);
		return 0;
	}

	if (sub === "start") {
		const idleRaw = parsed.flags.get("--idle-ttl-ms");
		const idleTtlMs =
			idleRaw !== undefined && Number.isFinite(Number(idleRaw))
				? Number(idleRaw)
				: undefined;
		const client = await ensureControllerRunning({
			workspaceRoot,
			dbUrl,
			probesDir: process.env.PROBE_DIR,
			idleTtlMs,
		});
		try {
			const health = await client.health();
			const status = await readControllerStatus({ workspaceRoot, dbUrl });
			if (jsonOut) {
				console.log(
					JSON.stringify(
						{
							ok: true,
							running: true,
							info: status.info,
							health,
						},
						null,
						2,
					),
				);
			} else {
				console.log(
					`controller started: pid=${health.pid} id=${health.controllerId} epoch=${health.epoch} endpoint=${status.info?.endpoint ?? client.wireEndpoint}`,
				);
			}
			return 0;
		} finally {
			client.close();
		}
	}

	if (sub === "stop") {
		const outcome = await stopControllerIfRunning({ workspaceRoot, dbUrl });
		if (jsonOut) {
			console.log(JSON.stringify({ ok: true, ...outcome }, null, 2));
		} else if (outcome.stopped) {
			console.log(`controller stopped (pid=${String(outcome.pid)})`);
		} else if (outcome.wasStale) {
			console.log(
				`controller already dead (cleaned stale info for pid=${String(outcome.pid)})`,
			);
		} else {
			console.log("controller is not running");
		}
		return 0;
	}

	if (sub === "check") {
		const client = await ensureControllerRunning({
			workspaceRoot,
			dbUrl,
			probesDir: process.env.PROBE_DIR,
		});
		try {
			const rawCheck = await client.reconcileNow();
			let healthState = rawCheck.healthState;
			let alerts = rawCheck.alerts;
			if (!healthState || !Array.isArray(alerts)) {
				const passive = await evaluatePassiveCliWatchdog({
					dbUrl: paths.dbUrl,
					controllerRunning: true,
				});
				healthState = healthState ?? passive.healthState;
				alerts = alerts ?? passive.alerts;
			}
			const check = {
				...rawCheck,
				ok:
					rawCheck.ok &&
					(healthState === "healthy" || healthState === "degraded"),
				healthState,
				alerts,
			};
			if (jsonOut) {
				console.log(JSON.stringify(check, null, 2));
			} else {
				console.log(
					`controller check: ok=${String(check.ok)} health=${check.healthState} epoch=${check.epoch} pid=${check.pid} codeGen=v${check.codeGeneration}`,
				);
				console.log(
					`  activeJobs=${check.activeJobsChecked} activeWorkers=${check.activeWorkersAlive} activeRuns=${check.activeRunsCount} orphanedRuns=${check.orphanedRunsCount}`,
				);
				console.log(
					`  pendingBatchWork=${String(check.pendingBatchWork)} llmRoutes=${check.llmRoutesCount} alerts=${check.alerts.length}`,
				);
				printAlerts(check.alerts);
			}
			return 0;
		} finally {
			client.close();
		}
	}

	if (sub === "jobs") {
		const activeOnly = parsed.flags.has("--active");
		const runId = parsed.flags.get("--run");
		const pipelineRunId = parsed.flags.get("--pipeline-run");
		const matrixId = parsed.flags.get("--matrix");
		const filter = {
			activeOnly,
			...(runId && runId !== "true" ? { runId } : {}),
			...(pipelineRunId && pipelineRunId !== "true" ? { pipelineRunId } : {}),
			...(matrixId && matrixId !== "true" ? { matrixId } : {}),
		};

		let jobs: OrchestratorJobSummary[] | null = null;
		const status = await readControllerStatus({ workspaceRoot, dbUrl });
		if (status.running && status.info) {
			const client = ControllerClient.fromConnectionInfo(status.info);
			try {
				jobs = await client.listJobs(filter);
			} catch {
				jobs = null;
			} finally {
				client.close();
			}
		}
		if (jobs === null) {
			if (!resolveExistingDbFilePath(paths.dbUrl)) {
				jobs = [];
			} else {
				const readClient = await createPlatformReadDb(paths.dbUrl);
				try {
					const tableCheck = await readClient.execute(
						"SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'orchestrator_jobs'",
					);
					jobs =
						tableCheck.rows.length > 0
							? await new JobStore(readClient).listJobs(filter)
							: [];
				} finally {
					readClient.close();
				}
			}
		}

		if (jsonOut) {
			console.log(JSON.stringify({ ok: true, jobs }, null, 2));
			return 0;
		}
		if (jobs.length === 0) {
			console.log("No orchestrator jobs recorded.");
			return 0;
		}
		for (const j of jobs) {
			const pipePart = j.pipelineRunId
				? ` pipelineRun=${j.pipelineRunId.slice(0, 8)}`
				: "";
			const runPart = j.runId ? ` run=${j.runId.slice(0, 8)}` : "";
			const matPart = j.matrixId ? ` matrix=${j.matrixId}` : "";
			const pidPart = j.workerPid ? ` pid=${j.workerPid}` : "";
			console.log(
				`job ${j.jobId.slice(0, 8)} kind=${j.kind} phase=${j.phase} desired=${j.desiredState} target=${j.targetId}${pipePart}${runPart}${matPart} crashes=${j.crashCount}/${j.maxCrashes}${pidPart}`,
			);
			if (j.error) {
				console.log(`  error: ${j.error}`);
			}
		}
		return 0;
	}

	if (sub === "pause" || sub === "resume" || sub === "cancel") {
		const targetId = extractPositionalTarget(parsed, [
			"--json",
			"--by-run",
			"--by-pipeline-run",
			"--by-matrix",
		]);
		if (!targetId) {
			console.error(
				`controller ${sub} requires <job-id-or-target-id> [--by-run|--by-pipeline-run|--by-matrix]`,
			);
			return 1;
		}
		const desiredState: OrchestratorDesiredState =
			sub === "pause" ? "paused" : sub === "resume" ? "running" : "cancelled";
		const byRunId = parsed.flags.has("--by-run");
		const byPipelineRunId = parsed.flags.has("--by-pipeline-run");
		const byMatrixId = parsed.flags.has("--by-matrix");
		const byTarget = byRunId || byPipelineRunId || byMatrixId;
		const stateOptions = byTarget
			? {
					...(byRunId ? { byRunId: true } : {}),
					...(byPipelineRunId ? { byPipelineRunId: true } : {}),
					...(byMatrixId ? { byMatrixId: true } : {}),
				}
			: undefined;

		try {
			let resolvedId = targetId;
			let updatedJobIds: string[] | null = null;

			if (sub === "resume") {
				const client = await ensureControllerRunning({
					workspaceRoot,
					dbUrl,
					probesDir: process.env.PROBE_DIR,
				});
				try {
					if (!byTarget) {
						const existing = await client.getJob(targetId);
						if (!existing) {
							console.error(`Orchestrator job "${targetId}" not found`);
							return 1;
						}
						resolvedId = existing.jobId;
					}
					const out = await (
						client as unknown as ControllerClientPort
					).setDesiredState(resolvedId, desiredState, stateOptions);
					updatedJobIds = out.updatedJobIds;
				} finally {
					client.close();
				}
			} else {
				const status = await readControllerStatus({ workspaceRoot, dbUrl });
				if (status.running && status.info) {
					const client = ControllerClient.fromConnectionInfo(status.info);
					try {
						if (!byTarget) {
							const existing = await client.getJob(targetId);
							if (!existing) {
								console.error(`Orchestrator job "${targetId}" not found`);
								return 1;
							}
							resolvedId = existing.jobId;
						}
						const out = await (
							client as unknown as ControllerClientPort
						).setDesiredState(resolvedId, desiredState, stateOptions);
						updatedJobIds = out.updatedJobIds;
					} finally {
						client.close();
					}
				} else {
					const writeClient = await createPlatformDb(paths.dbUrl);
					try {
						const store = new JobStore(writeClient);
						if (!byTarget) {
							const existing = await store.getJob(targetId);
							if (!existing) {
								console.error(`Orchestrator job "${targetId}" not found`);
								return 1;
							}
							resolvedId = existing.jobId;
							const out = await store.updateDesiredState(
								resolvedId,
								desiredState,
							);
							updatedJobIds = out.updatedJobIds;
						} else if (byMatrixId) {
							const matRows = await writeClient.execute({
								sql: `SELECT job_id FROM orchestrator_jobs
								      WHERE matrix_id = ?
								        AND phase NOT IN ('succeeded', 'failed', 'cancelled')`,
								args: [targetId],
							});
							const ids: string[] = [];
							for (const mr of matRows.rows) {
								const out = await store.updateDesiredState(
									String(mr.job_id),
									desiredState,
								);
								ids.push(...out.updatedJobIds);
							}
							updatedJobIds = ids;
						} else {
							const out = await store.updateDesiredState(
								resolvedId,
								desiredState,
								{
									...(byRunId ? { byRunId: true } : {}),
									...(byPipelineRunId ? { byPipelineRunId: true } : {}),
								},
							);
							updatedJobIds = out.updatedJobIds;
						}
						const nowIso = new Date().toISOString();
						for (const jid of updatedJobIds) {
							const rec = await store.getJob(jid);
							if (!rec) continue;
							const workerAlive =
								rec.workerPid !== null && isProcessAlive(rec.workerPid);
							if (
								desiredState === "cancelled" &&
								!workerAlive &&
								rec.phase !== "succeeded" &&
								rec.phase !== "failed" &&
								rec.phase !== "cancelled"
							) {
								await writeClient.execute({
									sql: `UPDATE orchestrator_jobs
									      SET phase = 'cancelled',
									          observed_generation = COALESCE(spec_generation, 1),
									          worker_id = NULL,
									          worker_pid = NULL,
									          next_retry_at = NULL,
									          error = COALESCE(error, 'cancelled by operator'),
									          updated_at = ?,
									          finished_at = COALESCE(finished_at, ?)
									      WHERE job_id = ?`,
									args: [nowIso, nowIso, jid],
								});
							} else if (
								desiredState === "paused" &&
								!workerAlive &&
								rec.phase === "pending"
							) {
								await writeClient.execute({
									sql: `UPDATE orchestrator_jobs
									      SET phase = 'paused',
									          observed_generation = COALESCE(spec_generation, 1),
									          updated_at = ?
									      WHERE job_id = ?`,
									args: [nowIso, jid],
								});
							}
						}
					} finally {
						writeClient.close();
					}
				}
			}

			if (jsonOut) {
				console.log(
					JSON.stringify(
						{
							ok: true,
							action: sub,
							targetId: resolvedId,
							desiredState,
							updatedJobIds,
						},
						null,
						2,
					),
				);
			} else {
				console.log(
					`controller ${sub}: target=${resolvedId} desiredState=${desiredState} updated=${updatedJobIds.length}`,
				);
			}
			return 0;
		} catch (err) {
			console.error(err instanceof Error ? err.message : String(err));
			return 1;
		}
	}

	if (sub === "retry") {
		const jobIdArg = extractPositionalTarget(parsed, ["--json"]);
		if (!jobIdArg) {
			console.error("controller retry requires <job-id>");
			return 1;
		}
		try {
			const client = await ensureControllerRunning({
				workspaceRoot,
				dbUrl,
				probesDir: process.env.PROBE_DIR,
			});
			try {
				let retriedJob: OrchestratorJobSummary | undefined;
				const port = client as unknown as ControllerClientPort;
				if (typeof port.retryJob === "function") {
					try {
						retriedJob = await port.retryJob(jobIdArg);
					} catch (err) {
						const msg = err instanceof Error ? err.message : String(err);
						if (
							err instanceof ControllerRpcError &&
							(err.status === 400 ||
								err.status === 409 ||
								(err.status === 404 && !/route/i.test(msg)))
						) {
							throw err;
						}
					}
				}
				if (!retriedJob) {
					const writeClient = await createPlatformDb(paths.dbUrl);
					try {
						const store = new JobStore(writeClient);
						const existing = await store.getJob(jobIdArg);
						if (!existing) {
							console.error(`Orchestrator job "${jobIdArg}" not found`);
							return 1;
						}
						if (existing.phase === "running" || existing.phase === "spawning") {
							console.error(
								`Orchestrator job "${existing.jobId}" is already ${existing.phase}`,
							);
							return 1;
						}
						const colsRes = await writeClient.execute(
							"PRAGMA table_info(orchestrator_jobs)",
						);
						const hasSpecGen = colsRes.rows.some(
							(r) => String(r.name) === "spec_generation",
						);
						const nowIso = new Date().toISOString();
						await writeClient.execute({
							sql: `UPDATE orchestrator_jobs
							      SET phase = 'pending',
							          desired_state = 'running',
							          crash_count = 0,
							          next_retry_at = NULL,
							          error = NULL,
							          worker_id = NULL,
							          worker_pid = NULL,
							          finished_at = NULL,
							          ${hasSpecGen ? "spec_generation = COALESCE(spec_generation, 1) + 1," : ""}
							          updated_at = ?
							      WHERE job_id = ?`,
							args: [nowIso, existing.jobId],
						});
						const updated = await store.getJob(existing.jobId);
						if (!updated) {
							console.error(`Orchestrator job "${existing.jobId}" not found`);
							return 1;
						}
						retriedJob = updated;
					} finally {
						writeClient.close();
					}
					await client.reconcileNow().catch(() => {});
				}

				if (jsonOut) {
					console.log(JSON.stringify({ ok: true, job: retriedJob }, null, 2));
				} else {
					console.log(
						`controller retry: job=${retriedJob.jobId} phase=${retriedJob.phase} desiredState=${retriedJob.desiredState}`,
					);
				}
				return 0;
			} finally {
				client.close();
			}
		} catch (err) {
			console.error(err instanceof Error ? err.message : String(err));
			return 1;
		}
	}

	if (sub === "logs") {
		const linesRaw =
			parsed.flags.get("--limit") ??
			parsed.flags.get("--lines") ??
			parsed.flags.get("-n");
		const limit =
			linesRaw !== undefined && Number.isInteger(Number(linesRaw))
				? Math.max(1, Number(linesRaw))
				: 100;
		const offsetRaw = parsed.flags.get("--offset");
		const offset =
			offsetRaw !== undefined && Number.isInteger(Number(offsetRaw))
				? Math.max(0, Number(offsetRaw))
				: 0;
		const rawFile = parsed.flags.has("--raw-file");

		const dbFilePath = resolveExistingDbFilePath(paths.dbUrl);
		if (!rawFile && dbFilePath) {
			const levelRaw = parsed.flags.get("--level");
			const level = levelRaw
				? levelRaw
						.split(",")
						.filter((l): l is ControllerLogLevel =>
							isOneOf(CONTROLLER_LOG_LEVELS, l),
						)
				: undefined;
			const compRaw = parsed.flags.get("--component");
			const component = compRaw
				? compRaw
						.split(",")
						.filter((c): c is ControllerLogComponent =>
							isOneOf(CONTROLLER_LOG_COMPONENTS, c),
						)
				: undefined;
			const epochRaw = parsed.flags.get("--epoch");
			const epoch =
				epochRaw !== undefined && Number.isInteger(Number(epochRaw))
					? Number(epochRaw)
					: undefined;

			const readClient = await createPlatformReadDb(paths.dbUrl);
			try {
				const res = await queryControllerLogs(readClient, {
					level,
					component,
					epoch,
					jobId: parsed.flags.get("--job") ?? undefined,
					runId: parsed.flags.get("--run") ?? undefined,
					pipelineRunId: parsed.flags.get("--pipeline-run") ?? undefined,
					q: parsed.flags.get("--q") ?? undefined,
					limit,
					offset,
				});
				if (res.total > 0 || !existsSync(paths.logFile)) {
					if (jsonOut) {
						console.log(JSON.stringify({ ok: true, ...res }, null, 2));
					} else if (res.items.length === 0) {
						console.log("No controller events matching filter.");
					} else {
						for (const item of [...res.items].reverse()) {
							const repeatTag =
								item.repeatCount && item.repeatCount > 1
									? ` (x${item.repeatCount})`
									: "";
							console.log(
								`[${item.createdAt}] [epoch=${item.epoch}] [${item.level.toUpperCase()}] [${item.component}:${item.action}] ${item.message}${repeatTag}`,
							);
						}
					}
					return 0;
				}
			} finally {
				readClient.close();
			}
		}

		if (!existsSync(paths.logFile)) {
			if (jsonOut) {
				console.log(
					JSON.stringify(
						{ ok: true, logFile: paths.logFile, lines: [] },
						null,
						2,
					),
				);
			} else {
				console.log(`No controller log file found at ${paths.logFile}`);
			}
			return 0;
		}

		const allLines = readFileSync(paths.logFile, "utf8").split("\n");
		if (allLines[allLines.length - 1] === "") allLines.pop();
		const tail = allLines.slice(-limit);
		if (jsonOut) {
			console.log(
				JSON.stringify(
					{ ok: true, logFile: paths.logFile, lines: tail },
					null,
					2,
				),
			);
		} else {
			for (const line of tail) {
				console.log(line);
			}
		}
		return 0;
	}

	console.error(
		`Unknown controller subcommand "${String(sub)}". Expected: start | stop | status | check | logs | jobs | pause | resume | cancel | retry`,
	);
	return 1;
}
