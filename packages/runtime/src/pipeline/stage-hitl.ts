import { withScope } from "@aqven/core";
import type { CheckStatus, PipelineExecutionMode } from "@aqven/db";
import type { RunSuspensionSnapshot } from "@aqven/journal";
import { WorkflowRegistry } from "@voltagent/core";
import { RuntimeStateError } from "../errors";
import type { OperatorGuidance } from "../operator-guidance";
import {
	type DurablePendingCheckFailure,
	type DurablePipelineItemState,
	type PipelineDefinition,
	StageBlockedError,
	type StageRunnerContext,
	isPlainRecord,
} from "./types";

export interface ProbeStageRawContext {
	data: unknown;
	initialInput: unknown;
	steps: Record<string, unknown>;
	resumeData?: unknown;
	state?: {
		executionId?: string;
		workflowState?: DurablePipelineItemState;
	};
	setWorkflowState?: (
		updater: (
			prev: DurablePipelineItemState | undefined,
		) => DurablePipelineItemState,
	) => void;
	suspend: (reason?: string, suspendData?: unknown) => Promise<never>;
}

export interface PriorCheckFailureTelemetry {
	durationMs: number;
	inputTokens: number;
	outputTokens: number;
	costUsd: number;
}

export async function handlePendingCheckFailureResume(params: {
	pendingCheck: DurablePendingCheckFailure;
	rawCtx: ProbeStageRawContext;
	wfState: DurablePipelineItemState;
	runnerCtx: StageRunnerContext | undefined;
	runId: string;
	activeItemKey: string;
	stageId: string;
	probeId: string;
	persistCompleted: (skipped?: boolean) => void;
}): Promise<
	| { settled: true; output: unknown }
	| {
			settled: false;
			retryOperatorGuidance: OperatorGuidance;
			priorAccum: PriorCheckFailureTelemetry;
	  }
> {
	const {
		pendingCheck,
		rawCtx,
		wfState,
		runnerCtx,
		runId,
		activeItemKey,
		stageId,
		probeId,
		persistCompleted,
	} = params;
	const resumeRec = isPlainRecord(rawCtx.resumeData) ? rawCtx.resumeData : {};
	const action =
		typeof resumeRec.action === "string" ? resumeRec.action : undefined;
	const failedChecksFromPending = pendingCheck.stageChecks.filter(
		(c) => c.status === "failed",
	);
	const failedNames = failedChecksFromPending.map((c) => c.name);
	rawCtx.setWorkflowState?.((prev) => {
		const { [stageId]: _cleared, ...nextPending } =
			prev?.pendingCheckFailures ?? {};
		if (action === "retry_with_note") {
			const { [stageId]: _clearedChild, ...nextSuspended } =
				prev?.suspendedChildExecutions ?? {};
			return {
				...(prev ?? {}),
				pendingCheckFailures: nextPending,
				suspendedChildExecutions: nextSuspended,
			};
		}
		return { ...(prev ?? {}), pendingCheckFailures: nextPending };
	});

	if (action === "continue" || resumeRec.proceed === true) {
		const pendingArtifactKey = `${stageId}::__pending_output`;
		const resolvedPendingOutput =
			pendingCheck.stageOutput !== undefined
				? pendingCheck.stageOutput
				: runnerCtx
					? await runnerCtx.runtime.journal.getArtifact(
							runId,
							pendingArtifactKey,
						)
					: undefined;
		if (runnerCtx) {
			await runnerCtx.runtime.client.execute({
				sql: "DELETE FROM artifacts WHERE run_id = ? AND name = ?",
				args: [runId, pendingArtifactKey],
			});
			await runnerCtx.runtime.journal.finishPipelineStage({
				pipelineRunId: runnerCtx.pipelineRunId,
				runId,
				itemKey: activeItemKey,
				stageId,
				nodeKind: "probe",
				probeId,
				status: "done",
				checks: pendingCheck.stageChecks,
				metrics: pendingCheck.stageMetrics,
				durationMs: pendingCheck.durationMs,
				inputTokens: pendingCheck.inputTokens,
				outputTokens: pendingCheck.outputTokens,
				costUsd: pendingCheck.costUsd,
			});
		}
		persistCompleted(false);
		return { settled: true, output: resolvedPendingOutput };
	}

	if (action === "retry_with_note") {
		const rawNote =
			typeof resumeRec.note === "string" && resumeRec.note.trim().length > 0
				? resumeRec.note.trim()
				: typeof resumeRec.comment === "string" &&
						resumeRec.comment.trim().length > 0
					? resumeRec.comment.trim()
					: typeof resumeRec.guidance === "string" &&
							resumeRec.guidance.trim().length > 0
						? resumeRec.guidance.trim()
						: "";
		const retryOperatorGuidance: OperatorGuidance = {
			note: rawNote,
			stageId,
			priorReason:
				failedNames.length > 0
					? `Stage "${stageId}" failed checks: ${failedNames.join(", ")}`
					: `Stage "${stageId}" failed validation checks`,
			failedChecks: failedChecksFromPending.map((c) => ({
				name: c.name,
				...(c.details !== undefined ? { details: c.details } : {}),
			})),
		};
		const staleChildId =
			wfState.suspendedChildExecutions?.[stageId]?.childExecutionId;
		if (staleChildId) {
			runnerCtx?.runtime.releaseExecution?.(staleChildId);
		}
		runnerCtx?.runtime.releaseExecution?.(`${runId}::stage::${stageId}`);
		if (runnerCtx) {
			await runnerCtx.runtime.client.execute({
				sql: "DELETE FROM artifacts WHERE run_id = ? AND name LIKE ?",
				args: [runId, `${stageId}::%`],
			});
			await runnerCtx.runtime.journal.supersedeStages?.({
				runId,
				stageIds: [stageId],
			});
		}
		return {
			settled: false,
			retryOperatorGuidance,
			priorAccum: {
				durationMs: pendingCheck.durationMs,
				inputTokens: pendingCheck.inputTokens,
				outputTokens: pendingCheck.outputTokens,
				costUsd: pendingCheck.costUsd,
			},
		};
	}

	if (runnerCtx) {
		await runnerCtx.runtime.journal.finishPipelineStage({
			pipelineRunId: runnerCtx.pipelineRunId,
			runId,
			itemKey: activeItemKey,
			stageId,
			nodeKind: "probe",
			probeId,
			status: "blocked",
			checks: pendingCheck.stageChecks,
			metrics: pendingCheck.stageMetrics,
			error: `Blocked by HITL decision after failed checks: ${failedNames.join(", ")}`,
			durationMs: pendingCheck.durationMs,
			inputTokens: pendingCheck.inputTokens,
			outputTokens: pendingCheck.outputTokens,
			costUsd: pendingCheck.costUsd,
		});
	}
	throw new StageBlockedError(stageId, failedNames);
}

export async function handleUniversalStageSkipOrAbort(params: {
	resumeData: unknown;
	runnerCtx: StageRunnerContext | undefined;
	runId: string;
	activeItemKey: string;
	stageId: string;
	probeId: string;
}): Promise<void> {
	if (params.resumeData === undefined) return;
	const resumeRec = isPlainRecord(params.resumeData) ? params.resumeData : {};
	if (resumeRec.action !== "skip_item" && resumeRec.action !== "abort_item") {
		return;
	}
	if (params.runnerCtx) {
		await params.runnerCtx.runtime.journal.finishPipelineStage({
			pipelineRunId: params.runnerCtx.pipelineRunId,
			runId: params.runId,
			itemKey: params.activeItemKey,
			stageId: params.stageId,
			nodeKind: "probe",
			probeId: params.probeId,
			status: "blocked",
			error: `Item halted by HITL action "${String(resumeRec.action)}"`,
		});
	}
	throw new StageBlockedError(
		params.stageId,
		[String(resumeRec.action)],
		`Item halted at "${params.stageId}" by HITL action "${String(resumeRec.action)}"`,
	);
}

export async function maybeAutoResumeSuspendedChild<
	TExecRes extends {
		status: string;
		executionId: string;
		suspension?: { reason?: string; suspendData?: unknown; stepIndex?: number };
	},
>(params: {
	execRes: TExecRes;
	mode: PipelineExecutionMode;
	pipeline: PipelineDefinition;
	wfState: DurablePipelineItemState;
	stageId: string;
	stageWorkflowId: string;
	activeItemKey: string;
	activeItemLabel: string;
	scope: Parameters<typeof withScope>[0];
	setWorkflowState: ProbeStageRawContext["setWorkflowState"];
}): Promise<TExecRes> {
	const {
		execRes,
		mode,
		pipeline,
		wfState,
		stageId,
		stageWorkflowId,
		activeItemKey,
		activeItemLabel,
		scope,
		setWorkflowState,
	} = params;
	if (
		execRes.status !== "suspended" ||
		mode !== "auto" ||
		pipeline.execution?.autoResumeData === undefined ||
		wfState.autoResumedStages?.[stageId]
	) {
		return execRes;
	}
	setWorkflowState?.((prev) => ({
		...(prev ?? {}),
		autoResumedStages: {
			...(prev?.autoResumedStages ?? {}),
			[stageId]: true,
		},
	}));
	const rawAutoSuspend = execRes.suspension?.suspendData;
	const rawAutoRec = isPlainRecord(rawAutoSuspend) ? rawAutoSuspend : undefined;
	const snap: RunSuspensionSnapshot = {
		stageId,
		...(execRes.suspension?.reason
			? { reason: execRes.suspension.reason }
			: {}),
		...(typeof rawAutoRec?.reasonCode === "string"
			? { reasonCode: rawAutoRec.reasonCode }
			: {}),
		...(rawAutoSuspend !== undefined ? { suspendData: rawAutoSuspend } : {}),
		...(Array.isArray(rawAutoRec?.availableActions)
			? {
					availableActions: rawAutoRec.availableActions.filter(
						(a): a is string => typeof a === "string",
					),
				}
			: {}),
		suspendedAt: new Date().toISOString(),
	};
	const autoPayload =
		typeof pipeline.execution.autoResumeData === "function"
			? await pipeline.execution.autoResumeData(snap, {
					key: activeItemKey,
					label: activeItemLabel,
				})
			: pipeline.execution.autoResumeData;
	return withScope(scope, async () => {
		const resumed =
			await WorkflowRegistry.getInstance().resumeSuspendedWorkflow(
				stageWorkflowId,
				execRes.executionId,
				autoPayload ?? {},
			);
		if (!resumed) {
			throw new RuntimeStateError(
				`Failed to auto-resume suspended stage "${stageId}" (${execRes.executionId})`,
			);
		}
		return resumed as unknown as TExecRes;
	});
}

export async function suspendForChildWorkflow(params: {
	rawCtx: ProbeStageRawContext;
	runnerCtx: StageRunnerContext;
	runId: string;
	activeItemKey: string;
	stageId: string;
	probeId: string;
	stageWorkflow: { id: string; steps: ReadonlyArray<{ id?: string }> };
	execRes: {
		executionId: string;
		suspension?: { reason?: string; suspendData?: unknown; stepIndex?: number };
	};
	telemetry: PriorCheckFailureTelemetry;
}): Promise<never> {
	const {
		rawCtx,
		runnerCtx,
		runId,
		activeItemKey,
		stageId,
		probeId,
		stageWorkflow,
		execRes,
		telemetry,
	} = params;
	rawCtx.setWorkflowState?.((prev) => ({
		...(prev ?? {}),
		suspendedChildExecutions: {
			...(prev?.suspendedChildExecutions ?? {}),
			[stageId]: {
				childWorkflowId: stageWorkflow.id,
				childExecutionId: execRes.executionId,
			},
		},
	}));
	const rawSuspend = execRes.suspension?.suspendData;
	const rawRec = isPlainRecord(rawSuspend) ? rawSuspend : undefined;
	const reasonCode =
		typeof rawRec?.reasonCode === "string" ? rawRec.reasonCode : undefined;
	const availableActions = Array.isArray(rawRec?.availableActions)
		? rawRec.availableActions.filter((a): a is string => typeof a === "string")
		: undefined;
	const stepIdx = execRes.suspension?.stepIndex;
	const childStepId =
		typeof stepIdx === "number" ? stageWorkflow.steps[stepIdx]?.id : undefined;
	const snapshot: RunSuspensionSnapshot = {
		stepId: childStepId ?? stageId,
		stageId,
		reason: execRes.suspension?.reason ?? `Stage "${stageId}" suspended`,
		...(reasonCode ? { reasonCode } : {}),
		...(rawSuspend !== undefined ? { suspendData: rawSuspend } : {}),
		...(availableActions ? { availableActions } : {}),
		suspendedAt: new Date().toISOString(),
		childWorkflowId: stageWorkflow.id,
		childExecutionId: execRes.executionId,
	};
	await runnerCtx.runtime.journal.finishPipelineStage({
		pipelineRunId: runnerCtx.pipelineRunId,
		runId,
		itemKey: activeItemKey,
		stageId,
		nodeKind: "probe",
		probeId,
		status: "suspended",
		suspend: snapshot,
		durationMs: telemetry.durationMs,
		inputTokens: telemetry.inputTokens,
		outputTokens: telemetry.outputTokens,
		costUsd: telemetry.costUsd,
	});
	return await rawCtx.suspend(snapshot.reason, {
		...(rawRec ?? (rawSuspend !== undefined ? { value: rawSuspend } : {})),
		stageId,
		suspendReason: snapshot.reason,
		childWorkflowId: stageWorkflow.id,
		childExecutionId: execRes.executionId,
		...(reasonCode ? { reasonCode } : {}),
		...(availableActions ? { availableActions } : {}),
	});
}

export async function suspendForStageCheckFailure(params: {
	rawCtx: ProbeStageRawContext;
	runnerCtx: StageRunnerContext;
	runId: string;
	activeItemKey: string;
	stageId: string;
	probeId: string;
	stageOutput: unknown;
	stageChecks: Array<{ name: string; status: CheckStatus; details?: unknown }>;
	failedChecks: Array<{ name: string; status: CheckStatus; details?: unknown }>;
	stageMetrics: Record<string, unknown>;
	telemetry: PriorCheckFailureTelemetry;
}): Promise<never> {
	const {
		rawCtx,
		runnerCtx,
		runId,
		activeItemKey,
		stageId,
		probeId,
		stageOutput,
		stageChecks,
		failedChecks,
		stageMetrics,
		telemetry,
	} = params;
	const failedNames = failedChecks.map((c) => c.name);
	const checkFailedActions = ["retry_with_note", "continue", "block"];
	const pendingArtifactKey = `${stageId}::__pending_output`;
	await runnerCtx.runtime.client.execute({
		sql: "DELETE FROM artifacts WHERE run_id = ? AND name = ?",
		args: [runId, pendingArtifactKey],
	});
	await runnerCtx.runtime.journal.addArtifact(
		runId,
		pendingArtifactKey,
		stageOutput,
	);
	rawCtx.setWorkflowState?.((prev) => ({
		...(prev ?? {}),
		pendingCheckFailures: {
			...(prev?.pendingCheckFailures ?? {}),
			[stageId]: {
				stageChecks,
				stageMetrics,
				durationMs: telemetry.durationMs,
				inputTokens: telemetry.inputTokens,
				outputTokens: telemetry.outputTokens,
				costUsd: telemetry.costUsd,
			},
		},
	}));
	const reason = `Stage "${stageId}" failed checks: ${failedNames.join(", ")}`;
	const suspendPayload = {
		stageId,
		reasonCode: "stage_check_failed",
		suspendReason: reason,
		failedChecks,
		availableActions: checkFailedActions,
	};
	await runnerCtx.runtime.journal.finishPipelineStage({
		pipelineRunId: runnerCtx.pipelineRunId,
		runId,
		itemKey: activeItemKey,
		stageId,
		nodeKind: "probe",
		probeId,
		status: "suspended",
		checks: stageChecks,
		metrics: stageMetrics,
		suspend: {
			stepId: stageId,
			stageId,
			reason,
			reasonCode: "stage_check_failed",
			suspendData: suspendPayload,
			availableActions: checkFailedActions,
			suspendedAt: new Date().toISOString(),
		},
		durationMs: telemetry.durationMs,
		inputTokens: telemetry.inputTokens,
		outputTokens: telemetry.outputTokens,
		costUsd: telemetry.costUsd,
	});
	return await rawCtx.suspend(reason, suspendPayload);
}
