/**
 * Unified Controller Daemon v2 (`startControllerDaemon`).
 *
 * Pure control-plane process (`0` in-process `ProbeRuntime` instances):
 * - Wires SQLite `createPlatformDb`, singleton `controller_lease` (with `startSignature`),
 *   `JobStore`, Central `LlmBroker`, `WorkerHost`, `Reconciler`, and `ControllerTransportServer`
 * - Enforces monotonic `performance.now()` `idle_ttl` (immune to macOS sleep clock jumps)
 * - Dispatches `syncBatches`, `retryPipeline`, and `resumeHitl` onto isolated Worker Pods
 *   using event-driven `Reconciler` job notifications + client-disconnect `AbortSignal`
 *   (zero `50ms` SQLite busy-polling!)
 * - Surfaces live `Watchdog` `healthState` and `alerts` in `/internal/health`.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AqvenStateError } from "@aqven/core";
import { createPlatformDb } from "@aqven/db";
import type { ControllerTransport } from "@aqven/db/enums";
import type { ControllerHealthSummary } from "@aqven/shared";
import {
	cancelBatchJobById,
	listBatchJobsOf,
	retryBatchJobById,
} from "../api/batches";
import { type AqvenConfig, loadAqvenConfig, queueOptionsOf } from "../config";
import {
	ControllerTransportError,
	NonRetryableJobError,
	isRuntimeJobErrorCode,
} from "../errors";
import { parseArgs } from "../parse-args";
import { resolvePipelinesDir } from "../pipeline";
import { AmbiguousEntityIdError, EntityNotFoundError } from "../repositories";
import { ControllerEventLogger, queryControllerLogs } from "./event-log";
import type { OrchestratorJobRecord } from "./job-store";
import { JobStore, TERMINAL_JOB_PHASES } from "./job-store";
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

export class ControllerLeaseHeldError extends AqvenStateError {
	constructor(
		public readonly holderPid: number,
		public readonly holderControllerId: string,
	) {
		super(
			`Controller lease is already held by controller ${holderControllerId} (pid ${holderPid})`,
			{ code: "controller_lease_held", httpStatus: 409 },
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
	forceTakeover?: boolean;
	activeTickMs?: number;
	idleTickMs?: number;
	workerHeartbeatTimeoutMs?: number;
	workerStallTimeoutMs?: number;
	healthyCrashResetMs?: number;
	baseBackoffMs?: number;
	maxBackoffMs?: number;
	maxConcurrentWorkers?: number;
	batchPollIntervalMs?: number;
	storageGcEnabled?: boolean;
	storageGcIntervalMs?: number;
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
	const startedAtMono = performance.now();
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
		forceTakeover: options.forceTakeover === true,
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

	let lastActivityMono = performance.now();
	const touchActivity = () => {
		lastActivityMono = performance.now();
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
		workerStallTimeoutMs: options.workerStallTimeoutMs,
		healthyCrashResetMs: options.healthyCrashResetMs,
		baseBackoffMs: options.baseBackoffMs,
		maxBackoffMs: options.maxBackoffMs,
		maxConcurrentWorkers: options.maxConcurrentWorkers,
		batchPollIntervalMs: options.batchPollIntervalMs,
		storageGcEnabled: options.storageGcEnabled,
		storageGcIntervalMs: options.storageGcIntervalMs,
		eventLog,
		onJobEvent: (frame) => {
			refs.transport?.broadcastJobEvent(frame);
		},
		onActivity: touchActivity,
	});
	refs.reconciler = reconciler;

	const getHealth = async (): Promise<ControllerHealthSummary> => {
		const [activeJobs, watchdog] = await Promise.all([
			jobStore.listJobs({ activeOnly: true }),
			reconciler.evaluateWatchdog().catch(() => null),
		]);
		return {
			ok: true,
			...(watchdog ? { healthState: watchdog.healthState } : {}),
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
			uptimeMs: Math.max(0, Math.round(performance.now() - startedAtMono)),
			llmRoutes: llmBroker.liveStats(),
			...(watchdog ? { alerts: watchdog.alerts } : {}),
		};
	};

	const assertSettledJobResult = (
		record: OrchestratorJobRecord,
		kind: string,
	): OrchestratorJobRecord => {
		if (record.phase === "failed") {
			const message =
				record.error ?? `Orchestrator job "${record.jobId}" (${kind}) failed`;
			const errorCode =
				record.statusJson &&
				typeof record.statusJson === "object" &&
				!Array.isArray(record.statusJson)
					? (record.statusJson as { errorCode?: unknown }).errorCode
					: undefined;
			if (isRuntimeJobErrorCode(errorCode)) {
				throw new NonRetryableJobError(errorCode, message);
			}
			throw new ControllerTransportError(message);
		}
		if (record.phase === "cancelled") {
			throw new ControllerTransportError(
				record.error ??
					`Orchestrator job "${record.jobId}" (${kind}) was cancelled`,
			);
		}
		return record;
	};

	/**
	 * Event-driven job execution waiter (zero 50ms SQLite busy-polling!).
	 * Subscribes to `Reconciler` job-event frames with a 2s safety fallback check
	 * and unsubscribes immediately if the caller disconnects (`signal` aborts).
	 */
	const runManagedJobAndWait = async (
		spec: import("../ports/controller-port").OrchestratorJobSpec,
		ids?: {
			pipelineRunId?: string;
			runId?: string;
			signal?: AbortSignal;
		},
	): Promise<OrchestratorJobRecord> => {
		if (ids?.signal?.aborted) {
			throw (
				ids.signal.reason ??
				new DOMException("RPC client disconnected", "AbortError")
			);
		}

		const created = await jobStore.createJob({
			spec,
			...(ids?.pipelineRunId ? { pipelineRunId: ids.pipelineRunId } : {}),
			...(ids?.runId ? { runId: ids.runId } : {}),
		});

		const isSettled = (phase: string) =>
			TERMINAL_JOB_PHASES.has(phase as never) || phase === "waiting_batch";

		if (isSettled(created.phase)) {
			return assertSettledJobResult(created, spec.kind);
		}

		await new Promise<void>((resolve, reject) => {
			let done = false;
			const refs: {
				unsubscribe?: () => void;
				safetyTimer?: NodeJS.Timeout;
			} = {};

			const cleanup = () => {
				if (done) return;
				done = true;
				refs.unsubscribe?.();
				if (refs.safetyTimer) clearInterval(refs.safetyTimer);
				if (ids?.signal) {
					ids.signal.removeEventListener("abort", onAbort);
				}
			};

			const checkSettledInDb = () => {
				void jobStore.getJob(created.jobId).then(
					(cur) => {
						if (done) return;
						if (!cur) {
							cleanup();
							reject(
								new ControllerTransportError(
									`Orchestrator job "${created.jobId}" disappeared`,
								),
							);
							return;
						}
						if (isSettled(cur.phase)) {
							cleanup();
							resolve();
						}
					},
					(err) => {
						if (!done) {
							cleanup();
							reject(err);
						}
					},
				);
			};

			const onAbort = () => {
				cleanup();
				reject(
					ids?.signal?.reason ??
						new DOMException("RPC client disconnected", "AbortError"),
				);
			};

			if (ids?.signal) {
				ids.signal.addEventListener("abort", onAbort, { once: true });
			}

			refs.unsubscribe = reconciler.subscribeJobEvents((frame) => {
				if (frame.job.jobId !== created.jobId) return;
				if (frame.type === "settled" || isSettled(frame.job.phase)) {
					cleanup();
					resolve();
				}
			});

			refs.safetyTimer = setInterval(checkSettledInDb, 2_000);
			refs.safetyTimer.unref?.();

			reconciler.wake();
			checkSettledInDb();
		});

		const finalRecord = await jobStore.getJobWithSpec(created.jobId);
		if (!finalRecord) {
			throw new ControllerTransportError(
				`Orchestrator job "${created.jobId}" disappeared`,
			);
		}
		return assertSettledJobResult(finalRecord, spec.kind);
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
			syncBatches: async (req, signal) => {
				const effectiveProbesDir =
					probesDir ?? path.join(paths.workspaceRoot, "probes");
				const settled = await runManagedJobAndWait(
					{
						kind: "batch_sync",
						...(req.pipelineRunId ? { pipelineRunId: req.pipelineRunId } : {}),
						...(req.batchJobId ? { batchJobId: req.batchJobId } : {}),
						resumeWaitingPipelines: req.resumeWaitingPipelines ?? true,
						probesDir: effectiveProbesDir,
					},
					{
						...(req.pipelineRunId ? { pipelineRunId: req.pipelineRunId } : {}),
						signal,
					},
				);
				const synced = (settled.statusJson ?? {}) as {
					polledCount?: number;
					completedJobIds?: string[];
					failedJobIds?: string[];
					resumedPipelines?: Array<{ pipelineRunId: string }>;
				};
				const polledBatches = synced.polledCount ?? 0;
				const completedBatches = synced.completedJobIds?.length ?? 0;
				const failedBatches = synced.failedJobIds?.length ?? 0;
				const resumedPipelineRunIds = (synced.resumedPipelines ?? []).map(
					(p) => p.pipelineRunId,
				);

				eventLog.info(
					"rpc",
					"sync_batches",
					`RPC syncBatches completed in Worker Pod (${polledBatches} polled, ${completedBatches} completed, ${failedBatches} failed, ${resumedPipelineRunIds.length} resumed)`,
					{
						jobId: settled.jobId,
						pipelineRunId: req.pipelineRunId ?? null,
						details: {
							batchJobId: req.batchJobId ?? null,
							polledBatches,
							completedBatches,
							failedBatches,
							resumedPipelineRunIds,
						},
					},
				);
				const batches = await listBatchJobsOf(client, {
					...(req.pipelineRunId ? { pipelineRunId: req.pipelineRunId } : {}),
					batchConfig: config?.batch,
				});
				return {
					polledBatches,
					completedBatches,
					failedBatches,
					resumedPipelineRunIds,
					batches,
				};
			},
			retryBatch: async (batchJobId, req) => {
				const effectiveProbesDir =
					probesDir ?? path.join(paths.workspaceRoot, "probes");
				const retried = await retryBatchJobById({
					client,
					dbUrl: paths.dbUrl,
					probeDir: effectiveProbesDir,
					config,
					batchJobIdOrPrefix: batchJobId,
					body: {
						...req,
						// Never create an in-process ProbeRuntime inside the Controller Daemon;
						// enqueue an isolated `batch_sync` Worker Pod below instead.
						resumeWaitingPipelines: false,
					},
				});
				if (
					retried.mode === "fallback_sync" &&
					req?.resumeWaitingPipelines !== false
				) {
					const rowRes = await client.execute({
						sql: "SELECT pipeline_run_id FROM batch_jobs WHERE batch_job_id = ? LIMIT 1",
						args: [retried.originalBatchJobId],
					});
					const pipeId =
						rowRes.rows[0]?.pipeline_run_id != null &&
						String(rowRes.rows[0].pipeline_run_id).length > 0
							? String(rowRes.rows[0].pipeline_run_id)
							: null;
					const syncJob = await jobStore.createJob({
						spec: {
							kind: "batch_sync",
							...(pipeId ? { pipelineRunId: pipeId } : {}),
							resumeWaitingPipelines: true,
							probesDir: effectiveProbesDir,
						},
						...(pipeId ? { pipelineRunId: pipeId } : {}),
					});
					reconciler.wake();
					return {
						...retried,
						resumedPipelineRunIds: pipeId ? [pipeId] : [],
						jobId: syncJob.jobId,
					};
				}
				return retried;
			},
			cancelBatch: async (batchJobId, req) => {
				const cancelled = await cancelBatchJobById({
					client,
					dbUrl: paths.dbUrl,
					config,
					batchJobIdOrPrefix: batchJobId,
					fallbackToSync: req?.fallbackToSync,
				});
				let syncJobId: string | null = null;
				if (cancelled.fallbackToSync && cancelled.pipelineRunId) {
					const effectiveProbesDir =
						probesDir ?? path.join(paths.workspaceRoot, "probes");
					const syncJob = await jobStore.createJob({
						spec: {
							kind: "batch_sync",
							pipelineRunId: cancelled.pipelineRunId,
							resumeWaitingPipelines: true,
							probesDir: effectiveProbesDir,
						},
						pipelineRunId: cancelled.pipelineRunId,
					});
					syncJobId = syncJob.jobId;
					reconciler.wake();
				}
				return {
					batchJobId: cancelled.batchJobId,
					status: cancelled.status,
					fallbackToSync: cancelled.fallbackToSync,
					jobId: syncJobId,
				};
			},
			retryPipeline: async (pipelineRunId, req, signal) => {
				const effectiveProbesDir = req.probesDir
					? path.resolve(paths.workspaceRoot, req.probesDir)
					: (probesDir ?? path.join(paths.workspaceRoot, "probes"));
				const effectivePipelinesDir = req.pipelinesDir
					? path.resolve(paths.workspaceRoot, req.pipelinesDir)
					: resolvePipelinesDir(effectiveProbesDir);
				const rows = await client.execute({
					sql: `SELECT pipeline_run_id, pipeline_id FROM pipeline_runs
					      WHERE pipeline_run_id = ? OR substr(pipeline_run_id, 1, ?) = ?
					      ORDER BY started_at DESC LIMIT 2`,
					args: [pipelineRunId, pipelineRunId.length, pipelineRunId],
				});
				if (rows.rows.length === 0) {
					throw new EntityNotFoundError("pipeline_run", pipelineRunId);
				}
				if (
					rows.rows.length > 1 &&
					String(rows.rows[0]?.pipeline_run_id) !== pipelineRunId
				) {
					throw new AmbiguousEntityIdError(
						"pipeline_run",
						pipelineRunId,
						rows.rows.map((r) => String(r.pipeline_run_id)),
					);
				}
				const fullId = String(rows.rows[0]?.pipeline_run_id);
				const pipeId = String(rows.rows[0]?.pipeline_id);
				const retrySpec = {
					kind: "checkpoint_retry" as const,
					targetType: "pipeline_retry" as const,
					targetId: fullId,
					...(req.stageId ? { stageId: req.stageId } : {}),
					...(req.itemKeys ? { itemKeys: req.itemKeys } : {}),
					forceDanger: req.forceDanger === true,
					...(req.modelOverride ? { modelOverride: req.modelOverride } : {}),
					probesDir: effectiveProbesDir,
					pipelinesDir: effectivePipelinesDir,
				};
				if (req.async === true) {
					const created = await jobStore.createJob({
						spec: retrySpec,
						pipelineRunId: fullId,
					});
					reconciler.wake();
					return {
						pipelineRunId: fullId,
						pipelineId: pipeId,
						matchedCount: 0,
						status: "running",
						retriedRunIds: [],
						jobId: created.jobId,
					};
				}
				const settled = await runManagedJobAndWait(retrySpec, {
					pipelineRunId: fullId,
					signal,
				});
				const summary = (settled.statusJson ?? {}) as {
					pipelineRunId?: string;
					pipelineId?: string;
					matchedCount?: number;
					status?: import("@aqven/db/enums").PipelineRunStatus;
					retriedItems?: Array<{ runId: string }>;
				};
				return {
					pipelineRunId: summary.pipelineRunId ?? fullId,
					pipelineId: summary.pipelineId ?? pipeId,
					matchedCount: summary.matchedCount ?? 0,
					status: summary.status ?? "done",
					retriedRunIds: (summary.retriedItems ?? []).map((i) => i.runId),
					jobId: settled.jobId,
				};
			},
			resumeHitl: async (targetType, targetId, req, signal) => {
				const effectiveProbesDir = req.probesDir
					? path.resolve(paths.workspaceRoot, req.probesDir)
					: (probesDir ?? path.join(paths.workspaceRoot, "probes"));
				const effectivePipelinesDir = req.pipelinesDir
					? path.resolve(paths.workspaceRoot, req.pipelinesDir)
					: resolvePipelinesDir(effectiveProbesDir);
				if (targetType === "pipeline_run") {
					const rows = await client.execute({
						sql: `SELECT pipeline_run_id FROM pipeline_runs
						      WHERE pipeline_run_id = ? OR substr(pipeline_run_id, 1, ?) = ?
						      ORDER BY started_at DESC LIMIT 2`,
						args: [targetId, targetId.length, targetId],
					});
					if (rows.rows.length === 0) {
						throw new EntityNotFoundError("pipeline_run", targetId);
					}
					if (
						rows.rows.length > 1 &&
						String(rows.rows[0]?.pipeline_run_id) !== targetId
					) {
						throw new AmbiguousEntityIdError(
							"pipeline_run",
							targetId,
							rows.rows.map((r) => String(r.pipeline_run_id)),
						);
					}
					const fullId = String(rows.rows[0]?.pipeline_run_id);
					const settled = await runManagedJobAndWait(
						{
							kind: "hitl_resume",
							targetType: "pipeline_run",
							targetId: fullId,
							...(req.action ? { action: req.action } : {}),
							...(req.resumeData !== undefined
								? { resumeData: req.resumeData }
								: {}),
							...(req.stageId ? { stageId: req.stageId } : {}),
							...(req.reasonCode ? { reasonCode: req.reasonCode } : {}),
							...(req.itemKeys ? { itemKeys: req.itemKeys } : {}),
							probesDir: effectiveProbesDir,
							pipelinesDir: effectivePipelinesDir,
						},
						{ pipelineRunId: fullId, signal },
					);
					const summary = (settled.statusJson ?? {}) as {
						matchedCount?: number;
						status?: string;
						resumedItems?: Array<{ runId: string }>;
					};
					return {
						matchedCount: summary.matchedCount ?? 0,
						status: summary.status ?? "done",
						resumedRunIds: (summary.resumedItems ?? []).map((i) => i.runId),
					};
				}

				const runRows = await client.execute({
					sql: `SELECT run_id FROM runs
					      WHERE run_id = ? OR substr(run_id, 1, ?) = ?
					      ORDER BY started_at DESC LIMIT 2`,
					args: [targetId, targetId.length, targetId],
				});
				if (runRows.rows.length === 0) {
					throw new EntityNotFoundError("run", targetId);
				}
				if (
					runRows.rows.length > 1 &&
					String(runRows.rows[0]?.run_id) !== targetId
				) {
					throw new AmbiguousEntityIdError(
						"run",
						targetId,
						runRows.rows.map((r) => String(r.run_id)),
					);
				}
				const fullRunId = String(runRows.rows[0]?.run_id);
				const settled = await runManagedJobAndWait(
					{
						kind: "hitl_resume",
						targetType: "run",
						targetId: fullRunId,
						...(req.action ? { action: req.action } : {}),
						...(req.resumeData !== undefined
							? { resumeData: req.resumeData }
							: {}),
						probesDir: effectiveProbesDir,
						pipelinesDir: effectivePipelinesDir,
					},
					{ runId: fullRunId, signal },
				);
				const summary = (settled.statusJson ?? {}) as {
					runId?: string;
					status?: string;
				};
				return {
					matchedCount: 1,
					status: summary.status ?? "done",
					resumedRunIds: [summary.runId ?? fullRunId],
				};
			},
			getLogs: async (query) => {
				await eventLog.flush();
				return queryControllerLogs(client, query);
			},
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
		startSignature: leaseOutcome.snapshot.startSignature,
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
				if (performance.now() - lastActivityMono >= idleTtlMs) {
					if (reconciler.hasPendingIdleStorageGc()) {
						await reconciler.runIdleStorageGc({ force: true }).catch(() => {});
					}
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
			const ownsEndpoint = onDisk?.controllerId === controllerId;
			if (ownsEndpoint) {
				removeFileQuietly(paths.infoFile);
			}

			await transportServer.close({ unlinkSocket: ownsEndpoint });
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
	const forceTakeover = parsed.flags.get("--force-takeover") === "true";

	startControllerDaemon({
		workspaceRoot: parsed.flags.get("--workspace-root"),
		dbUrl: parsed.flags.get("--db-url"),
		probesDir: parsed.flags.get("--probes-dir"),
		idleTtlMs,
		forceTakeover,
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
