/**
 * Recompute action API (backend-gaps #13, R49).
 *
 * POST /api/recompute {reportKind, id} — REAL recompute of the persisted
 * report through the same derive paths the CLI uses (recomputeStabilityReport
 * / deriveRunGoldenComparison with recompute:true). NO new runs are launched;
 * the only cost is the embedder when the spec needs one — gated up front by
 * recomputeAvailability (spec.embedder / aqven.config stability.embedder).
 * id is the scope id (matrix id / run id, unique prefix accepted); a PROBE id
 * with reportKind=run_golden targets the report backing the probe freshness
 * (latest persisted run_golden, else latest matrix — probeFreshness order).
 *
 * Write path: a short-lived createPlatformDb connection (same pattern as the
 * acceptance entity), never the read-only ctx.client. One recompute at a time
 * per scope — a concurrent request is a 409 instead of duplicated embedding
 * work (same semantics as RunGoldenRecomputeController in ui-actions).
 *
 * The POST resolves when the report is persisted, so the studio button's
 * pending state («Recomputing…») is the async status. The heavy derive runs
 * through the injected RecomputeExecutor (owner @96): the live API server
 * wires the worker_threads executor, so the ~550 ms synchronous stability
 * compute no longer blocks the API event loop (overview reads stayed queued
 * behind it — write-perf audit, p95 12×). Validation, the embedder gate and
 * the one-per-scope 409 stay in the handler; only the compute is offloaded.
 * Without an executor (tests, hand-built apps) the original in-process path
 * runs unchanged.
 */
import path from "node:path";
import { stableStringify } from "@aqven/core";
import {
	type CheckStatus,
	REPORT_KINDS,
	type ReportKind,
	createPlatformDb,
	isOneOf,
} from "@aqven/db";
import { Journal } from "@aqven/journal";
import type { EvaluationRecomputeResult } from "@aqven/shared";
import {
	type RecomputeEvaluationResult,
	createCachedEmbedder,
	recomputeRunEvaluation,
	recomputeStabilityReport,
} from "../lifecycle";
import {
	type InternalStageOp,
	type PipelineDefinition,
	computeStageTelemetrySlice,
	createStageEvaluateJournal,
	readHydratedStepOutput,
} from "../pipeline";
import type { RecomputeExecutor } from "../recompute-executor";
import { reconcilePipelineRunHeaderFromSiblings } from "../repositories/campaign-rollup";
import { deriveRunGoldenComparison } from "../run-golden";
import type { ProbeDefinition, ProbeRuntime } from "../runtime";
import {
	type ApiContext,
	embedderOf,
	probeOf,
	refreshApiProbeState,
	runnableDefinitionsOf,
} from "./context";
import { recomputeAvailability, runRecomputeAvailability } from "./freshness";
import { loadRunIndex } from "./journal";
import { ApiError } from "./routes";

export interface RecomputeResult {
	reportKind: ReportKind;
	id: string;
	computedAt: string;
	state: "fresh";
}

/** In-flight scopes (`${kind}:${id}`) — one recompute per scope at a time. */
const inFlight = new Set<string>();

export async function recomputeReportViaApi(
	ctx: ApiContext,
	reportKind: unknown,
	idInput: unknown,
	executor?: RecomputeExecutor,
): Promise<RecomputeResult> {
	if (typeof reportKind !== "string" || !isOneOf(REPORT_KINDS, reportKind)) {
		throw new ApiError(
			400,
			`reportKind must be one of: ${REPORT_KINDS.join(", ")}`,
		);
	}
	if (typeof idInput !== "string" || idInput.trim().length === 0) {
		throw new ApiError(400, "id must be a non-empty string");
	}
	const id = idInput.trim();

	// Resolve the entity from the journal (run ids accept a unique prefix,
	// same convention as the read endpoints).
	let resolvedId: string;
	let probeId: string;
	if (reportKind === "matrix") {
		const row = (
			await ctx.client.execute({
				sql: `SELECT probe_id FROM runs WHERE matrix_id = ?
				      UNION ALL
				      SELECT probe_id FROM stability_reports
				      WHERE scope_id = ? AND report_kind = 'matrix' LIMIT 1`,
				args: [id, id],
			})
		).rows[0];
		if (!row) throw new ApiError(404, `Matrix "${id}" not found`);
		resolvedId = id;
		probeId = String(row.probe_id);
	} else {
		const runnable = runnableDefinitionsOf(ctx);
		const index = await loadRunIndex(ctx.client, runnable);
		const exact = index.find((run) => run.id === id);
		const matches = exact
			? [exact]
			: index.filter((run) => run.id.startsWith(id));
		if (matches.length > 1) {
			throw new ApiError(
				400,
				`Run prefix "${id}" is ambiguous (${matches.length} matches)`,
			);
		}
		if (matches.length === 1) {
			resolvedId = (matches[0] as { id: string }).id;
			probeId = (matches[0] as { probeId: string }).probeId;
		} else {
			// Probe-level target (the probe screen's Recompute): recompute the
			// report that backs the probe freshness — the latest persisted
			// run_golden, else the latest matrix (same order as probeFreshness).
			const probeKnown =
				ctx.probes.has(id) ||
				(
					await ctx.client.execute({
						sql: "SELECT hash FROM definitions WHERE id = ? AND kind = 'probe' LIMIT 1",
						args: [id],
					})
				).rows.length > 0;
			if (!probeKnown) throw new ApiError(404, `Run "${id}" not found`);
			const reportRun = (
				await ctx.client.execute({
					sql: `SELECT r.run_id FROM runs r
					      JOIN stability_reports sr
					        ON sr.scope_id = r.run_id AND sr.report_kind = 'run_golden'
					      WHERE r.probe_id = ? ORDER BY r.started_at DESC LIMIT 1`,
					args: [id],
				})
			).rows[0];
			if (reportRun) {
				resolvedId = String(reportRun.run_id);
				probeId = id;
			} else {
				const matrixRow = (
					await ctx.client.execute({
						sql: `SELECT r.matrix_id FROM runs r
						      JOIN stability_reports sr
						        ON sr.scope_id = r.matrix_id AND sr.report_kind = 'matrix'
						      WHERE r.probe_id = ? AND r.matrix_id IS NOT NULL
						      ORDER BY r.started_at DESC LIMIT 1`,
						args: [id],
					})
				).rows[0];
				if (matrixRow) {
					return recomputeReportViaApi(
						ctx,
						"matrix",
						String(matrixRow.matrix_id),
						executor,
					);
				}
				const latestDoneRun = (
					await ctx.client.execute({
						sql: `SELECT run_id FROM runs
						      WHERE probe_id = ? AND status = 'done'
						      ORDER BY started_at DESC, run_id DESC LIMIT 1`,
						args: [id],
					})
				).rows[0];
				if (!latestDoneRun) {
					throw new ApiError(
						400,
						`Probe "${id}" has no persisted report to recompute`,
					);
				}
				resolvedId = String(latestDoneRun.run_id);
				probeId = id;
			}
		}
	}

	// Embedder gate: a matrix or golden-bound spec that needs embeddings cannot
	// recompute without a configured embedder — refuse BEFORE opening a write connection.
	const runnable = runnableDefinitionsOf(ctx);
	const definition = probeOf(ctx, probeId) ?? runnable.get(probeId)?.definition;
	const availability =
		reportKind === "matrix"
			? recomputeAvailability(ctx, definition?.stability)
			: runRecomputeAvailability(ctx, definition);
	if (!availability.available) {
		throw new ApiError(
			400,
			availability.disabledReason ?? "recompute unavailable",
			{ disabledReason: availability.disabledReason },
		);
	}

	const key = `${reportKind}:${resolvedId}`;
	if (inFlight.has(key)) {
		throw new ApiError(
			409,
			`Recompute of ${reportKind} "${resolvedId}" is already in flight; wait for it to finish`,
		);
	}
	if (ctx.dbUrl.includes("mode=ro")) {
		throw new ApiError(
			500,
			"recompute requires a writable PLATFORM_DB_URL (context is read-only)",
		);
	}
	inFlight.add(key);
	try {
		if (executor) {
			// Worker path (owner @96): the derive runs on a worker thread, so
			// the API event loop stays free for reads. Same inputs (PROBE_DIR
			// registry + config + DB embedding cache) and the same derive
			// functions → byte-identical fingerprint/payload.
			const outcome = await executor.run({
				reportKind,
				id: resolvedId,
				probeId,
				dbUrl: ctx.dbUrl,
				probeDir: ctx.probeDir,
				recompute: true,
			});
			if (!outcome.ok) {
				throw new ApiError(outcome.httpStatus, outcome.message, outcome.detail);
			}
			await refreshApiProbeState(ctx, probeId);
			return {
				reportKind,
				id: resolvedId,
				computedAt: outcome.computedAt,
				state: "fresh",
			};
		}
		await refreshApiProbeState(ctx, probeId);
		const client = await createPlatformDb(ctx.dbUrl);
		try {
			if (reportKind === "matrix") {
				const stored = await recomputeStabilityReport(resolvedId, {
					client,
					probes: ctx.probes,
					config: ctx.config,
				});
				return {
					reportKind,
					id: resolvedId,
					computedAt: stored.computedAt,
					state: "fresh",
				};
			}
			const hasResultRow = (
				await client.execute({
					sql: "SELECT 1 AS ok FROM artifacts WHERE run_id = ? AND name = 'result' LIMIT 1",
					args: [resolvedId],
				})
			).rows[0];
			let evalResult: RecomputeEvaluationResult | undefined;
			if (hasResultRow && definition?.evaluate) {
				evalResult = await recomputeRunEvaluation(resolvedId, {
					client,
					probes: runnableDefinitionsOf(ctx),
					...(ctx.pipelines ? { pipelines: ctx.pipelines } : {}),
					config: ctx.config,
					...(ctx.cwd
						? { blobDir: path.join(ctx.cwd, ".aqven", "blobs") }
						: {}),
				});
			}
			const derived = await deriveRunGoldenComparison({
				client,
				runId: resolvedId,
				probeId,
				probes: runnableDefinitionsOf(ctx),
				config: ctx.config,
				embedder: embedderOf(ctx, definition),
				recompute: true,
			});
			if (derived.status === "ok") {
				return {
					reportKind,
					id: resolvedId,
					computedAt: derived.computedAt,
					state: "fresh",
				};
			}
			if (
				(derived.status === "no_golden_binding" ||
					derived.status === "no_stability_spec") &&
				evalResult
			) {
				return {
					reportKind,
					id: resolvedId,
					computedAt: evalResult.computedAt,
					state: "fresh",
				};
			}
			if (derived.status === "no_golden_binding" && !hasResultRow) {
				throw new ApiError(
					400,
					`Run "${resolvedId}" has no persisted result artifact to evaluate`,
					{ status: "no_result" },
				);
			}
			throw new ApiError(400, derived.message, { status: derived.status });
		} finally {
			client.close();
		}
	} finally {
		inFlight.delete(key);
	}
}

/* ---------- $0 Evaluation Recompute & Human Run Notes ---------- */

function blobsDirOf(ctx: ApiContext): string {
	return ctx.cwd
		? path.join(ctx.cwd, ".aqven", "blobs")
		: path.resolve(".aqven", "blobs");
}

function assertWritableDb(ctx: ApiContext, actionName: string): void {
	if (ctx.dbUrl.includes("mode=ro")) {
		throw new ApiError(
			500,
			`${actionName} requires a writable PLATFORM_DB_URL (context is read-only)`,
		);
	}
}

async function resolveRunIdByPrefix(
	ctx: ApiContext,
	idInput: string,
): Promise<{
	runId: string;
	probeId: string;
	status: string;
	pipelineRunId: string | null;
}> {
	const trimmed = idInput.trim();
	if (!trimmed) throw new ApiError(400, "run id must be a non-empty string");
	const info = await ctx.client.execute("PRAGMA table_info(runs)");
	const hasPipelineCol = info.rows.some((r) => r.name === "pipeline_run_id");
	const rows = (
		await ctx.client.execute({
			sql: hasPipelineCol
				? `SELECT run_id, probe_id, status, pipeline_run_id
				   FROM runs
				   WHERE run_id = ? OR substr(run_id, 1, ?) = ?
				   ORDER BY (run_id = ?) DESC, started_at DESC LIMIT 2`
				: `SELECT run_id, probe_id, status, NULL AS pipeline_run_id
				   FROM runs
				   WHERE run_id = ? OR substr(run_id, 1, ?) = ?
				   ORDER BY (run_id = ?) DESC, started_at DESC LIMIT 2`,
			args: [trimmed, trimmed.length, trimmed, trimmed],
		})
	).rows;
	if (rows.length === 0) {
		throw new ApiError(404, `Run "${trimmed}" not found`);
	}
	if (rows.length > 1 && String(rows[0]?.run_id) !== trimmed) {
		throw new ApiError(400, `Run prefix "${trimmed}" is ambiguous`);
	}
	const row = rows[0] as Record<string, unknown>;
	return {
		runId: String(row.run_id),
		probeId: String(row.probe_id),
		status: String(row.status),
		pipelineRunId:
			row.pipeline_run_id != null && String(row.pipeline_run_id).length > 0
				? String(row.pipeline_run_id)
				: null,
	};
}

export async function recomputeEvaluationForRunViaApi(
	ctx: ApiContext,
	runIdOrPrefix: string,
): Promise<EvaluationRecomputeResult> {
	const target = await resolveRunIdByPrefix(ctx, runIdOrPrefix);
	if (
		target.status === "running" ||
		target.status === "evaluating" ||
		target.status === "suspended"
	) {
		throw new ApiError(
			409,
			`Run "${target.runId}" is "${target.status}" — wait for it to settle before recomputing evaluation`,
		);
	}
	const hasResultRow = (
		await ctx.client.execute({
			sql: "SELECT 1 AS ok FROM artifacts WHERE run_id = ? AND name = 'result' LIMIT 1",
			args: [target.runId],
		})
	).rows[0];
	if (!hasResultRow) {
		throw new ApiError(
			400,
			`Run "${target.runId}" has no persisted result artifact to evaluate`,
			{ status: "no_result" },
		);
	}
	const runnable = runnableDefinitionsOf(ctx);
	if (!runnable.has(target.probeId)) {
		throw new ApiError(
			404,
			`Definition "${target.probeId}" is not loaded on disk`,
		);
	}

	assertWritableDb(ctx, "evaluation recompute");
	const flightKey = `eval_run:${target.runId}`;
	if (inFlight.has(flightKey)) {
		throw new ApiError(
			409,
			`Evaluation recompute for run "${target.runId}" is already in flight`,
		);
	}
	inFlight.add(flightKey);
	try {
		await refreshApiProbeState(ctx, target.probeId);
		const client = await createPlatformDb(ctx.dbUrl);
		try {
			const res = await recomputeRunEvaluation(target.runId, {
				client,
				probes: runnableDefinitionsOf(ctx),
				...(ctx.pipelines ? { pipelines: ctx.pipelines } : {}),
				config: ctx.config,
				blobDir: blobsDirOf(ctx),
			});
			const promotedRuns =
				target.status !== "done" && res.status === "done" ? 1 : 0;
			return {
				scope: "run",
				id: target.runId,
				recomputedRuns: 1,
				recomputedStages: 0,
				promotedRuns,
				computedAt: res.computedAt,
			};
		} finally {
			client.close();
		}
	} finally {
		inFlight.delete(flightKey);
	}
}

export async function recomputeEvaluationForProbeViaApi(
	ctx: ApiContext,
	probeIdInput: string,
): Promise<EvaluationRecomputeResult> {
	const probeId = probeIdInput.trim();
	if (!probeId) throw new ApiError(400, "probeId must be non-empty");
	if (!ctx.probes.has(probeId)) {
		throw new ApiError(404, `Probe "${probeId}" not found`);
	}

	assertWritableDb(ctx, "probe evaluation recompute");
	const flightKey = `eval_probe:${probeId}`;
	if (inFlight.has(flightKey)) {
		throw new ApiError(
			409,
			`Evaluation recompute for probe "${probeId}" is already in flight`,
		);
	}
	inFlight.add(flightKey);
	try {
		await refreshApiProbeState(ctx, probeId);
		const client = await createPlatformDb(ctx.dbUrl);
		try {
			const info = await client.execute("PRAGMA table_info(runs)");
			const hasPipelineCol = info.rows.some(
				(r) => r.name === "pipeline_run_id",
			);
			const candidateRows = (
				await client.execute({
					sql: hasPipelineCol
						? `SELECT r.run_id, r.status
						   FROM runs r
						   JOIN artifacts a ON a.run_id = r.run_id AND a.name = 'result'
						   WHERE r.probe_id = ?
						     AND r.pipeline_run_id IS NULL
						     AND r.status NOT IN ('running', 'evaluating', 'suspended')
						   ORDER BY r.started_at ASC`
						: `SELECT r.run_id, r.status
						   FROM runs r
						   JOIN artifacts a ON a.run_id = r.run_id AND a.name = 'result'
						   WHERE r.probe_id = ?
						     AND r.status NOT IN ('running', 'evaluating', 'suspended')
						   ORDER BY r.started_at ASC`,
					args: [probeId],
				})
			).rows;

			const runnable = runnableDefinitionsOf(ctx);
			const blobDir = blobsDirOf(ctx);
			let recomputedRuns = 0;
			let promotedRuns = 0;
			let computedAt = new Date().toISOString();

			for (const row of candidateRows) {
				const runId = String(row.run_id);
				const prevStatus = String(row.status);
				const res = await recomputeRunEvaluation(runId, {
					client,
					probes: runnable,
					...(ctx.pipelines ? { pipelines: ctx.pipelines } : {}),
					config: ctx.config,
					blobDir,
				});
				recomputedRuns += 1;
				if (prevStatus !== "done" && res.status === "done") {
					promotedRuns += 1;
				}
				computedAt = res.computedAt;
			}

			return {
				scope: "probe",
				id: probeId,
				recomputedRuns,
				recomputedStages: 0,
				promotedRuns,
				computedAt,
			};
		} finally {
			client.close();
		}
	} finally {
		inFlight.delete(flightKey);
	}
}

function collectStageProbeMap(
	pipeline: PipelineDefinition,
	probesById: ReadonlyMap<string, { definition: ProbeDefinition }>,
): Map<string, ProbeDefinition> {
	const out = new Map<string, ProbeDefinition>();
	const visit = (ops: readonly InternalStageOp[], prefix = "") => {
		for (const op of ops) {
			const stageId = prefix ? `${prefix}/${op.id}` : op.id;
			if (op.op === "probe") {
				out.set(stageId, probesById.get(op.probe.id)?.definition ?? op.probe);
			} else if (op.op === "pipeline") {
				visit(op.pipeline.stages, stageId);
			} else if (op.op === "all") {
				for (const branchOps of Object.values(op.branches)) {
					visit(branchOps, prefix);
				}
			}
		}
	};
	visit(pipeline.stages);
	return out;
}

export async function recomputeEvaluationForPipelineRunViaApi(
	ctx: ApiContext,
	idOrPrefix: string,
): Promise<EvaluationRecomputeResult> {
	const trimmed = idOrPrefix.trim();
	if (!trimmed) {
		throw new ApiError(400, "pipeline run id must be non-empty");
	}
	const tableCheck = await ctx.client.execute(
		"SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'pipeline_runs'",
	);
	if (Number(tableCheck.rows[0]?.n ?? 0) === 0) {
		throw new ApiError(404, `Pipeline run "${trimmed}" not found`);
	}
	const matchRows = (
		await ctx.client.execute({
			sql: `SELECT pipeline_run_id, pipeline_id
			      FROM pipeline_runs
			      WHERE pipeline_run_id = ? OR substr(pipeline_run_id, 1, ?) = ?
			      ORDER BY (pipeline_run_id = ?) DESC, started_at DESC LIMIT 2`,
			args: [trimmed, trimmed.length, trimmed, trimmed],
		})
	).rows;
	if (matchRows.length === 0) {
		throw new ApiError(404, `Pipeline run "${trimmed}" not found`);
	}
	if (
		matchRows.length > 1 &&
		String(matchRows[0]?.pipeline_run_id) !== trimmed
	) {
		throw new ApiError(400, `Pipeline run prefix "${trimmed}" is ambiguous`);
	}
	const pipelineRunId = String(matchRows[0]?.pipeline_run_id);
	const pipelineId = String(matchRows[0]?.pipeline_id);
	const loadedPipeline = ctx.pipelines?.get(pipelineId);
	if (!loadedPipeline) {
		throw new ApiError(404, `Pipeline "${pipelineId}" is not loaded on disk`);
	}

	assertWritableDb(ctx, "pipeline evaluation recompute");
	const flightKey = `eval_pipeline_run:${pipelineRunId}`;
	if (inFlight.has(flightKey)) {
		throw new ApiError(
			409,
			`Evaluation recompute for pipeline run "${pipelineRunId}" is already in flight`,
		);
	}
	inFlight.add(flightKey);
	try {
		await refreshApiProbeState(ctx);
		const client = await createPlatformDb(ctx.dbUrl);
		try {
			const blobsDir = blobsDirOf(ctx);
			const journal = new Journal(client, { blobsDir });
			const runnable = runnableDefinitionsOf(ctx);
			const stageProbeByStageId = collectStageProbeMap(
				loadedPipeline.definition,
				ctx.probes,
			);

			// 1. Re-evaluate completed pipeline_stage_results from hydrated step outputs ($0)
			let recomputedStages = 0;
			const stageRows = (
				await client.execute({
					sql: `SELECT run_id, stage_id, probe_id, status
					      FROM pipeline_stage_results
					      WHERE pipeline_run_id = ?
					        AND status IN ('done', 'blocked')`,
					args: [pipelineRunId],
				})
			).rows;

			const runtimeLike = { client } as unknown as ProbeRuntime;
			for (const sr of stageRows) {
				const runId = String(sr.run_id);
				const stageId = String(sr.stage_id);
				const stageProbe =
					stageProbeByStageId.get(stageId) ??
					(sr.probe_id
						? ctx.probes.get(String(sr.probe_id))?.definition
						: undefined);
				if (!stageProbe?.evaluate) continue;

				let hydrated: { found: boolean; value: unknown };
				try {
					hydrated = await readHydratedStepOutput(
						runtimeLike,
						runId,
						pipelineId,
						stageId,
						ctx.probeDir,
					);
				} catch {
					continue;
				}
				if (!hydrated.found || hydrated.value === undefined) continue;

				let stageInput: unknown;
				const stepInRow = (
					await client.execute({
						sql: `SELECT input_json FROM steps
						      WHERE run_id = ? AND step_id = ?
						      ORDER BY rowid DESC LIMIT 1`,
						args: [runId, stageId],
					})
				).rows[0];
				if (stepInRow?.input_json != null) {
					try {
						stageInput = JSON.parse(String(stepInRow.input_json));
					} catch {
						stageInput = undefined;
					}
				}

				const telemetry = await computeStageTelemetrySlice(
					runtimeLike,
					runId,
					0,
					stageId,
				);
				const stageChecks: Array<{
					name: string;
					status: CheckStatus;
					details?: unknown;
				}> = [];
				const stageMetrics: Record<string, unknown> = {};
				const rawEmbedder =
					stageProbe.stability?.embedder ?? ctx.config?.resources?.embedder;
				const evalEmbedder = rawEmbedder
					? createCachedEmbedder(client, rawEmbedder)
					: undefined;

				await stageProbe.evaluate({
					journal: createStageEvaluateJournal(
						journal,
						stageId,
						telemetry,
						stageChecks,
						stageMetrics,
					),
					runId,
					result: hydrated.value,
					...(stageInput !== undefined ? { input: stageInput } : {}),
					...(evalEmbedder ? { embedder: evalEmbedder } : {}),
				});

				const failedChecks = stageChecks.filter((c) => c.status === "failed");
				const prevStageStatus = String(sr.status);
				const nextStageStatus =
					prevStageStatus === "blocked" && failedChecks.length === 0
						? "done"
						: prevStageStatus;
				const nextStageError =
					prevStageStatus === "blocked"
						? failedChecks.length === 0
							? null
							: `Stage checks failed: ${failedChecks.map((c) => c.name).join(", ")}`
						: undefined;

				await client.execute(
					nextStageError !== undefined
						? {
								sql: `UPDATE pipeline_stage_results
								      SET status = ?,
								          error = ?,
								          checks_json = ?,
								          metrics_json = ?
								      WHERE run_id = ? AND stage_id = ?`,
								args: [
									nextStageStatus,
									nextStageError,
									stableStringify(stageChecks),
									stableStringify(stageMetrics),
									runId,
									stageId,
								],
							}
						: {
								sql: `UPDATE pipeline_stage_results
								      SET checks_json = ?,
								          metrics_json = ?
								      WHERE run_id = ? AND stage_id = ?`,
								args: [
									stableStringify(stageChecks),
									stableStringify(stageMetrics),
									runId,
									stageId,
								],
							},
				);
				recomputedStages += 1;
			}

			// 2. Re-evaluate settled item runs with persisted result artifacts ($0)
			const itemRows = (
				await client.execute({
					sql: `SELECT r.run_id, r.status
					      FROM runs r
					      JOIN artifacts a ON a.run_id = r.run_id AND a.name = 'result'
					      WHERE r.pipeline_run_id = ?
					        AND r.status NOT IN ('running', 'evaluating', 'suspended')
					      ORDER BY r.started_at ASC`,
					args: [pipelineRunId],
				})
			).rows;

			let recomputedRuns = 0;
			let promotedRuns = 0;
			let computedAt = new Date().toISOString();

			for (const row of itemRows) {
				const runId = String(row.run_id);
				const prevStatus = String(row.status);
				const res = await recomputeRunEvaluation(runId, {
					client,
					probes: runnable,
					...(ctx.pipelines ? { pipelines: ctx.pipelines } : {}),
					config: ctx.config,
					blobDir: blobsDir,
				});
				recomputedRuns += 1;
				if (prevStatus !== "done" && res.status === "done") {
					promotedRuns += 1;
				}
				computedAt = res.computedAt;
			}

			// 3. Reconcile pipeline_runs header rollup
			await reconcilePipelineRunHeaderFromSiblings(client, pipelineRunId);

			return {
				scope: "pipeline_run",
				id: pipelineRunId,
				recomputedRuns,
				recomputedStages,
				promotedRuns,
				computedAt,
			};
		} finally {
			client.close();
		}
	} finally {
		inFlight.delete(flightKey);
	}
}

export async function addRunNoteViaApi(
	ctx: ApiContext,
	runIdOrPrefix: string,
	body: Record<string, unknown>,
): Promise<{
	noteId: string;
	runId: string;
	kind: "human";
	text: string;
	createdAt: string;
}> {
	const rawText = body.text;
	if (typeof rawText !== "string" || rawText.trim().length === 0) {
		throw new ApiError(400, "text must be a non-empty string");
	}
	const text = rawText.trim();
	const target = await resolveRunIdByPrefix(ctx, runIdOrPrefix);
	assertWritableDb(ctx, "run note write");

	const client = await createPlatformDb(ctx.dbUrl);
	try {
		const journal = new Journal(client, { blobsDir: blobsDirOf(ctx) });
		const noteId = await journal.addNote(target.runId, "human", text);
		const row = (
			await client.execute({
				sql: "SELECT created_at FROM run_notes WHERE note_id = ? LIMIT 1",
				args: [noteId],
			})
		).rows[0];
		return {
			noteId,
			runId: target.runId,
			kind: "human",
			text,
			createdAt: row?.created_at
				? String(row.created_at)
				: new Date().toISOString(),
		};
	} finally {
		client.close();
	}
}
