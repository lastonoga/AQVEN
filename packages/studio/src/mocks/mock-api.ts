import {
	CONTROLLER_LOG_COMPONENTS,
	CONTROLLER_LOG_LEVELS,
	type ReportKind,
} from "@aqven/db/enums";
import {
	type AcceptanceRecordView,
	type AcceptanceView,
	type CompareResult,
	type Freshness,
	type PipelineAcceptanceRecordView,
	type RunSummary,
	StudioApiError,
} from "@aqven/shared";
import type { CompareScenario, RunQuery, StudioApi } from "../lib/api";
import { statusMeta } from "../lib/tones";
import {
	DATASETS,
	DATASET_REF,
	GOLDEN_BINDINGS,
	GOLDEN_SET_ITEMS,
	GOLDEN_SET_VERSIONS,
	MATRIX_ID_3,
	MATRIX_ID_10,
	MATRIX_ID_NOGOLDEN,
	OTHER_RUNS,
	PROBE_ID,
	PROBE_VERSIONS,
	REAL,
	RUN_A_ID,
	RUN_B_ID,
	ZONE_RUNS,
	compareResult,
	datasetDetail,
	findRun,
	findRunDetail,
	matrixConfigOptions,
	matrixScenario,
	overviewData,
	paginate,
	probeDefinition,
	probeDetailScenario,
	runConfigOptions,
	versionDiff,
} from "./fixtures";

/* ---------- lazy blob inflation ---------- */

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

const acceptanceLog = new Map<string, AcceptanceRecordView>();
const pipelineAcceptanceLog = new Map<string, PipelineAcceptanceRecordView>();
const mockNotesLog = new Map<
	string,
	Array<{ kind: "human"; text: string; at: string }>
>();
const approvedGoldenSetIds = new Set<string>();

function mockAcceptanceView(
	probeId: string,
	dataset: string,
	probeHash?: string,
): AcceptanceView {
	const record = acceptanceLog.get(`${probeId}:${dataset}`) ?? null;
	const gate = REAL.smokeGate;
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

function genericCompare(
	a: RunSummary,
	b: RunSummary,
	scenario: CompareScenario,
): CompareResult {
	if ((a.id === RUN_B_ID && b.id === RUN_A_ID) || scenario === "guard") {
		return compareResult(scenario);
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
			unchanged: likeForLikeHeadline
				? Math.min(a.headline.value as number, b.headline.value as number)
				: 0,
			moved: 0,
			rows: [],
		},
		stepDiffs: [],
		resultDiffCount: Math.abs(delta) * 12,
	};
}

export const mockApi: StudioApi = {
	async getPulse() {
		await delay();
		const allRuns = [...ZONE_RUNS, ...Object.values(OTHER_RUNS).flat()];
		const runningRuns = allRuns.filter(
			(r) => statusMeta("run", r.status).live === true,
		).length;
		const recomputeStamp =
			recomputeLog.size > 0
				? Array.from(recomputeLog.entries())
						.map(([k, v]) => `${k}@${v}`)
						.join(",")
				: "0";
		const acceptanceStamp =
			acceptanceLog.size > 0
				? Array.from(acceptanceLog.entries())
						.map(([k, v]) => `${k}@${v.acceptedAt}`)
						.join(",")
				: "0";
		return {
			ok: true,
			dataVersion: 1 + recomputeLog.size + acceptanceLog.size,
			stamps: {
				runs: `mock-runs:${allRuns.length}:${runningRuns}:${acceptanceStamp}`,
				pipelines: "mock-pipelines:0",
				batches: "mock-batches:0",
				hitl: "mock-hitl:0",
				reports: `mock-reports:${recomputeStamp}`,
				definitions: `mock-defs:${PROBE_VERSIONS[0]?.hash ?? "0"}`,
			},
			active: {
				runningRuns,
				runningPipelines: 0,
				waitingBatchPipelines: 0,
				activeBatches: 0,
				suspendedHitl: 0,
			},
			serverTime: "2026-01-01T00:00:00.000Z",
		};
	},
	async getOverview(query) {
		await delay();
		return overviewData(query?.page ?? 1, query?.perPage ?? 10);
	},
	async getProbe(id, scenario) {
		await delay();
		const probed = applyRecompute(
			probeDetailScenario(id, scenario ?? "done-fresh"),
			"run_golden",
			id,
		);
		if (
			recomputeLog.has(`run_golden:${id}`) &&
			probed?.headline?.sentence.startsWith("Report is stale")
		) {
			return {
				...probed,
				headline:
					probeDetailScenario(id, "done-fresh")?.headline ?? probed.headline,
			};
		}
		return probed;
	},
	async listProbeRuns(probeId, query) {
		await delay();
		const runs = probeId === PROBE_ID ? ZONE_RUNS : (OTHER_RUNS[probeId] ?? []);
		return paginate(
			filterRuns(runs, query),
			query?.page ?? 1,
			query?.perPage ?? 10,
		);
	},
	async getProbeVersions(probeId) {
		await delay();
		return probeId === PROBE_ID ? PROBE_VERSIONS : PROBE_VERSIONS.slice(0, 8);
	},
	async getVersionDiff(_probeId, hash) {
		await delay();
		return versionDiff(hash);
	},
	async getRun(id, scenario) {
		await delay();
		const run = applyRecompute(
			await inflate(findRunDetail(id, scenario ?? "done-fresh")),
			"run_golden",
			id,
		);
		const extraNotes = run ? (mockNotesLog.get(run.id) ?? []) : [];
		const runWithNotes =
			run && extraNotes.length > 0
				? { ...run, notes: [...extraNotes, ...run.notes] }
				: run;
		const at = recomputeLog.get(`run_golden:${id}`);
		if (runWithNotes && at && runWithNotes.goldenReport) {
			return {
				...runWithNotes,
				goldenReport: {
					...runWithNotes.goldenReport,
					reportState: "fresh",
					computedAt: at,
					staleReasons: undefined,
				},
			};
		}
		return runWithNotes;
	},
	async getCompare(a, b, scenario) {
		await delay();
		const ra = findRun(a);
		const rb = findRun(b);
		if (!ra || !rb) return null;
		return genericCompare(ra, rb, scenario ?? "comparable");
	},
	async getMatrix(id, scenario) {
		await delay();
		const base =
			id === MATRIX_ID_10
				? matrixScenario(scenario ?? "done-fresh")
				: id === MATRIX_ID_3
					? matrixScenario(
							scenario === "no-data" || scenario === "queued"
								? scenario
								: "done-stale",
						)
					: id === MATRIX_ID_NOGOLDEN
						? matrixScenario("no-golden")
						: null;
		const recomputed = applyRecompute(base, "matrix", id);
		if (
			recomputeLog.has(`matrix:${id}`) &&
			recomputed?.headline?.sentence.startsWith("Report is stale")
		) {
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
		const base = scenario
			? GOLDEN_BINDINGS[scenario]
			: (probeDefinition(probeId)?.golden ?? GOLDEN_BINDINGS["no-binding"]);
		if (base.goldenId && approvedGoldenSetIds.has(base.goldenId)) {
			return { ...base, status: "approved" };
		}
		return base;
	},
	async getGoldenSet() {
		await delay();
		return { versions: GOLDEN_SET_VERSIONS, items: GOLDEN_SET_ITEMS };
	},
	async listDatasets(query) {
		await delay();
		let items = DATASETS;
		if (query?.type) items = items.filter((d) => d.type === query.type);
		if (query?.q) {
			const q = query.q.toLowerCase();
			items = items.filter(
				(d) =>
					d.label.toLowerCase().includes(q) || d.ref.toLowerCase().includes(q),
			);
		}
		return paginate(items, query?.page ?? 1, query?.perPage ?? 10);
	},
	async getDataset(ref, scenario) {
		await delay();
		return inflate(datasetDetail(ref, scenario ?? "present"));
	},
	async getRunConfig(probeId, kind) {
		await delay();
		const opts = runConfigOptions(kind);
		const record = acceptanceLog.get(`${probeId}:${opts.datasetRef}`);
		return record
			? { ...opts, ownerAcceptance: { accepted: true, record } }
			: opts;
	},
	async getMatrixConfig(probeId) {
		await delay();
		const opts = matrixConfigOptions();
		const record = acceptanceLog.get(`${probeId}:${opts.datasetRef}`);
		return record
			? { ...opts, ownerAcceptance: { accepted: true, record } }
			: opts;
	},
	async getAcceptance(probeId, query) {
		await delay();
		return mockAcceptanceView(probeId, query.dataset, query.probeHash);
	},
	async acceptSmoke(probeId, input) {
		await delay(400);
		const gate = REAL.smokeGate;
		const dataset = input.dataset ?? DATASET_REF;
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
		await delay(400);
		const computedAt = new Date().toISOString();
		recomputeLog.set(`${reportKind}:${id}`, computedAt);
		return { computedAt };
	},
	async getRunControl() {
		await delay();
		const runs = [...ZONE_RUNS, ...Object.values(OTHER_RUNS).flat()];
		return runs
			.filter((r) => statusMeta("run", r.status).live === true)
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
		await delay(200);
		throw new StudioApiError(
			501,
			"Mock mode — the mock never launches runs (project rule); use the live API.",
			{ code: "studio_mock_unsupported" },
		);
	},
	async launchMatrix() {
		await delay(200);
		throw new StudioApiError(
			501,
			"Mock mode — the mock never launches a stability matrix (project rule); use the live API.",
			{ code: "studio_mock_unsupported" },
		);
	},
	async runAction(_runId, action) {
		await delay(200);
		throw new StudioApiError(
			501,
			`Mock mode — run ${action} requires the live API (no process is signalled or relaunched in mocks).`,
			{ code: "studio_mock_unsupported" },
		);
	},
	async listPipelines() {
		await delay();
		return [];
	},
	async getPipeline() {
		await delay();
		return null;
	},
	async getPipelineRun() {
		await delay();
		return null;
	},
	async getHitlNotifications() {
		await delay();
		return { totalPending: 0, items: [] };
	},
	async resumePipelineHitl() {
		await delay(200);
		throw new StudioApiError(
			501,
			"Mock mode — HITL resume requires the live API (no workflow is resumed in mocks).",
			{ code: "studio_mock_unsupported" },
		);
	},
	async resumeRunHitl() {
		await delay(200);
		throw new StudioApiError(
			501,
			"Mock mode — HITL resume requires the live API (no workflow is resumed in mocks).",
			{ code: "studio_mock_unsupported" },
		);
	},
	async getControllerStatus() {
		await delay();
		return {
			ok: false,
			running: false,
		};
	},
	async listControllerJobs() {
		await delay();
		return [];
	},
	async getControllerLogs(query) {
		await delay();
		return {
			items: [],
			total: 0,
			filteredTotal: 0,
			limit: query?.limit ?? 100,
			offset: query?.offset ?? 0,
			epochs: [],
			countsByLevel: Object.fromEntries(
				CONTROLLER_LOG_LEVELS.map((l) => [l, 0]),
			),
			countsByComponent: Object.fromEntries(
				CONTROLLER_LOG_COMPONENTS.map((c) => [c, 0]),
			),
			logFileTail: [],
		};
	},
	async reconcileController() {
		await delay(200);
		throw new StudioApiError(
			501,
			"Mock mode — controller reconciliation requires the live API.",
			{ code: "studio_mock_unsupported" },
		);
	},
	async controllerLifecycle(action) {
		await delay(200);
		throw new StudioApiError(
			501,
			`Mock mode — controller ${action} requires the live API.`,
			{ code: "studio_mock_unsupported" },
		);
	},
	async setControllerJobDesiredState(_jobId, desiredState) {
		await delay(200);
		throw new StudioApiError(
			501,
			`Mock mode — job ${desiredState} requires the live API.`,
			{ code: "studio_mock_unsupported" },
		);
	},
	async retryControllerJob() {
		await delay(200);
		throw new StudioApiError(
			501,
			"Mock mode — retrying an orchestrator job requires the live API.",
			{ code: "studio_mock_unsupported" },
		);
	},
	async pausePipelineRun() {
		await delay(200);
		throw new StudioApiError(
			501,
			"Mock mode — pausing a pipeline campaign requires the live API.",
			{ code: "studio_mock_unsupported" },
		);
	},
	async resumePausedPipelineRun() {
		await delay(200);
		throw new StudioApiError(
			501,
			"Mock mode — resuming a paused pipeline campaign requires the live API.",
			{ code: "studio_mock_unsupported" },
		);
	},
	async recoverPipelineBatches() {
		await delay(200);
		throw new StudioApiError(
			501,
			"Mock mode — recovering pipeline batches requires the live API.",
			{ code: "studio_mock_unsupported" },
		);
	},
	async getPipelineAcceptance(pipelineId, query) {
		await delay();
		const record =
			pipelineAcceptanceLog.get(`${pipelineId}:${query.dataset}`) ?? null;
		return {
			pipelineId,
			pipelineHash: query.pipelineHash ?? "",
			datasetRef: query.dataset,
			accepted: record != null,
			record,
			latestSmoke: null,
			datasetItemsTotal: DATASETS[0] ? 10 : null,
		};
	},
	async acceptPipelineSmoke(pipelineId, input) {
		await delay(300);
		const dataset = input.dataset ?? DATASET_REF;
		const record: PipelineAcceptanceRecordView = {
			reviewer: input.reviewer,
			rationale: input.rationale,
			acceptedAt: new Date().toISOString(),
			smokePipelineRunId: input.smokePipelineRunId ?? "mock-smoke",
		};
		pipelineAcceptanceLog.set(`${pipelineId}:${dataset}`, record);
		return record;
	},
	async launchPipeline() {
		await delay(200);
		throw new StudioApiError(
			501,
			"Mock mode — the mock never launches pipeline campaigns (project rule); use the live API.",
			{ code: "studio_mock_unsupported" },
		);
	},
	async stopPipelineRun() {
		await delay(200);
		throw new StudioApiError(
			501,
			"Mock mode — stopping a pipeline campaign requires the live API.",
			{ code: "studio_mock_unsupported" },
		);
	},
	async recomputeEvaluation(scope, id) {
		await delay(300);
		const computedAt = new Date().toISOString();
		return {
			scope,
			id,
			recomputedRuns: 1,
			recomputedStages: scope === "pipeline_run" ? 1 : 0,
			promotedRuns: 0,
			computedAt,
		};
	},
	async addRunNote(runId, text) {
		await delay(200);
		const createdAt = new Date().toISOString();
		const list = mockNotesLog.get(runId) ?? [];
		list.unshift({ kind: "human", text, at: createdAt });
		mockNotesLog.set(runId, list);
		return {
			noteId: `mock-note-${list.length}`,
			runId,
			kind: "human",
			text,
			createdAt,
		};
	},
	async approveGoldenSet(goldenId) {
		await delay(250);
		approvedGoldenSetIds.add(goldenId);
		return { goldenId, status: "approved" };
	},
};
