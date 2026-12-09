/**
 * Worker Pod Job-Spec Executors (`executeJobSpec`).
 *
 * Dispatches `probe_run` (with automatic `restartProbe` checkpoint recovery on
 * `crashCount > 0`), `matrix_run`, `pipeline_run`, `pipeline_item_stage`,
 * `hitl_resume`, and `checkpoint_retry`.
 */
import path from "node:path";
import type { Client } from "@libsql/client";
import { loadAqvenConfig } from "../config";
import type { RemoteLlmQueue } from "../controller/client";
import type { OrchestratorJobRecord } from "../controller/job-store";
import {
	type ProbeRuntime,
	type RunSummary,
	createProbeRuntime,
} from "../execution";
import {
	createLifecycleRegistry,
	markMatrixBatchRunning,
	unmarkMatrixBatchRunning,
} from "../lifecycle";
import {
	discoverPipelines,
	resolvePipelinesDir,
	resumePipelineHitl,
	retryPipelineRun,
	runPipeline,
	syncPipelineBatches,
} from "../pipeline";
import { discoverProbes } from "../registry";
import { AdaptiveRepPool } from "../stability-pool";
import {
	inspectDurableCheckpointForRestart,
	resolveWorkerProbesDir,
	toPolicyOverride,
} from "./broker-wrap";

export interface WorkerExecutionContext {
	dbClient: Client;
	dbUrl: string;
	workspaceRoot: string;
	remoteQueue: RemoteLlmQueue | null;
	setRuntime: (rt: ProbeRuntime | null) => void;
	getRunId: () => string | undefined;
	bindIdentifiers: (ids: {
		runId?: string;
		pipelineRunId?: string;
		matrixId?: string;
	}) => Promise<void>;
}

export interface WorkerExecutionOutcome {
	phase: "succeeded" | "waiting_batch" | "failed" | "cancelled";
	result?: unknown;
	error?: string;
}

export async function executeJobSpec(
	job: OrchestratorJobRecord,
	ctx: WorkerExecutionContext,
): Promise<WorkerExecutionOutcome> {
	const spec = job.spec;
	const probesDir = resolveWorkerProbesDir(
		"probesDir" in spec ? spec.probesDir : undefined,
		ctx.workspaceRoot,
	);
	const config = await loadAqvenConfig(probesDir);

	const openRuntime = async (): Promise<ProbeRuntime> => {
		const rt = await createProbeRuntime({
			dbUrl: ctx.dbUrl,
			probesDir,
			blobsDir: path.join(ctx.workspaceRoot, ".aqven", "blobs"),
			...(ctx.remoteQueue ? { llmQueue: ctx.remoteQueue } : {}),
			...(config ? { config } : {}),
		});
		ctx.setRuntime(rt);
		return rt;
	};

	const loadRequiredProbe = async (probeId: string) => {
		const discovered = await discoverProbes(probesDir);
		const loaded = discovered.probes.get(probeId);
		if (!loaded) {
			const detail =
				discovered.errors.length > 0
					? ` (load errors: ${discovered.errors.map((e) => `${e.dir}: ${e.error}`).join("; ")})`
					: "";
			throw new Error(`Unknown probe "${probeId}" in "${probesDir}"${detail}`);
		}
		return {
			discovered,
			wrapped: loaded.definition,
		};
	};

	if (spec.kind === "probe_run") {
		const { wrapped } = await loadRequiredProbe(spec.probeId);
		const runtime = await openRuntime();
		const policyOverride = toPolicyOverride(spec.policyOverride);

		let summary: RunSummary;
		if (job.crashCount > 0 && job.runId) {
			const checkpointState = await inspectDurableCheckpointForRestart(
				ctx.dbClient,
				job.runId,
			);
			if (checkpointState === "done") {
				return {
					phase: "succeeded",
					result: { runId: job.runId, status: "done", recovered: true },
				};
			}
			if (checkpointState === "restartable") {
				await ctx.bindIdentifiers({ runId: job.runId });
				summary = await runtime.restartProbe(wrapped, {
					runId: job.runId,
					modelOverride: spec.modelOverride,
					policyOverride,
				});
			} else {
				await ctx.dbClient.execute({
					sql: `UPDATE runs
					      SET status = 'aborted',
					          error = 'interrupted before first durable checkpoint; restarted in fresh worker pod',
					          finished_at = COALESCE(finished_at, ?),
					          restart_claim_pid = NULL,
					          restart_claimed_at = NULL,
					          restart_claim_token = NULL
					      WHERE run_id = ? AND status IN ('running', 'evaluating')`,
					args: [new Date().toISOString(), job.runId],
				});
				summary = await runtime.runProbe(wrapped, {
					datasetRef: spec.datasetRef,
					kind: spec.runKind,
					limit: spec.limit,
					only: spec.only,
					force: spec.force,
					skipSmokeGate: spec.skipSmokeGate,
					matrixId: spec.matrixId,
					variant: spec.variant,
					modelOverride: spec.modelOverride,
					policyOverride,
				});
			}
		} else {
			summary = await runtime.runProbe(wrapped, {
				datasetRef: spec.datasetRef,
				kind: spec.runKind,
				limit: spec.limit,
				only: spec.only,
				force: spec.force,
				skipSmokeGate: spec.skipSmokeGate,
				matrixId: spec.matrixId,
				variant: spec.variant,
				modelOverride: spec.modelOverride,
				policyOverride,
			});
		}

		const ok = summary.status === "done" || summary.status === "suspended";
		return {
			phase: ok ? "succeeded" : "failed",
			result: {
				runId: summary.runId,
				probeHash: summary.probeHash,
				status: summary.status,
			},
			...(summary.error ? { error: summary.error } : {}),
		};
	}

	if (spec.kind === "matrix_run") {
		const { discovered, wrapped } = await loadRequiredProbe(spec.probeId);
		await ctx.bindIdentifiers({ matrixId: spec.matrixId });
		const runtime = await openRuntime();
		const policyOverride = toPolicyOverride(spec.policyOverride);
		const runIds: string[] = [];
		let hadError = false;

		markMatrixBatchRunning(spec.matrixId);
		try {
			if (spec.parallelReps <= 1) {
				for (let rep = 1; rep <= spec.repeats; rep++) {
					const summary = await runtime.runProbe(wrapped, {
						datasetRef: spec.datasetRef,
						kind: "full",
						force: spec.force,
						matrixId: spec.matrixId,
						variant: { ...(spec.variant ?? {}), rep },
						modelOverride: spec.modelOverride,
						policyOverride,
					});
					runIds.push(summary.runId);
					if (summary.status !== "done") hadError = true;
					if (rep === 1) {
						await runtime.journal.emit(summary.runId, "stability_launch", {
							matrixId: spec.matrixId,
							n: spec.repeats,
							probeId: spec.probeId,
							dataset: spec.datasetRef,
						});
					}
				}
			} else {
				let launchEmitted = false;
				const pool = new AdaptiveRepPool<number, RunSummary>({
					maxLimit: spec.parallelReps,
					executeRep: async (rep) => {
						const summary = await runtime.runProbe(wrapped, {
							datasetRef: spec.datasetRef,
							kind: "full",
							force: spec.force,
							matrixId: spec.matrixId,
							variant: { ...(spec.variant ?? {}), rep },
							modelOverride: spec.modelOverride,
							policyOverride,
						});
						if (!launchEmitted) {
							launchEmitted = true;
							await runtime.journal.emit(summary.runId, "stability_launch", {
								matrixId: spec.matrixId,
								n: spec.repeats,
								probeId: spec.probeId,
								dataset: spec.datasetRef,
								parallelReps: spec.parallelReps,
							});
						}
						return {
							status: summary.status === "done" ? "passed" : "error",
							...(summary.error ? { error: summary.error } : {}),
							...(summary.rateLimitedRetries !== undefined
								? { rateLimitedRetries: summary.rateLimitedRetries }
								: {}),
							result: summary,
						};
					},
				});
				const results = await pool.run(
					Array.from({ length: spec.repeats }, (_, i) => i + 1),
				);
				for (const r of results) {
					if (r.result) runIds.push(r.result.runId);
					if (r.status !== "passed") hadError = true;
				}
			}
		} finally {
			unmarkMatrixBatchRunning(spec.matrixId);
		}

		await createLifecycleRegistry(config?.hooks).matrixCompleted(
			spec.matrixId,
			{
				client: ctx.dbClient,
				probes: discovered.probes,
				config,
				recomputeWorker: { dbUrl: ctx.dbUrl, probeDir: probesDir },
			},
		);

		return {
			phase: hadError ? "failed" : "succeeded",
			result: { matrixId: spec.matrixId, runIds },
		};
	}

	if (spec.kind === "pipeline_run") {
		const pipelinesDir = spec.pipelinesDir
			? path.resolve(ctx.workspaceRoot, spec.pipelinesDir)
			: resolvePipelinesDir(probesDir);
		const discovered = await discoverPipelines(pipelinesDir, probesDir);
		const loaded = discovered.pipelines.get(spec.pipelineId);
		if (!loaded) throw new Error(`Unknown pipeline "${spec.pipelineId}"`);
		const runtime = await openRuntime();
		const batchOpt =
			spec.batchMode === "detach"
				? ("detach" as const)
				: spec.batchMode === "attached"
					? true
					: undefined;
		const resumePipelineRunId =
			spec.resumePipelineRunId ??
			(job.crashCount > 0 && job.pipelineRunId ? job.pipelineRunId : undefined);
		if (resumePipelineRunId) {
			await ctx.bindIdentifiers({ pipelineRunId: resumePipelineRunId });
		}
		const specWithPolicy = spec as typeof spec & {
			mode?: "settle" | "fail_fast";
			onCheckFail?: "block" | "suspend" | "continue";
		};
		const summary = await runPipeline(
			runtime,
			loaded.definition,
			{
				datasetRef: spec.datasetRef,
				kind: spec.runKind,
				limit: spec.limit,
				only: spec.only,
				force: spec.force,
				...(specWithPolicy.mode ? { mode: specWithPolicy.mode } : {}),
				...(specWithPolicy.onCheckFail
					? { onCheckFail: specWithPolicy.onCheckFail }
					: {}),
				...(spec.skipBreakpoints ? { skipBreakpoints: true } : {}),
				...(resumePipelineRunId ? { resumePipelineRunId } : {}),
				...(batchOpt !== undefined ? { batch: batchOpt } : {}),
				modelOverride: spec.modelOverride,
			},
			probesDir,
		);
		await ctx.bindIdentifiers({ pipelineRunId: summary.pipelineRunId });
		return {
			phase:
				summary.status === "waiting_batch"
					? "waiting_batch"
					: summary.status === "done" || summary.status === "suspended"
						? "succeeded"
						: "failed",
			result: summary,
		};
	}

	if (spec.kind === "pipeline_item_stage") {
		const pipelinesDir = spec.pipelinesDir
			? path.resolve(ctx.workspaceRoot, spec.pipelinesDir)
			: resolvePipelinesDir(probesDir);
		const discovered = await discoverPipelines(pipelinesDir, probesDir);
		const loaded = discovered.pipelines.get(spec.pipelineId);
		if (!loaded) throw new Error(`Unknown pipeline "${spec.pipelineId}"`);
		await ctx.bindIdentifiers({ pipelineRunId: spec.pipelineRunId });
		const runtime = await openRuntime();

		if (spec.mode === "batch_resume") {
			const res = await syncPipelineBatches(runtime, discovered.pipelines, {
				pipelineRunId: spec.pipelineRunId,
				resumeWaitingPipelines: true,
				probesDir,
			});
			return { phase: "succeeded", result: res };
		}
		if (spec.mode === "orphan_recovery") {
			const res = await retryPipelineRun(
				runtime,
				loaded.definition,
				{
					pipelineRunId: spec.pipelineRunId,
					itemKeys: spec.itemKeys,
					modelOverride: spec.modelOverride,
					policyOverride: toPolicyOverride(spec.policyOverride),
				},
				probesDir,
			);
			return {
				phase:
					res.status === "waiting_batch"
						? "waiting_batch"
						: res.status === "done" || res.status === "suspended"
							? "succeeded"
							: "failed",
				result: res,
			};
		}
		const res = await runPipeline(
			runtime,
			loaded.definition,
			{
				datasetRef: spec.datasetRef,
				kind: spec.runKind,
				only: spec.itemKeys,
				...(spec.batchEnabled ? { batch: "detach" } : {}),
				modelOverride: spec.modelOverride,
			},
			probesDir,
		);
		return {
			phase:
				res.status === "waiting_batch"
					? "waiting_batch"
					: res.status === "done" || res.status === "suspended"
						? "succeeded"
						: "failed",
			result: res,
		};
	}

	if (spec.kind === "hitl_resume") {
		const runtime = await openRuntime();
		if (spec.targetType === "pipeline_run") {
			const pipelinesDir = spec.pipelinesDir
				? path.resolve(ctx.workspaceRoot, spec.pipelinesDir)
				: resolvePipelinesDir(probesDir);
			const discovered = await discoverPipelines(pipelinesDir, probesDir);
			const rows = await ctx.dbClient.execute({
				sql: "SELECT pipeline_id FROM pipeline_runs WHERE pipeline_run_id = ? LIMIT 1",
				args: [spec.targetId],
			});
			const pipeId = String(rows.rows[0]?.pipeline_id ?? "");
			const loaded = discovered.pipelines.get(pipeId);
			if (!loaded) throw new Error(`Pipeline "${pipeId}" not found`);
			await ctx.bindIdentifiers({ pipelineRunId: spec.targetId });
			const summary = await resumePipelineHitl(
				runtime,
				loaded.definition,
				{
					pipelineRunId: spec.targetId,
					action: spec.action,
					resumeData: spec.resumeData,
					stageId: spec.stageId,
					reasonCode: spec.reasonCode,
					itemKeys: spec.itemKeys,
				},
				probesDir,
			);
			return {
				phase:
					summary.status === "waiting_batch"
						? "waiting_batch"
						: summary.status === "done" || summary.status === "suspended"
							? "succeeded"
							: "failed",
				result: summary,
			};
		}

		const runRows = await ctx.dbClient.execute({
			sql: "SELECT probe_id FROM runs WHERE run_id = ? LIMIT 1",
			args: [spec.targetId],
		});
		const { wrapped } = await loadRequiredProbe(
			String(runRows.rows[0]?.probe_id ?? ""),
		);
		await ctx.bindIdentifiers({ runId: spec.targetId });
		const summary = await runtime.resumeHitlProbe(wrapped, {
			runId: spec.targetId,
			action: spec.action,
			resumeData: spec.resumeData,
		});
		return {
			phase:
				summary.status === "done" || summary.status === "suspended"
					? "succeeded"
					: "failed",
			result: summary,
			...(summary.error ? { error: summary.error } : {}),
		};
	}

	const runtime = await openRuntime();
	const policyOverride = toPolicyOverride(spec.policyOverride);
	if (spec.targetType === "pipeline_retry") {
		const pipelinesDir = spec.pipelinesDir
			? path.resolve(ctx.workspaceRoot, spec.pipelinesDir)
			: resolvePipelinesDir(probesDir);
		const discovered = await discoverPipelines(pipelinesDir, probesDir);
		const rows = await ctx.dbClient.execute({
			sql: "SELECT pipeline_id FROM pipeline_runs WHERE pipeline_run_id = ? LIMIT 1",
			args: [spec.targetId],
		});
		const pipeId = String(rows.rows[0]?.pipeline_id ?? "");
		const loaded = discovered.pipelines.get(pipeId);
		if (!loaded) throw new Error(`Pipeline "${pipeId}" not found`);
		await ctx.bindIdentifiers({ pipelineRunId: spec.targetId });
		const summary = await retryPipelineRun(
			runtime,
			loaded.definition,
			{
				pipelineRunId: spec.targetId,
				stageId: spec.stageId,
				itemKeys: spec.itemKeys,
				forceDanger: spec.forceDanger,
				modelOverride: spec.modelOverride,
				policyOverride,
			},
			probesDir,
		);
		return {
			phase:
				summary.status === "waiting_batch"
					? "waiting_batch"
					: summary.status === "done" || summary.status === "suspended"
						? "succeeded"
						: "failed",
			result: summary,
		};
	}

	const runRows = await ctx.dbClient.execute({
		sql: "SELECT probe_id FROM runs WHERE run_id = ? LIMIT 1",
		args: [spec.targetId],
	});
	const probeId = String(runRows.rows[0]?.probe_id ?? "");
	const { wrapped } = await loadRequiredProbe(probeId);
	await ctx.bindIdentifiers({ runId: spec.targetId });

	if (spec.targetType === "run_restart") {
		const summary = await runtime.restartProbe(wrapped, {
			runId: spec.targetId,
			modelOverride: spec.modelOverride,
			policyOverride,
		});
		return {
			phase: summary.status === "done" ? "succeeded" : "failed",
			result: summary,
			...(summary.error ? { error: summary.error } : {}),
		};
	}

	const stepId = spec.stepId ?? wrapped.resume?.stepId;
	if (!stepId) {
		throw new Error(`Replay requires stepId for probe "${probeId}"`);
	}
	const summary = await runtime.resumeProbe(wrapped, {
		runId: spec.targetId,
		stepId,
		useProbeDefaultInput: !spec.stepId,
		forceDanger: spec.forceDanger,
		modelOverride: spec.modelOverride,
		policyOverride,
	});
	return {
		phase: summary.status === "done" ? "succeeded" : "failed",
		result: summary,
		...(summary.error ? { error: summary.error } : {}),
	};
}
