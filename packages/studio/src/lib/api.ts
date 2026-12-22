import {
	type BatchJobStatus,
	type OrchestratorDesiredState,
	RUN_STATUSES,
	type ReportKind,
	type RunKind,
	type RunStatus,
	isOneOf,
} from "@aqven/db/enums";
import {
	type AcceptPipelineSmokeInput,
	type AcceptSmokeInput,
	type AcceptanceRecordView,
	type AcceptanceView,
	type ApiPulseSnapshot,
	type BatchCancelRequest,
	type BatchJobSummary,
	type BatchNotificationsSummary,
	type BatchRetryRequest,
	type BatchRetryResult,
	type BatchSyncRequest,
	type BatchSyncResult,
	type CompareResult,
	type ControllerAlertAction,
	type ControllerAlertActionKind,
	type ControllerAlertItem,
	type ControllerLifecycleAction,
	type ControllerLifecycleResult,
	type ControllerLogsQuery,
	type ControllerLogsResponse,
	type ControllerReconcileCheckResult,
	type ControllerStatusView,
	type DatasetDetail,
	type DatasetSummary,
	type EvaluationRecomputeResult,
	type GoldenBinding,
	type GoldenSetData,
	type HitlNotificationsSummary,
	type HitlResumeRequest,
	type HitlResumeResult,
	type LaunchResult,
	type MatrixConfigOptions,
	type OrchestratorJobDesiredStateResult,
	type OrchestratorJobSummary,
	type OverviewData,
	type Paginated,
	type PipelineAcceptanceRecordView,
	type PipelineAcceptanceView,
	type PipelineBatchReadinessReport,
	type PipelineBatchRecoverRequest,
	type PipelineBatchRecoverResult,
	type PipelineDetail,
	type PipelineLaunchRequest,
	type PipelineLaunchResult,
	type PipelineRetryRequest,
	type PipelineRetryResult,
	type PipelineRunDetail,
	type PipelineStopRequest,
	type PipelineStopResult,
	type PipelineSummary,
	type ProbeDetail,
	type ProbeVersion,
	type RunActionName,
	type RunConfigOptions,
	type RunControlStatus,
	type RunDetail,
	type RunSummary,
	type StabilityReport,
	StudioApiError,
	StudioError,
	StudioMountError,
	StudioStreamError,
	StudioValidationError,
	type VersionDiff,
} from "@aqven/shared";

export {
	StudioApiError,
	StudioError,
	StudioMountError,
	StudioStreamError,
	StudioValidationError,
};
/**
 * Live Studio API client + reactive polling hooks.
 *
 * Production screens import hooks from `@/lib/api` and contract types from
 * `@aqven/shared`. Mock fixtures (`../mocks/mock-api`) are gated behind
 * `if (import.meta.env.DEV)` (selected via `VITE_STUDIO_MOCKS=1` or dev
 * fallback when `/api/health` is unreachable), so Rollup dead-code-eliminates
 * `mock-api`, `fixtures.ts`, `real-data.json`, and `real-blobs.json` completely
 * from production builds (`aqven studio` always runs in `"live"` mode).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
	LiveQueryRegistry,
	type LiveSnapshot,
	type SharedLivePoller,
	compareLive,
	datasetLive,
	initialSnapshot,
	matrixLive,
	overviewLive,
	probeLive,
	runDetailLive,
	runSummariesLive,
} from "./live";
import { isActiveBatchStatus, statusMeta } from "./tones";

/* ---------- scenario unions (dev ?scenario= state variants) ---------- */

export type ProbeScenario =
	| "done-fresh"
	| "done-stale"
	| "running"
	| "error"
	| "not_computed"
	| "no-reference"
	| "no-runs"
	| "validation";

export type RunScenario =
	| "done-fresh"
	| "done-stale"
	| "running"
	| "evaluating"
	| "error"
	| "aborted"
	| "not_computed"
	| "no-reference"
	| "no-data";

export type MatrixScenario =
	| "done-fresh"
	| "done-stale"
	| "running"
	| "queued"
	| "error"
	| "not_computed"
	| "no-runs"
	| "no-data"
	| "no-golden"
	| "no-golden-fields"
	| "parallel-reps"
	| "wide-20";

export type GoldenScenario =
	| "file-approved"
	| "file-draft"
	| "no-binding"
	| "file-absent"
	| "file-empty"
	| "set-approved"
	| "set-draft";

export type DatasetScenario = "present" | "run-result" | "absent" | "no-runs";

export type CompareScenario = "comparable" | "guard";

/* ---------- query contracts ---------- */

export type RunQuery = {
	page?: number;
	perPage?: number;
	status?: RunStatus[];
	kind?: RunKind;
	q?: string;
	regressionsOnly?: boolean;
};

export type DatasetQuery = {
	page?: number;
	perPage?: number;
	q?: string;
	type?: DatasetSummary["type"];
};

export type OverviewQuery = { page?: number; perPage?: number };

/** StudioApi — contract implemented by the runtime JSON endpoints and mock fallback. */
export interface StudioApi {
	getPulse(signal?: AbortSignal): Promise<ApiPulseSnapshot>;
	getOverview(query?: OverviewQuery): Promise<OverviewData>;
	getProbe(id: string, scenario?: ProbeScenario): Promise<ProbeDetail | null>;
	listProbeRuns(
		probeId: string,
		query?: RunQuery,
	): Promise<Paginated<RunSummary>>;
	getProbeVersions(probeId: string): Promise<ProbeVersion[]>;
	getVersionDiff(probeId: string, hash: string): Promise<VersionDiff | null>;
	getRun(id: string, scenario?: RunScenario): Promise<RunDetail | null>;
	getCompare(
		a: string,
		b: string,
		scenario?: CompareScenario,
	): Promise<CompareResult | null>;
	getMatrix(
		id: string,
		scenario?: MatrixScenario,
	): Promise<StabilityReport | null>;
	getGoldenBinding(
		probeId: string,
		scenario?: GoldenScenario,
	): Promise<GoldenBinding>;
	getGoldenSet(probeId: string): Promise<GoldenSetData>;
	listDatasets(query?: DatasetQuery): Promise<Paginated<DatasetSummary>>;
	getDataset(
		ref: string,
		scenario?: DatasetScenario,
	): Promise<DatasetDetail | null>;
	getRunConfig(probeId: string, kind: RunKind): Promise<RunConfigOptions>;
	getMatrixConfig(probeId: string): Promise<MatrixConfigOptions>;
	recompute(
		reportKind: ReportKind,
		id: string,
	): Promise<{ computedAt: string }>;
	getAcceptance(
		probeId: string,
		query: { dataset: string; probeHash?: string },
	): Promise<AcceptanceView>;
	acceptSmoke(
		probeId: string,
		input: AcceptSmokeInput,
	): Promise<AcceptanceRecordView>;
	getRunControl(): Promise<RunControlStatus[]>;
	launchRun(probeId: string, config: RunConfigOptions): Promise<LaunchResult>;
	launchMatrix(
		probeId: string,
		config: MatrixConfigOptions,
	): Promise<LaunchResult>;
	runAction(
		runId: string,
		action: RunActionName,
		body?: { restart?: boolean; stepId?: string },
	): Promise<{ runId: string; action: string }>;
	listPipelines(): Promise<PipelineSummary[]>;
	getPipeline(id: string): Promise<PipelineDetail | null>;
	getPipelineRun(id: string): Promise<PipelineRunDetail | null>;
	getHitlNotifications(): Promise<HitlNotificationsSummary>;
	resumePipelineHitl(
		pipelineRunId: string,
		body: HitlResumeRequest,
	): Promise<HitlResumeResult>;
	resumeRunHitl(
		runId: string,
		body: HitlResumeRequest,
	): Promise<HitlResumeResult>;
	retryPipelineRun?(
		pipelineRunId: string,
		body?: PipelineRetryRequest,
	): Promise<PipelineRetryResult>;
	listBatches?(query?: {
		pipelineRunId?: string;
		status?: BatchJobStatus;
		activeOnly?: boolean;
	}): Promise<BatchJobSummary[]>;
	getBatchNotifications?(): Promise<BatchNotificationsSummary>;
	getPipelineBatchReadiness?(
		pipelineId: string,
	): Promise<PipelineBatchReadinessReport | null>;
	syncBatches?(body?: BatchSyncRequest): Promise<BatchSyncResult>;
	cancelBatch?(
		batchJobId: string,
		body?: BatchCancelRequest,
	): Promise<{
		batchJobId: string;
		status: BatchJobStatus;
		batch: BatchJobSummary | null;
		fallbackToSync?: boolean;
		jobId?: string | null;
	}>;
	retryBatch?(
		batchJobId: string,
		body?: BatchRetryRequest,
	): Promise<BatchRetryResult>;
	getControllerStatus?(): Promise<ControllerStatusView>;
	listControllerJobs?(query?: {
		activeOnly?: boolean;
	}): Promise<OrchestratorJobSummary[]>;
	getControllerLogs?(
		query?: ControllerLogsQuery & { includeFileTail?: boolean },
	): Promise<ControllerLogsResponse>;
	reconcileController?(): Promise<ControllerReconcileCheckResult>;
	controllerLifecycle?(
		action: ControllerLifecycleAction,
	): Promise<ControllerLifecycleResult>;
	setControllerJobDesiredState?(
		jobId: string,
		desiredState: OrchestratorDesiredState,
	): Promise<OrchestratorJobDesiredStateResult>;
	retryControllerJob(jobId: string): Promise<OrchestratorJobSummary>;
	pausePipelineRun(
		pipelineRunId: string,
	): Promise<OrchestratorJobDesiredStateResult>;
	resumePausedPipelineRun(
		pipelineRunId: string,
	): Promise<OrchestratorJobDesiredStateResult>;
	recoverPipelineBatches(
		pipelineRunId: string,
		body?: PipelineBatchRecoverRequest,
	): Promise<PipelineBatchRecoverResult>;
	getPipelineAcceptance?(
		pipelineId: string,
		query: { dataset: string; pipelineHash?: string },
	): Promise<PipelineAcceptanceView>;
	acceptPipelineSmoke?(
		pipelineId: string,
		input: AcceptPipelineSmokeInput,
	): Promise<PipelineAcceptanceRecordView>;
	launchPipeline?(
		pipelineId: string,
		body: PipelineLaunchRequest,
	): Promise<PipelineLaunchResult>;
	stopPipelineRun?(
		pipelineRunId: string,
		body?: PipelineStopRequest,
	): Promise<PipelineStopResult>;
	recomputeEvaluation?(
		scope: "run" | "probe" | "pipeline_run",
		id: string,
	): Promise<EvaluationRecomputeResult>;
	addRunNote?(
		runId: string,
		text: string,
	): Promise<{
		noteId: string;
		runId: string;
		kind: "human";
		text: string;
		createdAt: string;
	}>;
	approveGoldenSet?(
		goldenId: string,
	): Promise<{ goldenId: string; status: string }>;
}

/* ---------- HTTP adapter ---------- */

export const API_BASE: string = import.meta.env?.VITE_API_BASE ?? "";

type QueryParams = Record<string, string | number | boolean | undefined>;

function apiOrigin(): string {
	return typeof window !== "undefined"
		? window.location.origin
		: "http://localhost";
}

export function pipelineRunExportUrl(
	pipelineRunId: string,
	options?: {
		includeMedia?: boolean;
		items?: readonly string[];
		compact?: boolean;
	},
): string {
	return apiUrl(
		`/api/pipeline-runs/${encodeURIComponent(pipelineRunId)}/export`,
		{
			includeMedia: options?.includeMedia ? "1" : undefined,
			compact: options?.compact ? "1" : undefined,
			items:
				options?.items && options.items.length > 0
					? options.items.join(",")
					: undefined,
		},
	);
}

function apiUrl(path: string, params?: QueryParams): string {
	const url = new URL(`${API_BASE}${path}`, apiOrigin());
	for (const [key, value] of Object.entries(params ?? {})) {
		if (value !== undefined && value !== "")
			url.searchParams.set(key, String(value));
	}
	return url.toString();
}

function toStudioError(err: unknown, endpoint?: string): Error {
	if (err instanceof Error) return err;
	return new StudioApiError(500, String(err), {
		...(endpoint ? { endpoint } : {}),
		cause: err,
	});
}

async function apiError(
	response: Response,
	path: string,
): Promise<StudioApiError> {
	const body = (await response.json().catch(() => null)) as {
		error?: string;
	} | null;
	return new StudioApiError(
		response.status,
		`API ${response.status} ${path}: ${body?.error ?? response.statusText}`,
		{ endpoint: path },
	);
}

const API_GET_TIMEOUT_MS = 15_000;
const API_PULSE_TIMEOUT_MS = 8_000;
const API_HEALTH_PROBE_TIMEOUT_MS = 5_000;

async function fetchWithTimeout(
	input: string,
	init: RequestInit,
	timeoutMs: number,
	externalSignal?: AbortSignal,
): Promise<Response> {
	const controller = new AbortController();
	let onExternalAbort: (() => void) | undefined;
	if (externalSignal) {
		if (externalSignal.aborted) {
			controller.abort();
		} else {
			onExternalAbort = () => controller.abort();
			externalSignal.addEventListener("abort", onExternalAbort, { once: true });
		}
	}
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		return await fetch(input, {
			...init,
			signal: controller.signal,
		});
	} finally {
		clearTimeout(timer);
		if (externalSignal && onExternalAbort) {
			externalSignal.removeEventListener("abort", onExternalAbort);
		}
	}
}

async function apiGet<T>(path: string, params?: QueryParams): Promise<T> {
	const response = await fetchWithTimeout(
		apiUrl(path, params),
		{ headers: { Accept: "application/json" } },
		API_GET_TIMEOUT_MS,
	);
	if (!response.ok) throw await apiError(response, path);
	return (await response.json()) as T;
}

async function apiGetNullable<T>(
	path: string,
	params?: QueryParams,
): Promise<T | null> {
	const response = await fetchWithTimeout(
		apiUrl(path, params),
		{ headers: { Accept: "application/json" } },
		API_GET_TIMEOUT_MS,
	);
	if (response.status === 404) return null;
	if (!response.ok) throw await apiError(response, path);
	return (await response.json()) as T;
}

async function apiPost<T>(path: string, body: unknown): Promise<T> {
	const response = await fetch(apiUrl(path), {
		method: "POST",
		headers: { Accept: "application/json", "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	if (!response.ok) throw await apiError(response, path);
	return (await response.json()) as T;
}

let cachedPulseEtag: string | null = null;
let cachedPulseSnapshot: ApiPulseSnapshot | null = null;

export function resetPulseCacheForTests(): void {
	cachedPulseEtag = null;
	cachedPulseSnapshot = null;
}

async function apiGetPulse(signal?: AbortSignal): Promise<ApiPulseSnapshot> {
	const headers: Record<string, string> = { Accept: "application/json" };
	if (cachedPulseEtag && cachedPulseSnapshot) {
		headers["If-None-Match"] = cachedPulseEtag;
	}
	const response = await fetchWithTimeout(
		apiUrl("/api/pulse"),
		{
			headers,
			cache: "no-store",
		},
		API_PULSE_TIMEOUT_MS,
		signal,
	);
	if (response.status === 304 && cachedPulseSnapshot) {
		return cachedPulseSnapshot;
	}
	if (!response.ok) throw await apiError(response, "/api/pulse");
	const snapshot = (await response.json()) as ApiPulseSnapshot;
	const etag = response.headers.get("ETag") ?? response.headers.get("etag");
	cachedPulseEtag = etag;
	cachedPulseSnapshot = snapshot;
	return snapshot;
}

async function liveAcceptanceFor(probeId: string): Promise<{
	datasetRef: string;
	probeHash: string;
	view: AcceptanceView;
}> {
	const probePath = `/api/probes/${encodeURIComponent(probeId)}`;
	const probe = await apiGetNullable<ProbeDetail>(probePath);
	if (!probe) {
		throw new StudioApiError(404, `API 404: probe "${probeId}" not found`, {
			endpoint: probePath,
		});
	}
	const view = await apiGet<AcceptanceView>(
		`/api/probes/${encodeURIComponent(probeId)}/acceptance`,
		{ dataset: probe.dataset.ref, probeHash: probe.hash },
	);
	return { datasetRef: probe.dataset.ref, probeHash: probe.hash, view };
}

function smokeGateOf(view: AcceptanceView): RunConfigOptions["smokeGate"] {
	const smoke = view.latestSmoke;
	if (smoke == null || !isOneOf(RUN_STATUSES, smoke.status)) {
		return { satisfied: false };
	}
	return {
		satisfied: smoke.status === "done",
		latestSmoke: {
			status: smoke.status,
			probeHash: view.probeHash,
			at: smoke.startedAt,
		},
	};
}

export const httpApi: StudioApi = {
	getPulse: (signal) => apiGetPulse(signal),
	getOverview: (query) =>
		apiGet<OverviewData>("/api/overview", {
			page: query?.page,
			perPage: query?.perPage,
		}),
	getProbe: (id, _scenario) =>
		apiGetNullable<ProbeDetail>(`/api/probes/${encodeURIComponent(id)}`),
	listProbeRuns: (probeId, query) =>
		apiGet<Paginated<RunSummary>>(
			`/api/probes/${encodeURIComponent(probeId)}/runs`,
			{
				page: query?.page,
				perPage: query?.perPage,
				status: query?.status?.join(","),
				kind: query?.kind,
				q: query?.q,
				regressionsOnly: query?.regressionsOnly ? "true" : undefined,
			},
		),
	getProbeVersions: (probeId) =>
		apiGet<ProbeVersion[]>(
			`/api/probes/${encodeURIComponent(probeId)}/versions`,
		),
	getVersionDiff: (probeId, hash) =>
		apiGetNullable<VersionDiff>(
			`/api/probes/${encodeURIComponent(probeId)}/versions/${encodeURIComponent(hash)}/diff`,
		),
	getRun: (id, _scenario) =>
		apiGetNullable<RunDetail>(`/api/runs/${encodeURIComponent(id)}`),
	getCompare: (a, b, _scenario) =>
		apiGetNullable<CompareResult>("/api/compare", { a, b }),
	getMatrix: (id, _scenario) =>
		apiGetNullable<StabilityReport>(`/api/matrix/${encodeURIComponent(id)}`),
	getGoldenBinding: (probeId, _scenario) =>
		apiGet<GoldenBinding>(`/api/probes/${encodeURIComponent(probeId)}/golden`),
	getGoldenSet: (probeId) =>
		apiGet<GoldenSetData>(
			`/api/probes/${encodeURIComponent(probeId)}/golden-set`,
		),
	listDatasets: (query) =>
		apiGet<Paginated<DatasetSummary>>("/api/datasets", {
			page: query?.page,
			perPage: query?.perPage,
			q: query?.q,
			type: query?.type,
		}),
	getDataset: (ref, _scenario) =>
		apiGetNullable<DatasetDetail>(`/api/datasets/${encodeURIComponent(ref)}`),
	async getRunConfig(probeId, kind) {
		const { datasetRef, view } = await liveAcceptanceFor(probeId);
		return {
			datasetRef,
			kind,
			smokeLimit: kind === "smoke" ? 10 : undefined,
			concurrency: "max",
			retry: "standard",
			force: false,
			smokeGate: smokeGateOf(view),
			ownerAcceptance: { accepted: view.accepted, record: view.record },
		};
	},
	async getMatrixConfig(probeId) {
		const { datasetRef, view } = await liveAcceptanceFor(probeId);
		const now = new Date().toISOString();
		return {
			datasetRef,
			repeats: 10,
			concurrency: "max",
			retry: "standard",
			matrixIdPreview: `stab-${probeId}-${now.slice(0, 10)}${now.slice(11, 16).replace(":", "")}`,
			ownerAcceptance: { accepted: view.accepted, record: view.record },
		};
	},
	async recompute(reportKind, id) {
		const result = await apiPost<{ computedAt: string }>("/api/recompute", {
			reportKind,
			id,
		});
		return { computedAt: result.computedAt };
	},
	getAcceptance: (probeId, query) =>
		apiGet<AcceptanceView>(
			`/api/probes/${encodeURIComponent(probeId)}/acceptance`,
			{ dataset: query.dataset, probeHash: query.probeHash },
		),
	acceptSmoke: (probeId, input) =>
		apiPost<AcceptanceRecordView>(
			`/api/probes/${encodeURIComponent(probeId)}/accept`,
			input,
		),
	getRunControl: () => apiGet<RunControlStatus[]>("/api/control/runs"),
	launchRun: (probeId, config) =>
		apiPost<LaunchResult>(
			`/api/probes/${encodeURIComponent(probeId)}/run`,
			config,
		),
	launchMatrix: (probeId, config) =>
		apiPost<LaunchResult>(
			`/api/probes/${encodeURIComponent(probeId)}/stabilize`,
			config,
		),
	runAction: (runId, action, body) =>
		apiPost<{ runId: string; action: string }>(
			`/api/runs/${encodeURIComponent(runId)}/${action}`,
			body ?? {},
		),
	listPipelines: () => apiGet<PipelineSummary[]>("/api/pipelines"),
	getPipeline: (id) =>
		apiGetNullable<PipelineDetail>(`/api/pipelines/${encodeURIComponent(id)}`),
	getPipelineRun: (id) =>
		apiGetNullable<PipelineRunDetail>(
			`/api/pipeline-runs/${encodeURIComponent(id)}`,
		),
	getHitlNotifications: () =>
		apiGet<HitlNotificationsSummary>("/api/hitl/notifications"),
	resumePipelineHitl: (pipelineRunId, body) =>
		apiPost<HitlResumeResult>(
			`/api/pipeline-runs/${encodeURIComponent(pipelineRunId)}/hitl/resume`,
			body,
		),
	resumeRunHitl: (runId, body) =>
		apiPost<HitlResumeResult>(
			`/api/runs/${encodeURIComponent(runId)}/hitl/resume`,
			body,
		),
	retryPipelineRun: (pipelineRunId, body) =>
		apiPost<PipelineRetryResult>(
			`/api/pipeline-runs/${encodeURIComponent(pipelineRunId)}/retry`,
			body ?? {},
		),
	listBatches: (query) =>
		apiGet<BatchJobSummary[]>("/api/batches", {
			pipelineRunId: query?.pipelineRunId,
			status: query?.status,
			activeOnly: query?.activeOnly ? "1" : undefined,
		}),
	getBatchNotifications: () =>
		apiGet<BatchNotificationsSummary>("/api/batches/notifications"),
	getPipelineBatchReadiness: (pipelineId) =>
		apiGetNullable<PipelineBatchReadinessReport>(
			`/api/pipelines/${encodeURIComponent(pipelineId)}/batch-readiness`,
		),
	syncBatches: (body) =>
		apiPost<BatchSyncResult>("/api/batches/sync", body ?? {}),
	cancelBatch: (batchJobId, body) =>
		apiPost<{
			batchJobId: string;
			status: BatchJobStatus;
			batch: BatchJobSummary | null;
			fallbackToSync?: boolean;
			jobId?: string | null;
		}>(`/api/batches/${encodeURIComponent(batchJobId)}/cancel`, body ?? {}),
	retryBatch: (batchJobId, body) =>
		apiPost<BatchRetryResult>(
			`/api/batches/${encodeURIComponent(batchJobId)}/retry`,
			body ?? {},
		),
	getControllerStatus: () =>
		apiGet<ControllerStatusView>("/api/controller/health"),
	listControllerJobs: async (query) => {
		const res = await apiGet<{ jobs: OrchestratorJobSummary[] }>(
			"/api/controller/jobs",
			{
				activeOnly: query?.activeOnly ? "1" : undefined,
			},
		);
		return res.jobs ?? [];
	},
	getControllerLogs: (query) =>
		apiGet<ControllerLogsResponse>("/api/controller/logs", {
			level: query?.level?.length ? query.level.join(",") : undefined,
			component: query?.component?.length
				? query.component.join(",")
				: undefined,
			epoch: query?.epoch,
			jobId: query?.jobId,
			runId: query?.runId,
			pipelineRunId: query?.pipelineRunId,
			q: query?.q,
			limit: query?.limit,
			offset: query?.offset,
			includeFileTail: query?.includeFileTail ? "1" : undefined,
		}),
	reconcileController: () =>
		apiPost<ControllerReconcileCheckResult>("/api/controller/reconcile", {}),
	controllerLifecycle: (action) =>
		apiPost<ControllerLifecycleResult>(`/api/controller/${action}`, {}),
	setControllerJobDesiredState: (jobId, desiredState) =>
		apiPost<OrchestratorJobDesiredStateResult>(
			`/api/controller/jobs/${encodeURIComponent(jobId)}/desired-state`,
			{ desiredState },
		),
	retryControllerJob: async (jobId) => {
		const res = await apiPost<
			OrchestratorJobSummary | { job: OrchestratorJobSummary }
		>(`/api/controller/jobs/${encodeURIComponent(jobId)}/retry`, {});
		return "job" in res && res.job && typeof res.job === "object"
			? res.job
			: (res as OrchestratorJobSummary);
	},
	pausePipelineRun: (pipelineRunId) =>
		apiPost<OrchestratorJobDesiredStateResult>(
			`/api/pipeline-runs/${encodeURIComponent(pipelineRunId)}/pause`,
			{},
		),
	resumePausedPipelineRun: (pipelineRunId) =>
		apiPost<OrchestratorJobDesiredStateResult>(
			`/api/pipeline-runs/${encodeURIComponent(pipelineRunId)}/resume`,
			{},
		),
	recoverPipelineBatches: (pipelineRunId, body) =>
		apiPost<PipelineBatchRecoverResult>(
			`/api/pipeline-runs/${encodeURIComponent(pipelineRunId)}/batches/recover`,
			body ?? {},
		),
	getPipelineAcceptance: (pipelineId, query) =>
		apiGet<PipelineAcceptanceView>(
			`/api/pipelines/${encodeURIComponent(pipelineId)}/acceptance`,
			{ dataset: query.dataset, pipelineHash: query.pipelineHash },
		),
	acceptPipelineSmoke: (pipelineId, input) =>
		apiPost<PipelineAcceptanceRecordView>(
			`/api/pipelines/${encodeURIComponent(pipelineId)}/accept`,
			input,
		),
	launchPipeline: (pipelineId, body) =>
		apiPost<PipelineLaunchResult>(
			`/api/pipelines/${encodeURIComponent(pipelineId)}/run`,
			body,
		),
	stopPipelineRun: (pipelineRunId, body) =>
		apiPost<PipelineStopResult>(
			`/api/pipeline-runs/${encodeURIComponent(pipelineRunId)}/stop`,
			body ?? {},
		),
	recomputeEvaluation: (scope, id) => {
		const path =
			scope === "run"
				? `/api/runs/${encodeURIComponent(id)}/evaluate/recompute`
				: scope === "probe"
					? `/api/probes/${encodeURIComponent(id)}/evaluate/recompute`
					: `/api/pipeline-runs/${encodeURIComponent(id)}/evaluate/recompute`;
		return apiPost<EvaluationRecomputeResult>(path, {});
	},
	addRunNote: (runId, text) =>
		apiPost<{
			noteId: string;
			runId: string;
			kind: "human";
			text: string;
			createdAt: string;
		}>(`/api/runs/${encodeURIComponent(runId)}/notes`, { text }),
	approveGoldenSet: (goldenId) =>
		apiPost<{ goldenId: string; status: string }>(
			`/api/golden-sets/${encodeURIComponent(goldenId)}/approve`,
			{},
		),
};

/* ---------- adapter resolution (lazy mock import) ---------- */

export type ApiMode = "pending" | "live" | "mocks";

let apiMode: ApiMode = "pending";
const modeSubscribers = new Set<() => void>();
let apiPromise: Promise<StudioApi> | null = null;

function setMode(mode: ApiMode): void {
	apiMode = mode;
	for (const sub of modeSubscribers) sub();
}

export function getApiMode(): ApiMode {
	return apiMode;
}

export function subscribeApiMode(listener: () => void): () => void {
	modeSubscribers.add(listener);
	return () => {
		modeSubscribers.delete(listener);
	};
}

async function loadMockApi(): Promise<StudioApi> {
	if (import.meta.env.DEV) {
		const mod = await import("../mocks/mock-api");
		return mod.mockApi;
	}
	return httpApi;
}

export function resolveApi(): Promise<StudioApi> {
	if (!apiPromise) {
		apiPromise = (async () => {
			if (import.meta.env?.DEV) {
				const flag = import.meta.env.VITE_STUDIO_MOCKS;
				if (flag === "1") {
					setMode("mocks");
					return loadMockApi();
				}
				if (flag === "0") {
					setMode("live");
					return httpApi;
				}
				for (let attempt = 0; attempt < 2; attempt++) {
					try {
						const response = await fetchWithTimeout(
							apiUrl("/api/health"),
							{ headers: { Accept: "application/json" } },
							API_HEALTH_PROBE_TIMEOUT_MS,
						);
						const health = response.ok
							? ((await response.json()) as { ok?: boolean })
							: null;
						if (health?.ok === true) {
							setMode("live");
							return httpApi;
						}
					} catch {
						// Retry once after a brief wake/reload pause before falling back to mocks
					}
					if (attempt === 0) {
						await new Promise((r) => setTimeout(r, 350));
					}
				}
				setMode("mocks");
				return loadMockApi();
			}
			setMode("live");
			return httpApi;
		})();
	}
	return apiPromise;
}

/** Reactive adapter mode for the UI (app-shell badge, launch-gate reasons). */
export function useApiMode(): ApiMode {
	const [mode, setLocal] = useState<ApiMode>(apiMode);
	useEffect(() => {
		const sub = () => setLocal(apiMode);
		modeSubscribers.add(sub);
		sub();
		return () => {
			modeSubscribers.delete(sub);
		};
	}, []);
	return mode;
}

/* ---------- scenario resolution ---------- */

export function pickScenario<T extends string>(
	allowed: readonly T[],
	explicit: T | undefined,
	fallback: T,
): T {
	if (explicit && allowed.includes(explicit)) return explicit;
	if (typeof window !== "undefined") {
		const url = new URLSearchParams(window.location.search).get("scenario");
		if (url && (allowed as readonly string[]).includes(url)) return url as T;
	}
	return fallback;
}

const PROBE_SCENARIOS: readonly ProbeScenario[] = [
	"done-fresh",
	"done-stale",
	"running",
	"error",
	"not_computed",
	"no-reference",
	"no-runs",
	"validation",
];
const RUN_SCENARIOS: readonly RunScenario[] = [
	"done-fresh",
	"done-stale",
	"running",
	"evaluating",
	"error",
	"aborted",
	"not_computed",
	"no-reference",
	"no-data",
];
const MATRIX_SCENARIOS: readonly MatrixScenario[] = [
	"done-fresh",
	"done-stale",
	"running",
	"queued",
	"error",
	"not_computed",
	"no-runs",
	"no-data",
	"no-golden",
	"no-golden-fields",
	"parallel-reps",
	"wide-20",
];
const GOLDEN_SCENARIOS: readonly GoldenScenario[] = [
	"file-approved",
	"file-draft",
	"no-binding",
	"file-absent",
	"file-empty",
	"set-approved",
	"set-draft",
];
const DATASET_SCENARIOS: readonly DatasetScenario[] = [
	"present",
	"run-result",
	"absent",
	"no-runs",
];
const COMPARE_SCENARIOS: readonly CompareScenario[] = ["comparable", "guard"];

/* ---------- live hooks ---------- */

export type AsyncState<T> = LiveSnapshot<T> & {
	reload: () => void;
};

export type UseLiveDataOptions = {
	fastMs?: number;
	slowMs?: number;
	silenceMs?: number;
	enabled?: boolean;
};

const liveQueryRegistry = new LiveQueryRegistry();

export function resetLiveQueryRegistryForTests(): void {
	liveQueryRegistry.reset();
	resetPulseCacheForTests();
}

export function refreshAll(): void {
	liveQueryRegistry.refreshAll();
}

export function invalidateQueries(keys: readonly string[]): void {
	liveQueryRegistry.invalidateQueries(keys);
}

function useLiveData<T>(
	loader: () => Promise<T>,
	deps: readonly unknown[],
	isLive: (data: T) => boolean,
	options?: UseLiveDataOptions,
): AsyncState<T> {
	const depsKey = JSON.stringify(deps);
	const keyFamily = typeof deps[0] === "string" ? deps[0] : "";
	const enabled = options?.enabled ?? true;
	const [snap, setSnap] = useState<LiveSnapshot<T>>(
		() =>
			liveQueryRegistry.peekSnapshot<T>(depsKey) ??
			(enabled
				? initialSnapshot<T>()
				: { ...initialSnapshot<T>(), loading: false }),
	);
	const loaderRef = useRef(loader);
	loaderRef.current = loader;
	const isLiveRef = useRef(isLive);
	isLiveRef.current = isLive;
	const optionsRef = useRef(options);
	optionsRef.current = options;
	const entryRef = useRef<SharedLivePoller<T> | null>(null);

	useEffect(() => {
		if (!enabled) {
			entryRef.current = null;
			setSnap(
				(prev) =>
					liveQueryRegistry.peekSnapshot<T>(depsKey) ??
					(prev.data !== null
						? { ...prev, loading: false, refreshing: false, live: false }
						: { ...initialSnapshot<T>(), loading: false }),
			);
			return;
		}
		const { entry, unsubscribe } = liveQueryRegistry.subscribe<T>(
			depsKey,
			keyFamily,
			{
				load: () => loaderRef.current(),
				isLive: (data) => isLiveRef.current(data),
				get silenceMs() {
					return optionsRef.current?.silenceMs;
				},
				get fastMs() {
					return optionsRef.current?.fastMs;
				},
				get slowMs() {
					return optionsRef.current?.slowMs;
				},
				onChange: setSnap,
			},
		);
		entryRef.current = entry;
		return () => {
			entryRef.current = null;
			unsubscribe();
		};
	}, [depsKey, keyFamily, enabled]);

	const reload = useCallback(() => entryRef.current?.refresh(true), []);
	return { ...snap, reload };
}

const emptyPage = <T>(page: number, perPage: number): Paginated<T> => ({
	items: [],
	total: 0,
	page,
	perPage,
});

export function useOverview(query?: OverviewQuery): AsyncState<OverviewData> {
	const page = query?.page ?? 1;
	const perPage = query?.perPage ?? 10;
	return useLiveData(
		() => resolveApi().then((api) => api.getOverview({ page, perPage })),
		["overview", page, perPage],
		overviewLive,
	);
}

export function useProbe(
	id: string,
	scenario?: ProbeScenario,
): AsyncState<ProbeDetail | null> {
	const sc = pickScenario(PROBE_SCENARIOS, scenario, "done-fresh");
	return useLiveData(
		() =>
			id
				? resolveApi().then((api) => api.getProbe(id, sc))
				: Promise.resolve(null),
		["probe", id, sc],
		(p) => p != null && probeLive(p),
	);
}

export function useProbeRuns(
	probeId: string,
	query?: RunQuery,
): AsyncState<Paginated<RunSummary>> {
	const page = query?.page ?? 1;
	const perPage = query?.perPage ?? 10;
	const status = query?.status?.join(",") ?? "";
	const kind = query?.kind ?? "";
	const q = query?.q ?? "";
	const reg = query?.regressionsOnly ?? false;
	return useLiveData(
		() =>
			probeId
				? resolveApi().then((api) =>
						api.listProbeRuns(probeId, {
							page,
							perPage,
							status: query?.status,
							kind: query?.kind,
							q: query?.q,
							regressionsOnly: query?.regressionsOnly,
						}),
					)
				: Promise.resolve(emptyPage<RunSummary>(page, perPage)),
		["probeRuns", probeId, page, perPage, status, kind, q, reg],
		(p) => runSummariesLive(p.items),
	);
}

export function useProbeVersions(probeId: string): AsyncState<ProbeVersion[]> {
	return useLiveData(
		() =>
			probeId
				? resolveApi().then((api) => api.getProbeVersions(probeId))
				: Promise.resolve([]),
		["versions", probeId],
		() => false,
	);
}

export function useVersionDiff(
	probeId: string,
	hash: string | null,
): AsyncState<VersionDiff | null> {
	return useLiveData(
		() =>
			hash
				? resolveApi().then((api) => api.getVersionDiff(probeId, hash))
				: Promise.resolve(null),
		["versionDiff", probeId, hash ?? ""],
		() => false,
	);
}

export function useRun(
	id: string,
	scenario?: RunScenario,
): AsyncState<RunDetail | null> {
	const sc = pickScenario(RUN_SCENARIOS, scenario, "done-fresh");
	return useLiveData(
		() =>
			id
				? resolveApi().then((api) => api.getRun(id, sc))
				: Promise.resolve(null),
		["run", id, sc],
		(r) => r != null && runDetailLive(r),
	);
}

export function useCompare(
	a: string,
	b: string,
	scenario?: CompareScenario,
): AsyncState<CompareResult | null> {
	const sc = pickScenario(COMPARE_SCENARIOS, scenario, "comparable");
	return useLiveData(
		() =>
			a && b
				? resolveApi().then((api) => api.getCompare(a, b, sc))
				: Promise.resolve(null),
		["compare", a, b, sc],
		(c) => c != null && compareLive(c),
	);
}

export function useMatrix(
	id: string,
	scenario?: MatrixScenario,
): AsyncState<StabilityReport | null> {
	const sc = pickScenario(MATRIX_SCENARIOS, scenario, "done-fresh");
	return useLiveData(
		() =>
			id
				? resolveApi().then((api) => api.getMatrix(id, sc))
				: Promise.resolve(null),
		["matrix", id, sc],
		(m) => m != null && matrixLive(m),
	);
}

export function useGoldenBinding(
	probeId: string,
	scenario?: GoldenScenario,
): AsyncState<GoldenBinding> {
	const sc = pickScenario(GOLDEN_SCENARIOS, scenario, "file-approved");
	return useLiveData(
		() =>
			probeId
				? resolveApi().then((api) => api.getGoldenBinding(probeId, sc))
				: Promise.resolve({ bound: false, kind: "file" }),
		["golden", probeId, sc],
		() => false,
	);
}

export function useGoldenSet(probeId: string): AsyncState<GoldenSetData> {
	return useLiveData(
		() =>
			probeId
				? resolveApi().then((api) => api.getGoldenSet(probeId))
				: Promise.resolve({ versions: [], items: [] }),
		["goldenSet", probeId],
		() => false,
	);
}

export function useDatasets(
	query?: DatasetQuery,
): AsyncState<Paginated<DatasetSummary>> {
	const page = query?.page ?? 1;
	const perPage = query?.perPage ?? 10;
	const q = query?.q ?? "";
	const type = query?.type ?? "";
	return useLiveData(
		() =>
			resolveApi().then((api) =>
				api.listDatasets({ page, perPage, q: query?.q, type: query?.type }),
			),
		["datasets", page, perPage, q, type],
		() => false,
	);
}

export function useDataset(
	ref: string,
	scenario?: DatasetScenario,
): AsyncState<DatasetDetail | null> {
	const sc = pickScenario(DATASET_SCENARIOS, scenario, "present");
	return useLiveData(
		() =>
			ref
				? resolveApi().then((api) => api.getDataset(ref, sc))
				: Promise.resolve(null),
		["dataset", ref, sc],
		(d) => d != null && datasetLive(d),
	);
}

export function useRunConfig(
	probeId: string,
	kind: RunKind,
): AsyncState<RunConfigOptions> {
	return useLiveData(
		() => resolveApi().then((api) => api.getRunConfig(probeId, kind)),
		["runConfig", probeId, kind],
		() => false,
	);
}

export function useMatrixConfig(
	probeId: string,
): AsyncState<MatrixConfigOptions> {
	return useLiveData(
		() => resolveApi().then((api) => api.getMatrixConfig(probeId)),
		["matrixConfig", probeId],
		() => false,
	);
}

export function useAcceptance(
	probeId: string,
	query: { dataset: string; probeHash?: string },
): AsyncState<AcceptanceView | null> {
	const dataset = query.dataset;
	const probeHash = query.probeHash ?? "";
	return useLiveData(
		() =>
			probeId && dataset
				? resolveApi().then((api) =>
						api.getAcceptance(probeId, {
							dataset,
							...(query.probeHash ? { probeHash: query.probeHash } : {}),
						}),
					)
				: Promise.resolve(null),
		["acceptance", probeId, dataset, probeHash],
		() => false,
	);
}

export function useRunControl(): AsyncState<RunControlStatus[]> {
	return useLiveData(
		() => resolveApi().then((api) => api.getRunControl()),
		["runControl"],
		(list) => list.length > 0,
	);
}

export function useRecompute(): {
	pending: boolean;
	error: Error | null;
	recompute: (reportKind: ReportKind, id: string) => Promise<boolean>;
} {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<Error | null>(null);
	const recompute = useCallback(async (reportKind: ReportKind, id: string) => {
		setPending(true);
		setError(null);
		try {
			const api = await resolveApi();
			await api.recompute(reportKind, id);
			refreshAll();
			return true;
		} catch (err) {
			setError(toStudioError(err));
			return false;
		} finally {
			setPending(false);
		}
	}, []);
	return { pending, error, recompute };
}

export function useAcceptSmoke(): {
	pending: boolean;
	error: Error | null;
	accept: (probeId: string, input: AcceptSmokeInput) => Promise<boolean>;
} {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<Error | null>(null);
	const accept = useCallback(
		async (probeId: string, input: AcceptSmokeInput) => {
			setPending(true);
			setError(null);
			try {
				const api = await resolveApi();
				await api.acceptSmoke(probeId, input);
				refreshAll();
				return true;
			} catch (err) {
				setError(toStudioError(err));
				return false;
			} finally {
				setPending(false);
			}
		},
		[],
	);
	return { pending, error, accept };
}

export function useLaunchRun(): {
	pending: boolean;
	error: Error | null;
	launchRun: (probeId: string, config: RunConfigOptions) => Promise<boolean>;
} {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<Error | null>(null);
	const launchRun = useCallback(
		async (probeId: string, config: RunConfigOptions) => {
			setPending(true);
			setError(null);
			try {
				const api = await resolveApi();
				await api.launchRun(probeId, config);
				refreshAll();
				return true;
			} catch (err) {
				setError(toStudioError(err));
				return false;
			} finally {
				setPending(false);
			}
		},
		[],
	);
	return { pending, error, launchRun };
}

export function useLaunchMatrix(): {
	pending: boolean;
	error: Error | null;
	launchMatrix: (
		probeId: string,
		config: MatrixConfigOptions,
	) => Promise<boolean>;
} {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<Error | null>(null);
	const launchMatrix = useCallback(
		async (probeId: string, config: MatrixConfigOptions) => {
			setPending(true);
			setError(null);
			try {
				const api = await resolveApi();
				await api.launchMatrix(probeId, config);
				refreshAll();
				return true;
			} catch (err) {
				setError(toStudioError(err));
				return false;
			} finally {
				setPending(false);
			}
		},
		[],
	);
	return { pending, error, launchMatrix };
}

export function useLaunch(): {
	pending: boolean;
	error: Error | null;
	launchRun: (probeId: string, config: RunConfigOptions) => Promise<boolean>;
	launchMatrix: (
		probeId: string,
		config: MatrixConfigOptions,
	) => Promise<boolean>;
} {
	const runLauncher = useLaunchRun();
	const matrixLauncher = useLaunchMatrix();
	return {
		pending: runLauncher.pending || matrixLauncher.pending,
		error: runLauncher.error ?? matrixLauncher.error,
		launchRun: runLauncher.launchRun,
		launchMatrix: matrixLauncher.launchMatrix,
	};
}

export function useRunAction(): {
	pending: boolean;
	error: Error | null;
	act: (
		runId: string,
		action: RunActionName,
		body?: { restart?: boolean; stepId?: string },
	) => Promise<boolean>;
} {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<Error | null>(null);
	const act = useCallback(
		async (
			runId: string,
			action: RunActionName,
			body?: { restart?: boolean; stepId?: string },
		) => {
			setPending(true);
			setError(null);
			try {
				const api = await resolveApi();
				await api.runAction(runId, action, body);
				refreshAll();
				return true;
			} catch (err) {
				setError(toStudioError(err));
				return false;
			} finally {
				setPending(false);
			}
		},
		[],
	);
	return { pending, error, act };
}

export function usePipelines(): AsyncState<PipelineSummary[]> {
	return useLiveData(
		() => resolveApi().then((api) => api.listPipelines()),
		["pipelines"],
		(list) =>
			list.some(
				(p) =>
					p.latestRun != null &&
					statusMeta("pipelineRun", p.latestRun.status).live === true,
			),
	);
}

export function usePipeline(id: string): AsyncState<PipelineDetail | null> {
	return useLiveData(
		() =>
			id
				? resolveApi().then((api) => api.getPipeline(id))
				: Promise.resolve(null),
		["pipeline", id],
		(p) =>
			Boolean(
				p?.runs.some((r) => statusMeta("pipelineRun", r.status).live === true),
			),
	);
}

export function usePipelineRun(
	id: string,
	options?: UseLiveDataOptions,
): AsyncState<PipelineRunDetail | null> {
	return useLiveData(
		() =>
			id
				? resolveApi().then((api) => api.getPipelineRun(id))
				: Promise.resolve(null),
		["pipelineRun", id],
		(r) =>
			r != null &&
			(statusMeta("pipelineRun", r.status).live === true ||
				Boolean(r.batches?.some((b) => isActiveBatchStatus(b.status))) ||
				Boolean(
					r.orchestratorJob &&
						statusMeta("orchestratorJobPhase", r.orchestratorJob.phase).live ===
							true,
				)),
		{ silenceMs: Number.POSITIVE_INFINITY, ...options },
	);
}

export function useBatches(
	query?: {
		pipelineRunId?: string;
		status?: BatchJobStatus;
		activeOnly?: boolean;
	},
	options?: UseLiveDataOptions,
): AsyncState<BatchJobSummary[]> {
	const pipelineRunId = query?.pipelineRunId ?? "";
	const status = query?.status ?? "";
	const activeOnly = query?.activeOnly ?? false;
	return useLiveData(
		() =>
			resolveApi().then((api) =>
				api.listBatches
					? api.listBatches({
							...(pipelineRunId ? { pipelineRunId } : {}),
							...(query?.status ? { status: query.status } : {}),
							...(activeOnly ? { activeOnly: true } : {}),
						})
					: Promise.resolve([]),
			),
		["batches", pipelineRunId, status, activeOnly],
		(list) => list.some((b) => isActiveBatchStatus(b.status)),
		{ silenceMs: Number.POSITIVE_INFINITY, ...options },
	);
}

export function usePipelineBatchReadiness(
	pipelineId: string,
): AsyncState<PipelineBatchReadinessReport | null> {
	return useLiveData(
		() =>
			pipelineId
				? resolveApi().then((api) =>
						api.getPipelineBatchReadiness
							? api.getPipelineBatchReadiness(pipelineId)
							: Promise.resolve(null),
					)
				: Promise.resolve(null),
		["pipelineBatchReadiness", pipelineId],
		() => false,
	);
}

export function useBatchNotifications(
	options?: UseLiveDataOptions,
): AsyncState<BatchNotificationsSummary> {
	const state = useLiveData<BatchNotificationsSummary>(
		() =>
			resolveApi().then((api) =>
				api.getBatchNotifications
					? api.getBatchNotifications()
					: Promise.resolve({ totalActive: 0, items: [] }),
			),
		["batchNotifications"],
		(summary) =>
			summary.totalActive > 0 ||
			summary.items.some((b) => isActiveBatchStatus(b.status)),
		{ silenceMs: Number.POSITIVE_INFINITY, ...options },
	);

	const prevSnapshotsRef = useRef<Map<
		string,
		{
			status: BatchJobStatus;
			completedRequests: number;
			failedRequests: number;
		}
	> | null>(null);

	useEffect(() => {
		const data = state.data;
		if (!data) return;
		const nextMap = new Map<
			string,
			{
				status: BatchJobStatus;
				completedRequests: number;
				failedRequests: number;
			}
		>();
		for (const item of data.items) {
			nextMap.set(item.batchJobId, {
				status: item.status,
				completedRequests: item.completedRequests,
				failedRequests: item.failedRequests,
			});
		}

		const prevMap = prevSnapshotsRef.current;
		prevSnapshotsRef.current = nextMap;
		if (!prevMap) return;

		let shouldInvalidate = false;
		for (const [batchJobId, next] of nextMap.entries()) {
			const prev = prevMap.get(batchJobId);
			if (
				!prev ||
				prev.status !== next.status ||
				prev.completedRequests !== next.completedRequests ||
				prev.failedRequests !== next.failedRequests
			) {
				shouldInvalidate = true;
				break;
			}
		}
		if (!shouldInvalidate) {
			for (const [batchJobId, prev] of prevMap.entries()) {
				if (!nextMap.has(batchJobId) && isActiveBatchStatus(prev.status)) {
					shouldInvalidate = true;
					break;
				}
			}
		}

		if (shouldInvalidate) {
			invalidateQueries([
				"pipelines",
				"pipeline",
				"pipelineRun",
				"batches",
				"overview",
			]);
		}
	}, [state.data]);

	return state;
}

export function useSyncBatches(): {
	pending: boolean;
	error: Error | null;
	lastResult: BatchSyncResult | null;
	syncBatches: (body?: BatchSyncRequest) => Promise<BatchSyncResult | null>;
} {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<Error | null>(null);
	const [lastResult, setLastResult] = useState<BatchSyncResult | null>(null);

	const syncBatches = useCallback(async (body?: BatchSyncRequest) => {
		setPending(true);
		setError(null);
		try {
			const api = await resolveApi();
			if (!api.syncBatches) {
				throw new StudioApiError(
					501,
					"Mock mode — batch sync requires the live API (no remote batches are polled in mocks).",
					{ code: "studio_mock_unsupported", endpoint: "/api/batches/sync" },
				);
			}
			const res = await api.syncBatches(body);
			setLastResult(res);
			refreshAll();
			return res;
		} catch (err) {
			setError(toStudioError(err));
			return null;
		} finally {
			setPending(false);
		}
	}, []);

	return { pending, error, lastResult, syncBatches };
}

export function useCancelBatch(): {
	pending: boolean;
	cancellingId: string | null;
	error: Error | null;
	cancelBatch: (
		batchJobId: string,
		body?: BatchCancelRequest,
	) => Promise<boolean>;
} {
	const [pending, setPending] = useState(false);
	const [cancellingId, setCancellingId] = useState<string | null>(null);
	const [error, setError] = useState<Error | null>(null);

	const cancelBatch = useCallback(
		async (batchJobId: string, body?: BatchCancelRequest) => {
			setPending(true);
			setCancellingId(batchJobId);
			setError(null);
			try {
				const api = await resolveApi();
				if (!api.cancelBatch) {
					throw new StudioApiError(
						501,
						"Mock mode — batch cancellation requires the live API.",
						{ code: "studio_mock_unsupported" },
					);
				}
				await api.cancelBatch(batchJobId, body);
				refreshAll();
				return true;
			} catch (err) {
				setError(toStudioError(err));
				return false;
			} finally {
				setPending(false);
				setCancellingId(null);
			}
		},
		[],
	);

	return { pending, cancellingId, error, cancelBatch };
}

export function useRetryBatch(): {
	pending: boolean;
	retryingId: string | null;
	error: Error | null;
	clearError: () => void;
	retryBatch: (
		batchJobId: string,
		body?: BatchRetryRequest,
	) => Promise<BatchRetryResult | null>;
} {
	const [pending, setPending] = useState(false);
	const [retryingId, setRetryingId] = useState<string | null>(null);
	const [error, setError] = useState<Error | null>(null);
	const clearError = useCallback(() => setError(null), []);

	const retryBatch = useCallback(
		async (batchJobId: string, body?: BatchRetryRequest) => {
			setPending(true);
			setRetryingId(batchJobId);
			setError(null);
			try {
				const api = await resolveApi();
				if (!api.retryBatch) {
					throw new StudioApiError(
						501,
						"Mock mode — batch retry requires the live API.",
						{ code: "studio_mock_unsupported" },
					);
				}
				const res = await api.retryBatch(batchJobId, body);
				refreshAll();
				return res;
			} catch (err) {
				setError(toStudioError(err));
				return null;
			} finally {
				setPending(false);
				setRetryingId(null);
			}
		},
		[],
	);

	return { pending, retryingId, error, clearError, retryBatch };
}

export function useHitlNotifications(
	options?: UseLiveDataOptions,
): AsyncState<HitlNotificationsSummary> {
	return useLiveData(
		() => resolveApi().then((api) => api.getHitlNotifications()),
		["hitlNotifications"],
		() => false,
		{ silenceMs: Number.POSITIVE_INFINITY, ...options },
	);
}

export function useHitlResume(): {
	pending: boolean;
	error: Error | null;
	resumeCampaign: (
		pipelineRunId: string,
		body: HitlResumeRequest,
	) => Promise<HitlResumeResult | null>;
	resumeSingleRun: (
		runId: string,
		body: HitlResumeRequest,
	) => Promise<HitlResumeResult | null>;
} {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<Error | null>(null);

	const resumeCampaign = useCallback(
		async (pipelineRunId: string, body: HitlResumeRequest) => {
			setPending(true);
			setError(null);
			try {
				const api = await resolveApi();
				const res = await api.resumePipelineHitl(pipelineRunId, body);
				refreshAll();
				return res;
			} catch (err) {
				setError(toStudioError(err));
				return null;
			} finally {
				setPending(false);
			}
		},
		[],
	);

	const resumeSingleRun = useCallback(
		async (runId: string, body: HitlResumeRequest) => {
			setPending(true);
			setError(null);
			try {
				const api = await resolveApi();
				const res = await api.resumeRunHitl(runId, body);
				refreshAll();
				return res;
			} catch (err) {
				setError(toStudioError(err));
				return null;
			} finally {
				setPending(false);
			}
		},
		[],
	);

	return { pending, error, resumeCampaign, resumeSingleRun };
}

export function usePipelineRetry(): {
	pending: boolean;
	error: Error | null;
	isHashMismatchError: boolean;
	clearError: () => void;
	retryCampaign: (
		pipelineRunId: string,
		body?: PipelineRetryRequest,
	) => Promise<PipelineRetryResult | null>;
} {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<Error | null>(null);
	const [isHashMismatchError, setIsHashMismatchError] = useState(false);

	const clearError = useCallback(() => {
		setError(null);
		setIsHashMismatchError(false);
	}, []);

	const retryCampaign = useCallback(
		async (pipelineRunId: string, body?: PipelineRetryRequest) => {
			setPending(true);
			setError(null);
			setIsHashMismatchError(false);
			try {
				const api = await resolveApi();
				if (!api.retryPipelineRun) {
					throw new StudioApiError(
						501,
						"Mock mode — pipeline retry requires the live API (no workflow is retried in mocks).",
						{ code: "studio_mock_unsupported" },
					);
				}
				const res = await api.retryPipelineRun(pipelineRunId, body);
				refreshAll();
				return res;
			} catch (err) {
				const normalized = toStudioError(err);
				setError(normalized);
				if (
					((normalized instanceof StudioApiError &&
						normalized.status === 409) ||
						normalized.message.includes("API 409")) &&
					(normalized.message.includes("pipeline_hash mismatch") ||
						normalized.message.includes("probe_hash mismatch"))
				) {
					setIsHashMismatchError(true);
				}
				return null;
			} finally {
				setPending(false);
			}
		},
		[],
	);

	return { pending, error, isHashMismatchError, clearError, retryCampaign };
}

export function useControllerStatus(
	options?: UseLiveDataOptions,
): AsyncState<ControllerStatusView | null> {
	return useLiveData(
		() =>
			resolveApi().then((api) =>
				api.getControllerStatus
					? api.getControllerStatus()
					: Promise.resolve(null),
			),
		["controllerStatus"],
		(s) =>
			Boolean(
				(s?.alerts ?? []).some((a) => a.status !== "resolved") ||
					(s?.ok &&
						(s.activeWorkers > 0 ||
							s.activeJobs > 0 ||
							s.llmRoutes?.some((r) => r.inFlight > 0 || r.queued > 0))),
			),
		{ silenceMs: Number.POSITIVE_INFINITY, ...options },
	);
}

export function useControllerJobs(
	query?: { activeOnly?: boolean },
	options?: UseLiveDataOptions,
): AsyncState<OrchestratorJobSummary[]> {
	const activeOnly = query?.activeOnly ?? false;
	return useLiveData(
		() =>
			resolveApi().then((api) =>
				api.listControllerJobs
					? api.listControllerJobs({ activeOnly })
					: Promise.resolve([]),
			),
		["controllerJobs", activeOnly],
		(jobs) =>
			jobs.some(
				(j) => statusMeta("orchestratorJobPhase", j.phase).live === true,
			),
		{ silenceMs: Number.POSITIVE_INFINITY, ...options },
	);
}

export function useControllerLogs(
	query?: ControllerLogsQuery & { includeFileTail?: boolean },
	options?: UseLiveDataOptions,
): AsyncState<ControllerLogsResponse | null> {
	const levelKey = query?.level?.join(",") ?? "";
	const compKey = query?.component?.join(",") ?? "";
	const epochKey = query?.epoch ?? "";
	const jobId = query?.jobId ?? "";
	const runId = query?.runId ?? "";
	const pipelineRunId = query?.pipelineRunId ?? "";
	const q = query?.q ?? "";
	const limit = query?.limit ?? 100;
	const offset = query?.offset ?? 0;
	const includeFileTail = query?.includeFileTail ?? false;

	return useLiveData(
		() =>
			resolveApi().then((api) =>
				api.getControllerLogs
					? api.getControllerLogs({
							...(query?.level?.length ? { level: query.level } : {}),
							...(query?.component?.length
								? { component: query.component }
								: {}),
							...(query?.epoch !== undefined ? { epoch: query.epoch } : {}),
							...(jobId ? { jobId } : {}),
							...(runId ? { runId } : {}),
							...(pipelineRunId ? { pipelineRunId } : {}),
							...(q ? { q } : {}),
							limit,
							offset,
							...(includeFileTail ? { includeFileTail: true } : {}),
						})
					: Promise.resolve(null),
			),
		[
			"controllerLogs",
			levelKey,
			compKey,
			epochKey,
			jobId,
			runId,
			pipelineRunId,
			q,
			limit,
			offset,
			includeFileTail,
		],
		() => false,
		{ silenceMs: Number.POSITIVE_INFINITY, ...options },
	);
}

export function useControllerReconcile(): {
	pending: boolean;
	error: Error | null;
	lastCheck: ControllerReconcileCheckResult | null;
	reconcileNow: () => Promise<ControllerReconcileCheckResult | null>;
} {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<Error | null>(null);
	const [lastCheck, setLastCheck] =
		useState<ControllerReconcileCheckResult | null>(null);

	const reconcileNow = useCallback(async () => {
		setPending(true);
		setError(null);
		try {
			const api = await resolveApi();
			if (!api.reconcileController) {
				throw new StudioApiError(
					501,
					"Mock mode — controller reconciliation requires the live API.",
					{
						code: "studio_mock_unsupported",
						endpoint: "/api/controller/reconcile",
					},
				);
			}
			const res = await api.reconcileController();
			setLastCheck(res);
			refreshAll();
			return res;
		} catch (err) {
			setError(toStudioError(err));
			return null;
		} finally {
			setPending(false);
		}
	}, []);

	return { pending, error, lastCheck, reconcileNow };
}

export function useControllerLifecycle(): {
	pending: boolean;
	activeAction: ControllerLifecycleAction | null;
	error: Error | null;
	runLifecycle: (
		action: ControllerLifecycleAction,
	) => Promise<ControllerLifecycleResult | null>;
} {
	const [pending, setPending] = useState(false);
	const [activeAction, setActiveAction] =
		useState<ControllerLifecycleAction | null>(null);
	const [error, setError] = useState<Error | null>(null);

	const runLifecycle = useCallback(
		async (action: ControllerLifecycleAction) => {
			setPending(true);
			setActiveAction(action);
			setError(null);
			try {
				const api = await resolveApi();
				if (!api.controllerLifecycle) {
					throw new StudioApiError(
						501,
						"Mock mode — controller lifecycle controls require the live API.",
						{ code: "studio_mock_unsupported" },
					);
				}
				const res = await api.controllerLifecycle(action);
				refreshAll();
				return res;
			} catch (err) {
				setError(toStudioError(err));
				return null;
			} finally {
				setPending(false);
				setActiveAction(null);
			}
		},
		[],
	);

	return { pending, activeAction, error, runLifecycle };
}

export function useControllerJobDesiredState(): {
	pending: boolean;
	actingJobId: string | null;
	error: Error | null;
	setDesiredState: (
		jobId: string,
		desiredState: OrchestratorDesiredState,
	) => Promise<boolean>;
} {
	const [pending, setPending] = useState(false);
	const [actingJobId, setActingJobId] = useState<string | null>(null);
	const [error, setError] = useState<Error | null>(null);

	const setDesiredState = useCallback(
		async (jobId: string, desiredState: OrchestratorDesiredState) => {
			setPending(true);
			setActingJobId(jobId);
			setError(null);
			try {
				const api = await resolveApi();
				if (!api.setControllerJobDesiredState) {
					throw new StudioApiError(
						501,
						"Mock mode — controller job controls require the live API.",
						{ code: "studio_mock_unsupported" },
					);
				}
				await api.setControllerJobDesiredState(jobId, desiredState);
				refreshAll();
				return true;
			} catch (err) {
				setError(toStudioError(err));
				return false;
			} finally {
				setPending(false);
				setActingJobId(null);
			}
		},
		[],
	);

	return { pending, actingJobId, error, setDesiredState };
}

export function useRetryControllerJob(): {
	pending: boolean;
	retryingJobId: string | null;
	error: Error | null;
	retryJob: (jobId: string) => Promise<OrchestratorJobSummary | null>;
} {
	const [pending, setPending] = useState(false);
	const [retryingJobId, setRetryingJobId] = useState<string | null>(null);
	const [error, setError] = useState<Error | null>(null);

	const retryJob = useCallback(async (jobId: string) => {
		setPending(true);
		setRetryingJobId(jobId);
		setError(null);
		try {
			const api = await resolveApi();
			const res = await api.retryControllerJob(jobId);
			refreshAll();
			return res;
		} catch (err) {
			setError(toStudioError(err));
			return null;
		} finally {
			setPending(false);
			setRetryingJobId(null);
		}
	}, []);

	return { pending, retryingJobId, error, retryJob };
}

export function usePipelineRunPauseResume(): {
	pending: boolean;
	activeAction: "pause" | "resume" | null;
	error: Error | null;
	pauseCampaign: (
		pipelineRunId: string,
	) => Promise<OrchestratorJobDesiredStateResult | null>;
	resumeCampaign: (
		pipelineRunId: string,
	) => Promise<OrchestratorJobDesiredStateResult | null>;
} {
	const [pending, setPending] = useState(false);
	const [activeAction, setActiveAction] = useState<"pause" | "resume" | null>(
		null,
	);
	const [error, setError] = useState<Error | null>(null);

	const pauseCampaign = useCallback(async (pipelineRunId: string) => {
		setPending(true);
		setActiveAction("pause");
		setError(null);
		try {
			const api = await resolveApi();
			const res = await api.pausePipelineRun(pipelineRunId);
			refreshAll();
			return res;
		} catch (err) {
			setError(toStudioError(err));
			return null;
		} finally {
			setPending(false);
			setActiveAction(null);
		}
	}, []);

	const resumeCampaign = useCallback(async (pipelineRunId: string) => {
		setPending(true);
		setActiveAction("resume");
		setError(null);
		try {
			const api = await resolveApi();
			const res = await api.resumePausedPipelineRun(pipelineRunId);
			refreshAll();
			return res;
		} catch (err) {
			setError(toStudioError(err));
			return null;
		} finally {
			setPending(false);
			setActiveAction(null);
		}
	}, []);

	return { pending, activeAction, error, pauseCampaign, resumeCampaign };
}

export function useRecoverPipelineBatches(): {
	pending: boolean;
	activeMode: "retry_batch" | "fallback_sync" | null;
	lastResult: PipelineBatchRecoverResult | null;
	error: Error | null;
	recoverBatches: (
		pipelineRunId: string,
		body?: PipelineBatchRecoverRequest,
	) => Promise<PipelineBatchRecoverResult | null>;
} {
	const [pending, setPending] = useState(false);
	const [activeMode, setActiveMode] = useState<
		"retry_batch" | "fallback_sync" | null
	>(null);
	const [lastResult, setLastResult] =
		useState<PipelineBatchRecoverResult | null>(null);
	const [error, setError] = useState<Error | null>(null);

	const recoverBatches = useCallback(
		async (pipelineRunId: string, body?: PipelineBatchRecoverRequest) => {
			const mode = body?.mode ?? "retry_batch";
			setPending(true);
			setActiveMode(mode);
			setError(null);
			try {
				const api = await resolveApi();
				const res = await api.recoverPipelineBatches(pipelineRunId, body);
				setLastResult(res);
				refreshAll();
				return res;
			} catch (err) {
				setError(toStudioError(err));
				return null;
			} finally {
				setPending(false);
				setActiveMode(null);
			}
		},
		[],
	);

	return { pending, activeMode, lastResult, error, recoverBatches };
}

const ALERT_SEVERITY_RANK: Record<string, number> = {
	critical: 0,
	warning: 1,
	info: 2,
};

export function activeAlertsOf(
	...sources: (readonly ControllerAlertItem[] | null | undefined)[]
): ControllerAlertItem[] {
	const byKey = new Map<string, ControllerAlertItem>();
	for (const list of sources) {
		if (!list) continue;
		for (const item of list) {
			if (item.status === "resolved") continue;
			byKey.set(item.incidentKey, item);
		}
	}
	return [...byKey.values()].sort((a, b) => {
		const ra = ALERT_SEVERITY_RANK[a.severity] ?? 3;
		const rb = ALERT_SEVERITY_RANK[b.severity] ?? 3;
		if (ra !== rb) return ra - rb;
		return b.updatedAt.localeCompare(a.updatedAt);
	});
}

export function resolveAlertTargetHref(alert: ControllerAlertItem): {
	to: string;
	label: string;
} {
	if (alert.pipelineRunId) {
		const isBatchScoped =
			Boolean(alert.batchJobId) ||
			alert.targetType === "batch_job" ||
			alert.code.includes("batch");
		return {
			to: `/pipeline-runs/${encodeURIComponent(alert.pipelineRunId)}${isBatchScoped ? "?tab=batches" : ""}`,
			label: `Campaign ${alert.pipelineRunId.slice(0, 8)}`,
		};
	}
	if (alert.runId || alert.targetType === "run") {
		const runId = alert.runId ?? alert.targetId;
		return {
			to: `/runs/${encodeURIComponent(runId)}`,
			label: `Run ${runId.slice(0, 8)}`,
		};
	}
	if (alert.batchJobId || alert.targetType === "batch_job") {
		const batchId = alert.batchJobId ?? alert.targetId;
		return {
			to: "/system?tab=batches",
			label: `Batch ${batchId.slice(0, 8)}`,
		};
	}
	if (alert.jobId || alert.targetType === "orchestrator_job") {
		const jobId = alert.jobId ?? alert.targetId;
		return {
			to: "/system?tab=jobs",
			label: `Job ${jobId.slice(0, 8)}`,
		};
	}
	if (alert.targetType === "llm_route") {
		return {
			to: "/system?tab=broker",
			label: `Route ${alert.targetId}`,
		};
	}
	return { to: "/system", label: "System & Controller" };
}

export function resolveAlertActionDescriptor(alert: ControllerAlertItem): {
	kind: ControllerAlertActionKind;
	label: string;
	action?: ControllerAlertAction;
} | null {
	if (alert.primaryAction) {
		return {
			kind: alert.primaryAction.kind,
			label: alert.primaryAction.label,
			action: alert.primaryAction,
		};
	}
	if (alert.code === "controller_stopped_with_active_work") {
		return { kind: "start_controller", label: "Start background runner" };
	}
	if (
		(alert.code === "waiting_batch_deadlock" ||
			alert.code === "batch_stuck_submitting" ||
			alert.code === "campaign_parked_batch_failure" ||
			alert.code === "batch_expired_unsettled") &&
		alert.pipelineRunId
	) {
		return {
			kind: "recover_stuck_batches",
			label: "Retry as batch",
		};
	}
	if (
		alert.code === "batch_collecting_starved" ||
		alert.code === "batch_poll_stale"
	) {
		return { kind: "sync_batches", label: "Check status now" };
	}
	if (
		(alert.code === "job_crash_loop_backoff" ||
			alert.code === "network_outage_hold" ||
			alert.code === "worker_progress_stalled" ||
			alert.code === "job_spawn_stalled") &&
		alert.jobId
	) {
		return { kind: "restart_job_now", label: "Retry now" };
	}
	if (
		(alert.code === "pipeline_job_status_divergence" ||
			alert.code === "waiting_barrier_deadlock") &&
		alert.pipelineRunId
	) {
		return { kind: "retry_pipeline", label: "Resume run" };
	}
	return null;
}

export function useExecuteControllerAlertAction(): {
	pending: boolean;
	actingIncidentKey: string | null;
	error: Error | null;
	executeAlertAction: (alert: ControllerAlertItem) => Promise<boolean>;
} {
	const [pending, setPending] = useState(false);
	const [actingIncidentKey, setActingIncidentKey] = useState<string | null>(
		null,
	);
	const [error, setError] = useState<Error | null>(null);

	const executeAlertAction = useCallback(
		async (alert: ControllerAlertItem): Promise<boolean> => {
			const desc = resolveAlertActionDescriptor(alert);
			if (!desc) return false;
			setPending(true);
			setActingIncidentKey(alert.incidentKey);
			setError(null);
			try {
				const api = await resolveApi();
				const body = desc.action?.body ?? {};
				switch (desc.kind) {
					case "start_controller": {
						if (!api.controllerLifecycle) {
							throw new StudioApiError(
								501,
								"Mock mode — controller lifecycle controls require the live API.",
								{ code: "studio_mock_unsupported" },
							);
						}
						await api.controllerLifecycle("start");
						break;
					}
					case "sync_batches": {
						if (!api.syncBatches) {
							throw new StudioApiError(
								501,
								"Mock mode — batch sync requires the live API.",
								{ code: "studio_mock_unsupported" },
							);
						}
						await api.syncBatches({
							...(alert.pipelineRunId
								? { pipelineRunId: alert.pipelineRunId }
								: {}),
							resumeWaitingPipelines: true,
							...(body as BatchSyncRequest),
						});
						break;
					}
					case "retry_failed_batches":
					case "recover_stuck_batches": {
						const pipeId =
							alert.pipelineRunId ??
							(alert.targetType === "pipeline_run" ? alert.targetId : null);
						if (pipeId) {
							await api.recoverPipelineBatches(pipeId, {
								mode: "retry_batch",
								includeStuckSubmitting: true,
								...(body as PipelineBatchRecoverRequest),
							});
						} else if (alert.batchJobId && api.retryBatch) {
							await api.retryBatch(alert.batchJobId, body as BatchRetryRequest);
						} else if (desc.action?.endpoint) {
							await apiPost(desc.action.endpoint, body);
						}
						break;
					}
					case "fallback_batches_to_sync": {
						const pipeId =
							alert.pipelineRunId ??
							(alert.targetType === "pipeline_run" ? alert.targetId : null);
						if (pipeId) {
							await api.recoverPipelineBatches(pipeId, {
								mode: "fallback_sync",
								includeStuckSubmitting: true,
								...(body as PipelineBatchRecoverRequest),
							});
						} else if (alert.batchJobId && api.retryBatch) {
							await api.retryBatch(alert.batchJobId, {
								fallbackToSync: true,
								resumeWaitingPipelines: true,
							});
						} else if (desc.action?.endpoint) {
							await apiPost(desc.action.endpoint, body);
						}
						break;
					}
					case "retry_pipeline": {
						const pipeId =
							alert.pipelineRunId ??
							(alert.targetType === "pipeline_run" ? alert.targetId : null);
						if (!pipeId || !api.retryPipelineRun) {
							throw new StudioApiError(
								501,
								"Mock mode — pipeline retry requires the live API.",
								{ code: "studio_mock_unsupported" },
							);
						}
						await api.retryPipelineRun(pipeId, body as PipelineRetryRequest);
						break;
					}
					case "unpause_job": {
						if (alert.pipelineRunId) {
							await api.resumePausedPipelineRun(alert.pipelineRunId);
						} else if (
							(alert.jobId || alert.targetType === "orchestrator_job") &&
							api.setControllerJobDesiredState
						) {
							await api.setControllerJobDesiredState(
								alert.jobId ?? alert.targetId,
								"running",
							);
						} else if (desc.action?.endpoint) {
							await apiPost(desc.action.endpoint, body);
						}
						break;
					}
					case "restart_job_now": {
						const jobId =
							alert.jobId ??
							(alert.targetType === "orchestrator_job" ? alert.targetId : null);
						if (jobId) {
							await api.retryControllerJob(jobId);
						} else if (desc.action?.endpoint) {
							await apiPost(desc.action.endpoint, body);
						}
						break;
					}
					case "cancel_job": {
						const jobId =
							alert.jobId ??
							(alert.targetType === "orchestrator_job" ? alert.targetId : null);
						if (jobId && api.setControllerJobDesiredState) {
							await api.setControllerJobDesiredState(jobId, "cancelled");
						} else if (desc.action?.endpoint) {
							await apiPost(desc.action.endpoint, body);
						}
						break;
					}
				}
				refreshAll();
				return true;
			} catch (err) {
				setError(toStudioError(err));
				return false;
			} finally {
				setPending(false);
				setActingIncidentKey(null);
			}
		},
		[],
	);

	return { pending, actingIncidentKey, error, executeAlertAction };
}

export function usePipelineAcceptance(
	pipelineId: string,
	query: { dataset: string; pipelineHash?: string },
): AsyncState<PipelineAcceptanceView | null> {
	const dataset = query.dataset.trim();
	const pipelineHash = query.pipelineHash ?? "";
	return useLiveData(
		() =>
			pipelineId && dataset
				? resolveApi().then((api) =>
						api.getPipelineAcceptance
							? api.getPipelineAcceptance(pipelineId, {
									dataset,
									...(query.pipelineHash
										? { pipelineHash: query.pipelineHash }
										: {}),
								})
							: Promise.resolve(null),
					)
				: Promise.resolve(null),
		["pipelineAcceptance", pipelineId, dataset, pipelineHash],
		() => false,
	);
}

export function useAcceptPipelineSmoke(): {
	pending: boolean;
	error: Error | null;
	accept: (
		pipelineId: string,
		input: AcceptPipelineSmokeInput,
	) => Promise<boolean>;
} {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<Error | null>(null);
	const accept = useCallback(
		async (pipelineId: string, input: AcceptPipelineSmokeInput) => {
			setPending(true);
			setError(null);
			try {
				const api = await resolveApi();
				if (!api.acceptPipelineSmoke) {
					throw new StudioApiError(
						501,
						"Mock mode — pipeline smoke acceptance requires the live API.",
						{ code: "studio_mock_unsupported" },
					);
				}
				await api.acceptPipelineSmoke(pipelineId, input);
				refreshAll();
				return true;
			} catch (err) {
				setError(toStudioError(err));
				return false;
			} finally {
				setPending(false);
			}
		},
		[],
	);
	return { pending, error, accept };
}

export function useLaunchPipeline(): {
	pending: boolean;
	error: Error | null;
	clearError: () => void;
	launchPipeline: (
		pipelineId: string,
		body: PipelineLaunchRequest,
	) => Promise<PipelineLaunchResult | null>;
} {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<Error | null>(null);
	const clearError = useCallback(() => setError(null), []);
	const launchPipeline = useCallback(
		async (pipelineId: string, body: PipelineLaunchRequest) => {
			setPending(true);
			setError(null);
			try {
				const api = await resolveApi();
				if (!api.launchPipeline) {
					throw new StudioApiError(
						501,
						"Mock mode — pipeline launch requires the live API.",
						{ code: "studio_mock_unsupported" },
					);
				}
				const res = await api.launchPipeline(pipelineId, body);
				refreshAll();
				return res;
			} catch (err) {
				setError(toStudioError(err));
				return null;
			} finally {
				setPending(false);
			}
		},
		[],
	);
	return { pending, error, clearError, launchPipeline };
}

export function useStopPipelineRun(): {
	pending: boolean;
	error: Error | null;
	stopCampaign: (
		pipelineRunId: string,
		body?: PipelineStopRequest,
	) => Promise<PipelineStopResult | null>;
} {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<Error | null>(null);
	const stopCampaign = useCallback(
		async (pipelineRunId: string, body?: PipelineStopRequest) => {
			setPending(true);
			setError(null);
			try {
				const api = await resolveApi();
				if (!api.stopPipelineRun) {
					throw new StudioApiError(
						501,
						"Mock mode — stopping a pipeline campaign requires the live API.",
						{ code: "studio_mock_unsupported" },
					);
				}
				const res = await api.stopPipelineRun(pipelineRunId, body);
				refreshAll();
				return res;
			} catch (err) {
				setError(toStudioError(err));
				return null;
			} finally {
				setPending(false);
			}
		},
		[],
	);
	return { pending, error, stopCampaign };
}

export function useRecomputeEvaluation(): {
	pending: boolean;
	error: Error | null;
	lastResult: EvaluationRecomputeResult | null;
	recomputeEvaluation: (
		scope: "run" | "probe" | "pipeline_run",
		id: string,
	) => Promise<EvaluationRecomputeResult | null>;
} {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<Error | null>(null);
	const [lastResult, setLastResult] =
		useState<EvaluationRecomputeResult | null>(null);

	const recomputeEvaluation = useCallback(
		async (scope: "run" | "probe" | "pipeline_run", id: string) => {
			setPending(true);
			setError(null);
			try {
				const api = await resolveApi();
				if (!api.recomputeEvaluation) {
					throw new StudioApiError(
						501,
						"Mock mode — evaluation recompute requires the live API.",
						{ code: "studio_mock_unsupported" },
					);
				}
				const res = await api.recomputeEvaluation(scope, id);
				setLastResult(res);
				refreshAll();
				return res;
			} catch (err) {
				setError(toStudioError(err));
				return null;
			} finally {
				setPending(false);
			}
		},
		[],
	);

	return { pending, error, lastResult, recomputeEvaluation };
}

export function useAddRunNote(): {
	pending: boolean;
	error: Error | null;
	addNote: (runId: string, text: string) => Promise<boolean>;
} {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<Error | null>(null);
	const addNote = useCallback(async (runId: string, text: string) => {
		setPending(true);
		setError(null);
		try {
			const api = await resolveApi();
			if (!api.addRunNote) {
				throw new StudioApiError(
					501,
					"Mock mode — adding run notes requires the live API.",
					{ code: "studio_mock_unsupported" },
				);
			}
			await api.addRunNote(runId, text);
			refreshAll();
			return true;
		} catch (err) {
			setError(toStudioError(err));
			return false;
		} finally {
			setPending(false);
		}
	}, []);
	return { pending, error, addNote };
}

export function useApproveGoldenSet(): {
	pending: boolean;
	error: Error | null;
	approveSet: (goldenId: string) => Promise<boolean>;
} {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<Error | null>(null);
	const approveSet = useCallback(async (goldenId: string) => {
		setPending(true);
		setError(null);
		try {
			const api = await resolveApi();
			if (!api.approveGoldenSet) {
				throw new StudioApiError(
					501,
					"Mock mode — golden set approval requires the live API.",
					{ code: "studio_mock_unsupported" },
				);
			}
			await api.approveGoldenSet(goldenId);
			refreshAll();
			return true;
		} catch (err) {
			setError(toStudioError(err));
			return false;
		} finally {
			setPending(false);
		}
	}, []);
	return { pending, error, approveSet };
}
