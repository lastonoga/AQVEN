import { contentHash, currentScope } from "@aqven/core";
import type { StageCheckPolicy } from "@aqven/db";
import { defineWorkflow, isWorkflowControlSignal } from "@aqven/patterns";
import { z } from "zod";
import type { ProbeDefinition } from "../runtime";
import { executeBarrierStage } from "./barrier-coordinator";
import { stripLegacyCompletedOutputs } from "./checkpoint-helper";
import {
	type ProbeStageRawContext,
	executeAndAllStage,
	executeProbeStage,
	hydrateStageFromJournal,
	resolveStageItemIdentity,
	runWithLazyStepContext,
} from "./stage-executor";
import {
	type DurablePipelineItemState,
	type InternalStageOp,
	type PipelineDefinition,
	type PipelineStepContext,
	type StageRunnerContext,
	isPlainRecord,
} from "./types";
import { collectPipelineProbes } from "./validate";

/**
 * Compile a `PipelineDefinition` into an item-level `ProbeDefinition` backed
 * by a durable VoltAgent workflow so every item run uses `PlatformWorkflowMemory`
 * checkpoints, `Journal` trace linking, and `resumeHitlProbe`.
 */
export function compilePipelineItemProbe(
	pipeline: PipelineDefinition,
	runnerCtx?: StageRunnerContext,
): ProbeDefinition {
	const defaultCheckPolicy = pipeline.execution?.onCheckFail ?? "block";
	const mode = pipeline.execution?.mode ?? "settle";

	const itemWorkflow = defineWorkflow({
		id: pipeline.id,
		name: pipeline.name ?? pipeline.id,
		input: pipeline.input ?? z.any(),
		result: pipeline.result ?? z.any(),
		inferences: {},
		build: (_deps, { chain }) => {
			const appendSequence = (
				// biome-ignore lint/suspicious/noExplicitAny: dynamic chain construction
				targetChain: any,
				ops: readonly InternalStageOp[],
				prefix = "",
				inheritedPolicy: StageCheckPolicy = defaultCheckPolicy,
			) => {
				for (const op of ops) {
					if (op.op === "probe") {
						const stageId = prefix ? `${prefix}/${op.id}` : op.id;
						const localId = op.id;
						const checkPolicy = op.onCheckFail ?? inheritedPolicy;
						targetChain.andThen({
							id: stageId,
							name: op.name ?? stageId,
							stepType: "probe",
							pattern: "workflow",
							execute: (rawCtx: ProbeStageRawContext) =>
								executeProbeStage({
									pipeline,
									runnerCtx,
									op,
									stageId,
									localId,
									checkPolicy,
									mode,
									rawCtx,
								}),
						});
						continue;
					}

					if (op.op === "pipeline") {
						const stageId = prefix ? `${prefix}/${op.id}` : op.id;
						const checkPolicy = op.onCheckFail ?? inheritedPolicy;
						if (op.adapt || op.when) {
							targetChain.andThen({
								id: `${stageId}::__entry`,
								name: `${op.name ?? stageId} (entry)`,
								execute: async (rawCtx: {
									data: unknown;
									initialInput: unknown;
									state?: {
										executionId?: string;
										workflowState?: DurablePipelineItemState;
									};
									setWorkflowState?: (
										u: (
											p: DurablePipelineItemState | undefined,
										) => DurablePipelineItemState,
									) => void;
								}) => {
									const wfState = rawCtx.state?.workflowState ?? {};
									const runId =
										currentScope()?.runId ??
										rawCtx.state?.executionId ??
										"unknown-run";
									if (
										op.when &&
										!(await runWithLazyStepContext(
											pipeline.id,
											runnerCtx,
											runId,
											wfState,
											rawCtx.data,
											rawCtx.initialInput,
											op.when,
										))
									) {
										rawCtx.setWorkflowState?.((prev) => ({
											...(prev ?? {}),
											completedStages: {
												...stripLegacyCompletedOutputs(prev?.completedStages),
												[stageId]: { skipped: true },
												...(op.id !== stageId
													? { [op.id]: { skipped: true, refStepId: stageId } }
													: {}),
											},
										}));
										return { __subPipelineSkipped: true };
									}
									return op.adapt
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
								},
							});
						}
						const guardedSubOps: InternalStageOp[] = op.when
							? op.pipeline.stages.map((child) =>
									child.op === "probe" || child.op === "pipeline"
										? {
												...child,
												when: async (ctx: PipelineStepContext) => {
													if (
														isPlainRecord(ctx.data) &&
														ctx.data.__subPipelineSkipped === true
													) {
														return false;
													}
													return child.when ? await child.when(ctx) : true;
												},
											}
										: child,
								)
							: op.pipeline.stages;
						appendSequence(targetChain, guardedSubOps, stageId, checkPolicy);
						targetChain.andThen({
							id: `${stageId}::__exit`,
							name: `${op.name ?? stageId} (output)`,
							execute: async (rawCtx: {
								data: unknown;
								state?: { workflowState?: DurablePipelineItemState };
								setWorkflowState?: (
									u: (
										p: DurablePipelineItemState | undefined,
									) => DurablePipelineItemState,
								) => void;
							}) => {
								const out =
									isPlainRecord(rawCtx.data) &&
									rawCtx.data.__subPipelineSkipped === true
										? null
										: rawCtx.data;
								rawCtx.setWorkflowState?.((prev) => ({
									...(prev ?? {}),
									completedStages: {
										...stripLegacyCompletedOutputs(prev?.completedStages),
										[stageId]: {
											skipped: out === null,
											refStepId: `${stageId}::__exit`,
										},
										...(op.id !== stageId
											? {
													[op.id]: {
														skipped: out === null,
														refStepId: `${stageId}::__exit`,
													},
												}
											: {}),
									},
								}));
								return out;
							},
						});
						continue;
					}

					if (op.op === "all") {
						const stageId = prefix ? `${prefix}/${op.id}` : op.id;
						const localId = op.id;
						targetChain.andThen({
							id: stageId,
							name: op.name ?? stageId,
							pattern: "diverge",
							execute: (rawCtx: ProbeStageRawContext) =>
								executeAndAllStage({
									pipelineId: pipeline.id,
									runnerCtx,
									op,
									stageId,
									localId,
									prefix,
									inheritedPolicy,
									appendSequence,
									rawCtx,
								}),
						});
						continue;
					}

					if (op.op === "step") {
						const stageId = prefix ? `${prefix}/${op.id}` : op.id;
						const localId = op.id;
						targetChain.andThen({
							id: stageId,
							name: op.name ?? stageId,
							execute: async (rawCtx: {
								data: unknown;
								initialInput: unknown;
								state?: {
									executionId?: string;
									workflowState?: DurablePipelineItemState;
								};
								setWorkflowState?: (
									u: (
										p: DurablePipelineItemState | undefined,
									) => DurablePipelineItemState,
								) => void;
							}) => {
								const wfState = rawCtx.state?.workflowState ?? {};
								const runId =
									currentScope()?.runId ??
									rawCtx.state?.executionId ??
									"unknown-run";
								const {
									itemKey: activeStepItemKey,
									itemToken: activeStepItemToken,
								} = resolveStageItemIdentity(runnerCtx, runId);
								if (wfState.completedStages?.[stageId]) {
									runnerCtx?.waveCoordinator?.markStagePassed(
										activeStepItemToken,
										stageId,
									);
									const hydrated = await hydrateStageFromJournal(
										pipeline.id,
										runnerCtx,
										runId,
										wfState,
										stageId,
									);
									const rawResume = (rawCtx as { resumeData?: unknown })
										.resumeData;
									const isBatchResume =
										isPlainRecord(rawResume) &&
										rawResume.__aqvenBatchResume === true;
									const stepRowId = currentScope()?.stepRowId;
									if (isBatchResume && stepRowId && runnerCtx) {
										await runnerCtx.runtime.journal.deleteStep?.(stepRowId);
									}
									return hydrated;
								}
								const startedAtMs = Date.now();
								const stepRowId = currentScope()?.stepRowId;
								if (stepRowId && runnerCtx) {
									await runnerCtx.runtime.journal.stampStepLineage?.(
										stepRowId,
										{ stageId },
									);
								}
								if (runnerCtx) {
									await runnerCtx.runtime.journal.startPipelineStage({
										pipelineRunId: runnerCtx.pipelineRunId,
										runId,
										itemKey: activeStepItemKey,
										stageId,
										nodeKind: "step",
									});
								}
								try {
									const out = await runWithLazyStepContext(
										pipeline.id,
										runnerCtx,
										runId,
										wfState,
										rawCtx.data,
										rawCtx.initialInput,
										op.execute,
									);
									if (runnerCtx) {
										await runnerCtx.runtime.journal.finishPipelineStage({
											pipelineRunId: runnerCtx.pipelineRunId,
											runId,
											itemKey: activeStepItemKey,
											stageId,
											nodeKind: "step",
											status: "done",
											durationMs: Date.now() - startedAtMs,
										});
									}
									runnerCtx?.waveCoordinator?.markStagePassed(
										activeStepItemToken,
										stageId,
									);
									rawCtx.setWorkflowState?.((prev) => ({
										...(prev ?? {}),
										completedStages: {
											...stripLegacyCompletedOutputs(prev?.completedStages),
											[stageId]: { skipped: false },
											...(localId !== stageId
												? {
														[localId]: {
															skipped: false,
															refStepId: stageId,
														},
													}
												: {}),
										},
									}));
									return out;
								} catch (err) {
									if (runnerCtx && !isWorkflowControlSignal(err)) {
										await runnerCtx.runtime.journal.finishPipelineStage({
											pipelineRunId: runnerCtx.pipelineRunId,
											runId,
											itemKey: activeStepItemKey,
											stageId,
											nodeKind: "step",
											status: "error",
											error: err instanceof Error ? err.message : String(err),
											durationMs: Date.now() - startedAtMs,
										});
									}
									throw err;
								}
							},
						});
						continue;
					}

					if (op.op === "barrier") {
						const stageId = prefix ? `${prefix}/${op.id}` : op.id;
						const localId = op.id;
						targetChain.andThen({
							id: stageId,
							name: op.name ?? stageId,
							stepType: "barrier",
							execute: (rawCtx: ProbeStageRawContext) =>
								executeBarrierStage({
									pipeline,
									runnerCtx,
									op,
									stageId,
									localId,
									rawCtx,
								}),
						});
					}
				}
			};

			appendSequence(chain, pipeline.stages);

			const rawChainSteps = (
				chain as unknown as {
					steps?: Array<{
						id?: string;
						execute?: (ctx: {
							state?: { workflowState?: DurablePipelineItemState };
							setWorkflowState?: (
								updater: (
									prev: DurablePipelineItemState | undefined,
								) => DurablePipelineItemState,
							) => void;
						}) => Promise<unknown>;
					}>;
				}
			).steps;
			const terminalStep =
				Array.isArray(rawChainSteps) && rawChainSteps.length > 0
					? rawChainSteps[rawChainSteps.length - 1]
					: undefined;
			if (terminalStep && typeof terminalStep.execute === "function") {
				const origTerminalExecute = terminalStep.execute.bind(terminalStep);
				const outputStageId = (terminalStep.id ?? "").replace(/::__exit$/, "");
				terminalStep.execute = async (rawTerminalCtx) => {
					const finalOutput = await origTerminalExecute(rawTerminalCtx);
					const liveCompleted =
						rawTerminalCtx.state?.workflowState?.completedStages;
					if (liveCompleted) {
						for (const k of Object.keys(liveCompleted)) {
							if (k !== outputStageId) {
								delete liveCompleted[k];
							}
						}
					}
					rawTerminalCtx.setWorkflowState?.((prev) => {
						if (!prev?.completedStages) return prev ?? {};
						const retained = outputStageId
							? prev.completedStages[outputStageId]
							: undefined;
						for (const k of Object.keys(prev.completedStages)) {
							if (k !== outputStageId) {
								delete prev.completedStages[k];
							}
						}
						return {
							...prev,
							completedStages:
								outputStageId && retained ? { [outputStageId]: retained } : {},
						};
					});
					return finalOutput;
				};
			}

			return chain;
		},
	});

	return {
		id: pipeline.id,
		version: pipeline.version,
		description: pipeline.description,
		sourceHash: pipeline.sourceHash,
		definitionKind: "pipeline",
		customGraph: pipeline.graph,
		workflow: itemWorkflow as never,
		content: () => ({
			id: pipeline.id,
			name: pipeline.name ?? pipeline.id,
			version: String(pipeline.version),
			execution: {
				mode: pipeline.execution?.mode ?? "settle",
				onCheckFail: pipeline.execution?.onCheckFail ?? "block",
				...(pipeline.execution?.stageBarrier
					? { stageBarrier: pipeline.execution.stageBarrier }
					: {}),
				...(pipeline.execution?.haltOnSuspend ? { haltOnSuspend: true } : {}),
			},
			graph: pipeline.graph,
			childProbes: collectPipelineProbes(pipeline).map((cp) => ({
				id: cp.id,
				version: String(cp.version),
				...(cp.sourceHash
					? { sourceHash: cp.sourceHash }
					: cp.content
						? {
								contentHash: contentHash(
									cp.content() as Record<string, unknown>,
								),
							}
						: {}),
			})),
		}),
		...(pipeline.prepareInput ? { prepareInput: pipeline.prepareInput } : {}),
		...(pipeline.evaluate ? { evaluate: pipeline.evaluate } : {}),
	};
}
