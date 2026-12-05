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
	GoldenTargets,
	MetricContract,
	MetricKind,
	MetricPolarity,
	MetricTarget,
	MetricValue,
	Paginated,
	RunHeadline,
	RunSummary,
} from "@aqven/shared";
import type { Client } from "@libsql/client";
import {
	type ProbeContractSnapshot,
	probeContractSnapshot,
} from "../contract-snapshot";
import { decodeStoredBody, storedJson } from "../journal-read/dto";
import type { RunGoldenComparisonDto } from "../run-golden";
import type { ProbeDefinition as RuntimeProbeDefinition } from "../runtime";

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

/* ---------- contract metadata extraction ---------- */

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

export interface PersistedCheckContract {
	name: string;
	desc?: string;
	rule?: string;
	threshold?: string;
}

export function parseContractMetrics(content: unknown): MetricContract[] {
	if (!isPlainRecord(content)) return [];
	const contract = isPlainRecord(content.contract)
		? content.contract
		: undefined;
	const raw = Array.isArray(contract?.metrics) ? contract.metrics : [];
	const out: MetricContract[] = [];
	for (const entry of raw) {
		if (!isPlainRecord(entry) || typeof entry.name !== "string" || !entry.name)
			continue;
		let target: number | MetricTarget | undefined;
		if (typeof entry.target === "number" && Number.isFinite(entry.target)) {
			target = entry.target;
		} else if (isPlainRecord(entry.target)) {
			const min =
				typeof entry.target.min === "number" &&
				Number.isFinite(entry.target.min)
					? entry.target.min
					: undefined;
			const max =
				typeof entry.target.max === "number" &&
				Number.isFinite(entry.target.max)
					? entry.target.max
					: undefined;
			if (min !== undefined || max !== undefined) {
				target = {
					...(min !== undefined ? { min } : {}),
					...(max !== undefined ? { max } : {}),
				};
			}
		}
		out.push({
			name: entry.name,
			...(typeof entry.desc === "string" ? { desc: entry.desc } : {}),
			...(typeof entry.formula === "string" ? { formula: entry.formula } : {}),
			...(typeof entry.kind === "string"
				? { kind: entry.kind as MetricKind }
				: {}),
			...(typeof entry.unit === "string" ? { unit: entry.unit } : {}),
			...(typeof entry.polarity === "string"
				? { polarity: entry.polarity as MetricPolarity }
				: {}),
			...(target !== undefined ? { target } : {}),
			...(entry.primary === true ? { primary: true } : {}),
			...(typeof entry.headlineKey === "string" && entry.headlineKey.length > 0
				? { headlineKey: entry.headlineKey }
				: {}),
		});
	}
	return out;
}

export function parseContractChecks(
	content: unknown,
): PersistedCheckContract[] {
	if (!isPlainRecord(content)) return [];
	const contract = isPlainRecord(content.contract)
		? content.contract
		: undefined;
	const raw = Array.isArray(contract?.checks) ? contract.checks : [];
	return raw
		.filter(
			(entry): entry is Record<string, unknown> =>
				isPlainRecord(entry) && typeof entry.name === "string",
		)
		.map((entry) => ({
			name: String(entry.name),
			...(typeof entry.desc === "string" ? { desc: entry.desc } : {}),
			...(typeof entry.rule === "string" ? { rule: entry.rule } : {}),
			...(typeof entry.threshold === "string"
				? { threshold: entry.threshold }
				: {}),
		}));
}

export function selectPrimaryMetricName(
	presentNames: ReadonlySet<string>,
	contractMetrics?: readonly MetricContract[],
): string | undefined {
	if (!contractMetrics) return undefined;
	for (const c of contractMetrics) {
		if (c.primary === true && presentNames.has(c.name)) {
			return c.name;
		}
	}
	return undefined;
}

export function enforceSinglePrimaryMetric<
	T extends { name: string; primary?: boolean },
>(items: readonly T[], preferredPrimaryName?: string): T[] {
	const chosen =
		preferredPrimaryName !== undefined &&
		items.some((item) => item.name === preferredPrimaryName)
			? preferredPrimaryName
			: items.find((item) => item.primary === true)?.name;
	return items.map((item) => {
		if (chosen !== undefined && item.name === chosen) {
			return item.primary === true ? item : { ...item, primary: true };
		}
		if (item.primary === undefined) return item;
		const { primary: _dropped, ...rest } = item;
		return rest as T;
	});
}

function pickNonEmptyString(
	...candidates: Array<string | undefined>
): string | undefined {
	for (const c of candidates) {
		if (typeof c === "string" && c.length > 0) return c;
	}
	for (const c of candidates) {
		if (c !== undefined) return c;
	}
	return undefined;
}

/** Merge persisted snapshot metrics with live probe contract + hash-safe
 *  `checks.json` (`contractMeta`), so sidecar edits, newly added evaluate
 *  metrics, and auto-derived `desc` / `formula` / `polarity` / `target` / `unit`
 *  apply on historical runs without losing legacy snapshot declarations. */
export function mergeContractMetrics(
	persisted: readonly MetricContract[] | undefined,
	liveProbe?: RuntimeProbeDefinition,
	liveSnapshot?: ProbeContractSnapshot,
): MetricContract[] {
	const base = persisted ?? [];
	const snap =
		liveSnapshot ?? (liveProbe ? probeContractSnapshot(liveProbe) : undefined);
	const liveList = snap?.metrics ?? [];
	const sidecarList = liveProbe?.contractMeta?.metrics ?? [];
	if (base.length === 0 && liveList.length === 0 && sidecarList.length === 0) {
		return [];
	}
	const persistedByName = new Map(base.map((m) => [m.name, m]));
	const liveByName = new Map(liveList.map((m) => [m.name, m]));
	const sidecarByName = new Map(sidecarList.map((m) => [m.name, m]));
	const names: string[] = [];
	const addName = (name: string) => {
		if (!names.includes(name)) names.push(name);
	};
	for (const m of liveList) addName(m.name);
	for (const m of sidecarList) addName(m.name);
	for (const m of base) addName(m.name);

	return names.map((name) => {
		const p = persistedByName.get(name);
		const live = liveByName.get(name);
		const sidecar = sidecarByName.get(name);
		const desc = pickNonEmptyString(live?.desc, sidecar?.desc, p?.desc);
		const formula = pickNonEmptyString(
			live?.formula,
			sidecar?.formula,
			p?.formula,
		);
		const kind = live?.kind ?? sidecar?.kind ?? p?.kind;
		const unit = pickNonEmptyString(live?.unit, sidecar?.unit, p?.unit);
		const polarity = live?.polarity ?? sidecar?.polarity ?? p?.polarity;
		const target = live?.target ?? sidecar?.target ?? p?.target;
		const primary = sidecar?.primary ?? (live ? live.primary : p?.primary);
		const headlineKey = pickNonEmptyString(
			live?.headlineKey,
			sidecar?.headlineKey,
			p?.headlineKey,
		);
		return {
			name,
			...(desc !== undefined ? { desc } : {}),
			...(formula !== undefined ? { formula } : {}),
			...(kind !== undefined ? { kind } : {}),
			...(unit !== undefined ? { unit } : {}),
			...(polarity !== undefined ? { polarity } : {}),
			...(target !== undefined ? { target } : {}),
			...(primary === true ? { primary: true } : {}),
			...(headlineKey !== undefined ? { headlineKey } : {}),
		};
	});
}

export function mergeContractChecks(
	persisted: readonly PersistedCheckContract[] | undefined,
	liveProbe?: RuntimeProbeDefinition,
	liveSnapshot?: ProbeContractSnapshot,
): PersistedCheckContract[] {
	const base = persisted ?? [];
	const snap =
		liveSnapshot ?? (liveProbe ? probeContractSnapshot(liveProbe) : undefined);
	const liveList = snap?.checks ?? [];
	const sidecarList = liveProbe?.contractMeta?.checks ?? [];
	if (base.length === 0 && liveList.length === 0 && sidecarList.length === 0) {
		return [];
	}
	const persistedByName = new Map(base.map((c) => [c.name, c]));
	const liveByName = new Map(liveList.map((c) => [c.name, c]));
	const sidecarByName = new Map(sidecarList.map((c) => [c.name, c]));
	const names: string[] = [];
	const addName = (name: string) => {
		if (!names.includes(name)) names.push(name);
	};
	for (const c of liveList) addName(c.name);
	for (const c of sidecarList) addName(c.name);
	for (const c of base) addName(c.name);

	return names.map((name) => {
		const p = persistedByName.get(name);
		const live = liveByName.get(name);
		const sidecar = sidecarByName.get(name);
		const desc = pickNonEmptyString(live?.desc, sidecar?.desc, p?.desc);
		const rule = pickNonEmptyString(live?.rule, sidecar?.rule, p?.rule);
		const threshold = pickNonEmptyString(
			live?.threshold,
			sidecar?.threshold,
			p?.threshold,
		);
		return {
			name,
			...(desc !== undefined ? { desc } : {}),
			...(rule !== undefined ? { rule } : {}),
			...(threshold !== undefined ? { threshold } : {}),
		};
	});
}

export function parseContractGoldenTargets(
	content: unknown,
): GoldenTargets | undefined {
	if (!isPlainRecord(content)) return undefined;
	const contract = isPlainRecord(content.contract)
		? content.contract
		: undefined;
	const golden = isPlainRecord(contract?.golden) ? contract.golden : undefined;
	const raw = isPlainRecord(golden?.targets)
		? golden.targets
		: isPlainRecord(contract?.goldenTargets)
			? contract.goldenTargets
			: undefined;
	if (!raw) return undefined;
	const targets: GoldenTargets = {};
	for (const key of ["recall", "precision", "f1", "ari"] as const) {
		const v = raw[key];
		if (typeof v === "number" && Number.isFinite(v)) {
			targets[key] = v;
		}
	}
	return Object.keys(targets).length > 0 ? targets : undefined;
}

export function parseNumericThreshold(
	raw: string | undefined,
): number | undefined {
	if (!raw) return undefined;
	const pctMatch = /([0-9]+(?:\.[0-9]+)?)\s*%/.exec(raw);
	if (pctMatch) {
		const n = Number(pctMatch[1]);
		if (Number.isFinite(n)) return n / 100;
	}
	const numMatch = /([0-9]+(?:\.[0-9]+)?)/.exec(raw);
	if (numMatch) {
		const n = Number(numMatch[1]);
		if (Number.isFinite(n) && n >= 0 && n <= 1) return n;
	}
	return undefined;
}

export function resolveCoverageThreshold(opts: {
	goldenTargets?: GoldenTargets;
	contractChecks?: readonly PersistedCheckContract[];
}): number | undefined {
	if (
		typeof opts.goldenTargets?.recall === "number" &&
		Number.isFinite(opts.goldenTargets.recall)
	) {
		return opts.goldenTargets.recall;
	}
	return undefined;
}

/* ---------- headline metric (data-first, contract-driven, zero domain hardcodes) ---------- */

export type Headline = RunHeadline;

const humanizeKey = (key: string): string => {
	const words = key
		.replace(/([A-Z])/g, " $1")
		.toLowerCase()
		.trim();
	return words.charAt(0).toUpperCase() + words.slice(1);
};

export type NumericMetricLeaf = {
	name: string;
	key: string;
	value: number;
	metricName?: string;
};

export const metricSegment = (key: string): string =>
	key.replace(/\\/g, "\\\\").replace(/\./g, "\\.");
const ordinal = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function isRatioLikeObject(
	val: Record<string, unknown>,
	kind?: MetricKind,
): boolean {
	if (kind === "ratio") return true;
	if (
		"value" in val &&
		typeof val.numerator === "number" &&
		typeof val.denominator === "number"
	) {
		return true;
	}
	if (
		"value" in val &&
		typeof val.total === "number" &&
		!isPlainRecord(val.counts) &&
		("failed" in val || "succeeded" in val || "passed" in val)
	) {
		return true;
	}
	return false;
}

function isFunnelLikeObject(
	val: Record<string, unknown>,
	kind?: MetricKind,
): boolean {
	return kind === "funnel" || Array.isArray(val.stages);
}

function isDistributionLikeObject(
	val: Record<string, unknown>,
	kind?: MetricKind,
): boolean {
	return (
		kind === "distribution" ||
		(typeof val.total === "number" && isPlainRecord(val.counts))
	);
}

function isStatsLikeObject(
	val: Record<string, unknown>,
	kind?: MetricKind,
): boolean {
	return (
		kind === "stats" ||
		(typeof val.count === "number" &&
			"mean" in val &&
			"p50" in val &&
			"p95" in val)
	);
}

/** Finite numeric values from the public metric surface, supporting all 5
 *  canonical v0.1.1 metric shapes (scalar, ratio, distribution, funnel, stats)
 *  plus 1-level flat records. Deep arbitrary JSON blobs remain excluded. */
export function numericMetricLeaves(
	metrics: Array<{ name: string; value: unknown }>,
	contractMetrics?: readonly MetricContract[],
): NumericMetricLeaf[] {
	const contractByName = new Map(
		(contractMetrics ?? []).map((c) => [c.name, c]),
	);
	const out: NumericMetricLeaf[] = [];
	const consider = (
		value: unknown,
		name: string,
		key: string,
		metricName: string,
	): void => {
		if (typeof value !== "number" || !Number.isFinite(value)) return;
		out.push({ name, key, value, metricName });
	};
	for (const metric of metrics) {
		const value = metric.value;
		const seg = metricSegment(metric.name);
		const contract = contractByName.get(metric.name);
		if (typeof value === "number") {
			consider(value, seg, metric.name, metric.name);
			continue;
		}
		if (!isPlainRecord(value)) continue;
		if (isRatioLikeObject(value, contract?.kind)) {
			const denom =
				typeof value.denominator === "number"
					? value.denominator
					: typeof value.total === "number"
						? value.total
						: 1;
			if (denom > 0 && typeof value.value === "number") {
				consider(value.value, `${seg}.value`, metric.name, metric.name);
			}
			continue;
		}
		if (isFunnelLikeObject(value, contract?.kind)) {
			const stages = Array.isArray(value.stages) ? value.stages : [];
			for (const s of stages) {
				if (isPlainRecord(s) && typeof s.stage === "string") {
					consider(
						s.value,
						`${seg}.${metricSegment(s.stage)}`,
						s.stage,
						metric.name,
					);
				}
			}
			continue;
		}
		if (isDistributionLikeObject(value, contract?.kind)) {
			consider(value.total, `${seg}.total`, "total", metric.name);
			if (isPlainRecord(value.counts)) {
				for (const [ck, cv] of Object.entries(value.counts)) {
					consider(cv, `${seg}.counts.${metricSegment(ck)}`, ck, metric.name);
				}
			}
			continue;
		}
		if (isStatsLikeObject(value, contract?.kind)) {
			for (const sk of [
				"count",
				"sum",
				"mean",
				"min",
				"p50",
				"p95",
				"max",
			] as const) {
				consider(value[sk], `${seg}.${sk}`, sk, metric.name);
			}
			continue;
		}
		for (const [childKey, child] of Object.entries(value)) {
			consider(
				child,
				`${seg}.${metricSegment(childKey)}`,
				childKey,
				metric.name,
			);
		}
	}
	return out.sort((a, b) => ordinal(a.name, b.name) || b.value - a.value);
}

function extractHeadlineFromMetric(
	metric: { name: string; value: unknown },
	contract?: MetricContract,
): Headline | null {
	const seg = metricSegment(metric.name);
	const val = metric.value;
	if (typeof val === "number") {
		return Number.isFinite(val)
			? { label: humanizeKey(metric.name), value: val, source: seg }
			: null;
	}
	if (val === null) {
		return { label: humanizeKey(metric.name), value: null, source: seg };
	}
	if (!isPlainRecord(val)) return null;

	const hk = contract?.headlineKey;
	if (typeof hk === "string" && hk.length > 0) {
		if (isFunnelLikeObject(val, contract?.kind)) {
			const stages = Array.isArray(val.stages) ? val.stages : [];
			const found = stages.find(
				(s): s is Record<string, unknown> => isPlainRecord(s) && s.stage === hk,
			);
			if (
				found &&
				typeof found.value === "number" &&
				Number.isFinite(found.value)
			) {
				return {
					label: humanizeKey(hk),
					value: found.value,
					source: `${seg}.${metricSegment(hk)}`,
				};
			}
			return null;
		}
		if (isDistributionLikeObject(val, contract?.kind)) {
			if (
				hk === "total" &&
				typeof val.total === "number" &&
				Number.isFinite(val.total)
			) {
				return {
					label: humanizeKey(metric.name),
					value: val.total,
					source: `${seg}.total`,
				};
			}
			if (isPlainRecord(val.counts)) {
				const cv = val.counts[hk];
				if (typeof cv === "number" && Number.isFinite(cv)) {
					return {
						label: humanizeKey(hk),
						value: cv,
						source: `${seg}.counts.${metricSegment(hk)}`,
					};
				}
			}
			return null;
		}
		if (hk in val) {
			const kv = val[hk];
			const label = humanizeKey(hk === "value" ? metric.name : hk);
			const source = `${seg}.${metricSegment(hk)}`;
			if (kv === null) return { label, value: null, source };
			if (typeof kv === "number" && Number.isFinite(kv)) {
				return { label, value: kv, source };
			}
		}
		return null;
	}

	if (isRatioLikeObject(val, contract?.kind)) {
		const denom =
			typeof val.denominator === "number"
				? val.denominator
				: typeof val.total === "number"
					? val.total
					: 1;
		if (denom === 0 || val.value === null) {
			return contract?.primary
				? {
						label: humanizeKey(metric.name),
						value: null,
						source: `${seg}.value`,
					}
				: null;
		}
		if (typeof val.value === "number" && Number.isFinite(val.value)) {
			return {
				label: humanizeKey(metric.name),
				value: val.value,
				source: `${seg}.value`,
			};
		}
		return null;
	}

	if (isFunnelLikeObject(val, contract?.kind)) {
		const stages = Array.isArray(val.stages) ? val.stages : [];
		const last = stages[stages.length - 1];
		if (
			isPlainRecord(last) &&
			typeof last.stage === "string" &&
			typeof last.value === "number" &&
			Number.isFinite(last.value)
		) {
			return {
				label: humanizeKey(last.stage),
				value: last.value,
				source: `${seg}.${metricSegment(last.stage)}`,
			};
		}
		return null;
	}

	if (isStatsLikeObject(val, contract?.kind)) {
		if (typeof val.mean === "number" && Number.isFinite(val.mean)) {
			return {
				label: humanizeKey(metric.name),
				value: val.mean,
				source: `${seg}.mean`,
			};
		}
		if (typeof val.count === "number" && Number.isFinite(val.count)) {
			return {
				label: humanizeKey(metric.name),
				value: val.count,
				source: `${seg}.count`,
			};
		}
		return null;
	}

	if (isDistributionLikeObject(val, contract?.kind)) {
		if (typeof val.total === "number" && Number.isFinite(val.total)) {
			return {
				label: humanizeKey(metric.name),
				value: val.total,
				source: `${seg}.total`,
			};
		}
		return null;
	}

	if (typeof val.value === "number" && Number.isFinite(val.value)) {
		return {
			label: humanizeKey(metric.name),
			value: val.value,
			source: `${seg}.value`,
		};
	}

	for (const [childKey, child] of Object.entries(val)) {
		if (typeof child === "number" && Number.isFinite(child)) {
			return {
				label: humanizeKey(childKey),
				value: child,
				source: `${seg}.${metricSegment(childKey)}`,
			};
		}
	}
	return null;
}

/** Headline metric selection (C1):
 *  1. First declared metric marked `primary: true` (honoring `headlineKey` and ratio `.value`);
 *  2. First declared metric in declaration order from `contractMetrics` when none is marked `primary`;
 *  3. First recorded metric in order when no contract metadata is persisted.
 *  Never hardcodes metric names (like `"errorRate"`) and never takes `Math.max` across unrelated leaves. */
export function deriveHeadline(
	metrics: Array<{ name: string; value: unknown }>,
	contractMetrics?: readonly MetricContract[],
): Headline {
	const recordedByName = new Map(metrics.map((m) => [m.name, m]));
	const contractByName = new Map(
		(contractMetrics ?? []).map((c) => [c.name, c]),
	);

	if (contractMetrics && contractMetrics.length > 0) {
		const primaries = contractMetrics.filter((c) => c.primary === true);
		let vacuumPrimary: Headline | null = null;
		for (const primary of primaries) {
			const rec = recordedByName.get(primary.name);
			if (!rec) continue;
			const extracted = extractHeadlineFromMetric(rec, primary);
			if (extracted && extracted.value !== null) return extracted;
			if (extracted && !vacuumPrimary) vacuumPrimary = extracted;
		}
		if (primaries.length > 0 && vacuumPrimary) {
			return vacuumPrimary;
		}

		for (const declared of contractMetrics) {
			const rec = recordedByName.get(declared.name);
			if (!rec) continue;
			const extracted = extractHeadlineFromMetric(rec, declared);
			if (extracted && extracted.value !== null) return extracted;
		}
	}

	for (const metric of metrics) {
		const extracted = extractHeadlineFromMetric(
			metric,
			contractByName.get(metric.name),
		);
		if (extracted && extracted.value !== null) return extracted;
	}

	return { label: "No metric", value: null, source: "no metric" };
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

/** Resolve optional partition discriminator field when `stability.partition` is
 *  field-based and filters by `partition.of` (`partition.discriminatorField ?? "kind"`). */
export function discriminatorFieldOf(spec?: {
	partition?: unknown;
}): string | undefined {
	const partition = spec?.partition;
	if (
		!partition ||
		typeof partition !== "object" ||
		"extract" in partition ||
		(partition as { of?: unknown }).of === undefined
	) {
		return undefined;
	}
	const explicit = (partition as { discriminatorField?: unknown })
		.discriminatorField;
	return typeof explicit === "string" && explicit.length > 0
		? explicit
		: "kind";
}

/** Platform item display derive: prefers declared identityFields, then first
 *  non-discriminator string field, then any non-empty string field, else fallback. */
export function displayOfFields(
	fields: Record<string, unknown> | undefined,
	fallback: string,
	identityFields?: readonly string[],
	discriminatorField?: string,
): string {
	if (fields) {
		if (identityFields && identityFields.length > 0) {
			const parts = identityFields
				.map((key) => fields[key])
				.filter(
					(v): v is string | number =>
						(typeof v === "string" && v.length > 0) ||
						(typeof v === "number" && Number.isFinite(v)),
				)
				.map(String);
			if (parts.length > 0) return parts.join(" ");
		}
		for (const [key, value] of Object.entries(fields)) {
			if (discriminatorField !== undefined && key === discriminatorField) {
				continue;
			}
			if (typeof value === "string" && value.length > 0) return value;
		}
		for (const value of Object.values(fields)) {
			if (typeof value === "string" && value.length > 0) return value;
		}
	}
	return fallback;
}

/** Prefer `item.text` on StabilityItem, falling back to `displayOfFields`. */
export function displayOfItem(
	item: { id: string; text?: string; fields?: Record<string, unknown> },
	identityFields?: readonly string[],
	discriminatorField?: string,
): string {
	if (typeof item.text === "string" && item.text.length > 0) return item.text;
	return displayOfFields(
		item.fields,
		item.id,
		identityFields,
		discriminatorField,
	);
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
	contractMetrics?: MetricContract[];
	contractChecks?: PersistedCheckContract[];
	goldenTargets?: GoldenTargets;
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
async function computeRunIndex(
	client: Client,
	probes?: ReadonlyMap<string, { definition: RuntimeProbeDefinition }>,
): Promise<RunRecord[]> {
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
			FROM metrics ORDER BY rowid`),
		client.execute(`
			SELECT scope_id, computed_at, CAST(report_json AS BLOB) AS report_json,
			       typeof(report_json) AS report_json_storage
			FROM stability_reports WHERE report_kind = 'run_golden'`),
	]);
	const runRows = runs.rows as unknown as Row[];
	const distinctHashes = [
		...new Set(runRows.map((row) => str(row.probe_hash)).filter(Boolean)),
	];
	const contractByHash = new Map<
		string,
		{
			metrics: MetricContract[];
			checks: PersistedCheckContract[];
			goldenTargets?: GoldenTargets;
		}
	>();
	for (let i = 0; i < distinctHashes.length; i += 500) {
		const chunk = distinctHashes.slice(i, i + 500);
		const placeholders = chunk.map(() => "?").join(",");
		const defRows = await client.execute({
			sql: `SELECT hash, CAST(content_json AS BLOB) AS content_json,
			             typeof(content_json) AS content_json_storage
			      FROM definitions WHERE hash IN (${placeholders})`,
			args: chunk,
		});
		for (const row of defRows.rows as unknown as Row[]) {
			const content = storedJson(
				decodeStoredBody(row.content_json, row.content_json_storage),
			);
			contractByHash.set(str(row.hash), {
				metrics: parseContractMetrics(content),
				checks: parseContractChecks(content),
				goldenTargets: parseContractGoldenTargets(content),
			});
		}
	}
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
	const liveSnapByProbe = new Map<string, ProbeContractSnapshot | undefined>();
	const liveSnapOf = (
		probeId: string,
		liveDef: RuntimeProbeDefinition | undefined,
	): ProbeContractSnapshot | undefined => {
		if (!liveDef) return undefined;
		if (liveSnapByProbe.has(probeId)) return liveSnapByProbe.get(probeId);
		const snap = probeContractSnapshot(liveDef);
		liveSnapByProbe.set(probeId, snap);
		return snap;
	};
	return (runs.rows as unknown as Row[]).map((row): RunRecord => {
		const id = str(row.run_id);
		const probeId = str(row.probe_id);
		const probeHash = str(row.probe_hash);
		const agg = aggBy.get(id);
		const runMetrics = metricsBy.get(id) ?? [];
		const persistedContract = contractByHash.get(probeHash);
		const liveDef = probes?.get(probeId)?.definition;
		const liveSnap = liveSnapOf(probeId, liveDef);
		const mergedMetrics = mergeContractMetrics(
			persistedContract?.metrics,
			liveDef,
			liveSnap,
		);
		const mergedChecks = mergeContractChecks(
			persistedContract?.checks,
			liveDef,
			liveSnap,
		);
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
			probeId,
			probeHash,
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
			...(mergedMetrics.length > 0 ? { contractMetrics: mergedMetrics } : {}),
			...(mergedChecks.length > 0 ? { contractChecks: mergedChecks } : {}),
			...(persistedContract?.goldenTargets
				? { goldenTargets: persistedContract.goldenTargets }
				: liveSnap?.goldenTargets
					? { goldenTargets: liveSnap.goldenTargets }
					: {}),
			headline: deriveHeadline(
				runMetrics,
				mergedMetrics.length > 0 ? mergedMetrics : undefined,
			),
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
export async function loadRunIndex(
	client: Client,
	probes?: ReadonlyMap<string, { definition: RuntimeProbeDefinition }>,
): Promise<RunRecord[]> {
	return computeRunIndex(client, probes);
}

export function toRunSummary(r: RunRecord): RunSummary {
	const meta = datasetMeta(r.datasetRef);
	return {
		id: r.id,
		shortId: r.id.slice(0, 8),
		probeId: r.probeId,
		probeHash: r.probeHash.slice(0, 8),
		status: r.status as RunSummary["status"],
		kind: r.kind as RunSummary["kind"],
		startedAt: r.startedAt,
		datasetRef: r.datasetRef,
		datasetLabel: datasetLabelOf(r.datasetRef),
		datasetNote: meta.note,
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

/** Preserve all 5 canonical v0.1.1 metric shapes (scalar, ratio, distribution,
 *  funnel, stats) AND general nested JSON objects/arrays without turning nested
 *  values into `"n/a"`, attaching declared ContractMetric metadata when present. */
export function toMetricValues(
	metrics: Array<{ name: string; value: unknown }>,
	contractMetrics?: readonly MetricContract[],
): MetricValue[] {
	const contractByName = new Map(
		(contractMetrics ?? []).map((c) => [c.name, c]),
	);
	const presentNames = new Set(metrics.map((m) => m.name));
	const primaryName = selectPrimaryMetricName(presentNames, contractMetrics);
	return metrics.map(({ name, value }) => {
		const contract = contractByName.get(name);
		const normalizedValue: MetricValue["value"] =
			typeof value === "number"
				? Number.isFinite(value)
					? value
					: null
				: value === null || value === undefined
					? null
					: Array.isArray(value)
						? { items: value }
						: typeof value === "object"
							? (value as Record<string, unknown>)
							: { value: String(value) };
		return {
			name,
			value: normalizedValue,
			...(contract?.desc !== undefined ? { desc: contract.desc } : {}),
			...(contract?.formula !== undefined ? { formula: contract.formula } : {}),
			...(contract?.kind !== undefined ? { kind: contract.kind } : {}),
			...(contract?.unit !== undefined ? { unit: contract.unit } : {}),
			...(contract?.polarity !== undefined
				? { polarity: contract.polarity }
				: {}),
			...(contract?.target !== undefined ? { target: contract.target } : {}),
			...(primaryName !== undefined && name === primaryName
				? { primary: true }
				: {}),
			...(contract?.headlineKey !== undefined
				? { headlineKey: contract.headlineKey }
				: {}),
		};
	});
}
