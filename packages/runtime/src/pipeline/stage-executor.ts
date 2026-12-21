import { randomUUID } from "node:crypto";
import {
	type ResolvedPolicy,
	currentScope,
	resolvePolicy,
	withScope,
} from "@aqven/core";
import type {
	CheckStatus,
	PipelineExecutionMode,
	StageCheckPolicy,
} from "@aqven/db";
import type { Journal } from "@aqven/journal";
import {
	createStepSuspendController,
	isWorkflowControlSignal,
} from "@aqven/patterns";
import { WorkflowRegistry } from "@voltagent/core";
import type { z } from "zod";
import { isBatchPendingSignal, withBatchStageContext } from "../batch-engine";
import { type Embedder, projectEmbedderOf } from "../config";
import { RuntimeStateError } from "../errors";
import { createCachedEmbedder } from "../lifecycle";
import {
	type OperatorGuidance,
	withOperatorGuidance,
} from "../operator-guidance";
import { stripLegacyCompletedOutputs } from "./checkpoint-helper";
import {
	hydrateStageFromJournal,
	resolveStageItemIdentity,
	runWithLazyStepContext,
} from "./lazy-steps";
import {
	type PriorCheckFailureTelemetry,
	type ProbeStageRawContext,
	handlePendingCheckFailureResume,
	handleUniversalStageSkipOrAbort,
	maybeAutoResumeSuspendedChild,
	suspendForChildWorkflow,
	suspendForStageCheckFailure,
} from "./stage-hitl";
import {
	computeStageTelemetrySlice,
	createStageEvaluateJournal,
} from "./stage-telemetry";
import {
	type DurablePipelineItemState,
	type InternalStageOp,
	type PipelineDefinition,
	StageBlockedError,
	type StageRunnerContext,
	type StageWaveItemInfo,
	isPlainRecord,
} from "./types";
import {
	type BatchPassJournalControl,
	cleanupTransientBatchPassSteps,
	createBatchPassJournalProxy,
} from "./wave-barrier";

export * from "./lazy-steps";
export * from "./stage-hitl";
export * from "./stage-telemetry";

export async function executeProbeStage(params: {
	pipeline: PipelineDefinition;
	runnerCtx: StageRunnerContext | undefined;
	op: Extract<InternalStageOp, { op: "probe" }>;
	stageId: string;
	localId: string;
	checkPolicy: StageCheckPolicy;
	mode: PipelineExecutionMode;
	rawCtx: ProbeStageRawContext;
}): Promise<unknown> {
	const {
		pipeline,
		runnerCtx,
		op,
		stageId,
		localId,
		checkPolicy,
		mode,
		rawCtx,
	} = params;
	const wfState: DurablePipelineItemState = rawCtx.state?.workflowState ?? {};
	if (
		wfState.completedStages &&
		Object.values(wfState.completedStages).some(
			(entry) => isPlainRecord(entry) && "output" in entry,
		)
	) {
		wfState.completedStages = stripLegacyCompletedOutputs(
			wfState.completedStages as Record<string, unknown>,
		);
		rawCtx.setWorkflowState?.((prev) => ({
			...(prev ?? {}),
			completedStages: stripLegacyCompletedOutputs(
				prev?.completedStages as Record<string, unknown> | undefined,
			),
		}));
	}

	const runId =
		currentScope()?.runId ?? rawCtx.state?.executionId ?? "unknown-run";
	const {
		itemKey: activeItemKey,
		itemLabel: activeItemLabel,
		itemToken: activeItemToken,
	} = resolveStageItemIdentity(runnerCtx, runId);

	const isInternalBatchResume =
		isPlainRecord(rawCtx.resumeData) &&
		rawCtx.resumeData.__aqvenBatchResume === true;

	if (wfState.completedStages?.[stageId]) {
		runnerCtx?.waveCoordinator?.markStagePassed(activeItemToken, stageId);
		const hydrated = await hydrateStageFromJournal(
			pipeline.id,
			runnerCtx,
			runId,
			wfState,
			stageId,
		);
		const transientHydrationRowId = currentScope()?.stepRowId;
		if (isInternalBatchResume && transientHydrationRowId && runnerCtx) {
			await runnerCtx.runtime.journal.deleteStep?.(transientHydrationRowId);
		}
		return hydrated;
	}

	const policy: ResolvedPolicy = resolvePolicy({
		probe: op.probe.defaultPolicy,
		cli: runnerCtx?.policyOverride,
	});
	const persistCompleted = (skipped = false) => {
		runnerCtx?.waveCoordinator?.markStagePassed(activeItemToken, stageId);
		rawCtx.setWorkflowState?.((prev) => ({
			...(prev ?? {}),
			completedStages: {
				...stripLegacyCompletedOutputs(prev?.completedStages),
				[stageId]: { skipped },
				...(localId !== stageId
					? { [localId]: { skipped, refStepId: stageId } }
					: {}),
			},
		}));
	};

	let retryOperatorGuidance: OperatorGuidance | undefined;
	let priorCheckFailureAccum: PriorCheckFailureTelemetry = {
		durationMs: 0,
		inputTokens: 0,
		outputTokens: 0,
		costUsd: 0,
	};
	const pendingCheck = wfState.pendingCheckFailures?.[stageId];
	if (pendingCheck && rawCtx.resumeData !== undefined) {
		const outcome = await handlePendingCheckFailureResume({
			pendingCheck,
			rawCtx,
			wfState,
			runnerCtx,
			runId,
			activeItemKey,
			stageId,
			probeId: op.probe.id,
			persistCompleted,
		});
		if (outcome.settled) return outcome.output;
		retryOperatorGuidance = outcome.retryOperatorGuidance;
		priorCheckFailureAccum = outcome.priorAccum;
	}

	await handleUniversalStageSkipOrAbort({
		resumeData: rawCtx.resumeData,
		runnerCtx,
		runId,
		activeItemKey,
		stageId,
		probeId: op.probe.id,
	});

	if (op.when) {
		const shouldRun = await runWithLazyStepContext(
			pipeline.id,
			runnerCtx,
			runId,
			wfState,
			rawCtx.data,
			rawCtx.initialInput,
			op.when,
		);
		if (!shouldRun) {
			if (runnerCtx) {
				await runnerCtx.runtime.journal.finishPipelineStage({
					pipelineRunId: runnerCtx.pipelineRunId,
					runId,
					itemKey: activeItemKey,
					stageId,
					nodeKind: "probe",
					probeId: op.probe.id,
					status: "skipped",
					durationMs: 0,
				});
			}
			persistCompleted(true);
			return null;
		}
	}

	let stageInput = op.adapt
		? await runWithLazyStepContext(
				pipeline.id,
				runnerCtx,
				runId,
				wfState,
				rawCtx.data,
				rawCtx.initialInput,
				op.adapt,
			)
		: rawCtx.data;
	const inputSchema = op.probe.workflow?.input as z.ZodType | undefined;
	if (inputSchema && typeof inputSchema.parse === "function") {
		stageInput = inputSchema.parse(stageInput);
	}

	if (!runnerCtx) {
		throw new RuntimeStateError(
			`Pipeline "${pipeline.id}" requires runtime context to execute stage "${stageId}"`,
		);
	}

	const stageBatchEnabled =
		retryOperatorGuidance === undefined &&
		op.batch !== false &&
		Boolean(runnerCtx.waveCoordinator);
	const stageSyncBarrierOnly =
		!stageBatchEnabled &&
		retryOperatorGuidance === undefined &&
		runnerCtx.waveCoordinator?.options.stageBarrier === "all";
	const waveSession =
		(stageBatchEnabled || stageSyncBarrierOnly) && runnerCtx.waveCoordinator
			? await runnerCtx.waveCoordinator.acquireStageSession(
					stageId,
					activeItemToken,
				)
			: undefined;

	if (waveSession?.deferForUpstreamBatch) {
		await runnerCtx.runtime.journal.finishPipelineStage({
			pipelineRunId: runnerCtx.pipelineRunId,
			runId,
			itemKey: activeItemKey,
			stageId,
			nodeKind: "probe",
			probeId: op.probe.id,
			status: "waiting_batch",
		});
		return await rawCtx.suspend(
			`Stage "${stageId}" waiting for sibling items to complete upstream batch wave`,
			{
				stageId,
				reasonCode: "waiting_batch",
				deferredForUpstreamBarrier: true,
			},
		);
	}
	const batchWaveSession = stageBatchEnabled ? waveSession : undefined;

	await runnerCtx.runtime.journal.startPipelineStage({
		pipelineRunId: runnerCtx.pipelineRunId,
		runId,
		itemKey: activeItemKey,
		stageId,
		nodeKind: "probe",
		probeId: op.probe.id,
	});

	let activePassId = randomUUID();
	const outerStageStepRowId = currentScope()?.stepRowId;
	if (outerStageStepRowId) {
		await runnerCtx.runtime.journal.stampStepLineage?.(outerStageStepRowId, {
			stageId,
			passId: activePassId,
		});
	}
	if (batchWaveSession) {
		await runnerCtx.runtime.journal.supersedeWavePass?.({
			runId,
			stageId,
			activePassId,
		});
	}

	const maxAttemptRow = (
		await runnerCtx.runtime.client.execute({
			sql: "SELECT COALESCE(MAX(attempt_seq), 0) AS max_seq FROM attempts WHERE run_id = ?",
			args: [runId],
		})
	).rows[0];
	const beforeAttemptSeq = Number(maxAttemptRow?.max_seq ?? 0);
	const startedAtMs = Date.now();

	const { workflow: stageWorkflow } =
		await runnerCtx.runtime.prepareProbeWorkflow(op.probe, {
			policy,
			modelOverride: runnerCtx.modelOverride,
		});
	const suspendedChild = retryOperatorGuidance
		? undefined
		: wfState.suspendedChildExecutions?.[stageId];
	const childExecutionId = retryOperatorGuidance
		? `${runId}::stage::${stageId}::retry-${beforeAttemptSeq + 1}`
		: (suspendedChild?.childExecutionId ?? `${runId}::stage::${stageId}`);
	const runWithOptionalGuidance = <T>(fn: () => Promise<T>): Promise<T> =>
		retryOperatorGuidance
			? withOperatorGuidance(retryOperatorGuidance, fn)
			: fn();

	type StageExecResult = Awaited<ReturnType<typeof stageWorkflow.run>>;

	const runOrResumeChild = async (): Promise<StageExecResult> => {
		if (
			rawCtx.resumeData !== undefined &&
			!isInternalBatchResume &&
			suspendedChild
		) {
			const resumed =
				await WorkflowRegistry.getInstance().resumeSuspendedWorkflow(
					stageWorkflow.id,
					suspendedChild.childExecutionId,
					rawCtx.resumeData,
				);
			if (!resumed) {
				throw new RuntimeStateError(
					`Failed to resume suspended stage "${stageId}" (${suspendedChild.childExecutionId})`,
				);
			}
			return resumed as unknown as StageExecResult;
		}
		return stageWorkflow.run(stageInput, {
			executionId: childExecutionId,
			checkpointInterval: 1,
			suspendController: createStepSuspendController(),
		});
	};

	let execRes!: StageExecResult;
	if (!batchWaveSession) {
		const stageScope = {
			itemKey: activeItemKey,
			policy,
			pipelineStageId: stageId,
			passId: activePassId,
			...(runnerCtx.runtime.waitForBackpressure
				? { waitForBackpressure: runnerCtx.runtime.waitForBackpressure }
				: {}),
			...(runnerCtx.runtime.maxInFlightWindow !== undefined
				? { maxInFlightWindow: runnerCtx.runtime.maxInFlightWindow }
				: {}),
		};
		try {
			execRes = await runWithOptionalGuidance(() =>
				withScope(stageScope, runOrResumeChild),
			);
			execRes = await maybeAutoResumeSuspendedChild({
				execRes,
				mode,
				pipeline,
				wfState,
				stageId,
				stageWorkflowId: stageWorkflow.id,
				activeItemKey,
				activeItemLabel,
				scope: stageScope,
				setWorkflowState: rawCtx.setWorkflowState,
			});
		} catch (stageError) {
			if (!isWorkflowControlSignal(stageError)) {
				runnerCtx.runtime.releaseExecution?.(childExecutionId);
			}
			throw stageError;
		}
	} else {
		const stageInfo: StageWaveItemInfo = {
			runId,
			itemKey: activeItemKey,
			probeId: op.probe.id,
		};
		const batchMaxWindow = Math.max(
			runnerCtx.runtime.maxInFlightWindow ?? 64,
			1024,
		);
		for (;;) {
			const passStepRowIds: string[] = [];
			const passControl: BatchPassJournalControl = { sealed: false };
			const { waveIndex, batchCtx } = batchWaveSession.beginItemPass(
				activeItemToken,
				stageInfo,
			);
			const baseJournal = currentScope()?.journal ?? runnerCtx.runtime.journal;
			const passJournal = createBatchPassJournalProxy(
				baseJournal as Journal,
				batchCtx,
				passStepRowIds,
				passControl,
			);
			let caughtError: unknown;
			let sawPending = false;
			try {
				execRes = await withBatchStageContext(batchCtx, () =>
					withScope(
						{
							itemKey: activeItemKey,
							policy,
							pipelineStageId: stageId,
							passId: activePassId,
							journal: passJournal,
							waitForBackpressure: undefined,
							maxInFlightWindow: batchMaxWindow,
						},
						runOrResumeChild,
					),
				);
				await batchCtx.tracker.waitForInFlight();
				sawPending = batchCtx.sawPendingSignal;
			} catch (err) {
				await batchCtx.tracker.waitForInFlight();
				if (batchCtx.sawPendingSignal || isBatchPendingSignal(err)) {
					sawPending = true;
				} else {
					caughtError = err;
				}
			} finally {
				passControl.sealed = true;
			}
			if (caughtError !== undefined) {
				batchWaveSession.removeParticipantOnAbort(activeItemToken);
				if (!isWorkflowControlSignal(caughtError)) {
					runnerCtx.runtime.releaseExecution?.(childExecutionId);
				}
				throw caughtError;
			}
			if (sawPending) {
				await cleanupTransientBatchPassSteps(runnerCtx.runtime, passStepRowIds);
				runnerCtx.runtime.releaseExecution?.(childExecutionId);
				const directive = await batchWaveSession.completeItemPass(
					activeItemToken,
					"needs_batch",
					stageInfo,
				);
				if (directive === "detach") {
					return await rawCtx.suspend(
						`Stage "${stageId}" waiting for async batch completion`,
						{ stageId, reasonCode: "waiting_batch", waveIndex },
					);
				}
				if (directive === "done") {
					throw new RuntimeStateError(
						`Stage "${stageId}" wave session returned "done" while item "${activeItemKey}" (${runId}) still has pending batch requests`,
					);
				}
				activePassId = randomUUID();
				if (outerStageStepRowId) {
					await runnerCtx.runtime.journal.stampStepLineage?.(
						outerStageStepRowId,
						{
							stageId,
							passId: activePassId,
						},
					);
				}
				await runnerCtx.runtime.journal.supersedeWavePass?.({
					runId,
					stageId,
					activePassId,
				});
				continue;
			}
			await runnerCtx.runtime.journal.pruneCompletedWaveSteps?.({
				runId,
				stageId,
			});
			execRes = await maybeAutoResumeSuspendedChild({
				execRes,
				mode,
				pipeline,
				wfState,
				stageId,
				stageWorkflowId: stageWorkflow.id,
				activeItemKey,
				activeItemLabel,
				scope: {
					itemKey: activeItemKey,
					policy,
					pipelineStageId: stageId,
					passId: activePassId,
					waitForBackpressure: undefined,
					maxInFlightWindow: batchMaxWindow,
				},
				setWorkflowState: rawCtx.setWorkflowState,
			});
			await batchWaveSession.completeItemPass(activeItemToken, "settled");
			break;
		}
	}

	const telemetry = await computeStageTelemetrySlice(
		runnerCtx.runtime,
		runId,
		beforeAttemptSeq,
		stageId,
	);
	const stageTotals: PriorCheckFailureTelemetry = {
		durationMs: priorCheckFailureAccum.durationMs + (Date.now() - startedAtMs),
		inputTokens:
			priorCheckFailureAccum.inputTokens + telemetry.usage.inputTokens,
		outputTokens:
			priorCheckFailureAccum.outputTokens + telemetry.usage.outputTokens,
		costUsd: priorCheckFailureAccum.costUsd + telemetry.usage.cost,
	};

	if (execRes.status === "suspended") {
		return await suspendForChildWorkflow({
			rawCtx,
			runnerCtx,
			runId,
			activeItemKey,
			stageId,
			probeId: op.probe.id,
			stageWorkflow,
			execRes,
			telemetry: stageTotals,
		});
	}

	runnerCtx.runtime.releaseExecution?.(childExecutionId);
	if (execRes.executionId && execRes.executionId !== childExecutionId) {
		runnerCtx.runtime.releaseExecution?.(execRes.executionId);
	}
	if (suspendedChild) {
		rawCtx.setWorkflowState?.((prev) => {
			const { [stageId]: _cleared, ...restSuspended } =
				prev?.suspendedChildExecutions ?? {};
			return { ...(prev ?? {}), suspendedChildExecutions: restSuspended };
		});
	}

	if (execRes.status !== "completed" || execRes.result === undefined) {
		const rawExecErr = (execRes as { error?: unknown }).error;
		const rawCancelReason = (execRes as { cancellation?: { reason?: unknown } })
			.cancellation?.reason;
		let underlyingDetail =
			rawExecErr instanceof Error
				? rawExecErr.message.trim()
				: typeof rawExecErr === "string"
					? rawExecErr.trim()
					: rawExecErr &&
							typeof rawExecErr === "object" &&
							typeof (rawExecErr as { message?: unknown }).message === "string"
						? String((rawExecErr as { message: string }).message).trim()
						: typeof rawCancelReason === "string"
							? rawCancelReason.trim()
							: "";
		if (!underlyingDetail) {
			try {
				const childStepErrRes = await runnerCtx.runtime.client.execute({
					sql: `SELECT step_id, error
					      FROM steps
					      WHERE run_id = ?
					        AND stage_id = ?
					        AND step_id != ?
					        AND superseded_by_pass_id IS NULL
					        AND status = 'error'
					        AND error IS NOT NULL
					        AND TRIM(error) != ''
					      ORDER BY rowid DESC
					      LIMIT 1`,
					args: [runId, stageId, stageId],
				});
				const childRow = childStepErrRes.rows[0];
				if (childRow?.error) {
					underlyingDetail = `${String(childRow.step_id)}: ${String(childRow.error).trim()}`;
				}
			} catch {
				// Best-effort child step diagnostic lookup
			}
		}
		const errMsg = underlyingDetail
			? `Stage "${stageId}" failed: ${underlyingDetail}`
			: `Stage "${stageId}" failed (${String(execRes.status)})`;
		await runnerCtx.runtime.journal.finishPipelineStage({
			pipelineRunId: runnerCtx.pipelineRunId,
			runId,
			itemKey: activeItemKey,
			stageId,
			nodeKind: "probe",
			probeId: op.probe.id,
			status: "error",
			error: errMsg,
			...stageTotals,
		});
		throw new RuntimeStateError(errMsg);
	}

	const stageOutput = execRes.result;
	const stageChecks: Array<{
		name: string;
		status: CheckStatus;
		details?: unknown;
	}> = [];
	const stageMetrics: Record<string, unknown> = {};
	if (op.probe.evaluate) {
		const rawStageEmbedder = op.probe.stability?.embedder
			? projectEmbedderOf(undefined, op.probe.stability.embedder)
			: undefined;
		const wrapEmbedder = (
			runnerCtx.runtime as typeof runnerCtx.runtime & {
				wrapEmbedderForQueue?: (embedder: Embedder) => Embedder;
			}
		).wrapEmbedderForQueue;
		const stageEvalEmbedder = rawStageEmbedder
			? createCachedEmbedder(
					runnerCtx.runtime.client,
					wrapEmbedder ? wrapEmbedder(rawStageEmbedder) : rawStageEmbedder,
				)
			: runnerCtx.evaluateEmbedder;
		await op.probe.evaluate({
			journal: createStageEvaluateJournal(
				runnerCtx.runtime.journal,
				stageId,
				telemetry,
				stageChecks,
				stageMetrics,
			),
			runId,
			result: stageOutput,
			input: stageInput,
			...(stageEvalEmbedder ? { embedder: stageEvalEmbedder } : {}),
		});
	}

	const failedChecks = stageChecks.filter((c) => c.status === "failed");
	if (failedChecks.length > 0) {
		const failedNames = failedChecks.map((c) => c.name);
		if (checkPolicy === "block") {
			await runnerCtx.runtime.journal.finishPipelineStage({
				pipelineRunId: runnerCtx.pipelineRunId,
				runId,
				itemKey: activeItemKey,
				stageId,
				nodeKind: "probe",
				probeId: op.probe.id,
				status: "blocked",
				checks: stageChecks,
				metrics: stageMetrics,
				error: `Stage checks failed: ${failedNames.join(", ")}`,
				...stageTotals,
			});
			throw new StageBlockedError(stageId, failedNames);
		}
		if (checkPolicy === "suspend") {
			return await suspendForStageCheckFailure({
				rawCtx,
				runnerCtx,
				runId,
				activeItemKey,
				stageId,
				probeId: op.probe.id,
				stageOutput,
				stageChecks,
				failedChecks,
				stageMetrics,
				telemetry: stageTotals,
			});
		}
	}

	await runnerCtx.runtime.journal.finishPipelineStage({
		pipelineRunId: runnerCtx.pipelineRunId,
		runId,
		itemKey: activeItemKey,
		stageId,
		nodeKind: "probe",
		probeId: op.probe.id,
		status: "done",
		checks: stageChecks,
		metrics: stageMetrics,
		...stageTotals,
	});
	persistCompleted(false);
	return stageOutput;
}
