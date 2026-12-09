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
import {
	REPORT_KINDS,
	type ReportKind,
	createPlatformDb,
	isOneOf,
} from "@aqven/db";
import {
	type RecomputeEvaluationResult,
	recomputeRunEvaluation,
	recomputeStabilityReport,
} from "../lifecycle";
import type { RecomputeExecutor } from "../recompute-executor";
import { deriveRunGoldenComparison } from "../run-golden";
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
