import {
	type ControllerHealthState,
	ORCHESTRATOR_DESIRED_STATES,
	type OrchestratorDesiredState,
	createPlatformDb,
	isOneOf,
} from "@aqven/db";
import type {
	ControllerHealthSummary,
	ControllerLifecycleResult,
	ControllerStatusView,
	OrchestratorJobDesiredStateResult,
	OrchestratorJobSummary,
} from "@aqven/shared";
import { ControllerRpcError } from "../controller/client";
import {
	ensureControllerRunning,
	isSameLiveControllerProcess,
	readControllerStatus,
	stopControllerIfRunning,
} from "../controller/ensure-controller";
import { JobStore } from "../controller/job-store";
import type { ControllerClientPort } from "../ports/controller-port";
import { evaluateControllerWatchdog, isProcessAlive } from "../repositories";
import {
	type ApiContext,
	withApiController,
	withPassiveApiController,
} from "./context";
import { ApiError } from "./routes";

async function enrichRunningControllerHealth(
	ctx: ApiContext,
	health: ControllerHealthSummary,
): Promise<ControllerHealthSummary> {
	if (health.healthState && Array.isArray(health.alerts)) {
		return health;
	}
	try {
		const wd = await evaluateControllerWatchdog(ctx.client, {
			controllerRunning: true,
			llmRoutes: health.llmRoutes,
			maxConcurrentBatches: ctx.config?.batch?.maxConcurrentBatches,
			persist: false,
		});
		return {
			...health,
			healthState: health.healthState ?? wd.healthState,
			alerts: health.alerts ?? wd.alerts,
		};
	} catch {
		return {
			...health,
			healthState: health.healthState ?? "healthy",
			alerts: health.alerts ?? [],
		};
	}
}

const PASSIVE_CONTROLLER_HEALTH_TIMEOUT_MS = 2_000;
const CACHED_LLM_ROUTES_TTL_MS = 60_000;

const lastObservedLlmRoutesByController = new Map<
	string,
	{
		observedAtMs: number;
		routes: ControllerHealthSummary["llmRoutes"];
	}
>();

function rememberControllerLlmRoutes(health: ControllerHealthSummary): void {
	const key = `${health.controllerId}:${health.pid}`;
	lastObservedLlmRoutesByController.set(key, {
		observedAtMs: Date.now(),
		routes: health.llmRoutes,
	});
	if (lastObservedLlmRoutesByController.size > 16) {
		const oldestKey = lastObservedLlmRoutesByController.keys().next().value;
		if (oldestKey) lastObservedLlmRoutesByController.delete(oldestKey);
	}
}

function recallControllerLlmRoutes(
	controllerId: string,
	pid: number,
): ControllerHealthSummary["llmRoutes"] {
	const entry = lastObservedLlmRoutesByController.get(`${controllerId}:${pid}`);
	if (!entry) return [];
	if (Date.now() - entry.observedAtMs > CACHED_LLM_ROUTES_TTL_MS) {
		lastObservedLlmRoutesByController.delete(`${controllerId}:${pid}`);
		return [];
	}
	return entry.routes;
}

export async function readPassiveControllerStatusView(
	ctx: ApiContext,
): Promise<ControllerStatusView> {
	if (ctx.controller) {
		try {
			const health = await ctx.controller.health(
				PASSIVE_CONTROLLER_HEALTH_TIMEOUT_MS,
			);
			rememberControllerLlmRoutes(health);
			const enriched = await enrichRunningControllerHealth(ctx, health);
			return {
				...enriched,
				running: true,
			};
		} catch {
			// Fall through to passive single-probe file/socket/SQLite inspection
		}
	}

	const status = await readControllerStatus({
		workspaceRoot: ctx.cwd ?? process.cwd(),
		dbUrl: ctx.dbUrl,
		healthTimeoutMs: PASSIVE_CONTROLLER_HEALTH_TIMEOUT_MS,
		healthRetries: 0,
	});
	if (status.health) {
		rememberControllerLlmRoutes(status.health);
		const enriched = await enrichRunningControllerHealth(ctx, status.health);
		return {
			...enriched,
			running: true,
			...(status.info
				? {
						transport: status.info.transport,
						endpoint: status.info.endpoint,
					}
				: {}),
		};
	}

	// If the controller OS PID is provably alive (matching startSignature), synthesize
	// live status directly from SQLite in <5ms rather than stalling or falsely reporting "stopped".
	if (status.info && isSameLiveControllerProcess(status.info)) {
		const info = status.info;
		let activeJobs = 0;
		let activeWorkers = 0;
		let codeGeneration = 1;
		let uptimeMs = Math.max(0, Date.now() - Date.parse(info.startedAt));
		try {
			const [leaseRes, jobsRes] = await Promise.all([
				ctx.client.execute(
					"SELECT code_generation, acquired_at FROM controller_lease WHERE lease_key = 'singleton' LIMIT 1",
				),
				ctx.client.execute(
					`SELECT phase, worker_pid FROM orchestrator_jobs
					 WHERE phase NOT IN ('succeeded', 'failed', 'cancelled')`,
				),
			]);
			if (leaseRes.rows[0]?.code_generation != null) {
				codeGeneration = Number(leaseRes.rows[0].code_generation);
			}
			if (leaseRes.rows[0]?.acquired_at) {
				const acqMs = Date.parse(String(leaseRes.rows[0].acquired_at));
				if (Number.isFinite(acqMs)) {
					uptimeMs = Math.max(0, Date.now() - acqMs);
				}
			}
			activeJobs = jobsRes.rows.length;
			for (const row of jobsRes.rows) {
				const wPid = row.worker_pid != null ? Number(row.worker_pid) : 0;
				if (wPid > 0 && isProcessAlive(wPid)) {
					activeWorkers += 1;
				}
			}
		} catch {
			// Optional tables on minimal DBs
		}

		const synthesized: ControllerHealthSummary = {
			ok: true,
			controllerId: info.controllerId,
			epoch: info.epoch,
			pid: info.pid,
			workspaceRoot: info.workspaceRoot,
			dbUrl: info.dbUrl,
			startedAt: info.startedAt,
			codeGeneration,
			uptimeMs: Number.isFinite(uptimeMs) ? uptimeMs : 0,
			activeJobs,
			activeWorkers,
			llmRoutes: recallControllerLlmRoutes(info.controllerId, info.pid),
		};
		const enriched = await enrichRunningControllerHealth(ctx, synthesized);
		return {
			...enriched,
			running: true,
			transport: info.transport,
			endpoint: info.endpoint,
		};
	}

	let lastKnownEpoch: number | null = null;
	let lastKnownControllerId: string | null = null;
	try {
		const evRes = await ctx.client.execute(
			"SELECT epoch, controller_id FROM controller_events ORDER BY event_id DESC LIMIT 1",
		);
		if (evRes.rows[0]) {
			lastKnownEpoch = Number(evRes.rows[0].epoch ?? 1);
			lastKnownControllerId = String(evRes.rows[0].controller_id ?? "");
		}
	} catch {
		// Optional table on legacy DBs
	}

	let alerts: NonNullable<ControllerStatusView["alerts"]> = [];
	let healthState: ControllerHealthState = "stopped";
	try {
		const wd = await evaluateControllerWatchdog(ctx.client, {
			controllerRunning: false,
			maxConcurrentBatches: ctx.config?.batch?.maxConcurrentBatches,
			persist: false,
		});
		alerts = wd.alerts;
		healthState = alerts.some(
			(a) =>
				a.severity === "critical" ||
				a.code === "controller_stopped_with_active_work",
		)
			? "critical"
			: "stopped";
	} catch {
		// Minimal/legacy DB without optional tables degrades to stopped with 0 alerts
	}

	return {
		ok: false,
		running: status.running,
		healthState,
		staleInfoFile: status.staleInfoFile,
		lastKnownEpoch,
		lastKnownControllerId,
		alerts,
	};
}

function assertWritableControllerContext(ctx: ApiContext, op: string): void {
	if (ctx.dbUrl.includes("mode=ro")) {
		throw new ApiError(
			409,
			`Controller ${op} is disabled on this read-only API instance`,
		);
	}
}

export async function startControllerViaApi(
	ctx: ApiContext,
): Promise<ControllerLifecycleResult> {
	assertWritableControllerContext(ctx, "start");
	const client = await ensureControllerRunning({
		workspaceRoot: ctx.cwd ?? process.cwd(),
		dbUrl: ctx.dbUrl,
		probesDir: ctx.probeDir,
	});
	if (ctx.controller && ctx.controller !== client) {
		ctx.controller.close();
	}
	ctx.controller = client;
	const rawHealth = await client.health();
	const health = await enrichRunningControllerHealth(ctx, rawHealth);
	const status: ControllerStatusView = {
		...health,
		running: true,
	};
	return {
		action: "start",
		running: true,
		pid: health.pid,
		epoch: health.epoch,
		status,
	};
}

export async function stopControllerViaApi(
	ctx: ApiContext,
): Promise<ControllerLifecycleResult> {
	assertWritableControllerContext(ctx, "stop");
	ctx.controller?.close();
	ctx.controller = undefined;
	const stopped = await stopControllerIfRunning({
		workspaceRoot: ctx.cwd ?? process.cwd(),
		dbUrl: ctx.dbUrl,
	});
	const status = await readPassiveControllerStatusView(ctx);
	return {
		action: "stop",
		running: false,
		pid: stopped.pid,
		epoch: "epoch" in status ? status.epoch : (status.lastKnownEpoch ?? null),
		status,
	};
}

export async function restartControllerViaApi(
	ctx: ApiContext,
): Promise<ControllerLifecycleResult> {
	assertWritableControllerContext(ctx, "restart");
	ctx.controller?.close();
	ctx.controller = undefined;
	await stopControllerIfRunning({
		workspaceRoot: ctx.cwd ?? process.cwd(),
		dbUrl: ctx.dbUrl,
	});
	const client = await ensureControllerRunning({
		workspaceRoot: ctx.cwd ?? process.cwd(),
		dbUrl: ctx.dbUrl,
		probesDir: ctx.probeDir,
	});
	ctx.controller = client;
	const rawHealth = await client.health();
	const health = await enrichRunningControllerHealth(ctx, rawHealth);
	const status: ControllerStatusView = {
		...health,
		running: true,
	};
	return {
		action: "restart",
		running: true,
		pid: health.pid,
		epoch: health.epoch,
		status,
	};
}

export async function setControllerJobDesiredStateViaApi(
	ctx: ApiContext,
	jobIdOrPrefix: string,
	body: Record<string, unknown>,
): Promise<OrchestratorJobDesiredStateResult> {
	assertWritableControllerContext(ctx, "job control");
	const trimmedId = jobIdOrPrefix.trim();
	if (!trimmedId) {
		throw new ApiError(400, "job id must be non-empty");
	}
	const rawState = body.desiredState;
	if (
		typeof rawState !== "string" ||
		!isOneOf(ORCHESTRATOR_DESIRED_STATES, rawState)
	) {
		throw new ApiError(
			400,
			`desiredState must be one of: ${ORCHESTRATOR_DESIRED_STATES.join(", ")}`,
		);
	}
	const desiredState: OrchestratorDesiredState = rawState;

	// If a controller is already running (or should be auto-started for a resume),
	// delegate over RPC so live worker pods receive immediate IPC signals.
	try {
		const useAutoStart =
			Boolean(ctx.controllerEnabled) && desiredState === "running";
		const runner = useAutoStart ? withApiController : withPassiveApiController;
		const rpcOutcome = await runner(ctx, async (ctl) => {
			const job = await ctl.getJob(trimmedId);
			if (!job) {
				throw new ApiError(404, `Orchestrator job "${trimmedId}" not found`);
			}
			const updated = await ctl.setDesiredState(job.jobId, desiredState);
			return {
				jobId: job.jobId,
				desiredState,
				updatedJobIds: updated.updatedJobIds,
			};
		});
		if (rpcOutcome) return rpcOutcome;
	} catch (err) {
		if (err instanceof ApiError) throw err;
		const msg = err instanceof Error ? err.message : String(err);
		if (/Ambiguous orchestrator job prefix/i.test(msg)) {
			throw new ApiError(400, msg);
		}
		// Fall back to direct SQLite JobStore update if controller is stopped
	}

	const writeClient = await createPlatformDb(ctx.dbUrl);
	try {
		const store = new JobStore(writeClient);
		let existing: Awaited<ReturnType<JobStore["getJob"]>>;
		try {
			existing = await store.getJob(trimmedId);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (/Ambiguous orchestrator job prefix/i.test(msg)) {
				throw new ApiError(400, msg);
			}
			throw err;
		}
		if (!existing) {
			throw new ApiError(404, `Orchestrator job "${trimmedId}" not found`);
		}
		const updated = await store.updateDesiredState(
			existing.jobId,
			desiredState,
		);
		if (updated.updatedJobIds.length > 0) {
			const nowIso = new Date().toISOString();
			for (const jid of updated.updatedJobIds) {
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
				} else if (
					desiredState === "running" &&
					!workerAlive &&
					rec.phase === "paused"
				) {
					await writeClient.execute({
						sql: `UPDATE orchestrator_jobs
						      SET phase = 'pending',
						          observed_generation = COALESCE(spec_generation, 1),
						          updated_at = ?
						      WHERE job_id = ?`,
						args: [nowIso, jid],
					});
				}
			}
		}
		return {
			jobId: existing.jobId,
			desiredState,
			updatedJobIds: updated.updatedJobIds,
		};
	} finally {
		writeClient.close();
	}
}

export async function retryControllerJobViaApi(
	ctx: ApiContext,
	jobIdOrPrefix: string,
): Promise<OrchestratorJobSummary> {
	assertWritableControllerContext(ctx, "job retry");
	const trimmedId = jobIdOrPrefix.trim();
	if (!trimmedId) {
		throw new ApiError(400, "job id must be non-empty");
	}

	// 1. Try direct Controller RPC (`ctl.retryJob`) when supported
	try {
		const retriedViaRpc = await withApiController(ctx, async (ctl) => {
			const port = ctl as ControllerClientPort;
			if (typeof port.retryJob !== "function") {
				return undefined;
			}
			return port.retryJob(trimmedId);
		});
		if (retriedViaRpc) {
			return retriedViaRpc;
		}
	} catch (err) {
		if (err instanceof ApiError) throw err;
		const msg = err instanceof Error ? err.message : String(err);
		if (/Ambiguous orchestrator job prefix/i.test(msg)) {
			throw new ApiError(400, msg);
		}
		if (
			err instanceof ControllerRpcError &&
			err.status === 404 &&
			/job/i.test(msg) &&
			!/route/i.test(msg)
		) {
			throw new ApiError(404, msg);
		}
		if (err instanceof ControllerRpcError && err.status === 409) {
			throw new ApiError(409, msg);
		}
		// Fall through to direct SQLite reset + ensureControllerRunning if daemon is older or starting
	}

	// 2. Direct SQLite fallback + ensureControllerRunning
	const writeClient = await createPlatformDb(ctx.dbUrl);
	let updatedJob: OrchestratorJobSummary;
	try {
		const store = new JobStore(writeClient);
		let existing: Awaited<ReturnType<JobStore["getJob"]>>;
		try {
			existing = await store.getJob(trimmedId);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (/Ambiguous orchestrator job prefix/i.test(msg)) {
				throw new ApiError(400, msg);
			}
			throw err;
		}
		if (!existing) {
			throw new ApiError(404, `Orchestrator job "${trimmedId}" not found`);
		}
		if (
			existing.phase === "running" ||
			existing.phase === "spawning" ||
			existing.phase === "succeeded"
		) {
			throw new ApiError(
				409,
				`Orchestrator job "${existing.jobId}" cannot be retried while in phase "${existing.phase}"`,
			);
		}

		const colsRes = await writeClient.execute(
			"PRAGMA table_info(orchestrator_jobs)",
		);
		const cols = new Set(colsRes.rows.map((r) => String(r.name)));
		const specGenAssignment = cols.has("spec_generation")
			? "spec_generation = COALESCE(spec_generation, 1) + 1,"
			: "";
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
			          ${specGenAssignment}
			          updated_at = ?
			      WHERE job_id = ?`,
			args: [nowIso, existing.jobId],
		});

		const refreshed = await store.getJob(existing.jobId);
		if (!refreshed) {
			throw new ApiError(404, `Orchestrator job "${existing.jobId}" not found`);
		}
		updatedJob = refreshed;
	} finally {
		writeClient.close();
	}

	if (
		!ctx.controller &&
		ctx.controllerEnabled !== false &&
		!ctx.dbUrl.includes(":memory:")
	) {
		try {
			const booted = await ensureControllerRunning({
				workspaceRoot: ctx.cwd ?? process.cwd(),
				dbUrl: ctx.dbUrl,
				probesDir: ctx.probeDir,
			});
			if (ctx.controllerEnabled) {
				ctx.controller = booted;
				await booted.reconcileNow?.().catch(() => {});
			} else {
				await booted.reconcileNow?.().catch(() => {});
				booted.close();
			}
		} catch {
			// Job is durably reset to pending in SQLite and will be claimed when controller starts
		}
	} else if (ctx.controller) {
		await ctx.controller.reconcileNow?.().catch(() => {});
	}

	return updatedJob;
}
