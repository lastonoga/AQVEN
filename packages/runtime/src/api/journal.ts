/**
 * Journal read index for the JSON API — bulk reads of the persisted journal
 * (runs + attempts aggregates + checks + metrics + persisted run_golden
 * coverage), mapped to @aqven/shared contracts.
 *
 * Conventions carried from the approved Phase A real-data snapshot
 * (studio fixtures / extract-real-data.mjs, owner decisions §8):
 *  - cost = Σ attempts usage_json.raw.cost (stats_json.usage.cost is 0 —
 *    known writer defect, §8.9; the API never reads stats cost);
 *  - coverage = persisted run_golden reports ONLY (65/68 truth, §8.11);
 *  - headline metric = largest numeric metric value, errorRate skipped when
 *    vacuum (total 0, §8.4) — no probe-specific literals;
 *  - dataset human labels = the documented Phase A path convention.
 *
 * TEXT bodies are selected as CAST(... AS BLOB) + typeof and decoded through
 * journal-read/dto (fatal UTF-8 decoder) — the libsql invalid-UTF8 native
 * panic guard (pitfall libsql--invalid-utf8-text-native-panic).
 */
import type {
	MetricValue,
	Paginated,
	RunHeadline,
	RunSummary,
} from "@aqven/shared";
import type { Client } from "@libsql/client";
import { decodeStoredBody, storedJson } from "../journal-read/dto";
import type { RunGoldenComparisonDto } from "../run-golden";

type Row = Record<string, unknown>;

export const round4 = (v: number): number => Math.round(v * 10000) / 10000;
export const msBetween = (a: string, b: string | null): number =>
	b ? Date.parse(b) - Date.parse(a) : 0;

/** Full pagination over the COMPLETE array — no caps (owner rule 2026-11-23). */
export function paginate<T>(items: T[], page = 1, perPage = 10): Paginated<T> {
	const total = items.length;
	const size = Math.max(1, Math.floor(perPage));
	const pages = Math.max(1, Math.ceil(total / size));
	const p = Math.min(Math.max(1, Math.floor(page)), pages);
	const start = (p - 1) * size;
	return {
		items: items.slice(start, start + size),
		total,
		page: p,
		perPage: size,
	};
}

/* ---------- dataset human labels (Phase A convention, display metadata) ---------- */

/** Human label/source derived from the real path/structure (not persisted). */
export function datasetMeta(ref: string): { label: string; note: string } {
	const artifact = ref.match(/^\.aqven\/runs\/([^/]+)\//);
	if (artifact) {
		return {
			label:
				ref
					.split("/")
					.pop()
					?.replace(/\.result\.json$/, "") ?? ref,
			note: `output of ${artifact[1]}`,
		};
	}
	const file = ref.split("/").pop() ?? ref;
	return { label: file.replace(/\.[^.]+$/, ""), note: "source file" };
}

export const datasetLabelOf = (ref: string): string => {
	const m = datasetMeta(ref);
	return `${m.label} · ${m.note}`;
};

/* ---------- headline metric (generic, no probe literals) ---------- */

export type Headline = RunHeadline;

const humanizeKey = (key: string): string => {
	const words = key
		.replace(/([A-Z])/g, " $1")
		.toLowerCase()
		.trim();
	return words.charAt(0).toUpperCase() + words.slice(1);
};

export type NumericMetricLeaf = { name: string; key: string; value: number };

const metricSegment = (key: string): string =>
	key.replace(/\\/g, "\\\\").replace(/\./g, "\\.");
const ordinal = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Finite numeric values from the PUBLIC key-value metric surface: top-level
 *  numbers and numeric fields of one-level records. Deeper objects and arrays
 *  are unsupported, never promoted into headlines/compare rows. Path segments
 *  escape backslashes/dots so literal dotted keys cannot collide with a flat
 *  record path. errorRate keeps its existing vacuum/real semantics. */
export function numericMetricLeaves(
	metrics: Array<{ name: string; value: unknown }>,
): NumericMetricLeaf[] {
	const out: NumericMetricLeaf[] = [];
	const consider = (value: unknown, name: string, key: string): void => {
		if (typeof value !== "number" || !Number.isFinite(value)) return;
		out.push({ name, key, value });
	};
	const considerMetric = (value: unknown, name: string, key: string): void => {
		if (typeof value === "number") {
			consider(value, name, key);
			return;
		}
		if (!value || typeof value !== "object" || Array.isArray(value)) return;
		for (const [childKey, child] of Object.entries(
			value as Record<string, unknown>,
		)) {
			consider(child, `${name}.${metricSegment(childKey)}`, childKey);
		}
	};
	for (const metric of metrics) {
		const value = metric.value;
		if (metric.name === "errorRate") {
			const rate = value as { total?: unknown; value?: unknown } | null;
			if (typeof rate?.total === "number" && rate.total > 0) {
				consider(rate.value, "errorRate.value", "errorRate");
			}
			continue;
		}
		considerMetric(value, metricSegment(metric.name), metric.name);
	}
	return out.sort((a, b) => ordinal(a.name, b.name) || b.value - a.value);
}

/** Headline = the largest numeric leaf among the run's metrics. */
export function deriveHeadline(
	metrics: Array<{ name: string; value: unknown }>,
): Headline {
	let best: NumericMetricLeaf | null = null;
	for (const leaf of numericMetricLeaves(metrics))
		if (!best || leaf.value > best.value) best = leaf;
	return best
		? {
				label: humanizeKey(best.key),
				value: best.value,
				source: best.name,
			}
		: { label: "No metric", value: null, source: "no metric" };
}

/* ---------- structural helpers (Phase A extraction conventions) ---------- */

/** Shape inference over a real sample (R47: schemas derived from real data). */
export function schemaOf(value: unknown): unknown {
	if (value === null) return { type: "null" };
	if (Array.isArray(value)) {
		return { type: "array", items: value.length > 0 ? schemaOf(value[0]) : {} };
	}
	if (typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>);
		return {
			type: "object",
			properties: Object.fromEntries(entries.map(([k, v]) => [k, schemaOf(v)])),
			required: entries.map(([k]) => k),
		};
	}
	return { type: typeof value };
}

/** Full structural diff count — no cap (owner rule 2026-11-23). */
export function diffCount(a: unknown, b: unknown): number {
	if (a === b) return 0;
	if (a == null || b == null || typeof a !== typeof b) return 1;
	if (typeof a !== "object") return a === b ? 0 : 1;
	if (Array.isArray(a) !== Array.isArray(b)) return 1;
	if (Array.isArray(a) && Array.isArray(b)) {
		let n = Math.abs(a.length - b.length);
		for (let i = 0; i < Math.min(a.length, b.length); i++) {
			n += diffCount(a[i], b[i]);
		}
		return n;
	}
	const keys = new Set([
		...Object.keys(a as object),
		...Object.keys(b as object),
	]);
	let n = 0;
	for (const key of keys) {
		n += diffCount((a as Row)[key], (b as Row)[key]);
	}
	return n;
}

/** Platform item display derive: first non-empty string field, else id. */
export function displayOfFields(
	fields: Record<string, unknown> | undefined,
	fallback: string,
): string {
	if (fields) {
		for (const value of Object.values(fields)) {
			if (typeof value === "string" && value.length > 0) return value;
		}
	}
	return fallback;
}

/* ---------- run index ---------- */

export interface RunRecord {
	id: string;
	probeId: string;
	probeHash: string;
	kind: string;
	status: string;
	datasetRef: string;
	matrixId: string | null;
	variant: Record<string, string | number> | null;
	modelRequested: string | null;
	startedAt: string;
	finishedAt: string | null;
	error: string | null;
	attempts: { ok: number; total: number };
	costUsd: number;
	tokensIn: number;
	tokensOut: number;
	metrics: Array<{ name: string; value: unknown }>;
	checks: Array<{ name: string; status: string }>;
	headline: Headline;
	coverage: { matched: number; total: number } | null;
	golden: RunGoldenComparisonDto | null;
	goldenComputedAt: string | null;
}

const str = (v: unknown): string => String(v ?? "");
const nullableStr = (v: unknown): string | null =>
	v === null || v === undefined ? null : String(v);

/** Bulk journal read: every run + its aggregates. Newest first.
 * Attempt aggregates come from the stats_json persisted at finish time
 * (write-time invariant, owner @669/@676) — NOT a full attempts scan with
 * per-row json_extract (that was ~1s on the live journal). Only runs without
 * stats_json (still running, or legacy terminal runs) get a scoped live
 * aggregate over just their own attempts. */
async function computeRunIndex(client: Client): Promise<RunRecord[]> {
	const [runs, checks, metrics, goldenRows] = await Promise.all([
		client.execute(`
			SELECT run_id, probe_id, probe_hash, kind, status, dataset_ref, matrix_id,
			       CAST(variant_json AS BLOB) AS variant_json,
			       typeof(variant_json) AS variant_json_storage,
			       model_requested, started_at, finished_at,
			       CAST(error AS BLOB) AS error, typeof(error) AS error_storage,
			       CAST(stats_json AS BLOB) AS stats_json,
			       typeof(stats_json) AS stats_json_storage
			FROM runs ORDER BY started_at DESC, run_id DESC`),
		client.execute("SELECT run_id, name, status FROM checks"),
		client.execute(`
			SELECT run_id, name, CAST(value_json AS BLOB) AS value_json,
			       typeof(value_json) AS value_json_storage
			FROM metrics ORDER BY name`),
		client.execute(`
			SELECT scope_id, computed_at, CAST(report_json AS BLOB) AS report_json,
			       typeof(report_json) AS report_json_storage
			FROM stability_reports WHERE report_kind = 'run_golden'`),
	]);
	const runRows = runs.rows as unknown as Row[];
	const aggBy = new Map<
		string,
		{ ok: number; total: number; cost: number; tin: number; tout: number }
	>();
	const missingStatsIds: string[] = [];
	for (const row of runRows) {
		const id = str(row.run_id);
		const stats = storedJson(
			decodeStoredBody(row.stats_json, row.stats_json_storage),
		) as {
			attempts?: { ok?: unknown; total?: unknown };
			usage?: { cost?: unknown; inputTokens?: unknown; outputTokens?: unknown };
		} | null;
		if (stats && typeof stats === "object" && stats.attempts && stats.usage) {
			aggBy.set(id, {
				ok: Number(stats.attempts.ok ?? 0),
				total: Number(stats.attempts.total ?? 0),
				cost: Number(stats.usage.cost ?? 0),
				tin: Number(stats.usage.inputTokens ?? 0),
				tout: Number(stats.usage.outputTokens ?? 0),
			});
		} else {
			missingStatsIds.push(id);
		}
	}
	if (missingStatsIds.length > 0) {
		const placeholders = missingStatsIds.map(() => "?").join(",");
		const agg = await client.execute({
			sql: `SELECT run_id, count(*) AS total, sum(status = 'ok') AS ok,
			             coalesce(sum(json_extract(usage_json, '$.raw.cost')), 0) AS cost,
			             coalesce(sum(json_extract(usage_json, '$.inputTokens')), 0) AS tin,
			             coalesce(sum(json_extract(usage_json, '$.outputTokens')), 0) AS tout
			      FROM attempts WHERE run_id IN (${placeholders}) GROUP BY run_id`,
			args: missingStatsIds,
		});
		for (const row of agg.rows as unknown as Row[]) {
			aggBy.set(str(row.run_id), {
				ok: Number(row.ok ?? 0),
				total: Number(row.total ?? 0),
				cost: Number(row.cost ?? 0),
				tin: Number(row.tin ?? 0),
				tout: Number(row.tout ?? 0),
			});
		}
	}
	const checksBy = new Map<string, Array<{ name: string; status: string }>>();
	for (const row of checks.rows as unknown as Row[]) {
		const runId = str(row.run_id);
		checksBy.set(runId, [
			...(checksBy.get(runId) ?? []),
			{ name: str(row.name), status: str(row.status) },
		]);
	}
	const metricsBy = new Map<string, Array<{ name: string; value: unknown }>>();
	for (const row of metrics.rows as unknown as Row[]) {
		const runId = str(row.run_id);
		metricsBy.set(runId, [
			...(metricsBy.get(runId) ?? []),
			{
				name: str(row.name),
				value: storedJson(
					decodeStoredBody(row.value_json, row.value_json_storage),
				),
			},
		]);
	}
	const goldenBy = new Map<
		string,
		{ report: RunGoldenComparisonDto; computedAt: string }
	>();
	for (const row of goldenRows.rows as unknown as Row[]) {
		const report = storedJson(
			decodeStoredBody(row.report_json, row.report_json_storage),
		) as RunGoldenComparisonDto;
		goldenBy.set(str(row.scope_id), {
			report,
			computedAt: str(row.computed_at),
		});
	}
	return (runs.rows as unknown as Row[]).map((row): RunRecord => {
		const id = str(row.run_id);
		const agg = aggBy.get(id);
		const runMetrics = metricsBy.get(id) ?? [];
		const variantRaw = storedJson(
			decodeStoredBody(row.variant_json, row.variant_json_storage),
		);
		const variant =
			variantRaw && typeof variantRaw === "object" && !Array.isArray(variantRaw)
				? (variantRaw as Record<string, string | number>)
				: null;
		const golden = goldenBy.get(id) ?? null;
		const errorDecoded = decodeStoredBody(row.error, row.error_storage);
		return {
			id,
			probeId: str(row.probe_id),
			probeHash: str(row.probe_hash),
			kind: str(row.kind),
			status: str(row.status),
			datasetRef: str(row.dataset_ref),
			matrixId: nullableStr(row.matrix_id),
			variant,
			modelRequested: nullableStr(row.model_requested),
			startedAt: str(row.started_at),
			finishedAt: nullableStr(row.finished_at),
			error:
				errorDecoded === null || errorDecoded === undefined
					? null
					: String(errorDecoded),
			attempts: {
				ok: Number(agg?.ok ?? 0),
				total: Number(agg?.total ?? 0),
			},
			costUsd: Number(agg?.cost ?? 0),
			tokensIn: Number(agg?.tin ?? 0),
			tokensOut: Number(agg?.tout ?? 0),
			metrics: runMetrics,
			checks: checksBy.get(id) ?? [],
			headline: deriveHeadline(runMetrics),
			coverage: golden
				? {
						matched: golden.report.totals.matched,
						total: golden.report.totals.golden,
					}
				: null,
			golden: golden?.report ?? null,
			goldenComputedAt: golden?.computedAt ?? null,
		};
	});
}

/* Perf (owner @669/@676): NO TTL cache. The index is a handful of bulk reads
 * over persisted invariants (stats_json, run_golden reports) — cheap enough to
 * compute live per request. Measurements: docs/ui-review/api-perf-review.md. */
export async function loadRunIndex(client: Client): Promise<RunRecord[]> {
	return computeRunIndex(client);
}

export function toRunSummary(r: RunRecord): RunSummary {
	return {
		id: r.id,
		shortId: r.id.slice(0, 8),
		probeId: r.probeId,
		probeHash: r.probeHash.slice(0, 8),
		status: r.status as RunSummary["status"],
		kind: r.kind as RunSummary["kind"],
		startedAt: r.startedAt,
		datasetLabel: datasetLabelOf(r.datasetRef),
		matrixId: r.matrixId,
		rep: typeof r.variant?.rep === "number" ? r.variant.rep : null,
		variant: r.variant,
		headline: r.headline,
		coverage: r.coverage,
		checks: {
			matched: r.checks.filter((c) => c.status === "passed").length,
			total: r.checks.length,
		},
		attempts: { ok: r.attempts.ok, total: r.attempts.total },
		durationMs: msBetween(r.startedAt, r.finishedAt),
		costUsd: round4(r.costUsd),
		tokensIn: r.tokensIn,
		tokensOut: r.tokensOut,
	};
}

/** Contract MetricValue: arrays and nested/null sub-values are unsupported n/a. */
export function toMetricValues(
	metrics: Array<{ name: string; value: unknown }>,
): MetricValue[] {
	return metrics.map(({ name, value }) => ({
		name,
		value:
			typeof value === "number"
				? value
				: value && typeof value === "object" && !Array.isArray(value)
					? Object.fromEntries(
							Object.entries(value as Record<string, unknown>).map(([k, v]) => [
								k,
								typeof v === "number" || typeof v === "string" ? v : "n/a",
							]),
						)
					: { value: Array.isArray(value) ? "n/a" : String(value ?? "n/a") },
	}));
}
