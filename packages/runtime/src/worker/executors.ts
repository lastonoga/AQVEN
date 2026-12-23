/**
 * Worker Pod Job-Spec Executors (`executeJobSpec`).
 *
 * Dispatches:
 * - `probe_run` (checkpoint recovery gated on `Boolean(job.runId)` — never `crashCount > 0`)
 * - `matrix_run` (skips already-`done` `rep` numbers on checkpoint/pause recovery)
 * - `pipeline_run` (checkpoint recovery gated on `Boolean(job.pipelineRunId)` — eliminates duplicate `2x`-spend campaigns)
 * - `pipeline_item_stage` (always passes `resumePipelineRunId: spec.pipelineRunId` in execute mode)
 * - `hitl_resume` & `checkpoint_retry` (returns `waiting_batch` whenever `summary.status === "waiting_batch"` even under partial `settle` item errors)
 * - `batch_sync` (isolated data-plane batch hydration worker pod)
 */
import { existsSync } from "node:fs";
import path from "node:path";
import type { Client } from "@libsql/client";
import { loadAqvenConfig } from "../config";
import type { RemoteLlmQueue } from "../controller/client";
import type { OrchestratorJobRecord } from "../controller/job-store";
import {
	DefinitionNotFoundError,
	RunNotReplayableError,
	RuntimeStateError,
} from "../errors";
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
import type { PauseGate } from "./pause-gate";

export interface WorkerExecutionContext {
	dbClient: Client;
	dbUrl: string;
	workspaceRoot: string;
	remoteQueue: RemoteLlmQueue | null;
	pauseGate?: PauseGate;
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

async function readCompletedMatrixReps(
	client: Client,
	matrixId: string,
): Promise<Map<number, string>> {
	const doneByRep = new Map<number, string>();
	try {
		const res = await client.execute({
			sql: `SELECT run_id, variant_json
			      FROM runs
			      WHERE matrix_id = ? AND status = 'done'
			      ORDER BY started_at ASC`,
			args: [matrixId],
		});
		for (const row of res.rows) {
			const runId = String(row.run_id ?? "");
			if (!runId || typeof row.variant_json !== "string") continue;
			try {
				const parsed = JSON.parse(row.variant_json) as { rep?: unknown };
				if (
					parsed &&
					typeof parsed === "object" &&
					typeof parsed.rep === "number" &&
					Number.isInteger(parsed.rep) &&
					parsed.rep >= 1 &&
					!doneByRep.has(parsed.rep)
				) {
					doneByRep.set(parsed.rep, runId);
				}
			} catch {
				// Ignore malformed variant_json
			}
		}
	} catch {
		// Minimal DB without runs table
	}
	return doneByRep;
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
			throw new DefinitionNotFoundError(
				"probe",
				probeId,
				`Unknown probe "${probeId}" in "${probesDir}"${detail}`,
			);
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
		if (job.runId) {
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
					      WHERE run_id = ? AND status IN ('running', 'evaluating', 'error')`,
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
		const completedByRep = await readCompletedMatrixReps(
			ctx.dbClient,
			spec.matrixId,
		);
		const runtime = await openRuntime();
		const policyOverride = toPolicyOverride(spec.policyOverride);
		const runIdsByRep = new Map<number, string>(completedByRep);
		let hadError = false;
		const hadPriorDoneReps = completedByRep.size > 0;

		const pendingReps = Array.from(
			{ length: spec.repeats },
			(_, i) => i + 1,
		).filter((rep) => !completedByRep.has(rep));

		markMatrixBatchRunning(spec.matrixId);
		try {
			if (pendingReps.length > 0 && spec.parallelReps <= 1) {
				let launchEmitted = hadPriorDoneReps;
				for (const rep of pendingReps) {
					await ctx.pauseGate?.waitIfPaused();
					const summary = await runtime.runProbe(wrapped, {
						datasetRef: spec.datasetRef,
						kind: "full",
						force: spec.force,
						matrixId: spec.matrixId,
						variant: { ...(spec.variant ?? {}), rep },
						modelOverride: spec.modelOverride,
						policyOverride,
					});
					runIdsByRep.set(rep, summary.runId);
					if (summary.status !== "done") hadError = true;
					if (!launchEmitted) {
						launchEmitted = true;
						await runtime.journal.emit(summary.runId, "stability_launch", {
							matrixId: spec.matrixId,
							n: spec.repeats,
							probeId: spec.probeId,
							dataset: spec.datasetRef,
						});
					}
				}
			} else if (pendingReps.length > 0) {
				let launchEmitted = hadPriorDoneReps;
				const pool = new AdaptiveRepPool<
					number,
					{ rep: number; summary: RunSummary }
				>({
					maxLimit: spec.parallelReps,
					executeRep: async (rep) => {
						await ctx.pauseGate?.waitIfPaused();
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
							result: { rep, summary },
						};
					},
				});
				const results = await pool.run(pendingReps);
				for (const r of results) {
					if (r.result) {
						runIdsByRep.set(r.result.rep, r.result.summary.runId);
					}
					if (r.status !== "passed") hadError = true;
				}
			}
		} finally {
			unmarkMatrixBatchRunning(spec.matrixId);
		}

		const orderedRunIds = [...runIdsByRep.entries()]
			.sort((a, b) => a[0] - b[0])
			.map(([, runId]) => runId);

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
			result: { matrixId: spec.matrixId, runIds: orderedRunIds },
		};
	}

	if (spec.kind === "pipeline_run") {
		const pipelinesDir = spec.pipelinesDir
			? path.resolve(ctx.workspaceRoot, spec.pipelinesDir)
			: resolvePipelinesDir(probesDir);
		const discovered = await discoverPipelines(pipelinesDir, probesDir);
		const loaded = discovered.pipelines.get(spec.pipelineId);
		if (!loaded) {
			throw new DefinitionNotFoundError("pipeline", spec.pipelineId);
		}
		const runtime = await openRuntime();
		const batchOpt =
			spec.batchMode === "detach"
				? ("detach" as const)
				: spec.batchMode === "attached"
					? true
					: undefined;
		// Gate checkpoint recovery on `Boolean(job.pipelineRunId)` — NEVER `job.crashCount > 0`
		// so resuming a pod that died while paused (`crashCount === 0`) or retried via `retryJob`
		// never spawns a duplicate 2x-spend campaign!
		const resumePipelineRunId =
			spec.resumePipelineRunId ?? job.pipelineRunId ?? undefined;
		if (resumePipelineRunId) {
			await ctx.bindIdentifiers({ pipelineRunId: resumePipelineRunId });
		}
		const specWithPolicy = spec as typeof spec & {
			mode?: "settle" | "fail_fast" | "auto";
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
				...(specWithPolicy.mode && specWithPolicy.mode !== "auto"
					? { mode: specWithPolicy.mode }
					: {}),
				...(specWithPolicy.onCheckFail
					? { onCheckFail: specWithPolicy.onCheckFail }
					: {}),
				...(spec.skipBreakpoints ? { skipBreakpoints: true } : {}),
				...(resumePipelineRunId ? { resumePipelineRunId } : {}),
				...(batchOpt !== undefined ? { batch: batchOpt } : {}),
				...(spec.fromPipelineRunId
					? { fromPipelineRunId: spec.fromPipelineRunId }
					: {}),
				...(spec.filterStageId ? { filterStageId: spec.filterStageId } : {}),
				...(spec.filterReasonCode
					? { filterReasonCode: spec.filterReasonCode }
					: {}),
				...(spec.filterStatus
					? { filterStatus: spec.filterStatus as never }
					: {}),
				modelOverride: spec.modelOverride,
				policyOverride: toPolicyOverride(spec.policyOverride),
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
			...(summary.status === "error"
				? {
						error: `Pipeline campaign ${summary.pipelineRunId} finished with status=error`,
					}
				: {}),
		};
	}

	if (spec.kind === "pipeline_item_stage") {
		const pipelinesDir = spec.pipelinesDir
			? path.resolve(ctx.workspaceRoot, spec.pipelinesDir)
			: resolvePipelinesDir(probesDir);
		const discovered = await discoverPipelines(pipelinesDir, probesDir);
		const loaded = discovered.pipelines.get(spec.pipelineId);
		if (!loaded) {
			throw new DefinitionNotFoundError("pipeline", spec.pipelineId);
		}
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
				resumePipelineRunId: spec.pipelineRunId,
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
			if (!loaded) {
				const errDetail =
					discovered.errors.length > 0
						? ` (${discovered.errors.map((e) => `${e.dir}: ${e.error}`).join("; ")})`
						: "";
				throw new DefinitionNotFoundError(
					"pipeline",
					pipeId,
					`Pipeline "${pipeId}" not found${errDetail}`,
				);
			}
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
			const anyResumedFailed = summary.resumedItems.some(
				(item) => item.status === "error" || item.status === "aborted",
			);
			return {
				phase:
					summary.status === "waiting_batch"
						? "waiting_batch"
						: !anyResumedFailed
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
			...(spec.stepId ? { stepId: spec.stepId } : {}),
			...(spec.modelOverride ? { modelOverride: spec.modelOverride } : {}),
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

	if (spec.kind === "batch_sync") {
		const pipelinesDir = spec.pipelinesDir
			? path.resolve(ctx.workspaceRoot, spec.pipelinesDir)
			: resolvePipelinesDir(probesDir);
		const discovered = existsSync(probesDir)
			? await discoverPipelines(pipelinesDir, probesDir)
			: { pipelines: new Map(), errors: [] };
		if (spec.pipelineRunId) {
			await ctx.bindIdentifiers({ pipelineRunId: spec.pipelineRunId });
		}
		const runtime = await openRuntime();
		const synced = await syncPipelineBatches(runtime, discovered.pipelines, {
			...(spec.pipelineRunId ? { pipelineRunId: spec.pipelineRunId } : {}),
			...(spec.batchJobId ? { batchJobId: spec.batchJobId } : {}),
			resumeWaitingPipelines: spec.resumeWaitingPipelines ?? true,
			probesDir,
		});
		return {
			phase: "succeeded",
			result: synced,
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
		if (!loaded) {
			const errDetail =
				discovered.errors.length > 0
					? ` (${discovered.errors.map((e) => `${e.dir}: ${e.error}`).join("; ")})`
					: "";
			throw new RuntimeStateError(`Pipeline "${pipeId}" not found${errDetail}`);
		}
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
		const anyRetriedFailed = summary.retriedItems.some(
			(item) => item.status === "error" || item.status === "aborted",
		);
		return {
			phase:
				summary.status === "waiting_batch"
					? "waiting_batch"
					: !anyRetriedFailed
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
		throw new RunNotReplayableError(
			`Replay requires stepId for probe "${probeId}"`,
			spec.targetId,
		);
	}
	const summary = await runtime.resumeProbe(wrapped, {
		runId: spec.targetId,
		stepId,
		useProbeDefaultInput: !spec.stepId,
		forceDanger: spec.forceDanger,
		modelOverride: spec.modelOverride,
		policyOverride,
	});
	await ctx.bindIdentifiers({ runId: summary.runId });
	return {
		phase: summary.status === "done" ? "succeeded" : "failed",
		result: summary,
		...(summary.error ? { error: summary.error } : {}),
	};
}
