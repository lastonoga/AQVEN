import type { ChildProcess } from "node:child_process";
/**
 * Run-control actions (backend-gaps #15) + golden-set approve (#17).
 *
 * POST /api/runs/:id/{stop,resume,replay,pause,unpause} — delegates to the
 * Unified Controller (`setDesiredState` by runId / pipelineRunId / matrixId, and
 * `submitJob({ kind: "checkpoint_retry" })` for resume/replay) when controller
 * mode is active, falling back to `UiRunController` for legacy CLI/test hooks.
 *
 * POST /api/golden-sets/:id/approve — journal set draft→approved (append-only;
 * an approved set is immutable). Write paths open a short-lived createPlatformDb
 * connection, never the read-only ctx.client.
 */
import { createPlatformDb } from "@aqven/db";
import { Journal } from "@aqven/journal";
import { JobStore } from "../controller/job-store";
import type { ControllerClientPort } from "../ports/controller-port";
import {
	type RunLeaseRow,
	isRunExecutionLeaseAlive,
} from "../repositories/run-leases";
import {
	type PlatformInvocation,
	UiRunController,
	readDurableReplayState,
	replayDisabledReason,
} from "../ui-actions";
import {
	type ApiContext,
	withApiController,
	withPassiveApiController,
} from "./context";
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
	jobId?: string;
	pid?: number;
}> {
	if (!/^[a-zA-Z0-9-]+$/.test(runId) || runId.length > 128) {
		throw new ApiError(400, `Run "${runId}" not found: invalid run id`);
	}
	const stepId = body.stepId;
	if (
		action === "replay" &&
		(typeof stepId !== "string" || stepId.length === 0 || stepId.length > 512)
	) {
		throw new ApiError(400, "replay requires a valid stepId");
	}

	if ((ctx.controllerEnabled || ctx.controller) && !hooks?.spawnProcess) {
		writable(ctx);

		const runRes = await ctx.client.execute({
			sql: `SELECT * FROM runs
			      WHERE run_id = ? OR run_id LIKE ?
			      ORDER BY started_at DESC LIMIT 2`,
			args: [runId, `${runId}%`],
		});
		if (runRes.rows.length === 0) {
			throw new ApiError(404, `Run "${runId}" not found`);
		}
		if (
			runRes.rows.length > 1 &&
			String(runRes.rows[0]?.run_id ?? "") !== runId
		) {
			const msg = `Run "${runId}" not found (or ambiguous)`;
			throw new ApiError(409, msg, { disabledReason: msg });
		}
		const runRow = runRes.rows[0] as Record<string, unknown>;
		const resolvedRunId = String(runRow.run_id);
		const matrixId =
			runRow.matrix_id != null && String(runRow.matrix_id).length > 0
				? String(runRow.matrix_id)
				: null;
		const pipelineRunId =
			runRow.pipeline_run_id != null &&
			String(runRow.pipeline_run_id).length > 0
				? String(runRow.pipeline_run_id)
				: null;

		if (action === "stop" || action === "pause" || action === "unpause") {
			const desiredState =
				action === "stop"
					? "cancelled"
					: action === "pause"
						? "paused"
						: "running";
			const shouldAutoStart = Boolean(ctx.controller) || action === "unpause";
			const runner = shouldAutoStart
				? withApiController
				: withPassiveApiController;

			const updatedIds: string[] = [];
			const rpcRes = await runner(ctx, async (ctl) => {
				const port = ctl as ControllerClientPort;
				const byRun = await port.setDesiredState(resolvedRunId, desiredState, {
					byRunId: true,
				});
				if (byRun.updatedJobIds.length > 0) return byRun.updatedJobIds;
				if (pipelineRunId) {
					const byPipe = await port.setDesiredState(
						pipelineRunId,
						desiredState,
						{ byPipelineRunId: true },
					);
					if (byPipe.updatedJobIds.length > 0) return byPipe.updatedJobIds;
				}
				if (matrixId) {
					const byMat = await port.setDesiredState(matrixId, desiredState, {
						byMatrixId: true,
					});
					if (byMat.updatedJobIds.length > 0) return byMat.updatedJobIds;
				}
				return [] as string[];
			}).catch(() => [] as string[]);

			if (rpcRes && rpcRes.length > 0) {
				updatedIds.push(...rpcRes);
			}

			// Fallback to SQLite JobStore when daemon is stopped during stop/pause
			if (updatedIds.length === 0 && !ctx.controller) {
				const writeClient = await createPlatformDb(ctx.dbUrl);
				try {
					const tableCheck = await writeClient.execute(
						"SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'orchestrator_jobs' LIMIT 1",
					);
					if (tableCheck.rows.length > 0) {
						const store = new JobStore(writeClient);
						const byRun = await store.updateDesiredState(
							resolvedRunId,
							desiredState,
							{ byRunId: true },
						);
						updatedIds.push(...byRun.updatedJobIds);

						if (updatedIds.length === 0 && pipelineRunId) {
							const byPipe = await store.updateDesiredState(
								pipelineRunId,
								desiredState,
								{ byPipelineRunId: true },
							);
							updatedIds.push(...byPipe.updatedJobIds);
						}

						if (updatedIds.length === 0 && matrixId) {
							const matRows = await writeClient.execute({
								sql: `SELECT job_id FROM orchestrator_jobs
								      WHERE matrix_id = ?
								        AND phase NOT IN ('succeeded', 'failed', 'cancelled')`,
								args: [matrixId],
							});
							for (const mr of matRows.rows) {
								const res = await store.updateDesiredState(
									String(mr.job_id),
									desiredState,
								);
								updatedIds.push(...res.updatedJobIds);
							}
						}
					}
				} finally {
					writeClient.close();
				}
			}

			if (updatedIds.length > 0) {
				return { runId: resolvedRunId, action };
			}
		} else {
			// action === "resume" | "replay" — validate durable checkpoint guards first
			const status = String(runRow.status ?? "");
			const durableState = await readDurableReplayState(ctx.client, runRow);
			const restart = action === "resume" && body.restart === true;

			if (action === "replay") {
				const replayStepId = stepId as string;
				const [stepRes, defRes] = await Promise.all([
					ctx.client.execute({
						sql: "SELECT status FROM steps WHERE run_id = ? AND step_id = ?",
						args: [resolvedRunId, replayStepId],
					}),
					ctx.client.execute({
						sql: "SELECT graph_json FROM definitions WHERE hash = ?",
						args: [String(runRow.probe_hash ?? "")],
					}),
				]);
				let graph: { nodes?: Array<{ id?: unknown }> } | undefined;
				try {
					graph = JSON.parse(String(defRes.rows[0]?.graph_json ?? "null")) as
						| { nodes?: Array<{ id?: unknown }> }
						| undefined;
				} catch {
					graph = undefined;
				}
				const reason = replayDisabledReason({
					graphAvailable: Array.isArray(graph?.nodes),
					topLevel: Boolean(
						graph?.nodes?.some((node) => node.id === replayStepId),
					),
					stepFailed:
						stepRes.rows.length === 1 && stepRes.rows[0]?.status === "error",
					durableState,
					runStatus: status,
				});
				if (reason) {
					throw new ApiError(409, reason, { disabledReason: reason });
				}
			} else if (restart) {
				const hasLeaseToken =
					runRow.restart_claim_token != null &&
					String(runRow.restart_claim_token).length > 0;
				const leaseAlive =
					hasLeaseToken && isRunExecutionLeaseAlive(runRow as RunLeaseRow);
				if (
					(status !== "running" &&
						status !== "evaluating" &&
						status !== "aborted") ||
					leaseAlive ||
					durableState !== "running"
				) {
					const msg =
						"Restart requires an orphaned running/evaluating/aborted run with no live execution lease and a running durable checkpoint";
					throw new ApiError(409, msg, { disabledReason: msg });
				}
			} else {
				if (status !== "error" && status !== "aborted") {
					const msg = `Run ${resolvedRunId} is ${status}; Resume is unavailable`;
					throw new ApiError(409, msg, { disabledReason: msg });
				}
				if (durableState === "missing") {
					const msg =
						"Run has no durable workflow state; Resume is unavailable";
					throw new ApiError(409, msg, { disabledReason: msg });
				}
				if (durableState === "running") {
					const msg =
						"The source durable execution is running; use Restart for crash recovery";
					throw new ApiError(409, msg, { disabledReason: msg });
				}
			}

			const modelOverride =
				typeof body.modelOverride === "string" &&
				body.modelOverride.trim().length > 0
					? body.modelOverride.trim()
					: undefined;

			const delegated = await withApiController(ctx, async (ctl) => {
				const submitted = await ctl.submitJob({
					kind: "checkpoint_retry",
					targetType: restart ? "run_restart" : "run_replay",
					targetId: resolvedRunId,
					...(action === "replay" && typeof stepId === "string"
						? { stepId }
						: {}),
					...(body.forceDanger === true ? { forceDanger: true } : {}),
					...(modelOverride ? { modelOverride } : {}),
					probesDir: ctx.probeDir,
					...(ctx.pipelineDir ? { pipelinesDir: ctx.pipelineDir } : {}),
				});
				let pid = submitted.job.workerPid ?? 0;
				if (!pid) {
					const health = await ctl.health().catch(() => null);
					pid = health?.pid ?? process.pid;
				}
				return {
					runId: resolvedRunId,
					action,
					launchId: submitted.jobId,
					jobId: submitted.jobId,
					pid,
				};
			});
			if (delegated) {
				return delegated;
			}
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
		const handle = await controller.replay(runId, stepId as string);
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
