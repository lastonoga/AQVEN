import { currentScope } from "@aqven/core";
import type { CheckStatus, StageCheckPolicy } from "@aqven/db";
import type { AttemptStatus, Journal } from "@aqven/journal";
import { createWorkflowChain, isWorkflowControlSignal } from "@aqven/patterns";
import { z } from "zod";
import type { ProbeRuntime } from "../runtime";
import { stripLegacyCompletedOutputs } from "./checkpoint-helper";
import { hydrateStageFromJournal } from "./lazy-steps";
import type {
	DurablePipelineItemState,
	InternalStageOp,
	StageRunnerContext,
} from "./types";

export async function computeStageTelemetrySlice(
	runtime: ProbeRuntime,
	runId: string,
	afterAttemptSeq: number,
): Promise<{
	attempts: {
		total: number;
		ok: number;
		retried: number;
		error: number;
		runaway: number;
	};
	usage: { inputTokens: number; outputTokens: number; cost: number };
	retries: number;
}> {
	const rows = (
		await runtime.client.execute({
			sql: `SELECT status, finish_reason, usage_json
			      FROM attempts
			      WHERE run_id = ? AND attempt_seq > ?`,
			args: [runId, afterAttemptSeq],
		})
	).rows;
	let ok = 0;
	let retried = 0;
	let error = 0;
	let runaway = 0;
	let inputTokens = 0;
	let outputTokens = 0;
	let cost = 0;
	for (const row of rows) {
		const status = String(row.status);
		if (status === "ok") ok += 1;
		else if (status === "retried") retried += 1;
		else if (status === "error") error += 1;
		if (row.finish_reason === "length") runaway += 1;
		if (row.usage_json) {
			try {
				const usage = JSON.parse(String(row.usage_json)) as Record<
					string,
					unknown
				>;
				if (typeof usage.inputTokens === "number")
					inputTokens += usage.inputTokens;
				if (typeof usage.outputTokens === "number")
					outputTokens += usage.outputTokens;
				const raw = usage.raw as { cost?: unknown } | undefined;
				if (raw && typeof raw.cost === "number") cost += raw.cost;
			} catch {
				// ignore malformed usage json
			}
		}
	}
	return {
		attempts: { total: rows.length, ok, retried, error, runaway },
		usage: { inputTokens, outputTokens, cost },
		retries: retried,
	};
}

export function createStageEvaluateJournal(
	baseJournal: Journal,
	stageId: string,
	telemetry: Awaited<ReturnType<typeof computeStageTelemetrySlice>>,
	capturedChecks: Array<{
		name: string;
		status: CheckStatus;
		details?: unknown;
	}>,
	capturedMetrics: Record<string, unknown>,
): Journal {
	return new Proxy(baseJournal, {
		get(target, prop, receiver) {
			if (prop === "addCheck") {
				return async (
					_runId: string,
					name: string,
					status: CheckStatus,
					details?: unknown,
				) => {
					capturedChecks.push({
						name,
						status,
						...(details !== undefined ? { details } : {}),
					});
				};
			}
			if (prop === "setMetric") {
				return async (_runId: string, name: string, value: unknown) => {
					capturedMetrics[name] = value;
				};
			}
			if (prop === "addArtifact") {
				return async (runId: string, name: string, value: unknown) => {
					try {
						await target.addArtifact(runId, `${stageId}::${name}`, value);
					} catch {
						// idempotent on HITL resume
					}
				};
			}
			if (prop === "runStats") {
				return async () => ({
					attempts: telemetry.attempts,
					usage: telemetry.usage,
				});
			}
			if (prop === "countAttempts") {
				return async (_runId: string, status: AttemptStatus) => {
					if (status === "ok") return telemetry.attempts.ok;
					if (status === "retried") return telemetry.attempts.retried;
					if (status === "error") return telemetry.attempts.error;
					return 0;
				};
			}
			if (prop === "countRetries") {
				return async () => telemetry.retries;
			}
			const value = Reflect.get(target, prop, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

export async function executeAndAllStage(params: {
	pipelineId: string;
	runnerCtx: StageRunnerContext | undefined;
	op: Extract<InternalStageOp, { op: "all" }>;
	stageId: string;
	localId: string;
	prefix: string;
	inheritedPolicy: StageCheckPolicy;
	appendSequence: (
		// biome-ignore lint/suspicious/noExplicitAny: dynamic chain construction
		targetChain: any,
		ops: readonly InternalStageOp[],
		prefix?: string,
		inheritedPolicy?: StageCheckPolicy,
	) => void;
	rawCtx: {
		data: unknown;
		initialInput: unknown;
		resumeData?: unknown;
		state?: {
			executionId?: string;
			workflowState?: DurablePipelineItemState;
		};
		setWorkflowState?: (
			u: (p: DurablePipelineItemState | undefined) => DurablePipelineItemState,
		) => void;
		suspend: (reason?: string, suspendData?: unknown) => Promise<never>;
	};
}): Promise<unknown> {
	const {
		pipelineId,
		runnerCtx,
		op,
		stageId,
		localId,
		prefix,
		inheritedPolicy,
		appendSequence,
		rawCtx,
	} = params;
	let liveWorkflowState: DurablePipelineItemState =
		rawCtx.state?.workflowState ?? {};
	const allRunId =
		currentScope()?.runId ?? rawCtx.state?.executionId ?? "unknown-run";
	if (liveWorkflowState.completedStages?.[stageId]) {
		return await hydrateStageFromJournal(
			pipelineId,
			runnerCtx,
			allRunId,
			liveWorkflowState,
			stageId,
		);
	}
	const updateLiveWorkflowState = (
		updater: (
			prev: DurablePipelineItemState | undefined,
		) => DurablePipelineItemState,
	) => {
		liveWorkflowState = updater(liveWorkflowState);
		rawCtx.setWorkflowState?.(updater);
	};

	let suspendedSignal: unknown = null;
	let firstError: unknown = null;
	const branchOutputs: Record<string, unknown> = {};

	await Promise.all(
		Object.entries(op.branches).map(async ([branchKey, branchOps]) => {
			try {
				const branchChain = createWorkflowChain({
					id: `${pipelineId}::${stageId}::${branchKey}`,
					name: `${stageId}.${branchKey}`,
					input: z.any(),
					result: z.any(),
				});
				appendSequence(branchChain, branchOps, prefix, inheritedPolicy);
				const rawSteps = (
					branchChain as unknown as {
						steps: Array<{
							id: string;
							execute: (c: unknown) => Promise<unknown>;
						}>;
					}
				).steps;
				let cursor = rawCtx.data;
				for (const s of rawSteps) {
					const alreadyDone = Boolean(
						liveWorkflowState.completedStages?.[s.id],
					);
					const branchStepRowId =
						!alreadyDone && runnerCtx
							? await runnerCtx.runtime.journal.startStep({
									runId: allRunId,
									stepId: s.id,
									stepType: "probe",
									input: null,
								})
							: undefined;
					try {
						cursor = await s.execute({
							...rawCtx,
							state: {
								...(rawCtx.state ?? {}),
								workflowState: liveWorkflowState,
							},
							setWorkflowState: updateLiveWorkflowState,
							data: cursor,
							getInitData: () => rawCtx.initialInput,
						});
						if (branchStepRowId && runnerCtx) {
							const wasSkipped = Boolean(
								liveWorkflowState.completedStages?.[s.id]?.skipped,
							);
							await runnerCtx.runtime.journal.finishStep(
								branchStepRowId,
								wasSkipped ? "skipped" : "success",
								wasSkipped ? undefined : { output: cursor },
							);
						}
					} catch (stepErr) {
						if (branchStepRowId && runnerCtx) {
							if (isWorkflowControlSignal(stepErr)) {
								await runnerCtx.runtime.journal.finishStep(
									branchStepRowId,
									"suspended",
								);
							} else {
								await runnerCtx.runtime.journal.finishStep(
									branchStepRowId,
									"error",
									{
										error:
											stepErr instanceof Error
												? stepErr.message
												: String(stepErr),
									},
								);
							}
						}
						throw stepErr;
					}
				}
				branchOutputs[branchKey] = cursor;
			} catch (err) {
				if (isWorkflowControlSignal(err)) {
					suspendedSignal ??= err;
					return;
				}
				firstError ??= err;
			}
		}),
	);

	if (suspendedSignal) throw suspendedSignal;
	if (firstError) throw firstError;

	rawCtx.setWorkflowState?.((prev) => ({
		...(prev ?? {}),
		completedStages: {
			...stripLegacyCompletedOutputs(prev?.completedStages),
			[stageId]: { skipped: false },
			...(localId !== stageId
				? { [localId]: { skipped: false, refStepId: stageId } }
				: {}),
		},
	}));
	return branchOutputs;
}
