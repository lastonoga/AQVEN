/**
 * Ephemeral Worker Pod Entrypoint (`packages/runtime/src/worker/entry.ts`).
 *
 * Spawned as an isolated `child_process` per `orchestrator_jobs` execution by
 * `WorkerHost`. Connects to the Unified Controller via `AQVEN_CONTROLLER_ENDPOINT`,
 * runs an off-thread `worker_threads` + `SharedArrayBuffer` heartbeat sidecar every
 * `10s`, enforces cooperative `PauseGate` across steps/stages/LLM slots, propagates
 * Temporal `attempt_seq` fencing tokens + heartbeat-piggybacked directives, binds
 * `run_id` immediately on `journal.startRun`, classifies transient network outages
 * (`transientInfraError: true`) for non-destructive `network_wait`, and exits `0`.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PlatformError, isNetworkConnectivityError } from "@aqven/core";
import { DEFAULT_DB_URL, createPlatformDb, isSqliteBusyError } from "@aqven/db";
import type { WorkerHeartbeatDirective } from "@aqven/db/enums";
import {
	ControllerClient,
	type RemoteLlmQueue,
	createRemoteLlmQueueFromEnv,
} from "../controller/client";
import { JobStore } from "../controller/job-store";
import {
	NonRetryableJobError,
	RuntimeConfigError,
	RuntimeStateError,
} from "../errors";
import type { ProbeRuntime } from "../execution";
import { JobCancelledError, isJobCancelledError } from "../llm/broker";
import type {
	ControllerToWorkerIpcMessage,
	WorkerToControllerIpcMessage,
} from "../ports/controller-port";
import {
	AmbiguousEntityIdError,
	EntityNotFoundError,
	InvalidEntityIdError,
	TerminalRunError,
} from "../repositories";
import { executeJobSpec } from "./executors";
import {
	HEARTBEAT_SIDECAR_INTERVAL_MS,
	type HeartbeatSidecarHandle,
	startHeartbeatSidecar,
} from "./heartbeat-sidecar";
import { PauseGate } from "./pause-gate";

export function classifyPermanentJobError(error: unknown): {
	permanent: boolean;
	code?: string;
} {
	if (isSqliteBusyError(error)) return { permanent: false };
	if (isNetworkConnectivityError(error)) return { permanent: false };
	if (error instanceof NonRetryableJobError) {
		return { permanent: true, code: error.code };
	}
	if (
		error instanceof EntityNotFoundError ||
		error instanceof InvalidEntityIdError ||
		error instanceof AmbiguousEntityIdError
	) {
		return { permanent: true, code: error.code };
	}
	if (error instanceof TerminalRunError) {
		return { permanent: true, code: error.code };
	}
	if (error instanceof JobCancelledError || isJobCancelledError(error)) {
		return { permanent: true, code: "cancelled" };
	}
	if (error instanceof PlatformError && !error.retryable) {
		return { permanent: true, code: error.class };
	}
	return { permanent: false };
}

function instrumentRemoteQueueWithPauseAndProgress(
	remoteQueue: RemoteLlmQueue,
	pauseGate: PauseGate,
	sidecar: HeartbeatSidecarHandle,
): void {
	const origAcquireSlot = remoteQueue.acquireSlot.bind(remoteQueue);
	remoteQueue.acquireSlot = async (key, options) => {
		await pauseGate.waitIfPaused(options?.signal);
		const lease = await origAcquireSlot(key, options);
		sidecar.bumpProgress();
		const origRelease = lease.release.bind(lease);
		return {
			...lease,
			release: async (outcome) => {
				sidecar.bumpProgress();
				await origRelease(outcome);
			},
		};
	};
}

async function runWorkerMain(): Promise<void> {
	const workerId = process.env.AQVEN_WORKER_ID;
	const jobId = process.env.AQVEN_JOB_ID;
	const rawAttempt = process.env.AQVEN_JOB_ATTEMPT;
	const parsedAttempt = rawAttempt ? Number(rawAttempt) : Number.NaN;
	const attemptSeq =
		Number.isInteger(parsedAttempt) && parsedAttempt > 0
			? parsedAttempt
			: undefined;
	const dbUrl =
		process.env.AQVEN_DB_URL ?? process.env.PLATFORM_DB_URL ?? DEFAULT_DB_URL;
	const workspaceRoot = path.resolve(
		process.env.AQVEN_WORKSPACE_ROOT ?? process.cwd(),
	);

	if (!workerId || !jobId) {
		throw new RuntimeConfigError(
			"Worker Pod requires AQVEN_WORKER_ID and AQVEN_JOB_ID environment variables",
		);
	}

	const controllerClient = ControllerClient.fromEnv();
	const remoteQueue = createRemoteLlmQueueFromEnv();
	const dbClient = await createPlatformDb(dbUrl);
	const jobStore = new JobStore(dbClient);
	const pauseGate = new PauseGate(jobId);

	const activeRunIds = new Set<string>();
	let currentRunId: string | undefined;
	let activeRuntime = null as ProbeRuntime | null;
	let aborting = false;

	const applyDirective = (
		directive: WorkerHeartbeatDirective | undefined,
		specGeneration?: number,
	): void => {
		if (!directive || directive === "ok") return;
		if (directive === "pause") {
			pauseGate.pause(specGeneration);
			sidecar.setPhase("paused");
		} else if (directive === "unpause") {
			pauseGate.unpause(specGeneration);
			sidecar.setPhase("running");
		} else if (directive === "abort") {
			void handleAbort("fenced or cancelled by controller directive");
		}
	};

	const sidecar = startHeartbeatSidecar({
		workerId,
		jobId,
		attemptSeq,
		controllerEndpoint: process.env.AQVEN_CONTROLLER_ENDPOINT,
		authToken: process.env.AQVEN_CONTROLLER_TOKEN,
		intervalMs: HEARTBEAT_SIDECAR_INTERVAL_MS,
		onDirective: applyDirective,
	});

	if (remoteQueue) {
		instrumentRemoteQueueWithPauseAndProgress(remoteQueue, pauseGate, sidecar);
	}

	const sendEvent = async (
		msg: WorkerToControllerIpcMessage,
		requireAck = false,
	): Promise<void> => {
		const stamped: WorkerToControllerIpcMessage =
			attemptSeq !== undefined ? { ...msg, attemptSeq } : msg;
		if (requireAck && controllerClient) {
			const ack = await controllerClient.postWorkerEvent(stamped);
			applyDirective(ack?.directive, ack?.specGeneration);
			return;
		}
		if (typeof process.send === "function") {
			try {
				process.send(stamped);
				return;
			} catch {
				// Fall through to HTTP RPC
			}
		}
		if (controllerClient) {
			const ack = await controllerClient
				.postWorkerEvent(stamped)
				.catch(() => null);
			if (ack) {
				applyDirective(ack.directive, ack.specGeneration);
			}
		}
	};

	const handleAbort = async (reason = "aborted"): Promise<void> => {
		if (aborting) return;
		aborting = true;
		pauseGate.abort(reason);
		await sidecar.stop();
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
		if (msg.type === "pause") {
			applyDirective("pause", msg.specGeneration);
		} else if (msg.type === "unpause") {
			applyDirective("unpause", msg.specGeneration);
		} else if (msg.type === "abort") {
			void handleAbort(msg.reason ?? "aborted by controller");
		}
	});
	process.on("SIGTERM", () => {
		void handleAbort("SIGTERM");
	});
	process.on("SIGINT", () => {
		void handleAbort("SIGINT");
	});

	try {
		const job = await jobStore.getJobWithSpec(jobId);
		if (!job) {
			throw new RuntimeStateError(
				`Orchestrator job "${jobId}" not found in database`,
			);
		}
		if (attemptSeq !== undefined && job.attemptSeq > attemptSeq) {
			// Newer replacement pod already claimed this job — exit immediately without side effects
			await sidecar.stop();
			return;
		}
		if (job.desiredState === "cancelled") {
			await handleAbort("cancelled before start");
			return;
		}
		if (job.desiredState === "paused") {
			applyDirective("pause", job.specGeneration);
		} else {
			sidecar.setPhase("running");
		}

		const initSeq = sidecar.bumpProgress();
		await sendEvent(
			{
				type: "heartbeat",
				workerId,
				jobId,
				activeRunIds: [],
				progressMade: true,
				progressSeq: initSeq,
				phaseHint: pauseGate.isPaused() ? "paused" : "running",
			},
			true,
		);

		const outcome = await executeJobSpec(job, {
			dbClient,
			dbUrl,
			workspaceRoot,
			remoteQueue,
			pauseGate,
			setRuntime: (rt) => {
				activeRuntime = rt;
				if (!rt) return;

				const origStartPipelineRun = rt.journal.startPipelineRun.bind(
					rt.journal,
				);
				rt.journal.startPipelineRun = async (pipelineArgs) => {
					await pauseGate.waitIfPaused();
					const pipelineRunId = await origStartPipelineRun(pipelineArgs);
					sidecar.bumpProgress();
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
					await pauseGate.waitIfPaused();
					const runId = await origStartRun(startArgs);
					currentRunId = runId;
					activeRunIds.add(runId);
					sidecar.setActiveRunIds([...activeRunIds]);
					sidecar.bumpProgress();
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

				const origFinishRun = rt.journal.finishRun.bind(rt.journal);
				rt.journal.finishRun = async (runId, status, opts) => {
					await origFinishRun(runId, status, opts);
					activeRunIds.delete(runId);
					sidecar.setActiveRunIds([...activeRunIds]);
					sidecar.bumpProgress();
				};

				const origStartStep = rt.journal.startStep.bind(rt.journal);
				rt.journal.startStep = async (stepArgs) => {
					await pauseGate.waitIfPaused();
					const stepRowId = await origStartStep(stepArgs);
					sidecar.bumpProgress();
					return stepRowId;
				};

				const origFinishStep = rt.journal.finishStep.bind(rt.journal);
				rt.journal.finishStep = async (stepRowId, status, opts) => {
					await origFinishStep(stepRowId, status, opts);
					sidecar.bumpProgress();
				};

				const origStartAttempt = rt.journal.startAttempt.bind(rt.journal);
				rt.journal.startAttempt = async (attemptArgs) => {
					await pauseGate.waitIfPaused();
					const attemptId = await origStartAttempt(attemptArgs);
					sidecar.bumpProgress();
					return attemptId;
				};

				const origCompleteAttempt = rt.journal.completeAttempt.bind(rt.journal);
				rt.journal.completeAttempt = async (attemptId, attemptOutcome) => {
					await origCompleteAttempt(attemptId, attemptOutcome);
					sidecar.bumpProgress();
				};

				const origFailAttempt = rt.journal.failAttempt.bind(rt.journal);
				rt.journal.failAttempt = async (
					attemptId,
					status,
					errText,
					detailsJson,
				) => {
					await origFailAttempt(attemptId, status, errText, detailsJson);
					sidecar.bumpProgress();
				};

				const origStartPipelineStage = rt.journal.startPipelineStage.bind(
					rt.journal,
				);
				rt.journal.startPipelineStage = async (stageArgs) => {
					await pauseGate.waitIfPaused();
					await origStartPipelineStage(stageArgs);
					sidecar.bumpProgress();
				};

				const origFinishPipelineStage = rt.journal.finishPipelineStage.bind(
					rt.journal,
				);
				rt.journal.finishPipelineStage = async (stageArgs) => {
					await origFinishPipelineStage(stageArgs);
					sidecar.bumpProgress();
				};
			},
			getRunId: () => currentRunId,
			bindIdentifiers: async (ids) => {
				if (ids.runId) {
					currentRunId = ids.runId;
					activeRunIds.add(ids.runId);
					sidecar.setActiveRunIds([...activeRunIds]);
				}
				sidecar.bumpProgress();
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
			const isTransientNetOutcome =
				outcome.phase === "failed" &&
				Boolean(outcome.error && isNetworkConnectivityError(outcome.error));
			await sendEvent(
				{
					type: "completed",
					workerId,
					jobId,
					phase: outcome.phase,
					...(outcome.result !== undefined ? { result: outcome.result } : {}),
					...(outcome.error ? { error: outcome.error } : {}),
					...(isTransientNetOutcome ? { transientInfraError: true } : {}),
				},
				true,
			);
		}
	} catch (error) {
		if (!aborting) {
			if (isJobCancelledError(error)) {
				await sendEvent(
					{
						type: "completed",
						workerId,
						jobId,
						phase: "cancelled",
						error: error.message,
					},
					true,
				).catch(() => {});
				return;
			}
			const message = error instanceof Error ? error.message : String(error);
			if (isNetworkConnectivityError(error)) {
				await sendEvent(
					{
						type: "completed",
						workerId,
						jobId,
						phase: "failed",
						error: message,
						transientInfraError: true,
					},
					true,
				).catch(() => {});
				return;
			}
			const classified = classifyPermanentJobError(error);
			if (classified.permanent) {
				await sendEvent(
					{
						type: "completed",
						workerId,
						jobId,
						phase: "failed",
						error: message,
						...(classified.code ? { errorCode: classified.code } : {}),
					},
					true,
				);
			} else {
				// Recoverable runtime / SQLite / transient worker crash:
				// rethrow so the worker exits non-zero (code 1) and `Reconciler.handleWorkerExit`
				// transitions the job into `CrashLoopBackOff` for automatic checkpoint resume!
				throw error;
			}
		}
	} finally {
		await sidecar.stop();
		if (activeRuntime) {
			await activeRuntime.close().catch(() => {});
			activeRuntime = null;
		}
		remoteQueue?.close();
		controllerClient?.close();
		dbClient.close();
	}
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
}
