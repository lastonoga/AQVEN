import { existsSync, readFileSync } from "node:fs";
import { createPlatformReadDb } from "@aqven/db";
import {
	CONTROLLER_LOG_COMPONENTS,
	CONTROLLER_LOG_LEVELS,
	type ControllerLogComponent,
	type ControllerLogLevel,
	isOneOf,
} from "@aqven/db/enums";
import {
	ensureControllerRunning,
	readControllerStatus,
	stopControllerIfRunning,
} from "../../controller/ensure-controller";
import { queryControllerLogs } from "../../controller/event-log";
import { resolveControllerPaths } from "../../controller/paths";
import {
	type ParsedArgs,
	resolveCliDbUrl,
	resolveCliWorkspaceRoot,
} from "../env";

export async function controllerCommand(parsed: ParsedArgs): Promise<number> {
	const sub = parsed.positionals[0] ?? "status";
	const jsonOut = parsed.flags.has("--json");
	const workspaceRoot = resolveCliWorkspaceRoot();
	const dbUrl = resolveCliDbUrl();

	if (sub === "status") {
		const status = await readControllerStatus({ workspaceRoot, dbUrl });
		if (jsonOut) {
			console.log(
				JSON.stringify(
					{
						ok: true,
						running: status.running,
						staleInfoFile: status.staleInfoFile,
						info: status.info,
						health: status.health,
						logFile: status.logFile,
					},
					null,
					2,
				),
			);
			return 0;
		}
		if (!status.running || !status.health || !status.info) {
			console.log(
				status.staleInfoFile
					? `controller: stopped (stale info file at ${status.infoFile})`
					: "controller: stopped",
			);
			return 0;
		}
		console.log(
			`controller: running (pid=${status.health.pid} id=${status.health.controllerId} epoch=${status.health.epoch} codeGen=${status.health.codeGeneration})`,
		);
		console.log(
			`  transport=${status.info.transport} endpoint=${status.info.endpoint}`,
		);
		console.log(
			`  activeWorkers=${status.health.activeWorkers} activeJobs=${status.health.activeJobs} uptimeMs=${status.health.uptimeMs}`,
		);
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
			const check = await client.reconcileNow();
			if (jsonOut) {
				console.log(JSON.stringify(check, null, 2));
			} else {
				console.log(
					`controller check: ok=${String(check.ok)} epoch=${check.epoch} pid=${check.pid} codeGen=v${check.codeGeneration}`,
				);
				console.log(
					`  activeJobs=${check.activeJobsChecked} activeWorkers=${check.activeWorkersAlive} activeRuns=${check.activeRunsCount} orphanedRuns=${check.orphanedRunsCount}`,
				);
				console.log(
					`  pendingBatchWork=${String(check.pendingBatchWork)} llmRoutes=${check.llmRoutesCount}`,
				);
			}
			return 0;
		} finally {
			client.close();
		}
	}

	if (sub === "logs") {
		const paths = resolveControllerPaths({ workspaceRoot, dbUrl });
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

		const dbFilePath = paths.dbUrl.startsWith("file:")
			? (paths.dbUrl.slice(5).split("?")[0] ?? "")
			: "";
		if (!rawFile && dbFilePath && existsSync(dbFilePath)) {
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
							console.log(
								`[${item.createdAt}] [epoch=${item.epoch}] [${item.level.toUpperCase()}] [${item.component}:${item.action}] ${item.message}`,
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
		`Unknown controller subcommand "${String(sub)}". Expected: start | stop | status | check | logs`,
	);
	return 1;
}
