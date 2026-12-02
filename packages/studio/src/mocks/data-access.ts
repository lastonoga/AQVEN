import {
	RUN_STATUSES,
	type ReportKind,
	type RunKind,
	type RunStatus,
	isOneOf,
} from "@aqven/db/enums";
import type {
	CompareResult,
	DatasetDetail,
	DatasetSummary,
	Freshness,
	GoldenBinding,
	GoldenSetItem,
	GoldenSetVersion,
	MatrixConfigOptions,
	OverviewData,
	Paginated,
	ProbeDetail,
	ProbeVersion,
	RunConfigOptions,
	RunDetail,
	RunSummary,
	StabilityReport,
} from "@aqven/shared";
/**
 * Studio data-access layer — typed async client (contract of the future
 * JSON endpoints, component-architecture §6) + thin React hooks.
 *
 * Pattern per studio-stack-research.md §5 (24.11.2026): static typed TS
 * fixtures + typed async client + thin hooks. No TanStack Query / MSW at
 * this stage — they slot on top of `api` later without component changes.
 *
 * Switch (Phase D): VITE_STUDIO_MOCKS=1 → fixtures, =0 → live HTTP adapter,
 * unset → AUTO (/api/health probe; mocks only as the dev fallback). The HTTP
 * adapter targets the Phase B/C runtime JSON API (packages/runtime/src/api,
 * same-origin /api via the vite proxy → :4174). Components must import hooks
 * from here, never fixtures directly.
 *
 * Hooks are LIVE (owner @507/@527): stale-while-revalidate + adaptive polling
 * ONLY while entities are in progress (research-states-density §A.4/§A.5),
 * focus/visibility refetch, silence → «status might be out of date».
 *
 * The mock NEVER launches runs or stabilize — launch configs carry the
 * smoke gate and the owner-acceptance gate as data (project rule).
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
} from "../lib/live";
import type {
	CompareScenario,
	DatasetScenario,
	GoldenScenario,
	MatrixScenario,
	ProbeScenario,
	RunScenario,
	VersionDiff,
} from "./fixtures";

type FixturesModule = typeof import("./fixtures");
let fixturesPromise: Promise<FixturesModule> | null = null;
const loadFixtures = (): Promise<FixturesModule> => {
	if (!fixturesPromise) {
		fixturesPromise = import("./fixtures");
	}
	return fixturesPromise;
};

/* ---------- lazy blob inflation ----------
   Large journal texts (step io, prompts, result artifacts, dataset previews)
   live in real-blobs.json and load ON DEMAND (dynamic import → separate
   chunk), keeping the base snapshot lean. Fixtures mark them as {__blob}. */

let blobsPromise: Promise<Record<string, string>> | null = null;
const loadBlobs = (): Promise<Record<string, string>> => {
	if (!blobsPromise) {
		blobsPromise = import("./real-blobs.json").then(
			(m) => m.default as Record<string, string>,
		);
	}
	return blobsPromise;
};

async function inflate<T>(value: T): Promise<T> {
	const blobs = await loadBlobs();
	const walk = (v: unknown): unknown => {
		if (Array.isArray(v)) return v.map(walk);
		if (v && typeof v === "object") {
			const o = v as Record<string, unknown>;
			if (typeof o.__blob === "string") {
				const text = blobs[o.__blob];
				if (text == null) return null;
				try {
					return JSON.parse(text);
				} catch {
					return text;
				}
			}
			return Object.fromEntries(
				Object.entries(o).map(([k, x]) => [k, walk(x)]),
			);
		}
		return v;
	};
	return walk(value) as T;
}

/* ---------- query contracts (future endpoint params) ---------- */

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

export type GoldenSetData = {
	versions: GoldenSetVersion[];
	items: GoldenSetItem[];
};

/* Owner acceptance entity (Phase C API, owner §8.5). Shapes mirror
   packages/runtime/src/api/acceptance.ts (AcceptanceView) and the journal
   AcceptanceRecord — studio types them locally to stay runtime-independent. */
export type AcceptanceRecordView = {
	reviewer: string;
	acceptedAt: string;
	rationale: string;
	smokeRunId: string;
};
export type AcceptanceView = {
	probeId: string;
	probeHash: string;
	datasetRef: string;
	accepted: boolean;
	record: AcceptanceRecordView | null;
	latestSmoke: { runId: string; status: string; startedAt: string } | null;
};
export type AcceptSmokeInput = {
	dataset?: string;
	smokeRunId?: string;
	reviewer: string;
	rationale: string;
};

/* Ownership/alive evidence for in-progress runs (gap #15). Shape mirrors
   packages/runtime/src/api/control.ts (RunControlStatus) — studio types it
   locally to stay runtime-independent. */
export type RunControlStatus = {
	runId: string;
	probeId: string;
	status: string;
	startedAt: string;
	matrixId: string | null;
	ownership: "ui" | "external";
	alive: boolean;
	pid: number | null;
	orphan: boolean;
};

/** StudioApi — the contract the real runtime JSON endpoints will implement. */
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
	/** R49: recompute is an immediate action (POST), never a drawer. */
	recompute(
		reportKind: ReportKind,
		id: string,
	): Promise<{ computedAt: string }>;
	/** Owner acceptance gate (§8.5): read the record for probe_hash+dataset. */
	getAcceptance(
		probeId: string,
		query: { dataset: string; probeHash?: string },
	): Promise<AcceptanceView>;
	/** Write path: record the owner's smoke acceptance (§8.5). */
	acceptSmoke(
		probeId: string,
		input: AcceptSmokeInput,
	): Promise<AcceptanceRecordView>;
	/** Ownership/alive evidence for in-progress runs (gap #15). */
	getRunControl(): Promise<RunControlStatus[]>;
	/** Launch JSON contracts (gap #14, §8.5): POST run/stabilize. The server
	 *  validates (400) and gates smoke + owner acceptance (403 + disabledReason)
	 *  BEFORE any spawn. The mock NEVER launches (project rule). */
	launchRun(probeId: string, config: RunConfigOptions): Promise<LaunchResult>;
	launchMatrix(
		probeId: string,
		config: MatrixConfigOptions,
	): Promise<LaunchResult>;
	/** Run-control actions (gap #15): ownership/alive checked server-side;
	 *  external/orphaned runs are refused with an honest disabledReason (409). */
	runAction(
		runId: string,
		action: RunActionName,
		body?: { restart?: boolean; stepId?: string },
	): Promise<{ runId: string; action: string }>;
}

/** Launch response (api/launch.ts LaunchResult). runId resolves once the CLI
 *  process journals its start; matrixIdPreview is the auto-gen form preview. */
export type LaunchResult = {
	launchId: string;
	pid: number;
	runId: string | null;
	matrixIdPreview?: string;
};
export type RunActionName = "stop" | "resume" | "replay" | "pause" | "unpause";

/* R49: mock recompute log — `${kind}:${id}` → computedAt. Reads apply it, so
   the action visibly refreshes the report (mock server state, not a fake UI). */
const recomputeLog = new Map<string, string>();

function applyRecompute<T extends { freshness?: Freshness | null }>(
	entity: T | null,
	kind: ReportKind,
	id: string,
): T | null {
	const at = recomputeLog.get(`${kind}:${id}`);
	if (!at || !entity) return entity;
	return {
		...entity,
		freshness: entity.freshness
			? {
					...entity.freshness,
					state: "fresh",
					computedAt: at,
					staleReasons: undefined,
				}
			: entity.freshness,
	};
}

/* ---------- mock adapter ---------- */

/* Mock acceptance log (§8.5): `${probeId}:${datasetRef}` → record. Reads
   apply it so accepting in mock mode visibly flips the gate (server-state
   simulation, same pattern as recomputeLog — never a fake UI toggle). */
const acceptanceLog = new Map<string, AcceptanceRecordView>();

function mockAcceptanceView(
	fx: FixturesModule,
	probeId: string,
	dataset: string,
	probeHash?: string,
): AcceptanceView {
	const record = acceptanceLog.get(`${probeId}:${dataset}`) ?? null;
	const gate = fx.REAL.smokeGate;
	return {
		probeId,
		probeHash: probeHash ?? gate?.probeHash ?? "",
		datasetRef: dataset,
		accepted: record != null,
		record,
		latestSmoke: gate
			? { runId: gate.id, status: gate.status, startedAt: gate.at }
			: null,
	};
}

const MOCK_DELAY_MS = 100;
const delay = (ms: number = MOCK_DELAY_MS): Promise<void> =>
	new Promise((resolve) => {
		setTimeout(resolve, ms);
	});

function filterRuns(runs: RunSummary[], query?: RunQuery): RunSummary[] {
	let out = runs;
	if (query?.status?.length)
		out = out.filter((r) => query.status?.includes(r.status));
	if (query?.kind) out = out.filter((r) => r.kind === query.kind);
	if (query?.q) {
		const q = query.q.toLowerCase();
		out = out.filter(
			(r) =>
				r.id.toLowerCase().includes(q) || r.shortId.toLowerCase().includes(q),
		);
	}
	if (query?.regressionsOnly)
		out = out.filter(
			(r) => r.coverage != null && r.coverage.matched < r.coverage.total * 0.95,
		);
	return out;
}

/** Generic compare for arbitrary pairs (the real pair uses the full fixture). */
function genericCompare(
	fx: FixturesModule,
	a: RunSummary,
	b: RunSummary,
	scenario: CompareScenario,
): CompareResult {
	if (
		(a.id === fx.RUN_B_ID && b.id === fx.RUN_A_ID) ||
		scenario === "guard"
	) {
		return fx.compareResult(scenario);
	}
	const sameHash = a.probeHash === b.probeHash;
	const comparableHeadline =
		a.headline.value != null && b.headline.value != null;
	const sameHeadlineSource = a.headline.source === b.headline.source;
	const likeForLikeHeadline = comparableHeadline && sameHeadlineSource;
	const delta = likeForLikeHeadline
		? (b.headline.value as number) - (a.headline.value as number)
		: 0;
	const covA = a.coverage?.matched ?? 0;
	const covB = b.coverage?.matched ?? 0;
	return {
		a,
		b,
		comparability: {
			sameDataset: a.datasetLabel === b.datasetLabel,
			sameGolden: true,
			sameHash,
			guards: sameHash
				? []
				: [
						`probe_hash A (${a.probeHash}) ≠ B (${b.probeHash}) — quality delta is not trustworthy`,
					],
		},
		verdict: !sameHash
			? {
					tone: "warning",
					sentence:
						"Comparison in question: runs on different definition versions.",
				}
			: !comparableHeadline
				? {
						tone: "neutral",
						sentence: "Headline metric unavailable for comparison.",
					}
				: !sameHeadlineSource
					? {
							tone: "neutral",
							sentence: `Headline metric changed: ${a.headline.label} ${a.headline.value} (${a.headline.source}) → ${b.headline.label} ${b.headline.value} (${b.headline.source})`,
						}
					: delta > 0
						? {
								tone: "success",
								sentence: `More ${b.headline.label.toLowerCase()}: ${a.headline.value} → ${b.headline.value} (+${delta}).`,
							}
						: delta < 0
							? {
									tone: "warning",
									sentence: `Fewer ${b.headline.label.toLowerCase()}: ${a.headline.value} → ${b.headline.value} (${delta}).`,
								}
							: {
									tone: "neutral",
									sentence: "No change in the headline metric.",
								},
		counters: { improved: Math.max(0, delta), regressed: Math.max(0, -delta) },
		checkFlips: Math.abs(a.checks.matched - b.checks.matched),
		changedSteps: 7,
		metricsAB: [
			...(comparableHeadline
				? sameHeadlineSource
					? [
							{
								name: a.headline.source,
								a: a.headline.value as number,
								b: b.headline.value as number,
								delta,
							},
						]
					: [
							{
								name: a.headline.source,
								a: a.headline.value as number,
								b: null,
								delta: null,
							},
							{
								name: b.headline.source,
								a: null,
								b: b.headline.value as number,
								delta: null,
							},
						]
				: []),
			{
				name: "infrastructure.cost",
				a: a.costUsd,
				b: b.costUsd,
				delta: Math.round((b.costUsd - a.costUsd) * 10000) / 10000,
				invert: true,
				origin: "infrastructure",
			},
		],
		goldenAB: [
			{ measure: "matched", a: covA, b: covB, delta: covB - covA },
			{
				measure: "missing",
				a: (a.coverage?.total ?? 0) - covA,
				b: (b.coverage?.total ?? 0) - covB,
				delta: covA - covB,
			},
		],
		itemDiff: {
			removed: 0,
			added: Math.max(0, delta),
			moved: 0,
			unchanged: likeForLikeHeadline
				? Math.min(a.headline.value as number, b.headline.value as number)
				: 0,
			rows: [],
		},
		stepDiffs: [],
		resultDiffCount: Math.abs(delta) * 12,
	};
}

const mockApi: StudioApi = {
	async getOverview(query) {
		await delay();
		const fx = await loadFixtures();
		return fx.overviewData(query?.page ?? 1, query?.perPage ?? 10);
	},
	async getProbe(id, scenario) {
		await delay();
		const fx = await loadFixtures();
		const probed = applyRecompute(
			fx.probeDetailScenario(id, scenario ?? "done-fresh"),
			"run_golden",
			id,
		);
		/* A recomputed report is no longer stale — the verdict follows the data. */
		if (
			recomputeLog.has(`run_golden:${id}`) &&
			probed?.headline?.sentence.startsWith("Report is stale")
		) {
			return {
				...probed,
				headline:
					fx.probeDetailScenario(id, "done-fresh")?.headline ?? probed.headline,
			};
		}
		return probed;
	},
	async listProbeRuns(probeId, query) {
		await delay();
		const fx = await loadFixtures();
		const runs =
			probeId === "zone.clean-dedup"
				? fx.ZONE_RUNS
				: (fx.OTHER_RUNS[probeId] ?? []);
		return fx.paginate(
			filterRuns(runs, query),
			query?.page ?? 1,
			query?.perPage ?? 10,
		);
	},
	async getProbeVersions(probeId) {
		await delay();
		const fx = await loadFixtures();
		return probeId === "zone.clean-dedup"
			? fx.PROBE_VERSIONS
			: fx.PROBE_VERSIONS.slice(0, 8);
	},
	async getVersionDiff(_probeId, hash) {
		await delay();
		const fx = await loadFixtures();
		return fx.versionDiff(hash);
	},
	async getRun(id, scenario) {
		await delay();
		const fx = await loadFixtures();
		const run = applyRecompute(
			await inflate(fx.findRunDetail(id, scenario ?? "done-fresh")),
			"run_golden",
			id,
		);
		const at = recomputeLog.get(`run_golden:${id}`);
		if (run && at && run.goldenReport) {
			return {
				...run,
				goldenReport: {
					...run.goldenReport,
					reportState: "fresh",
					computedAt: at,
					staleReasons: undefined,
				},
			};
		}
		return run;
	},
	async getCompare(a, b, scenario) {
		await delay();
		const fx = await loadFixtures();
		const ra = fx.findRun(a);
		const rb = fx.findRun(b);
		if (!ra || !rb) return null;
		return genericCompare(fx, ra, rb, scenario ?? "comparable");
	},
	async getMatrix(id, scenario) {
		await delay();
		const fx = await loadFixtures();
		const base =
			id === fx.MATRIX_ID_10
				? fx.matrixScenario(scenario ?? "done-fresh")
				: id === fx.MATRIX_ID_3
					? fx.matrixScenario(
							scenario === "no-data" || scenario === "queued"
								? scenario
								: "done-stale",
						)
					: id === fx.MATRIX_ID_NOGOLDEN
						? fx.matrixScenario("no-golden")
						: null;
		const recomputed = applyRecompute(base, "matrix", id);
		if (
			recomputeLog.has(`matrix:${id}`) &&
			recomputed?.headline?.sentence.startsWith("Report is stale")
		) {
			/* Verdict follows THIS matrix's data, not another scenario's. */
			const ari = recomputed.partitionReport?.ari.mean;
			return {
				...recomputed,
				headline: {
					tone: "info",
					sentence: `Report recomputed from ${recomputed.rollup.done} finished runs${ari != null ? ` (grouping ARI ${ari.toFixed(3)})` : ""}.`,
				},
			};
		}
		return recomputed;
	},
	async getGoldenBinding(probeId, scenario) {
		await delay();
		const fx = await loadFixtures();
		if (scenario) return fx.GOLDEN_BINDINGS[scenario];
		return (
			fx.probeDefinition(probeId)?.golden ?? fx.GOLDEN_BINDINGS["no-binding"]
		);
	},
	async getGoldenSet() {
		await delay();
		const fx = await loadFixtures();
		return {
			versions: fx.GOLDEN_SET_VERSIONS,
			items: fx.GOLDEN_SET_ITEMS,
		};
	},
	async listDatasets(query) {
		await delay();
		const fx = await loadFixtures();
		let items = fx.DATASETS;
		if (query?.type) items = items.filter((d) => d.type === query.type);
		if (query?.q) {
			const q = query.q.toLowerCase();
			items = items.filter(
				(d) =>
					d.label.toLowerCase().includes(q) || d.ref.toLowerCase().includes(q),
			);
		}
		return fx.paginate(items, query?.page ?? 1, query?.perPage ?? 10);
	},
	async getDataset(ref, scenario) {
		await delay();
		const fx = await loadFixtures();
		return inflate(fx.datasetDetail(ref, scenario ?? "present"));
	},
	async getRunConfig(probeId, kind) {
		await delay();
		const fx = await loadFixtures();
		const opts = fx.runConfigOptions(kind);
		const record = acceptanceLog.get(`${probeId}:${opts.datasetRef}`);
		return record
			? { ...opts, ownerAcceptance: { accepted: true, record } }
			: opts;
	},
	async getMatrixConfig(probeId) {
		await delay();
		const fx = await loadFixtures();
		const opts = fx.matrixConfigOptions();
		const record = acceptanceLog.get(`${probeId}:${opts.datasetRef}`);
		return record
			? { ...opts, ownerAcceptance: { accepted: true, record } }
			: opts;
	},
	async getAcceptance(probeId, query) {
		await delay();
		const fx = await loadFixtures();
		return mockAcceptanceView(fx, probeId, query.dataset, query.probeHash);
	},
	async acceptSmoke(probeId, input) {
		/* Mock POST: records the acceptance; subsequent config reads flip the
		   gate. The mock still NEVER launches a run. */
		await delay(400);
		const fx = await loadFixtures();
		const gate = fx.REAL.smokeGate;
		const dataset = input.dataset ?? fx.DATASET_REF;
		const record: AcceptanceRecordView = {
			reviewer: input.reviewer,
			acceptedAt: new Date().toISOString(),
			rationale: input.rationale,
			smokeRunId: input.smokeRunId ?? gate?.id ?? "",
		};
		acceptanceLog.set(`${probeId}:${dataset}`, record);
		return record;
	},
	async recompute(reportKind, id) {
		/* Mock POST: re-derives the saved report (no LLM run) and records the
		   new computedAt; subsequent reads return the fresh report. */
		await delay(400);
		const computedAt = new Date().toISOString();
		recomputeLog.set(`${reportKind}:${id}`, computedAt);
		return { computedAt };
	},
	async getRunControl() {
		await delay();
		const fx = await loadFixtures();
		/* Mock: fixture in-progress runs are owned by the (simulated) UI
		   launcher and alive — the orphan variant is live-API data. */
		const runs = [...fx.ZONE_RUNS, ...Object.values(fx.OTHER_RUNS).flat()];
		return runs
			.filter((r) => r.status === "running" || r.status === "evaluating")
			.map((r) => ({
				runId: r.id,
				probeId: r.probeId,
				status: r.status,
				startedAt: r.startedAt,
				matrixId: r.matrixId,
				ownership: "ui" as const,
				alive: true,
				pid: null,
				orphan: false,
			}));
	},
	async launchRun() {
		/* Project rule: the mock NEVER launches runs or stabilize. The drawer
		   keeps Launch disabled in mock mode with this honest reason. */
		await delay(200);
		throw new Error(
			"Mock mode — the mock never launches runs (project rule); use the live API.",
		);
	},
	async launchMatrix() {
		await delay(200);
		throw new Error(
			"Mock mode — the mock never launches a stability matrix (project rule); use the live API.",
		);
	},
	async runAction(_runId, action) {
		await delay(200);
		throw new Error(
			`Mock mode — run ${action} requires the live API (no process is signalled or relaunched in mocks).`,
		);
	},
};

/* ---------- HTTP adapter (Phase B/C: runtime JSON API, packages/runtime/src/api) ----------
   Requests go to same-origin /api (vite proxy → http://localhost:4174);
   VITE_API_BASE overrides the origin. P1 read endpoints, the acceptance
   entity (GET/POST, Phase C), recompute (POST, gap #13), version-diff
   (R39, #5/#6), the journal golden-set (#17), launch (gap #14: POST run/
   stabilize, server-gated) and run-control actions (gap #15) are live.
   RunConfig/MatrixConfig are composed client-side from the REAL probe +
   acceptance endpoints (gate data is real; form defaults mirror the CLI). */

const API_BASE: string = import.meta.env?.VITE_API_BASE ?? "";

type QueryParams = Record<string, string | number | boolean | undefined>;

function apiUrl(path: string, params?: QueryParams): string {
	const url = new URL(`${API_BASE}${path}`, window.location.origin);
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

/** 404 → null (entity absent), other errors throw. */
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

/** Real gate data for the config forms, composed from probe + acceptance. */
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

const httpApi: StudioApi = {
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
		/* Gap #13: real persisted-report recompute (no new runs; embedder
		   gated server-side). The POST resolves when the report is saved;
		   useRecompute then refreshes every mounted hook. */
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

/* ---------- adapter resolution (Phase D) ----------
   VITE_STUDIO_MOCKS=1 → fixtures; =0 → live API; unset → AUTO: probe
   /api/health once, live when the API answers, mocks as the dev fallback.
   The choice is cached for the page lifetime; useApiMode() exposes it. */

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

export function resolveApi(): Promise<StudioApi> {
	if (!apiPromise) {
		apiPromise = (async () => {
			const flag = import.meta.env?.VITE_STUDIO_MOCKS;
			if (flag === "1") {
				setMode("mocks");
				return mockApi;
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
				const live = health?.ok === true;
				setMode(live ? "live" : "mocks");
				return live ? httpApi : mockApi;
			} catch {
				setMode("mocks");
				return mockApi;
			}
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

/* ---------- scenario resolution (dev state switching via ?scenario=) ---------- */

/**
 * State variants are DATA. A screen can pass an explicit scenario, or the
 * dev URL param ?scenario=<id> is used when it belongs to the screen's
 * union; otherwise the normal state. No dev switcher UI in production.
 */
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

/* ---------- live hooks (Phase D: polling only while in progress) ---------- */

export type AsyncState<T> = LiveSnapshot<T> & {
	/** SWR refetch (explicit: restarts the silence window, keeps data). */
	reload: () => void;
};

/* Global refresh bus: after a write action (recompute/acceptance) every
   mounted hook refetches once — no page reload, no duplicate pollers. */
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
		/* Refetch when the tab/window regains focus (§A.4): one shot, never
		   a duplicate poller; polling itself resumes only if data is live. */
		const onFocus = () => {
			if (!document.hidden) poller.refresh();
		};
		window.addEventListener("focus", onFocus);
		document.addEventListener("visibilitychange", onFocus);
		const unsubscribe = () => {
			refreshSubscribers.delete(onBusRefresh);
		};
		const onBusRefresh = () => poller.refresh();
		refreshSubscribers.add(onBusRefresh);
		return () => {
			poller.dispose();
			pollerRef.current = null;
			window.removeEventListener("focus", onFocus);
			document.removeEventListener("visibilitychange", onFocus);
			unsubscribe();
		};
	}, [depsKey]);

	const reload = useCallback(() => pollerRef.current?.refresh(true), []);
	return { ...snap, reload };
}

/** Empty-id guard: no request for an absent entity (drawers mount closed). */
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

/** Version diff (R39) — null hash = drawer closed, no request. */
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
		/* Gate data can flip after an acceptance POST — the bus refetches. */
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

/** Ownership/alive evidence for in-progress runs (gap #15): polls while any
 *  run is in progress; an empty list (all settled/finalized) is static. */
export function useRunControl(): AsyncState<RunControlStatus[]> {
	return useLiveData(
		() => resolveApi().then((api) => api.getRunControl()),
		["runControl"],
		(list) => list.length > 0,
	);
}

/** R49: immediate recompute action — pending flag for the button, no drawer.
 *  Failures (embedder gate, in-flight conflict, absent report — gap #13
 *  endpoint live) are surfaced as data, never an unhandled rejection;
 *  success refreshes ALL mounted hooks without a page reload. */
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

/** Owner acceptance write path (§8.5, Phase C): record + refresh the gates. */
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

/** Launch write path (gap #14, §8.5): POST run/stabilize. Server-side gates
 *  (smoke + owner acceptance) refuse with 403 + reason BEFORE any spawn; the
 *  error is surfaced as data in the drawer. Success refreshes every mounted
 *  hook so the new running run appears without a page reload. The mock adapter
 *  never launches — the drawer keeps Launch disabled in mock mode. */
export function useLaunch(): {
	pending: boolean;
	error: Error | null;
	launchRun: (probeId: string, config: RunConfigOptions) => Promise<boolean>;
	launchMatrix: (
		probeId: string,
		config: MatrixConfigOptions,
	) => Promise<boolean>;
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
	return { pending, error, launchRun, launchMatrix };
}

/** Run-control actions (gap #15): stop/resume/replay/pause/unpause. The server
 *  checks ownership/alive and refuses external/orphaned runs with an honest
 *  409 disabledReason — surfaced as data, never a fake success. */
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
