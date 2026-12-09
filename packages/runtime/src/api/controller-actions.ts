import {
	ORCHESTRATOR_DESIRED_STATES,
	type OrchestratorDesiredState,
	createPlatformDb,
	isOneOf,
} from "@aqven/db";
import type {
	ControllerLifecycleResult,
	ControllerStatusView,
	OrchestratorJobDesiredStateResult,
} from "@aqven/shared";
import {
	ensureControllerRunning,
	readControllerStatus,
	stopControllerIfRunning,
} from "../controller/ensure-controller";
import { JobStore } from "../controller/job-store";
import {
	type ApiContext,
	withApiController,
	withPassiveApiController,
} from "./context";
import { ApiError } from "./routes";

export async function readPassiveControllerStatusView(
	ctx: ApiContext,
): Promise<ControllerStatusView> {
	try {
		const health = await withPassiveApiController(ctx, (ctl) => ctl.health());
		if (health) {
			return {
				...health,
				running: true,
			};
		}
	} catch {
		// Fall through to passive file/socket inspection
	}

	const status = await readControllerStatus({
		workspaceRoot: ctx.cwd ?? process.cwd(),
		dbUrl: ctx.dbUrl,
	});
	if (status.health) {
		return {
			...status.health,
			running: true,
			...(status.info
				? {
						transport: status.info.transport,
						endpoint: status.info.endpoint,
					}
				: {}),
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

	return {
		ok: false,
		running: status.running,
		staleInfoFile: status.staleInfoFile,
		lastKnownEpoch,
		lastKnownControllerId,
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
	const health = await client.health();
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
		epoch: status.ok ? status.epoch : (status.lastKnownEpoch ?? null),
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
	const health = await client.health();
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
		return {
			jobId: existing.jobId,
			desiredState,
			updatedJobIds: updated.updatedJobIds,
		};
	} finally {
		writeClient.close();
	}
}
