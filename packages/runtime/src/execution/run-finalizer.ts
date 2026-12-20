/**
 * Run execution & finalization lifecycle:
 * - PID execution lease acquisition, heartbeat, and guaranteed release
 * - Durable `suspended` checkpoint verification and HITL `journal.suspendRun`
 * - Durable `completed` checkpoint verification, `.aqven/runs` file + artifact persistence
 * - `probe.evaluate` execution, check gating, iteration delta recording, and `lifecycle.runCompleted`
 */
import { type ResolvedPolicy, contentHash, withScope } from "@aqven/core";
import type { Journal, RunStatus } from "@aqven/journal";
import type { Client } from "@libsql/client";
import { type AqvenConfig, type Embedder, projectEmbedderOf } from "../config";
import { RuntimeStateError } from "../errors";
import { type LifecycleRegistry, createCachedEmbedder } from "../lifecycle";
import type { PlatformWorkflowMemory } from "../workflow-memory";
import { type RestartLease, acquireRestartLease } from "./lease";
import {
	type DurableExecutionResult,
	type DurableWorkflow,
	type ProbeDefinition,
	type ProbeRuntimeOptions,
	type RunSummary,
	errorMessage,
	isPlainRecord,
	writeRunFile,
} from "./types";

export interface ActiveRunTracker {
	get(): string | null;
	set(runId: string | null): void;
}

export interface RunFinalizerDeps {
	dbUrl: string;
	client: Client;
	journal: Journal;
	workflowMemory: PlatformWorkflowMemory;
	lifecycle: LifecycleRegistry;
	projectConfig?: AqvenConfig;
	probesDir?: string;
	resourceOverrides?: ProbeRuntimeOptions["resources"];
	stabilityOverrides?: ProbeRuntimeOptions["stability"];
	maxInFlightWindow: number;
	waitForBackpressure: () => Promise<void>;
	wrapEmbedderForQueue: (embedder: Embedder) => Embedder;
	activeRunTracker: ActiveRunTracker;
}

export interface ExecuteAndFinalizeArgs {
	probe: ProbeDefinition;
	workflow?: DurableWorkflow;
	runId: string;
	probeHash: string;
	policy: ResolvedPolicy;
	input?: unknown;
	execute: () => Promise<DurableExecutionResult>;
	reuseResultArtifact?: boolean;
	skipLifecycleHooks?: boolean;
	previousActiveRunId?: string | null;
	retryStartedAt?: string;
	afterStepRowId?: number;
	executionLease?: RestartLease;
	alreadyLeased?: boolean;
}

export function createRunFinalizer(deps: RunFinalizerDeps): {
	executeAndFinalize: (args: ExecuteAndFinalizeArgs) => Promise<RunSummary>;
} {
	const {
		dbUrl,
		client,
		journal,
		workflowMemory,
		lifecycle,
		projectConfig,
		probesDir,
		resourceOverrides,
		stabilityOverrides,
		maxInFlightWindow,
		waitForBackpressure,
		wrapEmbedderForQueue,
		activeRunTracker,
	} = deps;

	async function executeAndFinalize(
		args: ExecuteAndFinalizeArgs,
	): Promise<RunSummary> {
		const { probe, runId, probeHash, policy } = args;
		const ownedLease =
			args.executionLease ??
			(args.alreadyLeased
				? undefined
				: await acquireRestartLease(client, runId));
		let finalizedResult: unknown;

		const finalize = async (
			status: RunStatus,
			error?: string,
		): Promise<RunSummary> => {
			const stats = await journal.runStats(runId);
			await journal.finishRun(runId, status as "done" | "error" | "aborted", {
				stats,
				error,
			});
			if (status === "done") {
				await journal.recordIterationDelta(runId, probe.id, probeHash);
			}
			// Reporting hooks must never alter terminal run status; log hook errors separately.
			if (!args.skipLifecycleHooks) {
				try {
					await lifecycle.runCompleted(
						{ runId, probeId: probe.id },
						{
							client,
							...(projectConfig ? { config: projectConfig } : {}),
							probes: new Map([[probe.id, { definition: probe }]]),
							...(probesDir && !stabilityOverrides
								? {
										recomputeWorker: {
											dbUrl,
											probeDir: probesDir,
										},
									}
								: {}),
						},
					);
				} catch (hookError) {
					console.error(
						`[lifecycle] runCompleted hook failed for run ${runId}: ${errorMessage(hookError)}`,
					);
				}
			}
			if (activeRunTracker.get() === runId) {
				activeRunTracker.set(args.previousActiveRunId ?? null);
			}
			const rateLimitRows = await client.execute({
				sql: "SELECT COUNT(*) AS count FROM run_events WHERE run_id = ? AND type = 'llm_retry' AND json_extract(payload_json, '$.class') = 'rate_limited'",
				args: [runId],
			});
			const rateLimitedRetries = Number(rateLimitRows.rows[0]?.count ?? 0);
			return {
				runId,
				probeHash,
				status,
				...(finalizedResult !== undefined ? { result: finalizedResult } : {}),
				error,
				...(rateLimitedRetries > 0 ? { rateLimitedRetries } : {}),
			};
		};

		let settledExecutionId: string | undefined;
		let isSuspended = false;
		try {
			const result = await withScope(
				{
					runId,
					policy,
					journal,
					waitForBackpressure,
					maxInFlightWindow,
				},
				args.execute,
			);
			settledExecutionId = result?.executionId;

			if (result?.status === "suspended") {
				const persistedStatus = await workflowMemory.getExecutionStatus(
					result.executionId,
					{ requireInput: true },
				);
				if (persistedStatus !== "suspended") {
					return await finalize(
						"error",
						`workflow ${result.executionId} suspended without durable checkpoint (persisted=${String(persistedStatus)})`,
					);
				}
				const stepIndex = result.suspension?.stepIndex;
				const stepId =
					typeof stepIndex === "number" && args.workflow
						? args.workflow.steps[stepIndex]?.id
						: undefined;
				const suspendData = result.suspension?.suspendData;
				const dataRecord = isPlainRecord(suspendData) ? suspendData : undefined;
				const reasonCode =
					typeof dataRecord?.reasonCode === "string"
						? dataRecord.reasonCode
						: undefined;
				const stageId =
					typeof dataRecord?.stageId === "string" ? dataRecord.stageId : stepId;
				const availableActions = Array.isArray(dataRecord?.availableActions)
					? dataRecord.availableActions.filter(
							(item): item is string => typeof item === "string",
						)
					: undefined;
				const rawReason = result.suspension?.reason;
				const payloadReason =
					typeof dataRecord?.suspendReason === "string" &&
					dataRecord.suspendReason.trim().length > 0
						? dataRecord.suspendReason.trim()
						: typeof dataRecord?.reason === "string" &&
								dataRecord.reason.trim().length > 0
							? dataRecord.reason.trim()
							: undefined;
				const effectiveReason =
					rawReason && rawReason !== "Step suspended during execution"
						? rawReason
						: (payloadReason ?? rawReason);
				const stats = await journal.runStats(runId);
				const suspension = await journal.suspendRun(
					runId,
					{
						...(stepId ? { stepId } : {}),
						...(stageId ? { stageId } : {}),
						...(effectiveReason ? { reason: effectiveReason } : {}),
						...(reasonCode ? { reasonCode } : {}),
						...(suspendData !== undefined ? { suspendData } : {}),
						...(availableActions ? { availableActions } : {}),
						...(typeof dataRecord?.childExecutionId === "string"
							? { childExecutionId: dataRecord.childExecutionId }
							: {}),
						...(typeof dataRecord?.childWorkflowId === "string"
							? { childWorkflowId: dataRecord.childWorkflowId }
							: {}),
					},
					{ stats },
				);
				if (activeRunTracker.get() === runId) {
					activeRunTracker.set(args.previousActiveRunId ?? null);
				}
				isSuspended = true;
				return {
					runId,
					probeHash,
					status: "suspended",
					suspension,
				};
			}

			const resultStatus =
				result && typeof result === "object" && "status" in result
					? String((result as { status?: unknown }).status ?? "")
					: "";
			const resultError =
				result && typeof result === "object" && "error" in result
					? (result as { error?: unknown }).error
					: undefined;
			if (
				(resultStatus === "failed" ||
					resultStatus === "error" ||
					resultStatus === "cancelled") &&
				resultError != null
			) {
				return await finalize("error", errorMessage(resultError));
			}

			const outputPayload =
				result && typeof result === "object" && "result" in result
					? (result as { result: unknown }).result
					: result;
			if (outputPayload == null) {
				const failedSteps = await client.execute(
					args.afterStepRowId !== undefined
						? {
								sql: `SELECT step_id, COALESCE(NULLIF(TRIM(error), ''), 'step failed') AS err
								      FROM steps
								      WHERE run_id = ?
								        AND superseded_by_pass_id IS NULL
								        AND status = 'error'
								        AND rowid > ?`,
								args: [runId, args.afterStepRowId],
							}
						: args.retryStartedAt
							? {
									sql: `SELECT step_id, COALESCE(NULLIF(TRIM(error), ''), 'step failed') AS err
									      FROM steps
									      WHERE run_id = ?
									        AND superseded_by_pass_id IS NULL
									        AND status = 'error'
									        AND started_at >= ?`,
									args: [runId, args.retryStartedAt],
								}
							: {
									sql: `SELECT step_id, COALESCE(NULLIF(TRIM(error), ''), 'step failed') AS err
									      FROM steps
									      WHERE run_id = ?
									        AND superseded_by_pass_id IS NULL
									        AND status = 'error'`,
									args: [runId],
								},
				);
				const detail = failedSteps.rows
					.map((row) => `${row.step_id}: ${row.err}`)
					.join("; ");
				return await finalize(
					"error",
					`workflow produced no result${detail ? ` — failed steps: ${detail}` : ""}`,
				);
			}

			const persistedStatus = await workflowMemory.getExecutionStatus(
				result.executionId,
				{ requireInput: true },
			);
			if (result.status !== "completed" || persistedStatus !== "completed") {
				return await finalize(
					"error",
					`workflow ${result.executionId} is not resumeCapable: durable terminal state was not persisted`,
				);
			}

			const existingResult = args.reuseResultArtifact
				? await journal.getArtifact(runId, "result")
				: undefined;
			if (
				existingResult !== undefined &&
				contentHash(existingResult) !== contentHash(outputPayload)
			) {
				throw new RuntimeStateError(
					`recovery result mismatch for run ${runId}: existing artifact differs from durable output`,
				);
			}
			finalizedResult = outputPayload;
			await writeRunFile(probe.id, runId, "result", outputPayload);
			if (existingResult === undefined) {
				await journal.addArtifact(runId, "result", outputPayload);
			}
			await journal.setRunStatus(runId, "evaluating");

			const evaluateInput =
				args.input !== undefined
					? args.input
					: (await workflowMemory.getWorkflowState(result.executionId))?.input;
			if (probe.evaluate) {
				const rawEvaluateEmbedderInput =
					probe.stability?.embedder ??
					resourceOverrides?.embedder ??
					stabilityOverrides?.embedder ??
					projectConfig?.resources?.embedder;
				const resolvedEvaluateEmbedder = projectEmbedderOf(
					undefined,
					rawEvaluateEmbedderInput,
				);
				const evaluateEmbedder = resolvedEvaluateEmbedder
					? createCachedEmbedder(
							client,
							wrapEmbedderForQueue(resolvedEvaluateEmbedder),
							resourceOverrides?.cache ?? stabilityOverrides?.cache,
						)
					: undefined;
				await probe.evaluate({
					journal,
					runId,
					result: outputPayload,
					input: evaluateInput,
					...(evaluateEmbedder ? { embedder: evaluateEmbedder } : {}),
				});
			}

			const checks = await journal.listChecks(runId);
			const failed = checks.filter((check) => check.status !== "passed");
			if (failed.length > 0) {
				return await finalize(
					"error",
					`checks failed: ${failed.map((check) => check.name).join(", ")}`,
				);
			}
			return await finalize("done");
		} catch (error) {
			return await finalize("error", errorMessage(error));
		} finally {
			if (ownedLease) {
				await ownedLease.release().catch(() => {});
			}
			if (!isSuspended) {
				workflowMemory.releaseExecution(runId);
				if (settledExecutionId && settledExecutionId !== runId) {
					workflowMemory.releaseExecution(settledExecutionId);
				}
			}
		}
	}

	return { executeAndFinalize };
}
