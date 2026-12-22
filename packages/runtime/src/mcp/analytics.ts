/**
 * High-level, 100% domain-agnostic MCP analytics, evaluation, comparison,
 * step-query, history, and note handlers.
 *
 * Replaces ad-hoc SQLite queries and `.aqven/runs/*` inspection scripts with
 * bounded, paginated, multi-dimensional MCP responses.
 */

import { existsSync } from "node:fs";
import path from "node:path";
import { createPlatformDb, createPlatformReadDb } from "@aqven/db";
import { Journal } from "@aqven/journal";
import type {
	MetricContract,
	MetricPolarity,
	MetricTarget,
} from "@aqven/shared";
import type { Client } from "@libsql/client";
import { parseContractMetrics } from "../api/journal";
import { probeContractSnapshot } from "../contract-snapshot";
import { withHotImportScope } from "../hot-import";
import { PROBE_DIR_CANDIDATES } from "../journal-read/commands";
import { decodeStoredBody, envelope, storedJson } from "../journal-read/dto";
import { JournalCliError, invalidArgument } from "../journal-read/errors";
import { readFullStepBody } from "../journal-read/inspection";
import {
	getMatrixSummary,
	getRun,
	getStoredStabilityReport,
	listChecks,
	listMetrics,
	listNotes,
	listRuns,
	listSteps,
	parseUsageSummary,
} from "../journal-read/model";
import { resolveJournalId } from "../journal-read/prefix";
import { discoverProbes } from "../registry";
import { queryJsonValue } from "./query";

type AnyRecord = Record<string, unknown>;

async function withReadDb<T>(
	dbUrl: string | undefined,
	fn: (client: Client) => Promise<T>,
): Promise<T> {
	const client = await createPlatformReadDb(dbUrl);
	try {
		return await fn(client);
	} finally {
		client.close();
	}
}

function durationMsOf(
	startedAt: string | null | undefined,
	finishedAt: string | null | undefined,
): number | null {
	if (!startedAt || !finishedAt) return null;
	const a = Date.parse(startedAt);
	const b = Date.parse(finishedAt);
	if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
	return Math.max(0, b - a);
}

/** Extract flat numeric key/value pairs from a metric's stored value across all 5 metric shapes. */
export function flattenNumericMetric(
	name: string,
	value: unknown,
): Record<string, number> {
	if (typeof value === "number" && Number.isFinite(value)) {
		return { [name]: value };
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	const obj = value as AnyRecord;
	// Ratio or wrapped scalar: `{ value: number | null, numerator?, denominator? }`
	if ("value" in obj) {
		if (typeof obj.value === "number" && Number.isFinite(obj.value)) {
			return { [name]: obj.value };
		}
		return {};
	}
	const out: Record<string, number> = {};
	// Distribution: `{ total: number, counts: Record<string, number> }`
	if (
		obj.counts &&
		typeof obj.counts === "object" &&
		!Array.isArray(obj.counts)
	) {
		if (typeof obj.total === "number" && Number.isFinite(obj.total)) {
			out[`${name}.total`] = obj.total;
		}
		for (const [ck, cv] of Object.entries(obj.counts as AnyRecord)) {
			if (typeof cv === "number" && Number.isFinite(cv)) {
				out[`${name}.counts.${ck}`] = cv;
			}
		}
		return out;
	}
	// Funnel: `{ stages: Array<{ stage: string, value: number }> }`
	if (Array.isArray(obj.stages)) {
		for (const st of obj.stages) {
			if (
				st &&
				typeof st === "object" &&
				typeof (st as AnyRecord).stage === "string" &&
				typeof (st as AnyRecord).value === "number" &&
				Number.isFinite((st as AnyRecord).value as number)
			) {
				out[`${name}.stage.${(st as AnyRecord).stage}`] = (st as AnyRecord)
					.value as number;
			}
		}
		return out;
	}
	// Stats (`mean, p50, p95, min, max, sum, count`) or custom flat numeric object
	for (const [k, v] of Object.entries(obj)) {
		if (typeof v === "number" && Number.isFinite(v)) {
			out[`${name}.${k}`] = v;
		}
	}
	return out;
}

const LIVE_CONTRACTS_CACHE_TTL_MS = 2_500;
const liveContractsByDirCache = new Map<
	string,
	{ expiresAt: number; pending: Promise<Map<string, MetricContract[]>> }
>();

function resolveCandidateProbesDirs(explicit?: string): string[] {
	if (explicit) {
		const dir = path.resolve(explicit);
		return existsSync(dir) ? [dir] : [];
	}
	if (process.env.PROBE_DIR) {
		const dir = path.resolve(process.env.PROBE_DIR);
		return existsSync(dir) ? [dir] : [];
	}
	const dirs: string[] = [];
	for (const candidate of PROBE_DIR_CANDIDATES) {
		const dir = path.resolve(candidate);
		if (existsSync(dir)) dirs.push(dir);
	}
	return dirs;
}

async function loadLiveProbeMetricContracts(
	probeId: string,
	probesDir?: string,
): Promise<MetricContract[]> {
	const dirs = resolveCandidateProbesDirs(probesDir);
	const now = Date.now();
	for (const dir of dirs) {
		let entry = liveContractsByDirCache.get(dir);
		if (!entry || now >= entry.expiresAt) {
			const pending = withHotImportScope((importer) =>
				discoverProbes(dir, { importer }),
			)
				.then(({ result: registry }) => {
					const map = new Map<string, MetricContract[]>();
					for (const [id, loaded] of registry.probes.entries()) {
						const snap = probeContractSnapshot(loaded.definition);
						if (snap?.metrics) {
							map.set(id, snap.metrics);
						}
					}
					return map;
				})
				.catch(() => new Map<string, MetricContract[]>());
			entry = { expiresAt: now + LIVE_CONTRACTS_CACHE_TTL_MS, pending };
			liveContractsByDirCache.set(dir, entry);
		}
		const map = await entry.pending;
		const hit = map.get(probeId);
		if (hit && hit.length > 0) return hit;
	}
	return [];
}

function mergeMetricContract(
	base: MetricContract | undefined,
	fallback: MetricContract,
): MetricContract {
	if (!base) return { ...fallback };
	return {
		name: base.name,
		...(base.kind !== undefined
			? { kind: base.kind }
			: fallback.kind !== undefined
				? { kind: fallback.kind }
				: {}),
		...(base.unit !== undefined
			? { unit: base.unit }
			: fallback.unit !== undefined
				? { unit: fallback.unit }
				: {}),
		...(base.polarity !== undefined
			? { polarity: base.polarity }
			: fallback.polarity !== undefined
				? { polarity: fallback.polarity }
				: {}),
		...(base.target !== undefined
			? { target: base.target }
			: fallback.target !== undefined
				? { target: fallback.target }
				: {}),
		...(base.primary !== undefined
			? { primary: base.primary }
			: fallback.primary !== undefined
				? { primary: fallback.primary }
				: {}),
		...(base.desc !== undefined
			? { desc: base.desc }
			: fallback.desc !== undefined
				? { desc: fallback.desc }
				: {}),
		...(base.formula !== undefined
			? { formula: base.formula }
			: fallback.formula !== undefined
				? { formula: fallback.formula }
				: {}),
		...(base.headlineKey !== undefined
			? { headlineKey: base.headlineKey }
			: fallback.headlineKey !== undefined
				? { headlineKey: fallback.headlineKey }
				: {}),
	};
}

async function loadMetricContractsMap(
	client: Client,
	probeId: string,
	probeHash?: string,
	probesDir?: string,
): Promise<Map<string, MetricContract>> {
	const map = new Map<string, MetricContract>();
	const applyList = (list: MetricContract[]) => {
		for (const item of list) {
			map.set(item.name, mergeMetricContract(map.get(item.name), item));
		}
	};

	if (probeHash) {
		const exactRow = (
			await client.execute({
				sql: `SELECT CAST(content_json AS BLOB) AS content_json,
				             typeof(content_json) AS content_json_storage
				      FROM definitions WHERE kind = 'probe' AND hash = ? LIMIT 1`,
				args: [probeHash],
			})
		).rows[0];
		if (exactRow) {
			const parsed = storedJson(
				decodeStoredBody(exactRow.content_json, exactRow.content_json_storage),
			);
			applyList(parseContractMetrics(parsed));
		}
	}

	const latestRow = (
		await client.execute({
			sql: `SELECT CAST(content_json AS BLOB) AS content_json,
			             typeof(content_json) AS content_json_storage
			      FROM definitions WHERE kind = 'probe' AND id = ?
			      ORDER BY rowid DESC LIMIT 1`,
			args: [probeId],
		})
	).rows[0];
	if (latestRow) {
		const parsed = storedJson(
			decodeStoredBody(latestRow.content_json, latestRow.content_json_storage),
		);
		applyList(parseContractMetrics(parsed));
	}

	// Live probe definition fallback: fills missing metadata or newly added
	// `$0`-recomputed metrics on historical `probe_hash` runs.
	if (probesDir || process.env.PROBE_DIR || map.size === 0) {
		applyList(await loadLiveProbeMetricContracts(probeId, probesDir));
	}

	return map;
}

const STATS_LOCATION_SUFFIXES = new Set([
	"mean",
	"p50",
	"p95",
	"min",
	"max",
	"sum",
]);

function lookupFlattenedContract(
	contracts: Map<string, MetricContract>,
	key: string,
): Partial<MetricContract> {
	const exact = contracts.get(key);
	if (exact) return exact;
	const dot = key.lastIndexOf(".");
	if (dot > 0) {
		const parent = contracts.get(key.slice(0, dot));
		const suffix = key.slice(dot + 1);
		if (parent && STATS_LOCATION_SUFFIXES.has(suffix)) {
			return {
				...(parent.kind ? { kind: parent.kind } : {}),
				...(parent.unit ? { unit: parent.unit } : {}),
				...(parent.polarity ? { polarity: parent.polarity } : {}),
				...(parent.desc ? { desc: parent.desc } : {}),
			};
		}
	}
	return {};
}

function isDeltaImproved(
	delta: number | null,
	polarity: MetricPolarity | undefined,
): boolean | null {
	if (delta === null || delta === 0 || !polarity || polarity === "neutral") {
		return null;
	}
	return polarity === "higher" ? delta > 0 : delta < 0;
}

function meetsMetricTarget(
	value: number | null,
	target: number | MetricTarget | undefined,
): boolean | null {
	if (value === null || !Number.isFinite(value) || target === undefined) {
		return null;
	}
	if (typeof target === "number") {
		return Math.abs(value - target) <= 1e-9;
	}
	if (target.min !== undefined && value < target.min - 1e-9) return false;
	if (target.max !== undefined && value > target.max + 1e-9) return false;
	return true;
}

function extractScalarOrRatioValue(value: unknown): number | null {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (value && typeof value === "object" && !Array.isArray(value)) {
		const v = (value as AnyRecord).value;
		if (typeof v === "number" && Number.isFinite(v)) return v;
	}
	return null;
}

function enrichMetricItem(
	item: { name: string; value: unknown },
	contracts: Map<string, MetricContract>,
): AnyRecord {
	const c = contracts.get(item.name);
	if (!c) return item;
	const numeric = extractScalarOrRatioValue(item.value);
	const targetMet = meetsMetricTarget(numeric, c.target);
	return {
		...item,
		...(c.kind !== undefined ? { kind: c.kind } : {}),
		...(c.unit !== undefined ? { unit: c.unit } : {}),
		...(c.polarity !== undefined ? { polarity: c.polarity } : {}),
		...(c.target !== undefined ? { target: c.target } : {}),
		...(c.primary ? { primary: true } : {}),
		...(c.desc !== undefined ? { desc: c.desc } : {}),
		...(c.formula !== undefined ? { formula: c.formula } : {}),
		...(targetMet !== null ? { targetMet } : {}),
	};
}

function round4(n: number): number {
	return Math.round(n * 10000) / 10000;
}

function summarizeNumbers(values: number[]) {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const sum = sorted.reduce((acc, v) => acc + v, 0);
	const mid = Math.floor(sorted.length / 2);
	const p50 =
		sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
	return {
		count: sorted.length,
		min: round4(sorted[0]),
		mean: round4(sum / sorted.length),
		p50: round4(p50),
		max: round4(sorted[sorted.length - 1]),
	};
}

/** Read a persisted `run_golden` report row if present. */
export async function getStoredRunGolden(
	client: Client,
	runId: string,
): Promise<{
	fingerprint: string;
	computedAt: string;
	report: AnyRecord;
} | null> {
	const res = await client.execute({
		sql: `SELECT fingerprint, report_json, computed_at
		      FROM stability_reports
		      WHERE scope_id = ? AND report_kind = 'run_golden'`,
		args: [runId],
	});
	const row = res.rows[0];
	if (!row) return null;
	const parsed = storedJson(row.report_json);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return null;
	}
	return {
		fingerprint: String(row.fingerprint),
		computedAt: String(row.computed_at),
		report: parsed as AnyRecord,
	};
}

export type RunGoldenSlice =
	| "summary"
	| "missing"
	| "runOnly"
	| "matched"
	| "fields"
	| "partition"
	| "confusion";

/** Project a persisted `run_golden` report into a bounded, high-signal slice. */
export function sliceRunGolden(
	stored: { fingerprint: string; computedAt: string; report: AnyRecord },
	slice: RunGoldenSlice,
	limit: number,
	offset: number,
) {
	const r = stored.report;
	const totals = (r.totals as AnyRecord | undefined) ?? {};
	const rows = Array.isArray(r.rows) ? (r.rows as AnyRecord[]) : [];
	const runOnly = Array.isArray(r.runOnly) ? (r.runOnly as AnyRecord[]) : [];
	const fields = Array.isArray(r.fields) ? (r.fields as AnyRecord[]) : [];
	const confusionMatrices = Array.isArray(r.confusionMatrices)
		? r.confusionMatrices
		: [];
	const partition = (r.partition as AnyRecord | null | undefined) ?? null;

	const missingRows = rows.filter((x) => x.matched === false);
	const matchedRows = rows.filter((x) => x.matched === true);

	const meta = {
		fingerprint: stored.fingerprint,
		computedAt: stored.computedAt,
		goldenTarget: r.goldenTarget ?? null,
		embeddingModel: r.embeddingModel ?? null,
		totals,
	};

	if (slice === "summary") {
		const moved = Array.isArray(partition?.moved) ? partition.moved : [];
		return {
			...meta,
			fields,
			confusionMatrices,
			partition: partition
				? {
						status: partition.status ?? null,
						ari: partition.ari ?? null,
						f1: partition.f1 ?? null,
						degenerate: partition.degenerate ?? false,
						runClusters: partition.runClusters ?? null,
						goldenClusters: partition.goldenClusters ?? null,
						movedCount: moved.length,
						missingCount: Array.isArray(partition.missing)
							? partition.missing.length
							: 0,
					}
				: null,
			counts: {
				missing: missingRows.length,
				runOnly: runOnly.length,
				matched: matchedRows.length,
			},
		};
	}

	if (slice === "fields") {
		return { ...meta, fields };
	}
	if (slice === "confusion") {
		return { ...meta, confusionMatrices };
	}
	if (slice === "partition") {
		const moved = Array.isArray(partition?.moved)
			? (partition.moved as AnyRecord[])
			: [];
		const pageItems = moved.slice(offset, offset + limit);
		return {
			...meta,
			partition: partition
				? {
						status: partition.status ?? null,
						ari: partition.ari ?? null,
						f1: partition.f1 ?? null,
						degenerate: partition.degenerate ?? false,
						runClusters: partition.runClusters ?? null,
						goldenClusters: partition.goldenClusters ?? null,
						moved: pageItems,
						movedPage: {
							limit,
							...(offset > 0 ? { offset } : {}),
							returned: pageItems.length,
							total: moved.length,
							hasMore: offset + pageItems.length < moved.length,
						},
					}
				: null,
		};
	}

	const list =
		slice === "missing"
			? missingRows
			: slice === "runOnly"
				? runOnly
				: matchedRows;
	const pageItems = list.slice(offset, offset + limit);
	return {
		...meta,
		slice,
		items: pageItems,
		page: {
			limit,
			...(offset > 0 ? { offset } : {}),
			returned: pageItems.length,
			total: list.length,
			hasMore: offset + pageItems.length < list.length,
		},
	};
}

/** Read persisted `run_golden` slice for `aqven_run_get` when `"golden"` is selected. */
export async function readRunGoldenSlice(options: {
	dbUrl?: string;
	runId: string;
	slice: RunGoldenSlice;
	limit: number;
	offset: number;
}) {
	return withReadDb(options.dbUrl, async (client) => {
		const run = await getRun(client, options.runId);
		const stored = await getStoredRunGolden(client, run.runId);
		if (!stored) return null;
		return sliceRunGolden(stored, options.slice, options.limit, options.offset);
	});
}

async function aggregateRunTelemetry(client: Client, runId: string) {
	const attRows = (
		await client.execute({
			sql: `SELECT attempt_id, step_row_id, stage, item_key, status,
			             model_requested, model_observed, error,
			             usage_json, error_details_json, duration_ms
			      FROM attempts WHERE run_id = ? ORDER BY attempt_seq`,
			args: [runId],
		})
	).rows;

	let ok = 0;
	let retried = 0;
	let error = 0;
	let runaway = 0;
	let costUsd = 0;
	let tokensIn = 0;
	let tokensOut = 0;
	const observedModels = new Set<string>();
	const observedProviders = new Set<string>();
	const failedAttempts: AnyRecord[] = [];
	const attemptsByStepRow = new Map<
		string,
		{ count: number; costUsd: number; failed: number }
	>();

	for (const r of attRows) {
		const status = String(r.status);
		if (status === "ok") ok++;
		else if (status === "retried") retried++;
		else if (status === "error") error++;

		const usage = parseUsageSummary(r.usage_json);
		costUsd += usage.costUsd ?? 0;
		tokensIn += usage.tokensIn ?? 0;
		tokensOut += usage.tokensOut ?? 0;

		const rawUsage = storedJson(r.usage_json) as AnyRecord | null;
		const finishReason =
			typeof rawUsage?.finishReason === "string"
				? rawUsage.finishReason
				: typeof (rawUsage?.raw as AnyRecord | undefined)?.finishReason ===
						"string"
					? String((rawUsage?.raw as AnyRecord).finishReason)
					: null;
		if (finishReason === "length") runaway++;

		if (r.model_observed) observedModels.add(String(r.model_observed));
		const provider =
			typeof (rawUsage?.raw as AnyRecord | undefined)?.provider === "string"
				? String((rawUsage?.raw as AnyRecord).provider)
				: null;
		if (provider) observedProviders.add(provider);

		if (r.step_row_id) {
			const sid = String(r.step_row_id);
			const prev = attemptsByStepRow.get(sid) ?? {
				count: 0,
				costUsd: 0,
				failed: 0,
			};
			prev.count++;
			prev.costUsd += usage.costUsd ?? 0;
			if (status !== "ok") prev.failed++;
			attemptsByStepRow.set(sid, prev);
		}

		if (
			status === "error" ||
			status === "retried" ||
			finishReason === "length"
		) {
			failedAttempts.push({
				attemptId: String(r.attempt_id),
				stage: r.stage ? String(r.stage) : null,
				itemKey: r.item_key ? String(r.item_key) : null,
				status,
				finishReason,
				modelObserved: r.model_observed ? String(r.model_observed) : null,
				providerObserved: provider,
				error: r.error ? String(r.error) : null,
				durationMs:
					r.duration_ms !== null && r.duration_ms !== undefined
						? Number(r.duration_ms)
						: null,
			});
		}
	}

	return {
		attempts: {
			total: attRows.length,
			ok,
			retried,
			error,
			runaway,
			costUsd: round4(costUsd),
			tokensIn,
			tokensOut,
			observedModels: [...observedModels].sort(),
			observedProviders: [...observedProviders].sort(),
		},
		failedAttempts,
		attemptsByStepRow,
	};
}

/**
 * `aqven_run_conclude` — consolidated, multi-dimensional run diagnosis kit:
 * metadata, checks, metrics, delta vs previous run, persisted Golden eval,
 * attempts/runaway summary, per-step rollup, and notes.
 */
export async function readRunConclude(options: {
	dbUrl?: string;
	probesDir?: string;
	runId: string;
	failedLimit: number;
	goldenLimit: number;
}) {
	return withReadDb(options.dbUrl, async (client) => {
		const run = await getRun(client, options.runId);
		const [
			checksCol,
			metricsCol,
			notesCol,
			stepsCol,
			telemetry,
			storedGolden,
			metricContracts,
		] = await Promise.all([
			listChecks(client, run.runId, 200),
			listMetrics(client, run.runId, 200),
			listNotes(client, run.runId, 100),
			listSteps(client, run.runId, 500),
			aggregateRunTelemetry(client, run.runId),
			getStoredRunGolden(client, run.runId),
			loadMetricContractsMap(
				client,
				run.probeId,
				run.probeHash,
				options.probesDir,
			),
		]);

		// Backfill live contracts if run has metrics missing from historical snapshot
		if (
			metricsCol.items.some((m) => !metricContracts.has(m.name)) &&
			!options.probesDir &&
			!process.env.PROBE_DIR
		) {
			const live = await loadLiveProbeMetricContracts(run.probeId);
			for (const item of live) {
				metricContracts.set(
					item.name,
					mergeMetricContract(metricContracts.get(item.name), item),
				);
			}
		}

		// Sort failed checks first
		const checks = [...checksCol.items].sort((a, b) => {
			if (a.status !== b.status) return a.status === "failed" ? -1 : 1;
			return a.name.localeCompare(b.name);
		});

		// Per-step rollup by stepId
		const stepRollupMap = new Map<
			string,
			{
				stepId: string;
				executions: number;
				failed: number;
				totalDurationMs: number;
				totalCostUsd: number;
				attempts: number;
			}
		>();
		for (const s of stepsCol.items) {
			const att = telemetry.attemptsByStepRow.get(s.stepRowId);
			const dur = durationMsOf(s.startedAt, s.finishedAt) ?? 0;
			const prev = stepRollupMap.get(s.stepId) ?? {
				stepId: s.stepId,
				executions: 0,
				failed: 0,
				totalDurationMs: 0,
				totalCostUsd: 0,
				attempts: 0,
			};
			prev.executions++;
			if (s.status !== "success") prev.failed++;
			prev.totalDurationMs += dur;
			prev.totalCostUsd = round4(prev.totalCostUsd + (att?.costUsd ?? 0));
			prev.attempts += att?.count ?? 0;
			stepRollupMap.set(s.stepId, prev);
		}

		// Previous completed run of the same probe for automatic delta
		const prevRow = (
			await client.execute({
				sql: `SELECT run_id, probe_hash, started_at, finished_at
				      FROM runs
				      WHERE probe_id = ? AND status = 'done' AND run_id != ? AND started_at < ?
				      ORDER BY started_at DESC LIMIT 1`,
				args: [run.probeId, run.runId, run.startedAt],
			})
		).rows[0];

		let deltaVsPrevious: AnyRecord | null = null;
		if (prevRow) {
			const prevRunId = String(prevRow.run_id);
			const [prevMetrics, prevChecks, prevTel] = await Promise.all([
				listMetrics(client, prevRunId, 200),
				listChecks(client, prevRunId, 200),
				aggregateRunTelemetry(client, prevRunId),
			]);
			const curFlat: Record<string, number> = {};
			for (const m of metricsCol.items) {
				Object.assign(curFlat, flattenNumericMetric(m.name, m.value));
			}
			const prevFlat: Record<string, number> = {};
			for (const m of prevMetrics.items) {
				Object.assign(prevFlat, flattenNumericMetric(m.name, m.value));
			}
			const metricDeltas: AnyRecord[] = [];
			for (const key of new Set([
				...Object.keys(curFlat),
				...Object.keys(prevFlat),
			])) {
				const a = prevFlat[key] ?? null;
				const b = curFlat[key] ?? null;
				const delta = a !== null && b !== null ? round4(b - a) : null;
				const meta = lookupFlattenedContract(metricContracts, key);
				const improved = isDeltaImproved(delta, meta.polarity);
				metricDeltas.push({
					name: key,
					previous: a,
					current: b,
					delta,
					...(meta.polarity ? { polarity: meta.polarity } : {}),
					...(meta.unit ? { unit: meta.unit } : {}),
					...(improved !== null ? { improved } : {}),
				});
			}
			const prevCheckMap = new Map(
				prevChecks.items.map((c) => [c.name, c.status]),
			);
			const checkFlips = checks
				.filter((c) => {
					const p = prevCheckMap.get(c.name);
					return p !== undefined && p !== c.status;
				})
				.map((c) => ({
					name: c.name,
					previous: prevCheckMap.get(c.name),
					current: c.status,
				}));
			deltaVsPrevious = {
				previousRunId: prevRunId,
				previousProbeHash: String(prevRow.probe_hash),
				sameHash: String(prevRow.probe_hash) === run.probeHash,
				costDeltaUsd: round4(
					telemetry.attempts.costUsd - prevTel.attempts.costUsd,
				),
				metricDeltas,
				checkFlips,
			};
		}

		// Golden eval summary + bounded missing/runOnly/moved previews
		let golden: AnyRecord | null = null;
		if (storedGolden) {
			const summary = sliceRunGolden(storedGolden, "summary", 0, 0);
			const missing = sliceRunGolden(
				storedGolden,
				"missing",
				options.goldenLimit,
				0,
			);
			const runOnly = sliceRunGolden(
				storedGolden,
				"runOnly",
				options.goldenLimit,
				0,
			);
			const partition = sliceRunGolden(
				storedGolden,
				"partition",
				options.goldenLimit,
				0,
			);
			golden = {
				...summary,
				missing: (missing as AnyRecord).items ?? [],
				runOnly: (runOnly as AnyRecord).items ?? [],
				partitionMoved:
					((partition as AnyRecord).partition as AnyRecord | null)?.moved ?? [],
			};
		}

		return envelope({
			run: {
				...run,
				durationMs: durationMsOf(run.startedAt, run.finishedAt),
			},
			checks: {
				total: checks.length,
				passed: checks.filter((c) => c.status === "passed").length,
				failed: checks.filter((c) => c.status === "failed").length,
				items: checks,
			},
			metrics: metricsCol.items.map((m) =>
				enrichMetricItem(m, metricContracts),
			),
			attempts: telemetry.attempts,
			failedAttempts: telemetry.failedAttempts.slice(0, options.failedLimit),
			failedAttemptsTotal: telemetry.failedAttempts.length,
			stepsRollup: [...stepRollupMap.values()],
			golden,
			deltaVsPrevious,
			notes: notesCol.items,
		});
	});
}

/**
 * `aqven_run_compare` — side-by-side comparison of two runs across metrics,
 * checks, step durations/costs, and persisted Golden eval diffs.
 */
export async function readRunCompare(options: {
	dbUrl?: string;
	probesDir?: string;
	runA: string;
	runB: string;
	limit: number;
	offset: number;
}) {
	return withReadDb(options.dbUrl, async (client) => {
		const [a, b] = await Promise.all([
			getRun(client, options.runA),
			getRun(client, options.runB),
		]);
		const [
			checksA,
			checksB,
			metricsA,
			metricsB,
			stepsA,
			stepsB,
			telA,
			telB,
			goldenA,
			goldenB,
			contractsA,
			contractsB,
		] = await Promise.all([
			listChecks(client, a.runId, 200),
			listChecks(client, b.runId, 200),
			listMetrics(client, a.runId, 200),
			listMetrics(client, b.runId, 200),
			listSteps(client, a.runId, 500),
			listSteps(client, b.runId, 500),
			aggregateRunTelemetry(client, a.runId),
			aggregateRunTelemetry(client, b.runId),
			getStoredRunGolden(client, a.runId),
			getStoredRunGolden(client, b.runId),
			loadMetricContractsMap(client, a.probeId, a.probeHash, options.probesDir),
			loadMetricContractsMap(client, b.probeId, b.probeHash, options.probesDir),
		]);
		const mergedContracts = new Map<string, MetricContract>(contractsA);
		for (const [k, v] of contractsB.entries()) {
			mergedContracts.set(
				k,
				mergeMetricContract(v, mergedContracts.get(k) ?? v),
			);
		}
		if (
			[...metricsA.items, ...metricsB.items].some(
				(m) => !mergedContracts.has(m.name),
			) &&
			!options.probesDir &&
			!process.env.PROBE_DIR
		) {
			for (const pid of new Set([a.probeId, b.probeId])) {
				for (const item of await loadLiveProbeMetricContracts(pid)) {
					mergedContracts.set(
						item.name,
						mergeMetricContract(mergedContracts.get(item.name), item),
					);
				}
			}
		}

		const durA = durationMsOf(a.startedAt, a.finishedAt);
		const durB = durationMsOf(b.startedAt, b.finishedAt);

		// Metrics diff
		const flatA: Record<string, number> = {};
		for (const m of metricsA.items)
			Object.assign(flatA, flattenNumericMetric(m.name, m.value));
		const flatB: Record<string, number> = {};
		for (const m of metricsB.items)
			Object.assign(flatB, flattenNumericMetric(m.name, m.value));
		const costDelta = round4(telB.attempts.costUsd - telA.attempts.costUsd);
		const durDelta = durA !== null && durB !== null ? durB - durA : null;
		const runawayDelta = telB.attempts.runaway - telA.attempts.runaway;
		const metricsAB = [
			...[...new Set([...Object.keys(flatA), ...Object.keys(flatB)])]
				.sort()
				.map((name) => {
					const va = flatA[name] ?? null;
					const vb = flatB[name] ?? null;
					const delta = va !== null && vb !== null ? round4(vb - va) : null;
					const meta = lookupFlattenedContract(mergedContracts, name);
					const improved = isDeltaImproved(delta, meta.polarity);
					return {
						name,
						a: va,
						b: vb,
						delta,
						...(meta.polarity ? { polarity: meta.polarity } : {}),
						...(meta.unit ? { unit: meta.unit } : {}),
						...(meta.target !== undefined ? { target: meta.target } : {}),
						...(improved !== null ? { improved } : {}),
					};
				}),
			{
				name: "infra.costUsd",
				a: telA.attempts.costUsd,
				b: telB.attempts.costUsd,
				delta: costDelta,
				polarity: "lower" as const,
				unit: "usd",
				...(isDeltaImproved(costDelta, "lower") !== null
					? { improved: isDeltaImproved(costDelta, "lower") }
					: {}),
			},
			{
				name: "infra.durationMs",
				a: durA,
				b: durB,
				delta: durDelta,
				polarity: "lower" as const,
				unit: "ms",
				...(isDeltaImproved(durDelta, "lower") !== null
					? { improved: isDeltaImproved(durDelta, "lower") }
					: {}),
			},
			{
				name: "infra.runawayAttempts",
				a: telA.attempts.runaway,
				b: telB.attempts.runaway,
				delta: runawayDelta,
				polarity: "lower" as const,
				unit: "count",
				...(isDeltaImproved(runawayDelta, "lower") !== null
					? { improved: isDeltaImproved(runawayDelta, "lower") }
					: {}),
			},
		];

		// Check flips
		const mapChecksA = new Map(checksA.items.map((c) => [c.name, c.status]));
		const mapChecksB = new Map(checksB.items.map((c) => [c.name, c.status]));
		const checkFlips: AnyRecord[] = [];
		for (const name of new Set([...mapChecksA.keys(), ...mapChecksB.keys()])) {
			const sa = mapChecksA.get(name) ?? null;
			const sb = mapChecksB.get(name) ?? null;
			if (sa !== sb) checkFlips.push({ name, a: sa, b: sb });
		}

		// Step diffs by stepId
		const aggregateSteps = (
			items: typeof stepsA.items,
			attByRow: typeof telA.attemptsByStepRow,
		) => {
			const map = new Map<
				string,
				{
					executions: number;
					failed: number;
					durationMs: number;
					costUsd: number;
				}
			>();
			for (const s of items) {
				const prev = map.get(s.stepId) ?? {
					executions: 0,
					failed: 0,
					durationMs: 0,
					costUsd: 0,
				};
				prev.executions++;
				if (s.status !== "success") prev.failed++;
				prev.durationMs += durationMsOf(s.startedAt, s.finishedAt) ?? 0;
				prev.costUsd = round4(
					prev.costUsd + (attByRow.get(s.stepRowId)?.costUsd ?? 0),
				);
				map.set(s.stepId, prev);
			}
			return map;
		};
		const sMapA = aggregateSteps(stepsA.items, telA.attemptsByStepRow);
		const sMapB = aggregateSteps(stepsB.items, telB.attemptsByStepRow);
		const stepDiffs = [...new Set([...sMapA.keys(), ...sMapB.keys()])].map(
			(stepId) => {
				const sa = sMapA.get(stepId) ?? null;
				const sb = sMapB.get(stepId) ?? null;
				return {
					stepId,
					a: sa,
					b: sb,
					durationDeltaMs: sa && sb ? sb.durationMs - sa.durationMs : null,
					costDeltaUsd: sa && sb ? round4(sb.costUsd - sa.costUsd) : null,
				};
			},
		);

		// Golden eval diff (if both runs have persisted run_golden reports)
		let goldenDiff: AnyRecord | null = null;
		if (goldenA && goldenB) {
			const ra = goldenA.report;
			const rb = goldenB.report;
			const ta = (ra.totals as AnyRecord | undefined) ?? {};
			const tb = (rb.totals as AnyRecord | undefined) ?? {};
			const numDelta = (key: string) => {
				const va = typeof ta[key] === "number" ? (ta[key] as number) : null;
				const vb = typeof tb[key] === "number" ? (tb[key] as number) : null;
				return {
					a: va,
					b: vb,
					delta: va !== null && vb !== null ? round4(vb - va) : null,
				};
			};
			const rowsA = Array.isArray(ra.rows) ? (ra.rows as AnyRecord[]) : [];
			const rowsB = Array.isArray(rb.rows) ? (rb.rows as AnyRecord[]) : [];
			const byIdA = new Map(
				rowsA.map((r) => [String(r.goldenId ?? r.goldenText ?? ""), r]),
			);
			const byIdB = new Map(
				rowsB.map((r) => [String(r.goldenId ?? r.goldenText ?? ""), r]),
			);
			const newlyMatched: AnyRecord[] = [];
			const newlyMissing: AnyRecord[] = [];
			for (const [id, rowB] of byIdB.entries()) {
				const rowA = byIdA.get(id);
				if (rowA?.matched === false && rowB.matched === true) {
					newlyMatched.push({
						goldenId: id,
						goldenText: rowB.goldenText ?? null,
					});
				} else if (rowA?.matched === true && rowB.matched === false) {
					newlyMissing.push({
						goldenId: id,
						goldenText: rowB.goldenText ?? null,
						failedFields: rowB.failedFields ?? [],
					});
				}
			}

			const partA = ra.partition as AnyRecord | null | undefined;
			const partB = rb.partition as AnyRecord | null | undefined;
			const partitionDelta =
				partA && partB
					? {
							ari: {
								a: partA.ari ?? null,
								b: partB.ari ?? null,
								delta:
									typeof partA.ari === "number" && typeof partB.ari === "number"
										? round4(partB.ari - partA.ari)
										: null,
							},
							f1: {
								a: partA.f1 ?? null,
								b: partB.f1 ?? null,
								delta:
									typeof partA.f1 === "number" && typeof partB.f1 === "number"
										? round4(partB.f1 - partA.f1)
										: null,
							},
						}
					: null;

			goldenDiff = {
				sameGoldenTarget: ra.goldenTarget === rb.goldenTarget,
				totals: {
					matched: numDelta("matched"),
					missing: numDelta("missing"),
					precision: numDelta("precision"),
					recall: numDelta("recall"),
					f1: numDelta("f1"),
					runOnlyClusters: numDelta("runOnlyClusters"),
					runOnlyLinked: numDelta("runOnlyLinked"),
					unlinkedRunOnly: numDelta("unlinkedRunOnly"),
				},
				partitionDelta,
				newlyMatchedCount: newlyMatched.length,
				newlyMissingCount: newlyMissing.length,
				newlyMatched: newlyMatched.slice(
					options.offset,
					options.offset + options.limit,
				),
				newlyMissing: newlyMissing.slice(
					options.offset,
					options.offset + options.limit,
				),
			};
		}

		return envelope({
			comparability: {
				sameProbe: a.probeId === b.probeId,
				sameDataset: a.datasetRef === b.datasetRef,
				sameHash: a.probeHash === b.probeHash,
				bothHaveGolden: Boolean(goldenA && goldenB),
			},
			a: {
				runId: a.runId,
				probeId: a.probeId,
				probeHash: a.probeHash,
				status: a.status,
				kind: a.kind,
				durationMs: durA,
				costUsd: telA.attempts.costUsd,
			},
			b: {
				runId: b.runId,
				probeId: b.probeId,
				probeHash: b.probeHash,
				status: b.status,
				kind: b.kind,
				durationMs: durB,
				costUsd: telB.attempts.costUsd,
			},
			metricsAB,
			checkFlips,
			stepDiffs,
			goldenDiff,
		});
	});
}

/**
 * Compute compact multi-dimensional slices for `aqven_matrix_get`
 * (`summary`, `metrics`, `flaky`, `intraRunSplits`) so agents never hit
 * `response_too_large` or resort to direct SQLite queries.
 */
export async function readMatrixSlices(options: {
	dbUrl?: string;
	probesDir?: string;
	matrixId: string;
	selectors: readonly string[];
	limit: number;
	offset: number;
	match?: string;
	minPresent?: number;
	maxPresent?: number;
}) {
	return withReadDb(options.dbUrl, async (client) => {
		const resolvedId = await resolveJournalId(
			client,
			"matrix",
			options.matrixId,
		);
		const summary = await getMatrixSummary(client, resolvedId);
		const wantsSummary = options.selectors.includes("summary");
		const wantsMetrics = options.selectors.includes("metrics");
		const wantsFlaky = options.selectors.includes("flaky");
		const wantsSplits = options.selectors.includes("intraRunSplits");

		const out: AnyRecord = { ...summary };
		let stored: Awaited<ReturnType<typeof getStoredStabilityReport>> | null =
			null;
		if (wantsSummary || wantsFlaky || wantsSplits) {
			try {
				stored = await getStoredStabilityReport(client, resolvedId);
			} catch {
				stored = null;
			}
		}

		const payload =
			stored?.payload && typeof stored.payload === "object"
				? (stored.payload as unknown as AnyRecord)
				: null;
		const report = (payload?.report as AnyRecord | undefined) ?? null;
		const goldenReport =
			(payload?.goldenReport as AnyRecord | undefined) ?? null;

		// Fetch runs in matrix when summary or metrics requested
		if (wantsSummary || wantsMetrics) {
			const runsCol = await listRuns(client, { matrix: resolvedId }, 200, 0);
			const probeId = summary.probeIds[0] ?? runsCol.items[0]?.probeId ?? "";
			const probeHash = runsCol.items[0]?.probeHash;
			const metricContracts =
				wantsMetrics && probeId
					? await loadMetricContractsMap(
							client,
							probeId,
							probeHash,
							options.probesDir,
						)
					: new Map<string, MetricContract>();
			const runsSummary: AnyRecord[] = [];
			const metricBuckets = new Map<
				string,
				Array<{ runId: string; value: number }>
			>();
			const ratioTotals = new Map<
				string,
				{ numeratorSum: number; denominatorSum: number }
			>();
			const checkBuckets = new Map<
				string,
				{ passed: number; failed: number; failedRunIds: string[] }
			>();

			for (const r of runsCol.items) {
				const [checks, metrics, tel, rg] = await Promise.all([
					listChecks(client, r.runId, 100),
					listMetrics(client, r.runId, 100),
					aggregateRunTelemetry(client, r.runId),
					getStoredRunGolden(client, r.runId),
				]);

				if (
					wantsMetrics &&
					probeId &&
					metrics.items.some((m) => !metricContracts.has(m.name)) &&
					!options.probesDir &&
					!process.env.PROBE_DIR
				) {
					for (const item of await loadLiveProbeMetricContracts(probeId)) {
						metricContracts.set(
							item.name,
							mergeMetricContract(metricContracts.get(item.name), item),
						);
					}
				}

				const failedChecks = checks.items
					.filter((c) => c.status === "failed")
					.map((c) => c.name);
				for (const c of checks.items) {
					const b = checkBuckets.get(c.name) ?? {
						passed: 0,
						failed: 0,
						failedRunIds: [],
					};
					if (c.status === "passed") b.passed++;
					else {
						b.failed++;
						b.failedRunIds.push(r.runId);
					}
					checkBuckets.set(c.name, b);
				}

				const flatMetrics: Record<string, number> = {};
				for (const m of metrics.items) {
					Object.assign(flatMetrics, flattenNumericMetric(m.name, m.value));
					if (
						m.value &&
						typeof m.value === "object" &&
						!Array.isArray(m.value) &&
						typeof (m.value as AnyRecord).numerator === "number" &&
						typeof (m.value as AnyRecord).denominator === "number"
					) {
						const rt = ratioTotals.get(m.name) ?? {
							numeratorSum: 0,
							denominatorSum: 0,
						};
						rt.numeratorSum += (m.value as AnyRecord).numerator as number;
						rt.denominatorSum += (m.value as AnyRecord).denominator as number;
						ratioTotals.set(m.name, rt);
					}
				}
				for (const [mk, mv] of Object.entries(flatMetrics)) {
					const arr = metricBuckets.get(mk) ?? [];
					arr.push({ runId: r.runId, value: mv });
					metricBuckets.set(mk, arr);
				}

				const rgTotals = (rg?.report?.totals as AnyRecord | undefined) ?? null;
				runsSummary.push({
					runId: r.runId,
					status: r.status,
					durationMs: durationMsOf(r.startedAt, r.finishedAt),
					costUsd: tel.attempts.costUsd,
					runawayAttempts: tel.attempts.runaway,
					checksFailed: failedChecks.length,
					failedCheckNames: failedChecks,
					goldenMatched: rgTotals?.matched ?? null,
					goldenTotal: rgTotals?.golden ?? null,
					goldenF1: rgTotals?.f1 ?? null,
				});
			}

			if (wantsSummary) {
				const partition = (report?.partition as AnyRecord | undefined) ?? null;
				const intraSplits = Array.isArray(report?.intraRunSplits)
					? report.intraRunSplits
					: [];
				out.summary = {
					reportState: stored ? "stored" : "not_computed",
					computedAt: stored?.computedAt ?? null,
					infra: report?.infra ?? null,
					repeatability: report
						? {
								runsTotal: report.runsTotal ?? null,
								passAt1: report.passAt1 ?? null,
								passAtM: report.passAtM ?? null,
								gap: report.gap ?? null,
								itemsTotal: report.itemsTotal ?? null,
								stableCount: report.stableCount ?? null,
								flakyCount: report.flakyCount ?? null,
								neverCount: report.neverCount ?? null,
								meanPairwiseSimilarity: report.meanPairwiseSimilarity ?? null,
								intraRunSplitsCount: intraSplits.length,
							}
						: null,
					fieldStability: report?.fieldStability ?? [],
					goldenSummary: goldenReport
						? {
								meanCoverage: goldenReport.meanCoverage ?? null,
								minCoverage: goldenReport.minCoverage ?? null,
								maxCoverage: goldenReport.maxCoverage ?? null,
								allRunsRate: goldenReport.allRunsRate ?? null,
								flakyCount: Array.isArray(goldenReport.flaky)
									? goldenReport.flaky.length
									: 0,
							}
						: null,
					partitionSummary: partition
						? {
								status: partition.status ?? null,
								ari: partition.ari ?? null,
								f1: partition.f1 ?? null,
							}
						: null,
					runsSummary,
				};
			}

			if (wantsMetrics) {
				out.metrics = {
					probeMetrics: [...metricBuckets.entries()]
						.sort(([a], [b]) => a.localeCompare(b))
						.map(([name, entries]) => {
							const meta = lookupFlattenedContract(metricContracts, name);
							const rt = ratioTotals.get(name);
							const pooledValue =
								rt && rt.denominatorSum > 0
									? round4(rt.numeratorSum / rt.denominatorSum)
									: undefined;
							const targetMetRuns =
								meta.target !== undefined
									? entries.filter(
											(e) => meetsMetricTarget(e.value, meta.target) === true,
										).length
									: undefined;
							return {
								name,
								...(meta.kind ? { kind: meta.kind } : {}),
								...(meta.unit ? { unit: meta.unit } : {}),
								...(meta.polarity ? { polarity: meta.polarity } : {}),
								...(meta.target !== undefined ? { target: meta.target } : {}),
								...(meta.primary ? { primary: true } : {}),
								...(meta.desc ? { desc: meta.desc } : {}),
								...(rt
									? {
											pooledValue: pooledValue ?? null,
											numeratorSum: rt.numeratorSum,
											denominatorSum: rt.denominatorSum,
										}
									: {}),
								...(targetMetRuns !== undefined
									? { targetMetRuns, evaluatedRuns: entries.length }
									: {}),
								stats: summarizeNumbers(entries.map((e) => e.value)),
								byRun: entries,
							};
						}),
					checks: [...checkBuckets.entries()]
						.sort(([a], [b]) => a.localeCompare(b))
						.map(([name, b]) => ({
							name,
							passed: b.passed,
							failed: b.failed,
							total: b.passed + b.failed,
							passRate:
								b.passed + b.failed > 0
									? round4(b.passed / (b.passed + b.failed))
									: null,
							failedRunIds: b.failedRunIds,
						})),
				};
			}
		}

		if (wantsFlaky) {
			const rawFlaky = Array.isArray(report?.flaky)
				? (report.flaky as AnyRecord[])
				: Array.isArray(payload?.itemAnalysis)
					? (payload.itemAnalysis as AnyRecord[]).filter(
							(it) =>
								typeof it.present === "number" &&
								typeof it.runs === "number" &&
								it.present > 0 &&
								it.present < it.runs,
						)
					: [];
			const needle = options.match?.trim().toLowerCase();
			const filtered = rawFlaky.filter((item) => {
				if (
					options.minPresent !== undefined &&
					typeof item.present === "number" &&
					item.present < options.minPresent
				) {
					return false;
				}
				if (
					options.maxPresent !== undefined &&
					typeof item.present === "number" &&
					item.present > options.maxPresent
				) {
					return false;
				}
				if (needle) {
					return JSON.stringify(item).toLowerCase().includes(needle);
				}
				return true;
			});
			const slice = filtered.slice(
				options.offset,
				options.offset + options.limit,
			);
			out.flaky = slice;
			out.flakyPage = {
				limit: options.limit,
				...(options.offset > 0 ? { offset: options.offset } : {}),
				returned: slice.length,
				total: filtered.length,
				hasMore: options.offset + slice.length < filtered.length,
			};
		}

		if (wantsSplits) {
			const rawSplits = Array.isArray(report?.intraRunSplits)
				? (report.intraRunSplits as AnyRecord[])
				: [];
			const needle = options.match?.trim().toLowerCase();
			const filtered = needle
				? rawSplits.filter((s) =>
						JSON.stringify(s).toLowerCase().includes(needle),
					)
				: rawSplits;
			const slice = filtered.slice(
				options.offset,
				options.offset + options.limit,
			);
			out.intraRunSplits = slice;
			out.intraRunSplitsPage = {
				limit: options.limit,
				...(options.offset > 0 ? { offset: options.offset } : {}),
				returned: slice.length,
				total: filtered.length,
				hasMore: options.offset + slice.length < filtered.length,
			};
		}

		return out;
	});
}

/**
 * `aqven_step_query` — search, slice, and project JSON payloads across all steps
 * of a run OR across a named step in every run of a matrix.
 */
export async function readStepQuery(options: {
	dbUrl?: string;
	cwd?: string;
	runId?: string;
	matrixId?: string;
	stepId?: string;
	part: "input" | "output";
	jsonPath?: string;
	match?: string;
	fields?: readonly string[];
	limit: number;
	offset: number;
}) {
	if (!options.runId && !options.matrixId) {
		throw invalidArgument(
			"Provide either runId or matrixId for aqven_step_query",
		);
	}
	if (options.runId && options.matrixId) {
		throw invalidArgument("Provide either runId or matrixId, not both");
	}

	return withReadDb(options.dbUrl, async (client) => {
		const targetRunIds: Array<{ runId: string; probeId: string }> = [];
		if (options.runId) {
			const run = await getRun(client, options.runId);
			targetRunIds.push({ runId: run.runId, probeId: run.probeId });
		} else if (options.matrixId) {
			const mid = await resolveJournalId(client, "matrix", options.matrixId);
			const runsCol = await listRuns(client, { matrix: mid }, 200, 0);
			for (const r of runsCol.items) {
				targetRunIds.push({ runId: r.runId, probeId: r.probeId });
			}
		}

		const results: AnyRecord[] = [];
		let stepsScanned = 0;

		for (const target of targetRunIds) {
			const stepRows = (
				await client.execute({
					sql: `SELECT step_row_id, step_id, status,
					             CAST(input_json AS BLOB) AS input_json,
					             typeof(input_json) AS input_json_storage,
					             CAST(output_json AS BLOB) AS output_json,
					             typeof(output_json) AS output_json_storage
					      FROM steps
					      WHERE run_id = ? ${options.stepId ? "AND step_id = ?" : ""}
					      ORDER BY started_at, step_row_id`,
					args: options.stepId
						? [target.runId, options.stepId]
						: [target.runId],
				})
			).rows;

			for (const row of stepRows) {
				stepsScanned++;
				const rawCol =
					options.part === "input" ? row.input_json : row.output_json;
				const storageCol =
					options.part === "input"
						? row.input_json_storage
						: row.output_json_storage;
				const decoded = decodeStoredBody(rawCol, storageCol);
				const fullBody = await readFullStepBody(
					String(row.step_row_id),
					decoded,
					target.probeId,
					options.cwd,
				);
				const parsed = storedJson(fullBody);
				if (parsed === null || parsed === undefined) continue;

				const q = queryJsonValue(parsed, {
					jsonPath: options.jsonPath,
					match: options.match,
					fields: options.fields,
					limit: options.limit,
					offset: options.offset,
				});
				if (q.total > 0) {
					results.push({
						runId: target.runId,
						stepRowId: String(row.step_row_id),
						stepId: String(row.step_id),
						status: String(row.status),
						totalMatched: q.total,
						hasMore: q.hasMore,
						items: q.items,
					});
				}
			}
		}

		return envelope({
			scope: options.runId
				? { runId: targetRunIds[0]?.runId }
				: { matrixId: options.matrixId, runCount: targetRunIds.length },
			stepId: options.stepId ?? null,
			part: options.part,
			jsonPath: options.jsonPath ?? null,
			match: options.match ?? null,
			stepsScanned,
			stepsMatched: results.length,
			results,
		});
	});
}

/**
 * `aqven_history` — iteration chain for a probe with metrics, checks, Golden
 * totals, and recorded notes.
 */
export async function readProbeHistory(options: {
	dbUrl?: string;
	probesDir?: string;
	probeId: string;
	limit: number;
	offset: number;
}) {
	return withReadDb(options.dbUrl, async (client) => {
		const [runsCol, metricContracts] = await Promise.all([
			listRuns(
				client,
				{ probe: options.probeId },
				options.limit,
				options.offset,
			),
			loadMetricContractsMap(
				client,
				options.probeId,
				undefined,
				options.probesDir,
			),
		]);
		const entries: AnyRecord[] = [];
		for (const r of runsCol.items) {
			const [checks, metrics, notes, tel, rg] = await Promise.all([
				listChecks(client, r.runId, 100),
				listMetrics(client, r.runId, 100),
				listNotes(client, r.runId, 50),
				aggregateRunTelemetry(client, r.runId),
				getStoredRunGolden(client, r.runId),
			]);
			entries.push({
				runId: r.runId,
				kind: r.kind,
				status: r.status,
				probeHash: r.probeHash,
				datasetRef: r.datasetRef,
				modelRequested: r.modelRequested,
				startedAt: r.startedAt,
				durationMs: durationMsOf(r.startedAt, r.finishedAt),
				costUsd: tel.attempts.costUsd,
				checksPassed: checks.items.filter((c) => c.status === "passed").length,
				checksFailed: checks.items.filter((c) => c.status === "failed").length,
				metrics: metrics.items.map((m) => enrichMetricItem(m, metricContracts)),
				goldenTotals: (rg?.report?.totals as AnyRecord | undefined) ?? null,
				notes: notes.items.map((n) => ({
					noteId: n.noteId,
					kind: n.kind,
					text: n.text,
					createdAt: n.createdAt,
				})),
			});
		}
		return envelope(entries, runsCol.page);
	});
}

function buildPolarDelta(
	name: string,
	va: number | null,
	vb: number | null,
	polarity: MetricPolarity | undefined,
	extra?: AnyRecord,
): AnyRecord {
	const delta = va !== null && vb !== null ? round4(vb - va) : null;
	const improved = isDeltaImproved(delta, polarity);
	return {
		name,
		a: va,
		b: vb,
		delta,
		...(polarity ? { polarity } : {}),
		...(improved !== null ? { improved } : {}),
		...extra,
	};
}

function extractNumericField(
	record: AnyRecord | null | undefined,
	key: string,
): number | null {
	if (!record) return null;
	const v = record[key];
	if (typeof v === "number" && Number.isFinite(v)) return v;
	if (v && typeof v === "object" && typeof (v as AnyRecord).mean === "number") {
		const m = (v as AnyRecord).mean as number;
		return Number.isFinite(m) ? m : null;
	}
	return null;
}

/**
 * `aqven_matrix_compare` — side-by-side comparison of two stability/variant
 * matrices across repeatability (`pass@1`, `pass^m`, `gap`), Golden coverage,
 * partition ARI/F1, infra cost/latency/retries, check pass rates, and every
 * probe metric (`pooledValue` for ratios, `mean` for scalar/stats/distributions)
 * with polarity-aware `improved` indicators.
 */
export async function readMatrixCompare(options: {
	dbUrl?: string;
	probesDir?: string;
	matrixA: string;
	matrixB: string;
}) {
	const [sliceA, sliceB] = await Promise.all([
		readMatrixSlices({
			dbUrl: options.dbUrl,
			probesDir: options.probesDir,
			matrixId: options.matrixA,
			selectors: ["summary", "metrics"],
			limit: 50,
			offset: 0,
		}),
		readMatrixSlices({
			dbUrl: options.dbUrl,
			probesDir: options.probesDir,
			matrixId: options.matrixB,
			selectors: ["summary", "metrics"],
			limit: 50,
			offset: 0,
		}),
	]);

	const sumA = (sliceA.summary as AnyRecord | undefined) ?? {};
	const sumB = (sliceB.summary as AnyRecord | undefined) ?? {};
	const repA = (sumA.repeatability as AnyRecord | null | undefined) ?? null;
	const repB = (sumB.repeatability as AnyRecord | null | undefined) ?? null;
	const goldA = (sumA.goldenSummary as AnyRecord | null | undefined) ?? null;
	const goldB = (sumB.goldenSummary as AnyRecord | null | undefined) ?? null;
	const partA = (sumA.partitionSummary as AnyRecord | null | undefined) ?? null;
	const partB = (sumB.partitionSummary as AnyRecord | null | undefined) ?? null;
	const infA = (sumA.infra as AnyRecord | null | undefined) ?? null;
	const infB = (sumB.infra as AnyRecord | null | undefined) ?? null;

	const repeatabilityAB =
		repA || repB
			? [
					buildPolarDelta(
						"passAt1",
						extractNumericField(repA, "passAt1"),
						extractNumericField(repB, "passAt1"),
						"higher",
					),
					buildPolarDelta(
						"passAtM",
						extractNumericField(repA, "passAtM"),
						extractNumericField(repB, "passAtM"),
						"higher",
					),
					buildPolarDelta(
						"gap",
						extractNumericField(repA, "gap"),
						extractNumericField(repB, "gap"),
						"lower",
					),
					buildPolarDelta(
						"meanPairwiseSimilarity",
						extractNumericField(repA, "meanPairwiseSimilarity"),
						extractNumericField(repB, "meanPairwiseSimilarity"),
						"higher",
					),
					buildPolarDelta(
						"flakyCount",
						extractNumericField(repA, "flakyCount"),
						extractNumericField(repB, "flakyCount"),
						"lower",
					),
					buildPolarDelta(
						"intraRunSplitsCount",
						extractNumericField(repA, "intraRunSplitsCount"),
						extractNumericField(repB, "intraRunSplitsCount"),
						"lower",
					),
				]
			: [];

	const goldenAB =
		goldA || goldB
			? [
					buildPolarDelta(
						"meanCoverage",
						extractNumericField(goldA, "meanCoverage"),
						extractNumericField(goldB, "meanCoverage"),
						"higher",
					),
					buildPolarDelta(
						"minCoverage",
						extractNumericField(goldA, "minCoverage"),
						extractNumericField(goldB, "minCoverage"),
						"higher",
					),
					buildPolarDelta(
						"maxCoverage",
						extractNumericField(goldA, "maxCoverage"),
						extractNumericField(goldB, "maxCoverage"),
						"higher",
					),
					buildPolarDelta(
						"allRunsRate",
						extractNumericField(goldA, "allRunsRate"),
						extractNumericField(goldB, "allRunsRate"),
						"higher",
					),
					buildPolarDelta(
						"flakyCount",
						extractNumericField(goldA, "flakyCount"),
						extractNumericField(goldB, "flakyCount"),
						"lower",
					),
				]
			: null;

	const partitionAB =
		partA || partB
			? [
					buildPolarDelta(
						"ari",
						extractNumericField(partA, "ari"),
						extractNumericField(partB, "ari"),
						"higher",
					),
					buildPolarDelta(
						"f1",
						extractNumericField(partA, "f1"),
						extractNumericField(partB, "f1"),
						"higher",
					),
				]
			: null;

	const runsSumA = Array.isArray(sumA.runsSummary)
		? (sumA.runsSummary as AnyRecord[])
		: [];
	const runsSumB = Array.isArray(sumB.runsSummary)
		? (sumB.runsSummary as AnyRecord[])
		: [];
	const meanOfRuns = (rows: AnyRecord[], key: string): number | null => {
		const nums = rows
			.map((r) => r[key])
			.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
		if (nums.length === 0) return null;
		return round4(nums.reduce((acc, n) => acc + n, 0) / nums.length);
	};

	const infraAB = [
		buildPolarDelta(
			"totalCost",
			extractNumericField(infA, "totalCost") ??
				round4(
					runsSumA.reduce(
						(acc, r) => acc + (typeof r.costUsd === "number" ? r.costUsd : 0),
						0,
					),
				),
			extractNumericField(infB, "totalCost") ??
				round4(
					runsSumB.reduce(
						(acc, r) => acc + (typeof r.costUsd === "number" ? r.costUsd : 0),
						0,
					),
				),
			"lower",
			{ unit: "usd" },
		),
		buildPolarDelta(
			"meanCostPerRun",
			meanOfRuns(runsSumA, "costUsd"),
			meanOfRuns(runsSumB, "costUsd"),
			"lower",
			{ unit: "usd" },
		),
		buildPolarDelta(
			"meanDurationMs",
			meanOfRuns(runsSumA, "durationMs"),
			meanOfRuns(runsSumB, "durationMs"),
			"lower",
			{ unit: "ms" },
		),
		buildPolarDelta(
			"retries",
			extractNumericField(infA, "retries"),
			extractNumericField(infB, "retries"),
			"lower",
		),
		buildPolarDelta(
			"runawayAttempts",
			extractNumericField(infA, "runawayAttempts"),
			extractNumericField(infB, "runawayAttempts"),
			"lower",
		),
	];

	const checksListA = Array.isArray((sliceA.metrics as AnyRecord)?.checks)
		? ((sliceA.metrics as AnyRecord).checks as AnyRecord[])
		: [];
	const checksListB = Array.isArray((sliceB.metrics as AnyRecord)?.checks)
		? ((sliceB.metrics as AnyRecord).checks as AnyRecord[])
		: [];
	const checkMapA = new Map(checksListA.map((c) => [String(c.name), c]));
	const checkMapB = new Map(checksListB.map((c) => [String(c.name), c]));
	const checksAB = [...new Set([...checkMapA.keys(), ...checkMapB.keys()])]
		.sort()
		.map((name) => {
			const ca = checkMapA.get(name);
			const cb = checkMapB.get(name);
			const pa =
				typeof ca?.passRate === "number" ? (ca.passRate as number) : null;
			const pb =
				typeof cb?.passRate === "number" ? (cb.passRate as number) : null;
			return buildPolarDelta(name, pa, pb, "higher", {
				passedA: ca?.passed ?? null,
				totalA: ca?.total ?? null,
				passedB: cb?.passed ?? null,
				totalB: cb?.total ?? null,
			});
		});

	const pmListA = Array.isArray((sliceA.metrics as AnyRecord)?.probeMetrics)
		? ((sliceA.metrics as AnyRecord).probeMetrics as AnyRecord[])
		: [];
	const pmListB = Array.isArray((sliceB.metrics as AnyRecord)?.probeMetrics)
		? ((sliceB.metrics as AnyRecord).probeMetrics as AnyRecord[])
		: [];
	const pmMapA = new Map(pmListA.map((m) => [String(m.name), m]));
	const pmMapB = new Map(pmListB.map((m) => [String(m.name), m]));
	const probeMetricsAB = [...new Set([...pmMapA.keys(), ...pmMapB.keys()])]
		.sort()
		.map((name) => {
			const ma = pmMapA.get(name);
			const mb = pmMapB.get(name);
			const statsA = (ma?.stats as AnyRecord | null | undefined) ?? null;
			const statsB = (mb?.stats as AnyRecord | null | undefined) ?? null;
			const headlineA =
				typeof ma?.pooledValue === "number"
					? (ma.pooledValue as number)
					: typeof statsA?.mean === "number"
						? (statsA.mean as number)
						: null;
			const headlineB =
				typeof mb?.pooledValue === "number"
					? (mb.pooledValue as number)
					: typeof statsB?.mean === "number"
						? (statsB.mean as number)
						: null;
			const polarity = (mb?.polarity ?? ma?.polarity) as
				| MetricPolarity
				| undefined;
			const unit = (mb?.unit ?? ma?.unit) as string | undefined;
			const kind = (mb?.kind ?? ma?.kind) as string | undefined;
			const target = mb?.target ?? ma?.target;
			const desc = (mb?.desc ?? ma?.desc) as string | undefined;
			return buildPolarDelta(name, headlineA, headlineB, polarity, {
				...(kind ? { kind } : {}),
				...(unit ? { unit } : {}),
				...(target !== undefined ? { target } : {}),
				...(desc ? { desc } : {}),
				aggregation:
					typeof ma?.pooledValue === "number" ||
					typeof mb?.pooledValue === "number"
						? "pooled"
						: "mean",
				aStats: statsA
					? {
							min: statsA.min,
							mean: statsA.mean,
							p50: statsA.p50,
							max: statsA.max,
						}
					: null,
				bStats: statsB
					? {
							min: statsB.min,
							mean: statsB.mean,
							p50: statsB.p50,
							max: statsB.max,
						}
					: null,
				...(typeof ma?.targetMetRuns === "number" ||
				typeof mb?.targetMetRuns === "number"
					? {
							aTargetMetRuns: ma?.targetMetRuns ?? null,
							aEvaluatedRuns: ma?.evaluatedRuns ?? null,
							bTargetMetRuns: mb?.targetMetRuns ?? null,
							bEvaluatedRuns: mb?.evaluatedRuns ?? null,
						}
					: {}),
			});
		});

	const probeIdA =
		(Array.isArray(sliceA.probeIds) ? sliceA.probeIds[0] : sliceA.probeId) ??
		null;
	const probeIdB =
		(Array.isArray(sliceB.probeIds) ? sliceB.probeIds[0] : sliceB.probeId) ??
		null;

	return envelope({
		comparability: {
			sameProbe: probeIdA !== null && probeIdA === probeIdB,
			bothHaveReport:
				sumA.reportState === "stored" && sumB.reportState === "stored",
			bothHaveGolden: Boolean(goldA && goldB),
		},
		a: {
			matrixId: sliceA.matrixId,
			probeId: probeIdA,
			runCount: runsSumA.length,
			runsDone: runsSumA.filter((r) => r.status === "done").length,
			reportState: sumA.reportState ?? "not_computed",
			computedAt: sumA.computedAt ?? null,
		},
		b: {
			matrixId: sliceB.matrixId,
			probeId: probeIdB,
			runCount: runsSumB.length,
			runsDone: runsSumB.filter((r) => r.status === "done").length,
			reportState: sumB.reportState ?? "not_computed",
			computedAt: sumB.computedAt ?? null,
		},
		repeatabilityAB,
		goldenAB,
		partitionAB,
		infraAB,
		checksAB,
		probeMetricsAB,
	});
}

/**
 * `aqven_note_add` — safe append-only note writer (replaces shell `aqven note`).
 */
export async function writeRunNote(options: {
	dbUrl?: string;
	runId: string;
	text: string;
	kind: "human" | "auto";
}) {
	const client = await createPlatformDb(options.dbUrl);
	try {
		const runId = await resolveJournalId(client, "run", options.runId);
		const journal = new Journal(client);
		const noteId = await journal.addNote(runId, options.kind, options.text);
		return envelope({
			noteId,
			runId,
			kind: options.kind,
			text: options.text,
		});
	} finally {
		client.close();
	}
}
