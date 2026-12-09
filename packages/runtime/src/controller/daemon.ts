/**
 * Unified Controller Daemon (`startControllerDaemon`).
 *
 * Wires SQLite `createPlatformDb`, singleton `controller_lease`, `JobStore`,
 * Central `LlmBroker`, `WorkerHost`, `Reconciler`, and `ControllerTransportServer`,
 * writes `.aqven/controller.json` atomically, enforces the `15 min` idle TTL
 * (resetting while active jobs, `waiting_batch` campaigns, or SSE watchers
 * exist), and drains cleanly on `SIGTERM`/`SIGINT` or self-fencing.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPlatformDb } from "@aqven/db";
import type { ControllerTransport } from "@aqven/db/enums";
import type { ControllerHealthSummary } from "@aqven/shared";
import {
	cancelBatchJobById,
	listBatchJobsOf,
	retryBatchJobById,
} from "../api/batches";
import { type AqvenConfig, loadAqvenConfig, queueOptionsOf } from "../config";
import { createProbeRuntime } from "../execution";
import { parseArgs } from "../parse-args";
import {
	discoverPipelines,
	resolvePipelinesDir,
	resumePipelineHitl,
	retryPipelineRun,
	syncPipelineBatches,
} from "../pipeline";
import { discoverProbes } from "../registry";
import { ControllerEventLogger, queryControllerLogs } from "./event-log";
import { JobStore } from "./job-store";
import { acquireControllerLease } from "./lease";
import { LlmBroker } from "./llm-rpc";
import {
	type ControllerConnectionInfo,
	ensureSecureDir,
	readControllerInfo,
	removeFileQuietly,
	resolveControllerPaths,
	writeControllerInfoAtomic,
} from "./paths";
import { Reconciler } from "./reconciler";
import { ControllerTransportServer } from "./transport";
import { WorkerHost } from "./worker-host";

export const DEFAULT_IDLE_TTL_MS = 15 * 60_000;

export class ControllerLeaseHeldError extends Error {
	constructor(
		public readonly holderPid: number,
		public readonly holderControllerId: string,
	) {
		super(
			`Controller lease is already held by controller ${holderControllerId} (pid ${holderPid})`,
		);
		this.name = "ControllerLeaseHeldError";
	}
}

export interface StartControllerDaemonOptions {
	workspaceRoot?: string;
	dbUrl?: string;
	probesDir?: string;
	transport?: ControllerTransport;
	idleTtlMs?: number;
	leaseTtlMs?: number;
	leaseHeartbeatMs?: number;
	activeTickMs?: number;
	idleTickMs?: number;
	workerHeartbeatTimeoutMs?: number;
	healthyCrashResetMs?: number;
	baseBackoffMs?: number;
	maxBackoffMs?: number;
	maxConcurrentWorkers?: number;
	batchPollIntervalMs?: number;
	config?: AqvenConfig;
	installSignalHandlers?: boolean;
	writeLogsToConsole?: boolean;
}

export interface RunningControllerDaemon {
	readonly controllerId: string;
	readonly epoch: number;
	readonly pid: number;
	readonly info: ControllerConnectionInfo;
	readonly wireEndpoint: string;
	readonly llmBroker: LlmBroker;
	readonly jobStore: JobStore;
	readonly reconciler: Reconciler;
	readonly eventLog: ControllerEventLogger;
	readonly stopped: Promise<void>;
	health(): Promise<ControllerHealthSummary>;
	stop(reason?: string): Promise<void>;
}

export async function startControllerDaemon(
	options: StartControllerDaemonOptions = {},
): Promise<RunningControllerDaemon> {
	const paths = resolveControllerPaths({
		workspaceRoot: options.workspaceRoot,
		dbUrl: options.dbUrl,
		transport: options.transport,
	});
	ensureSecureDir(paths.aqvenDir);

	const probesDir =
		options.probesDir ??
		process.env.PROBE_DIR ??
		(existsSync(path.join(paths.workspaceRoot, "probes"))
			? path.join(paths.workspaceRoot, "probes")
			: undefined);

	const client = await createPlatformDb(paths.dbUrl);
	const controllerId = `ctl-${randomUUID()}`;
	const authToken = randomBytes(32).toString("hex");
	const startedAtMs = Date.now();
	const startedAtIso = new Date(startedAtMs).toISOString();

	const refs: {
		stopFn?: (reason?: string) => Promise<void>;
		reconciler?: Reconciler;
		transport?: ControllerTransportServer;
	} = {};

	const leaseOutcome = await acquireControllerLease(client, {
		controllerId,
		transport: paths.transport,
		endpoint: paths.endpoint,
		authToken,
		ttlMs: options.leaseTtlMs,
		heartbeatMs: options.leaseHeartbeatMs,
		onFenceLost: () => {
			void refs.stopFn?.("fence_lost");
		},
	});

	if (!leaseOutcome.acquired) {
		client.close();
		throw new ControllerLeaseHeldError(
			leaseOutcome.holder.pid,
			leaseOutcome.holder.controllerId,
		);
	}

	const lease = leaseOutcome.handle;
	const eventLog = new ControllerEventLogger({
		client,
		controllerId,
		epoch: lease.epoch,
		writeToConsole:
			options.writeLogsToConsole ?? options.installSignalHandlers === true,
	});
	eventLog.info(
		"lease",
		lease.epoch > 1 ? "takeover_acquired" : "acquired",
		lease.epoch > 1
			? `Acquired singleton controller lease via CAS takeover (epoch=${lease.epoch}, pid=${process.pid}, codeGen=v${lease.getCodeGeneration()})`
			: `Acquired initial singleton controller lease (epoch=1, pid=${process.pid})`,
		{
			details: {
				epoch: lease.epoch,
				pid: process.pid,
				transport: paths.transport,
				codeGeneration: lease.getCodeGeneration(),
			},
		},
	);
	const config =
		options.config ?? (await loadAqvenConfig(probesDir).catch(() => undefined));
	const jobStore = new JobStore(client);
	const llmBroker = new LlmBroker(queueOptionsOf(config ?? {}));

	let lastActivityMs = Date.now();
	const touchActivity = () => {
		lastActivityMs = Date.now();
	};

	const workerHost = new WorkerHost({
		onWorkerMessage: (msg) => {
			void refs.reconciler?.handleWorkerMessage(msg).catch((err) => {
				eventLog.error(
					"reconciler",
					"worker_message_error",
					`Failed handling worker message (${msg.type}): ${err instanceof Error ? err.message : String(err)}`,
					{ jobId: msg.jobId },
				);
			});
		},
		onWorkerExit: (ev) => {
			void refs.reconciler?.handleWorkerExit(ev).catch((err) => {
				eventLog.error(
					"reconciler",
					"worker_exit_error",
					`Failed handling worker exit: ${err instanceof Error ? err.message : String(err)}`,
					{ jobId: ev.jobId, workerPid: ev.pid },
				);
			});
		},
		onWorkerLog: (jobId, workerId, stream, line) => {
			refs.reconciler?.handleWorkerLog(jobId, workerId, stream, line);
		},
	});

	const reconciler = new Reconciler({
		client,
		dbUrl: paths.dbUrl,
		workspaceRoot: paths.workspaceRoot,
		probesDir,
		config,
		lease,
		jobStore,
		llmBroker,
		workerHost,
		getControllerEndpointWire: () => refs.transport?.getWireEndpoint() ?? "",
		authToken,
		activeTickMs: options.activeTickMs,
		idleTickMs: options.idleTickMs,
		workerHeartbeatTimeoutMs: options.workerHeartbeatTimeoutMs,
		healthyCrashResetMs: options.healthyCrashResetMs,
		baseBackoffMs: options.baseBackoffMs,
		maxBackoffMs: options.maxBackoffMs,
		maxConcurrentWorkers: options.maxConcurrentWorkers,
		batchPollIntervalMs: options.batchPollIntervalMs,
		eventLog,
		onJobEvent: (frame) => {
			refs.transport?.broadcastJobEvent(frame);
		},
		onActivity: touchActivity,
	});
	refs.reconciler = reconciler;

	const getHealth = async (): Promise<ControllerHealthSummary> => {
		const activeJobs = await jobStore.listJobs({ activeOnly: true });
		return {
			ok: true,
			controllerId,
			epoch: lease.epoch,
			pid: process.pid,
			transport: paths.transport,
			endpoint: refs.transport?.getEndpoint() ?? paths.endpoint,
			workspaceRoot: paths.workspaceRoot,
			dbUrl: paths.dbUrl,
			codeGeneration: lease.getCodeGeneration(),
			activeWorkers: workerHost.activeCount(),
			activeJobs: activeJobs.length,
			startedAt: startedAtIso,
			uptimeMs: Math.max(0, Date.now() - startedAtMs),
			llmRoutes: llmBroker.liveStats(),
		};
	};

	const transportServer = new ControllerTransportServer({
		transport: paths.transport,
		endpoint: paths.endpoint,
		socketDir: paths.socketDir,
		authToken,
		jobStore,
		llmBroker,
		handlers: {
			getHealth,
			onShutdownRequested: () => {
				void refs.stopFn?.("shutdown_rpc");
			},
			onWakeReconciler: () => reconciler.wake(),
			onActivity: touchActivity,
			onWorkerEvent: (msg) => reconciler.handleWorkerMessage(msg),
			syncBatches: async (req) => {
				const effectiveProbesDir =
					probesDir ?? path.join(paths.workspaceRoot, "probes");
				const pipelines = existsSync(effectiveProbesDir)
					? (
							await discoverPipelines(
								resolvePipelinesDir(effectiveProbesDir),
								effectiveProbesDir,
							)
						).pipelines
					: new Map();
				const runtime = await createProbeRuntime({
					dbUrl: paths.dbUrl,
					probesDir: effectiveProbesDir,
					llmQueue: llmBroker.queue,
					...(config ? { config } : {}),
				});
				try {
					const synced = await syncPipelineBatches(runtime, pipelines, {
						...(req.pipelineRunId ? { pipelineRunId: req.pipelineRunId } : {}),
						...(req.batchJobId ? { batchJobId: req.batchJobId } : {}),
						resumeWaitingPipelines: req.resumeWaitingPipelines ?? true,
						probesDir: effectiveProbesDir,
					});
					eventLog.info(
						"rpc",
						"sync_batches",
						`RPC syncBatches polled ${synced.polledCount} batch(es): ${synced.completedJobIds.length} completed, ${synced.failedJobIds.length} failed, ${synced.resumedPipelines.length} campaign(s) resumed`,
						{
							pipelineRunId: req.pipelineRunId ?? null,
							details: {
								batchJobId: req.batchJobId ?? null,
								polledBatches: synced.polledCount,
								completedBatches: synced.completedJobIds.length,
								failedBatches: synced.failedJobIds.length,
								resumedPipelineRunIds: synced.resumedPipelines.map(
									(p) => p.pipelineRunId,
								),
							},
						},
					);
					const batches = await listBatchJobsOf(client, {
						...(req.pipelineRunId ? { pipelineRunId: req.pipelineRunId } : {}),
						batchConfig: config?.batch,
					});
					return {
						polledBatches: synced.polledCount,
						completedBatches: synced.completedJobIds.length,
						failedBatches: synced.failedJobIds.length,
						resumedPipelineRunIds: synced.resumedPipelines.map(
							(p) => p.pipelineRunId,
						),
						batches,
					};
				} finally {
					await runtime.close();
				}
			},
			retryBatch: async (batchJobId, req) => {
				const effectiveProbesDir =
					probesDir ?? path.join(paths.workspaceRoot, "probes");
				const pipelines = existsSync(effectiveProbesDir)
					? (
							await discoverPipelines(
								resolvePipelinesDir(effectiveProbesDir),
								effectiveProbesDir,
							)
						).pipelines
					: new Map();
				return retryBatchJobById({
					client,
					dbUrl: paths.dbUrl,
					probeDir: effectiveProbesDir,
					config,
					pipelines,
					batchJobIdOrPrefix: batchJobId,
					body: req,
				});
			},
			cancelBatch: async (batchJobId) => {
				const cancelled = await cancelBatchJobById({
					client,
					dbUrl: paths.dbUrl,
					config,
					batchJobIdOrPrefix: batchJobId,
				});
				return { batchJobId: cancelled.batchJobId, status: cancelled.status };
			},
			retryPipeline: async (pipelineRunId, req) => {
				const effectiveProbesDir = req.probesDir
					? path.resolve(paths.workspaceRoot, req.probesDir)
					: (probesDir ?? path.join(paths.workspaceRoot, "probes"));
				const effectivePipelinesDir = req.pipelinesDir
					? path.resolve(paths.workspaceRoot, req.pipelinesDir)
					: resolvePipelinesDir(effectiveProbesDir);
				const discovered = await discoverPipelines(
					effectivePipelinesDir,
					effectiveProbesDir,
				);
				const rows = await client.execute({
					sql: `SELECT pipeline_run_id, pipeline_id FROM pipeline_runs
					      WHERE pipeline_run_id = ? OR substr(pipeline_run_id, 1, ?) = ?
					      ORDER BY started_at DESC LIMIT 2`,
					args: [pipelineRunId, pipelineRunId.length, pipelineRunId],
				});
				if (rows.rows.length !== 1) {
					throw new Error(`Pipeline run "${pipelineRunId}" not found`);
				}
				const fullId = String(rows.rows[0]?.pipeline_run_id);
				const pipeId = String(rows.rows[0]?.pipeline_id);
				const loaded = discovered.pipelines.get(pipeId);
				if (!loaded) {
					const errDetail =
						discovered.errors.length > 0
							? ` (${discovered.errors.map((e) => `${e.dir}: ${e.error}`).join("; ")})`
							: "";
					throw new Error(`Pipeline "${pipeId}" not found on disk${errDetail}`);
				}
				const reqConfig =
					effectiveProbesDir !== probesDir
						? await loadAqvenConfig(effectiveProbesDir).catch(() => config)
						: config;
				const runtime = await createProbeRuntime({
					dbUrl: paths.dbUrl,
					probesDir: effectiveProbesDir,
					llmQueue: llmBroker.queue,
					...(reqConfig ? { config: reqConfig } : {}),
				});
				try {
					const summary = await retryPipelineRun(
						runtime,
						loaded.definition,
						{
							pipelineRunId: fullId,
							stageId: req.stageId,
							itemKeys: req.itemKeys,
							forceDanger: req.forceDanger === true,
							...(req.modelOverride
								? { modelOverride: req.modelOverride }
								: {}),
						},
						effectiveProbesDir,
					);
					return {
						pipelineRunId: summary.pipelineRunId,
						pipelineId: summary.pipelineId,
						matchedCount: summary.matchedCount,
						status: summary.status,
						retriedRunIds: summary.retriedItems.map((i) => i.runId),
					};
				} finally {
					await runtime.close();
				}
			},
			resumeHitl: async (targetType, targetId, req) => {
				const effectiveProbesDir = req.probesDir
					? path.resolve(paths.workspaceRoot, req.probesDir)
					: (probesDir ?? path.join(paths.workspaceRoot, "probes"));
				const effectivePipelinesDir = req.pipelinesDir
					? path.resolve(paths.workspaceRoot, req.pipelinesDir)
					: resolvePipelinesDir(effectiveProbesDir);
				const reqConfig =
					effectiveProbesDir !== probesDir
						? await loadAqvenConfig(effectiveProbesDir).catch(() => config)
						: config;
				const runtime = await createProbeRuntime({
					dbUrl: paths.dbUrl,
					probesDir: effectiveProbesDir,
					llmQueue: llmBroker.queue,
					...(reqConfig ? { config: reqConfig } : {}),
				});
				try {
					if (targetType === "pipeline_run") {
						const rows = await client.execute({
							sql: `SELECT pipeline_run_id, pipeline_id FROM pipeline_runs
							      WHERE pipeline_run_id = ? OR substr(pipeline_run_id, 1, ?) = ?
							      ORDER BY started_at DESC LIMIT 2`,
							args: [targetId, targetId.length, targetId],
						});
						if (rows.rows.length !== 1) {
							throw new Error(`Pipeline run "${targetId}" not found`);
						}
						const fullId = String(rows.rows[0]?.pipeline_run_id);
						const pipeId = String(rows.rows[0]?.pipeline_id);
						const discovered = await discoverPipelines(
							effectivePipelinesDir,
							effectiveProbesDir,
						);
						const loaded = discovered.pipelines.get(pipeId);
						if (!loaded) {
							const errDetail =
								discovered.errors.length > 0
									? ` (${discovered.errors.map((e) => `${e.dir}: ${e.error}`).join("; ")})`
									: "";
							throw new Error(
								`Pipeline "${pipeId}" not found on disk${errDetail}`,
							);
						}
						const summary = await resumePipelineHitl(
							runtime,
							loaded.definition,
							{
								pipelineRunId: fullId,
								action: req.action,
								resumeData: req.resumeData,
								stageId: req.stageId,
								reasonCode: req.reasonCode,
								itemKeys: req.itemKeys,
							},
							effectiveProbesDir,
						);
						return {
							matchedCount: summary.matchedCount,
							status: summary.status,
							resumedRunIds: summary.resumedItems.map((i) => i.runId),
						};
					}

					const runRows = await client.execute({
						sql: `SELECT run_id, probe_id FROM runs
						      WHERE run_id = ? OR substr(run_id, 1, ?) = ?
						      ORDER BY started_at DESC LIMIT 2`,
						args: [targetId, targetId.length, targetId],
					});
					if (runRows.rows.length !== 1) {
						throw new Error(`Run "${targetId}" not found`);
					}
					const fullRunId = String(runRows.rows[0]?.run_id);
					const probeId = String(runRows.rows[0]?.probe_id);
					const discoveredProbes = await discoverProbes(effectiveProbesDir);
					const loadedProbe = discoveredProbes.probes.get(probeId);
					if (!loadedProbe) {
						const errDetail =
							discoveredProbes.errors.length > 0
								? ` (${discoveredProbes.errors.map((e) => `${e.dir}: ${e.error}`).join("; ")})`
								: "";
						throw new Error(`Probe "${probeId}" not found on disk${errDetail}`);
					}
					const summary = await runtime.resumeHitlProbe(
						loadedProbe.definition,
						{
							runId: fullRunId,
							action: req.action,
							resumeData: req.resumeData,
						},
					);
					return {
						matchedCount: 1,
						status: summary.status,
						resumedRunIds: [summary.runId],
					};
				} finally {
					await runtime.close();
				}
			},
			getLogs: (query) => queryControllerLogs(client, query),
			reconcileNow: () => reconciler.runDiagnosticCheck(),
		},
	});
	refs.transport = transportServer;

	let boundEndpoint: string;
	try {
		boundEndpoint = await transportServer.start();
	} catch (err) {
		await lease.release();
		client.close();
		throw err;
	}

	if (boundEndpoint !== paths.endpoint) {
		await lease.updateEndpoint(boundEndpoint);
	}

	const info: ControllerConnectionInfo = {
		controllerId,
		epoch: lease.epoch,
		pid: process.pid,
		transport: paths.transport,
		endpoint: boundEndpoint,
		authToken,
		workspaceRoot: paths.workspaceRoot,
		aqvenDir: paths.aqvenDir,
		dbUrl: paths.dbUrl,
		startedAt: startedAtIso,
	};
	writeControllerInfoAtomic(paths.infoFile, info);

	eventLog.info(
		"daemon",
		"started",
		`Controller daemon ready on ${paths.transport}:${boundEndpoint} (epoch=${lease.epoch}, pid=${process.pid}, idleTtlMs=${options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS})`,
		{
			details: {
				transport: paths.transport,
				endpoint: boundEndpoint,
				probesDir: probesDir ?? null,
				idleTtlMs: options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS,
			},
		},
	);

	reconciler.start();

	const idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
	const idleCheckIntervalMs = Math.max(
		50,
		Math.min(5_000, Math.floor(idleTtlMs / 3)),
	);
	let idleTimer: NodeJS.Timeout | undefined;
	if (idleTtlMs > 0 && Number.isFinite(idleTtlMs)) {
		idleTimer = setInterval(() => {
			void (async () => {
				if (
					workerHost.activeCount() > 0 ||
					transportServer.watcherCount() > 0 ||
					reconciler.hasPendingBatchWork()
				) {
					touchActivity();
					return;
				}
				try {
					const active = await jobStore.listJobs({ activeOnly: true });
					if (active.length > 0) {
						touchActivity();
						return;
					}
				} catch {
					return;
				}
				if (Date.now() - lastActivityMs >= idleTtlMs) {
					await refs.stopFn?.("idle_ttl");
				}
			})();
		}, idleCheckIntervalMs);
		idleTimer.unref?.();
	}

	let resolveStopped: () => void = () => {};
	const stopped = new Promise<void>((resolve) => {
		resolveStopped = resolve;
	});

	let stopPromise: Promise<void> | null = null;
	const onSigint = () => {
		void refs.stopFn?.("SIGINT");
	};
	const onSigterm = () => {
		void refs.stopFn?.("SIGTERM");
	};
	if (options.installSignalHandlers) {
		process.on("SIGINT", onSigint);
		process.on("SIGTERM", onSigterm);
	}

	const doStop = (reason = "manual") => {
		if (stopPromise) return stopPromise;
		stopPromise = (async () => {
			if (options.installSignalHandlers) {
				process.off("SIGINT", onSigint);
				process.off("SIGTERM", onSigterm);
			}
			if (idleTimer) {
				clearInterval(idleTimer);
				idleTimer = undefined;
			}
			reconciler.stop();
			await workerHost.stopAllWorkers(reason);

			eventLog.log({
				level: reason === "fence_lost" ? "warn" : "info",
				component: "daemon",
				action: "stopping",
				message: `Controller daemon shutting down (reason=${reason}, epoch=${lease.epoch}, pid=${process.pid})`,
				details: { reason, epoch: lease.epoch, pid: process.pid },
			});
			await eventLog.close();

			const onDisk = readControllerInfo(paths.infoFile);
			if (onDisk?.controllerId === controllerId) {
				removeFileQuietly(paths.infoFile);
			}

			await transportServer.close();
			await lease.release();
			try {
				client.close();
			} catch {
				// Ignore double close
			}
			resolveStopped();
		})();
		return stopPromise;
	};
	refs.stopFn = doStop;

	return {
		controllerId,
		epoch: lease.epoch,
		pid: process.pid,
		info,
		wireEndpoint: transportServer.getWireEndpoint(),
		llmBroker,
		jobStore,
		reconciler,
		eventLog,
		stopped,
		health: getHealth,
		stop: (reason?: string) => doStop(reason),
	};
}

const isMainModule = (() => {
	const entryArg = process.argv[1];
	if (!entryArg) return false;
	try {
		return (
			path.resolve(entryArg) === path.resolve(fileURLToPath(import.meta.url))
		);
	} catch {
		return false;
	}
})();

if (isMainModule) {
	const parsed = parseArgs(["daemon", ...process.argv.slice(2)]);
	const idleRaw = parsed.flags.get("--idle-ttl-ms");
	const idleTtlMs =
		idleRaw !== undefined && Number.isFinite(Number(idleRaw))
			? Number(idleRaw)
			: DEFAULT_IDLE_TTL_MS;

	startControllerDaemon({
		workspaceRoot: parsed.flags.get("--workspace-root"),
		dbUrl: parsed.flags.get("--db-url"),
		probesDir: parsed.flags.get("--probes-dir"),
		idleTtlMs,
		installSignalHandlers: true,
	})
		.then((daemon) => daemon.stopped)
		.then(() => {
			process.exit(0);
		})
		.catch((err: unknown) => {
			if (err instanceof ControllerLeaseHeldError) {
				// Another concurrent boot process already won the lease — exit cleanly.
				process.exit(0);
			}
			console.error(
				`[aqven-controller] fatal: ${err instanceof Error ? err.message : String(err)}`,
			);
			process.exit(1);
		});
}
