import { contentHash } from "@aqven/core";
import type {
	HitlNotificationItem,
	HitlNotificationsSummary,
	HitlResumeRequest,
	HitlResumeResult,
	MetricContract,
	PipelineDetail,
	PipelineExecutionMode,
	PipelineGraphDto,
	PipelineGraphNodeDto,
	PipelineHitlGroup,
	PipelineItemRow,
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
	PipelineSummary,
	RunKind,
	RunStatus,
	RunSuspensionView,
	StageCheckPolicy,
} from "@aqven/shared";
import type { Client } from "@libsql/client";
import { probeContractSnapshot } from "../contract-snapshot";
import { decodeStoredBody, storedJson } from "../journal-read/dto";
import {
	type PipelineDefinition,
	type PipelineGraph,
	compilePipelineItemProbe,
	resumePipelineHitl,
	retryPipelineRun,
} from "../pipeline";
import { createProbeRuntime } from "../runtime";
import { listBatchJobsOf } from "./batches";
import { type ApiContext, withApiController } from "./context";
import { datasetMeta, msBetween, round4 } from "./journal";
import { ApiError } from "./routes";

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

function parseSuspensionView(raw: unknown): RunSuspensionView | null {
	const parsed = typeof raw === "string" ? storedJson(raw) : raw;
	if (!isPlainRecord(parsed)) return null;
	return {
		...(typeof parsed.stepId === "string" ? { stepId: parsed.stepId } : {}),
		...(typeof parsed.stageId === "string" ? { stageId: parsed.stageId } : {}),
		...(typeof parsed.reason === "string" ? { reason: parsed.reason } : {}),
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
		(SELECT COUNT(*) FROM runs r WHERE r.pipeline_run_id = pr.pipeline_run_id AND r.status = 'done') AS live_done,
		(SELECT COUNT(*) FROM runs r
		 WHERE r.pipeline_run_id = pr.pipeline_run_id
		   AND r.status = 'suspended'
		   AND COALESCE(json_extract(r.suspend_json, '$.reasonCode'), '') != 'waiting_batch'
		   AND NOT EXISTS (
		     SELECT 1 FROM pipeline_stage_results psr
		     WHERE psr.pipeline_run_id = r.pipeline_run_id
		       AND psr.run_id = r.run_id
		       AND psr.status = 'waiting_batch'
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
				done: Number(countsRaw?.done ?? row.live_done ?? 0),
				suspended: Number(row.live_suspended ?? countsRaw?.suspended ?? 0),
				waitingBatch: Number(
					row.waiting_batch_items ?? countsRaw?.waitingBatch ?? 0,
				),
				error: Number(countsRaw?.error ?? row.live_error ?? 0),
				blocked: Number(row.blocked_items ?? 0),
				aborted: Number(countsRaw?.aborted ?? row.live_aborted ?? 0),
				running: Number(countsRaw?.running ?? row.live_running ?? 0),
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

export async function pipelineDetailOf(
	ctx: ApiContext,
	pipelineId: string,
): Promise<PipelineDetail | null> {
	const runs = await loadPipelineRunListItems(ctx.client, pipelineId);
	const live = ctx.pipelines?.get(pipelineId)?.definition;
	if (!live && runs.length === 0) return null;
	if (live) {
		const topSnap = probeContractSnapshot(compilePipelineItemProbe(live));
		return {
			...summaryFromLivePipeline(live, runs),
			hash: live.sourceHash ?? runs[0]?.pipelineHash ?? "",
			runs,
			...(topSnap?.checks && topSnap.checks.length > 0
				? { checks: topSnap.checks }
				: {}),
			...(topSnap?.metrics && topSnap.metrics.length > 0
				? { metrics: topSnap.metrics }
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

	for (const r of itemRunRows.rows as unknown as Row[]) {
		const runId = String(r.run_id);
		const itemKey = String(r.item_key ?? runId);
		const itemLabel = String(r.item_label ?? itemKey);
		const status = String(r.status) as RunStatus;
		const startedAt = String(r.started_at ?? "");
		const finishedAt = r.finished_at ? String(r.finished_at) : null;
		const errorRaw = decodeStoredBody(r.error, r.error_storage);
		const error =
			typeof errorRaw === "string" && errorRaw.length > 0 ? errorRaw : null;
		const suspension = parseSuspensionView(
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
					s.status === "suspended" ||
					s.status === "blocked" ||
					s.status === "error" ||
					s.status === "running",
			) ?? runStages[runStages.length - 1];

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
		if (status === "suspended" && !isWaitingOnBatch) {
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
			bucket.actions.add("skip_item");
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
			suspension: isWaitingOnBatch ? null : suspension,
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
	if (detail.status === "running" && detail.counts.running > 0) {
		throw new ApiError(
			409,
			`Pipeline run "${detail.id}" is currently running; wait for active items to settle before retrying`,
		);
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
				}),
			);
			if (retried) return retried;
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			if (
				message.includes("pipeline_hash mismatch") ||
				message.includes("probe_hash mismatch")
			) {
				throw new ApiError(409, message, {
					code: "PIPELINE_HASH_MISMATCH",
					storedHash: detail.pipelineHash,
					liveHash: detail.livePipelineHash ?? null,
				});
			}
			if (
				message.includes("not found in pipeline") ||
				message.includes("currently running")
			) {
				throw new ApiError(400, message);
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
		const message = err instanceof Error ? err.message : String(err);
		if (
			message.includes("pipeline_hash mismatch") ||
			message.includes("probe_hash mismatch")
		) {
			throw new ApiError(409, message, {
				code: "PIPELINE_HASH_MISMATCH",
				storedHash: detail.pipelineHash,
				liveHash: detail.livePipelineHash ?? null,
			});
		}
		if (
			message.includes("not found in pipeline") ||
			message.includes("currently running")
		) {
			throw new ApiError(400, message);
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
		ctl.resumeHitl("pipeline_run", detail.id, body),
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
	if (parsedSusp?.reasonCode === "waiting_batch") {
		throw new ApiError(
			409,
			`Run "${String(row.run_id)}" is parked waiting on an asynchronous provider batch (waiting_batch), not a human-in-the-loop decision. Use Poll & Sync or POST /api/batches/sync instead.`,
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
		ctl.resumeHitl("run", String(row.run_id), body),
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

	const waitingBatchRunIds = new Set<string>();

	if (hasPipelineCols && (await hasPipelineTables(ctx.client))) {
		const runIds = runsRes.rows.map((r) => String(r.run_id));
		const placeholders = runIds.map(() => "?").join(", ");
		const stageRes = await ctx.client.execute({
			sql: `SELECT run_id, stage_id, status,
			             CAST(suspend_json AS BLOB) AS suspend_json,
			             typeof(suspend_json) AS suspend_json_storage
			      FROM pipeline_stage_results
			      WHERE run_id IN (${placeholders}) AND status IN ('suspended', 'waiting_batch')`,
			args: runIds,
		});
		for (const sRow of stageRes.rows as unknown as Row[]) {
			const rId = String(sRow.run_id);
			if (String(sRow.status) === "waiting_batch") {
				waitingBatchRunIds.add(rId);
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
		if (waitingBatchRunIds.has(runId)) continue;
		const runSusp = parseSuspensionView(
			decodeStoredBody(r.suspend_json, r.suspend_json_storage),
		);
		const susp = stageSuspendByRun.get(runId) ?? runSusp;
		if (susp?.reasonCode === "waiting_batch") continue;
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
