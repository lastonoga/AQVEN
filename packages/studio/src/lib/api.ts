import {
	RUN_STATUSES,
	type ReportKind,
	type RunKind,
	type RunStatus,
	isOneOf,
} from "@aqven/db/enums";
import type {
	AcceptSmokeInput,
	AcceptanceRecordView,
	AcceptanceView,
	CompareResult,
	DatasetDetail,
	DatasetSummary,
	GoldenBinding,
	GoldenSetData,
	LaunchResult,
	MatrixConfigOptions,
	OverviewData,
	Paginated,
	ProbeDetail,
	ProbeVersion,
	RunActionName,
	RunConfigOptions,
	RunControlStatus,
	RunDetail,
	RunSummary,
	StabilityReport,
	VersionDiff,
} from "@aqven/shared";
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
	LivePoller,
	type LiveSnapshot,
	compareLive,
	datasetLive,
	initialSnapshot,
	matrixLive,
	overviewLive,
	probeLive,
	runDetailLive,
	runSummariesLive,
} from "./live";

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
}

/* ---------- HTTP adapter ---------- */

export const API_BASE: string = import.meta.env?.VITE_API_BASE ?? "";

type QueryParams = Record<string, string | number | boolean | undefined>;

function apiOrigin(): string {
	return typeof window !== "undefined"
		? window.location.origin
		: "http://localhost";
}

function apiUrl(path: string, params?: QueryParams): string {
	const url = new URL(`${API_BASE}${path}`, apiOrigin());
	for (const [key, value] of Object.entries(params ?? {})) {
		if (value !== undefined && value !== "")
			url.searchParams.set(key, String(value));
	}
	return url.toString();
}

async function apiError(response: Response, path: string): Promise<Error> {
	const body = (await response.json().catch(() => null)) as {
		error?: string;
	} | null;
	return new Error(
		`API ${response.status} ${path}: ${body?.error ?? response.statusText}`,
	);
}

async function apiGet<T>(path: string, params?: QueryParams): Promise<T> {
	const response = await fetch(apiUrl(path, params), {
		headers: { Accept: "application/json" },
	});
	if (!response.ok) throw await apiError(response, path);
	return (await response.json()) as T;
}

async function apiGetNullable<T>(
	path: string,
	params?: QueryParams,
): Promise<T | null> {
	const response = await fetch(apiUrl(path, params), {
		headers: { Accept: "application/json" },
	});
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

async function liveAcceptanceFor(probeId: string): Promise<{
	datasetRef: string;
	probeHash: string;
	view: AcceptanceView;
}> {
	const probe = await apiGetNullable<ProbeDetail>(
		`/api/probes/${encodeURIComponent(probeId)}`,
	);
	if (!probe) throw new Error(`API 404: probe "${probeId}" not found`);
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
				try {
					const controller = new AbortController();
					const timeout = setTimeout(() => controller.abort(), 2_000);
					const response = await fetch(apiUrl("/api/health"), {
						headers: { Accept: "application/json" },
						signal: controller.signal,
					});
					clearTimeout(timeout);
					const health = response.ok
						? ((await response.json()) as { ok?: boolean })
						: null;
					if (health?.ok === true) {
						setMode("live");
						return httpApi;
					}
					setMode("mocks");
					return loadMockApi();
				} catch {
					setMode("mocks");
					return loadMockApi();
				}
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

const refreshSubscribers = new Set<() => void>();

export function refreshAll(): void {
	for (const sub of refreshSubscribers) sub();
}

function useLiveData<T>(
	loader: () => Promise<T>,
	deps: readonly unknown[],
	isLive: (data: T) => boolean,
): AsyncState<T> {
	const [snap, setSnap] = useState<LiveSnapshot<T>>(initialSnapshot<T>);
	const loaderRef = useRef(loader);
	loaderRef.current = loader;
	const isLiveRef = useRef(isLive);
	isLiveRef.current = isLive;
	const pollerRef = useRef<LivePoller<T> | null>(null);
	const depsKey = JSON.stringify(deps);

	// biome-ignore lint/correctness/useExhaustiveDependencies: depsKey is the intentional entity/query key — a change resets the poller; loader/isLive are read through refs so every poll uses the latest closure.
	useEffect(() => {
		const poller = new LivePoller<T>({
			load: () => loaderRef.current(),
			isLive: (data) => isLiveRef.current(data),
			onChange: setSnap,
			hidden: () => document.hidden,
		});
		pollerRef.current = poller;
		poller.start();
		const onFocus = () => {
			if (!document.hidden) poller.refresh();
		};
		window.addEventListener("focus", onFocus);
		document.addEventListener("visibilitychange", onFocus);
		const onBusRefresh = () => poller.refresh();
		refreshSubscribers.add(onBusRefresh);
		return () => {
			poller.dispose();
			pollerRef.current = null;
			window.removeEventListener("focus", onFocus);
			document.removeEventListener("visibilitychange", onFocus);
			refreshSubscribers.delete(onBusRefresh);
		};
	}, [depsKey]);

	const reload = useCallback(() => pollerRef.current?.refresh(true), []);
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
			setError(err instanceof Error ? err : new Error(String(err)));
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
				setError(err instanceof Error ? err : new Error(String(err)));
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
				setError(err instanceof Error ? err : new Error(String(err)));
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
				setError(err instanceof Error ? err : new Error(String(err)));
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
				setError(err instanceof Error ? err : new Error(String(err)));
				return false;
			} finally {
				setPending(false);
			}
		},
		[],
	);
	return { pending, error, act };
}
