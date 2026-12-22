import { randomUUID } from "node:crypto";
import { contentHash } from "@aqven/core";
import {
	PIPELINE_EXECUTION_MODES,
	RUN_KINDS,
	STAGE_CHECK_POLICIES,
	createPlatformDb,
	isOneOf,
} from "@aqven/db";
import type {
	AcceptPipelineSmokeInput,
	ControllerAlertItem,
	HitlNotificationItem,
	HitlNotificationsSummary,
	HitlResumeRequest,
	HitlResumeResult,
	MetricContract,
	OrchestratorDesiredState,
	OrchestratorJobSummary,
	PipelineAcceptanceRecordView,
	PipelineAcceptanceView,
	PipelineBatchLaunchMode,
	PipelineDetail,
	PipelineExecutionMode,
	PipelineGraphDto,
	PipelineGraphNodeDto,
	PipelineHitlGroup,
	PipelineItemRow,
	PipelineLaunchResult,
	PipelineNodeKind,
	PipelineRetryRequest,
	PipelineRetryResult,
	PipelineRunDetail,
	PipelineRunListItem,
	PipelineRunStatus,
	PipelineStageCheckRollup,
	PipelineStageMetricRollup,
	PipelineStageRollup,
	PipelineStageStatus,
	PipelineStopRequest,
	PipelineStopResult,
	PipelineSummary,
	PipelineValidationItem,
	RunKind,
	RunStatus,
	RunSuspensionView,
	StageCheckPolicy,
} from "@aqven/shared";
import type { Client } from "@libsql/client";
import { validatePipelineBatchReadiness } from "../batch-validate";
import { probeContractSnapshot } from "../contract-snapshot";
import { ControllerRpcError } from "../controller/client";
import { JobStore, TERMINAL_JOB_PHASES } from "../controller/job-store";
import {
	readControllerInfo,
	resolveControllerPaths,
} from "../controller/paths";
import { CheckpointHashMismatchError, NonRetryableJobError } from "../errors";
import { decodeStoredBody, storedJson } from "../journal-read/dto";
import {
	type PipelineDefinition,
	type PipelineGraph,
	compilePipelineItemProbe,
	createPipelineRunExportZipStream,
	resumePipelineHitl,
	retryPipelineRun,
	validatePipelineDefinition,
} from "../pipeline";
import {
	EntityNotFoundError,
	evaluateControllerWatchdog,
	isProcessAlive,
} from "../repositories";
import { reconcilePipelineRunHeaderFromSiblings } from "../repositories/campaign-rollup";
import { createProbeRuntime } from "../runtime";
import {
	ACTIVE_BATCH_JOB_STATUSES,
	cancelBatchViaApi,
	listBatchJobsOf,
} from "./batches";
import {
	type ApiContext,
	withApiController,
	withPassiveApiController,
} from "./context";
import { readDatasetPreview } from "./datasets";
import { datasetMeta, msBetween, round4 } from "./journal";
import { ApiError } from "./routes";
import {
	enrichGenericStageFailureText,
	parseGenericStageFailureStageId,
	resolveStageFailureDetails,
} from "./stage-error-resolver";

type Row = Record<string, unknown>;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function hasPipelineTables(client: Client): Promise<boolean> {
	const res = await client.execute(
		"SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('pipeline_runs', 'pipeline_stage_results')",
	);
	return Number(res.rows[0]?.n ?? 0) === 2;
}

function toGraphDto(graph: PipelineGraph | unknown): PipelineGraphDto {
	if (!isPlainRecord(graph)) return { nodes: [], edges: [] };
	const rawNodes = Array.isArray(graph.nodes) ? graph.nodes : [];
	const rawEdges = Array.isArray(graph.edges) ? graph.edges : [];
	const nodes: PipelineGraphNodeDto[] = rawNodes
		.filter(isPlainRecord)
		.map((n) => {
			const contract = isPlainRecord(n.contract) ? n.contract : undefined;
			const checks = Array.isArray(n.checks)
				? (n.checks as PipelineGraphNodeDto["checks"])
				: Array.isArray(contract?.checks)
					? (contract.checks as PipelineGraphNodeDto["checks"])
					: undefined;
			const metrics = Array.isArray(n.metrics)
				? (n.metrics as MetricContract[])
				: Array.isArray(contract?.metrics)
					? (contract.metrics as MetricContract[])
					: undefined;
			return {
				id: String(n.id ?? ""),
				kind: (typeof n.kind === "string"
					? n.kind
					: "probe") as PipelineNodeKind,
				label: String(n.label ?? n.id ?? ""),
				...(typeof n.probeId === "string" ? { probeId: n.probeId } : {}),
				...(typeof n.pipelineId === "string"
					? { pipelineId: n.pipelineId }
					: {}),
				...(typeof n.parentPipelineStageId === "string"
					? { parentPipelineStageId: n.parentPipelineStageId }
					: {}),
				...(typeof n.branchGroup === "string"
					? { branchGroup: n.branchGroup }
					: {}),
				...(typeof n.branchKey === "string" ? { branchKey: n.branchKey } : {}),
				...(n.conditional === true ? { conditional: true } : {}),
				...(typeof n.onCheckFail === "string"
					? { onCheckFail: n.onCheckFail as StageCheckPolicy }
					: {}),
				...(n.barrierMode === "auto" || n.barrierMode === "pause"
					? { barrierMode: n.barrierMode }
					: {}),
				...(n.onErrors === "continue" || n.onErrors === "pause"
					? { onErrors: n.onErrors }
					: {}),
				dependsOn: Array.isArray(n.dependsOn) ? n.dependsOn.map(String) : [],
				...(checks ? { checks } : {}),
				...(metrics ? { metrics } : {}),
			};
		});
	const edges = rawEdges.filter(isPlainRecord).map((e) => ({
		from: String(e.from ?? ""),
		to: String(e.to ?? ""),
		...(e.conditional === true ? { conditional: true } : {}),
	}));
	return { nodes, edges };
}

/** Extract a single numeric scalar from any of AQVEN's 5 metric shapes. */
function extractNumericMetricValue(
	value: unknown,
	contract?: MetricContract,
): number | null {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (!isPlainRecord(value)) return null;
	if (contract?.headlineKey && contract.headlineKey in value) {
		const hk = value[contract.headlineKey];
		if (typeof hk === "number" && Number.isFinite(hk)) return hk;
	}
	if ("value" in value) {
		const v = value.value;
		return typeof v === "number" && Number.isFinite(v) ? v : null;
	}
	if (typeof value.mean === "number" && Number.isFinite(value.mean)) {
		return value.mean;
	}
	if (typeof value.total === "number" && Number.isFinite(value.total)) {
		return value.total;
	}
	if (Array.isArray(value.stages) && value.stages.length > 0) {
		const last = value.stages[value.stages.length - 1];
		if (
			isPlainRecord(last) &&
			typeof last.value === "number" &&
			Number.isFinite(last.value)
		) {
			return last.value;
		}
	}
	return null;
}

function quantiles(values: number[]): {
	min: number;
	p50: number;
	mean: number;
	max: number;
} | null {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const sum = sorted.reduce((acc, v) => acc + v, 0);
	const mid = Math.floor(sorted.length / 2);
	const p50 =
		sorted.length % 2 === 1
			? (sorted[mid] as number)
			: ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
	return {
		min: round4(sorted[0] as number),
		p50: round4(p50),
		mean: round4(sum / sorted.length),
		max: round4(sorted[sorted.length - 1] as number),
	};
}

const GENERIC_VOLTAGENT_SUSPEND_REASON = "Step suspended during execution";

function isGenericSuspendReason(reason: unknown): boolean {
	return (
		typeof reason !== "string" ||
		reason.trim().length === 0 ||
		reason.trim() === GENERIC_VOLTAGENT_SUSPEND_REASON
	);
}

function parseSuspensionView(raw: unknown): RunSuspensionView | null {
	const parsed = typeof raw === "string" ? storedJson(raw) : raw;
	if (!isPlainRecord(parsed)) return null;
	const dataRec = isPlainRecord(parsed.suspendData) ? parsed.suspendData : null;
	const dataReason =
		typeof dataRec?.suspendReason === "string" &&
		dataRec.suspendReason.trim().length > 0
			? dataRec.suspendReason.trim()
			: typeof dataRec?.reason === "string" && dataRec.reason.trim().length > 0
				? dataRec.reason.trim()
				: typeof dataRec?.rationale === "string" &&
						dataRec.rationale.trim().length > 0
					? dataRec.rationale.trim()
					: undefined;
	const resolvedReason = !isGenericSuspendReason(parsed.reason)
		? String(parsed.reason)
		: (dataReason ??
			(typeof parsed.reason === "string" ? parsed.reason : undefined));
	return {
		...(typeof parsed.stepId === "string" ? { stepId: parsed.stepId } : {}),
		...(typeof parsed.stageId === "string" ? { stageId: parsed.stageId } : {}),
		...(resolvedReason ? { reason: resolvedReason } : {}),
		...(typeof parsed.reasonCode === "string"
			? { reasonCode: parsed.reasonCode }
			: {}),
		...(parsed.suspendData !== undefined
			? { suspendData: parsed.suspendData }
			: {}),
		...(Array.isArray(parsed.availableActions)
			? {
					availableActions: parsed.availableActions.filter(
						(a): a is string => typeof a === "string",
					),
				}
			: {}),
		suspendedAt:
			typeof parsed.suspendedAt === "string"
				? parsed.suspendedAt
				: new Date(0).toISOString(),
	};
}

async function loadPipelineRunListItems(
	client: Client,
	pipelineId?: string,
): Promise<PipelineRunListItem[]> {
	if (!(await hasPipelineTables(client))) return [];
	const subqueries = `
		(SELECT COUNT(DISTINCT psr.run_id)
		 FROM pipeline_stage_results psr
		 WHERE psr.pipeline_run_id = pr.pipeline_run_id
		   AND psr.status = 'blocked') AS blocked_items,
		(SELECT COUNT(DISTINCT psr.run_id)
		 FROM pipeline_stage_results psr
		 WHERE psr.pipeline_run_id = pr.pipeline_run_id
		   AND psr.status = 'waiting_batch') AS waiting_batch_items,
		(SELECT COUNT(DISTINCT psr.run_id)
		 FROM pipeline_stage_results psr
		 WHERE psr.pipeline_run_id = pr.pipeline_run_id
		   AND psr.status = 'waiting_barrier') AS waiting_barrier_items,
		(SELECT COUNT(*) FROM runs r WHERE r.pipeline_run_id = pr.pipeline_run_id AND r.status = 'done') AS live_done,
		(SELECT COUNT(*) FROM runs r
		 WHERE r.pipeline_run_id = pr.pipeline_run_id
		   AND r.status = 'suspended'
		   AND COALESCE(json_extract(r.suspend_json, '$.reasonCode'), '') NOT IN ('waiting_batch', 'waiting_barrier')
		   AND NOT EXISTS (
		     SELECT 1 FROM pipeline_stage_results psr
		     WHERE psr.pipeline_run_id = r.pipeline_run_id
		       AND psr.run_id = r.run_id
		       AND psr.status IN ('waiting_batch', 'waiting_barrier')
		   )) AS live_suspended,
		(SELECT COUNT(*) FROM runs r WHERE r.pipeline_run_id = pr.pipeline_run_id AND r.status = 'error') AS live_error,
		(SELECT COUNT(*) FROM runs r WHERE r.pipeline_run_id = pr.pipeline_run_id AND r.status = 'aborted') AS live_aborted,
		(SELECT COUNT(*) FROM runs r WHERE r.pipeline_run_id = pr.pipeline_run_id AND r.status = 'running') AS live_running,
		(SELECT COALESCE(SUM(psr.cost_usd), 0) FROM pipeline_stage_results psr WHERE psr.pipeline_run_id = pr.pipeline_run_id) AS live_stage_cost
	`;
	const rows = (
		await client.execute(
			pipelineId
				? {
						sql: `SELECT pr.*, ${subqueries}
						      FROM pipeline_runs pr
						      WHERE pr.pipeline_id = ?
						      ORDER BY pr.started_at DESC`,
						args: [pipelineId],
					}
				: `SELECT pr.*, ${subqueries}
				   FROM pipeline_runs pr
				   ORDER BY pr.started_at DESC`,
		)
	).rows as unknown as Row[];

	return rows.map((row) => {
		const id = String(row.pipeline_run_id);
		const stats = row.stats_json
			? (storedJson(String(row.stats_json)) as {
					counts?: Record<string, number>;
					costUsd?: number;
				} | null)
			: null;
		const countsRaw = stats?.counts;
		const datasetRef = String(row.dataset_ref ?? "");
		const startedAt = String(row.started_at ?? "");
		const finishedAt = row.finished_at ? String(row.finished_at) : null;
		return {
			id,
			shortId: id.slice(0, 8),
			pipelineId: String(row.pipeline_id),
			pipelineHash: String(row.pipeline_hash),
			kind: String(row.kind) as RunKind,
			status: String(row.status) as PipelineRunStatus,
			datasetRef,
			datasetLabel: datasetMeta(datasetRef).label,
			mode: String(row.mode) as PipelineExecutionMode,
			onCheckFail: String(row.on_check_fail) as StageCheckPolicy,
			itemsTotal: Number(row.items_total ?? 0),
			counts: {
				done: Number(row.live_done ?? countsRaw?.done ?? 0),
				suspended: Number(row.live_suspended ?? countsRaw?.suspended ?? 0),
				waitingBatch: Number(
					row.waiting_batch_items ?? countsRaw?.waitingBatch ?? 0,
				),
				waitingBarrier: Number(
					row.waiting_barrier_items ?? countsRaw?.waitingBarrier ?? 0,
				),
				error: Number(row.live_error ?? countsRaw?.error ?? 0),
				blocked: Number(row.blocked_items ?? 0),
				aborted: Number(row.live_aborted ?? countsRaw?.aborted ?? 0),
				running: Number(row.live_running ?? countsRaw?.running ?? 0),
			},
			costUsd: round4(
				Number(
					stats?.costUsd && stats.costUsd > 0
						? stats.costUsd
						: (row.live_stage_cost ?? 0),
				),
			),
			durationMs: finishedAt
				? Math.max(0, msBetween(startedAt, finishedAt))
				: Math.max(0, Date.now() - Date.parse(startedAt)),
			startedAt,
			finishedAt,
		};
	});
}

function summaryFromLivePipeline(
	def: PipelineDefinition,
	runs: PipelineRunListItem[],
): PipelineSummary {
	const graph = toGraphDto(def.graph);
	return {
		id: def.id,
		name: def.name ?? def.id,
		version: String(def.version),
		description: def.description ?? "",
		stageCount: graph.nodes.length,
		mode: def.execution?.mode ?? "settle",
		onCheckFail: def.execution?.onCheckFail ?? "block",
		graph,
		runsTotal: runs.length,
		runsOk: runs.filter((r) => r.status === "done").length,
		latestRun: runs[0] ?? null,
	};
}

export async function pipelineSummariesOf(
	ctx: ApiContext,
): Promise<PipelineSummary[]> {
	const allRuns = await loadPipelineRunListItems(ctx.client);
	const runsByPipeline = new Map<string, PipelineRunListItem[]>();
	for (const r of allRuns) {
		const list = runsByPipeline.get(r.pipelineId) ?? [];
		list.push(r);
		runsByPipeline.set(r.pipelineId, list);
	}

	const summaries: PipelineSummary[] = [];
	const seen = new Set<string>();
	for (const [id, entry] of ctx.pipelines ?? new Map()) {
		seen.add(id);
		summaries.push(
			summaryFromLivePipeline(entry.definition, runsByPipeline.get(id) ?? []),
		);
	}

	// Include historical persisted pipelines even if no longer on disk
	for (const [pipelineId, runs] of runsByPipeline.entries()) {
		if (seen.has(pipelineId)) continue;
		const latest = runs[0];
		if (!latest) continue;
		const defRow = (
			await ctx.client.execute({
				sql: `SELECT version, CAST(content_json AS BLOB) AS content_json,
				             typeof(content_json) AS content_json_storage,
				             CAST(graph_json AS BLOB) AS graph_json,
				             typeof(graph_json) AS graph_json_storage
				      FROM definitions WHERE hash = ? LIMIT 1`,
				args: [latest.pipelineHash],
			})
		).rows[0] as unknown as Row | undefined;
		const content = defRow
			? (storedJson(
					decodeStoredBody(defRow.content_json, defRow.content_json_storage),
				) as Record<string, unknown> | null)
			: null;
		const rawGraph = defRow
			? storedJson(
					decodeStoredBody(defRow.graph_json, defRow.graph_json_storage),
				)
			: null;
		const graph = toGraphDto(rawGraph ?? content?.graph);
		summaries.push({
			id: pipelineId,
			name:
				typeof content?.name === "string" ? content.name : String(pipelineId),
			version: defRow ? String(defRow.version) : "1",
			description:
				typeof content?.description === "string" ? content.description : "",
			stageCount: graph.nodes.length,
			mode: latest.mode,
			onCheckFail: latest.onCheckFail,
			graph,
			runsTotal: runs.length,
			runsOk: runs.filter((r) => r.status === "done").length,
			latestRun: latest,
		});
	}

	return summaries;
}

export function currentPipelineHash(live: PipelineDefinition): string {
	if (live.sourceHash) {
		return contentHash({
			id: live.id,
			version: String(live.version),
			source: live.sourceHash,
		});
	}
	const compiled = compilePipelineItemProbe(live);
	return compiled.content
		? contentHash(compiled.content() as Record<string, unknown>)
		: contentHash({ id: live.id, version: String(live.version) });
}

export async function pipelineDetailOf(
	ctx: ApiContext,
	pipelineId: string,
): Promise<PipelineDetail | null> {
	const runs = await loadPipelineRunListItems(ctx.client, pipelineId);
	const live = ctx.pipelines?.get(pipelineId)?.definition;
	if (!live && runs.length === 0) return null;
	if (live) {
		const topSnap = probeContractSnapshot(compilePipelineItemProbe(live));
		const validationRes = validatePipelineDefinition(live);
		const issues: PipelineValidationItem[] = validationRes.diagnostics
			.filter((d) => d.severity === "error")
			.map((d) => ({
				code: d.code,
				message: d.message,
				...(d.stageId ? { stageId: d.stageId, path: d.stageId } : {}),
			}));
		const warnings: PipelineValidationItem[] = validationRes.diagnostics
			.filter((d) => d.severity === "warning")
			.map((d) => ({
				code: d.code,
				message: d.message,
				...(d.stageId ? { stageId: d.stageId, path: d.stageId } : {}),
			}));
		return {
			...summaryFromLivePipeline(live, runs),
			hash: currentPipelineHash(live) || runs[0]?.pipelineHash || "",
			runs,
			...(topSnap?.checks && topSnap.checks.length > 0
				? { checks: topSnap.checks }
				: {}),
			...(topSnap?.metrics && topSnap.metrics.length > 0
				? { metrics: topSnap.metrics }
				: {}),
			...(issues.length > 0 || warnings.length > 0
				? { validation: { issues, warnings } }
				: {}),
		};
	}
	const summaries = await pipelineSummariesOf(ctx);
	const found = summaries.find((s) => s.id === pipelineId);
	if (!found) return null;
	return {
		...found,
		hash: runs[0]?.pipelineHash ?? "",
		runs,
	};
}

export async function pipelineRunsOf(
	ctx: ApiContext,
	pipelineId?: string,
): Promise<PipelineRunListItem[]> {
	return loadPipelineRunListItems(ctx.client, pipelineId);
}

export async function pipelineRunDetailOf(
	ctx: ApiContext,
	idOrPrefix: string,
): Promise<PipelineRunDetail | null> {
	if (!(await hasPipelineTables(ctx.client))) return null;
	const matchRows = (
		await ctx.client.execute({
			sql: `SELECT pipeline_run_id FROM pipeline_runs
			      WHERE pipeline_run_id = ? OR pipeline_run_id LIKE ?
			      ORDER BY started_at DESC LIMIT 2`,
			args: [idOrPrefix, `${idOrPrefix}%`],
		})
	).rows;
	if (matchRows.length === 0) return null;
	if (
		matchRows.length > 1 &&
		String(matchRows[0]?.pipeline_run_id) !== idOrPrefix
	) {
		throw new ApiError(400, `Pipeline run prefix "${idOrPrefix}" is ambiguous`);
	}
	const pipelineRunId = String(matchRows[0]?.pipeline_run_id);
	const allRuns = await loadPipelineRunListItems(ctx.client);
	const base = allRuns.find((r) => r.id === pipelineRunId);
	if (!base) return null;

	const live = ctx.pipelines?.get(base.pipelineId)?.definition;
	let livePipelineHash: string | null = null;
	if (live) {
		if (live.sourceHash) {
			livePipelineHash = contentHash({
				id: live.id,
				version: String(live.version),
				source: live.sourceHash,
			});
		} else {
			const effectiveLive: PipelineDefinition = {
				...live,
				execution: {
					...live.execution,
					mode: base.mode,
					onCheckFail: base.onCheckFail,
				},
			};
			const compiledLive = compilePipelineItemProbe(effectiveLive);
			livePipelineHash = compiledLive.content
				? contentHash(compiledLive.content() as Record<string, unknown>)
				: null;
		}
	}
	const hashMismatch = Boolean(
		livePipelineHash && livePipelineHash !== base.pipelineHash,
	);
	const defRow = (
		await ctx.client.execute({
			sql: `SELECT CAST(content_json AS BLOB) AS content_json,
			             typeof(content_json) AS content_json_storage,
			             CAST(graph_json AS BLOB) AS graph_json,
			             typeof(graph_json) AS graph_json_storage
			      FROM definitions WHERE hash = ? LIMIT 1`,
			args: [base.pipelineHash],
		})
	).rows[0] as unknown as Row | undefined;
	const content = defRow
		? (storedJson(
				decodeStoredBody(defRow.content_json, defRow.content_json_storage),
			) as Record<string, unknown> | null)
		: null;
	const persistedGraph = defRow
		? storedJson(decodeStoredBody(defRow.graph_json, defRow.graph_json_storage))
		: null;
	const graph = toGraphDto(
		live?.graph ?? persistedGraph ?? content?.graph ?? { nodes: [], edges: [] },
	);

	const [itemRunRows, stageRows, batches] = await Promise.all([
		ctx.client.execute({
			sql: `SELECT run_id, probe_hash, item_key, item_label, status, started_at, finished_at,
			             CAST(error AS BLOB) AS error, typeof(error) AS error_storage,
			             CAST(stats_json AS BLOB) AS stats_json, typeof(stats_json) AS stats_json_storage,
			             CAST(suspend_json AS BLOB) AS suspend_json, typeof(suspend_json) AS suspend_json_storage
			      FROM runs WHERE pipeline_run_id = ?
			      ORDER BY started_at, item_key`,
			args: [pipelineRunId],
		}),
		ctx.client.execute({
			sql: `SELECT run_id, item_key, stage_id, node_kind, probe_id, status,
			             duration_ms, input_tokens, output_tokens, cost_usd,
			             CAST(error AS BLOB) AS error, typeof(error) AS error_storage,
			             CAST(checks_json AS BLOB) AS checks_json, typeof(checks_json) AS checks_json_storage,
			             CAST(metrics_json AS BLOB) AS metrics_json, typeof(metrics_json) AS metrics_json_storage,
			             CAST(suspend_json AS BLOB) AS suspend_json, typeof(suspend_json) AS suspend_json_storage
			      FROM pipeline_stage_results
			      WHERE pipeline_run_id = ?`,
			args: [pipelineRunId],
		}),
		listBatchJobsOf(ctx.client, {
			pipelineRunId,
			batchConfig: ctx.config?.batch,
		}),
	]);

	// Index stage rows by stageId and by runId
	const stageRowsList = stageRows.rows as unknown as Row[];
	const byStage = new Map<string, Row[]>();
	const byRun = new Map<string, Row[]>();
	for (const row of stageRowsList) {
		const sid = String(row.stage_id);
		const rid = String(row.run_id);
		const sList = byStage.get(sid) ?? [];
		sList.push(row);
		byStage.set(sid, sList);
		const rList = byRun.get(rid) ?? [];
		rList.push(row);
		byRun.set(rid, rList);
	}

	const nodeOrder = new Map(graph.nodes.map((n, idx) => [n.id, idx]));

	// Build per-stage rollups (funnel counts, duration quantiles, cost, checks, metrics min/p50/mean/max)
	const stages: PipelineStageRollup[] = [];
	const stageHeadlineByRunAndStage = new Map<
		string,
		{ label: string; value: number | null }
	>();

	for (const node of graph.nodes) {
		const rowsForStage = byStage.get(node.id) ?? [];
		const counts = {
			done: 0,
			suspended: 0,
			waitingBatch: 0,
			waitingBarrier: 0,
			blocked: 0,
			skipped: 0,
			error: 0,
			running: 0,
		};
		const durations: number[] = [];
		let costUsd = 0;
		let tokensIn = 0;
		let tokensOut = 0;

		const contractByName = new Map(
			(node.metrics ?? []).map((m) => [m.name, m]),
		);
		const checkDescByName = new Map(
			(node.checks ?? []).map((c) => [c.name, c.desc]),
		);

		const metricPointsByName = new Map<
			string,
			Array<{ value: number; itemKey: string; runId: string }>
		>();
		const checkAccByName = new Map<
			string,
			{
				passed: number;
				failed: number;
				skipped: number;
				failedItems: Array<{
					itemKey: string;
					runId: string;
					message?: string;
				}>;
			}
		>();

		for (const sr of rowsForStage) {
			const st = String(sr.status) as PipelineStageStatus;
			if (st === "waiting_batch") {
				counts.waitingBatch += 1;
			} else if (st === "waiting_barrier") {
				counts.waitingBarrier += 1;
			} else if (st in counts) {
				counts[st] += 1;
			}
			if (sr.duration_ms !== null && sr.duration_ms !== undefined) {
				const d = Number(sr.duration_ms);
				if (Number.isFinite(d)) durations.push(d);
			}
			costUsd += Number(sr.cost_usd ?? 0);
			tokensIn += Number(sr.input_tokens ?? 0);
			tokensOut += Number(sr.output_tokens ?? 0);

			const runId = String(sr.run_id);
			const itemKey = String(sr.item_key);

			const rawChecks = storedJson(
				decodeStoredBody(sr.checks_json, sr.checks_json_storage),
			);
			if (Array.isArray(rawChecks)) {
				for (const chk of rawChecks) {
					if (!isPlainRecord(chk) || typeof chk.name !== "string") continue;
					const acc = checkAccByName.get(chk.name) ?? {
						passed: 0,
						failed: 0,
						skipped: 0,
						failedItems: [],
					};
					if (chk.status === "passed") acc.passed += 1;
					else if (chk.status === "skipped") acc.skipped += 1;
					else {
						acc.failed += 1;
						const details = isPlainRecord(chk.details)
							? chk.details
							: undefined;
						acc.failedItems.push({
							itemKey,
							runId,
							...(typeof details?.message === "string"
								? { message: details.message }
								: typeof details?.reason === "string"
									? { message: details.reason }
									: {}),
						});
					}
					checkAccByName.set(chk.name, acc);
				}
			}

			const rawMetrics = storedJson(
				decodeStoredBody(sr.metrics_json, sr.metrics_json_storage),
			);
			if (isPlainRecord(rawMetrics)) {
				let pickedHeadline: { label: string; value: number | null } | null =
					null;
				for (const [mName, mVal] of Object.entries(rawMetrics)) {
					const contract = contractByName.get(mName);
					const num = extractNumericMetricValue(mVal, contract);
					if (num !== null) {
						const pts = metricPointsByName.get(mName) ?? [];
						pts.push({ value: num, itemKey, runId });
						metricPointsByName.set(mName, pts);
						if (contract?.primary) {
							pickedHeadline = { label: mName, value: round4(num) };
						} else if (!pickedHeadline) {
							pickedHeadline = { label: mName, value: round4(num) };
						}
					}
				}
				if (pickedHeadline) {
					stageHeadlineByRunAndStage.set(
						`${runId}::${node.id}`,
						pickedHeadline,
					);
				}
			}
		}

		const metricsRollup: PipelineStageMetricRollup[] = [];
		const orderedMetricNames = [
			...(node.metrics ?? []).map((m) => m.name),
			...[...metricPointsByName.keys()].filter((k) => !contractByName.has(k)),
		];
		for (const mName of orderedMetricNames) {
			const pts = metricPointsByName.get(mName);
			if (!pts || pts.length === 0) continue;
			const sortedPts = [...pts].sort((a, b) => a.value - b.value);
			const q = quantiles(sortedPts.map((p) => p.value));
			if (!q) continue;
			const contract = contractByName.get(mName);
			const minPt = sortedPts[0];
			const maxPt = sortedPts[sortedPts.length - 1];
			metricsRollup.push({
				name: mName,
				label: mName,
				...(contract?.unit ? { unit: String(contract.unit) } : {}),
				...(contract?.polarity ? { polarity: contract.polarity } : {}),
				...(contract?.primary ? { primary: true } : {}),
				...(contract?.target !== undefined ? { target: contract.target } : {}),
				count: pts.length,
				min: q.min,
				p50: q.p50,
				mean: q.mean,
				max: q.max,
				...(minPt
					? { minItem: { itemKey: minPt.itemKey, runId: minPt.runId } }
					: {}),
				...(maxPt
					? { maxItem: { itemKey: maxPt.itemKey, runId: maxPt.runId } }
					: {}),
			});
		}

		const headlineMetric =
			metricsRollup.find((m) => m.primary) ?? metricsRollup[0] ?? null;

		const checksRollup: PipelineStageCheckRollup[] = [
			...checkAccByName.entries(),
		].map(([name, acc]) => ({
			name,
			...(checkDescByName.get(name) ? { desc: checkDescByName.get(name) } : {}),
			passed: acc.passed,
			failed: acc.failed,
			skipped: acc.skipped,
			total: acc.passed + acc.failed + acc.skipped,
			failedItems: acc.failedItems,
		}));

		stages.push({
			stageId: node.id,
			label: node.label,
			kind: node.kind,
			...(node.probeId ? { probeId: node.probeId } : {}),
			counts,
			durationMs: quantiles(durations),
			costUsd: round4(costUsd),
			tokensIn,
			tokensOut,
			headlineMetric,
			metrics: metricsRollup,
			checks: checksRollup,
		});
	}

	// Build HITL groups + full items table
	const hitlBuckets = new Map<
		string,
		{
			stageId: string;
			probeId?: string;
			reasonCode: string;
			reason: string;
			actions: Set<string>;
			items: PipelineHitlGroup["sampleItems"];
		}
	>();

	const items: PipelineItemRow[] = [];
	const stagesTotal = graph.nodes.length;
	const genericItemFailures: Array<{ runId: string; stageId: string }> = [];
	for (const r of itemRunRows.rows as unknown as Row[]) {
		const runId = String(r.run_id);
		const errorRaw = decodeStoredBody(r.error, r.error_storage);
		const parsedStageId =
			typeof errorRaw === "string"
				? parseGenericStageFailureStageId(errorRaw)
				: null;
		if (parsedStageId) {
			genericItemFailures.push({ runId, stageId: parsedStageId });
		}
	}
	const itemFailureDetails = await resolveStageFailureDetails(
		ctx.client,
		genericItemFailures,
	);

	for (const r of itemRunRows.rows as unknown as Row[]) {
		const runId = String(r.run_id);
		const itemKey = String(r.item_key ?? runId);
		const itemLabel = String(r.item_label ?? itemKey);
		const status = String(r.status) as RunStatus;
		const startedAt = String(r.started_at ?? "");
		const finishedAt = r.finished_at ? String(r.finished_at) : null;
		const errorRaw = decodeStoredBody(r.error, r.error_storage);
		const rawErrorStr =
			typeof errorRaw === "string" && errorRaw.length > 0 ? errorRaw : null;
		const error = enrichGenericStageFailureText(
			rawErrorStr,
			runId,
			itemFailureDetails,
		);
		const runSuspension = parseSuspensionView(
			decodeStoredBody(r.suspend_json, r.suspend_json_storage),
		);
		const stats = storedJson(
			decodeStoredBody(r.stats_json, r.stats_json_storage),
		) as { usage?: { cost?: number } } | null;

		const runStages = [...(byRun.get(runId) ?? [])].sort(
			(a, b) =>
				(nodeOrder.get(String(a.stage_id)) ?? 999) -
				(nodeOrder.get(String(b.stage_id)) ?? 999),
		);
		const stagesCompleted = runStages.filter(
			(s) => s.status === "done" || s.status === "skipped",
		).length;
		const nonTerminalOrStopped =
			runStages.find(
				(s) =>
					s.status === "waiting_batch" ||
					s.status === "waiting_barrier" ||
					s.status === "suspended" ||
					s.status === "blocked" ||
					s.status === "error" ||
					s.status === "running",
			) ?? runStages[runStages.length - 1];

		const stageSuspension = nonTerminalOrStopped
			? parseSuspensionView(
					decodeStoredBody(
						nonTerminalOrStopped.suspend_json,
						nonTerminalOrStopped.suspend_json_storage,
					),
				)
			: null;
		const suspension: RunSuspensionView | null =
			stageSuspension && runSuspension
				? {
						...runSuspension,
						...stageSuspension,
						reason: !isGenericSuspendReason(stageSuspension.reason)
							? stageSuspension.reason
							: runSuspension.reason,
						stageId:
							stageSuspension.stageId ??
							runSuspension.stageId ??
							(nonTerminalOrStopped
								? String(nonTerminalOrStopped.stage_id)
								: undefined),
					}
				: (stageSuspension ?? runSuspension);

		const currentStageId = nonTerminalOrStopped
			? String(nonTerminalOrStopped.stage_id)
			: (suspension?.stageId ?? null);
		const currentStageStatus = nonTerminalOrStopped
			? (String(nonTerminalOrStopped.status) as PipelineStageStatus)
			: null;

		let itemCost = Number(stats?.usage?.cost ?? 0);
		if (itemCost === 0 && runStages.length > 0) {
			itemCost = runStages.reduce((acc, s) => acc + Number(s.cost_usd ?? 0), 0);
		}

		const stageHeadlines: Record<
			string,
			{ label: string; value: number | null }
		> = {};
		for (const node of graph.nodes) {
			const h = stageHeadlineByRunAndStage.get(`${runId}::${node.id}`);
			if (h) stageHeadlines[node.id] = h;
		}

		const isWaitingOnBatch =
			currentStageStatus === "waiting_batch" ||
			suspension?.reasonCode === "waiting_batch";
		const isWaitingOnBarrier =
			currentStageStatus === "waiting_barrier" ||
			suspension?.reasonCode === "waiting_barrier";
		if (status === "suspended" && !isWaitingOnBatch && !isWaitingOnBarrier) {
			const stageId = suspension?.stageId ?? currentStageId ?? "unknown_stage";
			const reasonCode = suspension?.reasonCode ?? "suspended";
			const bucketKey = `${stageId}::${reasonCode}`;
			const nodeMeta = graph.nodes.find((n) => n.id === stageId);
			const bucket = hitlBuckets.get(bucketKey) ?? {
				stageId,
				probeId: nodeMeta?.probeId,
				reasonCode,
				reason: suspension?.reason ?? "Suspended awaiting human action",
				actions: new Set<string>(),
				items: [],
			};
			for (const act of suspension?.availableActions ?? []) {
				bucket.actions.add(act);
			}
			if (nodeMeta?.kind !== "barrier") {
				bucket.actions.add("skip_item");
			}
			bucket.items.push({
				itemKey,
				itemLabel,
				runId,
				...(suspension?.suspendData !== undefined
					? { suspendData: suspension.suspendData }
					: {}),
			});
			hitlBuckets.set(bucketKey, bucket);
		}

		items.push({
			itemKey,
			itemLabel,
			runId,
			shortRunId: runId.slice(0, 8),
			status,
			currentStageId,
			currentStageStatus,
			stagesCompleted,
			stagesTotal,
			costUsd: round4(itemCost),
			durationMs: finishedAt
				? Math.max(0, msBetween(startedAt, finishedAt))
				: Math.max(0, Date.now() - Date.parse(startedAt)),
			error:
				status === "error" ||
				status === "aborted" ||
				currentStageStatus === "error" ||
				currentStageStatus === "blocked"
					? error
					: null,
			suspension: isWaitingOnBatch || isWaitingOnBarrier ? null : suspension,
			stageHeadlines,
		});
	}

	const hitlGroups: PipelineHitlGroup[] = [...hitlBuckets.values()]
		.sort((a, b) => b.items.length - a.items.length)
		.map((b) => ({
			stageId: b.stageId,
			...(b.probeId ? { probeId: b.probeId } : {}),
			reasonCode: b.reasonCode,
			reason: b.reason,
			count: b.items.length,
			availableActions: [...b.actions],
			sampleItems: b.items,
		}));

	const hasRetryableItemHashMismatch = Boolean(
		livePipelineHash &&
			(itemRunRows.rows as unknown as Row[]).some((r) => {
				const st = String(r.status);
				return (
					(st === "error" || st === "aborted") &&
					typeof r.probe_hash === "string" &&
					r.probe_hash !== livePipelineHash
				);
			}),
	);

	let orchestratorJob: OrchestratorJobSummary | null = null;
	try {
		const orchTableRes = await ctx.client.execute(
			"SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'orchestrator_jobs' LIMIT 1",
		);
		if (orchTableRes.rows.length > 0) {
			const store = new JobStore(ctx.client);
			const byPipe = await store.listJobs({ pipelineRunId });
			let candidates = byPipe;
			if (candidates.length === 0) {
				const targetRes = await ctx.client.execute({
					sql: `SELECT job_id FROM orchestrator_jobs
					      WHERE target_id = ?
					      ORDER BY created_at DESC LIMIT 5`,
					args: [pipelineRunId],
				});
				const fetched: OrchestratorJobSummary[] = [];
				for (const r of targetRes.rows) {
					const found = await store.getJob(String(r.job_id));
					if (found) fetched.push(found);
				}
				candidates = fetched;
			}
			if (candidates.length > 0) {
				const sorted = [...candidates].sort((a, b) => {
					const aActive = TERMINAL_JOB_PHASES.has(a.phase) ? 0 : 1;
					const bActive = TERMINAL_JOB_PHASES.has(b.phase) ? 0 : 1;
					if (aActive !== bActive) return bActive - aActive;
					const aRoot = a.parentJobId === null ? 1 : 0;
					const bRoot = b.parentJobId === null ? 1 : 0;
					if (aRoot !== bRoot) return bRoot - aRoot;
					return b.createdAt.localeCompare(a.createdAt);
				});
				orchestratorJob = sorted[0] ?? null;
			}
		}
	} catch {
		orchestratorJob = null;
	}

	let alerts: ControllerAlertItem[] = [];
	try {
		let controllerRunning = Boolean(ctx.controller);
		if (!controllerRunning) {
			const paths = resolveControllerPaths({
				workspaceRoot: ctx.cwd ?? process.cwd(),
				dbUrl: ctx.dbUrl,
			});
			const info = readControllerInfo(paths.infoFile);
			if (info && isProcessAlive(info.pid)) {
				controllerRunning = true;
			}
		}
		if (!controllerRunning) {
			const leaseTableRes = await ctx.client.execute(
				"SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'controller_lease' LIMIT 1",
			);
			if (leaseTableRes.rows.length > 0) {
				const leaseRes = await ctx.client.execute(
					"SELECT pid, expires_at FROM controller_lease WHERE lease_key = 'singleton' LIMIT 1",
				);
				const lr = leaseRes.rows[0];
				if (lr) {
					const pid = Number(lr.pid ?? 0);
					const expMs = Date.parse(String(lr.expires_at ?? ""));
					if (
						pid > 0 &&
						isProcessAlive(pid) &&
						Number.isFinite(expMs) &&
						expMs >= Date.now()
					) {
						controllerRunning = true;
					}
				}
			}
		}
		const wd = await evaluateControllerWatchdog(ctx.client, {
			controllerRunning,
			maxConcurrentBatches: ctx.config?.batch?.maxConcurrentBatches,
			persist: false,
		});
		alerts = wd.alerts.filter(
			(a) =>
				a.pipelineRunId === base.id ||
				(orchestratorJob !== null && a.jobId === orchestratorJob.jobId),
		);
	} catch {
		alerts = [];
	}

	return {
		...base,
		pipelineName:
			live?.name ??
			(typeof content?.name === "string" ? content.name : base.pipelineId),
		livePipelineHash,
		hashMismatch: hashMismatch || hasRetryableItemHashMismatch,
		graph,
		stages,
		hitlGroups,
		batches,
		orchestratorJob,
		alerts,
		items,
	};
}

export async function retryPipelineRunViaApi(
	ctx: ApiContext,
	idOrPrefix: string,
	body: PipelineRetryRequest = {},
): Promise<PipelineRetryResult> {
	const detail = await pipelineRunDetailOf(ctx, idOrPrefix);
	if (!detail) {
		throw new ApiError(404, `Pipeline run "${idOrPrefix}" not found`);
	}
	if (detail.counts.running > 0) {
		if (body.itemKeys && body.itemKeys.length > 0) {
			const requestedSet = new Set(body.itemKeys);
			const requestedItems = detail.items.filter((item) =>
				requestedSet.has(item.itemKey),
			);
			const allRequestedRunning =
				requestedItems.length > 0 &&
				requestedItems.every((item) => item.status === "running");
			if (allRequestedRunning) {
				throw new ApiError(
					409,
					`Requested item(s) in pipeline run "${detail.id}" are currently running; wait for them to finish before retrying`,
				);
			}
		} else {
			const hasSettledFailed =
				detail.counts.error > 0 ||
				detail.counts.blocked > 0 ||
				detail.counts.aborted > 0;
			if (!hasSettledFailed && !body.stageId) {
				throw new ApiError(
					409,
					`Pipeline run "${detail.id}" has no settled failed items to retry while active items are running`,
				);
			}
		}
	}
	const loaded = ctx.pipelines?.get(detail.pipelineId);
	if (!loaded) {
		throw new ApiError(
			404,
			`Pipeline "${detail.pipelineId}" is not loaded on disk`,
		);
	}
	if (detail.hashMismatch && !body.forceDanger) {
		throw new ApiError(
			409,
			`pipeline_hash mismatch for pipeline_run ${detail.id}: stored ${detail.pipelineHash}, current ${String(detail.livePipelineHash)} (pass forceDanger: true only when upstream checkpoint schemas remain compatible)`,
			{
				code: "PIPELINE_HASH_MISMATCH",
				storedHash: detail.pipelineHash,
				liveHash: detail.livePipelineHash ?? null,
			},
		);
	}
	const modelOverride =
		typeof body.modelOverride === "string" &&
		body.modelOverride.trim().length > 0
			? body.modelOverride.trim()
			: undefined;
	if (
		(ctx.controllerEnabled || ctx.controller) &&
		!ctx.dbUrl.includes("mode=ro")
	) {
		try {
			const retried = await withApiController(ctx, (ctl) =>
				ctl.retryPipeline(detail.id, {
					stageId: body.stageId,
					itemKeys: body.itemKeys,
					forceDanger: body.forceDanger === true,
					...(body.async === true ? { async: true } : {}),
					...(modelOverride ? { modelOverride } : {}),
					probesDir: ctx.probeDir,
					pipelinesDir: ctx.pipelineDir,
				}),
			);
			if (retried) return retried;
		} catch (err) {
			if (
				err instanceof CheckpointHashMismatchError ||
				(err instanceof ControllerRpcError && err.code === "hash_mismatch")
			) {
				throw new ApiError(409, err.message, {
					code: "PIPELINE_HASH_MISMATCH",
					storedHash: detail.pipelineHash,
					liveHash: detail.livePipelineHash ?? null,
				});
			}
			if (err instanceof NonRetryableJobError) {
				throw new ApiError(err.httpStatus, err.message, { code: err.code });
			}
			if (err instanceof EntityNotFoundError) {
				throw new ApiError(404, err.message, { code: err.code });
			}
			if (
				err instanceof ControllerRpcError &&
				(err.status === 400 || err.status === 404 || err.status === 409)
			) {
				throw new ApiError(
					err.status,
					err.message,
					err.code ? { code: err.code } : undefined,
				);
			}
			throw err;
		}
	}
	const runtime = await createProbeRuntime({
		dbUrl: ctx.dbUrl,
		probesDir: ctx.probeDir,
		...(ctx.config ? { config: ctx.config } : {}),
	});
	try {
		const summary = await retryPipelineRun(
			runtime,
			loaded.definition,
			{
				pipelineRunId: detail.id,
				stageId: body.stageId,
				itemKeys: body.itemKeys,
				forceDanger: body.forceDanger === true,
				...(modelOverride ? { modelOverride } : {}),
			},
			ctx.probeDir,
		);
		return {
			pipelineRunId: summary.pipelineRunId,
			pipelineId: summary.pipelineId,
			matchedCount: summary.matchedCount,
			status: summary.status,
			retriedRunIds: summary.retriedItems.map((i) => i.runId),
		};
	} catch (err) {
		if (err instanceof ApiError) throw err;
		if (err instanceof CheckpointHashMismatchError) {
			throw new ApiError(409, err.message, {
				code: "PIPELINE_HASH_MISMATCH",
				storedHash: detail.pipelineHash,
				liveHash: detail.livePipelineHash ?? null,
			});
		}
		if (err instanceof NonRetryableJobError) {
			throw new ApiError(err.httpStatus, err.message, { code: err.code });
		}
		if (err instanceof EntityNotFoundError) {
			throw new ApiError(404, err.message, { code: err.code });
		}
		throw err;
	} finally {
		await runtime.close();
	}
}

export async function resumePipelineHitlViaApi(
	ctx: ApiContext,
	idOrPrefix: string,
	body: HitlResumeRequest,
): Promise<HitlResumeResult> {
	const detail = await pipelineRunDetailOf(ctx, idOrPrefix);
	if (!detail) {
		throw new ApiError(404, `Pipeline run "${idOrPrefix}" not found`);
	}
	const loaded = ctx.pipelines?.get(detail.pipelineId);
	if (!loaded) {
		throw new ApiError(
			404,
			`Pipeline "${detail.pipelineId}" is not loaded on disk`,
		);
	}
	if (!body.action && body.resumeData === undefined) {
		throw new ApiError(
			400,
			"HITL resume requires `action` or `resumeData` in JSON body",
		);
	}
	const resumedViaCtl = await withApiController(ctx, (ctl) =>
		ctl.resumeHitl("pipeline_run", detail.id, {
			...body,
			probesDir: ctx.probeDir,
			pipelinesDir: ctx.pipelineDir,
		}),
	);
	if (resumedViaCtl) return resumedViaCtl;
	const runtime = await createProbeRuntime({
		dbUrl: ctx.dbUrl,
		probesDir: ctx.probeDir,
		...(ctx.config ? { config: ctx.config } : {}),
	});
	try {
		const summary = await resumePipelineHitl(
			runtime,
			loaded.definition,
			{
				pipelineRunId: detail.id,
				action: body.action,
				resumeData: body.resumeData,
				stageId: body.stageId,
				reasonCode: body.reasonCode,
				itemKeys: body.itemKeys,
			},
			ctx.probeDir,
		);
		return {
			matchedCount: summary.matchedCount,
			status: summary.status,
			resumedRunIds: summary.resumedItems.map((i) => i.runId),
		};
	} finally {
		await runtime.close();
	}
}

export async function resumeSingleRunHitlViaApi(
	ctx: ApiContext,
	runIdOrPrefix: string,
	body: HitlResumeRequest,
): Promise<HitlResumeResult> {
	if (!body.action && body.resumeData === undefined) {
		throw new ApiError(
			400,
			"HITL resume requires `action` or `resumeData` in JSON body",
		);
	}
	const info = await ctx.client.execute("PRAGMA table_info(runs)");
	const hasPipelineCol = info.rows.some((r) => r.name === "pipeline_run_id");
	const found = await ctx.client.execute({
		sql: hasPipelineCol
			? `SELECT run_id, probe_id, status, pipeline_run_id, pipeline_id, item_key,
			          CAST(suspend_json AS BLOB) AS suspend_json,
			          typeof(suspend_json) AS suspend_json_storage
			   FROM runs WHERE run_id = ? OR run_id LIKE ? LIMIT 2`
			: `SELECT run_id, probe_id, status, NULL AS pipeline_run_id, NULL AS pipeline_id, NULL AS item_key,
			          CAST(suspend_json AS BLOB) AS suspend_json,
			          typeof(suspend_json) AS suspend_json_storage
			   FROM runs WHERE run_id = ? OR run_id LIKE ? LIMIT 2`,
		args: [runIdOrPrefix, `${runIdOrPrefix}%`],
	});
	if (found.rows.length === 0) {
		throw new ApiError(404, `Run "${runIdOrPrefix}" not found`);
	}
	if (
		found.rows.length > 1 &&
		String(found.rows[0]?.run_id) !== runIdOrPrefix
	) {
		throw new ApiError(400, `Run prefix "${runIdOrPrefix}" is ambiguous`);
	}
	const row = found.rows[0] as unknown as Row;
	if (String(row.status) !== "suspended") {
		throw new ApiError(
			409,
			`Run "${String(row.run_id)}" is "${String(row.status)}", expected "suspended"`,
		);
	}
	const parsedSusp = parseSuspensionView(
		decodeStoredBody(row.suspend_json, row.suspend_json_storage),
	);
	if (
		parsedSusp?.reasonCode === "waiting_batch" ||
		parsedSusp?.reasonCode === "waiting_barrier"
	) {
		throw new ApiError(
			409,
			parsedSusp.reasonCode === "waiting_barrier"
				? `Run "${String(row.run_id)}" is synchronizing at an internal stage barrier (waiting_barrier), not awaiting human action.`
				: `Run "${String(row.run_id)}" is parked waiting on an asynchronous provider batch (waiting_batch), not a human-in-the-loop decision. Use Poll & Sync or POST /api/batches/sync instead.`,
		);
	}
	if (row.pipeline_run_id && row.item_key) {
		return resumePipelineHitlViaApi(ctx, String(row.pipeline_run_id), {
			action: body.action,
			resumeData: body.resumeData,
			itemKeys: [String(row.item_key)],
		});
	}
	const probeEntry = ctx.probes.get(String(row.probe_id));
	if (!probeEntry) {
		throw new ApiError(
			404,
			`Probe "${String(row.probe_id)}" is not loaded on disk`,
		);
	}
	const singleResumedViaCtl = await withApiController(ctx, (ctl) =>
		ctl.resumeHitl("run", String(row.run_id), {
			...body,
			probesDir: ctx.probeDir,
		}),
	);
	if (singleResumedViaCtl) return singleResumedViaCtl;
	const runtime = await createProbeRuntime({
		dbUrl: ctx.dbUrl,
		probesDir: ctx.probeDir,
		...(ctx.config ? { config: ctx.config } : {}),
	});
	try {
		const summary = await runtime.resumeHitlProbe(probeEntry.definition, {
			runId: String(row.run_id),
			action: body.action,
			resumeData: body.resumeData,
		});
		return {
			matchedCount: 1,
			status: summary.status,
			resumedRunIds: [summary.runId],
		};
	} finally {
		await runtime.close();
	}
}

export async function hitlNotificationsOf(
	ctx: ApiContext,
): Promise<HitlNotificationsSummary> {
	const info = await ctx.client.execute("PRAGMA table_info(runs)");
	const colNames = new Set(info.rows.map((r) => String(r.name)));
	if (!colNames.has("status") || !colNames.has("suspend_json")) {
		return { totalPending: 0, items: [] };
	}
	const hasPipelineCols =
		colNames.has("pipeline_run_id") &&
		colNames.has("pipeline_id") &&
		colNames.has("item_key");
	const hasItemLabelCol = colNames.has("item_label");

	const runsRes = await ctx.client.execute(
		hasPipelineCols
			? `SELECT run_id, probe_id, dataset_ref, started_at,
			          pipeline_run_id, pipeline_id, item_key,
			          ${hasItemLabelCol ? "item_label" : "NULL AS item_label"},
			          CAST(suspend_json AS BLOB) AS suspend_json,
			          typeof(suspend_json) AS suspend_json_storage
			   FROM runs
			   WHERE status = 'suspended'
			   ORDER BY started_at DESC`
			: `SELECT run_id, probe_id, dataset_ref, started_at,
			          NULL AS pipeline_run_id, NULL AS pipeline_id, NULL AS item_key,
			          NULL AS item_label,
			          CAST(suspend_json AS BLOB) AS suspend_json,
			          typeof(suspend_json) AS suspend_json_storage
			   FROM runs
			   WHERE status = 'suspended'
			   ORDER BY started_at DESC`,
	);

	if (runsRes.rows.length === 0) {
		return { totalPending: 0, items: [] };
	}

	const stageSuspendByRun = new Map<string, RunSuspensionView>();

	const internalWaitingRunIds = new Set<string>();

	if (hasPipelineCols && (await hasPipelineTables(ctx.client))) {
		const runIds = runsRes.rows.map((r) => String(r.run_id));
		const placeholders = runIds.map(() => "?").join(", ");
		const stageRes = await ctx.client.execute({
			sql: `SELECT run_id, stage_id, status,
			             CAST(suspend_json AS BLOB) AS suspend_json,
			             typeof(suspend_json) AS suspend_json_storage
			      FROM pipeline_stage_results
			      WHERE run_id IN (${placeholders})
			        AND status IN ('suspended', 'waiting_batch', 'waiting_barrier')`,
			args: runIds,
		});
		for (const sRow of stageRes.rows as unknown as Row[]) {
			const rId = String(sRow.run_id);
			const sStatus = String(sRow.status);
			if (sStatus === "waiting_batch" || sStatus === "waiting_barrier") {
				internalWaitingRunIds.add(rId);
				continue;
			}
			if (!stageSuspendByRun.has(rId)) {
				const parsed = parseSuspensionView(
					decodeStoredBody(sRow.suspend_json, sRow.suspend_json_storage),
				);
				if (parsed) {
					stageSuspendByRun.set(rId, {
						...parsed,
						stageId: parsed.stageId ?? String(sRow.stage_id),
					});
				}
			}
		}
	}

	const items: HitlNotificationItem[] = [];
	for (const r of runsRes.rows as unknown as Row[]) {
		const runId = String(r.run_id);
		if (internalWaitingRunIds.has(runId)) continue;
		const runSusp = parseSuspensionView(
			decodeStoredBody(r.suspend_json, r.suspend_json_storage),
		);
		const stageSusp = stageSuspendByRun.get(runId);
		const susp: RunSuspensionView | null =
			stageSusp && runSusp
				? {
						...runSusp,
						...stageSusp,
						reason: !isGenericSuspendReason(stageSusp.reason)
							? stageSusp.reason
							: runSusp.reason,
					}
				: (stageSusp ?? runSusp);
		if (
			susp?.reasonCode === "waiting_batch" ||
			susp?.reasonCode === "waiting_barrier"
		) {
			continue;
		}
		const pipelineRunId =
			typeof r.pipeline_run_id === "string" && r.pipeline_run_id.length > 0
				? r.pipeline_run_id
				: null;
		const pipelineId =
			typeof r.pipeline_id === "string" && r.pipeline_id.length > 0
				? r.pipeline_id
				: null;
		const itemKey =
			typeof r.item_key === "string" && r.item_key.length > 0
				? r.item_key
				: null;
		const rowLabel =
			typeof r.item_label === "string" && r.item_label.length > 0
				? r.item_label
				: null;

		const rawData = isPlainRecord(susp?.suspendData) ? susp.suspendData : null;
		const fallbackName =
			typeof rawData?.objectName === "string"
				? rawData.objectName
				: typeof rawData?.name === "string"
					? rawData.name
					: null;
		const itemLabel = rowLabel ?? fallbackName ?? itemKey;

		items.push({
			runId,
			shortRunId: runId.slice(0, 8),
			probeId: String(r.probe_id),
			pipelineRunId,
			shortPipelineRunId: pipelineRunId ? pipelineRunId.slice(0, 8) : null,
			pipelineId,
			itemKey,
			itemLabel,
			datasetRef: String(r.dataset_ref ?? ""),
			stageId: susp?.stageId ?? susp?.stepId ?? null,
			reasonCode: susp?.reasonCode ?? null,
			reason: susp?.reason ?? "Workflow suspended awaiting human decision.",
			availableActions:
				susp?.availableActions && susp.availableActions.length > 0
					? susp.availableActions
					: ["continue", "skip_item"],
			...(susp?.suspendData !== undefined
				? { suspendData: susp.suspendData }
				: {}),
			suspendedAt:
				susp?.suspendedAt && susp.suspendedAt !== new Date(0).toISOString()
					? susp.suspendedAt
					: String(r.started_at ?? new Date().toISOString()),
		});
	}

	return {
		totalPending: items.length,
		items,
	};
}

/* ---------- Pipeline Smoke Acceptance, Launch & Stop Controls ---------- */

function requireNonEmptyString(value: unknown, fieldName: string): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new ApiError(400, `${fieldName} must be a non-empty string`);
	}
	return value.trim();
}

async function latestPersistedPipelineHash(
	client: Client,
	pipelineId: string,
): Promise<string | null> {
	try {
		const row = (
			await client.execute({
				sql: `SELECT hash FROM definitions
				      WHERE id = ? AND kind = 'pipeline'
				      ORDER BY created_at DESC LIMIT 1`,
				args: [pipelineId],
			})
		).rows[0];
		if (row?.hash) return String(row.hash);
	} catch {
		// ignore missing table on empty DBs
	}
	if (await hasPipelineTables(client)) {
		const prRow = (
			await client.execute({
				sql: `SELECT pipeline_hash FROM pipeline_runs
				      WHERE pipeline_id = ?
				      ORDER BY started_at DESC LIMIT 1`,
				args: [pipelineId],
			})
		).rows[0];
		if (prRow?.pipeline_hash) return String(prRow.pipeline_hash);
	}
	return null;
}

async function resolvePipelineGateHash(
	ctx: ApiContext,
	pipelineId: string,
	requestedHash?: string,
): Promise<string> {
	const live = ctx.pipelines?.get(pipelineId)?.definition;
	const liveHash = live ? currentPipelineHash(live) : null;
	const persistedHash = await latestPersistedPipelineHash(
		ctx.client,
		pipelineId,
	);
	if (!live && !persistedHash) {
		throw new ApiError(404, `Pipeline "${pipelineId}" not found`);
	}
	if (requestedHash && requestedHash.trim().length > 0) {
		const trimmed = requestedHash.trim();
		if (liveHash && (liveHash === trimmed || liveHash.startsWith(trimmed))) {
			return liveHash;
		}
		const matched = (
			await ctx.client.execute({
				sql: `SELECT hash FROM definitions
				      WHERE id = ? AND kind = 'pipeline'
				        AND (hash = ? OR substr(hash, 1, ?) = ?)
				      ORDER BY created_at DESC LIMIT 1`,
				args: [pipelineId, trimmed, trimmed.length, trimmed],
			})
		).rows[0];
		if (matched?.hash) return String(matched.hash);
		return trimmed;
	}
	return liveHash ?? persistedHash ?? "";
}

async function resolveDatasetItemsTotal(
	ctx: ApiContext,
	pipelineId: string,
	live: PipelineDefinition | undefined,
	datasetRef: string,
): Promise<number | null> {
	if (live?.prepareItems) {
		try {
			const prepared = await live.prepareItems({ datasetPath: datasetRef });
			if (Array.isArray(prepared)) {
				return prepared.length;
			}
		} catch {
			// Fall through to persisted full campaign or generic dataset preview
		}
	}
	if (await hasPipelineTables(ctx.client)) {
		const fullRow = (
			await ctx.client.execute({
				sql: `SELECT items_total FROM pipeline_runs
				      WHERE pipeline_id = ? AND dataset_ref = ? AND kind = 'full' AND items_total > 0
				      ORDER BY started_at DESC LIMIT 1`,
				args: [pipelineId, datasetRef],
			})
		).rows[0];
		if (fullRow?.items_total !== undefined && fullRow?.items_total !== null) {
			return Number(fullRow.items_total);
		}
	}
	const { preview } = await readDatasetPreview(datasetRef);
	if (preview.exists && preview.structure && preview.structure.items > 0) {
		return preview.structure.items;
	}
	return null;
}

async function readPipelineSmokeReviewState(
	client: Client,
	input: { pipelineId: string; pipelineHash: string; datasetRef: string },
): Promise<{
	latestSmoke: PipelineAcceptanceView["latestSmoke"];
	accepted: boolean;
	record: PipelineAcceptanceRecordView | null;
}> {
	if (!(await hasPipelineTables(client))) {
		return { latestSmoke: null, accepted: false, record: null };
	}
	const smokeRow = (
		await client.execute({
			sql: `SELECT pr.pipeline_run_id, pr.status, pr.started_at, pr.items_total, pr.stats_json,
			             (SELECT COALESCE(SUM(psr.cost_usd), 0)
			              FROM pipeline_stage_results psr
			              WHERE psr.pipeline_run_id = pr.pipeline_run_id) AS stage_cost
			      FROM pipeline_runs pr
			      WHERE pr.pipeline_id = ? AND pr.pipeline_hash = ? AND pr.dataset_ref = ? AND pr.kind = 'smoke'
			      ORDER BY pr.started_at DESC LIMIT 1`,
			args: [input.pipelineId, input.pipelineHash, input.datasetRef],
		})
	).rows[0] as unknown as Row | undefined;

	if (!smokeRow) {
		return { latestSmoke: null, accepted: false, record: null };
	}

	const stats = smokeRow.stats_json
		? (storedJson(String(smokeRow.stats_json)) as { costUsd?: number } | null)
		: null;
	const costUsd = round4(
		Number(
			stats?.costUsd && stats.costUsd > 0
				? stats.costUsd
				: (smokeRow.stage_cost ?? 0),
		),
	);
	const latestSmoke: NonNullable<PipelineAcceptanceView["latestSmoke"]> = {
		pipelineRunId: String(smokeRow.pipeline_run_id),
		status: String(smokeRow.status) as PipelineRunStatus,
		startedAt: String(smokeRow.started_at),
		itemsTotal: Number(smokeRow.items_total ?? 0),
		costUsd,
	};

	if (latestSmoke.status !== "done") {
		return { latestSmoke, accepted: false, record: null };
	}

	let record: PipelineAcceptanceRecordView | null = null;
	try {
		const accRow = (
			await client.execute({
				sql: `SELECT smoke_pipeline_run_id, reviewer, rationale, accepted_at
				      FROM pipeline_acceptance
				      WHERE pipeline_id = ? AND pipeline_hash = ? AND dataset_ref = ?
				      ORDER BY accepted_at DESC, rowid DESC LIMIT 1`,
				args: [input.pipelineId, input.pipelineHash, input.datasetRef],
			})
		).rows[0] as unknown as Row | undefined;
		if (accRow) {
			record = {
				reviewer: String(accRow.reviewer),
				rationale: String(accRow.rationale),
				acceptedAt: String(accRow.accepted_at),
				smokePipelineRunId: String(accRow.smoke_pipeline_run_id),
			};
		}
	} catch {
		// Pre-migration read-only DB without pipeline_acceptance table
		record = null;
	}

	if (record && record.smokePipelineRunId === latestSmoke.pipelineRunId) {
		return { latestSmoke, accepted: true, record };
	}
	return { latestSmoke, accepted: false, record: null };
}

export async function pipelineAcceptanceOf(
	ctx: ApiContext,
	pipelineId: string,
	url: URL,
): Promise<PipelineAcceptanceView> {
	const datasetRef = url.searchParams.get("dataset")?.trim() ?? "";
	if (!datasetRef) {
		throw new ApiError(
			400,
			"pipeline acceptance requires ?dataset=<dataset_ref> (the gate is per pipeline_hash + dataset)",
		);
	}
	const pipelineHash = await resolvePipelineGateHash(
		ctx,
		pipelineId,
		url.searchParams.get("pipelineHash") ?? undefined,
	);
	const live = ctx.pipelines?.get(pipelineId)?.definition;
	const [review, datasetItemsTotal] = await Promise.all([
		readPipelineSmokeReviewState(ctx.client, {
			pipelineId,
			pipelineHash,
			datasetRef,
		}),
		resolveDatasetItemsTotal(ctx, pipelineId, live, datasetRef),
	]);
	return {
		pipelineId,
		pipelineHash,
		datasetRef,
		accepted: review.accepted,
		record: review.record,
		latestSmoke: review.latestSmoke,
		datasetItemsTotal,
	};
}

export async function recordPipelineAcceptanceViaApi(
	ctx: ApiContext,
	pipelineId: string,
	input: Partial<AcceptPipelineSmokeInput> & Record<string, unknown>,
): Promise<
	PipelineAcceptanceRecordView & {
		acceptanceId: string;
		pipelineId: string;
		pipelineHash: string;
		datasetRef: string;
	}
> {
	const reviewer = requireNonEmptyString(input.reviewer, "reviewer");
	const rationale = requireNonEmptyString(input.rationale, "rationale");
	const live = ctx.pipelines?.get(pipelineId)?.definition;
	const persistedHash = await latestPersistedPipelineHash(
		ctx.client,
		pipelineId,
	);
	if (!live && !persistedHash) {
		throw new ApiError(404, `Pipeline "${pipelineId}" not found`);
	}
	if (!(await hasPipelineTables(ctx.client))) {
		throw new ApiError(
			400,
			`No pipeline runs recorded for "${pipelineId}" — run a smoke first`,
		);
	}

	let smokeRow: Row | undefined;
	if (input.smokePipelineRunId !== undefined) {
		const smokeId = requireNonEmptyString(
			input.smokePipelineRunId,
			"smokePipelineRunId",
		);
		smokeRow = (
			await ctx.client.execute({
				sql: `SELECT pipeline_run_id, pipeline_id, pipeline_hash, kind, status, dataset_ref
				      FROM pipeline_runs
				      WHERE pipeline_run_id = ? OR substr(pipeline_run_id, 1, ?) = ?
				      ORDER BY (pipeline_run_id = ?) DESC, started_at DESC LIMIT 1`,
				args: [smokeId, smokeId.length, smokeId, smokeId],
			})
		).rows[0] as unknown as Row | undefined;
		if (!smokeRow) {
			throw new ApiError(404, `Pipeline run "${smokeId}" not found`);
		}
	} else {
		const dataset = requireNonEmptyString(
			input.dataset,
			"dataset (or smokePipelineRunId)",
		);
		const targetHash = live ? currentPipelineHash(live) : persistedHash;
		smokeRow = (
			await ctx.client.execute(
				targetHash
					? {
							sql: `SELECT pipeline_run_id, pipeline_id, pipeline_hash, kind, status, dataset_ref
							      FROM pipeline_runs
							      WHERE pipeline_id = ? AND pipeline_hash = ? AND dataset_ref = ? AND kind = 'smoke' AND status = 'done'
							      ORDER BY started_at DESC LIMIT 1`,
							args: [pipelineId, targetHash, dataset],
						}
					: {
							sql: `SELECT pipeline_run_id, pipeline_id, pipeline_hash, kind, status, dataset_ref
							      FROM pipeline_runs
							      WHERE pipeline_id = ? AND dataset_ref = ? AND kind = 'smoke' AND status = 'done'
							      ORDER BY started_at DESC LIMIT 1`,
							args: [pipelineId, dataset],
						},
			)
		).rows[0] as unknown as Row | undefined;
		if (!smokeRow) {
			throw new ApiError(
				400,
				`No done smoke for pipeline "${pipelineId}" on dataset "${dataset}" — nothing to accept`,
			);
		}
	}

	if (String(smokeRow.pipeline_id) !== pipelineId) {
		throw new ApiError(
			400,
			`Pipeline run ${String(smokeRow.pipeline_run_id)} belongs to pipeline ${String(smokeRow.pipeline_id)}, not ${pipelineId}`,
		);
	}
	if (String(smokeRow.kind) !== "smoke" || String(smokeRow.status) !== "done") {
		throw new ApiError(
			400,
			`Acceptance requires a DONE SMOKE pipeline run; ${String(smokeRow.pipeline_run_id)} is ${String(smokeRow.kind)}/${String(smokeRow.status)}`,
		);
	}
	if (ctx.dbUrl.includes("mode=ro")) {
		throw new ApiError(
			500,
			"pipeline acceptance write requires a writable PLATFORM_DB_URL (context is read-only)",
		);
	}

	const acceptanceId = randomUUID();
	const acceptedAt = new Date().toISOString();
	const smokePipelineRunId = String(smokeRow.pipeline_run_id);
	const pipelineHash = String(smokeRow.pipeline_hash);
	const datasetRef = String(smokeRow.dataset_ref);

	const writeClient = await createPlatformDb(ctx.dbUrl);
	try {
		await writeClient.execute({
			sql: `INSERT INTO pipeline_acceptance (
			        acceptance_id, pipeline_id, pipeline_hash, dataset_ref,
			        smoke_pipeline_run_id, reviewer, rationale, accepted_at
			      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			args: [
				acceptanceId,
				pipelineId,
				pipelineHash,
				datasetRef,
				smokePipelineRunId,
				reviewer,
				rationale,
				acceptedAt,
			],
		});
		return {
			acceptanceId,
			pipelineId,
			pipelineHash,
			datasetRef,
			smokePipelineRunId,
			reviewer,
			rationale,
			acceptedAt,
		};
	} finally {
		writeClient.close();
	}
}

const PIPELINE_BATCH_MODES = new Set<PipelineBatchLaunchMode>([
	"none",
	"attached",
	"detach",
]);

export async function launchPipelineViaApi(
	ctx: ApiContext,
	pipelineId: string,
	body: Record<string, unknown>,
	options?: { pollMs?: number },
): Promise<PipelineLaunchResult> {
	const loaded = ctx.pipelines?.get(pipelineId);
	if (!loaded) {
		throw new ApiError(404, `Pipeline "${pipelineId}" not found`);
	}
	const datasetRef = requireNonEmptyString(
		body.dataset ?? body.datasetRef,
		"dataset",
	);
	const rawKind = body.kind;
	if (typeof rawKind !== "string" || !isOneOf(RUN_KINDS, rawKind)) {
		throw new ApiError(400, `kind must be one of: ${RUN_KINDS.join(", ")}`);
	}
	const runKind: RunKind = rawKind;

	const rawBatchMode = body.batchMode ?? "none";
	if (
		typeof rawBatchMode !== "string" ||
		!PIPELINE_BATCH_MODES.has(rawBatchMode as PipelineBatchLaunchMode)
	) {
		throw new ApiError(400, "batchMode must be none | attached | detach");
	}
	const batchMode = rawBatchMode as PipelineBatchLaunchMode;

	if (runKind === "smoke" && batchMode !== "none") {
		throw new ApiError(
			400,
			"Smoke pipeline runs are always synchronous (batchMode must be 'none')",
		);
	}

	let limit: number | undefined;
	if (body.limit !== undefined && body.limit !== null) {
		const parsedLimit = Number(body.limit);
		if (!Number.isInteger(parsedLimit) || parsedLimit < 1) {
			throw new ApiError(400, "limit must be a positive integer");
		}
		limit = parsedLimit;
	}

	let only: string[] | undefined;
	if (body.only !== undefined && body.only !== null) {
		if (!Array.isArray(body.only)) {
			throw new ApiError(400, "only must be an array of item keys");
		}
		const trimmed = body.only
			.map((v) => (typeof v === "string" ? v.trim() : ""))
			.filter(Boolean);
		if (trimmed.length > 0) only = trimmed;
	}

	let mode: PipelineExecutionMode | undefined;
	if (body.mode !== undefined && body.mode !== null && body.mode !== "") {
		if (
			typeof body.mode !== "string" ||
			!isOneOf(PIPELINE_EXECUTION_MODES, body.mode)
		) {
			throw new ApiError(
				400,
				`mode must be one of: ${PIPELINE_EXECUTION_MODES.join(", ")}`,
			);
		}
		mode = body.mode;
	}

	let onCheckFail: StageCheckPolicy | undefined;
	if (
		body.onCheckFail !== undefined &&
		body.onCheckFail !== null &&
		body.onCheckFail !== ""
	) {
		if (
			typeof body.onCheckFail !== "string" ||
			!isOneOf(STAGE_CHECK_POLICIES, body.onCheckFail)
		) {
			throw new ApiError(
				400,
				`onCheckFail must be one of: ${STAGE_CHECK_POLICIES.join(", ")}`,
			);
		}
		onCheckFail = body.onCheckFail;
	}

	let modelOverride: string | undefined;
	if (
		body.modelOverride !== undefined &&
		body.modelOverride !== null &&
		String(body.modelOverride).trim().length > 0
	) {
		modelOverride = requireNonEmptyString(body.modelOverride, "modelOverride");
	}

	let policyOverride: { concurrency?: string; retry?: string } | undefined;
	if (body.policy !== undefined && body.policy !== null) {
		if (!isPlainRecord(body.policy)) {
			throw new ApiError(400, "policy must be an object");
		}
		const concurrency =
			typeof body.policy.concurrency === "string" &&
			body.policy.concurrency.trim().length > 0
				? body.policy.concurrency.trim()
				: undefined;
		const retry =
			typeof body.policy.retry === "string" &&
			body.policy.retry.trim().length > 0
				? body.policy.retry.trim()
				: undefined;
		if (concurrency || retry) {
			policyOverride = {
				...(concurrency ? { concurrency } : {}),
				...(retry ? { retry } : {}),
			};
		}
	}

	const force = body.force === true;
	if (body.force !== undefined && typeof body.force !== "boolean") {
		throw new ApiError(400, "force must be a boolean");
	}

	const pipelineHash = currentPipelineHash(loaded.definition);

	if (runKind === "full" && !force) {
		const review = await readPipelineSmokeReviewState(ctx.client, {
			pipelineId,
			pipelineHash,
			datasetRef,
		});
		if (!review.latestSmoke || review.latestSmoke.status !== "done") {
			throw new ApiError(
				403,
				"Full pipeline launch requires a done smoke for the current pipeline_hash and selected dataset",
				{
					gate: "smoke",
					disabledReason: "no done smoke of this pipeline_hash + dataset",
				},
			);
		}
		if (!review.accepted) {
			throw new ApiError(
				403,
				"Owner acceptance pending — the latest pipeline smoke must be accepted before a full campaign launch",
				{
					gate: "acceptance",
					disabledReason:
						"owner acceptance pending for the latest pipeline smoke",
					latestSmoke: review.latestSmoke,
				},
			);
		}
	}

	if (batchMode === "attached" || batchMode === "detach") {
		const readiness = validatePipelineBatchReadiness(
			loaded.definition,
			ctx.config,
		);
		if (!readiness.ready) {
			const firstErr = readiness.issues.find((i) => i.severity === "error");
			throw new ApiError(
				400,
				firstErr
					? `Pipeline "${pipelineId}" is not batch-ready: ${firstErr.message}`
					: `Pipeline "${pipelineId}" is not batch-ready`,
				{
					code: "BATCH_NOT_READY",
					readiness,
				},
			);
		}
		if (body.confirmBatch !== true) {
			throw new ApiError(
				400,
				"Asynchronous batch launches require explicit user confirmation (confirmBatch: true)",
				{
					code: "BATCH_CONFIRMATION_REQUIRED",
				},
			);
		}
	}

	if (ctx.dbUrl.includes("mode=ro")) {
		throw new ApiError(
			409,
			"Pipeline launch requires a writable PLATFORM_DB_URL (context is read-only)",
		);
	}
	if (ctx.controllerEnabled === false && !ctx.controller) {
		throw new ApiError(
			409,
			"Unified controller is disabled on this API instance",
		);
	}

	const launchCtx: ApiContext =
		ctx.controller || ctx.controllerEnabled
			? ctx
			: { ...ctx, controllerEnabled: true };

	const launched = await withApiController(launchCtx, async (ctl) => {
		if (launchCtx !== ctx && launchCtx.controller) {
			ctx.controller = launchCtx.controller;
		}
		const submitted = await ctl.submitJob(
			{
				kind: "pipeline_run",
				pipelineId,
				datasetRef,
				runKind,
				...(limit !== undefined ? { limit } : {}),
				...(only ? { only } : {}),
				batchMode,
				...(mode ? { mode } : {}),
				...(onCheckFail ? { onCheckFail } : {}),
				...(modelOverride ? { modelOverride } : {}),
				...(policyOverride ? { policyOverride } : {}),
				...(force ? { force: true } : {}),
				probesDir: ctx.probeDir,
				...(ctx.pipelineDir ? { pipelinesDir: ctx.pipelineDir } : {}),
			},
			{ expectedHash: pipelineHash },
		);

		const pollWindowMs = options?.pollMs ?? 1_500;
		const deadline = Date.now() + pollWindowMs;
		let pipelineRunId: string | null = submitted.job.pipelineRunId ?? null;
		while (!pipelineRunId && Date.now() < deadline) {
			const job = await ctl.getJob(submitted.jobId);
			if (job?.pipelineRunId) {
				pipelineRunId = job.pipelineRunId;
				break;
			}
			if (
				job &&
				(job.phase === "succeeded" ||
					job.phase === "failed" ||
					job.phase === "cancelled" ||
					job.phase === "waiting_batch")
			) {
				break;
			}
			await new Promise((resolve) => setTimeout(resolve, 40));
		}
		return {
			jobId: submitted.jobId,
			pipelineRunId,
			batchMode,
		};
	});

	if (!launched) {
		throw new ApiError(500, "Failed to submit pipeline launch job");
	}
	return launched;
}

async function setPipelineRunDesiredStateViaApi(
	ctx: ApiContext,
	idOrPrefix: string,
	desiredState: Extract<OrchestratorDesiredState, "paused" | "running">,
): Promise<{
	pipelineRunId: string;
	desiredState: "paused" | "running";
	updatedJobIds: string[];
}> {
	const detail = await pipelineRunDetailOf(ctx, idOrPrefix);
	if (!detail) {
		throw new ApiError(404, `Pipeline run "${idOrPrefix}" not found`);
	}
	if (ctx.dbUrl.includes("mode=ro")) {
		throw new ApiError(
			409,
			"Updating pipeline campaign desiredState requires a writable PLATFORM_DB_URL",
		);
	}

	const updatedSet = new Set<string>();
	const shouldAutoStart =
		Boolean(ctx.controller) ||
		(Boolean(ctx.controllerEnabled) && desiredState === "running");
	const runner = shouldAutoStart ? withApiController : withPassiveApiController;

	try {
		const viaCtl = await runner(ctx, (ctl) =>
			ctl.setDesiredState(detail.id, desiredState, { byPipelineRunId: true }),
		);
		for (const id of viaCtl?.updatedJobIds ?? []) {
			updatedSet.add(id);
		}
	} catch (err) {
		if (err instanceof ApiError) throw err;
		// Fall through to SQLite JobStore fallback if controller is unavailable
	}

	if (updatedSet.size === 0) {
		const writeClient = await createPlatformDb(ctx.dbUrl);
		try {
			const tableCheck = await writeClient.execute(
				"SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'orchestrator_jobs' LIMIT 1",
			);
			if (tableCheck.rows.length > 0) {
				const store = new JobStore(writeClient);
				const byPipe = await store.updateDesiredState(detail.id, desiredState, {
					byPipelineRunId: true,
				});
				for (const id of byPipe.updatedJobIds) {
					updatedSet.add(id);
				}
				if (updatedSet.size === 0) {
					const targetRows = await writeClient.execute({
						sql: `SELECT job_id FROM orchestrator_jobs
						      WHERE target_id = ?
						        AND phase NOT IN ('succeeded', 'failed', 'cancelled')`,
						args: [detail.id],
					});
					for (const row of targetRows.rows) {
						const byId = await store.updateDesiredState(
							String(row.job_id),
							desiredState,
						);
						for (const id of byId.updatedJobIds) {
							updatedSet.add(id);
						}
					}
				}
			}
		} finally {
			writeClient.close();
		}
	}

	return {
		pipelineRunId: detail.id,
		desiredState,
		updatedJobIds: [...updatedSet],
	};
}

export async function pausePipelineRunViaApi(
	ctx: ApiContext,
	idOrPrefix: string,
): Promise<{
	pipelineRunId: string;
	desiredState: "paused" | "running";
	updatedJobIds: string[];
}> {
	return setPipelineRunDesiredStateViaApi(ctx, idOrPrefix, "paused");
}

export async function resumePausedPipelineRunViaApi(
	ctx: ApiContext,
	idOrPrefix: string,
): Promise<{
	pipelineRunId: string;
	desiredState: "paused" | "running";
	updatedJobIds: string[];
}> {
	return setPipelineRunDesiredStateViaApi(ctx, idOrPrefix, "running");
}

export async function stopPipelineRunViaApi(
	ctx: ApiContext,
	idOrPrefix: string,
	body: PipelineStopRequest = {},
): Promise<PipelineStopResult> {
	const detail = await pipelineRunDetailOf(ctx, idOrPrefix);
	if (!detail) {
		throw new ApiError(404, `Pipeline run "${idOrPrefix}" not found`);
	}
	if (ctx.dbUrl.includes("mode=ro")) {
		throw new ApiError(
			409,
			"Stopping a pipeline campaign requires a writable PLATFORM_DB_URL",
		);
	}

	const cancelActiveBatches = body.cancelActiveBatches !== false;
	const updatedJobIds = new Set<string>();

	// 1. Signal live controller over IPC if running (passive — never spawns daemon to stop!)
	try {
		const viaCtl = await withPassiveApiController(ctx, (ctl) =>
			ctl.setDesiredState(detail.id, "cancelled", { byPipelineRunId: true }),
		);
		for (const jid of viaCtl?.updatedJobIds ?? []) {
			updatedJobIds.add(jid);
		}
	} catch {
		// Fall through to SQLite JobStore reconciliation
	}

	// 2. Optionally cancel active provider batch jobs
	let cancelledBatches = 0;
	if (cancelActiveBatches) {
		const activeBatches = (detail.batches ?? []).filter((b) =>
			ACTIVE_BATCH_JOB_STATUSES.has(b.status),
		);
		for (const batch of activeBatches) {
			try {
				await cancelBatchViaApi(ctx, batch.batchJobId, {
					fallbackToSync: false,
				});
				cancelledBatches += 1;
			} catch (err) {
				if (err instanceof ApiError && err.status === 409) {
					continue;
				}
				throw err;
			}
		}
	}

	// 3. Settle orchestrator_jobs fallback, active item leases, waiting_barrier items, attempts, stages, and header rollup
	const nowIso = new Date().toISOString();
	const stopMessage = "cancelled by operator";
	const writeClient = await createPlatformDb(ctx.dbUrl);
	try {
		try {
			const tableCheck = await writeClient.execute(
				"SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'orchestrator_jobs'",
			);
			if (tableCheck.rows.length > 0) {
				const store = new JobStore(writeClient);
				const fallbackJobs = await store.updateDesiredState(
					detail.id,
					"cancelled",
					{ byPipelineRunId: true },
				);
				for (const jid of fallbackJobs.updatedJobIds) {
					updatedJobIds.add(jid);
					const rec = await store.getJob(jid);
					const workerAlive =
						rec?.workerPid != null && isProcessAlive(rec.workerPid);
					if (rec && !workerAlive && !TERMINAL_JOB_PHASES.has(rec.phase)) {
						await writeClient.execute({
							sql: `UPDATE orchestrator_jobs
							      SET phase = 'cancelled',
							          observed_generation = COALESCE(spec_generation, 1),
							          worker_id = NULL,
							          worker_pid = NULL,
							          next_retry_at = NULL,
							          error = COALESCE(error, ?),
							          updated_at = ?,
							          finished_at = COALESCE(finished_at, ?)
							      WHERE job_id = ?`,
							args: [stopMessage, nowIso, nowIso, jid],
						});
					}
				}
			}
		} catch {
			// Optional table
		}

		const suspendedReasons = cancelActiveBatches
			? "'waiting_batch', 'waiting_barrier'"
			: "'waiting_barrier'";
		const targetRunsRes = await writeClient.execute({
			sql: `SELECT run_id FROM runs
			      WHERE pipeline_run_id = ?
			        AND (
			          status IN ('running', 'evaluating')
			          OR (
			            status = 'suspended'
			            AND (
			              COALESCE(json_extract(suspend_json, '$.reasonCode'), '') IN (${suspendedReasons})
			              OR EXISTS (
			                SELECT 1 FROM pipeline_stage_results psr
			                WHERE psr.run_id = runs.run_id
			                  AND psr.pipeline_run_id = ?
			                  AND psr.status IN (${suspendedReasons})
			              )
			            )
			          )
			        )`,
			args: [detail.id, detail.id],
		});

		const targetRunIds = targetRunsRes.rows.map((r) => String(r.run_id));
		if (targetRunIds.length > 0) {
			const placeholders = targetRunIds.map(() => "?").join(", ");
			await writeClient.batch(
				[
					{
						sql: `UPDATE runs
						      SET status = 'aborted',
						          error = COALESCE(error, ?),
						          suspend_json = NULL,
						          restart_claim_pid = NULL,
						          restart_claimed_at = NULL,
						          restart_claim_token = NULL,
						          finished_at = COALESCE(finished_at, ?)
						      WHERE run_id IN (${placeholders})`,
						args: [stopMessage, nowIso, ...targetRunIds],
					},
					{
						sql: `UPDATE steps
						      SET status = 'error',
						          error = COALESCE(error, ?),
						          finished_at = COALESCE(finished_at, ?)
						      WHERE run_id IN (${placeholders})
						        AND status IN ('running', 'suspended')`,
						args: [stopMessage, nowIso, ...targetRunIds],
					},
					{
						sql: `UPDATE attempts
						      SET status = 'error',
						          error = COALESCE(error, ?),
						          finish_reason = COALESCE(finish_reason, 'aborted')
						      WHERE run_id IN (${placeholders})
						        AND status = 'running'`,
						args: [stopMessage, ...targetRunIds],
					},
				],
				"write",
			);
		}

		await writeClient.batch(
			[
				{
					sql: `UPDATE attempts
					      SET status = 'error',
					          error = COALESCE(error, ?),
					          finish_reason = COALESCE(finish_reason, 'aborted')
					      WHERE status = 'running'
					        AND run_id IN (SELECT run_id FROM runs WHERE pipeline_run_id = ?)`,
					args: [stopMessage, detail.id],
				},
				{
					sql: `UPDATE pipeline_stage_results
					      SET status = 'error',
					          error = COALESCE(error, ?),
					          finished_at = COALESCE(finished_at, ?)
					      WHERE pipeline_run_id = ?
					        AND status IN (${cancelActiveBatches ? "'running', 'waiting_batch', 'waiting_barrier'" : "'running', 'waiting_barrier'"})`,
					args: [stopMessage, nowIso, detail.id],
				},
			],
			"write",
		);

		const rollup = await reconcilePipelineRunHeaderFromSiblings(
			writeClient,
			detail.id,
			{ finishedAt: nowIso },
		);
		let finalStatus: PipelineRunStatus = rollup?.status ?? detail.status;
		if (
			(finalStatus === "running" ||
				(cancelActiveBatches && finalStatus === "waiting_batch") ||
				(rollup &&
					detail.itemsTotal === 0 &&
					detail.status === "running" &&
					finalStatus === "done")) &&
			detail.status !== "done"
		) {
			finalStatus = "aborted";
			await writeClient.execute({
				sql: `UPDATE pipeline_runs
				      SET status = 'aborted',
				          error = COALESCE(error, ?),
				          finished_at = COALESCE(finished_at, ?)
				      WHERE pipeline_run_id = ?`,
				args: [stopMessage, nowIso, detail.id],
			});
		}

		return {
			pipelineRunId: detail.id,
			status: finalStatus,
			cancelledJobs: updatedJobIds.size,
			cancelledBatches,
			abortedRuns: targetRunIds.length,
		};
	} finally {
		writeClient.close();
	}
}

export async function streamPipelineRunExportViaApi(
	ctx: ApiContext,
	pipelineRunIdOrPrefix: string,
	query: {
		includeMedia?: boolean;
		itemKeys?: readonly string[];
		compact?: boolean;
	},
): Promise<Response> {
	const headerRes = await ctx.client.execute({
		sql: `SELECT pipeline_id FROM pipeline_runs
		      WHERE pipeline_run_id = ? OR substr(pipeline_run_id, 1, ?) = ?
		      ORDER BY started_at DESC LIMIT 2`,
		args: [
			pipelineRunIdOrPrefix,
			pipelineRunIdOrPrefix.length,
			pipelineRunIdOrPrefix,
		],
	});
	const matchedPipelineId =
		headerRes.rows.length === 1
			? String(headerRes.rows[0]?.pipeline_id ?? "")
			: "";
	const loaded = matchedPipelineId
		? ctx.pipelines?.get(matchedPipelineId)
		: undefined;

	const prepared = await createPipelineRunExportZipStream({
		client: ctx.client,
		pipelineRunId: pipelineRunIdOrPrefix,
		pipeline: loaded?.definition,
		includeMedia: query.includeMedia,
		itemKeys: query.itemKeys,
		compact: query.compact,
		cwd: ctx.cwd,
		dbUrl: ctx.dbUrl,
		probesDir: ctx.probeDir,
	});

	return new Response(prepared.stream as unknown as BodyInit, {
		status: 200,
		headers: {
			"content-type": "application/zip",
			"content-disposition": `attachment; filename="${prepared.filename}"`,
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
		},
	});
}
