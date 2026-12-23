/**
 * Hono JSON API routes (Phase B, backend-gaps P1). Every response is a
 * @aqven/shared contract type built from REAL persisted data — reads
 * never call the embedder and never launch runs. Write paths open their own
 * short-lived write connections: POST /api/probes/:id/accept (Phase C, §8.5
 * acceptance entity) and POST /api/recompute (+ the scoped matrix/run-golden
 * aliases, gap #13 — real persisted-report recompute, embedder gated).
 * Enum filters validate against @aqven/db domains; unknown values are
 * a 400, never silently dropped.
 */
import { existsSync, readFileSync } from "node:fs";
import { AqvenError } from "@aqven/core";
import {
	BATCH_JOB_STATUSES,
	type BatchJobStatus,
	CONTROLLER_LOG_COMPONENTS,
	CONTROLLER_LOG_LEVELS,
	type ControllerLogComponent,
	type ControllerLogLevel,
	RUN_KINDS,
	RUN_STATUSES,
	isOneOf,
} from "@aqven/db";
import type {
	ApiPulseSnapshot,
	BatchCancelRequest,
	BatchJobSummary,
	BatchNotificationsSummary,
	BatchSyncRequest,
	BatchSyncResult,
	CompareResult,
	ControllerLifecycleResult,
	ControllerLogsResponse,
	ControllerReconcileCheckResult,
	ControllerStatusView,
	DatasetDetail,
	DatasetSummary,
	EvaluationRecomputeResult,
	GoldenBinding,
	HitlNotificationsSummary,
	HitlResumeRequest,
	OrchestratorJobDesiredStateResult,
	OrchestratorJobSummary,
	OverviewData,
	Paginated,
	PipelineAcceptanceView,
	PipelineBatchReadinessReport,
	PipelineBatchRecoverRequest,
	PipelineBatchRecoverResult,
	PipelineDetail,
	PipelineLaunchResult,
	PipelineRetryRequest,
	PipelineRetryResult,
	PipelineRunDetail,
	PipelineRunListItem,
	PipelineStopRequest,
	PipelineStopResult,
	PipelineSummary,
	ProbeDefinition,
	ProbeDetail,
	ProbeVersion,
	RunDetail,
	RunGoldenReport,
	RunSummary,
	StabilityReport,
} from "@aqven/shared";
import type { Client } from "@libsql/client";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { ControllerRpcError } from "../controller/client";
import { queryControllerLogs } from "../controller/event-log";
import { JobStore } from "../controller/job-store";
import { resolveControllerPaths } from "../controller/paths";
import { NonRetryableJobError } from "../errors";
import type { RecomputeExecutor } from "../recompute-executor";
import {
	AmbiguousEntityIdError,
	EntityNotFoundError,
	InvalidEntityIdError,
	TerminalRunError,
	evaluateControllerWatchdog,
} from "../repositories";
import { acceptanceOf, recordAcceptanceViaApi } from "./acceptance";
import {
	batchNotificationsOf,
	cancelBatchViaApi,
	listBatchJobsOf,
	pipelineBatchReadinessOf,
	recoverPipelineBatchesViaApi,
	retryBatchViaApi,
	syncBatchesViaApi,
} from "./batches";
import { compareOf } from "./compare";
import {
	probeOf,
	runnableDefinitionsOf,
	withApiController,
	withPassiveApiController,
} from "./context";
import type { ApiContext } from "./context";
import { runControlStatuses, settleOrphanedRuns } from "./control";
import {
	readPassiveControllerStatusView,
	restartControllerViaApi,
	retryControllerJobViaApi,
	setControllerJobDesiredStateViaApi,
	startControllerViaApi,
	stopControllerViaApi,
} from "./controller-actions";
import { datasetCatalog, datasetDetailOf, filterDatasets } from "./datasets";
import { probeDefinitionOf } from "./definition";
import { goldenBindingOf } from "./golden";
import { goldenSetOf } from "./golden-set";
import {
	type RunHeader,
	type RunRecord,
	loadRunIndex,
	loadSingleRunRecord,
	paginate,
	resolveCoverageThreshold,
	resolveRunHeader,
	toRunRecordHeaderShell,
	toRunSummary,
} from "./journal";
import { launchRunViaApi, launchStabilizeViaApi } from "./launch";
import { stabilityReportOf } from "./matrix";
import { mountMediaRoutes } from "./media";
import {
	hitlNotificationsOf,
	launchPipelineViaApi,
	pausePipelineRunViaApi,
	pipelineAcceptanceOf,
	pipelineDetailOf,
	pipelineRunDetailOf,
	pipelineRunsOf,
	pipelineSummariesOf,
	recordPipelineAcceptanceViaApi,
	resumePausedPipelineRunViaApi,
	resumePipelineHitlViaApi,
	resumeSingleRunHitlViaApi,
	retryPipelineRunViaApi,
	stopPipelineRunViaApi,
	streamPipelineRunExportViaApi,
} from "./pipelines";
import { probeDetailOf, probeSummariesOf, probeVersionsOf } from "./probes";
import {
	ensureFreshApiDefinitions,
	isAllowedStudioOrigin,
	matchesIfNoneMatch,
	readApiPulse,
} from "./pulse";
import {
	addRunNoteViaApi,
	recomputeEvaluationForPipelineRunViaApi,
	recomputeEvaluationForProbeViaApi,
	recomputeEvaluationForRunViaApi,
	recomputeReportViaApi,
} from "./recompute";
import {
	type RunAction,
	approveGoldenSetViaApi,
	runActionViaApi,
} from "./run-actions";
import {
	attemptIoOf,
	readRunGoldenView,
	runDetailOf,
	runInputOf,
	runResultOf,
	stepIoOf,
} from "./runs";
import { versionDiffOf } from "./versions";

export class ApiError extends AqvenError {
	readonly status: 400 | 403 | 404 | 409 | 500;
	readonly extra?: Record<string, unknown>;

	constructor(
		status: 400 | 403 | 404 | 409 | 500,
		message: string,
		extra?: Record<string, unknown>,
	) {
		const extraCode =
			typeof extra?.code === "string" && extra.code.length > 0
				? extra.code
				: "api_error";
		super(extraCode, message, {
			httpStatus: status,
			...(extra ? { details: extra } : {}),
		});
		this.name = "ApiError";
		this.status = status;
		this.extra = extra;
	}
}

const STUDIO_DEV_ORIGINS = [
	"http://localhost:5199",
	"http://127.0.0.1:5199",
	"http://localhost:5173",
	"http://127.0.0.1:5173",
	"http://localhost:5200",
	"http://127.0.0.1:5200",
];

export function studioOrigins(): string[] {
	const extra = (process.env.STUDIO_ORIGINS ?? "")
		.split(",")
		.map((origin) => origin.trim())
		.filter(Boolean);
	return [...STUDIO_DEV_ORIGINS, ...extra];
}

function intParam(
	value: string | undefined,
	fallback: number,
	name: string,
): number {
	if (value === undefined) return fallback;
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed < 1) {
		throw new ApiError(400, `${name} must be a positive integer`);
	}
	return parsed;
}

function resolveRun(index: RunRecord[], id: string): RunRecord {
	const exact = index.find((run) => run.id === id);
	if (exact) return exact;
	const matches = index.filter((run) => run.id.startsWith(id));
	if (matches.length === 1) return matches[0] as RunRecord;
	if (matches.length > 1) {
		throw new ApiError(
			400,
			`Run prefix "${id}" is ambiguous (${matches.length} matches)`,
		);
	}
	throw new ApiError(404, `Run "${id}" not found`);
}

async function resolveRunHeaderOrThrow(
	client: Client,
	id: string,
): Promise<RunHeader> {
	const resolved = await resolveRunHeader(client, id);
	if (resolved.kind === "found") return resolved.run;
	if (resolved.kind === "ambiguous") {
		throw new ApiError(
			400,
			`Run prefix "${id}" is ambiguous (${resolved.matches} matches)`,
		);
	}
	throw new ApiError(404, `Run "${id}" not found`);
}

function runFilters(url: URL): {
	statuses: string[] | undefined;
	kind: string | undefined;
	q: string | undefined;
	regressionsOnly: boolean;
	sort: "started" | "quality";
} {
	const statusRaw = url.searchParams.get("status");
	let statuses: string[] | undefined;
	if (statusRaw) {
		statuses = statusRaw.split(",").filter(Boolean);
		for (const status of statuses) {
			if (!isOneOf(RUN_STATUSES, status)) {
				throw new ApiError(
					400,
					`Unknown run status "${status}" (domain: ${RUN_STATUSES.join(", ")})`,
				);
			}
		}
	}
	const kind = url.searchParams.get("kind") ?? undefined;
	if (kind !== undefined && !isOneOf(RUN_KINDS, kind)) {
		throw new ApiError(
			400,
			`Unknown run kind "${kind}" (domain: ${RUN_KINDS.join(", ")})`,
		);
	}
	const sortRaw = url.searchParams.get("sort") ?? "started";
	if (sortRaw !== "started" && sortRaw !== "quality") {
		throw new ApiError(400, `sort must be "started" or "quality"`);
	}
	return {
		statuses,
		kind,
		q: url.searchParams.get("q") ?? undefined,
		regressionsOnly: ["true", "1"].includes(
			url.searchParams.get("regressionsOnly") ?? "",
		),
		sort: sortRaw,
	};
}

function declaredCoverageThresholdOf(
	ctx: ApiContext,
	run: RunRecord,
): number | undefined {
	const liveGolden = probeOf(ctx, run.probeId)?.golden as
		| { targets?: { recall?: unknown } }
		| undefined;
	const liveRecall =
		typeof liveGolden?.targets?.recall === "number" &&
		Number.isFinite(liveGolden.targets.recall)
			? liveGolden.targets.recall
			: undefined;
	return (
		liveRecall ??
		resolveCoverageThreshold({
			goldenTargets: run.goldenTargets,
			contractChecks: run.contractChecks,
		})
	);
}

function filterRuns(
	ctx: ApiContext,
	runs: RunRecord[],
	filters: ReturnType<typeof runFilters>,
): RunRecord[] {
	let out = runs;
	if (filters.statuses) {
		out = out.filter((run) => filters.statuses?.includes(run.status));
	}
	if (filters.kind) out = out.filter((run) => run.kind === filters.kind);
	if (filters.q) {
		const q = filters.q.toLowerCase();
		out = out.filter(
			(run) =>
				run.id.toLowerCase().includes(q) ||
				run.id.slice(0, 8).toLowerCase().includes(q) ||
				run.probeId.toLowerCase().includes(q) ||
				(run.pipelineId?.toLowerCase().includes(q) ?? false) ||
				(run.pipelineRunId?.toLowerCase().includes(q) ?? false) ||
				(run.itemKey?.toLowerCase().includes(q) ?? false) ||
				(run.itemLabel?.toLowerCase().includes(q) ?? false),
		);
	}
	if (filters.regressionsOnly) {
		const coverageRunsByProbe = new Map<string, RunRecord[]>();
		for (const run of runs) {
			if (run.coverage != null && run.coverage.total > 0) {
				const list = coverageRunsByProbe.get(run.probeId) ?? [];
				list.push(run);
				coverageRunsByProbe.set(run.probeId, list);
			}
		}
		out = out.filter((run) => {
			if (run.coverage != null && run.coverage.total > 0) {
				const threshold = declaredCoverageThresholdOf(ctx, run);
				if (threshold !== undefined) {
					return run.coverage.matched < run.coverage.total * threshold;
				}
				const series = coverageRunsByProbe.get(run.probeId) ?? [];
				const idx = series.findIndex((r) => r.id === run.id);
				const prev = idx >= 0 ? series[idx + 1] : undefined;
				if (prev?.coverage && prev.coverage.total > 0) {
					return (
						run.coverage.matched / run.coverage.total <
						prev.coverage.matched / prev.coverage.total
					);
				}
			}
			return run.checks.some((c) => c.status === "failed");
		});
	}
	if (filters.sort === "quality") {
		out = [...out].sort((a, b) => {
			const ra =
				a.coverage && a.coverage.total > 0
					? a.coverage.matched / a.coverage.total
					: -1;
			const rb =
				b.coverage && b.coverage.total > 0
					? b.coverage.matched / b.coverage.total
					: -1;
			return rb - ra || Date.parse(b.startedAt) - Date.parse(a.startedAt);
		});
	}
	return out;
}

export function createApiApp(
	ctx: ApiContext,
	options?: { recomputeExecutor?: RecomputeExecutor },
): Hono {
	const app = new Hono();
	const recomputeExecutor = options?.recomputeExecutor;
	app.use(
		"/api/*",
		cors({
			origin: (origin) =>
				origin && isAllowedStudioOrigin(origin) ? origin : null,
			// POST: acceptance (§8.5) + recompute (gap #13) write paths only.
			allowMethods: ["GET", "HEAD", "POST", "OPTIONS"],
			allowHeaders: ["Content-Type", "Range", "If-None-Match"],
			exposeHeaders: [
				"Accept-Ranges",
				"Content-Range",
				"Content-Length",
				"ETag",
			],
		}),
	);

	app.onError((error, c) => {
		if (error instanceof ApiError) {
			return c.json(
				{ error: error.message, ...(error.extra ?? {}) },
				error.status,
			);
		}
		if (error instanceof NonRetryableJobError) {
			return c.json(
				{ error: error.message, code: error.code },
				error.httpStatus,
			);
		}
		if (error instanceof EntityNotFoundError) {
			return c.json({ error: error.message, code: error.code }, 404);
		}
		if (
			error instanceof InvalidEntityIdError ||
			error instanceof AmbiguousEntityIdError
		) {
			return c.json({ error: error.message, code: error.code }, 400);
		}
		if (error instanceof TerminalRunError) {
			return c.json({ error: error.message, code: error.code }, 409);
		}
		if (
			error instanceof ControllerRpcError &&
			(error.status === 400 ||
				error.status === 403 ||
				error.status === 404 ||
				error.status === 409)
		) {
			return c.json(
				{
					error: error.message,
					...(error.code ? { code: error.code } : {}),
				},
				error.status,
			);
		}
		console.error("[api] unhandled error:", error);
		return c.json({ error: error.message || String(error) }, 500);
	});
	app.notFound((c) =>
		c.json({ error: `No such API route: ${c.req.path}` }, 404),
	);

	app.use("/api/*", async (c, next) => {
		if (
			c.req.method === "GET" &&
			(c.req.path === "/api/health" ||
				c.req.path === "/api/overview" ||
				c.req.path.startsWith("/api/probes") ||
				c.req.path.startsWith("/api/pipelines"))
		) {
			await ensureFreshApiDefinitions(ctx);
		}
		await next();
	});

	app.get("/api/health", (c) =>
		c.json({
			ok: true,
			readOnly: true,
			probeDir: ctx.probeDir,
			probes: [...ctx.probes.keys()].sort(),
			probeErrors: ctx.probeErrors,
			pipelines: [...(ctx.pipelines?.keys() ?? [])].sort(),
			pipelineErrors: ctx.pipelineErrors ?? [],
			dbUrl: ctx.dbUrl,
		}),
	);

	app.get("/api/controller/health", async (c) => {
		const status = await readPassiveControllerStatusView(ctx);
		return c.json(status satisfies ControllerStatusView);
	});

	app.post("/api/controller/start", async (c) => {
		const res = await startControllerViaApi(ctx);
		return c.json(res satisfies ControllerLifecycleResult);
	});

	app.post("/api/controller/stop", async (c) => {
		const res = await stopControllerViaApi(ctx);
		return c.json(res satisfies ControllerLifecycleResult);
	});

	app.post("/api/controller/restart", async (c) => {
		const res = await restartControllerViaApi(ctx);
		return c.json(res satisfies ControllerLifecycleResult);
	});

	app.get("/api/controller/logs", async (c) => {
		const url = new URL(c.req.url);
		const levelRaw = url.searchParams.get("level");
		let levels: ControllerLogLevel[] | undefined;
		if (levelRaw) {
			const parts = levelRaw.split(",").filter(Boolean);
			for (const l of parts) {
				if (!isOneOf(CONTROLLER_LOG_LEVELS, l)) {
					throw new ApiError(
						400,
						`Unknown controller log level "${l}" (domain: ${CONTROLLER_LOG_LEVELS.join(", ")})`,
					);
				}
			}
			levels = parts as ControllerLogLevel[];
		}

		const compRaw = url.searchParams.get("component");
		let components: ControllerLogComponent[] | undefined;
		if (compRaw) {
			const parts = compRaw.split(",").filter(Boolean);
			for (const comp of parts) {
				if (!isOneOf(CONTROLLER_LOG_COMPONENTS, comp)) {
					throw new ApiError(
						400,
						`Unknown controller log component "${comp}" (domain: ${CONTROLLER_LOG_COMPONENTS.join(", ")})`,
					);
				}
			}
			components = parts as ControllerLogComponent[];
		}

		const epochRaw = url.searchParams.get("epoch") ?? undefined;
		const epoch =
			epochRaw !== undefined ? intParam(epochRaw, 1, "epoch") : undefined;
		const limit = intParam(
			url.searchParams.get("limit") ?? undefined,
			100,
			"limit",
		);
		const offsetRaw = url.searchParams.get("offset");
		let offset = 0;
		if (offsetRaw !== null) {
			const parsedOffset = Number(offsetRaw);
			if (!Number.isInteger(parsedOffset) || parsedOffset < 0) {
				throw new ApiError(400, "offset must be a non-negative integer");
			}
			offset = parsedOffset;
		}

		const response = await queryControllerLogs(ctx.client, {
			level: levels,
			component: components,
			epoch,
			jobId: url.searchParams.get("jobId") ?? undefined,
			runId: url.searchParams.get("runId") ?? undefined,
			pipelineRunId: url.searchParams.get("pipelineRunId") ?? undefined,
			q: url.searchParams.get("q") ?? undefined,
			limit,
			offset,
		});

		const includeFileTail = ["1", "true"].includes(
			(url.searchParams.get("includeFileTail") ?? "").toLowerCase(),
		);
		if (includeFileTail) {
			try {
				const paths = resolveControllerPaths({
					workspaceRoot: ctx.cwd ?? process.cwd(),
					dbUrl: ctx.dbUrl,
				});
				if (existsSync(paths.logFile)) {
					const lines = readFileSync(paths.logFile, "utf8").split("\n");
					if (lines[lines.length - 1] === "") lines.pop();
					response.logFileTail = lines.slice(-200);
				} else {
					response.logFileTail = [];
				}
			} catch {
				response.logFileTail = [];
			}
		}

		return c.json(response satisfies ControllerLogsResponse);
	});

	app.post("/api/controller/reconcile", async (c) => {
		const check = await withApiController(ctx, (ctl) => ctl.reconcileNow());
		if (!check) {
			throw new ApiError(
				409,
				"Unified controller is disabled on this read-only API instance",
			);
		}
		if (!check.healthState || !Array.isArray(check.alerts)) {
			try {
				const wd = await evaluateControllerWatchdog(ctx.client, {
					controllerRunning: true,
					maxConcurrentBatches: ctx.config?.batch?.maxConcurrentBatches,
					persist: false,
				});
				const enriched: ControllerReconcileCheckResult = {
					...check,
					ok: check.ok && wd.ok,
					healthState: check.healthState ?? wd.healthState,
					alerts: check.alerts ?? wd.alerts,
				};
				return c.json(enriched satisfies ControllerReconcileCheckResult);
			} catch {
				// Return raw check if optional tables are absent
			}
		}
		return c.json(check satisfies ControllerReconcileCheckResult);
	});

	app.get("/api/controller/jobs", async (c) => {
		const url = new URL(c.req.url);
		const activeOnly = ["1", "true"].includes(
			(url.searchParams.get("activeOnly") ?? "").toLowerCase(),
		);
		try {
			const jobs = await withPassiveApiController(ctx, (ctl) =>
				ctl.listJobs({ activeOnly }),
			);
			if (jobs) return c.json({ jobs });
		} catch {
			// Fall through to SQLite read
		}
		try {
			const tableCheck = await ctx.client.execute(
				"SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'orchestrator_jobs'",
			);
			if (tableCheck.rows.length === 0) return c.json({ jobs: [] });
			const jobs = await new JobStore(ctx.client).listJobs({ activeOnly });
			return c.json({ jobs });
		} catch {
			return c.json({ jobs: [] });
		}
	});

	app.post("/api/controller/jobs/:id/desired-state", async (c) => {
		const body = (await c.req.json().catch(() => null)) as Record<
			string,
			unknown
		> | null;
		if (!body || typeof body !== "object") {
			throw new ApiError(
				400,
				"desired-state requires a JSON body { desiredState }",
			);
		}
		const res = await setControllerJobDesiredStateViaApi(
			ctx,
			c.req.param("id"),
			body,
		);
		return c.json(res satisfies OrchestratorJobDesiredStateResult);
	});

	app.post("/api/controller/jobs/:id/retry", async (c) => {
		const job = await retryControllerJobViaApi(ctx, c.req.param("id"));
		return c.json(job satisfies OrchestratorJobSummary);
	});

	app.get("/api/pulse", async (c) => {
		const { snapshot, etag } = await readApiPulse(ctx);
		c.header("ETag", etag);
		c.header("Cache-Control", "no-cache");
		if (matchesIfNoneMatch(c.req.header("if-none-match"), etag)) {
			return c.body(null, 304);
		}
		return c.json(snapshot satisfies ApiPulseSnapshot);
	});

	app.get("/api/pipelines", async (c) => {
		const summaries = await pipelineSummariesOf(ctx);
		return c.json(summaries satisfies PipelineSummary[]);
	});

	app.get("/api/pipelines/:id", async (c) => {
		const detail = await pipelineDetailOf(ctx, c.req.param("id"));
		if (!detail) {
			throw new ApiError(404, `Pipeline "${c.req.param("id")}" not found`);
		}
		return c.json(detail satisfies PipelineDetail);
	});

	app.get("/api/pipelines/:id/batch-readiness", async (c) => {
		const report = await pipelineBatchReadinessOf(ctx, c.req.param("id"));
		if (!report) {
			throw new ApiError(404, `Pipeline "${c.req.param("id")}" not found`);
		}
		return c.json(report satisfies PipelineBatchReadinessReport);
	});

	app.get("/api/pipelines/:id/acceptance", async (c) => {
		const view = await pipelineAcceptanceOf(
			ctx,
			c.req.param("id"),
			new URL(c.req.url),
		);
		return c.json(view satisfies PipelineAcceptanceView);
	});

	app.post("/api/pipelines/:id/accept", async (c) => {
		const body = (await c.req.json().catch(() => null)) as Record<
			string,
			unknown
		> | null;
		if (!body || typeof body !== "object") {
			throw new ApiError(400, "pipeline accept requires a JSON body");
		}
		const record = await recordPipelineAcceptanceViaApi(
			ctx,
			c.req.param("id"),
			body,
		);
		return c.json(record, 201);
	});

	app.post("/api/pipelines/:id/run", async (c) => {
		const body = (await c.req.json().catch(() => null)) as Record<
			string,
			unknown
		> | null;
		if (!body || typeof body !== "object") {
			throw new ApiError(
				400,
				"pipeline launch requires a JSON body (PipelineLaunchRequest)",
			);
		}
		const launched = await launchPipelineViaApi(ctx, c.req.param("id"), body);
		return c.json(launched satisfies PipelineLaunchResult, 202);
	});

	app.get("/api/batches", async (c) => {
		const url = new URL(c.req.url);
		const pipelineRunId = url.searchParams.get("pipelineRunId") ?? undefined;
		const statusRaw = url.searchParams.get("status") ?? undefined;
		let status: BatchJobStatus | undefined;
		if (statusRaw !== undefined) {
			if (!isOneOf(BATCH_JOB_STATUSES, statusRaw)) {
				throw new ApiError(
					400,
					`Unknown batch job status "${statusRaw}" (domain: ${BATCH_JOB_STATUSES.join(", ")})`,
				);
			}
			status = statusRaw;
		}
		const activeOnly = ["1", "true"].includes(
			(url.searchParams.get("activeOnly") ?? "").toLowerCase(),
		);
		const jobs = await listBatchJobsOf(ctx.client, {
			pipelineRunId,
			status,
			activeOnly,
			batchConfig: ctx.config?.batch,
		});
		return c.json(jobs satisfies BatchJobSummary[]);
	});

	app.get("/api/batches/notifications", async (c) => {
		const summary = await batchNotificationsOf(ctx);
		return c.json(summary satisfies BatchNotificationsSummary);
	});

	app.post("/api/batches/sync", async (c) => {
		const body = (await c.req.json().catch(() => ({}))) as BatchSyncRequest;
		const res = await syncBatchesViaApi(ctx, body ?? {});
		return c.json(res satisfies BatchSyncResult);
	});

	app.post("/api/batches/:id/cancel", async (c) => {
		const body = (await c.req.json().catch(() => ({}))) as BatchCancelRequest;
		const res = await cancelBatchViaApi(ctx, c.req.param("id"), body ?? {});
		return c.json(res);
	});

	app.post("/api/batches/:id/retry", async (c) => {
		const body = await c.req.json().catch(() => ({}));
		const res = await retryBatchViaApi(ctx, c.req.param("id"), body ?? {});
		return c.json(res);
	});

	app.get("/api/pipeline-runs", async (c) => {
		const url = new URL(c.req.url);
		const pipelineId = url.searchParams.get("pipelineId") ?? undefined;
		const runs = await pipelineRunsOf(ctx, pipelineId);
		return c.json(runs satisfies PipelineRunListItem[]);
	});

	app.get("/api/pipeline-runs/:id", async (c) => {
		const detail = await pipelineRunDetailOf(ctx, c.req.param("id"));
		if (!detail) {
			throw new ApiError(404, `Pipeline run "${c.req.param("id")}" not found`);
		}
		return c.json(detail satisfies PipelineRunDetail);
	});

	app.get("/api/hitl/notifications", async (c) => {
		const summary = await hitlNotificationsOf(ctx);
		return c.json(summary satisfies HitlNotificationsSummary);
	});

	app.post("/api/pipeline-runs/:id/hitl/resume", async (c) => {
		const body = (await c.req.json().catch(() => ({}))) as HitlResumeRequest;
		const res = await resumePipelineHitlViaApi(ctx, c.req.param("id"), body);
		return c.json(res);
	});

	app.post("/api/pipeline-runs/:id/retry", async (c) => {
		const body = (await c.req.json().catch(() => ({}))) as PipelineRetryRequest;
		const res = await retryPipelineRunViaApi(ctx, c.req.param("id"), body);
		return c.json(res satisfies PipelineRetryResult);
	});

	app.post("/api/pipeline-runs/:id/batches/recover", async (c) => {
		const body = (await c.req
			.json()
			.catch(() => ({}))) as PipelineBatchRecoverRequest;
		const res = await recoverPipelineBatchesViaApi(
			ctx,
			c.req.param("id"),
			body ?? {},
		);
		return c.json(res satisfies PipelineBatchRecoverResult);
	});

	app.post("/api/pipeline-runs/:id/pause", async (c) => {
		const res = await pausePipelineRunViaApi(ctx, c.req.param("id"));
		return c.json(res);
	});

	app.post("/api/pipeline-runs/:id/resume", async (c) => {
		const res = await resumePausedPipelineRunViaApi(ctx, c.req.param("id"));
		return c.json(res);
	});

	app.post("/api/pipeline-runs/:id/stop", async (c) => {
		const body = (await c.req.json().catch(() => ({}))) as PipelineStopRequest;
		const res = await stopPipelineRunViaApi(ctx, c.req.param("id"), body ?? {});
		return c.json(res satisfies PipelineStopResult);
	});

	app.post("/api/pipeline-runs/:id/evaluate/recompute", async (c) => {
		const res = await recomputeEvaluationForPipelineRunViaApi(
			ctx,
			c.req.param("id"),
		);
		return c.json(res satisfies EvaluationRecomputeResult);
	});

	app.get("/api/pipeline-runs/:id/export", async (c) => {
		const url = new URL(c.req.url);
		const includeMedia = ["1", "true"].includes(
			(url.searchParams.get("includeMedia") ?? "").toLowerCase(),
		);
		const compact = ["1", "true"].includes(
			(url.searchParams.get("compact") ?? "").toLowerCase(),
		);
		const itemsRaw = url.searchParams.get("items");
		const itemKeys = itemsRaw
			? itemsRaw
					.split(",")
					.map((s) => s.trim())
					.filter(Boolean)
			: undefined;
		return streamPipelineRunExportViaApi(ctx, c.req.param("id"), {
			includeMedia,
			itemKeys,
			compact,
		});
	});

	app.post("/api/runs/:id/hitl/resume", async (c) => {
		const body = (await c.req.json().catch(() => ({}))) as HitlResumeRequest;
		const res = await resumeSingleRunHitlViaApi(ctx, c.req.param("id"), body);
		return c.json(res);
	});

	app.get("/api/overview", async (c) => {
		const url = new URL(c.req.url);
		const page = intParam(url.searchParams.get("page") ?? undefined, 1, "page");
		const perPage = intParam(
			url.searchParams.get("perPage") ?? undefined,
			10,
			"perPage",
		);
		const datasetsLimit = intParam(
			url.searchParams.get("datasetsLimit") ?? undefined,
			5,
			"datasetsLimit",
		);
		const defs = runnableDefinitionsOf(ctx);
		const fullIndex = await loadRunIndex(ctx.client, defs);
		const probeIndex = fullIndex.filter((r) => !r.pipelineRunId);
		const probes = await probeSummariesOf(ctx, probeIndex);
		const filters = runFilters(url);
		const runs = filterRuns(ctx, fullIndex, filters);
		const datasets = await datasetCatalog(ctx.client);
		const overview: OverviewData = {
			attention: {
				regressions: probes.filter((probe) => probe.regression).length,
				staleReports: probes.filter((probe) => probe.stale).length,
				errorProbes: probes.filter(
					(probe) => probe.latestRun?.status === "error",
				).length,
			},
			probes,
			runs: paginate(runs.map(toRunSummary), page, perPage),
			datasets: {
				items: datasets.slice(0, datasetsLimit),
				total: datasets.length,
			},
		};
		return c.json(overview);
	});

	app.get("/api/probes/:id", async (c) => {
		const defs = runnableDefinitionsOf(ctx);
		const fullIndex = await loadRunIndex(ctx.client, defs);
		const index = fullIndex.filter((r) => r.pipelineRunId === null);
		const detail = await probeDetailOf(ctx, c.req.param("id"), index);
		if (!detail)
			throw new ApiError(404, `Probe "${c.req.param("id")}" not found`);
		return c.json(detail satisfies ProbeDetail);
	});

	app.get("/api/probes/:id/runs", async (c) => {
		const url = new URL(c.req.url);
		const page = intParam(url.searchParams.get("page") ?? undefined, 1, "page");
		const perPage = intParam(
			url.searchParams.get("perPage") ?? undefined,
			10,
			"perPage",
		);
		const probeId = c.req.param("id");
		const defs = runnableDefinitionsOf(ctx);
		const fullIndex = await loadRunIndex(ctx.client, defs);
		const probeRuns = fullIndex.filter(
			(run) => run.probeId === probeId && run.pipelineRunId === null,
		);
		if (probeRuns.length === 0 && !ctx.probes.has(probeId)) {
			throw new ApiError(404, `Probe "${probeId}" not found`);
		}
		const filtered = filterRuns(ctx, probeRuns, runFilters(url));
		const result: Paginated<RunSummary> = paginate(
			filtered.map(toRunSummary),
			page,
			perPage,
		);
		return c.json(result);
	});

	app.get("/api/probes/:id/definition", async (c) => {
		const definition = await probeDefinitionOf(ctx, c.req.param("id"));
		if (!definition) {
			throw new ApiError(404, `Probe "${c.req.param("id")}" not found`);
		}
		return c.json(definition satisfies ProbeDefinition);
	});

	app.get("/api/probes/:id/versions", async (c) => {
		const versions = await probeVersionsOf(ctx.client, c.req.param("id"));
		if (versions.length === 0) {
			throw new ApiError(
				404,
				`No definitions for probe "${c.req.param("id")}"`,
			);
		}
		return c.json(versions satisfies ProbeVersion[]);
	});

	app.get("/api/probes/:id/versions/:hash/diff", async (c) => {
		const probeId = c.req.param("id");
		const hash = c.req.param("hash");
		const diff = await versionDiffOf(ctx, probeId, hash);
		if (!diff) {
			throw new ApiError(
				404,
				`No definition snapshot for probe "${probeId}" hash "${hash}"`,
			);
		}
		return c.json(diff);
	});

	app.get("/api/probes/:id/golden", async (c) => {
		const binding = await goldenBindingOf(ctx, c.req.param("id"));
		return c.json(binding satisfies GoldenBinding);
	});

	app.get("/api/probes/:id/golden-set", async (c) => {
		const set = await goldenSetOf(ctx, c.req.param("id"));
		if (!set) {
			throw new ApiError(404, `Probe "${c.req.param("id")}" not found`);
		}
		return c.json(set);
	});

	// Owner acceptance entity (Phase C, §8.5): gate state read + the API's
	// only write path (short-lived write connection inside the handler).
	app.get("/api/probes/:id/acceptance", async (c) => {
		const view = await acceptanceOf(ctx, c.req.param("id"), new URL(c.req.url));
		return c.json(view);
	});

	app.post("/api/probes/:id/accept", async (c) => {
		const body = (await c.req.json().catch(() => null)) as Record<
			string,
			unknown
		> | null;
		if (!body || typeof body !== "object") {
			throw new ApiError(400, "accept requires a JSON body");
		}
		const record = await recordAcceptanceViaApi(ctx, c.req.param("id"), {
			dataset: typeof body.dataset === "string" ? body.dataset : undefined,
			smokeRunId:
				typeof body.smokeRunId === "string" ? body.smokeRunId : undefined,
			probeHash:
				typeof body.probeHash === "string" ? body.probeHash : undefined,
			reviewer: body.reviewer,
			rationale: body.rationale,
		});
		return c.json(record, 201);
	});

	// Launch JSON contracts (gap #14, §8.5): validation 400s; smoke + owner
	// acceptance gates return 403 + disabledReason BEFORE any spawn. The API
	// never writes acceptance and never bypasses the owner-acceptance rule.
	app.post("/api/probes/:id/run", async (c) => {
		const body = (await c.req.json().catch(() => null)) as Record<
			string,
			unknown
		> | null;
		if (!body || typeof body !== "object") {
			throw new ApiError(
				400,
				"run launch requires a JSON body (RunConfigOptions)",
			);
		}
		const result = await launchRunViaApi(ctx, c.req.param("id"), body);
		return c.json(result, 202);
	});

	app.post("/api/probes/:id/stabilize", async (c) => {
		const body = (await c.req.json().catch(() => null)) as Record<
			string,
			unknown
		> | null;
		if (!body || typeof body !== "object") {
			throw new ApiError(
				400,
				"stabilize launch requires a JSON body (MatrixConfigOptions)",
			);
		}
		const result = await launchStabilizeViaApi(ctx, c.req.param("id"), body);
		return c.json(result, 202);
	});

	app.post("/api/probes/:id/evaluate/recompute", async (c) => {
		const res = await recomputeEvaluationForProbeViaApi(ctx, c.req.param("id"));
		return c.json(res satisfies EvaluationRecomputeResult);
	});

	// Recompute action (gap #13, R49): real persisted-report recompute through
	// the CLI derive paths — no new runs; embedder gated; one per scope (409).
	// The heavy derive runs through the executor (worker_threads in the live
	// server, owner @96) so the API event loop stays free during the compute.
	app.post("/api/recompute", async (c) => {
		const body = (await c.req.json().catch(() => null)) as Record<
			string,
			unknown
		> | null;
		if (!body || typeof body !== "object") {
			throw new ApiError(
				400,
				"recompute requires a JSON body {reportKind, id}",
			);
		}
		const result = await recomputeReportViaApi(
			ctx,
			body.reportKind,
			body.id,
			recomputeExecutor,
		);
		return c.json(result);
	});

	app.post("/api/matrix/:id/recompute", async (c) => {
		const result = await recomputeReportViaApi(
			ctx,
			"matrix",
			c.req.param("id"),
			recomputeExecutor,
		);
		return c.json(result);
	});

	app.post("/api/runs/:id/golden/recompute", async (c) => {
		const result = await recomputeReportViaApi(
			ctx,
			"run_golden",
			c.req.param("id"),
			recomputeExecutor,
		);
		return c.json(result);
	});

	app.get("/api/runs/:id", async (c) => {
		const header = await resolveRunHeaderOrThrow(ctx.client, c.req.param("id"));
		const record = await loadSingleRunRecord(
			ctx.client,
			header.id,
			runnableDefinitionsOf(ctx),
		);
		if (!record)
			throw new ApiError(404, `Run "${c.req.param("id")}" not found`);
		const detail = await runDetailOf(ctx, record);
		return c.json(detail satisfies RunDetail);
	});

	// Lazy large-body endpoints (perf, owner @583): RunDetail carries {__blob}
	// markers; the full step IO / attempt bodies / result / input load here on
	// demand. Reads never launch runs, never call the embedder, and resolve the
	// run header directly by primary key / prefix without scanning loadRunIndex.
	app.get("/api/runs/:id/steps/:stepId/io", async (c) => {
		const header = await resolveRunHeaderOrThrow(ctx.client, c.req.param("id"));
		const url = new URL(c.req.url);
		const body = await stepIoOf(
			ctx,
			toRunRecordHeaderShell(header),
			c.req.param("stepId"),
			url.searchParams.get("row") ?? undefined,
		);
		return c.json(body);
	});

	app.get("/api/runs/:id/attempts/:attemptId/io", async (c) => {
		const header = await resolveRunHeaderOrThrow(ctx.client, c.req.param("id"));
		const body = await attemptIoOf(
			ctx,
			toRunRecordHeaderShell(header),
			c.req.param("attemptId"),
		);
		return c.json(body);
	});

	app.get("/api/runs/:id/result", async (c) => {
		const header = await resolveRunHeaderOrThrow(ctx.client, c.req.param("id"));
		return c.json(await runResultOf(ctx, toRunRecordHeaderShell(header)));
	});

	app.get("/api/runs/:id/input", async (c) => {
		const header = await resolveRunHeaderOrThrow(ctx.client, c.req.param("id"));
		return c.json(await runInputOf(ctx, toRunRecordHeaderShell(header)));
	});

	app.get("/api/runs/:id/golden", async (c) => {
		const header = await resolveRunHeaderOrThrow(ctx.client, c.req.param("id"));
		const view = await readRunGoldenView(
			ctx,
			header.id,
			header.probeId,
			header.status,
		);
		if (view.kind === "not_computed") {
			throw new ApiError(
				404,
				`run_golden report not computed for ${header.id}`,
				{
					state: "not_computed",
				},
			);
		}
		if (view.kind === "unavailable") {
			throw new ApiError(404, view.message, {
				state: "unavailable",
				status: view.status,
			});
		}
		return c.json(view.report satisfies RunGoldenReport);
	});

	app.get("/api/matrix/:id", async (c) => {
		// Reconcile settle before assembly: a dead-owner rep reads as aborted
		// (honest headline), never as a phantom running row.
		await settleOrphanedRuns({
			client: ctx.client,
			dbUrl: ctx.dbUrl,
			cwd: ctx.cwd,
		});
		const index = await loadRunIndex(ctx.client, ctx.probes);
		const report = await stabilityReportOf(ctx, c.req.param("id"), index);
		if (!report)
			throw new ApiError(404, `Matrix "${c.req.param("id")}" not found`);
		return c.json(report satisfies StabilityReport);
	});

	app.get("/api/compare", async (c) => {
		const url = new URL(c.req.url);
		const a = url.searchParams.get("a");
		const b = url.searchParams.get("b");
		if (!a || !b)
			throw new ApiError(400, "compare requires ?a=<run-id>&b=<run-id>");
		const index = await loadRunIndex(ctx.client, runnableDefinitionsOf(ctx));
		const result = await compareOf(ctx, a, b, index);
		if (!result) throw new ApiError(404, `Run "${a}" or "${b}" not found`);
		return c.json(result satisfies CompareResult);
	});

	// Ownership/alive evidence for in-progress runs (gap #15) — the honest
	// data behind a disabled «Stop all». The reconcile settle runs FIRST:
	// provably dead-owner runs become aborted («process died») instead of
	// staying running forever; live-owner runs are never touched.
	app.get("/api/control/runs", async (c) => {
		await settleOrphanedRuns({
			client: ctx.client,
			dbUrl: ctx.dbUrl,
			cwd: ctx.cwd,
		});
		const statuses = await runControlStatuses(ctx, ctx.cwd);
		return c.json(statuses);
	});

	app.post("/api/runs/:id/evaluate/recompute", async (c) => {
		const res = await recomputeEvaluationForRunViaApi(ctx, c.req.param("id"));
		return c.json(res satisfies EvaluationRecomputeResult);
	});

	app.post("/api/runs/:id/notes", async (c) => {
		const body = (await c.req.json().catch(() => null)) as Record<
			string,
			unknown
		> | null;
		if (!body || typeof body !== "object") {
			throw new ApiError(400, "run note requires a JSON body { text }");
		}
		const note = await addRunNoteViaApi(ctx, c.req.param("id"), body);
		return c.json(note, 201);
	});

	// Run-control actions (gap #15): ownership/alive checked server-side; an
	// external/orphaned run is refused with an honest disabledReason (409).
	const RUN_ACTIONS: readonly RunAction[] = [
		"stop",
		"resume",
		"replay",
		"pause",
		"unpause",
	];
	app.post("/api/runs/:id/:action", async (c) => {
		const action = c.req.param("action");
		if (!RUN_ACTIONS.includes(action as RunAction)) {
			throw new ApiError(
				404,
				`Unknown run action "${action}" (domain: ${RUN_ACTIONS.join(", ")})`,
			);
		}
		const body = (await c.req.json().catch(() => ({}))) as Record<
			string,
			unknown
		>;
		const result = await runActionViaApi(
			ctx,
			c.req.param("id"),
			action as RunAction,
			body ?? {},
		);
		return c.json(result);
	});

	// Golden-set approve (gap #17): journal set draft→approved (append-only).
	app.post("/api/golden-sets/:id/approve", async (c) => {
		const result = await approveGoldenSetViaApi(ctx, c.req.param("id"));
		return c.json(result);
	});

	app.get("/api/datasets", async (c) => {
		const url = new URL(c.req.url);
		const page = intParam(url.searchParams.get("page") ?? undefined, 1, "page");
		const perPage = intParam(
			url.searchParams.get("perPage") ?? undefined,
			10,
			"perPage",
		);
		const catalog = await datasetCatalog(ctx.client);
		const filtered = filterDatasets(catalog, {
			q: url.searchParams.get("q") ?? undefined,
			type: url.searchParams.get("type") ?? undefined,
		});
		const result: Paginated<DatasetSummary> = paginate(filtered, page, perPage);
		return c.json(result);
	});

	app.get("/api/datasets/*", async (c) => {
		const ref = decodeURIComponent(c.req.path.slice("/api/datasets/".length));
		if (!ref) throw new ApiError(400, "dataset ref is required");
		const detail = await datasetDetailOf(ctx.client, ref);
		if (!detail) throw new ApiError(404, `Dataset "${ref}" not found`);
		return c.json(detail satisfies DatasetDetail);
	});

	mountMediaRoutes(app, ctx);

	return app;
}
