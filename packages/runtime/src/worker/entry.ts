/**
 * Ephemeral Worker Pod Entrypoint (`packages/runtime/src/worker/entry.ts`).
 *
 * Spawned as an isolated `child_process` per `orchestrator_jobs` execution by
 * `WorkerHost`. Connects to the Unified Controller via `AQVEN_CONTROLLER_ENDPOINT`,
 * heartbeats every 10s, binds `run_id` immediately on `journal.startRun`,
 * handles `abort` IPC / `SIGTERM` via `runtime.abortCurrentRun()`, closes
 * `ProbeRuntime`, and exits `0` (`0 MB` leaked RAM).
 */
import path from "node:path";
import { DEFAULT_DB_URL, createPlatformDb, isSqliteBusyError } from "@aqven/db";
import {
	ControllerClient,
	createRemoteLlmQueueFromEnv,
} from "../controller/client";
import { JobStore } from "../controller/job-store";
import { type ProbeRuntime, SmokeGateError } from "../execution";
import type {
	ControllerToWorkerIpcMessage,
	WorkerToControllerIpcMessage,
} from "../ports/controller-port";
import { executeJobSpec } from "./executors";

const HEARTBEAT_INTERVAL_MS = 10_000;

function isPermanentJobDefinitionError(error: unknown): boolean {
	if (error instanceof SmokeGateError) return true;
	if (isSqliteBusyError(error)) return false;
	const msg = error instanceof Error ? error.message : String(error);
	return /^(Unknown probe |Unknown pipeline |Pipeline ".+" prepared 0 items|Pipeline run not found:)/.test(
		msg,
	);
}

async function runWorkerMain(): Promise<void> {
	const workerId = process.env.AQVEN_WORKER_ID;
	const jobId = process.env.AQVEN_JOB_ID;
	const dbUrl =
		process.env.AQVEN_DB_URL ?? process.env.PLATFORM_DB_URL ?? DEFAULT_DB_URL;
	const workspaceRoot = path.resolve(
		process.env.AQVEN_WORKSPACE_ROOT ?? process.cwd(),
	);

	if (!workerId || !jobId) {
		throw new Error(
			"Worker Pod requires AQVEN_WORKER_ID and AQVEN_JOB_ID environment variables",
		);
	}

	const controllerClient = ControllerClient.fromEnv();
	const remoteQueue = createRemoteLlmQueueFromEnv();
	const dbClient = await createPlatformDb(dbUrl);
	const jobStore = new JobStore(dbClient);

	const activeRunIds = new Set<string>();
	let currentRunId: string | undefined;
	let progressMadeSinceLastBeat = false;
	let activeRuntime = null as ProbeRuntime | null;
	let aborting = false;

	const sendEvent = async (
		msg: WorkerToControllerIpcMessage,
		requireAck = false,
	): Promise<void> => {
		if (requireAck && controllerClient) {
			await controllerClient.postWorkerEvent(msg);
			return;
		}
		if (typeof process.send === "function") {
			try {
				process.send(msg);
				return;
			} catch {
				// Fall through to HTTP RPC
			}
		}
		if (controllerClient) {
			await controllerClient.postWorkerEvent(msg).catch(() => {});
		}
	};

	const handleAbort = async (reason = "aborted"): Promise<void> => {
		if (aborting) return;
		aborting = true;
		clearInterval(heartbeatTimer);
		try {
			await activeRuntime?.abortCurrentRun();
		} catch {
			// Best-effort run abort
		}
		try {
			await activeRuntime?.close();
			activeRuntime = null;
		} catch {
			// Ignore close errors during abort
		}
		await sendEvent(
			{
				type: "completed",
				workerId,
				jobId,
				phase: "cancelled",
				error: reason,
			},
			true,
		).catch(() => {});
		remoteQueue?.close();
		controllerClient?.close();
		dbClient.close();
		process.exit(0);
	};

	process.on("message", (raw: unknown) => {
		if (!raw || typeof raw !== "object") return;
		const msg = raw as ControllerToWorkerIpcMessage;
		if (msg.type === "abort") {
			void handleAbort(msg.reason ?? "aborted by controller");
		}
	});
	process.on("SIGTERM", () => {
		void handleAbort("SIGTERM");
	});
	process.on("SIGINT", () => {
		void handleAbort("SIGINT");
	});

	const heartbeatTimer = setInterval(() => {
		const progressed = progressMadeSinceLastBeat;
		progressMadeSinceLastBeat = false;
		void sendEvent({
			type: "heartbeat",
			workerId,
			jobId,
			activeRunIds: [...activeRunIds],
			progressMade: progressed,
		});
	}, HEARTBEAT_INTERVAL_MS);
	heartbeatTimer.unref?.();

	try {
		const job = await jobStore.getJobWithSpec(jobId);
		if (!job) {
			throw new Error(`Orchestrator job "${jobId}" not found in database`);
		}
		if (job.desiredState === "cancelled") {
			await handleAbort("cancelled before start");
			return;
		}

		await sendEvent({
			type: "heartbeat",
			workerId,
			jobId,
			activeRunIds: [],
			progressMade: true,
		});

		const outcome = await executeJobSpec(job, {
			dbClient,
			dbUrl,
			workspaceRoot,
			remoteQueue,
			setRuntime: (rt) => {
				activeRuntime = rt;
				if (!rt) return;
				const origStartPipelineRun = rt.journal.startPipelineRun.bind(
					rt.journal,
				);
				rt.journal.startPipelineRun = async (pipelineArgs) => {
					const pipelineRunId = await origStartPipelineRun(pipelineArgs);
					progressMadeSinceLastBeat = true;
					await sendEvent(
						{
							type: "run_bound",
							workerId,
							jobId,
							pipelineRunId,
						},
						true,
					);
					return pipelineRunId;
				};
				const origStartRun = rt.journal.startRun.bind(rt.journal);
				rt.journal.startRun = async (startArgs) => {
					const runId = await origStartRun(startArgs);
					currentRunId = runId;
					activeRunIds.add(runId);
					progressMadeSinceLastBeat = true;
					// For multi-item pipeline campaigns (`pipelineRunId` already bound once
					// above), avoid firing N synchronous cross-process `UPDATE orchestrator_jobs`
					// RPCs during parallel startup; standalone probe/matrix runs still bind `runId`.
					if (!startArgs.pipelineRunId) {
						await sendEvent(
							{
								type: "run_bound",
								workerId,
								jobId,
								runId,
								...(startArgs.matrixId ? { matrixId: startArgs.matrixId } : {}),
							},
							true,
						);
					}
					return runId;
				};
			},
			getRunId: () => currentRunId,
			bindIdentifiers: async (ids) => {
				if (ids.runId) {
					currentRunId = ids.runId;
					activeRunIds.add(ids.runId);
				}
				progressMadeSinceLastBeat = true;
				await sendEvent(
					{
						type: "run_bound",
						workerId,
						jobId,
						...ids,
					},
					true,
				);
			},
		});

		if (!aborting) {
			await sendEvent(
				{
					type: "completed",
					workerId,
					jobId,
					phase: outcome.phase,
					...(outcome.result !== undefined ? { result: outcome.result } : {}),
					...(outcome.error ? { error: outcome.error } : {}),
				},
				true,
			);
		}
	} catch (error) {
		if (!aborting) {
			const message = error instanceof Error ? error.message : String(error);
			if (isPermanentJobDefinitionError(error)) {
				await sendEvent(
					{
						type: "completed",
						workerId,
						jobId,
						phase: "failed",
						error: message,
					},
					true,
				);
			} else {
				// Recoverable runtime / SQLite / network / transient worker crash:
				// rethrow so the worker exits non-zero (code 1) and `Reconciler.handleWorkerExit`
				// transitions the job into `CrashLoopBackOff` for automatic checkpoint resume!
				throw error;
			}
		}
	} finally {
		clearInterval(heartbeatTimer);
		if (activeRuntime) {
			await activeRuntime.close().catch(() => {});
			activeRuntime = null;
		}
		remoteQueue?.close();
		controllerClient?.close();
		dbClient.close();
	}
}

runWorkerMain().then(
	() => {
		process.exit(0);
	},
	(err: unknown) => {
		console.error(
			`[aqven-worker] fatal: ${err instanceof Error ? err.message : String(err)}`,
		);
		process.exit(1);
	},
);
