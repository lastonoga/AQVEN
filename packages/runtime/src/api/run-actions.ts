import type { ChildProcess } from "node:child_process";
/**
 * Run-control actions (backend-gaps #15) + golden-set approve (#17).
 *
 * POST /api/runs/:id/{stop,resume,replay,pause,unpause} — ownership/alive
 * checked by UiRunController (the SAME guard the UI uses): a run started
 * outside the UI, or with no live UI-owned process, is refused with an honest
 * disabledReason (409) instead of a fake success. resume/replay launch a CLI
 * process through the controller; stop/pause/unpause signal the owned pid.
 *
 * POST /api/golden-sets/:id/approve — journal set draft→approved (append-only;
 * an approved set is immutable). Write paths open a short-lived createPlatformDb
 * connection, never the read-only ctx.client. No runs are launched here.
 */
import { createPlatformDb } from "@aqven/db";
import { Journal } from "@aqven/journal";
import { type PlatformInvocation, UiRunController } from "../ui-actions";
import { type ApiContext, withApiController } from "./context";
import { ApiError } from "./routes";

export interface ActionTestHooks {
	spawnProcess?: (invocation: PlatformInvocation) => ChildProcess;
	/** Registry/log directory root; tests isolate it from the real project. */
	cwd?: string;
}

function writable(ctx: ApiContext): void {
	if (ctx.dbUrl.includes("mode=ro")) {
		throw new ApiError(
			500,
			"run control requires a writable PLATFORM_DB_URL (context is read-only)",
		);
	}
}

/** Map a controller refusal to an honest 409 (disabledReason) — never a fake
 *  success. "not found" stays a 404. */
function controlError(error: unknown): ApiError {
	if (error instanceof ApiError) return error;
	const message = error instanceof Error ? error.message : String(error);
	if (/not found/i.test(message)) return new ApiError(404, message);
	return new ApiError(409, message, { disabledReason: message });
}

async function withController<T>(
	ctx: ApiContext,
	hooks: ActionTestHooks | undefined,
	fn: (controller: UiRunController) => Promise<T>,
): Promise<T> {
	writable(ctx);
	const client = await createPlatformDb(ctx.dbUrl);
	try {
		const controller = new UiRunController({
			client,
			cwd: hooks?.cwd ?? process.cwd(),
			dbUrl: ctx.dbUrl,
			...(hooks?.spawnProcess ? { spawnProcess: hooks.spawnProcess } : {}),
		});
		return await fn(controller);
	} catch (error) {
		throw controlError(error);
	} finally {
		client.close();
	}
}

export type RunAction = "stop" | "resume" | "replay" | "pause" | "unpause";

export async function runActionViaApi(
	ctx: ApiContext,
	runId: string,
	action: RunAction,
	body: Record<string, unknown>,
	hooks?: ActionTestHooks,
): Promise<{
	runId: string;
	action: RunAction;
	launchId?: string;
	pid?: number;
}> {
	if (!/^[a-zA-Z0-9-]+$/.test(runId) || runId.length > 128) {
		throw new ApiError(400, `Run "${runId}" not found: invalid run id`);
	}
	if (
		(ctx.controllerEnabled || ctx.controller) &&
		!hooks?.spawnProcess &&
		(action === "stop" || action === "pause" || action === "unpause")
	) {
		writable(ctx);
		const desiredState =
			action === "stop"
				? "cancelled"
				: action === "pause"
					? "paused"
					: "running";
		const res = await withApiController(ctx, (ctl) =>
			ctl.setDesiredState(runId, desiredState, { byRunId: true }),
		).catch(() => ({ updatedJobIds: [] as string[] }));
		if (res && res.updatedJobIds.length > 0) {
			return { runId, action };
		}
	}
	return withController(ctx, hooks, async (controller) => {
		if (action === "stop") {
			await controller.stop(runId);
			return { runId, action };
		}
		if (action === "pause") {
			await controller.pause(runId);
			return { runId, action };
		}
		if (action === "unpause") {
			await controller.unpause(runId);
			return { runId, action };
		}
		if (action === "resume") {
			const restart = body.restart === true;
			const handle = await controller.resume(runId, restart);
			return { runId, action, launchId: handle.launchId, pid: handle.pid };
		}
		// replay
		const stepId = body.stepId;
		if (
			typeof stepId !== "string" ||
			stepId.length === 0 ||
			stepId.length > 512
		) {
			throw new ApiError(400, "replay requires a valid stepId");
		}
		const handle = await controller.replay(runId, stepId);
		return { runId, action, launchId: handle.launchId, pid: handle.pid };
	});
}

/** Golden-set approve (#17): draft→approved through the journal GoldenStore
 *  (append-only; already-approved → honest 409). No recompute is triggered —
 *  reports surface stale from their fingerprint on the next read; recompute
 *  is a separate owner action (gap #13). */
export async function approveGoldenSetViaApi(
	ctx: ApiContext,
	goldenId: string,
): Promise<{ goldenId: string; status: "approved" }> {
	writable(ctx);
	const client = await createPlatformDb(ctx.dbUrl);
	try {
		const journal = new Journal(client);
		const existing = await journal.golden.getGoldenSet({ goldenId });
		if (!existing) {
			throw new ApiError(404, `Golden set "${goldenId}" not found`);
		}
		if (existing.status === "approved") {
			throw new ApiError(
				409,
				`Golden set ${goldenId} is already approved (append-only); fork a new draft to change it`,
				{ disabledReason: "already approved" },
			);
		}
		await journal.golden.approveGoldenSet(goldenId);
		return { goldenId, status: "approved" };
	} finally {
		client.close();
	}
}
