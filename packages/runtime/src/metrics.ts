import { deflateRawSync } from "node:zlib";
import { stableStringify } from "@aqven/core";
import type { MetricPolarity, MetricUnit } from "@aqven/db/enums";
import {
	type FieldMatcher,
	type InputFieldMatcher,
	bindMatcher,
	by,
	canonicalEquals,
	hasDeferredMatcher,
} from "@aqven/matching";
import type {
	DistributionMetricPayload,
	FunnelMetricPayload,
	MetricTarget,
	RatioMetricPayload,
	SummaryStatsMetricPayload,
} from "@aqven/shared";
import { computeQuoteGrounding } from "./checks";
import {
	type BoundMetric,
	type CheckContext,
	type CheckFn,
	type CheckOutcome,
	type ErrorRateMetricFn,
	type MetricFn,
	type NamedComponent,
	componentName,
	errorRate,
	normalizeCheckOutcome,
} from "./components";
import { RuntimeValidationError } from "./errors";
import { formatCallbackExpr, markAutoDerived } from "./expr-format";

export interface MetricContractMeta {
	name: string;
	desc?: string;
	formula?: string;
	unit?: MetricUnit | (string & {});
	polarity?: MetricPolarity;
	target?: number | MetricTarget;
	primary?: boolean;
	headlineKey?: string;
}

const expr = (fn: unknown): string =>
	formatCallbackExpr(fn as ((...args: never[]) => unknown) | undefined);

function attachMetricMeta<TResult, TInput>(
	kind: "scalar" | "ratio" | "distribution" | "funnel" | "stats",
	meta: MetricContractMeta,
	run: MetricFn<TResult, TInput>,
	defaults: {
		unit?: MetricUnit | (string & {});
		desc?: string;
		formula: string;
		polarity?: MetricPolarity;
		target?: number | MetricTarget;
	},
): BoundMetric<TResult, TInput> {
	const unit = meta.unit ?? defaults.unit;
	const desc = meta.desc ?? defaults.desc;
	const formula = meta.formula ?? defaults.formula;
	const polarity = meta.polarity ?? defaults.polarity;
	const target = meta.target ?? defaults.target;
	const autoKeys: string[] = ["kind"];
	if (meta.unit === undefined && defaults.unit !== undefined) {
		autoKeys.push("unit");
	}
	if (meta.desc === undefined && defaults.desc !== undefined) {
		autoKeys.push("desc");
	}
	if (meta.formula === undefined) autoKeys.push("formula");
	if (meta.polarity === undefined && defaults.polarity !== undefined) {
		autoKeys.push("polarity");
	}
	if (meta.target === undefined && defaults.target !== undefined) {
		autoKeys.push("target");
	}
	const fn: MetricFn<TResult, TInput> = (ctx) => run(ctx);
	Object.defineProperty(fn, "name", { value: meta.name, configurable: true });
	return markAutoDerived(
		Object.assign(fn, {
			kind,
			...(desc !== undefined ? { desc } : {}),
			formula,
			...(unit !== undefined ? { unit } : {}),
			...(polarity !== undefined ? { polarity } : {}),
			...(target !== undefined ? { target } : {}),
			...(meta.primary !== undefined ? { primary: meta.primary } : {}),
			...(meta.headlineKey !== undefined
				? { headlineKey: meta.headlineKey }
				: {}),
			run,
		}) as BoundMetric<TResult, TInput>,
		autoKeys,
	);
}

/* ---------- 1. scalar ---------- */

export type ScalarReduceMode = "count" | "sum" | "mean" | "min" | "max";

export interface ScalarValueMetricOptions<TResult = unknown, TInput = unknown>
	extends MetricContractMeta {
	value: (
		ctx: CheckContext<TResult, TInput>,
	) => Promise<number | null> | number | null;
}

export interface ScalarItemsMetricOptions<
	TResult = unknown,
	TItem = unknown,
	TInput = unknown,
> extends MetricContractMeta {
	items: (
		ctx: CheckContext<TResult, TInput>,
	) => Promise<readonly TItem[]> | readonly TItem[];
	of?: (item: TItem) => number;
	reduce: ScalarReduceMode;
}

export type ScalarMetricOptions<
	TResult = unknown,
	TItem = unknown,
	TInput = unknown,
> =
	| ScalarValueMetricOptions<TResult, TInput>
	| ScalarItemsMetricOptions<TResult, TItem, TInput>;

/** Scalar or reduced collection metric (count | sum | mean | min | max). */
export function scalar<TResult = unknown, TInput = unknown>(
	options: ScalarValueMetricOptions<TResult, TInput>,
): BoundMetric<TResult, TInput>;
export function scalar<TResult = unknown, TItem = unknown, TInput = unknown>(
	options: ScalarItemsMetricOptions<TResult, TItem, TInput>,
): BoundMetric<TResult, TInput>;
export function scalar<TResult = unknown, TItem = unknown, TInput = unknown>(
	options: ScalarMetricOptions<TResult, TItem, TInput>,
): BoundMetric<TResult, TInput>;
export function scalar<TResult = unknown, TItem = unknown, TInput = unknown>(
	options: ScalarMetricOptions<TResult, TItem, TInput>,
): BoundMetric<TResult, TInput> {
	if ("value" in options) {
		const valExpr = expr(options.value);
		return attachMetricMeta(
			"scalar",
			options,
			async (ctx) => {
				const raw = await options.value(ctx);
				if (raw === null) return null;
				return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
			},
			{
				formula: valExpr,
			},
		);
	}

	const defaultUnit = options.reduce === "count" ? "count" : undefined;
	const itemsExpr = expr(options.items);
	const ofExpr = options.of ? expr(options.of) : "";
	const formula =
		options.reduce === "count"
			? `count(${itemsExpr})`
			: `${options.reduce}(${itemsExpr}${ofExpr ? ` -> ${ofExpr}` : ""})`;
	return attachMetricMeta(
		"scalar",
		options,
		async (ctx): Promise<number | null> => {
			const list = await options.items(ctx);
			if (options.reduce === "count") {
				return list.length;
			}
			const nums: number[] = [];
			for (const item of list) {
				const raw = options.of ? options.of(item) : (item as unknown as number);
				if (typeof raw === "number" && Number.isFinite(raw)) {
					nums.push(raw);
				}
			}
			if (options.reduce === "sum") {
				let sum = 0;
				for (const n of nums) sum += n;
				return sum;
			}
			if (nums.length === 0) {
				return null;
			}
			if (options.reduce === "mean") {
				let sum = 0;
				for (const n of nums) sum += n;
				return sum / nums.length;
			}
			if (options.reduce === "min") {
				let minVal = nums[0] as number;
				for (let i = 1; i < nums.length; i += 1) {
					const v = nums[i] as number;
					if (v < minVal) minVal = v;
				}
				return minVal;
			}
			let maxVal = nums[0] as number;
			for (let i = 1; i < nums.length; i += 1) {
				const v = nums[i] as number;
				if (v > maxVal) maxVal = v;
			}
			return maxVal;
		},
		{ unit: defaultUnit, formula },
	);
}

/* ---------- 2. ratio ---------- */

export interface RatioDirectMetricOptions<TResult = unknown, TInput = unknown>
	extends MetricContractMeta {
	numerator: (ctx: CheckContext<TResult, TInput>) => Promise<number> | number;
	denominator: (ctx: CheckContext<TResult, TInput>) => Promise<number> | number;
}

export interface RatioOverMetricOptions<
	TResult = unknown,
	TItem = unknown,
	TInput = unknown,
> extends MetricContractMeta {
	over: (
		ctx: CheckContext<TResult, TInput>,
	) => Promise<readonly TItem[]> | readonly TItem[];
	where: (
		item: TItem,
		ctx: CheckContext<TResult, TInput>,
	) => Promise<boolean> | boolean;
}

export type RatioMetricOptions<
	TResult = unknown,
	TItem = unknown,
	TInput = unknown,
> =
	| RatioDirectMetricOptions<TResult, TInput>
	| RatioOverMetricOptions<TResult, TItem, TInput>;

/** Honest proportion/rate metric returning `{ value: denominator === 0 ? null : numerator / denominator, numerator, denominator }`. */
export function ratio<TResult = unknown, TInput = unknown>(
	options: RatioDirectMetricOptions<TResult, TInput>,
): BoundMetric<TResult, TInput>;
export function ratio<TResult = unknown, TItem = unknown, TInput = unknown>(
	options: RatioOverMetricOptions<TResult, TItem, TInput>,
): BoundMetric<TResult, TInput>;
export function ratio<TResult = unknown, TItem = unknown, TInput = unknown>(
	options: RatioMetricOptions<TResult, TItem, TInput>,
): BoundMetric<TResult, TInput>;
export function ratio<TResult = unknown, TItem = unknown, TInput = unknown>(
	options: RatioMetricOptions<TResult, TItem, TInput>,
): BoundMetric<TResult, TInput> {
	const formula =
		"over" in options
			? `count(${expr(options.over)} where ${expr(options.where)}) / count(${expr(options.over)})`
			: `(${expr(options.numerator)}) / (${expr(options.denominator)})`;
	return attachMetricMeta(
		"ratio",
		options,
		async (ctx): Promise<RatioMetricPayload> => {
			if ("over" in options) {
				const list = await options.over(ctx);
				const denominator = list.length;
				let numerator = 0;
				for (const item of list) {
					if (await options.where(item, ctx)) {
						numerator += 1;
					}
				}
				return {
					value: denominator === 0 ? null : numerator / denominator,
					numerator,
					denominator,
				};
			}
			const [numerator, denominator] = await Promise.all([
				options.numerator(ctx),
				options.denominator(ctx),
			]);
			return {
				value: denominator === 0 ? null : numerator / denominator,
				numerator,
				denominator,
			};
		},
		{ unit: "ratio", formula },
	);
}

/* ---------- 3. distribution ---------- */

export interface DistributionMetricOptions<
	TResult = unknown,
	TItem = unknown,
	TInput = unknown,
> extends MetricContractMeta {
	items: (
		ctx: CheckContext<TResult, TInput>,
	) => Promise<readonly TItem[]> | readonly TItem[];
	by: (
		item: TItem,
		ctx: CheckContext<TResult, TInput>,
	) => string | readonly string[] | null | undefined;
	/** Optional fixed category vocabulary preserving 0-count entries. */
	domain?: readonly string[];
}

/** Categorical distribution metric returning `{ total, counts }`, preserving 0-count domain entries. */
export function distribution<
	TResult = unknown,
	TItem = unknown,
	TInput = unknown,
>(
	options: DistributionMetricOptions<TResult, TItem, TInput>,
): BoundMetric<TResult, TInput> {
	const itemsExpr = expr(options.items);
	const byExpr = expr(options.by);
	const formula = `group ${itemsExpr} by ${byExpr}${options.domain?.length ? ` · domain [${options.domain.join(", ")}]` : ""}`;
	return attachMetricMeta(
		"distribution",
		options,
		async (ctx): Promise<DistributionMetricPayload> => {
			const list = await options.items(ctx);
			const countsMap = new Map<string, number>();
			for (const category of options.domain ?? []) {
				countsMap.set(category, 0);
			}
			for (const item of list) {
				const raw = options.by(item, ctx);
				if (raw === null || raw === undefined) continue;
				if (typeof raw === "string") {
					countsMap.set(raw, (countsMap.get(raw) ?? 0) + 1);
				} else {
					for (const label of raw) {
						countsMap.set(label, (countsMap.get(label) ?? 0) + 1);
					}
				}
			}
			const counts = Object.fromEntries(countsMap.entries());
			return {
				total: list.length,
				counts,
			};
		},
		{ formula },
	);
}

/* ---------- 4. funnel ---------- */

export interface FunnelStageSpec<TResult = unknown, TInput = unknown> {
	stage: string;
	value: (ctx: CheckContext<TResult, TInput>) => Promise<number> | number;
}

export interface FunnelMetricOptions<TResult = unknown, TInput = unknown>
	extends MetricContractMeta {
	stages: ReadonlyArray<FunnelStageSpec<TResult, TInput>>;
}

/** Ordered stage-funnel metric returning `{ stages: [{ stage, value }] }` as an ordered array. */
export function funnel<TResult = unknown, TInput = unknown>(
	options: FunnelMetricOptions<TResult, TInput>,
): BoundMetric<TResult, TInput> {
	const formula = options.stages
		.map((s) => `${s.stage}: ${expr(s.value)}`)
		.join(" -> ");
	return attachMetricMeta(
		"funnel",
		options,
		async (ctx): Promise<FunnelMetricPayload> => {
			const stages: Array<{ stage: string; value: number }> = [];
			for (const spec of options.stages) {
				stages.push({
					stage: spec.stage,
					value: await spec.value(ctx),
				});
			}
			return { stages };
		},
		{ formula },
	);
}

/* ---------- 5. summaryStats ---------- */

export interface SummaryStatsValuesMetricOptions<
	TResult = unknown,
	TInput = unknown,
> extends MetricContractMeta {
	values: (
		ctx: CheckContext<TResult, TInput>,
	) => Promise<readonly number[]> | readonly number[];
	bins?: readonly number[];
}

export interface SummaryStatsItemsMetricOptions<
	TResult = unknown,
	TItem = unknown,
	TInput = unknown,
> extends MetricContractMeta {
	items: (
		ctx: CheckContext<TResult, TInput>,
	) => Promise<readonly TItem[]> | readonly TItem[];
	of?: (item: TItem) => number;
	bins?: readonly number[];
}

export type SummaryStatsMetricOptions<
	TResult = unknown,
	TInput = unknown,
	TItem = unknown,
> =
	| SummaryStatsValuesMetricOptions<TResult, TInput>
	| SummaryStatsItemsMetricOptions<TResult, TItem, TInput>;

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

function computeHistogramBins(
	sortedValues: readonly number[],
	rawBounds: readonly number[],
): Array<{ le: number | "+Inf"; count: number }> {
	const bounds = [...new Set(rawBounds.filter((b) => Number.isFinite(b)))].sort(
		(a, b) => a - b,
	);
	const counts = new Array<number>(bounds.length + 1).fill(0);
	let bIdx = 0;
	for (const v of sortedValues) {
		while (bIdx < bounds.length && v > (bounds[bIdx] as number)) {
			bIdx += 1;
		}
		counts[bIdx] = (counts[bIdx] ?? 0) + 1;
	}
	const out: Array<{ le: number | "+Inf"; count: number }> = bounds.map(
		(le, i) => ({
			le,
			count: counts[i] ?? 0,
		}),
	);
	out.push({ le: "+Inf", count: counts[bounds.length] ?? 0 });
	return out;
}

function computeSummaryStatsPayload(
	rawValues: readonly unknown[],
	rawBins?: readonly number[],
): SummaryStatsMetricPayload {
	const finite = rawValues.filter(
		(v): v is number => typeof v === "number" && Number.isFinite(v),
	);
	const sorted = [...finite].sort((a, b) => a - b);
	const count = sorted.length;
	let sum = 0;
	for (const v of sorted) sum += v;

	const bins =
		rawBins !== undefined ? computeHistogramBins(sorted, rawBins) : undefined;

	if (count === 0) {
		return {
			count: 0,
			sum: 0,
			mean: null,
			min: null,
			p50: null,
			p95: null,
			max: null,
			...(bins !== undefined ? { bins } : {}),
		};
	}

	return {
		count,
		sum,
		mean: sum / count,
		min: sorted[0] as number,
		p50: interpolatePercentile(sorted, 50),
		p95: interpolatePercentile(sorted, 95),
		max: sorted[count - 1] as number,
		...(bins !== undefined ? { bins } : {}),
	};
}

/** Descriptive summary statistics & optional histogram bins (`{ count, sum, mean, min, p50, p95, max, bins? }`). */
export function summaryStats<TResult = unknown, TInput = unknown>(
	options: SummaryStatsValuesMetricOptions<TResult, TInput>,
): BoundMetric<TResult, TInput>;
export function summaryStats<
	TResult = unknown,
	TItem = unknown,
	TInput = unknown,
>(
	options: SummaryStatsItemsMetricOptions<TResult, TItem, TInput>,
): BoundMetric<TResult, TInput>;
export function summaryStats<
	TResult = unknown,
	TInput = unknown,
	TItem = unknown,
>(
	options: SummaryStatsMetricOptions<TResult, TInput, TItem>,
): BoundMetric<TResult, TInput>;
export function summaryStats<
	TResult = unknown,
	TInput = unknown,
	TItem = unknown,
>(
	options: SummaryStatsMetricOptions<TResult, TInput, TItem>,
): BoundMetric<TResult, TInput> {
	const formula =
		"values" in options
			? `stats(${expr(options.values)}): min, p50, mean, p95, max`
			: `stats(${expr(options.items)}${options.of ? ` -> ${expr(options.of)}` : ""}): min, p50, mean, p95, max`;
	return attachMetricMeta(
		"stats",
		options,
		async (ctx): Promise<SummaryStatsMetricPayload> => {
			let rawValues: readonly unknown[];
			if ("values" in options) {
				rawValues = await options.values(ctx);
			} else {
				const list = await options.items(ctx);
				rawValues = options.of ? list.map((item) => options.of?.(item)) : list;
			}
			return computeSummaryStatsPayload(rawValues, options.bins);
		},
		{ formula },
	);
}

/* ---------- 6. violationRate ---------- */

export type ViolationRateCheckInput<TResult = unknown, TInput = unknown> =
	| CheckFn<TResult, TInput>
	| NamedComponent<CheckFn<TResult, TInput>>;

export interface ViolationRateMetricOptions<TResult = unknown, TInput = unknown>
	extends Partial<MetricContractMeta> {
	check: ViolationRateCheckInput<TResult, TInput>;
}

function extractCheckRule(entry: unknown): string | undefined {
	if (
		entry &&
		(typeof entry === "object" || typeof entry === "function") &&
		"rule" in entry
	) {
		const rule = (entry as { rule?: unknown }).rule;
		if (typeof rule === "string" && rule.length > 0) return rule;
	}
	return undefined;
}

function extractViolationCounts(outcome: CheckOutcome): {
	numer: number;
	denom: number;
} {
	const details =
		outcome.details &&
		typeof outcome.details === "object" &&
		!Array.isArray(outcome.details)
			? (outcome.details as Record<string, unknown>)
			: undefined;

	if (details) {
		if (
			typeof details.failed === "number" &&
			typeof details.applicable === "number"
		) {
			return { numer: details.failed, denom: details.applicable };
		}
		if (
			typeof details.checked === "number" &&
			Array.isArray(details.violations)
		) {
			return { numer: details.violations.length, denom: details.checked };
		}
		if (
			typeof details.checkedRefs === "number" &&
			Array.isArray(details.violations)
		) {
			return { numer: details.violations.length, denom: details.checkedRefs };
		}
		if (
			typeof details.failed === "number" &&
			typeof details.total === "number"
		) {
			return { numer: details.failed, denom: details.total };
		}
		if (
			Array.isArray(details.duplicates) &&
			typeof details.total === "number"
		) {
			return { numer: details.duplicates.length, denom: details.total };
		}
		if (
			Array.isArray(details.violations) &&
			typeof details.total === "number"
		) {
			return { numer: details.violations.length, denom: details.total };
		}
		if (
			Array.isArray(details.uncovered) &&
			typeof details.expected === "number"
		) {
			return { numer: details.uncovered.length, denom: details.expected };
		}
	}

	return {
		numer: outcome.status === "failed" ? 1 : 0,
		denom: outcome.status === "skipped" ? 0 : 1,
	};
}

/** Converts any check into an honest continuous violation-rate ratio metric. */
export function violationRate<TResult = unknown, TInput = unknown>(
	checkOrOptions:
		| ViolationRateCheckInput<TResult, TInput>
		| ViolationRateMetricOptions<TResult, TInput>,
): BoundMetric<TResult, TInput> {
	const isOptions =
		typeof checkOrOptions === "object" &&
		checkOrOptions !== null &&
		"check" in checkOrOptions;
	const targetCheck = isOptions ? checkOrOptions.check : checkOrOptions;
	const checkName = componentName(targetCheck, "check");
	const checkRule = extractCheckRule(targetCheck);
	const meta: MetricContractMeta = isOptions
		? {
				...checkOrOptions,
				name: checkOrOptions.name ?? `${checkName}-violation-rate`,
			}
		: {
				name: `${checkName}-violation-rate`,
			};
	const formula = checkRule
		? `violations(${checkRule}) / evaluated`
		: `${checkName}.failed / ${checkName}.total`;

	return attachMetricMeta(
		"ratio",
		meta,
		async (ctx): Promise<RatioMetricPayload> => {
			const fn =
				typeof targetCheck === "function" ? targetCheck : targetCheck.run;
			const outcome = normalizeCheckOutcome(await fn(ctx));
			const { numer, denom } = extractViolationCounts(outcome);
			return {
				value: denom === 0 ? null : numer / denom,
				numerator: numer,
				denominator: denom,
			};
		},
		{
			unit: "ratio",
			polarity: "lower",
			target: { max: 0 },
			desc: `Violation rate of check "${checkName}"`,
			formula,
		},
	);
}

/* ---------- 7. redundancy ---------- */

export interface RedundancyMetricOptions<
	TResult = unknown,
	TItem = unknown,
	TInput = unknown,
> extends MetricContractMeta {
	items: (
		ctx: CheckContext<TResult, TInput>,
	) => Promise<readonly TItem[]> | readonly TItem[];
	groupBy?: (item: TItem, ctx: CheckContext<TResult, TInput>) => unknown;
	key?: (item: TItem) => unknown;
	matcher?: InputFieldMatcher<TItem>;
	/** When true (or given field names), a plain-object item whose non-nullish fields are a strict subset of a fuller sibling's matching fields is counted as redundant. */
	nullSubsumes?: boolean | readonly string[];
}

function isPlainObjectRecord(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return false;
	}
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function isSubsumptionPopulated(value: unknown): boolean {
	if (value === null || value === undefined) return false;
	if (Array.isArray(value) && value.length === 0) return false;
	return true;
}

function countPopulatedKeys(
	item: unknown,
	nullSubsumes: boolean | readonly string[],
): number {
	if (!isPlainObjectRecord(item)) return 0;
	const keys = Array.isArray(nullSubsumes) ? nullSubsumes : Object.keys(item);
	let count = 0;
	for (const k of keys) {
		if (isSubsumptionPopulated(item[k])) {
			count += 1;
		}
	}
	return count;
}

function isNullSubsumedBy(
	candidate: unknown,
	fuller: unknown,
	nullSubsumes: boolean | readonly string[],
	allowZeroPopulated: boolean,
): boolean {
	if (!isPlainObjectRecord(candidate) || !isPlainObjectRecord(fuller)) {
		return false;
	}
	const keys = Array.isArray(nullSubsumes)
		? nullSubsumes
		: [...new Set([...Object.keys(fuller), ...Object.keys(candidate)])];

	let fullerCount = 0;
	const candKeys: string[] = [];
	for (const k of keys) {
		if (isSubsumptionPopulated(fuller[k])) {
			fullerCount += 1;
		}
		if (isSubsumptionPopulated(candidate[k])) {
			candKeys.push(k);
		}
	}

	if (candKeys.length === 0 && !allowZeroPopulated) {
		return false;
	}
	if (candKeys.length >= fullerCount) {
		return false;
	}
	for (const k of candKeys) {
		if (!canonicalEquals(candidate[k], fuller[k])) {
			return false;
		}
	}
	return true;
}

function groupFingerprint(value: unknown): string {
	if (value === undefined) return "__undefined__";
	if (typeof value === "number" && Number.isNaN(value)) return "__nan__";
	if (typeof value === "number" && !Number.isFinite(value)) {
		return value > 0 ? "__inf__" : "__ninf__";
	}
	return stableStringify(value);
}

/** Share of duplicate, near-duplicate, or null-subsumed items within the output. */
export function redundancy<
	TResult = unknown,
	TItem = unknown,
	TInput = unknown,
>(
	options: RedundancyMetricOptions<TResult, TItem, TInput>,
): BoundMetric<TResult, TInput> {
	const itemsExpr = expr(options.items);
	const formula = `redundant(${itemsExpr}${options.groupBy ? ` by ${expr(options.groupBy)}` : ""}${options.key ? ` key ${expr(options.key)}` : ""}) / count(${itemsExpr})`;
	return attachMetricMeta(
		"ratio",
		options,
		async (ctx): Promise<RatioMetricPayload> => {
			let activeMatcher: FieldMatcher<TItem, unknown> | undefined;
			if (options.matcher) {
				const rawRule = options.matcher as unknown as Record<string, unknown>;
				const fieldMatcher: FieldMatcher<TItem, unknown> =
					typeof rawRule.select === "function" && rawRule.matcher
						? (by(
								rawRule.select as (item: TItem) => unknown,
								rawRule.matcher as FieldMatcher<unknown, unknown>,
							) as unknown as FieldMatcher<TItem, unknown>)
						: (options.matcher as unknown as FieldMatcher<TItem, unknown>);
				if (hasDeferredMatcher(fieldMatcher) && !ctx.embedder) {
					throw new RuntimeValidationError(
						`metric.redundancy (${options.name}) requires an embedder on CheckContext for deferred embedding matchers`,
					);
				}
				activeMatcher = hasDeferredMatcher(fieldMatcher)
					? bindMatcher(fieldMatcher, { embedder: ctx.embedder })
					: fieldMatcher;
			}

			const allItems = await options.items(ctx);
			const denominator = allItems.length;
			if (denominator === 0) {
				return { value: null, numerator: 0, denominator: 0 };
			}

			const groupsMap = new Map<string, TItem[]>();
			if (options.groupBy) {
				for (const item of allItems) {
					const gk = groupFingerprint(options.groupBy(item, ctx));
					const bucket = groupsMap.get(gk);
					if (bucket) bucket.push(item);
					else groupsMap.set(gk, [item]);
				}
			} else {
				groupsMap.set("__all__", [...allItems]);
			}

			const multiGroups: TItem[][] = [];
			for (const bucket of groupsMap.values()) {
				if (bucket.length >= 2) {
					multiGroups.push(bucket);
				}
			}
			if (multiGroups.length === 0) {
				return { value: 0, numerator: 0, denominator };
			}

			let matchCtx: { prepared: unknown; values: readonly TItem[] } = {
				prepared: undefined,
				values: [],
			};
			if (activeMatcher) {
				const uniqueItems: TItem[] = [];
				const seenRefs = new Set<TItem>();
				for (const bucket of multiGroups) {
					for (const item of bucket) {
						if (!seenRefs.has(item)) {
							seenRefs.add(item);
							uniqueItems.push(item);
						}
					}
				}
				const prepared = activeMatcher.prepare
					? await activeMatcher.prepare(uniqueItems)
					: undefined;
				matchCtx = { prepared, values: uniqueItems };
			}

			const nullSubsumes = options.nullSubsumes;
			const useDefaultCanonical = !options.key && !activeMatcher;
			let numerator = 0;

			for (const bucket of multiGroups) {
				const ordered: TItem[] = nullSubsumes
					? bucket
							.map((item, idx) => ({
								item,
								idx,
								pop: countPopulatedKeys(item, nullSubsumes),
							}))
							.sort((a, b) => b.pop - a.pop || a.idx - b.idx)
							.map((entry) => entry.item)
					: bucket;

				const kept: TItem[] = [];
				for (const candidate of ordered) {
					const candKey = options.key ? options.key(candidate) : undefined;
					let isRedundant = false;
					for (const rep of kept) {
						let keyMatches = false;
						if (options.key) {
							const repKey = options.key(rep);
							if (
								repKey !== null &&
								repKey !== undefined &&
								candKey !== null &&
								candKey !== undefined &&
								canonicalEquals(repKey, candKey)
							) {
								keyMatches = true;
							}
						}
						if (keyMatches) {
							isRedundant = true;
							break;
						}
						if (activeMatcher?.compare(rep, candidate, matchCtx).passed) {
							isRedundant = true;
							break;
						}
						if (useDefaultCanonical && canonicalEquals(rep, candidate)) {
							isRedundant = true;
							break;
						}
						if (
							nullSubsumes &&
							isNullSubsumedBy(candidate, rep, nullSubsumes, keyMatches)
						) {
							isRedundant = true;
							break;
						}
					}
					if (isRedundant) {
						numerator += 1;
					} else {
						kept.push(candidate);
					}
				}
			}

			return {
				value: numerator / denominator,
				numerator,
				denominator,
			};
		},
		{
			unit: "ratio",
			polarity: "lower",
			target: { max: 0 },
			desc: "Share of duplicate, near-duplicate, or null-subsumed items within the output",
			formula,
		},
	);
}

/* ---------- 8. fieldEcho ---------- */

export interface FieldEchoMetricOptions<
	TResult = unknown,
	TItem = unknown,
	TInput = unknown,
> extends Omit<MetricContractMeta, "target"> {
	items: (
		ctx: CheckContext<TResult, TInput>,
	) => Promise<readonly TItem[]> | readonly TItem[];
	target: (
		item: TItem,
		ctx: CheckContext<TResult, TInput>,
	) => string | null | undefined;
	sources: (
		item: TItem,
		ctx: CheckContext<TResult, TInput>,
	) => readonly (string | number | null | undefined)[];
	/** Minimum fraction of target's >=3-letter word tokens echoed from sources to flag (default 0.5). */
	minOverlap?: number;
	/** Flag when target repeats a numeric value already present in sources (default true). */
	includeNumbers?: boolean;
	/** Optional metric threshold target (overrides default `{ max: 0 }`), distinct from `target` field selector. */
	metricTarget?: number | MetricTarget;
}

const ECHO_WORD_RE = /\p{L}{3,}/gu;
const ECHO_NUM_RE = /\p{N}+(?:[.,]\p{N}+)?/gu;

function commonCodepointPrefixLength(
	left: readonly string[],
	right: readonly string[],
): number {
	const limit = Math.min(left.length, right.length);
	let idx = 0;
	while (idx < limit && left[idx] === right[idx]) {
		idx += 1;
	}
	return idx;
}

/** Share of populated text fields that redundantly echo sibling field numbers or labels. */
export function fieldEcho<TResult = unknown, TItem = unknown, TInput = unknown>(
	options: FieldEchoMetricOptions<TResult, TItem, TInput>,
): BoundMetric<TResult, TInput> {
	const minOverlap = options.minOverlap ?? 0.5;
	if (!Number.isFinite(minOverlap) || minOverlap < 0 || minOverlap > 1) {
		throw new RuntimeValidationError(
			`metric.fieldEcho minOverlap must be between 0 and 1; received ${minOverlap}`,
		);
	}
	const includeNumbers = options.includeNumbers ?? true;
	const targetExpr = expr(options.target);
	const sourcesExpr = expr(options.sources);
	const formula = `echo(${targetExpr} <- ${sourcesExpr}) / populated(${targetExpr})`;
	const { target: _targetSelector, metricTarget, ...restMeta } = options;
	const meta: MetricContractMeta = {
		...restMeta,
		...(metricTarget !== undefined ? { target: metricTarget } : {}),
	};

	return attachMetricMeta(
		"ratio",
		meta,
		async (ctx): Promise<RatioMetricPayload> => {
			const list = await options.items(ctx);
			let denominator = 0;
			let numerator = 0;

			for (const item of list) {
				const rawTarget = options.target(item, ctx);
				if (typeof rawTarget !== "string") continue;
				const trimmedTarget = rawTarget.trim();
				if (trimmedTarget.length === 0) continue;
				denominator += 1;

				const normTarget = trimmedTarget.normalize("NFKC").toLowerCase();
				const targetWords = normTarget.match(ECHO_WORD_RE) ?? [];
				const targetNumsRaw = normTarget.match(ECHO_NUM_RE) ?? [];
				const targetNums = targetNumsRaw.map((n) => n.replace(",", "."));

				const sourceWords = new Set<string>();
				const sourceNums = new Set<string>();
				for (const rawSrc of options.sources(item, ctx)) {
					if (rawSrc === null || rawSrc === undefined) continue;
					const normSrc = String(rawSrc).normalize("NFKC").toLowerCase();
					for (const w of normSrc.match(ECHO_WORD_RE) ?? []) {
						sourceWords.add(w);
					}
					for (const n of normSrc.match(ECHO_NUM_RE) ?? []) {
						sourceNums.add(n);
						sourceNums.add(n.replace(",", "."));
					}
				}

				if (
					includeNumbers &&
					targetNums.some(
						(n, i) =>
							sourceNums.has(n) || sourceNums.has(targetNumsRaw[i] as string),
					)
				) {
					numerator += 1;
					continue;
				}

				if (targetWords.length > 0 && sourceWords.size > 0) {
					const sourceLongWords: string[][] = [];
					for (const sw of sourceWords) {
						const chars = Array.from(sw);
						if (chars.length >= 4) {
							sourceLongWords.push(chars);
						}
					}

					let matchedWords = 0;
					for (const tw of targetWords) {
						if (sourceWords.has(tw)) {
							matchedWords += 1;
							continue;
						}
						const twChars = Array.from(tw);
						if (twChars.length >= 4) {
							const echoed = sourceLongWords.some((swChars) => {
								const req = Math.max(
									4,
									Math.min(twChars.length, swChars.length) - 2,
								);
								return commonCodepointPrefixLength(twChars, swChars) >= req;
							});
							if (echoed) {
								matchedWords += 1;
							}
						}
					}

					if (matchedWords / targetWords.length >= minOverlap) {
						numerator += 1;
					}
				}
			}

			return {
				value: denominator === 0 ? null : numerator / denominator,
				numerator,
				denominator,
			};
		},
		{
			unit: "ratio",
			polarity: "lower",
			target: { max: 0 },
			desc: "Share of populated text fields that redundantly echo sibling field numbers or labels",
			formula,
		},
	);
}

/* ---------- 9. fillRate ---------- */

export interface FillRateMetricOptions<
	TResult = unknown,
	TItem = unknown,
	TInput = unknown,
> extends MetricContractMeta {
	items: (
		ctx: CheckContext<TResult, TInput>,
	) => Promise<readonly TItem[]> | readonly TItem[];
	of: (item: TItem, ctx: CheckContext<TResult, TInput>) => unknown;
}

function isFilledValue(value: unknown): boolean {
	if (value === null || value === undefined) return false;
	if (typeof value === "string") return value.trim().length > 0;
	if (Array.isArray(value)) return value.length > 0;
	if (value instanceof Set || value instanceof Map) return value.size > 0;
	if (typeof value === "number") return !Number.isNaN(value);
	return true;
}

/** Fraction of items with a non-empty value in the inspected field. */
export function fillRate<TResult = unknown, TItem = unknown, TInput = unknown>(
	options: FillRateMetricOptions<TResult, TItem, TInput>,
): BoundMetric<TResult, TInput> {
	const itemsExpr = expr(options.items);
	const ofExpr = expr(options.of);
	const formula = `filled(${itemsExpr} -> ${ofExpr}) / count(${itemsExpr})`;
	return attachMetricMeta(
		"ratio",
		options,
		async (ctx): Promise<RatioMetricPayload> => {
			const list = await options.items(ctx);
			const denominator = list.length;
			let numerator = 0;
			for (const item of list) {
				if (isFilledValue(options.of(item, ctx))) {
					numerator += 1;
				}
			}
			return {
				value: denominator === 0 ? null : numerator / denominator,
				numerator,
				denominator,
			};
		},
		{
			unit: "ratio",
			desc: "Fraction of items with a non-empty value in the inspected field",
			formula,
		},
	);
}

/* ---------- 10. verbosity ---------- */

export type VerbosityMeasure = "words" | "chars" | "bytes";

export interface VerbosityMetricOptions<
	TResult = unknown,
	TItem = unknown,
	TInput = unknown,
> extends MetricContractMeta {
	items: (
		ctx: CheckContext<TResult, TInput>,
	) => Promise<readonly TItem[]> | readonly TItem[];
	text: (
		item: TItem,
		ctx: CheckContext<TResult, TInput>,
	) => string | null | undefined;
	measure?: VerbosityMeasure;
	bins?: readonly number[];
}

const VERBOSITY_WORD_RE = /[\p{L}\p{N}]+/gu;

function measureTextLength(text: string, measure: VerbosityMeasure): number {
	switch (measure) {
		case "words":
			return (text.match(VERBOSITY_WORD_RE) ?? []).length;
		case "chars":
			return Array.from(text).length;
		case "bytes":
			return Buffer.byteLength(text, "utf8");
	}
}

/** Length distribution across generated text fields (`min, p50, mean, p95, max, count, sum, bins?`). */
export function verbosity<TResult = unknown, TItem = unknown, TInput = unknown>(
	options: VerbosityMetricOptions<TResult, TItem, TInput>,
): BoundMetric<TResult, TInput> {
	const measure: VerbosityMeasure = options.measure ?? "words";
	const formula = `stats(${measure}(${expr(options.items)} -> ${expr(options.text)})): min, p50, mean, p95, max`;
	return attachMetricMeta(
		"stats",
		options,
		async (ctx): Promise<SummaryStatsMetricPayload> => {
			const list = await options.items(ctx);
			const lengths: number[] = [];
			for (const item of list) {
				const raw = options.text(item, ctx);
				if (typeof raw === "string") {
					lengths.push(measureTextLength(raw, measure));
				}
			}
			return computeSummaryStatsPayload(lengths, options.bins);
		},
		{
			unit: measure,
			desc: "Length distribution across generated text fields",
			formula,
		},
	);
}

/* ---------- 11. degeneration ---------- */

export interface DegenerationMetricOptions<
	TResult = unknown,
	TItem = unknown,
	TInput = unknown,
> extends MetricContractMeta {
	items: (
		ctx: CheckContext<TResult, TInput>,
	) => Promise<readonly TItem[]> | readonly TItem[];
	text: (
		item: TItem,
		ctx: CheckContext<TResult, TInput>,
	) => string | null | undefined;
	n?: number;
	maxRepN?: number;
	maxCompressionRatio?: number;
	minCompressionBytes?: number;
}

/** Share of text outputs exhibiting n-gram repetition loops or abnormal zlib compressibility. */
export function degeneration<
	TResult = unknown,
	TItem = unknown,
	TInput = unknown,
>(
	options: DegenerationMetricOptions<TResult, TItem, TInput>,
): BoundMetric<TResult, TInput> {
	const n = options.n ?? 3;
	if (!Number.isInteger(n) || n < 1) {
		throw new RuntimeValidationError(
			`metric.degeneration n must be a positive integer; received ${n}`,
		);
	}
	const maxRepN = options.maxRepN ?? 0.35;
	const maxCompressionRatio = options.maxCompressionRatio ?? 3.5;
	const minCompressionBytes = options.minCompressionBytes ?? 96;
	const itemsExpr = expr(options.items);
	const textExpr = expr(options.text);
	const formula = `degenerated(${itemsExpr} -> ${textExpr}; rep${n} >= ${maxRepN} || zlib >= ${maxCompressionRatio}) / populated(${textExpr})`;

	return attachMetricMeta(
		"ratio",
		options,
		async (ctx): Promise<RatioMetricPayload> => {
			const list = await options.items(ctx);
			let denominator = 0;
			let numerator = 0;
			const minTokensForNgram = Math.max(n + 3, 6);

			for (const item of list) {
				const raw = options.text(item, ctx);
				if (typeof raw !== "string") continue;
				const trimmed = raw.trim();
				if (trimmed.length === 0) continue;
				denominator += 1;

				const tokens =
					trimmed.normalize("NFKC").toLowerCase().match(VERBOSITY_WORD_RE) ??
					[];
				let repN = 0;
				if (tokens.length >= minTokensForNgram) {
					const totalNgrams = tokens.length - n + 1;
					const uniqueNgrams = new Set<string>();
					for (let i = 0; i < totalNgrams; i += 1) {
						uniqueNgrams.add(tokens.slice(i, i + n).join("\u0000"));
					}
					repN = 1 - uniqueNgrams.size / totalNgrams;
				}

				let compRatio = 0;
				const buf = Buffer.from(trimmed, "utf8");
				if (buf.byteLength >= minCompressionBytes) {
					const compressedBytes = deflateRawSync(buf).byteLength;
					compRatio =
						compressedBytes > 0
							? buf.byteLength / compressedBytes
							: Number.POSITIVE_INFINITY;
				}

				if (repN >= maxRepN || compRatio >= maxCompressionRatio) {
					numerator += 1;
				}
			}

			return {
				value: denominator === 0 ? null : numerator / denominator,
				numerator,
				denominator,
			};
		},
		{
			unit: "ratio",
			polarity: "lower",
			target: { max: 0 },
			desc: "Share of text outputs exhibiting n-gram repetition loops or abnormal zlib compressibility",
			formula,
		},
	);
}

/* ---------- 12. categoryEntropy ---------- */

export interface CategoryEntropyMetricOptions<
	TResult = unknown,
	TItem = unknown,
	TInput = unknown,
> extends MetricContractMeta {
	items: (
		ctx: CheckContext<TResult, TInput>,
	) => Promise<readonly TItem[]> | readonly TItem[];
	by: (
		item: TItem,
		ctx: CheckContext<TResult, TInput>,
	) => string | readonly string[] | null | undefined;
	domain?: readonly string[];
}

/** Normalized Shannon entropy across categories (`0` = collapse onto one label, `1` = uniform balance). */
export function categoryEntropy<
	TResult = unknown,
	TItem = unknown,
	TInput = unknown,
>(
	options: CategoryEntropyMetricOptions<TResult, TItem, TInput>,
): BoundMetric<TResult, TInput> {
	const itemsExpr = expr(options.items);
	const byExpr = expr(options.by);
	const kLabel =
		options.domain && options.domain.length >= 2
			? String(options.domain.length)
			: "K";
	const formula = `H(${itemsExpr} by ${byExpr}) / ln(${kLabel})`;

	return attachMetricMeta(
		"scalar",
		options,
		async (ctx): Promise<number | null> => {
			const list = await options.items(ctx);
			const countsMap = new Map<string, number>();
			for (const category of options.domain ?? []) {
				countsMap.set(category, 0);
			}

			let totalAssignments = 0;
			for (const item of list) {
				const raw = options.by(item, ctx);
				if (raw === null || raw === undefined) continue;
				if (typeof raw === "string") {
					countsMap.set(raw, (countsMap.get(raw) ?? 0) + 1);
					totalAssignments += 1;
				} else {
					for (const label of raw) {
						countsMap.set(label, (countsMap.get(label) ?? 0) + 1);
						totalAssignments += 1;
					}
				}
			}

			const k = countsMap.size;
			if (totalAssignments === 0 || k <= 1) {
				return null;
			}

			let rawEntropy = 0;
			for (const count of countsMap.values()) {
				if (count > 0) {
					const p = count / totalAssignments;
					rawEntropy -= p * Math.log(p);
				}
			}
			if (rawEntropy <= 0) return 0;
			return Math.min(1, rawEntropy / Math.log(k));
		},
		{
			unit: "ratio",
			polarity: "higher",
			desc: "Normalized Shannon entropy across categories (0 = collapse onto one label, 1 = uniform balance)",
			formula,
		},
	);
}

/* ---------- 13. quoteGrounding ---------- */

export interface QuoteGroundingMetricOptions<
	TResult = unknown,
	TItem = unknown,
	TInput = unknown,
> extends MetricContractMeta {
	items: (
		ctx: CheckContext<TResult, TInput>,
	) => Promise<readonly TItem[]> | readonly TItem[];
	quote: (item: TItem) => string | null | undefined;
	sourceText: (
		item: TItem,
		ctx: CheckContext<TResult, TInput>,
	) => string | null | undefined;
	minContainment?: number;
}

/** Share of extracted quotes verified against their referenced source text. */
export function quoteGrounding<
	TResult = unknown,
	TItem = unknown,
	TInput = unknown,
>(
	options: QuoteGroundingMetricOptions<TResult, TItem, TInput>,
): BoundMetric<TResult, TInput> {
	const minContainment = options.minContainment ?? 1;
	if (
		!Number.isFinite(minContainment) ||
		minContainment < 0 ||
		minContainment > 1
	) {
		throw new RuntimeValidationError(
			`metric.quoteGrounding minContainment must be between 0 and 1; received ${minContainment}`,
		);
	}
	const itemsExpr = expr(options.items);
	const quoteExpr = expr(options.quote);
	const sourceExpr = expr(options.sourceText);
	const formula = `grounded(${itemsExpr} -> ${quoteExpr} in ${sourceExpr}; >= ${minContainment}) / quoted(${itemsExpr})`;

	return attachMetricMeta(
		"ratio",
		options,
		async (ctx): Promise<RatioMetricPayload> => {
			const list = await options.items(ctx);
			let denominator = 0;
			let numerator = 0;
			for (const item of list) {
				const rawQuote = options.quote(item);
				if (rawQuote === null || rawQuote === undefined) continue;
				denominator += 1;
				const res = computeQuoteGrounding(
					rawQuote,
					options.sourceText(item, ctx),
				);
				if (res.score >= minContainment) {
					numerator += 1;
				}
			}
			return {
				value: denominator === 0 ? null : numerator / denominator,
				numerator,
				denominator,
			};
		},
		{
			unit: "ratio",
			polarity: "higher",
			target: { min: 1 },
			desc: "Share of extracted quotes verified against their referenced source text",
			formula,
		},
	);
}

/* ---------- 14. retryRate ---------- */

export interface RetryRateMetricOptions extends Partial<MetricContractMeta> {}

/** Retried LLM attempts over total attempts in the run. */
export function retryRate<TResult = unknown, TInput = unknown>(
	options?: RetryRateMetricOptions,
): BoundMetric<TResult, TInput> {
	const meta: MetricContractMeta = {
		...options,
		name: options?.name ?? "retry-rate",
	};
	return attachMetricMeta(
		"ratio",
		meta,
		async (ctx): Promise<RatioMetricPayload> => {
			let total = 0;
			let retries = 0;
			if (ctx.journal && typeof ctx.journal.runStats === "function") {
				const stats = await ctx.journal.runStats(ctx.runId);
				total = stats.attempts.total;
				retries =
					typeof ctx.journal.countRetries === "function"
						? await ctx.journal.countRetries(ctx.runId)
						: stats.attempts.retried;
			} else if (
				ctx.journal &&
				typeof ctx.journal.countAttempts === "function"
			) {
				const [ok, err, retried, running] = await Promise.all([
					ctx.journal.countAttempts(ctx.runId, "ok"),
					ctx.journal.countAttempts(ctx.runId, "error"),
					ctx.journal.countAttempts(ctx.runId, "retried"),
					ctx.journal.countAttempts(ctx.runId, "running"),
				]);
				total = ok + err + retried + running;
				retries =
					typeof ctx.journal.countRetries === "function"
						? await ctx.journal.countRetries(ctx.runId)
						: retried;
			}
			return {
				value: total === 0 ? null : retries / total,
				numerator: retries,
				denominator: total,
			};
		},
		{
			unit: "ratio",
			polarity: "lower",
			target: { max: 0 },
			desc: "Retried LLM attempts over total attempts in the run",
			formula: "retries / totalAttempts",
		},
	);
}

export const metric = Object.freeze({
	errorRate,
	scalar,
	ratio,
	distribution,
	funnel,
	stats: summaryStats,
	violationRate,
	redundancy,
	fieldEcho,
	fillRate,
	verbosity,
	degeneration,
	categoryEntropy,
	quoteGrounding,
	retryRate,
} as const);

/** Metric factory namespace pre-bound to a probe's `<TResult, TInput>` types. */
export interface BoundMetricNamespace<TResult = unknown, TInput = unknown> {
	errorRate(): ErrorRateMetricFn;
	scalar(
		options: ScalarValueMetricOptions<TResult, TInput>,
	): BoundMetric<TResult, TInput>;
	scalar<TItem = unknown>(
		options: ScalarItemsMetricOptions<TResult, TItem, TInput>,
	): BoundMetric<TResult, TInput>;
	ratio(
		options: RatioDirectMetricOptions<TResult, TInput>,
	): BoundMetric<TResult, TInput>;
	ratio<TItem = unknown>(
		options: RatioOverMetricOptions<TResult, TItem, TInput>,
	): BoundMetric<TResult, TInput>;
	distribution<TItem = unknown>(
		options: DistributionMetricOptions<TResult, TItem, TInput>,
	): BoundMetric<TResult, TInput>;
	funnel(
		options: FunnelMetricOptions<TResult, TInput>,
	): BoundMetric<TResult, TInput>;
	stats(
		options: SummaryStatsValuesMetricOptions<TResult, TInput>,
	): BoundMetric<TResult, TInput>;
	stats<TItem = unknown>(
		options: SummaryStatsItemsMetricOptions<TResult, TItem, TInput>,
	): BoundMetric<TResult, TInput>;
	violationRate(
		checkOrOptions:
			| ViolationRateCheckInput<TResult, TInput>
			| ViolationRateMetricOptions<TResult, TInput>,
	): BoundMetric<TResult, TInput>;
	redundancy<TItem = unknown>(
		options: RedundancyMetricOptions<TResult, TItem, TInput>,
	): BoundMetric<TResult, TInput>;
	fieldEcho<TItem = unknown>(
		options: FieldEchoMetricOptions<TResult, TItem, TInput>,
	): BoundMetric<TResult, TInput>;
	fillRate<TItem = unknown>(
		options: FillRateMetricOptions<TResult, TItem, TInput>,
	): BoundMetric<TResult, TInput>;
	verbosity<TItem = unknown>(
		options: VerbosityMetricOptions<TResult, TItem, TInput>,
	): BoundMetric<TResult, TInput>;
	degeneration<TItem = unknown>(
		options: DegenerationMetricOptions<TResult, TItem, TInput>,
	): BoundMetric<TResult, TInput>;
	categoryEntropy<TItem = unknown>(
		options: CategoryEntropyMetricOptions<TResult, TItem, TInput>,
	): BoundMetric<TResult, TInput>;
	quoteGrounding<TItem = unknown>(
		options: QuoteGroundingMetricOptions<TResult, TItem, TInput>,
	): BoundMetric<TResult, TInput>;
	retryRate(options?: RetryRateMetricOptions): BoundMetric<TResult, TInput>;
}

/** Return the `metric` factory namespace pre-bound to `<TResult, TInput>`. */
export function createBoundMetric<
	TResult = unknown,
	TInput = unknown,
>(): BoundMetricNamespace<TResult, TInput> {
	return metric as unknown as BoundMetricNamespace<TResult, TInput>;
}
