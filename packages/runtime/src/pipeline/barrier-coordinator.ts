import { currentScope, stableStringify } from "@aqven/core";
import type {
	PipelineBarrierMode,
	PipelineStageBarrierMode,
	RunKind,
} from "@aqven/db";
import type { RunSuspensionSnapshot } from "@aqven/journal";
import type { Client } from "@libsql/client";
import type { AqvenBatchConfig, BatchTransport } from "../batch-types";
import { validatePipelineBatchReadiness } from "../batch-validate";
import type { AqvenConfig } from "../config";
import type { createCachedEmbedder } from "../lifecycle";
import type { ProbeRuntime, RunOptions } from "../runtime";
import { buildStageAncestorMap } from "./builder";
import { stripLegacyCompletedOutputs } from "./checkpoint-helper";
import { compilePipelineItemProbe } from "./compiler";
import { runAdaptiveItemWindow } from "./rollup";
import {
	type ProbeStageRawContext,
	hydrateStageFromJournal,
	resolveStageItemIdentity,
} from "./stage-executor";
import {
	type DurablePipelineItemState,
	type InternalStageOp,
	type PipelineCampaignItemSummary,
	type PipelineDefinition,
	type StageRunnerContext,
	isPlainRecord,
} from "./types";
import { CampaignWaveCoordinator } from "./wave-barrier";

export type ResolvedCampaignBatchMode = "none" | "attached" | "detach";

/**
 * Release the parent item workflow execution handle once the item settles OR
 * parks on an internal detached batch/barrier state (`waiting_batch` / `waiting_barrier`),
 * while preserving live human-in-the-loop (`suspended` / `breakpoint`) executions in memory.
 */
export function shouldReleaseItemExecution(summary: {
	status: string;
	suspension?: { reasonCode?: string } | null;
}): boolean {
	if (summary.status !== "suspended") return true;
	const code = summary.suspension?.reasonCode;
	return code === "waiting_barrier" || code === "waiting_batch";
}

export function isBarrierReleaseResumeData(resumeData: unknown): boolean {
	if (resumeData === undefined) return false;
	if (!isPlainRecord(resumeData)) return true;
	if (resumeData.__aqvenBarrierRelease === true) return true;
	if (resumeData.proceed === true) return true;
	const action =
		typeof resumeData.action === "string"
			? resumeData.action.trim().toLowerCase()
			: undefined;
	if (action === "continue" || action === "resume" || action === "approve") {
		return true;
	}
	if (
		action === undefined &&
		resumeData.__aqvenBatchResume !== true &&
		Object.keys(resumeData).length === 0
	) {
		return true;
	}
	return false;
}

export async function executeBarrierStage(params: {
	pipeline: PipelineDefinition;
	runnerCtx: StageRunnerContext | undefined;
	op: Extract<InternalStageOp, { op: "barrier" }>;
	stageId: string;
	localId: string;
	rawCtx: ProbeStageRawContext;
}): Promise<unknown> {
	const { pipeline, runnerCtx, op, stageId, localId, rawCtx } = params;
	const wfState: DurablePipelineItemState = rawCtx.state?.workflowState ?? {};
	const runId =
		currentScope()?.runId ?? rawCtx.state?.executionId ?? "unknown-run";
	const { itemKey: activeItemKey, itemToken: activeItemToken } =
		resolveStageItemIdentity(runnerCtx, runId);

	const node = pipeline.graph.nodes.find((n) => n.id === stageId);
	const singleDep =
		node && node.dependsOn.length === 1 ? node.dependsOn[0] : undefined;

	const resolvePassThroughValue = async (): Promise<unknown> => {
		if (rawCtx.data !== undefined) {
			return rawCtx.data;
		}
		if (singleDep && wfState.completedStages?.[singleDep]) {
			return hydrateStageFromJournal(
				pipeline.id,
				runnerCtx,
				runId,
				wfState,
				singleDep,
			);
		}
		return rawCtx.data;
	};

	if (wfState.completedStages?.[stageId]) {
		runnerCtx?.waveCoordinator?.markStagePassed(activeItemToken, stageId);
		const isBatchResume =
			isPlainRecord(rawCtx.resumeData) &&
			rawCtx.resumeData.__aqvenBatchResume === true;
		const stepRowId = currentScope()?.stepRowId;
		if (isBatchResume && stepRowId && runnerCtx) {
			await runnerCtx.runtime.journal.deleteStep?.(stepRowId);
		}
		const hydratedSelf = await hydrateStageFromJournal(
			pipeline.id,
			runnerCtx,
			runId,
			wfState,
			stageId,
		);
		if (hydratedSelf !== undefined) return hydratedSelf;
		return resolvePassThroughValue();
	}

	const stepRowId = currentScope()?.stepRowId;
	if (stepRowId && runnerCtx) {
		await runnerCtx.runtime.journal.stampStepLineage?.(stepRowId, { stageId });
	}

	const completeBarrierNow = async (): Promise<unknown> => {
		const out = await resolvePassThroughValue();
		if (runnerCtx) {
			await runnerCtx.runtime.journal.finishPipelineStage({
				pipelineRunId: runnerCtx.pipelineRunId,
				runId,
				itemKey: activeItemKey,
				stageId,
				nodeKind: "barrier",
				status: "done",
				durationMs: 0,
			});
		}
		runnerCtx?.waveCoordinator?.markStagePassed(activeItemToken, stageId);
		rawCtx.setWorkflowState?.((prev) => ({
			...(prev ?? {}),
			completedStages: {
				...stripLegacyCompletedOutputs(prev?.completedStages),
				[stageId]: {
					skipped: false,
					...(singleDep ? { refStepId: singleDep } : {}),
				},
				...(localId !== stageId
					? {
							[localId]: {
								skipped: false,
								refStepId: singleDep ?? stageId,
							},
						}
					: {}),
			},
		}));
		return out;
	};

	if (isBarrierReleaseResumeData(rawCtx.resumeData)) {
		return completeBarrierNow();
	}

	const effectiveMode: PipelineBarrierMode = runnerCtx?.skipBreakpoints
		? "auto"
		: op.mode;

	// Single-item campaigns with an `"auto"` barrier already have 1/1 items arrived.
	if (effectiveMode === "auto" && runnerCtx?.itemsTotal === 1) {
		return completeBarrierNow();
	}

	const isPause = effectiveMode === "pause";
	const reasonCode = isPause ? "breakpoint" : "waiting_barrier";
	const label = op.name ?? stageId;
	const reason = isPause
		? `Paused at pipeline breakpoint "${label}"`
		: `Synchronizing cohort at stage barrier "${label}"`;
	const snapshot: RunSuspensionSnapshot = {
		stepId: stageId,
		stageId,
		reason,
		reasonCode,
		availableActions: ["continue"],
		suspendedAt: new Date().toISOString(),
	};

	if (runnerCtx) {
		await runnerCtx.runtime.journal.finishPipelineStage({
			pipelineRunId: runnerCtx.pipelineRunId,
			runId,
			itemKey: activeItemKey,
			stageId,
			nodeKind: "barrier",
			status: isPause ? "suspended" : "waiting_barrier",
			suspend: snapshot,
			durationMs: 0,
		});
	}

	return await rawCtx.suspend(reason, {
		stageId,
		barrierId: stageId,
		mode: effectiveMode,
		reasonCode,
		suspendReason: reason,
		availableActions: ["continue"],
	});
}

/**
 * True when the pipeline declares at least one barrier node whose upstream
 * ancestors contain zero batch-routed probe stages (e.g. `site.collect` [sync_tools]
 * -> `.andBarrier({ id: "after-collect" })` -> downstream batch stages).
 *
 * When true, Phase 1 executes with bounded `runAdaptiveItemWindow` (`maxInFlight`
 * from `aqven.config.ts`) and parks every item at `$0` RAM on the barrier before
 * `advancePipelineBarriers` unleashes the full cohort into downstream batch waves.
 */
export function shouldUseBoundedPreBarrierWindow(
	pipeline: PipelineDefinition,
	projectConfig: AqvenConfig | undefined,
	effectiveBatchConfig: AqvenBatchConfig,
): boolean {
	const barrierNodes = pipeline.graph.nodes.filter((n) => n.kind === "barrier");
	if (barrierNodes.length === 0) return false;
	const readiness = validatePipelineBatchReadiness(pipeline, {
		...(projectConfig ?? {}),
		batch: effectiveBatchConfig,
	});
	const batchStageIds = new Set(
		readiness.stages.filter((s) => s.mode === "batch").map((s) => s.stageId),
	);
	const ancestorsByStage = buildStageAncestorMap(pipeline.graph);
	const firstBarrier = barrierNodes[0];
	if (!firstBarrier) return false;
	const ancestors = ancestorsByStage.get(firstBarrier.id) ?? new Set<string>();
	for (const anc of ancestors) {
		if (batchStageIds.has(anc)) {
			return false;
		}
	}
	return true;
}

/**
 * Resolve whether a `pipeline_run` executes downstream batch-eligible stages in
 * `"detach"`, `"attached"`, or `"none"` mode across initial runs, retries, and
 * breakpoint resumptions.
 */
export async function resolveCampaignBatchMode(params: {
	client: Pick<Client, "execute">;
	pipelineRunId: string;
	pipeline: PipelineDefinition;
	explicitBatch?: boolean | "detach";
	hasAnyBatchTransport: boolean;
}): Promise<ResolvedCampaignBatchMode> {
	const {
		client,
		pipelineRunId,
		pipeline,
		explicitBatch,
		hasAnyBatchTransport,
	} = params;
	if (!hasAnyBatchTransport || explicitBatch === false) {
		return "none";
	}
	if (explicitBatch === "detach") return "detach";
	if (explicitBatch === true) return "attached";

	try {
		const prRes = await client.execute({
			sql: "SELECT batch_mode FROM pipeline_runs WHERE pipeline_run_id = ? LIMIT 1",
			args: [pipelineRunId],
		});
		const bm = prRes.rows[0]?.batch_mode;
		if (bm === "detach" || bm === "attached" || bm === "none") {
			return bm;
		}
	} catch {
		// Pre-migration DB without batch_mode column
	}

	if (pipeline.execution?.batch === "detach") return "detach";
	if (
		pipeline.execution?.batch === true ||
		pipeline.execution?.batch === "auto"
	) {
		return "attached";
	}

	try {
		const jobTable = await client.execute(
			"SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'orchestrator_jobs'",
		);
		if (Number(jobTable.rows[0]?.n ?? 0) > 0) {
			const jobRes = await client.execute({
				sql: `SELECT spec_json FROM orchestrator_jobs
				      WHERE pipeline_run_id = ? AND kind = 'pipeline_run'
				      ORDER BY created_at DESC LIMIT 1`,
				args: [pipelineRunId],
			});
			const specRaw = jobRes.rows[0]?.spec_json;
			if (typeof specRaw === "string" && specRaw.length > 0) {
				const spec = JSON.parse(specRaw) as { batch?: unknown };
				if (spec.batch === "detach") return "detach";
				if (spec.batch === true) return "attached";
			}
		}
	} catch {
		// Ignore malformed or absent orchestrator_jobs
	}

	try {
		const batchTable = await client.execute(
			"SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'batch_jobs'",
		);
		if (Number(batchTable.rows[0]?.n ?? 0) > 0) {
			const bjRes = await client.execute({
				sql: "SELECT COUNT(*) AS n FROM batch_jobs WHERE pipeline_run_id = ?",
				args: [pipelineRunId],
			});
			if (Number(bjRes.rows[0]?.n ?? 0) > 0) {
				return "detach";
			}
		}
	} catch {
		// Ignore absent batch_jobs
	}

	return "none";
}

export async function queryExternalWaitingBatchStages(
	client: Pick<Client, "execute">,
	pipelineRunId: string,
	excludedRunIds: ReadonlySet<string>,
): Promise<Set<string>> {
	const stages = new Set<string>();
	try {
		const psrRows = (
			await client.execute({
				sql: `SELECT run_id, stage_id FROM pipeline_stage_results
				      WHERE pipeline_run_id = ? AND status = 'waiting_batch'`,
				args: [pipelineRunId],
			})
		).rows;
		for (const row of psrRows) {
			const rid = String(row.run_id ?? "");
			if (!excludedRunIds.has(rid)) {
				stages.add(String(row.stage_id));
			}
		}
	} catch {
		// Ignore on legacy schemas
	}
	return stages;
}

async function promoteWaitingBarrierItemsToBreakpoint(
	runtime: ProbeRuntime,
	pipelineRunId: string,
	barrierStageId: string,
	barrierLabel: string,
	waitingRuns: ReadonlyArray<{ runId: string; itemKey: string }>,
	pausedOnErrors: boolean,
): Promise<void> {
	const reason = pausedOnErrors
		? `Paused at barrier "${barrierLabel}" due to upstream item failures (onErrors="pause")`
		: `Paused at pipeline breakpoint "${barrierLabel}"`;
	const suspendedAt = new Date().toISOString();

	for (const item of waitingRuns) {
		const snapshot: RunSuspensionSnapshot = {
			stepId: barrierStageId,
			stageId: barrierStageId,
			reason,
			reasonCode: "breakpoint",
			availableActions: ["continue"],
			suspendedAt,
		};
		await runtime.client.execute({
			sql: "UPDATE runs SET suspend_json = ? WHERE run_id = ?",
			args: [stableStringify(snapshot), item.runId],
		});
		await runtime.journal.finishPipelineStage({
			pipelineRunId,
			runId: item.runId,
			itemKey: item.itemKey,
			stageId: barrierStageId,
			nodeKind: "barrier",
			status: "suspended",
			suspend: snapshot,
			durationMs: 0,
		});
	}
}

export interface AdvancePipelineBarriersOptions {
	runtime: ProbeRuntime;
	pipeline: PipelineDefinition;
	pipelineRunId: string;
	datasetRef: string;
	kind: RunKind;
	itemsTotal?: number;
	projectConfig?: AqvenConfig;
	effectiveBatchConfig: AqvenBatchConfig;
	batchMode: ResolvedCampaignBatchMode;
	baseMaxInFlight: number;
	pollIntervalMs: number;
	stageBarrier: PipelineStageBarrierMode;
	skipBreakpoints?: boolean;
	/** When set (e.g. from `resumePipelineHitl` on a `"breakpoint"`), explicitly releases this barrier even when `mode === "pause"`. */
	forceReleaseBarrierId?: string;
	/** Optional subset of `itemKeys` when operator explicitly released specific items at a breakpoint. */
	onlyItemKeys?: ReadonlySet<string>;
	batchTransportOverride?: BatchTransport;
	modelOverride?: string;
	policyOverride?: RunOptions["policyOverride"];
	evaluateEmbedder?: ReturnType<typeof createCachedEmbedder>;
}

/**
 * Durable cohort barrier reconciler: inspects all `kind === "barrier"` nodes in
 * topological order. Whenever zero sibling items remain actively `running` or
 * `waiting_batch` on upstream ancestors of a barrier:
 * - `"auto"` barriers release all arrived items together in a single synchronized
 *   batch wave (or bounded sync window if downstream is non-batch);
 * - `"pause"` breakpoints (or `"auto"` barriers with `onErrors: "pause"` when an
 *   upstream sibling failed) park arrived items cleanly under `reasonCode: "breakpoint"`
 *   so Studio / CLI can inspect, retry failed items, and click Continue.
 */
export async function advancePipelineBarriers(
	options: AdvancePipelineBarriersOptions,
): Promise<PipelineCampaignItemSummary[]> {
	const {
		runtime,
		pipeline,
		pipelineRunId,
		datasetRef,
		kind,
		itemsTotal,
		projectConfig,
		effectiveBatchConfig,
		batchMode,
		baseMaxInFlight,
		pollIntervalMs,
		stageBarrier,
		skipBreakpoints,
		forceReleaseBarrierId,
		onlyItemKeys,
		batchTransportOverride,
		modelOverride,
		policyOverride,
		evaluateEmbedder,
	} = options;

	const barrierNodes = pipeline.graph.nodes.filter((n) => n.kind === "barrier");
	if (barrierNodes.length === 0) return [];

	const ancestorsByStage = buildStageAncestorMap(pipeline.graph);
	const readiness =
		batchMode !== "none"
			? validatePipelineBatchReadiness(pipeline, {
					...(projectConfig ?? {}),
					batch: effectiveBatchConfig,
				})
			: undefined;
	const batchEligibleStages = new Set(
		(readiness?.stages ?? [])
			.filter((s) => s.mode === "batch")
			.map((s) => s.stageId),
	);

	const latestSummaryByItemKey = new Map<string, PipelineCampaignItemSummary>();

	// Loop so multiple sequential `"auto"` barriers in the same run can advance cleanly.
	for (let pass = 0; pass < barrierNodes.length + 2; pass += 1) {
		let releasedAnyInPass = false;

		const [runRowsRes, stageRowsRes, openBatchesRes, campaignHeaderRes] =
			await Promise.all([
				runtime.client.execute({
					sql: `SELECT run_id, item_key, item_label, status, error, suspend_json, workflow_execution_id
					      FROM runs
					      WHERE pipeline_run_id = ? AND probe_id = ?
					      ORDER BY started_at, item_key`,
					args: [pipelineRunId, pipeline.id],
				}),
				runtime.client.execute({
					sql: `SELECT run_id, stage_id, status
					      FROM pipeline_stage_results
					      WHERE pipeline_run_id = ?`,
					args: [pipelineRunId],
				}),
				batchMode !== "none"
					? runtime.client
							.execute({
								sql: `SELECT DISTINCT stage_id FROM batch_jobs
								      WHERE pipeline_run_id = ?
								        AND superseded_at IS NULL
								        AND status IN ('collecting', 'submitting', 'validating', 'in_progress', 'finalizing')`,
								args: [pipelineRunId],
							})
							.catch(() => ({ rows: [] as Array<Record<string, unknown>> }))
					: Promise.resolve({ rows: [] as Array<Record<string, unknown>> }),
				runtime.client
					.execute({
						sql: "SELECT mode FROM pipeline_runs WHERE pipeline_run_id = ? LIMIT 1",
						args: [pipelineRunId],
					})
					.catch(() => ({ rows: [] as Array<Record<string, unknown>> })),
			]);

		const runRows = runRowsRes.rows;
		if (runRows.length === 0) break;

		const effectiveCampaignMode = String(
			campaignHeaderRes.rows[0]?.mode ?? pipeline.execution?.mode ?? "settle",
		);
		const hasActiveWorkerRun = runRows.some((r) => {
			const s = String(r.status);
			return s === "running" || s === "evaluating";
		});
		const hasAnyErrorOrBlocked =
			runRows.some((r) => String(r.status) === "error") ||
			stageRowsRes.rows.some((sr) => {
				const s = String(sr.status);
				return s === "error" || s === "blocked";
			});
		const haltedEarlyOnFailFast =
			effectiveCampaignMode === "fail_fast" &&
			!hasActiveWorkerRun &&
			hasAnyErrorOrBlocked;

		const openBatchStages = new Set(
			openBatchesRes.rows.map((r) => String(r.stage_id ?? "")),
		);

		const stageStatusByRun = new Map<string, Map<string, string>>();
		const completedByRun = new Map<string, Set<string>>();
		for (const sr of stageRowsRes.rows) {
			const rid = String(sr.run_id);
			const sid = String(sr.stage_id);
			const st = String(sr.status);
			let map = stageStatusByRun.get(rid);
			if (!map) {
				map = new Map();
				stageStatusByRun.set(rid, map);
			}
			map.set(sid, st);
			if (st === "done" || st === "skipped") {
				let cset = completedByRun.get(rid);
				if (!cset) {
					cset = new Set();
					completedByRun.set(rid, cset);
				}
				cset.add(sid);
			}
		}

		for (const barrierNode of barrierNodes) {
			const barrierId = barrierNode.id;
			const ancestors = ancestorsByStage.get(barrierId) ?? new Set<string>();
			const isForcedRelease = forceReleaseBarrierId === barrierId;

			const waitingHere: Array<{
				runId: string;
				itemKey: string;
				itemLabel: string;
				reasonCode: string;
				workflowExecutionId: string;
			}> = [];
			let hasUpstreamInFlight =
				!isForcedRelease &&
				!haltedEarlyOnFailFast &&
				typeof itemsTotal === "number" &&
				itemsTotal > 0 &&
				runRows.length < itemsTotal;
			let hasUpstreamErrorOrBlock = false;

			for (const openStage of openBatchStages) {
				if (ancestors.has(openStage)) {
					hasUpstreamInFlight = true;
				}
			}

			for (const row of runRows) {
				const rid = String(row.run_id);
				const ik = String(row.item_key ?? rid);
				const il = String(row.item_label ?? ik);
				const st = String(row.status);
				const perRunStages = stageStatusByRun.get(rid) ?? new Map();
				const barrierStageStatus = perRunStages.get(barrierId);

				if (barrierStageStatus === "done" || barrierStageStatus === "skipped") {
					continue;
				}

				let snapStageId: string | undefined;
				let snapReasonCode: string | undefined;
				if (row.suspend_json) {
					try {
						const snap = JSON.parse(String(row.suspend_json)) as {
							stageId?: unknown;
							reasonCode?: unknown;
						};
						if (typeof snap.stageId === "string") snapStageId = snap.stageId;
						if (typeof snap.reasonCode === "string")
							snapReasonCode = snap.reasonCode;
					} catch {
						// ignore malformed suspend_json
					}
				}

				const isParkedAtThisBarrier =
					st === "suspended" &&
					(snapStageId === barrierId ||
						barrierStageStatus === "waiting_barrier") &&
					(snapReasonCode === "waiting_barrier" ||
						(isForcedRelease && snapReasonCode === "breakpoint"));

				if (isParkedAtThisBarrier) {
					if (!onlyItemKeys || onlyItemKeys.has(ik)) {
						waitingHere.push({
							runId: rid,
							itemKey: ik,
							itemLabel: il,
							reasonCode: snapReasonCode ?? "waiting_barrier",
							workflowExecutionId:
								row.workflow_execution_id != null &&
								String(row.workflow_execution_id).length > 0
									? String(row.workflow_execution_id)
									: rid,
						});
					}
					continue;
				}

				if (st === "running" || st === "evaluating") {
					// Active run that hasn't crossed `barrierId` yet
					let isDownstreamOnly = false;
					if (perRunStages.size > 0 && ancestors.size > 0) {
						const allAncestorsSettled = [...ancestors].every((anc) => {
							const ast = perRunStages.get(anc);
							return ast === "done" || ast === "skipped";
						});
						if (
							allAncestorsSettled &&
							[...perRunStages.keys()].some(
								(sid) => !ancestors.has(sid) && sid !== barrierId,
							)
						) {
							isDownstreamOnly = true;
						}
					}
					if (!isDownstreamOnly) {
						hasUpstreamInFlight = true;
					}
					continue;
				}

				if (st === "suspended") {
					if (snapReasonCode === "waiting_batch") {
						if (!snapStageId || ancestors.has(snapStageId)) {
							hasUpstreamInFlight = true;
						}
						continue;
					}
					const suspendedOnUpstreamAncestor =
						(snapStageId !== undefined && ancestors.has(snapStageId)) ||
						[...perRunStages.entries()].some(
							([sid, sst]) =>
								ancestors.has(sid) &&
								(sst === "suspended" ||
									sst === "waiting_barrier" ||
									sst === "waiting_batch" ||
									sst === "running"),
						) ||
						(snapStageId === undefined &&
							ancestors.size > 0 &&
							![...ancestors].every((anc) => {
								const ast = perRunStages.get(anc);
								return ast === "done" || ast === "skipped";
							}));
					if (suspendedOnUpstreamAncestor) {
						hasUpstreamInFlight = true;
					}
					continue;
				}

				for (const [sid, sst] of perRunStages) {
					if (ancestors.has(sid)) {
						if (sst === "waiting_batch" || sst === "running") {
							hasUpstreamInFlight = true;
						}
						if (sst === "error" || sst === "blocked") {
							hasUpstreamErrorOrBlock = true;
						}
					}
				}
				if (st === "error") {
					const failedDownstream = [...perRunStages.entries()].some(
						([sid, sst]) =>
							!ancestors.has(sid) &&
							sid !== barrierId &&
							(sst === "error" || sst === "blocked"),
					);
					if (!failedDownstream) {
						hasUpstreamErrorOrBlock = true;
					}
				}
			}

			if (waitingHere.length === 0 || hasUpstreamInFlight) {
				continue;
			}

			let effectiveMode: PipelineBarrierMode =
				isForcedRelease || skipBreakpoints
					? "auto"
					: (barrierNode.barrierMode ?? "auto");
			let pausedOnErrors = false;
			if (
				effectiveMode === "auto" &&
				!isForcedRelease &&
				barrierNode.onErrors === "pause" &&
				hasUpstreamErrorOrBlock
			) {
				effectiveMode = "pause";
				pausedOnErrors = true;
			}

			if (effectiveMode === "pause") {
				const needPromotion = waitingHere.filter(
					(w) => w.reasonCode !== "breakpoint",
				);
				if (needPromotion.length > 0) {
					await promoteWaitingBarrierItemsToBreakpoint(
						runtime,
						pipelineRunId,
						barrierId,
						barrierNode.label,
						needPromotion,
						pausedOnErrors,
					);
				}
				continue;
			}

			// Release the full converged cohort across `barrierId`!
			await runtime.journal.updatePipelineRunStatus(pipelineRunId, "running");

			// Check if any downstream stage depends on `barrierId` and uses batching
			const hasDownstreamBatch =
				batchMode !== "none" && batchEligibleStages.size > 0;

			const itemMetaByRunId = new Map<
				string,
				{ itemKey: string; itemLabel?: string }
			>();
			for (const w of waitingHere) {
				itemMetaByRunId.set(w.runId, {
					itemKey: w.itemKey,
					itemLabel: w.itemLabel,
				});
			}

			if (!hasDownstreamBatch) {
				await runAdaptiveItemWindow({
					items: waitingHere,
					maxInFlight: baseMaxInFlight,
					executeItem: async (w) => {
						await runtime.compactExecutionStateIfOversized?.(
							w.workflowExecutionId,
						);
						const itemProbe = compilePipelineItemProbe(pipeline, {
							runtime,
							pipeline,
							pipelineRunId,
							datasetRef,
							kind,
							itemsTotal: options.itemsTotal,
							skipBreakpoints,
							itemKey: w.itemKey,
							itemLabel: w.itemLabel,
							itemMetaByRunId,
							modelOverride,
							policyOverride,
							evaluateEmbedder,
						});
						const summary = await runtime.resumeHitlProbe(itemProbe, {
							runId: w.runId,
							action: "continue",
							resumeData: { __aqvenBarrierRelease: true, action: "continue" },
							skipLifecycleHooks: true,
							modelOverride,
							policyOverride,
						});
						if (shouldReleaseItemExecution(summary)) {
							runtime.releaseExecution?.(summary.runId);
						}
						latestSummaryByItemKey.set(w.itemKey, {
							itemKey: w.itemKey,
							itemLabel: w.itemLabel,
							runId: summary.runId,
							status: summary.status,
							...(summary.error ? { error: summary.error } : {}),
							...(summary.suspension ? { suspension: summary.suspension } : {}),
						});
						return {
							status: summary.status,
							error: summary.error,
							rateLimitedRetries: summary.rateLimitedRetries,
						};
					},
				});
			} else {
				const sliceSize = Math.max(
					1,
					effectiveBatchConfig.waveMaxItems ??
						Math.max(baseMaxInFlight, waitingHere.length, 512),
				);
				const releasingRunIds = new Set(waitingHere.map((w) => w.runId));
				const externalWaitingBatchStages =
					await queryExternalWaitingBatchStages(
						runtime.client,
						pipelineRunId,
						releasingRunIds,
					);

				for (let offset = 0; offset < waitingHere.length; offset += sliceSize) {
					const slice = waitingHere.slice(offset, offset + sliceSize);
					const waveCoordinator = new CampaignWaveCoordinator({
						runtime,
						pipelineRunId,
						pipelineId: pipeline.id,
						batchConfig: effectiveBatchConfig,
						transportOverride: batchTransportOverride,
						detach: batchMode === "detach",
						pollIntervalMs,
						graph: pipeline.graph,
						stageBarrier,
						externalWaitingBatchStages,
					});
					for (const w of slice) {
						const passed = new Set(completedByRun.get(w.runId) ?? []);
						passed.add(barrierId);
						waveCoordinator.registerActiveItem(w.runId, passed);
					}

					const first = slice[0] as (typeof slice)[number];
					const sharedItemProbe = compilePipelineItemProbe(pipeline, {
						runtime,
						pipeline,
						pipelineRunId,
						datasetRef,
						kind,
						itemsTotal: options.itemsTotal,
						skipBreakpoints,
						itemKey: first.itemKey,
						itemLabel: first.itemLabel,
						itemMetaByRunId,
						waveCoordinator,
						modelOverride,
						policyOverride,
						evaluateEmbedder,
					});

					for (const w of slice) {
						await runtime.compactExecutionStateIfOversized?.(
							w.workflowExecutionId,
						);
					}

					await Promise.all(
						slice.map(async (w) => {
							let shouldRelease = true;
							try {
								const summary = await runtime.resumeHitlProbe(sharedItemProbe, {
									runId: w.runId,
									action: "continue",
									resumeData: {
										__aqvenBarrierRelease: true,
										action: "continue",
									},
									skipLifecycleHooks: true,
									modelOverride,
									policyOverride,
								});
								shouldRelease = shouldReleaseItemExecution(summary);
								latestSummaryByItemKey.set(w.itemKey, {
									itemKey: w.itemKey,
									itemLabel: w.itemLabel,
									runId: summary.runId,
									status: summary.status,
									...(summary.error ? { error: summary.error } : {}),
									...(summary.suspension
										? { suspension: summary.suspension }
										: {}),
								});
							} finally {
								if (shouldRelease) {
									runtime.releaseExecution?.(w.runId);
								}
								waveCoordinator.removeActiveItem(w.runId);
							}
						}),
					);
				}
			}

			releasedAnyInPass = true;
			break;
		}

		if (!releasedAnyInPass) {
			break;
		}
	}

	return [...latestSummaryByItemKey.values()];
}
