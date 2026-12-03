import type { MetricPolarity, MetricUnit } from "@aqven/db/enums";
import type {
	DistributionMetricPayload,
	FunnelMetricPayload,
	MetricTarget,
	RatioMetricPayload,
	SummaryStatsMetricPayload,
} from "@aqven/shared";
import {
	type BoundMetric,
	type CheckContext,
	type ErrorRateMetricFn,
	type MetricFn,
	errorRate,
} from "./components";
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
		unit?: MetricUnit;
		desc?: string;
		formula: string;
	},
): BoundMetric<TResult, TInput> {
	const unit = meta.unit ?? defaults.unit;
	const desc = meta.desc ?? defaults.desc;
	const formula = meta.formula ?? defaults.formula;
	const autoKeys: string[] = ["kind"];
	if (meta.unit === undefined && defaults.unit !== undefined) {
		autoKeys.push("unit");
	}
	if (meta.desc === undefined && defaults.desc !== undefined) {
		autoKeys.push("desc");
	}
	if (meta.formula === undefined) autoKeys.push("formula");
	const fn: MetricFn<TResult, TInput> = (ctx) => run(ctx);
	Object.defineProperty(fn, "name", { value: meta.name, configurable: true });
	return markAutoDerived(
		Object.assign(fn, {
			kind,
			...(desc !== undefined ? { desc } : {}),
			formula,
			...(unit !== undefined ? { unit } : {}),
			...(meta.polarity !== undefined ? { polarity: meta.polarity } : {}),
			...(meta.target !== undefined ? { target: meta.target } : {}),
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
			const finite = rawValues.filter(
				(v): v is number => typeof v === "number" && Number.isFinite(v),
			);
			const sorted = [...finite].sort((a, b) => a - b);
			const count = sorted.length;
			let sum = 0;
			for (const v of sorted) sum += v;

			const bins =
				options.bins !== undefined
					? computeHistogramBins(sorted, options.bins)
					: undefined;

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
		},
		{ formula },
	);
}

export const metric = Object.freeze({
	errorRate,
	scalar,
	ratio,
	distribution,
	funnel,
	stats: summaryStats,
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
}

/** Return the `metric` factory namespace pre-bound to `<TResult, TInput>`. */
export function createBoundMetric<
	TResult = unknown,
	TInput = unknown,
>(): BoundMetricNamespace<TResult, TInput> {
	return metric as unknown as BoundMetricNamespace<TResult, TInput>;
}
