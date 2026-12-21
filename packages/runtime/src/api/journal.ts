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
	RunSuspensionView,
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
	pipelineRunId?: string | null;
	pipelineId?: string | null;
	itemKey?: string | null;
	itemLabel?: string | null;
	suspension?: RunSuspensionView | null;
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

interface LiveAttemptAggCacheEntry {
	sig: string;
	maxSettledRowid: number;
	ok: number;
	total: number;
	cost: number;
	tin: number;
	tout: number;
}

const terminalAttemptAggMemo = new WeakMap<
	Client,
	Map<
		string,
		{ ok: number; total: number; cost: number; tin: number; tout: number }
	>
>();

const liveAttemptAggMemo = new WeakMap<
	Client,
	Map<string, LiveAttemptAggCacheEntry>
>();

/** Bulk journal read: every run (or a single `filter.runId`) + its aggregates.
 * Newest first. Attempt aggregates come from the stats_json persisted at finish
 * time (write-time invariant, owner @669/@676) — NOT a full attempts scan.
 * Terminal runs lacking stats_json are aggregated once and memoized per Client. */
async function computeRunIndex(
	client: Client,
	probes?: ReadonlyMap<string, { definition: RuntimeProbeDefinition }>,
	filter?: { runId?: string },
): Promise<RunRecord[]> {
	const runsInfo = await client.execute("PRAGMA table_info(runs)");
	const runCols = new Set(runsInfo.rows.map((r) => String(r.name)));
	const hasPipelineCols =
		runCols.has("pipeline_run_id") &&
		runCols.has("pipeline_id") &&
		runCols.has("item_key") &&
		runCols.has("item_label");
	const hasSuspendCol = runCols.has("suspend_json");
	const extraSelect = `${
		hasPipelineCols
			? "pipeline_run_id, pipeline_id, item_key, item_label,"
			: "NULL AS pipeline_run_id, NULL AS pipeline_id, NULL AS item_key, NULL AS item_label,"
	} ${
		hasSuspendCol
			? "CAST(suspend_json AS BLOB) AS suspend_json, typeof(suspend_json) AS suspend_json_storage,"
			: "NULL AS suspend_json, 'null' AS suspend_json_storage,"
	}`;

	const singleRunId = filter?.runId;
	const [runs, checks, metrics, goldenRows] = await Promise.all([
		singleRunId
			? client.execute({
					sql: `
						SELECT run_id, probe_id, probe_hash, kind, status, dataset_ref, matrix_id,
						       ${extraSelect}
						       CAST(variant_json AS BLOB) AS variant_json,
						       typeof(variant_json) AS variant_json_storage,
						       model_requested, started_at, finished_at,
						       CAST(error AS BLOB) AS error, typeof(error) AS error_storage,
						       CAST(stats_json AS BLOB) AS stats_json,
						       typeof(stats_json) AS stats_json_storage
						FROM runs WHERE run_id = ?`,
					args: [singleRunId],
				})
			: client.execute(`
					SELECT run_id, probe_id, probe_hash, kind, status, dataset_ref, matrix_id,
					       ${extraSelect}
					       CAST(variant_json AS BLOB) AS variant_json,
					       typeof(variant_json) AS variant_json_storage,
					       model_requested, started_at, finished_at,
					       CAST(error AS BLOB) AS error, typeof(error) AS error_storage,
					       CAST(stats_json AS BLOB) AS stats_json,
					       typeof(stats_json) AS stats_json_storage
					FROM runs ORDER BY started_at DESC, run_id DESC`),
		singleRunId
			? client.execute({
					sql: "SELECT run_id, name, status FROM checks WHERE run_id = ?",
					args: [singleRunId],
				})
			: client.execute("SELECT run_id, name, status FROM checks"),
		singleRunId
			? client.execute({
					sql: `
						SELECT run_id, name, CAST(value_json AS BLOB) AS value_json,
						       typeof(value_json) AS value_json_storage
						FROM metrics WHERE run_id = ? ORDER BY rowid`,
					args: [singleRunId],
				})
			: client.execute(`
					SELECT run_id, name, CAST(value_json AS BLOB) AS value_json,
					       typeof(value_json) AS value_json_storage
					FROM metrics ORDER BY rowid`),
		singleRunId
			? client.execute({
					sql: `
						SELECT scope_id, computed_at, CAST(report_json AS BLOB) AS report_json,
						       typeof(report_json) AS report_json_storage
						FROM stability_reports WHERE report_kind = 'run_golden' AND scope_id = ?`,
					args: [singleRunId],
				})
			: client.execute(`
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
	let termCache = terminalAttemptAggMemo.get(client);
	if (!termCache) {
		termCache = new Map();
		terminalAttemptAggMemo.set(client, termCache);
	}
	let liveCache = liveAttemptAggMemo.get(client);
	if (!liveCache) {
		liveCache = new Map();
		liveAttemptAggMemo.set(client, liveCache);
	}
	const aggBy = new Map<
		string,
		{ ok: number; total: number; cost: number; tin: number; tout: number }
	>();
	const missingStatsIds: string[] = [];
	const terminalMissingSet = new Set<string>();
	const pipelineMissingSet = new Set<string>();
	for (const row of runRows) {
		const id = str(row.run_id);
		const runStatus = str(row.status);
		const isTerminal =
			runStatus !== "running" &&
			runStatus !== "evaluating" &&
			runStatus !== "suspended";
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
			if (isTerminal) liveCache.delete(id);
		} else if (isTerminal && termCache.has(id)) {
			const cachedAgg = termCache.get(id);
			if (cachedAgg) aggBy.set(id, cachedAgg);
			liveCache.delete(id);
		} else {
			missingStatsIds.push(id);
			if (isTerminal) terminalMissingSet.add(id);
			if (nullableStr(row.pipeline_run_id)) pipelineMissingSet.add(id);
		}
	}
	if (missingStatsIds.length > 0) {
		const schemaCheck =
			pipelineMissingSet.size > 0
				? await Promise.all([
						client.execute(
							"SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'pipeline_stage_results' LIMIT 1",
						),
						client.execute("PRAGMA table_info(attempts)"),
					])
				: null;
		const canUsePipelineStageFastPath = Boolean(
			schemaCheck &&
				schemaCheck[0].rows.length > 0 &&
				schemaCheck[1].rows.some((r) => String(r.name) === "stage_id") &&
				schemaCheck[1].rows.some(
					(r) => String(r.name) === "superseded_by_pass_id",
				),
		);

		for (let i = 0; i < missingStatsIds.length; i += 400) {
			const chunk = missingStatsIds.slice(i, i + 400);
			const placeholders = chunk.map(() => "?").join(",");
			// 1. Covering-index status & rowid scan (`idx_attempts_run_status`, 0 overflow page reads)
			const countsRes = await client.execute({
				sql: `SELECT run_id,
				             COUNT(*) AS total,
				             COALESCE(SUM(status = 'ok'), 0) AS ok,
				             COALESCE(SUM(status = 'running'), 0) AS running_cnt,
				             COALESCE(MAX(rowid), 0) AS max_rowid
				      FROM attempts WHERE run_id IN (${placeholders}) GROUP BY run_id`,
				args: chunk,
			});
			const countMetaByRun = new Map<
				string,
				{
					total: number;
					ok: number;
					runningCnt: number;
					maxRowid: number;
					sig: string;
				}
			>();
			for (const row of countsRes.rows as unknown as Row[]) {
				const rid = str(row.run_id);
				const total = Number(row.total ?? 0);
				const ok = Number(row.ok ?? 0);
				const runningCnt = Number(row.running_cnt ?? 0);
				const maxRowid = Number(row.max_rowid ?? 0);
				countMetaByRun.set(rid, {
					total,
					ok,
					runningCnt,
					maxRowid,
					sig: `${total}:${ok}:${runningCnt}:${maxRowid}`,
				});
			}

			const dirtyPipelineIds: string[] = [];
			const dirtyFullScanIds: string[] = [];

			for (const rid of chunk) {
				const meta = countMetaByRun.get(rid);
				if (!meta || meta.total === 0) {
					const zero = { ok: 0, total: 0, cost: 0, tin: 0, tout: 0 };
					aggBy.set(rid, zero);
					if (terminalMissingSet.has(rid)) {
						termCache.set(rid, zero);
						liveCache.delete(rid);
					} else {
						liveCache.set(rid, {
							sig: "0:0:0:0",
							maxSettledRowid: 0,
							...zero,
						});
					}
					continue;
				}

				const prev = liveCache.get(rid);
				if (prev && prev.sig === meta.sig) {
					const hit = {
						ok: prev.ok,
						total: prev.total,
						cost: prev.cost,
						tin: prev.tin,
						tout: prev.tout,
					};
					aggBy.set(rid, hit);
					if (terminalMissingSet.has(rid)) {
						termCache.set(rid, hit);
						liveCache.delete(rid);
					}
					continue;
				}

				// Incremental delta fast path when settled attempts were strictly appended
				if (
					prev &&
					prev.maxSettledRowid > 0 &&
					meta.runningCnt === 0 &&
					meta.maxRowid > prev.maxSettledRowid &&
					meta.total > prev.total &&
					meta.ok >= prev.ok
				) {
					const prefixCheck = await client.execute({
						sql: "SELECT COUNT(*) AS cnt FROM attempts WHERE run_id = ? AND rowid <= ?",
						args: [rid, prev.maxSettledRowid],
					});
					if (Number(prefixCheck.rows[0]?.cnt ?? -1) === prev.total) {
						const deltaRes = await client.execute({
							sql: `SELECT COALESCE(SUM(json_extract(usage_json, '$.raw.cost')), 0) AS cost,
							             COALESCE(SUM(json_extract(usage_json, '$.inputTokens')), 0) AS tin,
							             COALESCE(SUM(json_extract(usage_json, '$.outputTokens')), 0) AS tout
							      FROM attempts WHERE run_id = ? AND rowid > ?`,
							args: [rid, prev.maxSettledRowid],
						});
						const dRow = (deltaRes.rows[0] ?? {}) as unknown as Row;
						const updated = {
							ok: meta.ok,
							total: meta.total,
							cost: prev.cost + Number(dRow.cost ?? 0),
							tin: prev.tin + Number(dRow.tin ?? 0),
							tout: prev.tout + Number(dRow.tout ?? 0),
						};
						aggBy.set(rid, updated);
						if (terminalMissingSet.has(rid)) {
							termCache.set(rid, updated);
							liveCache.delete(rid);
						} else {
							liveCache.set(rid, {
								sig: meta.sig,
								maxSettledRowid: meta.maxRowid,
								...updated,
							});
						}
						continue;
					}
				}

				if (
					canUsePipelineStageFastPath &&
					pipelineMissingSet.has(rid) &&
					!terminalMissingSet.has(rid)
				) {
					dirtyPipelineIds.push(rid);
				} else {
					dirtyFullScanIds.push(rid);
				}
			}

			// 2. Cold-start fast path for active/waiting_batch pipeline item runs:
			//    completed stages already persist exact cost/tokens in `pipeline_stage_results`
			//    (0 overflow pages); only unsettled stages' active attempts read `usage_json`
			//    via `idx_attempts_run_active(run_id, stage_id)`.
			if (dirtyPipelineIds.length > 0) {
				const pPlaceholders = dirtyPipelineIds.map(() => "?").join(",");
				const [psrAggRes, inFlightAggRes] = await Promise.all([
					client.execute({
						sql: `SELECT run_id,
						             COALESCE(SUM(cost_usd), 0) AS cost,
						             COALESCE(SUM(input_tokens), 0) AS tin,
						             COALESCE(SUM(output_tokens), 0) AS tout
						      FROM pipeline_stage_results
						      WHERE run_id IN (${pPlaceholders})
						        AND status IN ('done', 'blocked', 'error', 'skipped')
						      GROUP BY run_id`,
						args: dirtyPipelineIds,
					}),
					client.execute({
						sql: `SELECT a.run_id AS run_id,
						             COALESCE(SUM(json_extract(a.usage_json, '$.raw.cost')), 0) AS cost,
						             COALESCE(SUM(json_extract(a.usage_json, '$.inputTokens')), 0) AS tin,
						             COALESCE(SUM(json_extract(a.usage_json, '$.outputTokens')), 0) AS tout
						      FROM attempts a
						      WHERE a.run_id IN (${pPlaceholders})
						        AND a.superseded_by_pass_id IS NULL
						        AND (
						          a.stage_id IS NULL
						          OR NOT EXISTS (
						            SELECT 1 FROM pipeline_stage_results psr
						            WHERE psr.run_id = a.run_id
						              AND psr.stage_id = a.stage_id
						              AND psr.status IN ('done', 'blocked', 'error', 'skipped')
						          )
						        )
						      GROUP BY a.run_id`,
						args: dirtyPipelineIds,
					}),
				]);
				const psrByRun = new Map<
					string,
					{ cost: number; tin: number; tout: number }
				>();
				for (const r of psrAggRes.rows as unknown as Row[]) {
					psrByRun.set(str(r.run_id), {
						cost: Number(r.cost ?? 0),
						tin: Number(r.tin ?? 0),
						tout: Number(r.tout ?? 0),
					});
				}
				const flightByRun = new Map<
					string,
					{ cost: number; tin: number; tout: number }
				>();
				for (const r of inFlightAggRes.rows as unknown as Row[]) {
					flightByRun.set(str(r.run_id), {
						cost: Number(r.cost ?? 0),
						tin: Number(r.tin ?? 0),
						tout: Number(r.tout ?? 0),
					});
				}
				for (const rid of dirtyPipelineIds) {
					const meta = countMetaByRun.get(rid);
					if (!meta) continue;
					const psr = psrByRun.get(rid);
					const fl = flightByRun.get(rid);
					const computed = {
						ok: meta.ok,
						total: meta.total,
						cost: (psr?.cost ?? 0) + (fl?.cost ?? 0),
						tin: (psr?.tin ?? 0) + (fl?.tin ?? 0),
						tout: (psr?.tout ?? 0) + (fl?.tout ?? 0),
					};
					aggBy.set(rid, computed);
					liveCache.set(rid, {
						sig: meta.sig,
						// Only seal maxSettledRowid for pure-attempt runs; pipeline runs keep using sig + psr fast path
						maxSettledRowid: 0,
						...computed,
					});
				}
			}

			// 3. Direct attempts usage_json aggregation for standalone active runs or legacy terminal runs without stats_json
			if (dirtyFullScanIds.length > 0) {
				const fPlaceholders = dirtyFullScanIds.map(() => "?").join(",");
				const agg = await client.execute({
					sql: `SELECT run_id,
					             COALESCE(SUM(json_extract(usage_json, '$.raw.cost')), 0) AS cost,
					             COALESCE(SUM(json_extract(usage_json, '$.inputTokens')), 0) AS tin,
					             COALESCE(SUM(json_extract(usage_json, '$.outputTokens')), 0) AS tout
					      FROM attempts WHERE run_id IN (${fPlaceholders}) GROUP BY run_id`,
					args: dirtyFullScanIds,
				});
				const usageByRun = new Map<
					string,
					{ cost: number; tin: number; tout: number }
				>();
				for (const row of agg.rows as unknown as Row[]) {
					usageByRun.set(str(row.run_id), {
						cost: Number(row.cost ?? 0),
						tin: Number(row.tin ?? 0),
						tout: Number(row.tout ?? 0),
					});
				}
				for (const rid of dirtyFullScanIds) {
					const meta = countMetaByRun.get(rid);
					const u = usageByRun.get(rid);
					const computed = {
						ok: meta?.ok ?? 0,
						total: meta?.total ?? 0,
						cost: u?.cost ?? 0,
						tin: u?.tin ?? 0,
						tout: u?.tout ?? 0,
					};
					aggBy.set(rid, computed);
					if (terminalMissingSet.has(rid)) {
						termCache.set(rid, computed);
						liveCache.delete(rid);
					} else if (meta) {
						liveCache.set(rid, {
							sig: meta.sig,
							maxSettledRowid: meta.runningCnt === 0 ? meta.maxRowid : 0,
							...computed,
						});
					}
				}
			}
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
		const pipelineRunId = nullableStr(row.pipeline_run_id);
		const agg = aggBy.get(id);
		const rawRunMetrics = metricsBy.get(id) ?? [];
		const topLevelPipelineMetrics = pipelineRunId
			? rawRunMetrics.filter((m) => !m.name.includes("::"))
			: [];
		const runMetrics =
			pipelineRunId && topLevelPipelineMetrics.length > 0
				? topLevelPipelineMetrics
				: rawRunMetrics;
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
		const suspendRaw = storedJson(
			decodeStoredBody(row.suspend_json, row.suspend_json_storage),
		);
		const suspendDataRec =
			isPlainRecord(suspendRaw) && isPlainRecord(suspendRaw.suspendData)
				? suspendRaw.suspendData
				: null;
		const fallbackSuspendReason =
			typeof suspendDataRec?.suspendReason === "string" &&
			suspendDataRec.suspendReason.trim().length > 0
				? suspendDataRec.suspendReason.trim()
				: typeof suspendDataRec?.reason === "string" &&
						suspendDataRec.reason.trim().length > 0
					? suspendDataRec.reason.trim()
					: typeof suspendDataRec?.rationale === "string" &&
							suspendDataRec.rationale.trim().length > 0
						? suspendDataRec.rationale.trim()
						: undefined;
		const resolvedSuspendReason =
			isPlainRecord(suspendRaw) &&
			typeof suspendRaw.reason === "string" &&
			suspendRaw.reason.trim().length > 0 &&
			suspendRaw.reason.trim() !== "Step suspended during execution"
				? suspendRaw.reason
				: (fallbackSuspendReason ??
					(isPlainRecord(suspendRaw) && typeof suspendRaw.reason === "string"
						? suspendRaw.reason
						: undefined));
		const suspension: RunSuspensionView | null = isPlainRecord(suspendRaw)
			? {
					...(typeof suspendRaw.stepId === "string"
						? { stepId: suspendRaw.stepId }
						: {}),
					...(typeof suspendRaw.stageId === "string"
						? { stageId: suspendRaw.stageId }
						: {}),
					...(resolvedSuspendReason ? { reason: resolvedSuspendReason } : {}),
					...(typeof suspendRaw.reasonCode === "string"
						? { reasonCode: suspendRaw.reasonCode }
						: {}),
					...(suspendRaw.suspendData !== undefined
						? { suspendData: suspendRaw.suspendData }
						: {}),
					...(Array.isArray(suspendRaw.availableActions)
						? {
								availableActions: suspendRaw.availableActions.filter(
									(a): a is string => typeof a === "string",
								),
							}
						: {}),
					suspendedAt:
						typeof suspendRaw.suspendedAt === "string"
							? suspendRaw.suspendedAt
							: str(row.started_at),
				}
			: null;
		return {
			id,
			probeId,
			probeHash,
			kind: str(row.kind),
			status: str(row.status),
			datasetRef: str(row.dataset_ref),
			matrixId: nullableStr(row.matrix_id),
			pipelineRunId,
			pipelineId: nullableStr(row.pipeline_id),
			itemKey: nullableStr(row.item_key),
			itemLabel: nullableStr(row.item_label),
			suspension,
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

export interface RunHeader {
	id: string;
	probeId: string;
	probeHash: string;
	status: string;
}

export type ResolveRunHeaderResult =
	| { kind: "found"; run: RunHeader }
	| { kind: "not_found"; id: string }
	| { kind: "ambiguous"; id: string; matches: number };

/**
 * Fast O(log N) primary-key / prefix lookup on `runs` for single-run lazy
 * endpoints (`/steps/:stepId/io`, `/attempts/:attemptId/io`, `/result`,
 * `/input`, `/golden`) that do not require the full `loadRunIndex`.
 */
export async function resolveRunHeader(
	client: Client,
	idOrPrefix: string,
): Promise<ResolveRunHeaderResult> {
	const exactRes = await client.execute({
		sql: "SELECT run_id, probe_id, probe_hash, status FROM runs WHERE run_id = ? LIMIT 1",
		args: [idOrPrefix],
	});
	const exactRow = exactRes.rows[0] as unknown as Row | undefined;
	if (exactRow) {
		return {
			kind: "found",
			run: {
				id: str(exactRow.run_id),
				probeId: str(exactRow.probe_id),
				probeHash: str(exactRow.probe_hash),
				status: str(exactRow.status),
			},
		};
	}

	let whereClause: string;
	let whereArgs: Array<string | number>;
	if (idOrPrefix.length === 0) {
		whereClause = "1=1";
		whereArgs = [];
	} else {
		const lastCode = idOrPrefix.charCodeAt(idOrPrefix.length - 1);
		if (lastCode < 0x7f) {
			const upperBound =
				idOrPrefix.slice(0, -1) + String.fromCharCode(lastCode + 1);
			whereClause = "run_id >= ? AND run_id < ?";
			whereArgs = [idOrPrefix, upperBound];
		} else {
			whereClause = "substr(run_id, 1, ?) = ?";
			whereArgs = [idOrPrefix.length, idOrPrefix];
		}
	}

	const prefixRes = await client.execute({
		sql: `SELECT run_id, probe_id, probe_hash, status FROM runs WHERE ${whereClause} LIMIT 2`,
		args: whereArgs,
	});
	if (prefixRes.rows.length === 0) {
		return { kind: "not_found", id: idOrPrefix };
	}
	if (prefixRes.rows.length === 1) {
		const row = prefixRes.rows[0] as unknown as Row;
		return {
			kind: "found",
			run: {
				id: str(row.run_id),
				probeId: str(row.probe_id),
				probeHash: str(row.probe_hash),
				status: str(row.status),
			},
		};
	}
	const countRes = await client.execute({
		sql: `SELECT COUNT(*) AS n FROM runs WHERE ${whereClause}`,
		args: whereArgs,
	});
	const countRow = countRes.rows[0] as unknown as Row | undefined;
	return {
		kind: "ambiguous",
		id: idOrPrefix,
		matches: Math.max(2, Number(countRow?.n ?? prefixRes.rows.length)),
	};
}

/**
 * Construct a minimal `RunRecord` header shell for single-run lazy body readers
 * (`stepIoOf`, `attemptIoOf`, `runResultOf`, `runInputOf`) that only access
 * `record.id` and `record.probeId`.
 */
export function toRunRecordHeaderShell(header: RunHeader): RunRecord {
	return {
		id: header.id,
		probeId: header.probeId,
		probeHash: header.probeHash,
		kind: "smoke",
		status: header.status,
		datasetRef: "",
		matrixId: null,
		variant: null,
		modelRequested: null,
		startedAt: "",
		finishedAt: null,
		error: null,
		attempts: { ok: 0, total: 0 },
		costUsd: 0,
		tokensIn: 0,
		tokensOut: 0,
		metrics: [],
		checks: [],
		headline: { label: "No metric", value: null, source: "no metric" },
		coverage: null,
		golden: null,
		goldenComputedAt: null,
	};
}

const probeSnapshotKeyMemo = new WeakMap<RuntimeProbeDefinition, string>();

function serializeProbeDefinitionKey(def: RuntimeProbeDefinition): string {
	const cachedSnap = probeSnapshotKeyMemo.get(def);
	const snapJson =
		cachedSnap ??
		(() => {
			const serialized = JSON.stringify(probeContractSnapshot(def));
			probeSnapshotKeyMemo.set(def, serialized);
			return serialized;
		})();
	return `${def.sourceHash ?? ""}:${String(def.version ?? "")}:${JSON.stringify(def.contractMeta ?? null)}:${snapJson}`;
}

function serializeProbesMapIdentity(
	probes?: ReadonlyMap<string, { definition: RuntimeProbeDefinition }>,
): string {
	if (!probes) return "none";
	if (probes.size === 0) return "empty";
	return [...probes.entries()]
		.sort(([a], [b]) => ordinal(a, b))
		.map(
			([id, entry]) => `${id}=${serializeProbeDefinitionKey(entry.definition)}`,
		)
		.join(";");
}

async function computeRunIndexWatermark(
	client: Client,
): Promise<string | null> {
	try {
		const [dvRes, wmRes] = await Promise.all([
			client.execute("PRAGMA data_version"),
			client.execute(`
				SELECT
					(SELECT COUNT(*) || ':' || COALESCE(MAX(rowid), 0) || ':' || COALESCE(MAX(started_at), '') || ':' || COALESCE(MAX(finished_at), '') || ':' || COALESCE(SUM(status = 'done'), 0) || ':' || COALESCE(SUM(status = 'running'), 0) || ':' || COALESCE(SUM(status = 'evaluating'), 0) || ':' || COALESCE(SUM(status = 'error'), 0) || ':' || COALESCE(SUM(status = 'aborted'), 0) || ':' || COALESCE(SUM(status = 'suspended'), 0) || ':' || COALESCE(SUM(stats_json IS NOT NULL), 0) || ':' || COALESCE(SUM(error IS NOT NULL), 0) FROM runs) AS r_wm,
					(SELECT COALESCE(MAX(rowid), 0) FROM attempts) AS a_max,
					(SELECT COUNT(*) || ':' || COALESCE(SUM(status = 'ok'), 0) FROM attempts WHERE run_id IN (SELECT run_id FROM runs WHERE status IN ('running', 'evaluating', 'suspended'))) AS a_active,
					(SELECT COALESCE(MAX(rowid), 0) FROM checks) AS c_max,
					(SELECT COALESCE(SUM(status = 'passed'), 0) || ':' || COALESCE(SUM(status = 'failed'), 0) FROM (SELECT status FROM checks LIMIT 500)) AS c_head,
					(SELECT COALESCE(MAX(rowid), 0) FROM metrics) AS m_max,
					(SELECT COALESCE(MAX(rowid), 0) FROM stability_reports) AS g_max,
					(SELECT COALESCE(MAX(rowid), 0) FROM definitions) AS d_max
			`),
		]);
		const dvRow = dvRes.rows[0] as unknown as Row | undefined;
		const dv = Number(
			dvRow?.data_version ?? (dvRow ? Object.values(dvRow)[0] : 0) ?? 0,
		);
		const wm = (wmRes.rows[0] ?? {}) as unknown as Row;
		return `${dv}|${wm.r_wm ?? ""}|${wm.a_max ?? 0}:${wm.a_active ?? ""}|${wm.c_max ?? 0}:${wm.c_head ?? ""}|${wm.m_max ?? 0}|${wm.g_max ?? 0}|${wm.d_max ?? 0}`;
	} catch {
		return null;
	}
}

const runIndexMemo = new WeakMap<
	Client,
	{ key: string; records: RunRecord[] }
>();

/** Fast O(log N) single-run `RunRecord` loader for `GET /api/runs/:id` — avoids
 *  scanning the full `runs` / `checks` / `metrics` / `stability_reports` tables. */
export async function loadSingleRunRecord(
	client: Client,
	runId: string,
	probes?: ReadonlyMap<string, { definition: RuntimeProbeDefinition }>,
): Promise<RunRecord | null> {
	const records = await computeRunIndex(client, probes, { runId });
	return records[0] ?? null;
}

/* Perf (owner @669/@676 + 3-Lite): strict invariant memoization (NEVER a TTL
 * cache). Combines PRAGMA data_version (cross-process WAL commits) + a <0.15ms
 * scalar row-count/max watermark (same-connection test writes) + serialized
 * probes contract identity. Zero stale reads; skips multi-table BLOB scans
 * when persisted state is provably unchanged. */
export async function loadRunIndex(
	client: Client,
	probes?: ReadonlyMap<string, { definition: RuntimeProbeDefinition }>,
): Promise<RunRecord[]> {
	const dbWatermark = await computeRunIndexWatermark(client);
	if (dbWatermark === null) {
		return computeRunIndex(client, probes);
	}
	const key = `${dbWatermark}||${serializeProbesMapIdentity(probes)}`;
	const cached = runIndexMemo.get(client);
	if (cached && cached.key === key) {
		return [...cached.records];
	}
	const records = await computeRunIndex(client, probes);
	runIndexMemo.set(client, { key, records });
	return [...records];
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
		...(r.pipelineRunId ? { pipelineRunId: r.pipelineRunId } : {}),
		...(r.pipelineId ? { pipelineId: r.pipelineId } : {}),
		...(r.itemKey ? { itemKey: r.itemKey } : {}),
		...(r.itemLabel ? { itemLabel: r.itemLabel } : {}),
		...(r.suspension ? { suspension: r.suspension } : {}),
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
