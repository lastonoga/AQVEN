/**
 * Level-Triggered Controller Reconciler (`Reconciler`).
 *
 * Combines edge-triggered `wake()` coalescing with a `1s` active / `5s` idle
 * level tick to reconcile `orchestrator_jobs` desired state against live
 * `WorkerHost` pods, detect crashes in `<50 ms`, execute `CrashLoopBackOff` &
 * transactional orphan settlement, advance central `waiting_batch` campaigns,
 * and perform rolling `code_generation` updates when probe/pipeline files change.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import type {
	ControllerReconcileCheckResult,
	OrchestratorJobSummary,
} from "@aqven/shared";
import type { Client } from "@libsql/client";
import { type AqvenConfig, loadAqvenConfig } from "../config";
import { createProbeRuntime } from "../execution";
import {
	discoverPipelines,
	resolvePipelinesDir,
	syncPipelineBatches,
} from "../pipeline";
import type {
	JobEventFrame,
	WorkerToControllerIpcMessage,
} from "../ports/controller-port";
import { hasPendingBatchSyncWork } from "../repositories/pipeline-repository";
import {
	finalizeOrphanedPipelineItemRuns,
	inspectPipelineRunningLeases,
	isProcessAlive,
} from "../repositories/run-repository";
import type { ControllerEventLogger } from "./event-log";
import {
	DEFAULT_BACKOFF_BASE_MS,
	DEFAULT_BACKOFF_CAP_MS,
	HEALTHY_CRASH_RESET_WINDOW_MS,
	type JobStore,
	type OrchestratorJobRecord,
	TERMINAL_JOB_PHASES,
} from "./job-store";
import type { ControllerLeaseHandle } from "./lease";
import type { LlmBroker } from "./llm-rpc";
import type { WorkerExitEvent, WorkerHost } from "./worker-host";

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
	activeTickMs?: number;
	idleTickMs?: number;
	workerHeartbeatTimeoutMs?: number;
	healthyCrashResetMs?: number;
	baseBackoffMs?: number;
	maxBackoffMs?: number;
	maxConcurrentWorkers?: number;
	batchPollIntervalMs?: number;
	definitionsCheckIntervalMs?: number;
	periodicLogIntervalMs?: number;
	eventLog?: ControllerEventLogger;
	onJobEvent?: (frame: JobEventFrame) => void;
	onActivity?: () => void;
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

export class Reconciler {
	private running = false;
	private reconciling = false;
	private wakePending = false;
	private tickTimer?: NodeJS.Timeout;
	private readonly backoffTimers = new Set<NodeJS.Timeout>();
	private lastFsCheckAt = 0;
	private lastBatchCheckAt = 0;
	private lastPeriodicLogAt = 0;
	private batchSyncInFlight = false;
	private hasWaitingBatchWork = false;
	private readonly stoppingJobs = new Set<string>();
	private readonly prevRouteStates = new Map<string, string>();

	constructor(private readonly opts: ReconcilerOptions) {}

	start(): void {
		if (this.running) return;
		this.running = true;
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
	}

	hasPendingBatchWork(): boolean {
		return this.hasWaitingBatchWork || this.batchSyncInFlight;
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

	private emitEvent(
		type: JobEventFrame["type"],
		job: OrchestratorJobSummary | null,
		message?: string,
	): void {
		if (!job) return;
		this.opts.onJobEvent?.({
			type,
			job,
			...(message !== undefined ? { message } : {}),
		});
	}

	async handleWorkerMessage(msg: WorkerToControllerIpcMessage): Promise<void> {
		this.opts.onActivity?.();
		if (msg.type === "heartbeat") {
			await this.opts.jobStore.recordWorkerHeartbeat(msg.jobId, msg.workerId, {
				progressMade: msg.progressMade,
				healthyResetWindowMs:
					this.opts.healthyCrashResetMs ?? HEALTHY_CRASH_RESET_WINDOW_MS,
			});
			return;
		}
		if (msg.type === "run_bound") {
			const updated = await this.opts.jobStore.bindRunIdentifiers(msg.jobId, {
				runId: msg.runId,
				pipelineRunId: msg.pipelineRunId,
				matrixId: msg.matrixId,
			});
			this.opts.eventLog?.info(
				"worker",
				"run_bound",
				`Worker ${msg.workerId} bound execution identifiers for job ${msg.jobId.slice(0, 8)}`,
				{
					jobId: msg.jobId,
					runId: msg.runId ?? updated?.runId ?? null,
					pipelineRunId: msg.pipelineRunId ?? updated?.pipelineRunId ?? null,
					workerPid: updated?.workerPid ?? null,
					details: {
						workerId: msg.workerId,
						matrixId: msg.matrixId ?? null,
					},
				},
			);
			this.emitEvent("job_update", updated);
			return;
		}
		if (msg.type === "completed") {
			this.opts.llmBroker.reclaimWorkerLeases(msg.workerId);
			if (
				msg.phase === "failed" &&
				typeof msg.error === "string" &&
				/SQLITE_BUSY|SQLITE_LOCKED|database is locked|ECONNRESET|ETIMEDOUT|UND_ERR_SOCKET/i.test(
					msg.error,
				)
			) {
				// Transient infra/DB error reported over IPC: defer to `handleWorkerExit`
				// (`CrashLoopBackOff`) instead of permanently marking the job terminal `"failed"`.
				this.opts.eventLog?.warn(
					"worker",
					"transient_error",
					`Job ${msg.jobId.slice(0, 8)} reported transient failure (${msg.error}); deferring to CrashLoopBackOff recovery`,
					{
						jobId: msg.jobId,
						details: { workerId: msg.workerId, error: msg.error },
					},
				);
				return;
			}
			const updated = await this.opts.jobStore.markJobTerminal(
				msg.jobId,
				msg.phase,
				{
					error: msg.error ?? null,
					statusJson: msg.result,
				},
			);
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
				runId: updated?.runId ?? null,
				pipelineRunId: updated?.pipelineRunId ?? null,
				workerPid: updated?.workerPid ?? null,
				details: {
					workerId: msg.workerId,
					phase: msg.phase,
					targetId: updated?.targetId ?? null,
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
		}
	}

	handleWorkerLog(
		jobId: string,
		workerId: string,
		stream: "stdout" | "stderr",
		line: string,
	): void {
		const trimmed = line.trim();
		void this.opts.jobStore
			.getJob(jobId)
			.then((job) => {
				if (job) {
					this.emitEvent("log", job, line);
					if (trimmed.length > 0) {
						this.opts.eventLog?.log({
							level: stream === "stderr" ? "warn" : "debug",
							component: "worker",
							action: stream === "stderr" ? "stderr" : "stdout",
							message: trimmed.slice(0, 500),
							jobId,
							runId: job.runId,
							pipelineRunId: job.pipelineRunId,
							workerPid: job.workerPid,
							details: { workerId, stream },
						});
					}
				}
			})
			.catch(() => {
				// Best-effort log attachment during heavy contention or shutdown
			});
	}

	async handleWorkerExit(event: WorkerExitEvent): Promise<void> {
		this.opts.llmBroker.reclaimWorkerLeases(event.workerId);
		if (this.stoppingJobs.has(event.jobId)) {
			return;
		}

		const job = await this.opts.jobStore.getJobWithSpec(event.jobId);
		if (!job) return;

		if (TERMINAL_JOB_PHASES.has(job.phase) || job.phase === "waiting_batch") {
			this.wake();
			return;
		}

		if (job.desiredState === "cancelled") {
			await this.settleOrphanedTargets(job, "aborted", "cancelled by operator");
			const cancelled = await this.opts.jobStore.markJobTerminal(
				job.jobId,
				"cancelled",
				{
					exitCode: event.code,
					exitSignal: event.signal,
				},
			);
			this.emitEvent("settled", cancelled);
			this.wake();
			return;
		}

		const reason = event.signal
			? `worker pod (pid ${event.pid}) terminated by signal ${event.signal}`
			: `worker pod (pid ${event.pid}) exited unexpectedly with code ${String(event.code ?? 1)}`;

		const backoff = await this.opts.jobStore.transitionToCrashBackoff(
			job.jobId,
			{
				exitCode: event.code,
				exitSignal: event.signal,
				reason,
				baseBackoffMs: this.opts.baseBackoffMs ?? DEFAULT_BACKOFF_BASE_MS,
				maxBackoffMs: this.opts.maxBackoffMs ?? DEFAULT_BACKOFF_CAP_MS,
			},
		);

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
			if (this.running) {
				const retryTimer = setTimeout(() => {
					this.backoffTimers.delete(retryTimer);
					this.wake();
				}, backoff.backoffMs + 5);
				retryTimer.unref?.();
				this.backoffTimers.add(retryTimer);
			}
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
				error: terminalReason,
				exitCode: event.code,
				exitSignal: event.signal,
			},
		);
		this.emitEvent("settled", failed, terminalReason);
		this.wake();
	}

	private async settleOrphanedTargets(
		job: OrchestratorJobRecord,
		terminalStatus: "error" | "aborted",
		reason: string,
	): Promise<void> {
		const finishedAt = new Date().toISOString();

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
					reason,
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
		const fsInterval = this.opts.definitionsCheckIntervalMs ?? 2_500;

		// 1. Rolling definitions stamp -> code_generation += 1 (never kills live pods)
		if (nowMs - this.lastFsCheckAt >= fsInterval) {
			this.lastFsCheckAt = nowMs;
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

		// 1b. Observe Central LLM Broker route state transitions (active <-> cooling_down / circuit_open)
		const liveRoutes = this.opts.llmBroker.liveStats();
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

		// 2. Reconcile active jobs against desired_state & live pods
		const activeJobs = await this.opts.jobStore.listJobRecords({
			activeOnly: true,
		});
		const heartbeatTimeoutMs = this.opts.workerHeartbeatTimeoutMs ?? 30_000;

		for (const job of activeJobs) {
			if (job.desiredState === "cancelled") {
				this.opts.llmBroker.cancelJobWaiters(job.jobId);
				this.stoppingJobs.add(job.jobId);
				try {
					if (this.opts.workerHost.isAlive(job.jobId)) {
						await this.opts.workerHost.stopWorker(job.jobId, "cancelled");
					}
					if (job.workerId) {
						this.opts.llmBroker.reclaimWorkerLeases(job.workerId);
					}
					await this.settleOrphanedTargets(
						job,
						"aborted",
						"cancelled by operator",
					);
					const settled = await this.opts.jobStore.markJobTerminal(
						job.jobId,
						"cancelled",
					);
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

			if (job.desiredState === "paused" && job.phase === "running") {
				this.opts.llmBroker.pauseJob(job.jobId);
				this.opts.workerHost.sendToWorker(job.jobId, {
					type: "pause",
					jobId: job.jobId,
				});
				const paused = await this.opts.jobStore.setPhase(job.jobId, "paused");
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
				continue;
			}

			if (job.desiredState === "running" && job.phase === "paused") {
				this.opts.llmBroker.unpauseJob(job.jobId);
				this.opts.workerHost.sendToWorker(job.jobId, {
					type: "unpause",
					jobId: job.jobId,
				});
				const nextPhase = this.opts.workerHost.isAlive(job.jobId)
					? "running"
					: "pending";
				const resumed = await this.opts.jobStore.setPhase(job.jobId, nextPhase);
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
					: job.startedAt
						? Date.parse(job.startedAt)
						: nowMs;
				const beatTimedOut =
					Number.isFinite(lastBeatMs) &&
					nowMs - lastBeatMs > heartbeatTimeoutMs;

				if ((!podAliveInHost && !pidAliveOnOs) || beatTimedOut) {
					if (podAliveInHost && beatTimedOut) {
						this.stoppingJobs.add(job.jobId);
						try {
							await this.opts.workerHost.stopWorker(
								job.jobId,
								"heartbeat_timeout",
								500,
							);
						} finally {
							this.stoppingJobs.delete(job.jobId);
						}
					}
					await this.handleWorkerExit({
						jobId: job.jobId,
						workerId: job.workerId ?? "orphaned",
						pid: job.workerPid ?? 0,
						code: null,
						signal: beatTimedOut ? "SIGKILL" : null,
					});
				}
			}
		}

		// 3. Claim & spawn pending / backoff-expired jobs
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
				const pod = this.opts.workerHost.spawnWorker({
					jobId: job.jobId,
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
				});
				this.opts.eventLog?.info(
					"worker",
					"spawned",
					`Spawned Worker Pod ${pod.workerId} (pid ${pod.pid}, gen v${codeGen}) for ${job.kind} "${job.targetId}"${job.crashCount > 0 ? ` [recovery attempt #${job.crashCount}]` : ""}`,
					{
						jobId: job.jobId,
						runId: job.runId,
						pipelineRunId: job.pipelineRunId,
						workerPid: pod.pid,
						details: {
							workerId: pod.workerId,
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

		// 4. Central waiting_batch poller (zero duplicate pollers needed in api/studio)
		const batchInterval = this.opts.batchPollIntervalMs ?? 15_000;
		if (
			!this.batchSyncInFlight &&
			nowMs - this.lastBatchCheckAt >= batchInterval
		) {
			this.lastBatchCheckAt = nowMs;
			void this.pollCentralBatchesIfNeeded();
		}

		const remainingActive = await this.opts.jobStore.listJobRecords({
			activeOnly: true,
		});
		const activeImmediate = remainingActive.some(
			(j) =>
				j.phase === "pending" ||
				j.phase === "spawning" ||
				j.phase === "running" ||
				j.phase === "crash_loop_backoff",
		);
		if (activeImmediate || this.hasWaitingBatchWork) {
			this.opts.onActivity?.();
			const periodicMs = this.opts.periodicLogIntervalMs ?? 30_000;
			if (nowMs - this.lastPeriodicLogAt >= periodicMs) {
				this.lastPeriodicLogAt = nowMs;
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

		const checkedAt = new Date().toISOString();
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
				`SELECT run_id, pipeline_run_id, restart_claim_pid
				 FROM runs
				 WHERE status IN ('running', 'evaluating')`,
			);
			activeRunsCount = runsRes.rows.length;
			for (const row of runsRes.rows) {
				const runId = String(row.run_id ?? "");
				const pipeId =
					row.pipeline_run_id != null ? String(row.pipeline_run_id) : null;
				const claimPid =
					row.restart_claim_pid != null ? Number(row.restart_claim_pid) : null;
				const hasControllerJob =
					activeJobRunIds.has(runId) ||
					(pipeId !== null && activeJobPipeIds.has(pipeId));
				const hasLiveLeasePid =
					claimPid !== null && claimPid > 0 && isProcessAlive(claimPid);
				if (!hasControllerJob && !hasLiveLeasePid) {
					orphanedRunsCount += 1;
				}
			}
		} catch {
			// Minimal test DBs without runs table
		}

		const liveRoutes = this.opts.llmBroker.liveStats();
		const activeWorkersAlive = this.opts.workerHost.activeCount();
		const codeGeneration = this.opts.lease.getCodeGeneration();
		const level = orphanedRunsCount > 0 ? "warn" : "info";
		const message = `Diagnostic check complete: ${activeJobs.length} active job(s), ${activeWorkersAlive} worker pod(s), ${activeRunsCount} running run(s) (${orphanedRunsCount} unowned), pendingBatchWork=${String(pendingBatchWork)}, ${liveRoutes.length} LLM route(s)`;

		const eventId =
			(await this.opts.eventLog?.record({
				level,
				component: "reconciler",
				action: "diagnostic_check",
				message,
				createdAt: checkedAt,
				details: {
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
			ok: true,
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
		};
	}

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

			this.opts.onActivity?.();
			const probesDir =
				this.opts.probesDir ?? path.join(this.opts.workspaceRoot, "probes");
			if (!existsSync(probesDir)) return;
			const pipelinesDir = resolvePipelinesDir(probesDir);
			const discovered = await discoverPipelines(pipelinesDir, probesDir);
			const runtime = await createProbeRuntime({
				dbUrl: this.opts.dbUrl,
				probesDir,
				llmQueue: this.opts.llmBroker.queue,
				...(config ? { config } : {}),
			});
			try {
				const synced = await syncPipelineBatches(
					runtime,
					discovered.pipelines,
					{
						resumeWaitingPipelines: true,
						probesDir,
					},
				);
				if (
					synced.polledCount > 0 ||
					synced.completedJobIds.length > 0 ||
					synced.failedJobIds.length > 0 ||
					synced.resumedPipelines.length > 0
				) {
					this.opts.eventLog?.info(
						"batch",
						"central_poll_synced",
						`Central batch check polled ${synced.polledCount} batch(es): ${synced.completedJobIds.length} completed, ${synced.failedJobIds.length} failed, ${synced.resumedPipelines.length} campaign(s) resumed`,
						{
							details: {
								polledBatches: synced.polledCount,
								completedBatchIds: synced.completedJobIds,
								failedBatchIds: synced.failedJobIds,
								resumedPipelineRunIds: synced.resumedPipelines.map(
									(p) => p.pipelineRunId,
								),
							},
						},
					);
				}
			} finally {
				await runtime.close();
			}

			// Settle any `waiting_batch` orchestrator_jobs whose pipeline_run finished
			const waitingJobs = await this.opts.jobStore.listJobRecords({
				phases: ["waiting_batch"],
			});
			for (const wj of waitingJobs) {
				if (!wj.pipelineRunId) continue;
				const pr = await this.opts.client.execute({
					sql: "SELECT status, error FROM pipeline_runs WHERE pipeline_run_id = ? LIMIT 1",
					args: [wj.pipelineRunId],
				});
				const status = String(pr.rows[0]?.status ?? "");
				if (status === "done" || status === "suspended") {
					const settled = await this.opts.jobStore.markJobTerminal(
						wj.jobId,
						"succeeded",
					);
					this.opts.eventLog?.info(
						"batch",
						"campaign_settled",
						`Settled waiting_batch job ${wj.jobId.slice(0, 8)} -> succeeded (pipeline status=${status})`,
						{
							jobId: wj.jobId,
							pipelineRunId: wj.pipelineRunId,
							details: { pipelineStatus: status },
						},
					);
					this.emitEvent("settled", settled);
				} else if (status === "error" || status === "aborted") {
					const errText = pr.rows[0]?.error ? String(pr.rows[0].error) : status;
					const settled = await this.opts.jobStore.markJobTerminal(
						wj.jobId,
						"failed",
						{ error: errText },
					);
					this.opts.eventLog?.warn(
						"batch",
						"campaign_failed",
						`Settled waiting_batch job ${wj.jobId.slice(0, 8)} -> failed (${errText})`,
						{
							jobId: wj.jobId,
							pipelineRunId: wj.pipelineRunId,
							details: { pipelineStatus: status, error: errText },
						},
					);
					this.emitEvent("settled", settled);
				}
			}

			this.hasWaitingBatchWork = await hasPendingBatchSyncWork(
				this.opts.client,
				config?.batch,
			);
		} catch (err) {
			this.opts.eventLog?.warn(
				"batch",
				"poll_error",
				`Central batch poll encountered transient error: ${err instanceof Error ? err.message : String(err)}`,
			);
		} finally {
			this.batchSyncInFlight = false;
		}
	}
}
