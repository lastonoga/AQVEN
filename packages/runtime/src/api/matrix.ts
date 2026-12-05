/**
 * StabilityReport assembly (backend-gaps #11/#12): persisted report_json
 * (readStabilityReport — no embedder) + journal assembly of MatrixRunRow /
 * issues / fieldsData / stepStatuses / byRunCharts, exactly the Phase A
 * real-data conventions (fixtures buildStabilityReport), but data-first:
 * no probe-specific literals (weakest field, gates, step ids, constant
 * fields are all derived from the payload/journal/live spec).
 *
 * schemaOlderThanSnapshot: stored ok-partition without memberships (the
 * -232109 case) — the snapshot predates the current report schema.
 */
import path from "node:path";
import { stableStringify } from "@aqven/core";
import {
	ISSUE_KINDS,
	ITEM_STABILITY_STATES,
	type IssueKind,
	type ItemStabilityState,
	isOneOf,
} from "@aqven/db/enums";
import type {
	CheckStatus,
	FieldStability,
	IssueItem,
	MatrixCheckSummary,
	MatrixMetricSummary,
	MatrixNumericSeriesSummary,
	MatrixRunRow,
	MetricContract,
	MetricPolarity,
	MetricTarget,
	PartitionReport,
	PresenceState,
	StabilityReport,
} from "@aqven/shared";
import type { Client } from "@libsql/client";
import { probeContractSnapshot } from "../contract-snapshot";
import type {
	StabilityReportPayload,
	StoredMatrixItemAnalysis,
} from "../lifecycle";
import {
	canonicalIssueAnalysis,
	deriveMatrixEntityStates,
	diffFingerprintInputs,
	readStabilityReport,
	resolveRepeatsPlanned,
	supersededByOf,
	withCanonicalFlakyCounts,
} from "../lifecycle";
import type { PartitionReport as RuntimePartitionReport } from "../partition";
import type { StabilitySpec } from "../stability";
import { fieldInCompareUniverse } from "../stability";
import { embedderModelOf, embedderOf, lifecycleCtx, probeOf } from "./context";
import type { ApiContext } from "./context";
import {
	contentDescriptorsOf,
	fieldRulesOf,
	identitySourceOf,
	partitionSpecOf,
} from "./definition";
import {
	buildStaleReasons,
	freshnessOf,
	recomputeAvailability,
} from "./freshness";
import { goldenBindingOf } from "./golden";
import {
	type PersistedCheckContract,
	type RunRecord,
	datasetMeta,
	deriveHeadline,
	discriminatorFieldOf,
	displayOfFields,
	displayOfItem,
	mergeContractChecks,
	mergeContractMetrics,
	msBetween,
	round4,
	selectPrimaryMetricName,
} from "./journal";

type Row = Record<string, unknown>;

const ZERO_RANGE = { mean: 0, min: 0, max: 0 };

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function interpolatePercentile(sorted: readonly number[], pct: number): number {
	if (sorted.length === 1) return sorted[0] as number;
	const scaled = (sorted.length - 1) * pct;
	const lo = Math.floor(scaled / 100);
	const hi = Math.ceil(scaled / 100);
	const rem = scaled - lo * 100;
	const loVal = sorted[lo] as number;
	const hiVal = sorted[hi] as number;
	return (loVal * (100 - rem) + hiVal * rem) / 100;
}

function averageOf(values: readonly number[]): number {
	let sum = 0;
	for (const v of values) sum += v;
	return sum / values.length;
}

function meetsMetricTarget(
	value: number,
	target: number | MetricTarget,
	polarity?: MetricPolarity,
): boolean {
	if (typeof target === "number") {
		if (polarity === "lower") return value <= target;
		if (polarity === "neutral") return value === target;
		return value >= target;
	}
	return (
		(target.min === undefined || value >= target.min) &&
		(target.max === undefined || value <= target.max)
	);
}

function summarizeNumericSeries(
	byRun: { rep: number; runId: string; value: number | null }[],
	target?: number | MetricTarget,
	polarity?: MetricPolarity,
): MatrixNumericSeriesSummary {
	const finite = byRun
		.map((entry) => entry.value)
		.filter((v): v is number => isFiniteNumber(v));
	const sorted = [...finite].sort((a, b) => a - b);
	const evaluatedRuns = sorted.length;
	const targetMetRuns =
		target !== undefined
			? finite.filter((v) => meetsMetricTarget(v, target, polarity)).length
			: undefined;
	if (evaluatedRuns === 0) {
		return {
			evaluatedRuns: 0,
			mean: null,
			min: null,
			p50: null,
			max: null,
			...(targetMetRuns !== undefined ? { targetMetRuns } : {}),
			byRun,
		};
	}
	return {
		evaluatedRuns,
		mean: averageOf(sorted),
		min: sorted[0] as number,
		p50: interpolatePercentile(sorted, 50),
		max: sorted[evaluatedRuns - 1] as number,
		...(targetMetRuns !== undefined ? { targetMetRuns } : {}),
		byRun,
	};
}

function isRatioPayload(val: Record<string, unknown>): boolean {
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
		!isPlainObject(val.counts) &&
		("failed" in val || "succeeded" in val || "passed" in val)
	) {
		return true;
	}
	return false;
}

function isDistributionPayload(val: Record<string, unknown>): boolean {
	return typeof val.total === "number" && isPlainObject(val.counts);
}

function isStatsPayload(val: Record<string, unknown>): boolean {
	return (
		typeof val.count === "number" &&
		"mean" in val &&
		"p50" in val &&
		"p95" in val
	);
}

export function buildMatrixProbeMetrics(
	doneRuns: ReadonlyArray<{ rep: number; run: RunRecord }>,
	contractMetrics: readonly MetricContract[],
): MatrixMetricSummary[] {
	const contractByName = new Map(contractMetrics.map((c) => [c.name, c]));
	const orderedNames: string[] = [];
	const addName = (name: string) => {
		if (!orderedNames.includes(name)) orderedNames.push(name);
	};
	for (const c of contractMetrics) addName(c.name);
	for (const { run } of doneRuns) {
		for (const m of run.metrics) addName(m.name);
	}

	const entriesByName = new Map<
		string,
		Array<{ rep: number; runId: string; raw: unknown }>
	>();
	for (const name of orderedNames) {
		const entries: Array<{ rep: number; runId: string; raw: unknown }> = [];
		for (const { rep, run } of doneRuns) {
			const found = run.metrics.find((m) => m.name === name);
			if (found !== undefined) {
				entries.push({ rep, runId: run.id, raw: found.value });
			}
		}
		if (entries.length > 0) {
			entriesByName.set(name, entries);
		}
	}

	const evaluatedNames = orderedNames.filter((name) => entriesByName.has(name));
	const primaryName = selectPrimaryMetricName(
		new Set(evaluatedNames),
		contractMetrics,
	);

	return evaluatedNames.map((name): MatrixMetricSummary => {
		const contract = contractByName.get(name);
		const entries = entriesByName.get(name) ?? [];
		const base: MatrixMetricSummary = {
			name,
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
			evaluatedRuns: entries.length,
		};

		const nonNull = entries
			.map((e) => e.raw)
			.filter((v) => v !== null && v !== undefined);

		if (
			contract?.kind === "ratio" ||
			(nonNull.length > 0 &&
				nonNull.every((v) => isPlainObject(v) && isRatioPayload(v)))
		) {
			let numeratorSum = 0;
			let denominatorSum = 0;
			const byRun = entries.map((e) => {
				if (isPlainObject(e.raw)) {
					let num = 0;
					let den = 0;
					if (
						isFiniteNumber(e.raw.numerator) &&
						isFiniteNumber(e.raw.denominator)
					) {
						num = e.raw.numerator;
						den = e.raw.denominator;
					} else if (isFiniteNumber(e.raw.total)) {
						den = e.raw.total;
						num = isFiniteNumber(e.raw.failed)
							? e.raw.failed
							: isFiniteNumber(e.raw.passed)
								? e.raw.passed
								: isFiniteNumber(e.raw.succeeded)
									? e.raw.succeeded
									: 0;
					}
					numeratorSum += num;
					denominatorSum += den;
					const value =
						den > 0
							? isFiniteNumber(e.raw.value)
								? e.raw.value
								: num / den
							: null;
					return { rep: e.rep, runId: e.runId, value };
				}
				return {
					rep: e.rep,
					runId: e.runId,
					value: isFiniteNumber(e.raw) ? e.raw : null,
				};
			});
			const series = summarizeNumericSeries(
				byRun,
				contract?.target,
				contract?.polarity,
			);
			return {
				...base,
				ratio: {
					...series,
					numeratorSum,
					denominatorSum,
					pooledValue:
						denominatorSum > 0 ? numeratorSum / denominatorSum : null,
				},
			};
		}

		if (
			contract?.kind === "distribution" ||
			(nonNull.length > 0 &&
				nonNull.every((v) => isPlainObject(v) && isDistributionPayload(v)))
		) {
			const distObjs = entries
				.map((e) => e.raw)
				.filter(
					(v): v is Record<string, unknown> =>
						isPlainObject(v) && isPlainObject(v.counts),
				);
			const totals = distObjs.map((v) => v.total).filter(isFiniteNumber);
			const totalSum = totals.reduce((a, b) => a + b, 0);
			const totalMean = totals.length > 0 ? totalSum / totals.length : null;
			const keys: string[] = [];
			for (const obj of distObjs) {
				for (const k of Object.keys(obj.counts as Record<string, unknown>)) {
					if (!keys.includes(k)) keys.push(k);
				}
			}
			const buckets = keys.map((key) => {
				const vals = distObjs.map((obj) => {
					const rawCount = (obj.counts as Record<string, unknown>)[key];
					return isFiniteNumber(rawCount) ? rawCount : 0;
				});
				const keySum = vals.reduce((a, b) => a + b, 0);
				return {
					key,
					mean: vals.length > 0 ? keySum / vals.length : 0,
					min: vals.length > 0 ? Math.min(...vals) : 0,
					max: vals.length > 0 ? Math.max(...vals) : 0,
					share: totalSum > 0 ? keySum / totalSum : null,
				};
			});
			return {
				...base,
				distribution: { totalMean, buckets },
			};
		}

		if (
			contract?.kind === "funnel" ||
			(nonNull.length > 0 &&
				nonNull.every((v) => isPlainObject(v) && Array.isArray(v.stages)))
		) {
			const stageOrder: string[] = [];
			const stageValues = new Map<string, number[]>();
			for (const e of entries) {
				if (!isPlainObject(e.raw) || !Array.isArray(e.raw.stages)) continue;
				for (const s of e.raw.stages) {
					if (!isPlainObject(s) || typeof s.stage !== "string") continue;
					if (!stageOrder.includes(s.stage)) stageOrder.push(s.stage);
					if (isFiniteNumber(s.value)) {
						const list = stageValues.get(s.stage) ?? [];
						list.push(s.value);
						stageValues.set(s.stage, list);
					}
				}
			}
			const stages = stageOrder.map((stage) => {
				const vals = stageValues.get(stage) ?? [];
				return {
					stage,
					mean: vals.length > 0 ? averageOf(vals) : 0,
					min: vals.length > 0 ? Math.min(...vals) : 0,
					max: vals.length > 0 ? Math.max(...vals) : 0,
				};
			});
			return {
				...base,
				funnel: { stages },
			};
		}

		if (
			contract?.kind === "stats" ||
			(nonNull.length > 0 &&
				nonNull.every((v) => isPlainObject(v) && isStatsPayload(v)))
		) {
			const statObjs = entries.map((e) => e.raw).filter(isPlainObject);
			const counts = statObjs.map((v) => v.count).filter(isFiniteNumber);
			const means = statObjs.map((v) => v.mean).filter(isFiniteNumber);
			const p50s = statObjs.map((v) => v.p50).filter(isFiniteNumber);
			const p95s = statObjs.map((v) => v.p95).filter(isFiniteNumber);
			const mins = statObjs.map((v) => v.min).filter(isFiniteNumber);
			const maxes = statObjs.map((v) => v.max).filter(isFiniteNumber);
			return {
				...base,
				stats: {
					countMean: counts.length > 0 ? averageOf(counts) : 0,
					meanOfMeans: means.length > 0 ? averageOf(means) : null,
					p50Mean: p50s.length > 0 ? averageOf(p50s) : null,
					p95Mean: p95s.length > 0 ? averageOf(p95s) : null,
					min: mins.length > 0 ? Math.min(...mins) : null,
					max: maxes.length > 0 ? Math.max(...maxes) : 0,
				},
			};
		}

		if (
			contract?.kind === "scalar" ||
			nonNull.every((v) => typeof v === "number")
		) {
			const byRun = entries.map((e) => ({
				rep: e.rep,
				runId: e.runId,
				value: isFiniteNumber(e.raw) ? e.raw : null,
			}));
			return {
				...base,
				scalar: summarizeNumericSeries(
					byRun,
					contract?.target,
					contract?.polarity,
				),
			};
		}

		if (nonNull.some((v) => isPlainObject(v))) {
			const recObjs = entries.map((e) => e.raw).filter(isPlainObject);
			const seenKeys: string[] = [];
			for (const obj of recObjs) {
				for (const key of Object.keys(obj)) {
					if (!seenKeys.includes(key)) seenKeys.push(key);
				}
			}
			const orderedKeys =
				contract?.headlineKey && seenKeys.includes(contract.headlineKey)
					? [
							contract.headlineKey,
							...seenKeys.filter((k) => k !== contract.headlineKey),
						]
					: seenKeys;
			const numeric: NonNullable<
				MatrixMetricSummary["recordFields"]
			>["numeric"] = [];
			const categorical: NonNullable<
				MatrixMetricSummary["recordFields"]
			>["categorical"] = [];
			for (const key of orderedKeys) {
				const nums = recObjs.map((obj) => obj[key]).filter(isFiniteNumber);
				if (nums.length > 0) {
					const sorted = [...nums].sort((a, b) => a - b);
					numeric.push({
						key,
						mean: averageOf(sorted),
						min: sorted[0] as number,
						p50: interpolatePercentile(sorted, 50),
						max: sorted[sorted.length - 1] as number,
					});
				}
				const cats = recObjs
					.map((obj) => obj[key])
					.filter(
						(v): v is string | boolean =>
							typeof v === "string" || typeof v === "boolean",
					);
				if (cats.length > 0) {
					const counts: Record<string, number> = {};
					for (const val of cats) {
						const k = String(val);
						counts[k] = (counts[k] ?? 0) + 1;
					}
					categorical.push({ key, counts });
				}
			}
			if (numeric.length > 0 || categorical.length > 0) {
				return {
					...base,
					recordFields: { numeric, categorical },
				};
			}
		}

		return base;
	});
}

export function buildMatrixProbeChecks(
	doneRuns: ReadonlyArray<{ rep: number; run: RunRecord }>,
	contractChecks: readonly PersistedCheckContract[],
): MatrixCheckSummary[] {
	const contractByName = new Map(contractChecks.map((c) => [c.name, c]));
	const orderedNames: string[] = [];
	const addName = (name: string) => {
		if (!orderedNames.includes(name)) orderedNames.push(name);
	};
	for (const c of contractChecks) addName(c.name);
	for (const { run } of doneRuns) {
		for (const c of run.checks) addName(c.name);
	}

	return orderedNames
		.map((name): MatrixCheckSummary => {
			const declared = contractByName.get(name);
			const byRun: MatrixCheckSummary["byRun"] = [];
			for (const { rep, run } of doneRuns) {
				const found = run.checks.find((c) => c.name === name);
				if (found) {
					byRun.push({
						rep,
						runId: run.id,
						status: found.status as CheckStatus,
					});
				}
			}
			return {
				name,
				desc: declared?.desc ?? "",
				rule: declared?.rule ?? "",
				threshold: declared?.threshold ?? "",
				evaluatedRuns: byRun.length,
				passedRuns: byRun.filter((r) => r.status === "passed").length,
				failedRuns: byRun.filter((r) => r.status === "failed").length,
				skippedRuns: byRun.filter((r) => r.status === "skipped").length,
				byRun,
			};
		})
		.filter((summary) => summary.evaluatedRuns > 0);
}

function collectPersistedRunContracts(runs: readonly RunRecord[]): {
	metrics: MetricContract[];
	checks: PersistedCheckContract[];
} {
	const metricsByName = new Map<string, MetricContract>();
	const checksByName = new Map<string, PersistedCheckContract>();
	for (const run of runs) {
		for (const m of run.contractMetrics ?? []) {
			if (!metricsByName.has(m.name)) metricsByName.set(m.name, m);
		}
		for (const c of run.contractChecks ?? []) {
			if (!checksByName.has(c.name)) checksByName.set(c.name, c);
		}
	}
	return {
		metrics: [...metricsByName.values()],
		checks: [...checksByName.values()],
	};
}

/** Supersession map of a matrix (owner @245): the SAME rule as the derive
 *  (lifecycle.supersededByOf) over the journal rows — resumed_from lineage,
 *  same rep, later done successor. resumed_from is read with one scoped
 *  query (the shared run index does not carry it). Superseded runs stay in
 *  the Runs rows (badge) but are excluded from every aggregate below. */
async function supersessionOf(
	client: Client,
	matrixId: string,
	matrixRuns: RunRecord[],
): Promise<Map<string, string>> {
	const rows = await client.execute({
		sql: "SELECT run_id, resumed_from FROM runs WHERE matrix_id = ?",
		args: [matrixId],
	});
	const resumedFrom = new Map<string, string | null>(
		rows.rows.map((row) => [
			String(row.run_id),
			row.resumed_from === null || row.resumed_from === undefined
				? null
				: String(row.resumed_from),
		]),
	);
	return supersededByOf(
		matrixRuns.map((run) => ({
			runId: run.id,
			status: run.status,
			startedAt: run.startedAt,
			rep: typeof run.variant?.rep === "number" ? run.variant.rep : null,
			resumedFrom: resumedFrom.get(run.id) ?? null,
		})),
	);
}

/** Per-run coverage DERIVED from itemAnalysis golden-target cells
 *  (state=present) — the real [27,32,31,32,24,23,31,27,23,33]/68 (§1.8). */
export function coverageByRun(
	payload: StabilityReportPayload,
	runIds: string[],
): number[] {
	const golden = payload.itemAnalysis.filter((entry) => entry.kind === "blind");
	return runIds.map(
		(runId) =>
			golden.filter((entry) =>
				entry.cells.some(
					(cell) => cell.runId === runId && cell.state === "present",
				),
			).length,
	);
}

function presenceOfCell(state: string): PresenceState {
	if (state === "present" || state === "absent" || state === "no-result") {
		return state;
	}
	return "no-result";
}

/** Issues = itemAnalysis entries with a problemField (real 146 = 57 blind +
 *  89 flaky for -231835). Cell states map faithfully — a no-result cell is
 *  NEVER a fake absent (R52); missing trailing runs pad as no-result. */
export function buildIssues(
	payload: StabilityReportPayload,
	expectedRuns: number,
): IssueItem[] {
	return canonicalIssueAnalysis(
		payload.itemAnalysis,
		payload.fieldsPresence,
	).map((entry) => {
		const presence = entry.cells.map((cell) => presenceOfCell(cell.state));
		while (presence.length < expectedRuns) presence.push("no-result");
		const problemField = entry.problemField as string;
		const kind: IssueKind = isOneOf(ISSUE_KINDS, entry.kind)
			? entry.kind
			: ISSUE_KINDS[1];
		return {
			id: entry.id,
			text: entry.text,
			kind,
			present: entry.present,
			runs: entry.runs,
			problemField,
			nearestScore: entry.nearestScore ?? 0,
			threshold:
				entry.threshold ?? payload.display.fieldThresholds[problemField] ?? 1,
			presence,
		};
	});
}

/** Majority value + its count among the non-null per-rep values (the
 *  between-run consensus). Ties resolve to the first-seen max (stable order). */
function majorityOfValues(values: (string | null)[]): {
	value: string | null;
	count: number;
} {
	const counts = new Map<string, number>();
	for (const v of values)
		if (v != null) counts.set(v, (counts.get(v) ?? 0) + 1);
	let value: string | null = null;
	let count = 0;
	for (const [v, n] of counts)
		if (n > count) {
			count = n;
			value = v;
		}
	return { value, count };
}

function stringifyFieldScalar(value: unknown): string {
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean")
		return String(value);
	return stableStringify(value);
}

function cellFieldsRecord(
	fields: Record<string, unknown> | undefined,
): Record<string, string | null> | undefined {
	if (!fields) return undefined;
	const out: Record<string, string | null> = {};
	for (const [key, value] of Object.entries(fields)) {
		out[key] =
			value === null || value === undefined
				? null
				: stringifyFieldScalar(value);
	}
	return out;
}

function cellItemOf(
	cell: StoredMatrixItemAnalysis["cells"][number],
): StoredMatrixItemAnalysis["cells"][number]["item"] {
	return (
		cell.item ??
		(
			cell as {
				matchedItem?: StoredMatrixItemAnalysis["cells"][number]["item"];
			}
		).matchedItem
	);
}

/** Per-rep display value of a run cluster: the matched run item's display
 *  (present), else null. The cluster IS the derive's matcher-aligned identity
 *  across reps — the same alignment the partition uses, available without a
 *  golden reference. */
function clusterDisplayValues(
	entry: StoredMatrixItemAnalysis,
	identityFields?: readonly string[],
	discriminatorField?: string,
): (string | null)[] {
	return entry.cells.map((cell) => {
		const item = cellItemOf(cell);
		return cell.state === "present" && item
			? displayOfItem(item, identityFields, discriminatorField)
			: null;
	});
}

/** No-golden byItem (owner @148): universe = matcher-aligned run clusters,
 *  per-rep values from the run items themselves (name may differ across reps).
 *  stable = present in every rep AND every value agrees with the majority. */
function noGoldenByItem(
	clusters: StoredMatrixItemAnalysis[],
	identityFields?: readonly string[],
	discriminatorField?: string,
): StabilityReport["fieldsData"]["byItem"] {
	return clusters.map((entry) => {
		const values = clusterDisplayValues(
			entry,
			identityFields,
			discriminatorField,
		);
		const present = values.filter((v) => v != null).length;
		const { count } = majorityOfValues(values);
		const stable =
			values.length > 0 && present === values.length && count === present;
		const state: Exclude<ItemStabilityState, "never"> = stable
			? ITEM_STABILITY_STATES[0]
			: ITEM_STABILITY_STATES[1];
		return {
			entityId: entry.id,
			name:
				typeof entry.text === "string" && entry.text.length > 0
					? entry.text
					: displayOfItem(entry.target, identityFields, discriminatorField),
			state,
			present,
			cells: entry.cells.map((cell, index) => {
				const item = cellItemOf(cell);
				const fields =
					cell.state === "present" && item
						? cellFieldsRecord(item.fields)
						: undefined;
				return {
					rep: index + 1,
					value: values[index] ?? null,
					...(fields ? { fields } : {}),
				};
			}),
		};
	});
}

function resolvePresenceFraction(
	entry: StoredMatrixItemAnalysis,
	fieldsPresence: StabilityReportPayload["fieldsPresence"] | undefined,
	spec?: StabilitySpec,
): number | undefined {
	const entryPresence = fieldsPresence?.[entry.id];
	if (!entryPresence) return undefined;
	if (typeof spec?.identity === "string" && entryPresence[spec.identity]) {
		return entryPresence[spec.identity]?.fraction;
	}
	const primaryKey = Object.keys(entry.target.fields).find(
		(key) =>
			typeof entry.target.fields[key] === "string" &&
			entryPresence[key] != null,
	);
	if (primaryKey) return entryPresence[primaryKey]?.fraction;
	const firstKey = Object.keys(entryPresence)[0];
	return firstKey ? entryPresence[firstKey]?.fraction : undefined;
}

function itemSignatureOf(item: {
	id: string;
	fields: Record<string, unknown>;
}): string {
	return `${item.id}\0${stableStringify(item.fields)}`;
}

/** No-golden rawValues (owner @148): rows = universe entities (run clusters),
 *  cells = per-rep value + passedFraction = AGREEMENT BETWEEN RUNS (share of
 *  reps equal to the majority value), NOT a golden gate. No reference → no
 *  per-cell golden key (honest). With a golden this branch is never taken.
 *  Owner @278: the fraction is the embedding-gated presence share when the
 *  derive persisted it (fieldsPresence), else the exact majority share. */
function noGoldenRawValues(
	clusters: StoredMatrixItemAnalysis[],
	fieldsPresence?: StabilityReportPayload["fieldsPresence"],
	spec?: StabilitySpec,
): StabilityReport["fieldsData"]["rawValues"] {
	const identityFields =
		typeof spec?.identity === "string" ? [spec.identity] : undefined;
	return clusters.map((entry) => {
		const values = clusterDisplayValues(entry, identityFields);
		const { count } = majorityOfValues(values);
		const passedFraction =
			resolvePresenceFraction(entry, fieldsPresence, spec) ??
			(values.length > 0 ? count / values.length : 0);
		return {
			goldenId: entry.id,
			name: entry.text,
			cells: values.map((value, index) => ({
				rep: index + 1,
				value,
				passedFraction,
			})),
		};
	});
}

/** fieldsData derived from the real payload: byItem (entities+memberships),
 *  rawValues (golden targets × matched item display), constantFields
 *  (per-entity constancy across runs — generic, matcher-aligned),
 *  runOnlyValues (universe items never matched by a golden target).
 *  Without a golden reference (no blind entries) the universe is the
 *  matcher-aligned run clusters and rawValues carry between-run agreement
 *  (owner @148).
 *
 *  Fields universe (owner @344 R81, overriding R78/@267): NO hardcoded kind
 *  filter. Vs golden rows = ALL probe reference items (golden adapter);
 *  run-only / constantFields = ALL output entities the probe itemizer emits
 *  (any declared entity kind). What the probe declared is what we
 *  compare — a schema change adapts without code edits. Partition memberships
 *  still serve per-field value derivation; R85 byItem rows/state instead come
 *  from the same canonical run-entity/issue list as Issues and the KPIs.
 *  A missing field contributes nothing (never an empty-string value).
 *
 *  R84 (@418/@422): partition.of is the golden compare universe — no new
 *  probe concept. The full rawValues universe stays available for «All» and
 *  the kind discriminator; out-of-universe per-cell gates are projected out
 *  so name/group render only the declared kind. No partition = no projection. */
export function buildFieldsData(
	payload: StabilityReportPayload,
	spec?: StabilitySpec,
): StabilityReport["fieldsData"] {
	const goldenEntries = payload.itemAnalysis.filter((e) => e.kind === "blind");
	const runClusters = payload.itemAnalysis.filter((e) => e.kind === "flaky");
	const entityStates = deriveMatrixEntityStates(
		payload.itemAnalysis,
		payload.fieldsPresence,
	);
	const fieldCounts = new Map<string, number>();
	for (const state of entityStates)
		if (state.problemField)
			fieldCounts.set(
				state.entry.id,
				(fieldCounts.get(state.entry.id) ?? 0) + 1,
			);
	const identityFields =
		typeof spec?.identity === "string" ? [spec.identity] : undefined;
	const discriminatorField = discriminatorFieldOf(spec);
	const byItem = entityStates.flatMap((entityState) =>
		noGoldenByItem([entityState.entry], identityFields, discriminatorField).map(
			(row) => ({
				...row,
				// Keep the real entity id for the usual single-field case. If an entity
				// is flaky on several fields, qualify duplicate rows instead of dropping
				// one; Issues carries the visible field marker for the same identity.
				entityId:
					entityState.problemField &&
					(fieldCounts.get(entityState.entry.id) ?? 0) > 1
						? `${entityState.entry.id}#${entityState.problemField}`
						: entityState.entry.id,
				state: entityState.state,
			}),
		),
	);
	const rawValues =
		goldenEntries.length > 0
			? goldenEntries.map((entry) => {
					// Between-runs heat (owner @278): presence fraction of the name
					// value across reps (embedding-gated vs majority), NOT the
					// golden gate. Old payloads without fieldsPresence fall back to
					// per-cell presence; the Vs-golden mode uses cells.golden instead.
					const presenceFraction = resolvePresenceFraction(
						entry,
						payload.fieldsPresence,
						spec,
					);
					return {
						goldenId: entry.id,
						name: entry.text,
						cells: entry.cells.map((cell, index) => {
							const golden = cell.golden
								? spec
									? Object.fromEntries(
											Object.entries(cell.golden).filter(([field]) =>
												fieldInCompareUniverse(
													spec,
													field,
													entry.target.fields,
												),
											),
										)
									: cell.golden
								: undefined;
							const item = cellItemOf(cell);
							return {
								rep: index + 1,
								value:
									cell.state === "present" && item
										? displayOfItem(item, identityFields, discriminatorField)
										: null,
								passedFraction:
									presenceFraction ?? (cell.state === "present" ? 1 : 0),
								// Per-field gate of THIS rep vs the GOLDEN value (owner @52),
								// persisted by the matrix derive from the per-rep run_golden
								// reports. Old payloads without it → field absent (honest no-data).
								...(golden ? { golden } : {}),
								// Owner @318: the model's output (matched / nearest candidate)
								// from the SAME run_golden row — a failed gate never hides it.
								// Additive; old payloads carry no candidate → key absent.
								...(cell.candidate ? { candidate: cell.candidate } : {}),
							};
						}),
					};
				})
			: noGoldenRawValues(runClusters, payload.fieldsPresence, spec);
	const matchedRunCells = new Set<string>();
	const matchedSignatures = new Set<string>();
	const matchedFallbackIds = new Set<string>();
	for (const entry of goldenEntries) {
		for (const cell of entry.cells) {
			if (cell.state === "present" && cell.item) {
				const sig = itemSignatureOf(cell.item);
				matchedRunCells.add(`${cell.runId}\0${sig}`);
				matchedSignatures.add(sig);
				if (Object.keys(cell.item.fields).length === 0) {
					matchedFallbackIds.add(cell.item.id);
				}
			}
		}
	}
	const isMatchedCluster = (entry: StoredMatrixItemAnalysis): boolean => {
		const presentItems = entry.cells.filter(
			(cell): cell is typeof cell & { item: NonNullable<typeof cell.item> } =>
				cell.state === "present" && cell.item != null,
		);
		if (
			presentItems.some(
				(cell) =>
					matchedRunCells.has(`${cell.runId}\0${itemSignatureOf(cell.item)}`) ||
					matchedSignatures.has(itemSignatureOf(cell.item)),
			)
		) {
			return true;
		}
		if (Object.keys(entry.target.fields).length > 0) {
			return matchedSignatures.has(itemSignatureOf(entry.target));
		}
		return presentItems.length === 0 && matchedFallbackIds.has(entry.id);
	};
	const runOnlyValues = runClusters
		.filter((entry) => !isMatchedCluster(entry))
		.map((entry) => ({
			value: entry.text,
			...(entry.nearestScore != null ? { score: entry.nearestScore } : {}),
		}));
	// Constant fields (owner @344 R81): a field is constant when EVERY output
	// entity (any declared entity kind — no hardcoded filter) keeps the same value
	// across all runs where it is present. Derived through the matcher-aligned
	// cells of ALL itemAnalysis entries; the value list spans ALL run items.
	// A missing field contributes nothing — never an empty-string value (a
	// group-kind item without a group field does not inject "" into the card).
	const allItems = Object.values(payload.itemsByRun).flat();
	const fieldNames = [
		...new Set(allItems.flatMap((item) => Object.keys(item.fields))),
	].sort();
	const constantFields: StabilityReport["fieldsData"]["constantFields"] = [];
	for (const field of fieldNames) {
		const measurable = (cell: {
			state: string;
			item?: { fields: Record<string, unknown> };
		}) =>
			cell.state === "present" &&
			cell.item != null &&
			cell.item.fields[field] != null;
		const withPresence = payload.itemAnalysis.filter((entry) =>
			entry.cells.some(measurable),
		);
		if (withPresence.length === 0) continue;
		const constant = withPresence.filter((entry) => {
			const values = entry.cells
				.filter(measurable)
				.map((cell) => stableStringify(cell.item?.fields[field]));
			return values.every((value) => value === values[0]);
		});
		if (constant.length === withPresence.length) {
			constantFields.push({
				field,
				values: [
					...new Set(
						allItems
							.filter((item) => item.fields[field] != null)
							.map((item) => stringifyFieldScalar(item.fields[field])),
					),
				].sort(),
				agreement: 1,
			});
		}
	}
	/* Between-runs raw VALUE universe (owner @310): additive passthrough of
	 *  the derive-persisted value clusters (canonical majority + per-rep
	 *  surface, run-only included). The Fields «Between runs» mode renders
	 *  THESE rows — never the golden-keyed rawValues above, which stay
	 *  byte-identical for Vs golden. Old payloads carry no betweenValues →
	 *  the key stays absent (honest recompute hint in the UI). The contract
	 *  additive is owned by the orchestrator; the spread keeps this DTO
	 *  compilable against the current StabilityReport shape meanwhile. */
	return {
		byItem,
		rawValues,
		constantFields,
		runOnlyValues,
		...(payload.betweenValues ? { betweenValues: payload.betweenValues } : {}),
	};
}

/** Runtime partition report → contract (full real payload; non-ok variants
 *  carry honest zero-fill — nothing was measured, status stays visible). */
export function partitionToContract(
	pr: RuntimePartitionReport | undefined,
): PartitionReport | null {
	if (!pr) return null;
	if (pr.status === "ok") {
		return {
			status: "ok",
			universeSize: pr.universeSize,
			pairCount: pr.pairCount,
			ari: pr.ari,
			f1: pr.f1,
			exactPairs: pr.exactPairs,
			exactPairRate: pr.exactPairRate,
			degeneratePairs: pr.degeneratePairs,
			pairs: pr.pairs,
			heatmap: pr.heatmap,
			entities: pr.entities,
			memberships: pr.memberships ?? [],
			resolutions: (pr.resolutions ?? []).map((event) => ({
				runId: event.runId,
				entityId: event.entityId,
				candidates: event.candidates,
				chosen: event.chosen,
				rule: event.rule,
			})),
			runShapes: pr.runs,
		};
	}
	const base = {
		universeSize: pr.status === "not_applicable" ? pr.universeSize : 0,
		pairCount: 0,
		ari: ZERO_RANGE,
		f1: ZERO_RANGE,
		exactPairs: 0,
		exactPairRate: 0,
		degeneratePairs: 0,
		pairs: [],
		heatmap: { runIds: pr.runIds, values: [] as (number | null)[][] },
		entities: [],
		memberships: [],
		resolutions: [],
		runShapes: [],
	};
	if (pr.status === "not_applicable") {
		return {
			status: "not_applicable",
			notApplicableReason: pr.reason,
			...base,
		};
	}
	return { status: "measurement_error", ...base, errors: pr.errors };
}

async function stepStatusesOf(
	client: Client,
	runIds: string[],
): Promise<StabilityReport["stepStatuses"]> {
	if (runIds.length === 0) return [];
	const placeholders = runIds.map(() => "?").join(",");
	const rows = (
		await client.execute({
			sql: `SELECT run_id, step_id, status FROM steps
			      WHERE run_id IN (${placeholders}) ORDER BY started_at, step_row_id`,
			args: runIds,
		})
	).rows as unknown as Row[];
	const byRun = new Map<string, Map<string, string>>();
	const order: string[] = [];
	for (const row of rows) {
		const runId = String(row.run_id);
		const stepId = String(row.step_id);
		if (!order.includes(stepId)) order.push(stepId);
		const map = byRun.get(runId) ?? new Map<string, string>();
		map.set(stepId, String(row.status));
		byRun.set(runId, map);
	}
	return order.map((stepId) => ({
		stepId,
		states: runIds.map((runId): PresenceState => {
			const status = byRun.get(runId)?.get(stepId);
			return status === "success"
				? "present"
				: status === "error"
					? "error"
					: status === "running"
						? "running"
						: "no-result";
		}),
	}));
}

export async function stabilityReportOf(
	ctx: ApiContext,
	matrixId: string,
	index: RunRecord[],
): Promise<StabilityReport | null> {
	const matrixRuns = index
		.filter((run) => run.matrixId === matrixId)
		.sort(
			(a, b) =>
				Number(a.variant?.rep ?? 0) - Number(b.variant?.rep ?? 0) ||
				Date.parse(a.startedAt) - Date.parse(b.startedAt),
		);
	// Superseded runs (owner @245) stay in the rows but never in aggregates.
	const superseded = await supersessionOf(ctx.client, matrixId, matrixRuns);
	const activeMatrixRuns = matrixRuns.filter((run) => !superseded.has(run.id));
	const read = await readStabilityReport(matrixId, lifecycleCtx(ctx));
	if (read.state === "not_computed") {
		if (matrixRuns.length === 0) return null;
		return notComputedReport(ctx, matrixId, matrixRuns);
	}
	const stored = read.stored;
	const payload = stored.payload;
	const rep = withCanonicalFlakyCounts(
		payload.report,
		payload.itemAnalysis,
		payload.fieldsPresence,
	);
	const probeId = stored.probeId;
	const definition = probeOf(ctx, probeId);
	const liveSnapshot = definition
		? probeContractSnapshot(definition)
		: undefined;
	const persistedContracts = collectPersistedRunContracts(activeMatrixRuns);
	const mergedContractMetrics = mergeContractMetrics(
		persistedContracts.metrics,
		definition,
		liveSnapshot,
	);
	const mergedContractChecks = mergeContractChecks(
		persistedContracts.checks,
		definition,
		liveSnapshot,
	);
	const pr = rep.partitionReport;
	const runIds =
		pr && "runIds" in pr && pr.runIds.length > 0
			? pr.runIds
			: activeMatrixRuns.map((run) => run.id);
	const coverage = coverageByRun(payload, runIds);
	/* no-golden honesty: a reference was measured iff the derive persisted a
	 * goldenReport. Without it, coverage / repeatability / never-found are n/a
	 * (null) — never fake 0/0 zeros that read as «measured 0%». */
	const hasGolden = payload.goldenReport != null;
	const goldenTotal = payload.goldenReport?.items.length ?? 0;
	const rows: MatrixRunRow[] = matrixRuns.map((run) => {
		const idx = runIds.indexOf(run.id);
		const headline =
			mergedContractMetrics.length > 0 && run.metrics.length > 0
				? deriveHeadline(run.metrics, mergedContractMetrics)
				: run.headline;
		return {
			runId: run.id,
			rep: Number(run.variant?.rep ?? idx + 1),
			status: run.status as MatrixRunRow["status"],
			...(superseded.has(run.id)
				? { supersededBy: superseded.get(run.id) }
				: {}),
			headline,
			coverage:
				hasGolden && idx >= 0 && run.status === "done"
					? {
							matched: coverage[idx] ?? 0,
							total: goldenTotal,
						}
					: null,
			checks: {
				matched: run.checks.filter((c) => c.status === "passed").length,
				total: run.checks.length,
			},
			attempts: { ok: run.attempts.ok, total: run.attempts.total },
			durationS: msBetween(run.startedAt, run.finishedAt) / 1000,
			costUsd: round4(run.costUsd),
		};
	});
	const activeRows = rows.filter((row) => row.supersededBy === undefined);
	const doneRows = activeRows.filter((row) => row.status === "done");
	const repByRunId = new Map(rows.map((row) => [row.runId, row.rep]));
	const doneActiveRuns = activeMatrixRuns
		.filter((run) => run.status === "done")
		.map((run, idx) => ({
			rep: repByRunId.get(run.id) ?? idx + 1,
			run,
		}))
		.sort((a, b) => a.rep - b.rep);
	const probeMetrics = buildMatrixProbeMetrics(
		doneActiveRuns,
		mergedContractMetrics,
	);
	const probeChecks = buildMatrixProbeChecks(
		doneActiveRuns,
		mergedContractChecks,
	);
	const identitySource = identitySourceOf(definition?.stability);
	const issues = buildIssues(payload, activeRows.length);
	const blind = issues.filter((issue) => issue.kind === "blind").length;
	const never = payload.itemAnalysis.filter(
		(entry) => entry.kind === "blind" && entry.present === 0,
	).length;
	const startedAt =
		matrixRuns.map((run) => run.startedAt).sort()[0] ?? stored.computedAt;
	const loaded = ctx.probes.get(probeId);
	// B-read (P2): concrete staleReasons from persisted fingerprint inputs when
	// present; evidence-based attribution is the pre-migration fallback only.
	const inputDiff =
		read.state === "stale" && read.storedInputs
			? diffFingerprintInputs(read.storedInputs, read.currentInputs)
			: [];
	const staleReasons =
		inputDiff.length > 0
			? inputDiff
			: await buildStaleReasons(read.state, {
					computedAt: stored.computedAt,
					...(loaded ? { probeDir: path.join(ctx.probeDir, loaded.dir) } : {}),
					...(definition?.golden?.file
						? { goldenFile: definition.golden.file }
						: {}),
					storedEmbeddingModel: payload.display.embeddingModel ?? null,
					currentEmbeddingModel: embedderModelOf(embedderOf(ctx, definition)),
					matrixRuns: {
						doneNow: activeMatrixRuns.filter((run) => run.status === "done")
							.length,
						errorNow: activeMatrixRuns.filter((run) => run.status === "error")
							.length,
						doneStored: rep.infra.done,
						errorStored: rep.infra.error,
					},
				});
	const contentByField = contentDescriptorsOf(undefined, definition);
	const liveGates = fieldRulesOf(
		definition?.stability,
		embedderModelOf(embedderOf(ctx, definition)),
		contentByField,
	);
	const gates =
		liveGates.length > 0
			? liveGates
			: Object.entries(payload.display.fieldRules).map(([field, rule]) => ({
					field,
					type: "unknown",
					threshold: payload.display.fieldThresholds[field] ?? 1,
					rule,
					method: payload.display.fieldDescriptions[field] ?? rule,
					...(contentByField[field] ? { content: contentByField[field] } : {}),
				}));
	const partitionSpec = partitionSpecOf(definition?.stability);
	const identityFields =
		typeof definition?.stability?.identity === "string"
			? [definition.stability.identity]
			: undefined;
	const discriminatorField = discriminatorFieldOf(definition?.stability);
	const persistedSplits =
		(payload as { intraRunSplits?: StabilityReport["intraRunSplits"] })
			.intraRunSplits ??
		(rep as { intraRunSplits?: StabilityReport["intraRunSplits"] })
			.intraRunSplits;
	const intraRunSplits: StabilityReport["intraRunSplits"] =
		persistedSplits ??
		(() => {
			const runEntries = runIds
				.filter((id) => payload.itemsByRun[id] !== undefined)
				.map((id) => [id, payload.itemsByRun[id] ?? []] as const);
			if (runEntries.length === 0) return undefined;
			const byEntity = new Map<
				string,
				{ text: string; examples: { runId: string; values: string[] }[] }
			>();
			for (const [runId, items] of runEntries) {
				const grouped = new Map<string, string[]>();
				const texts = new Map<string, string>();
				for (const item of items) {
					const disp = displayOfItem(item, identityFields, discriminatorField);
					if (!texts.has(item.id)) texts.set(item.id, disp);
					const list = grouped.get(item.id) ?? [];
					list.push(disp);
					grouped.set(item.id, list);
				}
				for (const [entityId, values] of grouped) {
					if (values.length < 2) continue;
					const record = byEntity.get(entityId) ?? {
						text: texts.get(entityId) ?? entityId,
						examples: [],
					};
					record.examples.push({ runId, values });
					byEntity.set(entityId, record);
				}
			}
			if (byEntity.size === 0) return undefined;
			return [...byEntity.entries()]
				.map(([entityId, data]) => ({
					entityId,
					text: data.text,
					runsWithDuplicates: data.examples.length,
					totalRuns: runEntries.length,
					examples: data.examples,
				}))
				.sort(
					(a, b) =>
						b.runsWithDuplicates - a.runsWithDuplicates ||
						a.entityId.localeCompare(b.entityId),
				);
		})();
	const fieldStability: FieldStability[] = (rep.fieldStability ?? []).map(
		(field) => ({
			field: field.field,
			mean: field.mean,
			presence:
				rep.fieldPresence?.find((p) => p.field === field.field)?.rate ?? 1,
			rule: payload.display.fieldRules[field.field] ?? String(field.type),
			method:
				liveGates.find((gate) => gate.field === field.field)?.method ??
				String(field.type),
			// Dual-axis passthrough (owner @263): additive — persisted axes
			// pass through, absent axes stay absent (old payloads and the
			// replay-free control keep their exact shape; UI renders n/a).
			...(field.majorityAgreement !== undefined
				? { majorityAgreement: field.majorityAgreement }
				: {}),
			...(field.goldenPassRate !== undefined
				? { goldenPassRate: field.goldenPassRate }
				: {}),
			...(field.goldenMeanScore !== undefined
				? { goldenMeanScore: field.goldenMeanScore }
				: {}),
		}),
	);
	const weakest = [...fieldStability].sort((a, b) => a.mean - b.mean)[0];
	const tone =
		rep.passAtM >= 0.8 ? "success" : rep.passAtM >= 0.5 ? "warning" : "error";
	const qualityWord =
		tone === "success"
			? "High stability"
			: tone === "warning"
				? "Moderate stability"
				: "Low stability";
	const ariClause =
		pr && pr.status === "ok" ? ` Grouping ARI ${pr.ari.mean.toFixed(3)}.` : "";
	const repeatabilityClause = payload.goldenReport
		? ` Reference repeatability ${(payload.goldenReport.allRunsRate * 100).toFixed(1)}%.`
		: "";
	const weakestClause = weakest
		? `, weakest field ${weakest.field} (mean ${weakest.mean.toFixed(3)})`
		: "";
	/* no-golden honesty: the blind/never-found/repeatability clauses describe
	 * the REFERENCE side. Without a goldenReport they are omitted (not zeroed)
	 * and the verdict states plainly that only between-run stability is shown.
	 * With a goldenReport the sentence is byte-identical to the prior form. */
	const issuesClause = hasGolden
		? `${issues.length} issues (${blind} blind + ${rep.flakyCount} flaky), ${never} reference items never found`
		: `${issues.length} issues (${rep.flakyCount} flaky)`;
	const referenceNote = hasGolden
		? ""
		: " No reference bound — between-run stability only.";
	const membershipsMissing = pr?.status === "ok" && pr.memberships == null;
	const doneDurationsMs = doneRows.map((row) => row.durationS * 1000);
	const totalDurationMs = doneDurationsMs.reduce((sum, ms) => sum + ms, 0);
	const durationMs =
		doneDurationsMs.length > 0
			? {
					total: totalDurationMs,
					avg: totalDurationMs / doneDurationsMs.length,
					min: Math.min(...doneDurationsMs),
					max: Math.max(...doneDurationsMs),
				}
			: { total: 0, avg: 0, min: 0, max: 0 };
	return {
		id: matrixId,
		probeId,
		title: `Stability run · ${new Date(startedAt).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" })}, ${new Date(startedAt).toISOString().slice(11, 16)}`,
		startedAt,
		freshness: freshnessOf(
			read.state,
			stored.computedAt,
			staleReasons,
			recomputeAvailability(ctx, definition?.stability),
		),
		golden: await goldenBindingOf(ctx, probeId),
		rollup: {
			runs: activeRows.length,
			done: doneRows.length,
			running: activeRows.filter((row) => row.status === "running").length,
			error: activeRows.filter((row) => row.status === "error").length,
		},
		headline: {
			tone,
			sentence: `${qualityWord}: ${rep.flakyCount} of ${rep.itemsTotal} items appear in only some runs; ${issuesClause}. Mean presence ${(rep.passAt1 * 100).toFixed(1)}%${weakestClause}.${ariClause}${repeatabilityClause}${referenceNote}`,
			links: [
				{
					label: hasGolden ? "Review blind spots" : "Review issues",
					drawer: "issues",
				},
				...(weakest
					? [{ label: `Inspect ${weakest.field}`, drawer: "fields" }]
					: []),
			],
		},
		schemaOlderThanSnapshot: membershipsMissing,
		itemsTotal: rep.itemsTotal,
		stableCount: rep.stableCount,
		flakyCount: rep.flakyCount,
		neverCount: hasGolden ? never : null,
		passAt1: rep.passAt1,
		passAtM: rep.passAtM,
		gap: rep.gap,
		goldenRepeatability: hasGolden
			? {
					allRunsRate: payload.goldenReport?.allRunsRate ?? 0,
					meanCoverage: payload.goldenReport?.meanCoverage ?? 0,
					minCoverage: payload.goldenReport?.minCoverage ?? 0,
					maxCoverage: payload.goldenReport?.maxCoverage ?? 0,
				}
			: null,
		meanPairwiseSimilarity: rep.meanPairwiseSimilarity,
		identicalPairs: rep.identicalPairs,
		totalPairs: rep.totalPairs,
		fieldStability,
		infra: {
			costUsd: rep.infra.totalCost,
			durationMs,
			retries: rep.infra.retries,
			errorAttempts: rep.infra.errorAttempts,
			runawayAttempts: rep.infra.runawayAttempts,
			model: matrixRuns[0]?.modelRequested ?? "",
			datasetLabel: datasetMeta(matrixRuns[0]?.datasetRef ?? "").label,
		},
		matchingRules: {
			identity: payload.display.itemSetup.id,
			...(identitySource !== undefined ? { identitySource } : {}),
			comparison: payload.display.comparisonRule,
			gates,
			...(partitionSpec ? { partition: partitionSpec } : {}),
			...(Object.keys(contentByField).length > 0
				? { itemContent: contentByField }
				: {}),
		},
		...(probeMetrics.length > 0 ? { probeMetrics } : {}),
		...(probeChecks.length > 0 ? { probeChecks } : {}),
		...(intraRunSplits !== undefined ? { intraRunSplits } : {}),
		// Planned repeats (owner @52): persisted at derive when present; old
		// reports resolve live from launch events/registry, fallback runs.length.
		repeatsPlanned:
			payload.repeatsPlanned ??
			(await resolveRepeatsPlanned(
				ctx.client,
				matrixId,
				activeRows.length,
				ctx.cwd,
			)),
		// Parallel-reps load profile (owner @101, additive mapper passthrough):
		// persisted only for a real pool launch (K>1); K=1/old payloads carry no
		// field → absent here too (byte-identical sequential showcases).
		...(payload.parallelReps ? { parallelReps: payload.parallelReps } : {}),
		runs: rows,
		issues,
		byRunCharts: {
			headline: activeRows.map((row) => row.headline),
			durationS: activeRows.map((row) => round4(row.durationS)),
			costUsd: activeRows.map((row) => row.costUsd),
		},
		stepStatuses: await stepStatusesOf(
			ctx.client,
			activeRows.map((row) => row.runId),
		),
		fieldsData: buildFieldsData(payload, definition?.stability),
		partitionReport: partitionToContract(pr),
	};
}

/** Runs exist but no report was persisted — honest not_computed state with
 *  the real run rows (never invented metrics). */
async function notComputedReport(
	ctx: ApiContext,
	matrixId: string,
	matrixRuns: RunRecord[],
): Promise<StabilityReport> {
	const probeId = matrixRuns[0]?.probeId ?? "";
	const definition = probeOf(ctx, probeId);
	const liveSnapshot = definition
		? probeContractSnapshot(definition)
		: undefined;
	const superseded = await supersessionOf(ctx.client, matrixId, matrixRuns);
	const activeMatrixRuns = matrixRuns.filter((run) => !superseded.has(run.id));
	const persistedContracts = collectPersistedRunContracts(activeMatrixRuns);
	const mergedContractMetrics = mergeContractMetrics(
		persistedContracts.metrics,
		definition,
		liveSnapshot,
	);
	const mergedContractChecks = mergeContractChecks(
		persistedContracts.checks,
		definition,
		liveSnapshot,
	);
	const rows: MatrixRunRow[] = matrixRuns.map((run, index) => ({
		runId: run.id,
		rep: Number(run.variant?.rep ?? index + 1),
		status: run.status as MatrixRunRow["status"],
		...(superseded.has(run.id) ? { supersededBy: superseded.get(run.id) } : {}),
		headline:
			mergedContractMetrics.length > 0 && run.metrics.length > 0
				? deriveHeadline(run.metrics, mergedContractMetrics)
				: run.headline,
		coverage: null,
		checks: {
			matched: run.checks.filter((c) => c.status === "passed").length,
			total: run.checks.length,
		},
		attempts: { ok: run.attempts.ok, total: run.attempts.total },
		durationS: msBetween(run.startedAt, run.finishedAt) / 1000,
		costUsd: round4(run.costUsd),
	}));
	const startedAt = matrixRuns.map((run) => run.startedAt).sort()[0] ?? "";
	const activeRows = rows.filter((row) => row.supersededBy === undefined);
	const repByRunId = new Map(rows.map((row) => [row.runId, row.rep]));
	const doneActiveRuns = activeMatrixRuns
		.filter((run) => run.status === "done")
		.map((run, idx) => ({
			rep: repByRunId.get(run.id) ?? idx + 1,
			run,
		}))
		.sort((a, b) => a.rep - b.rep);
	const identitySource = identitySourceOf(definition?.stability);
	const notComputedMetrics = buildMatrixProbeMetrics(
		doneActiveRuns,
		mergedContractMetrics,
	);
	const notComputedChecks = buildMatrixProbeChecks(
		doneActiveRuns,
		mergedContractChecks,
	);
	return {
		id: matrixId,
		probeId,
		title: `Stability run · ${startedAt ? new Date(startedAt).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }) : matrixId}`,
		startedAt,
		freshness: {
			state: "not_computed",
			recompute: recomputeAvailability(ctx, definition?.stability),
		},
		golden: await goldenBindingOf(ctx, probeId),
		rollup: {
			runs: activeRows.length,
			done: activeRows.filter((row) => row.status === "done").length,
			running: activeRows.filter((row) => row.status === "running").length,
			error: activeRows.filter((row) => row.status === "error").length,
		},
		headline: {
			tone: "neutral",
			sentence: `Stability metrics not computed. Runs exist (${rows.length}) but no saved report. Recompute is explicit.`,
		},
		schemaOlderThanSnapshot: false,
		itemsTotal: 0,
		stableCount: 0,
		flakyCount: 0,
		neverCount: null,
		passAt1: 0,
		passAtM: 0,
		gap: 0,
		goldenRepeatability: null,
		meanPairwiseSimilarity: null,
		identicalPairs: 0,
		totalPairs: 0,
		fieldStability: [],
		infra: {
			costUsd: activeRows.reduce((sum, row) => sum + row.costUsd, 0),
			durationMs: { total: 0, avg: 0, min: 0, max: 0 },
			retries: 0,
			errorAttempts: 0,
			runawayAttempts: 0,
			model: matrixRuns[0]?.modelRequested ?? "",
			datasetLabel: datasetMeta(matrixRuns[0]?.datasetRef ?? "").label,
		},
		matchingRules: {
			identity: "",
			...(identitySource !== undefined ? { identitySource } : {}),
			comparison: "",
			gates: fieldRulesOf(
				definition?.stability,
				embedderModelOf(embedderOf(ctx, definition)),
				contentDescriptorsOf(undefined, definition),
			),
			...(partitionSpecOf(definition?.stability)
				? { partition: partitionSpecOf(definition?.stability) }
				: {}),
			...(Object.keys(contentDescriptorsOf(undefined, definition)).length > 0
				? { itemContent: contentDescriptorsOf(undefined, definition) }
				: {}),
		},
		...(notComputedMetrics.length > 0
			? { probeMetrics: notComputedMetrics }
			: {}),
		...(notComputedChecks.length > 0 ? { probeChecks: notComputedChecks } : {}),
		repeatsPlanned: await resolveRepeatsPlanned(
			ctx.client,
			matrixId,
			activeRows.length,
			ctx.cwd,
		),
		runs: rows,
		issues: [],
		byRunCharts: {
			headline: activeRows.map((row) => row.headline),
			durationS: activeRows.map((row) => round4(row.durationS)),
			costUsd: activeRows.map((row) => row.costUsd),
		},
		stepStatuses: await stepStatusesOf(
			ctx.client,
			activeRows.map((row) => row.runId),
		),
		fieldsData: {
			byItem: [],
			rawValues: [],
			constantFields: [],
			runOnlyValues: [],
		},
		partitionReport: null,
	};
}
