/**
 * Level-Triggered Controller Reconciler v2 (`Reconciler`).
 *
 * Pure control-plane state machine (`0` in-process `ProbeRuntime` instances):
 * - Monotonic `ClockDriftMonitor` suppressing post-sleep `heartbeat_timeout` `SIGKILL`s and orphan sweeps
 * - Sole owner of `orchestrator_jobs.phase` transitions & `observed_generation = spec_generation`
 * - Temporal `attempt_seq` fencing + `WorkerEventAck` directives (`pause` / `unpause` / `abort`)
 * - Non-destructive `network_wait` hold on transient network/timeout/5xx connectivity drops
 * - True step-progress stall detection (`workerStallTimeoutMs = 35m` awake without progress)
 * - Clean separation of `'cancelled by operator'` vs `'orphaned: ...'` (zero zombie resurrection)
 * - Unconditional `waiting_batch` / `waiting_children` settlement + isolated `batch_sync` Worker Pods
 * - Periodic `evaluateControllerWatchdog` evaluation (`10s` cadence) & `0`-SELECT worker stdio caching
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { isNetworkConnectivityError } from "@aqven/core";
import { isSqliteBusyError } from "@aqven/db";
import type { WorkerHeartbeatDirective } from "@aqven/db/enums";
import type {
	ControllerReconcileCheckResult,
	OrchestratorJobSummary,
} from "@aqven/shared";
import type { Client } from "@libsql/client";
import { type StorageGcReport, runStorageGc } from "../checkpoints/storage-gc";
import { type AqvenConfig, loadAqvenConfig } from "../config";
import { resolvePipelinesDir } from "../pipeline";
import type {
	JobEventFrame,
	WorkerEventAck,
	WorkerToControllerIpcMessage,
} from "../ports/controller-port";
import {
	OPEN_BATCH_JOB_STATUSES,
	hasBatchTables,
} from "../repositories/batch-repository";
import {
	type WatchdogEvaluationResult,
	evaluateControllerWatchdog,
} from "../repositories/incident-repository";
import { hasPendingBatchSyncWork } from "../repositories/pipeline-repository";
import {
	type RunLeaseRow,
	finalizeOrphanedPipelineItemRuns,
	finalizeOrphanedRun,
	inspectPipelineRunningLeases,
	isProcessAlive,
	isRunExecutionLeaseAlive,
	latestStepActivitySql,
} from "../repositories/run-repository";
import { ClockDriftMonitor } from "./clock-guard";
import {
	type ControllerEventLogger,
	classifyWorkerStderrLevel,
} from "./event-log";
import {
	DEFAULT_BACKOFF_BASE_MS,
	DEFAULT_BACKOFF_CAP_MS,
	DEFAULT_MAX_NETWORK_OUTAGE_MS,
	DEFAULT_NETWORK_WAIT_BASE_MS,
	DEFAULT_NETWORK_WAIT_CAP_MS,
	HEALTHY_CRASH_RESET_WINDOW_MS,
	type JobStore,
	type OrchestratorJobRecord,
	TERMINAL_JOB_PHASES,
} from "./job-store";
import type { ControllerLeaseHandle } from "./lease";
import type { LlmBroker } from "./llm-rpc";
import {
	DEFAULT_STOP_GRACE_MS,
	type WorkerExitEvent,
	type WorkerHost,
} from "./worker-host";

export const DEFAULT_WORKER_HEARTBEAT_TIMEOUT_MS = 90_000;
export const DEFAULT_WORKER_STALL_TIMEOUT_MS = 35 * 60_000;
export const DEFAULT_WATCHDOG_INTERVAL_MS = 10_000;
export const DEFAULT_STORAGE_GC_INTERVAL_MS = 10 * 60_000;

export interface ReconcilerOptions {
	client: Client;
	dbUrl: string;
	workspaceRoot: string;
	probesDir?: string;
	config?: AqvenConfig;
	lease: ControllerLeaseHandle;
	jobStore: JobStore;
	llmBroker: LlmBroker;
	workerHost: WorkerHost;
	getControllerEndpointWire: () => string;
	authToken: string;
	clockGuard?: ClockDriftMonitor;
	activeTickMs?: number;
	idleTickMs?: number;
	workerHeartbeatTimeoutMs?: number;
	workerStallTimeoutMs?: number;
	healthyCrashResetMs?: number;
	baseBackoffMs?: number;
	maxBackoffMs?: number;
	networkWaitBaseMs?: number;
	networkWaitCapMs?: number;
	maxNetworkOutageMs?: number;
	maxConcurrentWorkers?: number;
	batchPollIntervalMs?: number;
	orphanSweepIntervalMs?: number;
	watchdogIntervalMs?: number;
	definitionsCheckIntervalMs?: number;
	periodicLogIntervalMs?: number;
	storageGcEnabled?: boolean;
	storageGcIntervalMs?: number;
	eventLog?: ControllerEventLogger;
	onJobEvent?: (frame: JobEventFrame) => void;
	onActivity?: () => void;
}

interface CachedJobLogMeta {
	summary: OrchestratorJobSummary;
	runId: string | null;
	pipelineRunId: string | null;
	workerPid: number | null;
}

const IGNORED_DIRS = new Set([
	"node_modules",
	".git",
	"__tests__",
	".aqven",
	"dist",
]);

async function computeDirStamp(dir: string | undefined): Promise<string> {
	if (!dir || !existsSync(dir)) return "absent";
	const parts: string[] = [];
	const walk = async (cur: string, depth: number): Promise<void> => {
		let entries: import("node:fs").Dirent[];
		try {
			entries = await readdir(cur, { withFileTypes: true });
		} catch {
			return;
		}
		entries.sort((a, b) => a.name.localeCompare(b.name));
		for (const e of entries) {
			if (IGNORED_DIRS.has(e.name)) continue;
			const full = path.join(cur, e.name);
			if (e.isDirectory()) {
				parts.push(`d:${depth}:${e.name}`);
				if (depth < 2) await walk(full, depth + 1);
			} else if (e.isFile()) {
				try {
					const st = await stat(full);
					parts.push(
						`f:${depth}:${e.name}:${Math.trunc(st.mtimeMs)}:${st.size}`,
					);
				} catch {
					// Transient atomic rename
				}
			}
		}
	};
	await walk(dir, 0);
	const digest = createHash("sha256")
		.update(parts.join("|"))
		.digest("hex")
		.slice(0, 16);
	return `${parts.length}:${digest}`;
}

async function computeDefinitionsFsStamp(
	workspaceRoot: string,
	probesDir?: string,
): Promise<string> {
	const resolvedProbes = probesDir ?? path.join(workspaceRoot, "probes");
	const resolvedPipelines = resolvePipelinesDir(resolvedProbes);
	const [pStamp, plStamp] = await Promise.all([
		computeDirStamp(resolvedProbes),
		computeDirStamp(resolvedPipelines),
	]);
	return `p=${pStamp};pl=${plStamp}`;
}

function summaryFromRecord(job: OrchestratorJobRecord): OrchestratorJobSummary {
	return {
		jobId: job.jobId,
		parentJobId: job.parentJobId,
		kind: job.kind,
		desiredState: job.desiredState,
		targetId: job.targetId,
		expectedHash: job.expectedHash,
		lockKey: job.lockKey,
		attemptSeq: job.attemptSeq,
		specGeneration: job.specGeneration,
		observedGeneration: job.observedGeneration,
		phase: job.phase,
		runId: job.runId,
		matrixId: job.matrixId,
		pipelineRunId: job.pipelineRunId,
		itemKey: job.itemKey,
		stageId: job.stageId,
		workerPid: job.workerPid,
		workerGeneration: job.workerGeneration,
		heartbeatAt: job.heartbeatAt,
		lastProgressAt: job.lastProgressAt,
		spawnedAt: job.spawnedAt,
		crashCount: job.crashCount,
		maxCrashes: job.maxCrashes,
		nextRetryAt: job.nextRetryAt,
		error: job.error,
		createdAt: job.createdAt,
		updatedAt: job.updatedAt,
		startedAt: job.startedAt,
		finishedAt: job.finishedAt,
	};
}

export class Reconciler {
	readonly clockGuard: ClockDriftMonitor;
	private running = false;
	private reconciling = false;
	private wakePending = false;
	private tickTimer?: NodeJS.Timeout;
	private readonly backoffTimers = new Set<NodeJS.Timeout>();
	private lastFsCheckMono = Number.NEGATIVE_INFINITY;
	private lastBatchCheckMono = Number.NEGATIVE_INFINITY;
	private lastOrphanSweepMono = Number.NEGATIVE_INFINITY;
	private lastWatchdogMono = Number.NEGATIVE_INFINITY;
	private lastPeriodicLogMono = Number.NEGATIVE_INFINITY;
	private lastWalCheckpointMono = Number.NEGATIVE_INFINITY;
	private lastStorageGcMono = 0;
	private storageGcInFlight = false;
	private pendingStorageGcAfterSettle = false;
	private batchSyncInFlight = false;
	private hasWaitingBatchWork = false;
	private readonly stoppingJobs = new Set<string>();
	private readonly prevRouteStates = new Map<string, string>();
	private readonly jobMetaCache = new Map<string, CachedJobLogMeta>();
	private readonly lastWorkerNetErrorByJob = new Map<string, string>();
	private readonly sleepDriftBaselineByJob = new Map<string, number>();
	private readonly localListeners = new Set<(frame: JobEventFrame) => void>();

	constructor(private readonly opts: ReconcilerOptions) {
		this.clockGuard = opts.clockGuard ?? new ClockDriftMonitor();
	}

	start(): void {
		if (this.running) return;
		this.running = true;
		this.lastStorageGcMono = performance.now();
		this.wake();
	}

	stop(): void {
		this.running = false;
		if (this.tickTimer) {
			clearTimeout(this.tickTimer);
			this.tickTimer = undefined;
		}
		for (const timer of this.backoffTimers) {
			clearTimeout(timer);
		}
		this.backoffTimers.clear();
		this.localListeners.clear();
	}

	subscribeJobEvents(listener: (frame: JobEventFrame) => void): () => void {
		this.localListeners.add(listener);
		return () => {
			this.localListeners.delete(listener);
		};
	}

	hasPendingBatchWork(): boolean {
		return this.hasWaitingBatchWork || this.batchSyncInFlight;
	}

	hasPendingIdleStorageGc(): boolean {
		const gcEnabled =
			this.opts.storageGcEnabled ??
			this.opts.config?.retention?.gc?.enabled ??
			true;
		return gcEnabled && this.pendingStorageGcAfterSettle;
	}

	async runIdleStorageGc(options?: {
		force?: boolean;
		nowMs?: number;
	}): Promise<StorageGcReport | null> {
		if (this.storageGcInFlight) return null;
		const gcEnabled =
			this.opts.storageGcEnabled ??
			this.opts.config?.retention?.gc?.enabled ??
			true;
		if (!gcEnabled && !options?.force) return null;
		if (
			this.opts.workerHost.activeCount() > 0 ||
			this.batchSyncInFlight ||
			this.hasWaitingBatchWork
		) {
			return null;
		}
		const active = await this.opts.jobStore.listJobRecords({
			activeOnly: true,
		});
		if (active.length > 0) return null;

		this.storageGcInFlight = true;
		this.lastStorageGcMono = performance.now();
		try {
			const config =
				this.opts.config ??
				(await loadAqvenConfig(this.opts.probesDir).catch(() => undefined));
			const doneDays = config?.retention?.checkpoints?.doneOlderThanDays ?? 1;
			const failedDays = config?.retention?.checkpoints?.olderThanDays ?? 7;
			const runsDir = path.join(this.opts.workspaceRoot, ".aqven", "runs");

			const report = await runStorageGc(this.opts.client, {
				dryRun: false,
				doneOlderThanDays: doneDays,
				failedOlderThanDays: failedDays,
				runsDir,
				now: options?.nowMs !== undefined ? new Date(options.nowMs) : undefined,
				shouldAbort: () =>
					!this.running ||
					this.opts.workerHost.activeCount() > 0 ||
					this.batchSyncInFlight,
			});
			if (!report.abortedEarly) {
				this.pendingStorageGcAfterSettle = false;
			}
			const touchedCount =
				report.checkpoints.statesDeleted +
				report.checkpoints.payloadsOrphanDeleted +
				report.settledBatches.itemsCompacted +
				report.settledBatches.syncCallsDeleted +
				report.stepHeads.updated +
				report.embeddingCache.converted +
				report.stepFiles.compressed;
			if (touchedCount > 0) {
				await this.opts.eventLog?.record({
					level: "info",
					component: "reconciler",
					action: "storage_gc_completed",
					message: `Idle storage GC reclaimed ~${(report.reclaimedBytesEstimate / (1024 * 1024)).toFixed(1)} MiB (ws=${report.checkpoints.statesDeleted}, payloads=${report.checkpoints.payloadsOrphanDeleted}, batches=${report.settledBatches.itemsCompacted}, stepHeads=${report.stepHeads.updated}, embeddings=${report.embeddingCache.converted}, stepFiles=${report.stepFiles.compressed})`,
					details: {
						reclaimedBytesEstimate: report.reclaimedBytesEstimate,
						statesDeleted: report.checkpoints.statesDeleted,
						payloadsOrphanDeleted: report.checkpoints.payloadsOrphanDeleted,
						batchItemsCompacted: report.settledBatches.itemsCompacted,
						stepHeadsUpdated: report.stepHeads.updated,
						embeddingsConverted: report.embeddingCache.converted,
						stepFilesCompressed: report.stepFiles.compressed,
						abortedEarly: report.abortedEarly,
					},
				});
			}
			return report;
		} finally {
			this.storageGcInFlight = false;
		}
	}

	wake(): void {
		if (!this.running) return;
		if (this.reconciling) {
			this.wakePending = true;
			return;
		}
		queueMicrotask(() => {
			void this.runPass();
		});
	}

	private cacheJobMeta(
		job: OrchestratorJobRecord | OrchestratorJobSummary | null,
	): void {
		if (!job) return;
		const summary = "spec" in job ? summaryFromRecord(job) : job;
		if (TERMINAL_JOB_PHASES.has(summary.phase)) {
			this.jobMetaCache.delete(summary.jobId);
			this.lastWorkerNetErrorByJob.delete(summary.jobId);
			this.sleepDriftBaselineByJob.delete(summary.jobId);
			return;
		}
		this.jobMetaCache.set(summary.jobId, {
			summary,
			runId: summary.runId,
			pipelineRunId: summary.pipelineRunId,
			workerPid: summary.workerPid,
		});
	}

	private emitEvent(
		type: JobEventFrame["type"],
		job: OrchestratorJobRecord | OrchestratorJobSummary | null,
		message?: string,
	): void {
		if (!job) return;
		const summary = "spec" in job ? summaryFromRecord(job) : job;
		this.cacheJobMeta(summary);
		const frame: JobEventFrame = {
			type,
			job: summary,
			...(message !== undefined ? { message } : {}),
		};
		if (type === "settled") {
			this.pendingStorageGcAfterSettle = true;
		}
		this.opts.onJobEvent?.(frame);
		for (const listener of [...this.localListeners]) {
			try {
				listener(frame);
			} catch {
				// Ignore listener errors
			}
		}
	}

	private scheduleBackoffWake(backoffMs: number): void {
		if (!this.running) return;
		const retryTimer = setTimeout(
			() => {
				this.backoffTimers.delete(retryTimer);
				this.wake();
			},
			Math.max(10, backoffMs + 5),
		);
		retryTimer.unref?.();
		this.backoffTimers.add(retryTimer);
	}

	async evaluateWatchdog(
		nowMs = Date.now(),
	): Promise<WatchdogEvaluationResult> {
		const config =
			this.opts.config ??
			(await loadAqvenConfig(this.opts.probesDir).catch(() => undefined));
		const result = await evaluateControllerWatchdog(this.opts.client, {
			nowMs,
			controllerRunning: true,
			maxConcurrentBatches: config?.batch?.maxConcurrentBatches,
			llmRoutes: this.opts.llmBroker.liveStats(),
			persist: true,
		});

		for (const alert of result.newlyActivated) {
			const level =
				alert.severity === "critical"
					? "error"
					: alert.severity === "warning"
						? "warn"
						: "info";
			this.opts.eventLog?.log({
				level,
				component: "reconciler",
				action: "incident_activated",
				message: `[${alert.code}] ${alert.summary}`,
				jobId: alert.jobId ?? null,
				runId: alert.runId ?? null,
				pipelineRunId: alert.pipelineRunId ?? null,
				details: {
					incidentKey: alert.incidentKey,
					code: alert.code,
					severity: alert.severity,
					targetType: alert.targetType,
					targetId: alert.targetId,
				},
			});
		}

		for (const resolvedKey of result.newlyResolvedKeys) {
			this.opts.eventLog?.info(
				"reconciler",
				"incident_resolved",
				`Operational incident resolved: ${resolvedKey}`,
				{ details: { incidentKey: resolvedKey } },
			);
		}

		return result;
	}

	private async transitionJobToNetworkWait(
		job: OrchestratorJobRecord,
		info: {
			attemptSeq?: number | null;
			exitCode: number | null;
			exitSignal: string | null;
			reason: string;
			workerPid?: number | null;
		},
	): Promise<void> {
		const netWait = await this.opts.jobStore.transitionToNetworkWait(
			job.jobId,
			{
				attemptSeq: info.attemptSeq,
				exitCode: info.exitCode,
				exitSignal: info.exitSignal,
				reason: info.reason,
				baseBackoffMs:
					this.opts.networkWaitBaseMs ?? DEFAULT_NETWORK_WAIT_BASE_MS,
				maxBackoffMs: this.opts.networkWaitCapMs ?? DEFAULT_NETWORK_WAIT_CAP_MS,
				maxOutageMs:
					this.opts.maxNetworkOutageMs ?? DEFAULT_MAX_NETWORK_OUTAGE_MS,
			},
		);
		if (netWait.fenced) return;

		if (!netWait.exhausted) {
			this.opts.eventLog?.warn(
				"reconciler",
				"network_wait",
				`Job ${job.jobId.slice(0, 8)} holding in non-destructive network_wait (attempt #${netWait.networkAttempts}, retry in ${netWait.backoffMs}ms, crashCount=${job.crashCount}/${job.maxCrashes} preserved): ${info.reason}`,
				{
					jobId: job.jobId,
					runId: job.runId,
					pipelineRunId: job.pipelineRunId,
					workerPid: info.workerPid ?? job.workerPid,
					details: {
						networkAttempts: netWait.networkAttempts,
						backoffMs: netWait.backoffMs,
						crashCount: job.crashCount,
						maxCrashes: job.maxCrashes,
						reason: info.reason,
					},
				},
			);
			this.emitEvent("job_update", netWait.job, info.reason);
			this.scheduleBackoffWake(netWait.backoffMs);
			this.wake();
			return;
		}

		const terminalReason = `Network outage hold exceeded maximum outage window: ${info.reason}`;
		await this.settleOrphanedTargets(job, "error", terminalReason);
		const failed = await this.opts.jobStore.markJobTerminal(
			job.jobId,
			"failed",
			{
				attemptSeq: info.attemptSeq,
				error: terminalReason,
				exitCode: info.exitCode,
				exitSignal: info.exitSignal,
			},
		);
		this.opts.llmBroker.clearJobState(job.jobId);
		this.emitEvent("settled", failed, terminalReason);
		this.wake();
	}

	async handleWorkerMessage(
		msg: WorkerToControllerIpcMessage,
	): Promise<WorkerEventAck> {
		this.opts.onActivity?.();
		if (msg.type === "heartbeat") {
			const hb = await this.opts.jobStore.recordWorkerHeartbeat(
				msg.jobId,
				msg.workerId,
				{
					attemptSeq: msg.attemptSeq,
					progressMade: msg.progressMade,
					healthyResetWindowMs:
						this.opts.healthyCrashResetMs ?? HEALTHY_CRASH_RESET_WINDOW_MS,
				},
			);
			const current = await this.opts.jobStore.getJobWithSpec(msg.jobId);
			if (!current) {
				return { ok: true, directive: "abort" };
			}
			this.cacheJobMeta(current);

			if (
				!hb.accepted ||
				TERMINAL_JOB_PHASES.has(current.phase) ||
				current.desiredState === "cancelled" ||
				(msg.attemptSeq !== undefined &&
					current.attemptSeq !== msg.attemptSeq) ||
				(current.workerId !== null && current.workerId !== msg.workerId)
			) {
				return {
					ok: true,
					directive: "abort",
					specGeneration: current.specGeneration,
				};
			}

			let directive: WorkerHeartbeatDirective = "ok";
			if (current.desiredState === "paused") {
				directive = "pause";
			} else if (
				current.desiredState === "running" &&
				msg.phaseHint === "paused"
			) {
				directive = "unpause";
			}
			return {
				ok: true,
				directive,
				specGeneration: current.specGeneration,
			};
		}

		if (msg.type === "run_bound") {
			const updated = await this.opts.jobStore.bindRunIdentifiers(msg.jobId, {
				runId: msg.runId,
				pipelineRunId: msg.pipelineRunId,
				matrixId: msg.matrixId,
				attemptSeq: msg.attemptSeq,
			});
			if (!updated) {
				return { ok: true, directive: "abort" };
			}
			this.opts.eventLog?.info(
				"worker",
				"run_bound",
				`Worker ${msg.workerId} bound execution identifiers for job ${msg.jobId.slice(0, 8)}`,
				{
					jobId: msg.jobId,
					runId: msg.runId ?? updated.runId ?? null,
					pipelineRunId: msg.pipelineRunId ?? updated.pipelineRunId ?? null,
					workerPid: updated.workerPid ?? null,
					details: {
						workerId: msg.workerId,
						matrixId: msg.matrixId ?? null,
						lockKey: updated.lockKey,
					},
				},
			);
			this.emitEvent("job_update", updated);
			const directive: WorkerHeartbeatDirective =
				updated.desiredState === "cancelled"
					? "abort"
					: updated.desiredState === "paused"
						? "pause"
						: "ok";
			return {
				ok: true,
				directive,
				specGeneration: updated.specGeneration,
			};
		}

		if (msg.type === "completed") {
			this.opts.llmBroker.reclaimWorkerLeases(msg.workerId);
			if (
				msg.phase === "failed" &&
				!msg.errorCode &&
				isSqliteBusyError(msg.error)
			) {
				this.opts.eventLog?.warn(
					"worker",
					"transient_error",
					`Job ${msg.jobId.slice(0, 8)} reported transient SQLite lock (${msg.error}); deferring to CrashLoopBackOff recovery`,
					{
						jobId: msg.jobId,
						details: { workerId: msg.workerId, error: msg.error },
					},
				);
				return { ok: true, directive: "ok" };
			}

			if (
				msg.phase === "failed" &&
				!msg.errorCode &&
				(msg.transientInfraError === true ||
					Boolean(msg.error && isNetworkConnectivityError(msg.error)))
			) {
				const current = await this.opts.jobStore.getJobWithSpec(msg.jobId);
				if (current && !TERMINAL_JOB_PHASES.has(current.phase)) {
					if (current.desiredState === "cancelled") {
						await this.settleCancelledTargets(current, "cancelled by operator");
						const cancelled = await this.opts.jobStore.markJobTerminal(
							current.jobId,
							"cancelled",
							{
								attemptSeq: msg.attemptSeq,
								observedGeneration: current.specGeneration,
								error: "cancelled by operator",
							},
						);
						this.opts.llmBroker.clearJobState(current.jobId);
						this.emitEvent("settled", cancelled);
						this.wake();
						return {
							ok: true,
							directive: "abort",
							specGeneration: current.specGeneration,
						};
					}
					await this.transitionJobToNetworkWait(current, {
						attemptSeq: msg.attemptSeq,
						exitCode: 0,
						exitSignal: null,
						reason: msg.error ?? "transient network connectivity error",
					});
				}
				return { ok: true, directive: "ok" };
			}

			const statusPayload =
				msg.result !== undefined &&
				msg.errorCode &&
				typeof msg.result === "object" &&
				msg.result !== null &&
				!Array.isArray(msg.result)
					? {
							...(msg.result as Record<string, unknown>),
							errorCode: msg.errorCode,
						}
					: msg.result !== undefined
						? msg.result
						: msg.errorCode
							? { errorCode: msg.errorCode }
							: undefined;

			const updated = await this.opts.jobStore.markJobTerminal(
				msg.jobId,
				msg.phase,
				{
					attemptSeq: msg.attemptSeq,
					error: msg.error ?? null,
					statusJson: statusPayload,
				},
			);
			if (!updated) {
				// Fenced zombie attempt — ignore its terminal report!
				return { ok: true, directive: "abort" };
			}

			if (msg.phase !== "waiting_batch") {
				this.opts.llmBroker.clearJobState(msg.jobId);
			}

			const logLevel =
				msg.phase === "failed"
					? "error"
					: msg.phase === "cancelled"
						? "warn"
						: "info";
			this.opts.eventLog?.log({
				level: logLevel,
				component: "worker",
				action: "completed",
				message:
					msg.phase === "waiting_batch"
						? `Job ${msg.jobId.slice(0, 8)} parked in waiting_batch; central batch poller armed`
						: `Job ${msg.jobId.slice(0, 8)} finished with phase=${msg.phase}${msg.error ? `: ${msg.error}` : ""}`,
				jobId: msg.jobId,
				runId: updated.runId ?? null,
				pipelineRunId: updated.pipelineRunId ?? null,
				workerPid: updated.workerPid ?? null,
				details: {
					workerId: msg.workerId,
					phase: msg.phase,
					targetId: updated.targetId ?? null,
				},
			});
			this.emitEvent(
				msg.phase === "waiting_batch" ? "job_update" : "settled",
				updated,
				msg.error,
			);
			if (msg.phase === "waiting_batch") {
				this.hasWaitingBatchWork = true;
			}
			this.wake();
			return {
				ok: true,
				directive: "ok",
				specGeneration: updated.specGeneration,
			};
		}

		return { ok: true, directive: "ok" };
	}

	/**
	 * Zero-SQLite-SELECT worker stdio attachment using in-memory `jobMetaCache`.
	 */
	handleWorkerLog(
		jobId: string,
		workerId: string,
		stream: "stdout" | "stderr",
		line: string,
	): void {
		const trimmed = line.trim();
		const cached = this.jobMetaCache.get(jobId);
		if (cached) {
			this.emitEvent("log", cached.summary, line);
		}
		if (trimmed.length === 0) return;

		if (
			stream === "stderr" &&
			!isSqliteBusyError(trimmed) &&
			isNetworkConnectivityError(trimmed)
		) {
			this.lastWorkerNetErrorByJob.set(jobId, trimmed.slice(0, 400));
		}

		const level =
			stream === "stderr" ? classifyWorkerStderrLevel(trimmed) : "debug";
		this.opts.eventLog?.log({
			level,
			component: "worker",
			action: stream === "stderr" ? "stderr" : "stdout",
			message: trimmed.slice(0, 500),
			jobId,
			runId: cached?.runId ?? null,
			pipelineRunId: cached?.pipelineRunId ?? null,
			workerPid: cached?.workerPid ?? null,
			details: { workerId, stream },
		});
	}

	async handleWorkerExit(event: WorkerExitEvent): Promise<void> {
		this.opts.llmBroker.reclaimWorkerLeases(event.workerId);
		if (this.stoppingJobs.has(event.jobId)) {
			return;
		}

		const job = await this.opts.jobStore.getJobWithSpec(event.jobId);
		if (!job) return;

		// Ignore exits from fenced older attempts or already-settled/retried pods (`worker_id` cleared or replaced)
		if (
			(event.attemptSeq !== undefined &&
				job.attemptSeq > 0 &&
				event.attemptSeq !== job.attemptSeq) ||
			job.phase === "pending" ||
			(job.workerId !== null && job.workerId !== event.workerId) ||
			(job.workerId === null &&
				job.phase !== "spawning" &&
				event.workerId !== "orphaned")
		) {
			return;
		}

		if (
			TERMINAL_JOB_PHASES.has(job.phase) ||
			job.phase === "waiting_batch" ||
			job.phase === "network_wait" ||
			job.phase === "crash_loop_backoff"
		) {
			this.wake();
			return;
		}

		if (job.desiredState === "cancelled") {
			await this.settleCancelledTargets(job, "cancelled by operator");
			const cancelled = await this.opts.jobStore.markJobTerminal(
				job.jobId,
				"cancelled",
				{
					attemptSeq: event.attemptSeq,
					observedGeneration: job.specGeneration,
					error: "cancelled by operator",
					exitCode: event.code,
					exitSignal: event.signal,
				},
			);
			this.opts.llmBroker.clearJobState(job.jobId);
			this.emitEvent("settled", cancelled);
			this.wake();
			return;
		}

		const capturedNetErr = this.lastWorkerNetErrorByJob.get(job.jobId);
		this.lastWorkerNetErrorByJob.delete(job.jobId);
		if (!event.signal && capturedNetErr) {
			await this.transitionJobToNetworkWait(job, {
				attemptSeq: event.attemptSeq,
				exitCode: event.code,
				exitSignal: null,
				reason: capturedNetErr,
				workerPid: event.pid,
			});
			return;
		}

		const reason = event.signal
			? `worker pod (pid ${event.pid}) terminated by signal ${event.signal}`
			: `worker pod (pid ${event.pid}) exited unexpectedly with code ${String(event.code ?? 1)}`;

		const backoff = await this.opts.jobStore.transitionToCrashBackoff(
			job.jobId,
			{
				attemptSeq: event.attemptSeq,
				exitCode: event.code,
				exitSignal: event.signal,
				reason,
				baseBackoffMs: this.opts.baseBackoffMs ?? DEFAULT_BACKOFF_BASE_MS,
				maxBackoffMs: this.opts.maxBackoffMs ?? DEFAULT_BACKOFF_CAP_MS,
			},
		);
		if (backoff.fenced) return;

		if (!backoff.exhausted) {
			this.opts.eventLog?.warn(
				"worker",
				"crash_backoff",
				`Job ${job.jobId.slice(0, 8)} entered CrashLoopBackOff (${backoff.crashCount}/${job.maxCrashes}, retry in ${backoff.backoffMs}ms): ${reason}`,
				{
					jobId: job.jobId,
					runId: job.runId,
					pipelineRunId: job.pipelineRunId,
					workerPid: event.pid,
					details: {
						crashCount: backoff.crashCount,
						maxCrashes: job.maxCrashes,
						backoffMs: backoff.backoffMs,
						exitCode: event.code,
						exitSignal: event.signal,
					},
				},
			);
			this.emitEvent("job_update", backoff.job, reason);
			this.scheduleBackoffWake(backoff.backoffMs);
			this.wake();
			return;
		}

		const terminalReason = `CrashLoopBackOff exhausted (${backoff.crashCount} crashes > max_crashes=${job.maxCrashes}): ${reason}`;
		this.opts.eventLog?.error("worker", "crash_exhausted", terminalReason, {
			jobId: job.jobId,
			runId: job.runId,
			pipelineRunId: job.pipelineRunId,
			workerPid: event.pid,
			details: {
				crashCount: backoff.crashCount,
				maxCrashes: job.maxCrashes,
				exitCode: event.code,
				exitSignal: event.signal,
			},
		});
		await this.settleOrphanedTargets(job, "error", terminalReason);
		const failed = await this.opts.jobStore.markJobTerminal(
			job.jobId,
			"failed",
			{
				attemptSeq: event.attemptSeq,
				error: terminalReason,
				exitCode: event.code,
				exitSignal: event.signal,
			},
		);
		this.opts.llmBroker.clearJobState(job.jobId);
		this.emitEvent("settled", failed, terminalReason);
		this.wake();
	}

	/**
	 * Settles targets cancelled explicitly by operator request.
	 *
	 * CRITICAL INVARIANT: Writes `error = "cancelled by operator"` (NEVER `'orphaned: ...'`)
	 * so `reconcileOrphanedRuns` never mistakes an operator-cancelled campaign for a
	 * crashed orphan and never enters a zombie auto-resurrection loop.
	 */
	private async settleCancelledTargets(
		job: OrchestratorJobRecord,
		reason = "cancelled by operator",
	): Promise<void> {
		const finishedAt = new Date().toISOString();

		try {
			if (job.pipelineRunId) {
				const pipeId = job.pipelineRunId;
				const statements: Array<{
					sql: string;
					args: Array<string | number | null>;
				}> = [
					{
						sql: `UPDATE attempts
						      SET status = 'error', error = ?
						      WHERE status = 'running'
						        AND run_id IN (SELECT run_id FROM runs WHERE pipeline_run_id = ?)`,
						args: [reason, pipeId],
					},
					{
						sql: `UPDATE steps
						      SET status = 'error', error = ?, finished_at = COALESCE(finished_at, ?)
						      WHERE status = 'running'
						        AND run_id IN (SELECT run_id FROM runs WHERE pipeline_run_id = ?)`,
						args: [reason, finishedAt, pipeId],
					},
					{
						sql: `UPDATE runs
						      SET status = 'aborted',
						          error = ?,
						          suspend_json = NULL,
						          finished_at = COALESCE(finished_at, ?),
						          restart_claim_pid = NULL,
						          restart_claimed_at = NULL,
						          restart_claim_token = NULL
						      WHERE pipeline_run_id = ?
						        AND (
						          status IN ('running', 'evaluating')
						          OR (status = 'suspended' AND COALESCE(suspend_json, '') LIKE '%"waiting_batch"%')
						        )`,
						args: [reason, finishedAt, pipeId],
					},
					{
						sql: `UPDATE pipeline_stage_results
						      SET status = 'error',
						          error = ?,
						          suspend_json = NULL,
						          finished_at = COALESCE(finished_at, ?)
						      WHERE pipeline_run_id = ?
						        AND status IN ('running', 'waiting_batch', 'waiting_barrier')`,
						args: [reason, finishedAt, pipeId],
					},
					{
						sql: `UPDATE pipeline_runs
						      SET status = 'aborted',
						          error = ?,
						          finished_at = COALESCE(finished_at, ?)
						      WHERE pipeline_run_id = ?
						        AND status IN ('running', 'waiting_batch')`,
						args: [reason, finishedAt, pipeId],
					},
				];

				if (await hasBatchTables(this.opts.client)) {
					const openList = OPEN_BATCH_JOB_STATUSES.map((s) => `'${s}'`).join(
						", ",
					);
					statements.push(
						{
							sql: `UPDATE batch_jobs
							      SET status = 'cancelled',
							          error = COALESCE(error, ?),
							          completed_at = COALESCE(completed_at, ?)
							      WHERE pipeline_run_id = ?
							        AND status IN (${openList})`,
							args: [reason, finishedAt, pipeId],
						},
						{
							sql: `UPDATE batch_job_items
							      SET status = 'cancelled',
							          error_message = COALESCE(error_message, ?),
							          completed_at = COALESCE(completed_at, ?)
							      WHERE pipeline_run_id = ?
							        AND status IN ('pending', 'submitted')`,
							args: [reason, finishedAt, pipeId],
						},
					);
				}

				await this.opts.client.batch(statements, "write");
			}

			if (job.matrixId) {
				await this.opts.client.batch(
					[
						{
							sql: `UPDATE attempts
							      SET status = 'error', error = ?
							      WHERE status = 'running'
							        AND run_id IN (SELECT run_id FROM runs WHERE matrix_id = ?)`,
							args: [reason, job.matrixId],
						},
						{
							sql: `UPDATE steps
							      SET status = 'error', error = ?, finished_at = COALESCE(finished_at, ?)
							      WHERE status = 'running'
							        AND run_id IN (SELECT run_id FROM runs WHERE matrix_id = ?)`,
							args: [reason, finishedAt, job.matrixId],
						},
						{
							sql: `UPDATE runs
							      SET status = 'aborted',
							          error = ?,
							          finished_at = COALESCE(finished_at, ?),
							          restart_claim_pid = NULL,
							          restart_claimed_at = NULL,
							          restart_claim_token = NULL
							      WHERE matrix_id = ?
							        AND status IN ('running', 'evaluating')`,
							args: [reason, finishedAt, job.matrixId],
						},
					],
					"write",
				);
			}

			if (job.runId) {
				await this.opts.client.batch(
					[
						{
							sql: `UPDATE runs
							      SET status = 'aborted',
							          error = ?,
							          finished_at = COALESCE(finished_at, ?),
							          restart_claim_pid = NULL,
							          restart_claimed_at = NULL,
							          restart_claim_token = NULL
							      WHERE run_id = ?
							        AND status IN ('running', 'evaluating')`,
							args: [reason, finishedAt, job.runId],
						},
						{
							sql: `UPDATE attempts
							      SET status = 'error', error = ?
							      WHERE run_id = ? AND status = 'running'`,
							args: [reason, job.runId],
						},
						{
							sql: `UPDATE steps
							      SET status = 'error', error = ?, finished_at = COALESCE(finished_at, ?)
							      WHERE run_id = ? AND status = 'running'`,
							args: [reason, finishedAt, job.runId],
						},
					],
					"write",
				);
			}
		} catch {
			// Best-effort target settlement on minimal DBs without run/pipeline tables
		}
	}

	private async settleOrphanedTargets(
		job: OrchestratorJobRecord,
		terminalStatus: "error" | "aborted",
		reason: string,
	): Promise<void> {
		const finishedAt = new Date().toISOString();
		const orphanReason = reason.startsWith("orphaned:")
			? reason
			: `orphaned: ${reason}`;

		try {
			if (job.pipelineRunId) {
				const inspection = await inspectPipelineRunningLeases(
					this.opts.client,
					job.pipelineRunId,
					undefined,
					{ unclaimedGraceMs: 0 },
				);
				const candidates = [
					...new Set([...inspection.orphanedRunIds, ...inspection.liveRunIds]),
				];
				if (candidates.length > 0) {
					await finalizeOrphanedPipelineItemRuns(
						this.opts.client,
						job.pipelineRunId,
						candidates,
						orphanReason,
						{ unclaimedGraceMs: 0 },
					);
				}
				await this.opts.client.execute({
					sql: `UPDATE pipeline_runs
					      SET status = ?,
					          error = COALESCE(error, ?),
					          finished_at = COALESCE(finished_at, ?)
					      WHERE pipeline_run_id = ?
					        AND status IN ('running', 'waiting_batch')`,
					args: [terminalStatus, reason, finishedAt, job.pipelineRunId],
				});
			}

			if (job.matrixId) {
				await this.opts.client.batch(
					[
						{
							sql: `UPDATE attempts
							      SET status = 'error', error = ?
							      WHERE status = 'running'
							        AND run_id IN (SELECT run_id FROM runs WHERE matrix_id = ?)`,
							args: [orphanReason, job.matrixId],
						},
						{
							sql: `UPDATE steps
							      SET status = 'error', error = ?, finished_at = COALESCE(finished_at, ?)
							      WHERE status = 'running'
							        AND run_id IN (SELECT run_id FROM runs WHERE matrix_id = ?)`,
							args: [orphanReason, finishedAt, job.matrixId],
						},
						{
							sql: `UPDATE runs
							      SET status = ?,
							          error = ?,
							          finished_at = COALESCE(finished_at, ?),
							          restart_claim_pid = NULL,
							          restart_claimed_at = NULL,
							          restart_claim_token = NULL
							      WHERE matrix_id = ?
							        AND status IN ('running', 'evaluating')`,
							args: [terminalStatus, orphanReason, finishedAt, job.matrixId],
						},
					],
					"write",
				);
			}

			if (job.runId) {
				await this.opts.client.batch(
					[
						{
							sql: `UPDATE runs
							      SET status = ?,
							          error = ?,
							          finished_at = COALESCE(finished_at, ?),
							          restart_claim_pid = NULL,
							          restart_claimed_at = NULL,
							          restart_claim_token = NULL
							      WHERE run_id = ?
							        AND status IN ('running', 'evaluating')`,
							args: [terminalStatus, reason, finishedAt, job.runId],
						},
						{
							sql: `UPDATE attempts
							      SET status = 'error', error = ?
							      WHERE run_id = ? AND status = 'running'`,
							args: [reason, job.runId],
						},
						{
							sql: `UPDATE steps
							      SET status = 'error', error = ?, finished_at = ?
							      WHERE run_id = ? AND status = 'running'`,
							args: [reason, finishedAt, job.runId],
						},
						{
							sql: `INSERT INTO run_events (run_id, type, payload_json)
							      SELECT ?, 'run_orphaned_finalized', ?
							      WHERE EXISTS (SELECT 1 FROM runs WHERE run_id = ?)`,
							args: [
								job.runId,
								JSON.stringify({
									schemaVersion: 1,
									orphaned: true,
									autoRecovered: false,
									reason,
									terminalStatus,
								}),
								job.runId,
							],
						},
					],
					"write",
				);
			}
		} catch {
			// Minimal DB without run/pipeline tables
		}
	}

	/**
	 * Unconditionally settles any `waiting_batch` or `waiting_children` jobs whose
	 * target `pipeline_run` or child jobs have already reached a terminal state.
	 * Never gated behind `hasPendingBatchSyncWork`.
	 */
	private async settleCompletedWaitingJobs(
		activeJobs: readonly OrchestratorJobRecord[],
	): Promise<void> {
		for (const job of activeJobs) {
			if (job.desiredState === "cancelled") continue;

			if (job.phase === "waiting_batch" && job.pipelineRunId) {
				try {
					const pr = await this.opts.client.execute({
						sql: "SELECT status, error FROM pipeline_runs WHERE pipeline_run_id = ? LIMIT 1",
						args: [job.pipelineRunId],
					});
					const status = String(pr.rows[0]?.status ?? "");
					if (status === "done" || status === "suspended") {
						const settled = await this.opts.jobStore.markJobTerminal(
							job.jobId,
							"succeeded",
							{ observedGeneration: job.specGeneration },
						);
						this.opts.llmBroker.clearJobState(job.jobId);
						this.opts.eventLog?.info(
							"batch",
							"campaign_settled",
							`Settled waiting_batch job ${job.jobId.slice(0, 8)} -> succeeded (pipeline status=${status})`,
							{
								jobId: job.jobId,
								pipelineRunId: job.pipelineRunId,
								details: { pipelineStatus: status },
							},
						);
						this.emitEvent("settled", settled);
					} else if (status === "error" || status === "aborted") {
						const errText = pr.rows[0]?.error
							? String(pr.rows[0].error)
							: status;
						const settled = await this.opts.jobStore.markJobTerminal(
							job.jobId,
							"failed",
							{
								error: errText,
								observedGeneration: job.specGeneration,
							},
						);
						this.opts.llmBroker.clearJobState(job.jobId);
						this.opts.eventLog?.warn(
							"batch",
							"campaign_failed",
							`Settled waiting_batch job ${job.jobId.slice(0, 8)} -> failed (${errText})`,
							{
								jobId: job.jobId,
								pipelineRunId: job.pipelineRunId,
								details: { pipelineStatus: status, error: errText },
							},
						);
						this.emitEvent("settled", settled);
					}
				} catch {
					// Minimal DB without pipeline_runs
				}
			}

			if (job.phase === "waiting_children") {
				const children = await this.opts.jobStore.listJobRecords({
					parentJobId: job.jobId,
				});
				if (
					children.length > 0 &&
					children.every((c) => TERMINAL_JOB_PHASES.has(c.phase))
				) {
					const firstFailed = children.find((c) => c.phase === "failed");
					const allCancelled = children.every((c) => c.phase === "cancelled");
					const targetPhase = firstFailed
						? "failed"
						: allCancelled
							? "cancelled"
							: "succeeded";
					const settled = await this.opts.jobStore.markJobTerminal(
						job.jobId,
						targetPhase,
						{
							error: firstFailed?.error ?? null,
							observedGeneration: job.specGeneration,
						},
					);
					this.opts.llmBroker.clearJobState(job.jobId);
					this.emitEvent("settled", settled, firstFailed?.error ?? undefined);
				}
			}
		}
	}

	private scheduleNextTick(hasActiveWork: boolean): void {
		if (!this.running) return;
		if (this.tickTimer) {
			clearTimeout(this.tickTimer);
			this.tickTimer = undefined;
		}
		const delay = hasActiveWork
			? (this.opts.activeTickMs ?? 1_000)
			: (this.opts.idleTickMs ?? 5_000);
		this.tickTimer = setTimeout(() => {
			this.tickTimer = undefined;
			this.wake();
		}, delay);
		this.tickTimer.unref?.();
	}

	private async runPass(): Promise<void> {
		if (!this.running || this.reconciling) return;
		this.reconciling = true;
		let hasActiveWork = false;
		try {
			do {
				this.wakePending = false;
				hasActiveWork = await this.reconcileOnce();
			} while (this.wakePending && this.running);
		} catch {
			// Reconcile ticks are resilient; next level tick retries cleanly
		} finally {
			this.reconciling = false;
			this.scheduleNextTick(hasActiveWork);
		}
	}

	private async reconcileOnce(): Promise<boolean> {
		const nowMs = Date.now();
		const nowMono = performance.now();

		// 0. Monotonic OS sleep / wall-clock jump guard
		const drift = this.clockGuard.sample(nowMs, nowMono);
		if (drift.jumped) {
			this.opts.onActivity?.();
			await this.opts.lease.heartbeatNow(nowMs);
			this.opts.eventLog?.warn(
				"reconciler",
				"clock_jump_detected",
				`Detected OS sleep / wall-clock jump (drift=${Math.round(drift.driftMs)}ms, wallDelta=${Math.round(drift.wallDeltaMs)}ms, monoDelta=${Math.round(drift.monoDeltaMs)}ms); entering ${Math.round(drift.graceRemainingMs / 1_000)}s post-wake grace window`,
				{
					details: {
						driftMs: Math.round(drift.driftMs),
						wallDeltaMs: Math.round(drift.wallDeltaMs),
						monoDeltaMs: Math.round(drift.monoDeltaMs),
						graceRemainingMs: Math.round(drift.graceRemainingMs),
					},
				},
			);
		}
		const inWakeGrace = drift.inWakeGrace;

		// 1. Rolling definitions stamp -> code_generation += 1 (never kills live pods)
		const fsInterval = this.opts.definitionsCheckIntervalMs ?? 2_500;
		if (nowMono - this.lastFsCheckMono >= fsInterval) {
			this.lastFsCheckMono = nowMono;
			const stamp = await computeDefinitionsFsStamp(
				this.opts.workspaceRoot,
				this.opts.probesDir,
			);
			const prevStamp = this.opts.lease.getDefinitionsStamp();
			if (prevStamp === null) {
				const nextGen = await this.opts.lease.bumpCodeGeneration(stamp);
				this.opts.eventLog?.debug(
					"definitions",
					"stamp_initialized",
					`Initialized probe/pipeline definitions stamp (generation v${nextGen})`,
					{ details: { codeGeneration: nextGen, stamp } },
				);
			} else if (prevStamp !== stamp) {
				const nextGen = await this.opts.lease.bumpCodeGeneration(stamp);
				this.opts.eventLog?.info(
					"definitions",
					"code_generation_bumped",
					`Detected probe/pipeline change on disk -> bumped codeGeneration to v${nextGen} (live workers unaffected)`,
					{ details: { codeGeneration: nextGen, prevStamp, nextStamp: stamp } },
				);
			}
		}

		// 1b. Sweep stale LlmBroker leases & observe route state transitions
		this.opts.llmBroker.sweepExpiredLeases?.();
		const liveRoutes = this.opts.llmBroker.liveStats();
		const totalQueuedBrokerRequests = liveRoutes.reduce(
			(sum, r) => sum + r.queued,
			0,
		);
		for (const route of liveRoutes) {
			const prev = this.prevRouteStates.get(route.key);
			if (prev !== undefined && prev !== route.state) {
				const level = route.state === "active" ? "info" : "warn";
				this.opts.eventLog?.log({
					level,
					component: "llm_broker",
					action: "route_state_changed",
					message: `LLM route "${route.key}" transitioned ${prev} -> ${route.state} (inFlight=${route.inFlight}/${route.capacity}, queued=${route.queued})`,
					details: {
						routeKey: route.key,
						prevState: prev,
						nextState: route.state,
						inFlight: route.inFlight,
						capacity: route.capacity,
						maxCapacity: route.maxCapacity,
						queued: route.queued,
						cooldownRemainingMs: route.cooldownRemainingMs,
					},
				});
			}
			this.prevRouteStates.set(route.key, route.state);
		}

		// 2. Reconcile active jobs against desired_state (`spec_generation`) & live pods
		const activeJobs = await this.opts.jobStore.listJobRecords({
			activeOnly: true,
		});
		for (const job of activeJobs) {
			this.cacheJobMeta(job);
		}

		// 2a. Unconditionally settle finished `waiting_batch` / `waiting_children` jobs on every tick
		await this.settleCompletedWaitingJobs(activeJobs);

		const refreshedActiveJobs = await this.opts.jobStore.listJobRecords({
			activeOnly: true,
		});
		const heartbeatTimeoutMs =
			this.opts.workerHeartbeatTimeoutMs ?? DEFAULT_WORKER_HEARTBEAT_TIMEOUT_MS;
		const stallTimeoutMs =
			this.opts.workerStallTimeoutMs ?? DEFAULT_WORKER_STALL_TIMEOUT_MS;

		for (const job of refreshedActiveJobs) {
			this.cacheJobMeta(job);

			if (job.desiredState === "cancelled") {
				this.opts.llmBroker.cancelJobWaiters(job.jobId);
				this.stoppingJobs.add(job.jobId);
				try {
					if (this.opts.workerHost.isAlive(job.jobId)) {
						await this.opts.workerHost.stopWorker(
							job.jobId,
							"cancelled",
							DEFAULT_STOP_GRACE_MS,
						);
					}
					if (job.workerId) {
						this.opts.llmBroker.reclaimWorkerLeases(job.workerId);
					}
					await this.settleCancelledTargets(job, "cancelled by operator");
					const settled = await this.opts.jobStore.markJobTerminal(
						job.jobId,
						"cancelled",
						{
							observedGeneration: job.specGeneration,
							error: "cancelled by operator",
						},
					);
					this.opts.llmBroker.clearJobState(job.jobId);
					this.opts.eventLog?.warn(
						"reconciler",
						"job_cancelled",
						`Cancelled job ${job.jobId.slice(0, 8)} (${job.kind} ${job.targetId}) by operator request`,
						{
							jobId: job.jobId,
							runId: job.runId,
							pipelineRunId: job.pipelineRunId,
							workerPid: job.workerPid,
						},
					);
					this.emitEvent("settled", settled);
				} finally {
					this.stoppingJobs.delete(job.jobId);
				}
				continue;
			}

			if (job.desiredState === "paused") {
				this.opts.llmBroker.pauseJob(job.jobId);
				if (this.opts.workerHost.isAlive(job.jobId)) {
					this.opts.workerHost.sendToWorker(job.jobId, {
						type: "pause",
						jobId: job.jobId,
						specGeneration: job.specGeneration,
					});
				}

				if (job.phase === "waiting_batch") {
					if (job.observedGeneration < job.specGeneration) {
						await this.opts.jobStore.acknowledgeObservedGeneration(
							job.jobId,
							job.specGeneration,
						);
						const updated = await this.opts.jobStore.getJob(job.jobId);
						this.opts.eventLog?.info(
							"reconciler",
							"waiting_batch_paused",
							`Paused waiting_batch campaign job ${job.jobId.slice(0, 8)} (batch hydration suspended until resumed)`,
							{
								jobId: job.jobId,
								pipelineRunId: job.pipelineRunId,
							},
						);
						this.emitEvent("job_update", updated);
					}
					continue;
				}

				if (
					job.phase !== "paused" ||
					job.observedGeneration < job.specGeneration
				) {
					const paused = await this.opts.jobStore.setPhase(
						job.jobId,
						"paused",
						{ observedGeneration: job.specGeneration },
					);
					this.opts.eventLog?.info(
						"reconciler",
						"job_paused",
						`Paused job ${job.jobId.slice(0, 8)} (${job.targetId})`,
						{
							jobId: job.jobId,
							runId: job.runId,
							pipelineRunId: job.pipelineRunId,
							workerPid: job.workerPid,
						},
					);
					this.emitEvent("job_update", paused);
				}
				continue;
			}

			if (job.desiredState === "running" && job.phase === "paused") {
				this.opts.llmBroker.unpauseJob(job.jobId);
				const podAlive = this.opts.workerHost.isAlive(job.jobId);
				if (podAlive) {
					this.opts.workerHost.sendToWorker(job.jobId, {
						type: "unpause",
						jobId: job.jobId,
						specGeneration: job.specGeneration,
					});
				}
				const nextPhase = podAlive ? "running" : "pending";
				const resumed = await this.opts.jobStore.setPhase(
					job.jobId,
					nextPhase,
					{ observedGeneration: job.specGeneration },
				);
				this.opts.eventLog?.info(
					"reconciler",
					"job_resumed",
					`Resumed paused job ${job.jobId.slice(0, 8)} -> ${nextPhase}`,
					{
						jobId: job.jobId,
						runId: job.runId,
						pipelineRunId: job.pipelineRunId,
						workerPid: job.workerPid,
					},
				);
				this.emitEvent("job_update", resumed);
				continue;
			}

			if (
				job.desiredState === "running" &&
				job.observedGeneration < job.specGeneration
			) {
				this.opts.llmBroker.unpauseJob(job.jobId);
				if (this.opts.workerHost.isAlive(job.jobId)) {
					this.opts.workerHost.sendToWorker(job.jobId, {
						type: "unpause",
						jobId: job.jobId,
						specGeneration: job.specGeneration,
					});
				}
				await this.opts.jobStore.acknowledgeObservedGeneration(
					job.jobId,
					job.specGeneration,
				);
			}

			if (job.phase === "running" || job.phase === "spawning") {
				await this.opts.jobStore.resetCrashCountAfterHealthyWindow(
					job.jobId,
					nowMs,
					this.opts.healthyCrashResetMs ?? HEALTHY_CRASH_RESET_WINDOW_MS,
				);

				const podAliveInHost = this.opts.workerHost.isAlive(job.jobId);
				const pidAliveOnOs =
					job.workerPid != null ? isProcessAlive(job.workerPid) : false;
				const lastBeatMs = job.heartbeatAt
					? Date.parse(job.heartbeatAt)
					: job.spawnedAt
						? Date.parse(job.spawnedAt)
						: job.startedAt
							? Date.parse(job.startedAt)
							: nowMs;
				const beatTimedOut =
					!inWakeGrace &&
					Number.isFinite(lastBeatMs) &&
					nowMs - lastBeatMs > heartbeatTimeoutMs;

				// True step-progress stall detection (awake time without `last_progress_at` advancing)
				const progressRefIso =
					job.lastProgressAt ?? job.spawnedAt ?? job.startedAt ?? job.createdAt;
				const progressRefMs = Date.parse(progressRefIso);
				const sleepDriftSinceSpawn = Math.max(
					0,
					this.clockGuard.getTotalForwardDriftMs() -
						(this.sleepDriftBaselineByJob.get(job.jobId) ?? 0),
				);
				const awakeWithoutProgressMs = Number.isFinite(progressRefMs)
					? Math.max(0, nowMs - progressRefMs - sleepDriftSinceSpawn)
					: 0;
				const progressStalled =
					!inWakeGrace &&
					job.phase === "running" &&
					job.desiredState === "running" &&
					totalQueuedBrokerRequests === 0 &&
					awakeWithoutProgressMs > stallTimeoutMs;

				if (
					(!podAliveInHost && !pidAliveOnOs) ||
					beatTimedOut ||
					progressStalled
				) {
					const killReason = progressStalled
						? "worker_progress_stalled"
						: "heartbeat_timeout";
					if (progressStalled) {
						this.opts.eventLog?.error(
							"reconciler",
							"worker_progress_stalled",
							`Fencing stalled Worker Pod (pid ${job.workerPid ?? 0}) for job ${job.jobId.slice(0, 8)} after ${Math.round(awakeWithoutProgressMs / 60_000)}m awake without step/attempt progress`,
							{
								jobId: job.jobId,
								runId: job.runId,
								pipelineRunId: job.pipelineRunId,
								workerPid: job.workerPid,
								details: {
									awakeWithoutProgressMs,
									stallTimeoutMs,
								},
							},
						);
					}
					if (podAliveInHost && (beatTimedOut || progressStalled)) {
						this.stoppingJobs.add(job.jobId);
						try {
							await this.opts.workerHost.stopWorker(
								job.jobId,
								killReason,
								DEFAULT_STOP_GRACE_MS,
							);
						} finally {
							this.stoppingJobs.delete(job.jobId);
						}
					}
					await this.handleWorkerExit({
						jobId: job.jobId,
						workerId: job.workerId ?? "orphaned",
						attemptSeq: job.attemptSeq > 0 ? job.attemptSeq : undefined,
						pid: job.workerPid ?? 0,
						code: null,
						signal: beatTimedOut || progressStalled ? "SIGKILL" : null,
					});
				}
			}
		}

		// 2b. Reconcile orphaned `runs` leases & schedule checkpoint_retry recovery (suppressed during post-wake grace!)
		const orphanInterval = this.opts.orphanSweepIntervalMs ?? 5_000;
		if (!inWakeGrace && nowMono - this.lastOrphanSweepMono >= orphanInterval) {
			this.lastOrphanSweepMono = nowMono;
			await this.reconcileOrphanedRuns(nowMs, refreshedActiveJobs);
		}

		// 3. Claim & spawn pending / backoff-expired jobs (`lock_key` mutex & priority ordered)
		const maxWorkers = this.opts.maxConcurrentWorkers ?? 8;
		const freeSlots = Math.max(
			0,
			maxWorkers - this.opts.workerHost.activeCount(),
		);
		if (freeSlots > 0) {
			const claimed = await this.opts.jobStore.claimPendingJobs(
				freeSlots,
				this.opts.lease.epoch,
				nowMs,
			);
			for (const job of claimed) {
				if (!this.running) break;
				const codeGen = this.opts.lease.getCodeGeneration();
				const nextAttemptSeq = job.attemptSeq + 1;
				this.sleepDriftBaselineByJob.set(
					job.jobId,
					this.clockGuard.getTotalForwardDriftMs(),
				);
				const pod = this.opts.workerHost.spawnWorker({
					jobId: job.jobId,
					attemptSeq: nextAttemptSeq,
					codeGeneration: codeGen,
					controllerEndpointWire: this.opts.getControllerEndpointWire(),
					authToken: this.opts.authToken,
					dbUrl: this.opts.dbUrl,
					workspaceRoot: this.opts.workspaceRoot,
					probesDir:
						"probesDir" in job.spec && job.spec.probesDir
							? job.spec.probesDir
							: this.opts.probesDir,
				});
				const spawned = await this.opts.jobStore.recordWorkerSpawn(job.jobId, {
					workerId: pod.workerId,
					workerPid: pod.pid,
					workerGeneration: codeGen,
					leaseEpoch: this.opts.lease.epoch,
					attemptSeq: nextAttemptSeq,
				});
				if (spawned) {
					this.cacheJobMeta(spawned);
					if (spawned.desiredState === "paused") {
						this.opts.llmBroker.pauseJob(spawned.jobId);
						this.opts.workerHost.sendToWorker(spawned.jobId, {
							type: "pause",
							jobId: spawned.jobId,
							specGeneration: spawned.specGeneration,
						});
						const pausedAfterSpawn = await this.opts.jobStore.setPhase(
							spawned.jobId,
							"paused",
							{ observedGeneration: spawned.specGeneration },
						);
						this.emitEvent("job_update", pausedAfterSpawn);
						continue;
					}
					if (spawned.desiredState === "cancelled") {
						this.wakePending = true;
					} else {
						await this.opts.jobStore.acknowledgeObservedGeneration(
							spawned.jobId,
							spawned.specGeneration,
						);
					}
				}
				this.opts.eventLog?.info(
					"worker",
					"spawned",
					`Spawned Worker Pod ${pod.workerId} (pid ${pod.pid}, attempt #${nextAttemptSeq}, gen v${codeGen}) for ${job.kind} "${job.targetId}"${job.crashCount > 0 ? ` [recovery crashCount=${job.crashCount}]` : ""}`,
					{
						jobId: job.jobId,
						runId: job.runId,
						pipelineRunId: job.pipelineRunId,
						workerPid: pod.pid,
						details: {
							workerId: pod.workerId,
							attemptSeq: nextAttemptSeq,
							kind: job.kind,
							targetId: job.targetId,
							codeGeneration: codeGen,
							crashCount: job.crashCount,
						},
					},
				);
				this.emitEvent("job_update", spawned);
			}
		}

		// 4. Central waiting_batch poller -> spawns isolated `batch_sync` Worker Pod (zero in-process ProbeRuntime!)
		const batchInterval = this.opts.batchPollIntervalMs ?? 15_000;
		if (
			!this.batchSyncInFlight &&
			nowMono - this.lastBatchCheckMono >= batchInterval
		) {
			this.lastBatchCheckMono = nowMono;
			void this.pollCentralBatchesIfNeeded();
		}

		// 5. Level-triggered Watchdog invariant evaluation (`10s` cadence)
		const watchdogInterval =
			this.opts.watchdogIntervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS;
		if (nowMono - this.lastWatchdogMono >= watchdogInterval) {
			this.lastWatchdogMono = nowMono;
			await this.evaluateWatchdog(nowMs).catch(() => {});
		}

		// 6. Periodic passive WAL checkpoint (`60s` cadence) so `platform.db-wal` never balloons to ~1 GB
		if (nowMono - this.lastWalCheckpointMono >= 60_000) {
			this.lastWalCheckpointMono = nowMono;
			const walMode =
				this.opts.workerHost.activeCount() === 0 && !this.batchSyncInFlight
					? "RESTART"
					: "PASSIVE";
			await this.opts.client
				.execute(`PRAGMA wal_checkpoint(${walMode})`)
				.catch(() => {});
		}

		const remainingActive = await this.opts.jobStore.listJobRecords({
			activeOnly: true,
		});
		const activeImmediate = remainingActive.some(
			(j) =>
				j.phase === "pending" ||
				j.phase === "spawning" ||
				j.phase === "running" ||
				j.phase === "crash_loop_backoff" ||
				j.phase === "network_wait",
		);
		if (activeImmediate || this.hasWaitingBatchWork) {
			this.opts.onActivity?.();
			const periodicMs = this.opts.periodicLogIntervalMs ?? 30_000;
			if (nowMono - this.lastPeriodicLogMono >= periodicMs) {
				this.lastPeriodicLogMono = nowMono;
				this.opts.eventLog?.debug(
					"reconciler",
					"periodic_check",
					`Health check: ${remainingActive.length} active job(s), ${this.opts.workerHost.activeCount()} live worker pod(s), pendingBatchWork=${String(this.hasWaitingBatchWork)}, ${liveRoutes.length} LLM route(s)`,
					{
						details: {
							activeJobs: remainingActive.length,
							activeWorkers: this.opts.workerHost.activeCount(),
							pendingBatchWork: this.hasWaitingBatchWork,
							llmRoutes: liveRoutes.length,
							codeGeneration: this.opts.lease.getCodeGeneration(),
						},
					},
				);
			}
		} else if (
			remainingActive.length === 0 &&
			this.opts.workerHost.activeCount() === 0 &&
			!this.batchSyncInFlight &&
			!this.storageGcInFlight
		) {
			const gcEnabled =
				this.opts.storageGcEnabled ??
				this.opts.config?.retention?.gc?.enabled ??
				true;
			const gcIntervalMs =
				this.opts.storageGcIntervalMs ??
				this.opts.config?.retention?.gc?.intervalMs ??
				DEFAULT_STORAGE_GC_INTERVAL_MS;
			if (gcEnabled && nowMono - this.lastStorageGcMono >= gcIntervalMs) {
				await this.runIdleStorageGc({ nowMs }).catch(() => {});
			}
		}
		return activeImmediate;
	}

	async runDiagnosticCheck(): Promise<ControllerReconcileCheckResult> {
		if (!this.reconciling && this.running) {
			this.reconciling = true;
			try {
				await this.reconcileOnce();
			} finally {
				this.reconciling = false;
			}
		}

		const nowMs = Date.now();
		const checkedAt = new Date(nowMs).toISOString();
		const activeJobs = await this.opts.jobStore.listJobRecords({
			activeOnly: true,
		});
		const config =
			this.opts.config ??
			(await loadAqvenConfig(this.opts.probesDir).catch(() => undefined));
		const pendingBatchWork = await hasPendingBatchSyncWork(
			this.opts.client,
			config?.batch,
		).catch(() => false);
		this.hasWaitingBatchWork = pendingBatchWork;

		let activeRunsCount = 0;
		let orphanedRunsCount = 0;
		const activeJobRunIds = new Set(
			activeJobs.map((j) => j.runId).filter(Boolean),
		);
		const activeJobPipeIds = new Set(
			activeJobs.map((j) => j.pipelineRunId).filter(Boolean),
		);
		try {
			const runsRes = await this.opts.client.execute(
				`SELECT r.run_id, r.pipeline_run_id, r.restart_claim_pid,
				        r.restart_claimed_at, r.restart_claim_token, r.started_at,
				        ${latestStepActivitySql("r")} AS last_activity_at
				 FROM runs r
				 WHERE r.status IN ('running', 'evaluating')`,
			);
			activeRunsCount = runsRes.rows.length;
			for (const row of runsRes.rows) {
				const runId = String(row.run_id ?? "");
				const pipeId =
					row.pipeline_run_id != null ? String(row.pipeline_run_id) : null;
				const hasControllerJob =
					activeJobRunIds.has(runId) ||
					(pipeId !== null && activeJobPipeIds.has(pipeId));
				const hasLiveLease = isRunExecutionLeaseAlive(row as RunLeaseRow, {
					nowMs,
				});
				if (!hasControllerJob || !hasLiveLease) {
					if (!hasLiveLease) {
						orphanedRunsCount += 1;
					}
				}
			}
		} catch {
			// Minimal test DBs without runs table
		}

		const watchdog = await this.evaluateWatchdog(nowMs);
		const liveRoutes = this.opts.llmBroker.liveStats();
		const activeWorkersAlive = this.opts.workerHost.activeCount();
		const codeGeneration = this.opts.lease.getCodeGeneration();
		const level =
			watchdog.healthState === "critical"
				? "error"
				: orphanedRunsCount > 0 || watchdog.healthState === "degraded"
					? "warn"
					: "info";
		const message = `Diagnostic check complete (${watchdog.healthState}): ${activeJobs.length} active job(s), ${activeWorkersAlive} worker pod(s), ${activeRunsCount} running run(s) (${orphanedRunsCount} unowned), pendingBatchWork=${String(pendingBatchWork)}, ${watchdog.alerts.length} alert(s)`;

		const eventId =
			(await this.opts.eventLog?.record({
				level,
				component: "reconciler",
				action: "diagnostic_check",
				message,
				createdAt: checkedAt,
				details: {
					healthState: watchdog.healthState,
					alertsCount: watchdog.alerts.length,
					activeJobsChecked: activeJobs.length,
					activeWorkersAlive,
					activeRunsCount,
					orphanedRunsCount,
					pendingBatchWork,
					llmRoutesCount: liveRoutes.length,
					codeGeneration,
					jobs: activeJobs.map((j) => ({
						jobId: j.jobId,
						kind: j.kind,
						targetId: j.targetId,
						phase: j.phase,
						workerPid: j.workerPid,
						crashCount: j.crashCount,
					})),
				},
			})) ?? null;

		return {
			ok: watchdog.ok,
			healthState: watchdog.healthState,
			checkedAt,
			controllerId: this.opts.lease.controllerId,
			epoch: this.opts.lease.epoch,
			pid: this.opts.lease.pid,
			codeGeneration,
			activeJobsChecked: activeJobs.length,
			activeWorkersAlive,
			pendingBatchWork,
			activeRunsCount,
			orphanedRunsCount,
			llmRoutesCount: liveRoutes.length,
			eventId,
			alerts: watchdog.alerts,
		};
	}

	private async reconcileOrphanedRuns(
		nowMs: number,
		activeJobs: readonly OrchestratorJobRecord[],
	): Promise<void> {
		let runningRows: Array<Record<string, unknown>>;
		try {
			const res = await this.opts.client.execute(
				`SELECT r.run_id, r.pipeline_run_id, r.probe_id, r.status,
				        r.restart_claim_pid, r.restart_claimed_at, r.restart_claim_token, r.started_at,
				        ${latestStepActivitySql("r")} AS last_activity_at
				 FROM runs r
				 WHERE r.status IN ('running', 'evaluating')`,
			);
			runningRows = res.rows as Array<Record<string, unknown>>;
		} catch {
			// Minimal test DBs without runs table
			return;
		}

		const liveWorkerPids = new Set<number>();
		/** Pipeline runs currently owned by an alive Worker Pod PID — must NEVER be orphan-swept! */
		const activeWorkerJobPipeIds = new Set<string>();
		/** Pipeline runs with any scheduled/active job (`pending`, `spawning`, `running`, `paused`, `crash_loop_backoff`, `network_wait`). */
		const activeManagedJobPipeIds = new Set<string>();
		const activeWorkerJobRunIds = new Set<string>();

		for (const j of activeJobs) {
			const podAlive =
				j.workerPid != null &&
				j.workerPid > 0 &&
				(this.opts.workerHost.isAlive(j.jobId) || isProcessAlive(j.workerPid));
			if (podAlive && j.workerPid != null) {
				liveWorkerPids.add(j.workerPid);
				if (j.pipelineRunId) activeWorkerJobPipeIds.add(j.pipelineRunId);
				if (j.runId) activeWorkerJobRunIds.add(j.runId);
			}
			if (
				j.phase === "pending" ||
				j.phase === "spawning" ||
				j.phase === "running" ||
				j.phase === "paused" ||
				j.phase === "crash_loop_backoff" ||
				j.phase === "network_wait"
			) {
				if (j.pipelineRunId) activeManagedJobPipeIds.add(j.pipelineRunId);
				if (j.runId) activeWorkerJobRunIds.add(j.runId);
			}
		}

		const managedCampaignInfo = new Map<
			string,
			{
				desiredState: string;
				probesDir?: string;
				pipelinesDir?: string;
				failedRetryCount: number;
				countingConsecutiveFailures: boolean;
			}
		>();
		try {
			// Read `desiredState` strictly from the NEWEST `orchestrator_jobs` row
			// (`ORDER BY created_at DESC, rowid DESC`) — never overwrite with an older parent row!
			// Count only CONSECUTIVE trailing `failed` `checkpoint_retry` rows since the last
			// healthy/active run so multi-day campaigns never exhaust their recovery budget on
			// week-old historical failures.
			const jobRows = (
				await this.opts.client.execute(
					`SELECT pipeline_run_id, kind, desired_state, phase, error, spec_json
					 FROM orchestrator_jobs
					 WHERE pipeline_run_id IS NOT NULL
					 ORDER BY created_at DESC, rowid DESC`,
				)
			).rows;
			for (const jr of jobRows) {
				const pipeId = String(jr.pipeline_run_id ?? "");
				if (!pipeId) continue;
				let entry = managedCampaignInfo.get(pipeId);
				if (!entry) {
					entry = {
						desiredState: String(jr.desired_state ?? "running"),
						failedRetryCount: 0,
						countingConsecutiveFailures: true,
					};
					managedCampaignInfo.set(pipeId, entry);
				}
				const kind = String(jr.kind ?? "");
				const phase = String(jr.phase ?? "");
				const errText = jr.error != null ? String(jr.error) : "";
				if (entry.countingConsecutiveFailures && kind === "checkpoint_retry") {
					if (phase === "failed" && errText !== "aborted") {
						entry.failedRetryCount += 1;
					} else if (phase === "succeeded" || phase === "waiting_batch") {
						entry.countingConsecutiveFailures = false;
					}
				}
				if (!entry.probesDir && jr.spec_json) {
					try {
						const parsed = JSON.parse(String(jr.spec_json)) as {
							probesDir?: unknown;
							pipelinesDir?: unknown;
						};
						if (typeof parsed.probesDir === "string") {
							entry.probesDir = parsed.probesDir;
						}
						if (typeof parsed.pipelinesDir === "string") {
							entry.pipelinesDir = parsed.pipelinesDir;
						}
					} catch {
						// Ignore malformed spec_json
					}
				}
			}
		} catch {
			return;
		}

		const orphanedByPipeline = new Map<
			string,
			{ runIds: string[]; forceTakeover: boolean }
		>();
		const orphanedStandaloneRunIds: string[] = [];

		for (const row of runningRows) {
			const runId = String(row.run_id ?? "");
			if (!runId) continue;
			const pipeId =
				row.pipeline_run_id != null && String(row.pipeline_run_id).length > 0
					? String(row.pipeline_run_id)
					: null;
			const claimPid =
				row.restart_claim_pid != null ? Number(row.restart_claim_pid) : null;
			const leaseAlive = isRunExecutionLeaseAlive(row as RunLeaseRow, {
				nowMs,
			});

			const lastActIso = String(
				row.last_activity_at ?? row.restart_claimed_at ?? row.started_at ?? "",
			);
			const lastActMs = Date.parse(lastActIso);
			const isStaleNonWorkerInManagedCampaign =
				pipeId !== null &&
				managedCampaignInfo.has(pipeId) &&
				!activeManagedJobPipeIds.has(pipeId) &&
				(claimPid === null || !liveWorkerPids.has(claimPid)) &&
				(!Number.isFinite(lastActMs) || nowMs - lastActMs > 60_000);

			if (!leaseAlive || isStaleNonWorkerInManagedCampaign) {
				if (pipeId && !activeWorkerJobPipeIds.has(pipeId)) {
					const bucket = orphanedByPipeline.get(pipeId) ?? {
						runIds: [],
						forceTakeover: false,
					};
					bucket.runIds.push(runId);
					if (leaseAlive && isStaleNonWorkerInManagedCampaign) {
						bucket.forceTakeover = true;
					}
					orphanedByPipeline.set(pipeId, bucket);
				} else if (
					!pipeId &&
					!leaseAlive &&
					!activeWorkerJobRunIds.has(runId)
				) {
					orphanedStandaloneRunIds.push(runId);
				}
			}
		}

		for (const [pipeId, bucket] of orphanedByPipeline) {
			const finalized = await finalizeOrphanedPipelineItemRuns(
				this.opts.client,
				pipeId,
				bucket.runIds,
				"execution lease expired or worker process exited",
				{
					nowMs,
					forceLeaseTakeover: bucket.forceTakeover,
				},
			);
			if (finalized.length > 0) {
				this.opts.eventLog?.warn(
					"reconciler",
					"orphan_runs_settled",
					`Settled ${finalized.length} orphaned running item(s) on pipeline_run ${pipeId.slice(0, 8)} -> aborted`,
					{
						pipelineRunId: pipeId,
						details: {
							settledCount: finalized.length,
							runIds: finalized.slice(0, 20),
						},
					},
				);
			}
		}

		for (const runId of orphanedStandaloneRunIds) {
			try {
				await finalizeOrphanedRun(this.opts.client, runId, {
					reason: "execution lease expired or worker process exited",
					terminalStatus: "aborted",
					autoRecovered: true,
					nowMs,
				});
				this.opts.eventLog?.warn(
					"reconciler",
					"orphan_run_settled",
					`Settled orphaned standalone run ${runId.slice(0, 8)} -> aborted`,
					{ runId },
				);
			} catch {
				// Race with concurrent terminal transition
			}
		}

		// Auto-respawn `checkpoint_retry` Worker Pod ONLY when `desiredState === "running"`,
		// zero active worker jobs exist for `pipeId`, and items were genuinely orphaned (`orphaned:%`)!
		for (const [pipeId, info] of managedCampaignInfo) {
			if (info.desiredState !== "running") continue;
			if (activeManagedJobPipeIds.has(pipeId)) continue;
			if (info.failedRetryCount >= 5) continue;

			try {
				const abortedRes = await this.opts.client.execute({
					sql: `SELECT COUNT(*) AS cnt
					      FROM runs
					      WHERE pipeline_run_id = ?
					        AND status = 'aborted'
					        AND COALESCE(error, '') LIKE 'orphaned:%'`,
					args: [pipeId],
				});
				const abortedCount = Number(abortedRes.rows[0]?.cnt ?? 0);
				if (abortedCount <= 0) continue;

				const recoveryJob = await this.opts.jobStore.createJob({
					spec: {
						kind: "checkpoint_retry",
						targetType: "pipeline_retry",
						targetId: pipeId,
						forceDanger: true,
						...(info.probesDir ? { probesDir: info.probesDir } : {}),
						...(info.pipelinesDir ? { pipelinesDir: info.pipelinesDir } : {}),
					},
					pipelineRunId: pipeId,
				});
				activeManagedJobPipeIds.add(pipeId);
				this.opts.eventLog?.info(
					"reconciler",
					"orphan_pipeline_recovery_scheduled",
					`Auto-scheduled checkpoint_retry job ${recoveryJob.jobId.slice(0, 8)} for ${abortedCount} orphaned item(s) on pipeline_run ${pipeId.slice(0, 8)}`,
					{
						jobId: recoveryJob.jobId,
						pipelineRunId: pipeId,
						details: { abortedCount },
					},
				);
				this.emitEvent("job_update", recoveryJob);
			} catch {
				// Best-effort auto-recovery scheduling
			}
		}
	}

	/**
	 * Pure control-plane batch poller trigger: inspects SQLite for pending batch work,
	 * excludes campaigns whose `desired_state` is `'paused'` or `'cancelled'`, and
	 * spawns/coalesces an isolated `kind: "batch_sync"` Worker Pod via `JobStore`
	 * (never running `ProbeRuntime` inside the Controller Daemon V8 heap!).
	 */
	private async pollCentralBatchesIfNeeded(): Promise<void> {
		if (this.batchSyncInFlight || !this.running) return;
		this.batchSyncInFlight = true;
		try {
			const config =
				this.opts.config ?? (await loadAqvenConfig(this.opts.probesDir));
			const pending = await hasPendingBatchSyncWork(
				this.opts.client,
				config?.batch,
			);
			this.hasWaitingBatchWork = pending;
			if (!pending) return;

			const probesDir =
				this.opts.probesDir ?? path.join(this.opts.workspaceRoot, "probes");
			if (!existsSync(probesDir)) return;

			// Determine which waiting_batch campaigns are paused/cancelled vs eligible to hydrate
			const desiredByPipe = new Map<string, string>();
			const jobRows = (
				await this.opts.client.execute(
					`SELECT pipeline_run_id, desired_state
					 FROM orchestrator_jobs
					 WHERE pipeline_run_id IS NOT NULL
					   AND kind != 'batch_sync'
					 ORDER BY created_at DESC, rowid DESC`,
				)
			).rows;
			for (const row of jobRows) {
				const pipeId = String(row.pipeline_run_id ?? "");
				if (pipeId && !desiredByPipe.has(pipeId)) {
					desiredByPipe.set(pipeId, String(row.desired_state ?? "running"));
				}
			}

			const openList = OPEN_BATCH_JOB_STATUSES.map((s) => `'${s}'`).join(", ");
			const candidatePipeRows = (
				await this.opts.client.execute(
					`SELECT DISTINCT pipeline_run_id FROM (
					   SELECT pipeline_run_id FROM pipeline_runs
					   WHERE status IN ('waiting_batch', 'running')
					   UNION
					   SELECT pipeline_run_id FROM batch_jobs
					   WHERE status IN (${openList}) AND superseded_at IS NULL
					 )`,
				)
			).rows;

			const candidatePipeIds = candidatePipeRows
				.map((r) => String(r.pipeline_run_id ?? ""))
				.filter((id) => id.length > 0);
			const pausedOrCancelledIds = candidatePipeIds.filter((id) => {
				const desired = desiredByPipe.get(id);
				return desired === "paused" || desired === "cancelled";
			});
			const eligiblePipeIds = candidatePipeIds.filter((id) => {
				const desired = desiredByPipe.get(id);
				return desired !== "paused" && desired !== "cancelled";
			});

			if (candidatePipeIds.length > 0 && eligiblePipeIds.length === 0) {
				// All campaigns with pending batch work are currently paused/cancelled — do not hydrate!
				return;
			}

			this.opts.onActivity?.();
			if (pausedOrCancelledIds.length > 0) {
				// Some campaigns are paused while sibling campaigns are running: scope `batch_sync` per eligible campaign!
				for (const pipeId of eligiblePipeIds) {
					const created = await this.opts.jobStore.createJob({
						spec: {
							kind: "batch_sync",
							pipelineRunId: pipeId,
							resumeWaitingPipelines: true,
							probesDir,
						},
						pipelineRunId: pipeId,
					});
					this.emitEvent("job_update", created);
				}
			} else {
				// Zero paused campaigns: coalesce a single workspace-wide `batch_sync` Worker Pod
				const created = await this.opts.jobStore.createJob({
					spec: {
						kind: "batch_sync",
						resumeWaitingPipelines: true,
						probesDir,
					},
				});
				this.emitEvent("job_update", created);
			}
			this.wake();
		} catch (err) {
			this.opts.eventLog?.warn(
				"batch",
				"poll_error",
				`Central batch poll scheduling encountered transient error: ${err instanceof Error ? err.message : String(err)}`,
			);
		} finally {
			this.batchSyncInFlight = false;
		}
	}
}
