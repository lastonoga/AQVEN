import type { MetricKind, MetricPolarity, MetricUnit } from "@aqven/db/enums";
import type { Journal } from "@aqven/journal";
import type { Embedder } from "@aqven/matching";
import type { MetricTarget } from "@aqven/shared";
import { attemptInvariant, setCover } from "./checks";
import { formatCallbackExpr, markAutoDerived } from "./expr-format";
import type { ProbeEvaluateContext } from "./runtime";

/** Result of one check — becomes a row in `checks`. */
export interface CheckOutcome {
	status: "passed" | "failed" | "skipped";
	details?: unknown;
}

/** Ergonomic check return values: full CheckOutcome, plain boolean, or `{ passed, ... }`. */
export type CheckResult =
	| CheckOutcome
	| boolean
	| { passed: boolean; details?: unknown; message?: string };

/** Mark a check as passed (optionally carrying a message or details object). */
export function pass(messageOrDetails?: unknown): CheckOutcome {
	if (messageOrDetails === undefined) return { status: "passed" };
	if (typeof messageOrDetails === "string") {
		return { status: "passed", details: { message: messageOrDetails } };
	}
	return { status: "passed", details: messageOrDetails };
}

/** Mark a check as failed (accepts `fail(details)`, `fail(message)`, or `fail(message, details)`). */
export function fail(
	messageOrDetails?: unknown,
	details?: unknown,
): CheckOutcome {
	if (typeof messageOrDetails === "string") {
		if (details === undefined) {
			return { status: "failed", details: { message: messageOrDetails } };
		}
		if (details && typeof details === "object" && !Array.isArray(details)) {
			return {
				status: "failed",
				details: { message: messageOrDetails, ...details },
			};
		}
		return {
			status: "failed",
			details: { message: messageOrDetails, details },
		};
	}
	if (messageOrDetails !== undefined) {
		return { status: "failed", details: messageOrDetails };
	}
	return { status: "failed" };
}

/** Mark a check as skipped with a reason and optional details. */
export function skip(reason?: string, details?: unknown): CheckOutcome {
	if (typeof reason === "string") {
		if (details === undefined) {
			return { status: "skipped", details: { reason } };
		}
		if (details && typeof details === "object" && !Array.isArray(details)) {
			return { status: "skipped", details: { reason, ...details } };
		}
		return { status: "skipped", details: { reason, details } };
	}
	if (reason !== undefined) {
		return { status: "skipped", details: reason };
	}
	return { status: "skipped" };
}

export function normalizeCheckOutcome(raw: CheckResult): CheckOutcome {
	if (typeof raw === "boolean") {
		return raw ? { status: "passed" } : { status: "failed" };
	}
	if (
		raw &&
		typeof raw === "object" &&
		"passed" in raw &&
		typeof raw.passed === "boolean"
	) {
		const status = raw.passed ? "passed" : "failed";
		if (raw.details !== undefined) return { status, details: raw.details };
		if (raw.message !== undefined) {
			return { status, details: { message: raw.message } };
		}
		return { status };
	}
	return raw as CheckOutcome;
}

export interface CollectedItem {
	itemKey: string;
	status: "ok" | "error";
	output?: unknown;
	error?: string;
}

export interface CheckContext<TResult = unknown, TInput = unknown> {
	journal: Journal;
	runId: string;
	result: TResult;
	input: TInput;
	items: CollectedItem[];
	embedder?: Embedder;
}

export type CheckFn<TResult = unknown, TInput = unknown> = (
	ctx: CheckContext<TResult, TInput>,
) => Promise<CheckResult> | CheckResult;

export type MetricFn<TResult = unknown, TInput = unknown> = (
	ctx: CheckContext<TResult, TInput>,
) => Promise<unknown> | unknown;

/** Named metric/check for inline definitions: { name, run }.
 * Optional COMPUTATIONAL contract (owner §8.10, P2 gap #5): desc/rule/
 * threshold for checks; kind/unit/polarity/target/primary/headlineKey for
 * metrics — persisted into the definition snapshot at registration so
 * historical hashes render their own check/metric semantics. */
export interface NamedComponent<T> {
	name: string;
	run: T;
	desc?: string;
	formula?: string;
	rule?: string;
	threshold?: string;
	kind?: MetricKind;
	unit?: MetricUnit | (string & {});
	polarity?: MetricPolarity;
	target?: number | MetricTarget;
	primary?: boolean;
	headlineKey?: string;
}

export type BoundCheck<TResult = unknown, TInput = unknown> = CheckFn<
	TResult,
	TInput
> &
	NamedComponent<CheckFn<TResult, TInput>>;

export type BoundMetric<TResult = unknown, TInput = unknown> = MetricFn<
	TResult,
	TInput
> &
	NamedComponent<MetricFn<TResult, TInput>>;

export function componentName(entry: unknown, fallback: string): string {
	if (entry && typeof entry === "object" && "name" in entry) {
		const name = (entry as { name?: unknown }).name;
		if (typeof name === "string" && name.length > 0) return name;
	}
	if (typeof entry === "function" && entry.name) return entry.name;
	return fallback;
}

/**
 * Configurable evaluate-time components (SwiftUI-style overloads):
 * the zero-config call does the common thing; the options object composes
 * the behavior you need — the framework never enumerates your cases.
 * The journal row name is stable regardless of configuration.
 */

function named<Args extends unknown[], Ret>(
	name: string,
	fn: (...args: Args) => Ret,
): (...args: Args) => Ret {
	Object.defineProperty(fn, "name", { value: name, configurable: true });
	return fn;
}

export interface CoverageOptions<TResult = unknown, TInput = unknown> {
	/** Expected keys — dataset ids, an allowed set, anything the probe knows. */
	expect: (ctx: CheckContext<TResult, TInput>) => string[];
	/**
	 * Keys covered by one ok item's output.
	 * Default: the item's own key.
	 */
	cover?: (item: CollectedItem) => string[];
}

export type CoverageCheckFn<TResult = unknown, TInput = unknown> = ((
	ctx: CheckContext<TResult, TInput>,
) => CheckOutcome) & {
	readonly desc: string;
	readonly rule: string;
	readonly threshold: string;
};

/**
 * coverage() — every input item produced an ok result.
 * coverage({ expect, cover }) — keyed coverage: every expected key (allowed
 * set, dataset ids, …) is covered by the outputs; details list what is
 * uncovered.
 */
export function coverage<TResult = unknown, TInput = unknown>(
	options?: CoverageOptions<TResult, TInput>,
): CoverageCheckFn<TResult, TInput> {
	if (!options) {
		const fn = named(
			"coverage",
			({ items }: CheckContext<TResult, TInput>): CheckOutcome => {
				const total = items.length;
				// Zero items is never a pass: an empty selection must be loud
				// (the "500->20 went unnoticed" lesson, probe-quality-metrics §8).
				if (total === 0) {
					return {
						status: "failed",
						details: { total, reason: "no items collected" },
					};
				}
				const failedItems = items.filter((item) => item.status !== "ok");
				return {
					status: failedItems.length === 0 ? "passed" : "failed",
					details: {
						total,
						succeeded: total - failedItems.length,
						failed: failedItems.length,
						// Record every failed item with its error details in full;
						// top-N truncation happens strictly in the UI layer.
						failedItems: failedItems.map((item) => ({
							itemKey: item.itemKey,
							error: item.error,
						})),
					},
				};
			},
		);
		return markAutoDerived(
			Object.assign(fn, {
				desc: "All batch items completed without error",
				rule: "succeededItems == totalItems",
				threshold: "0 failed items",
			}),
			["desc", "rule", "threshold"],
		);
	}
	const expectExpr = formatCallbackExpr(
		options.expect as (...args: never[]) => unknown,
	);
	const coverExpr = options.cover
		? formatCallbackExpr(options.cover as (...args: never[]) => unknown)
		: "item.itemKey";
	const fn = named(
		"coverage",
		(ctx: CheckContext<TResult, TInput>): CheckOutcome => {
			const coverOf =
				options.cover ?? ((item: CollectedItem) => [item.itemKey]);
			const expected = options.expect(ctx);
			const covered = new Set(
				ctx.items
					.filter((item) => item.status === "ok")
					.flatMap((item) => coverOf(item)),
			);
			const uncovered = expected.filter((key) => !covered.has(key));
			return {
				status: uncovered.length === 0 ? "passed" : "failed",
				details: {
					expected: expected.length,
					covered: covered.size,
					uncovered,
				},
			};
		},
	);
	return markAutoDerived(
		Object.assign(fn, {
			desc: "All expected keys are covered by completed batch items",
			rule: `every key in ${expectExpr} covered by ${coverExpr}`,
			threshold: "0 uncovered keys",
		}),
		["desc", "rule", "threshold"],
	);
}

export interface ResultsCarryInputIdOptions {
	/** Required field on each ok output. Default: "id". */
	field?: string;
}

export function resultsCarryInputId(
	options?: ResultsCarryInputIdOptions,
): (ctx: CheckContext) => CheckOutcome {
	const field = options?.field ?? "id";
	return named(
		"resultsCarryInputId",
		({ items }: CheckContext): CheckOutcome => {
			const missing = items.filter(
				(item) =>
					item.status === "ok" &&
					(!item.output ||
						typeof item.output !== "object" ||
						!(field in item.output)),
			);
			return {
				status: missing.length === 0 ? "passed" : "failed",
				details: { field, missing: missing.map((item) => item.itemKey) },
			};
		},
	);
}

export type ErrorRateMetricFn = MetricFn & {
	readonly kind: "ratio";
	readonly unit: "ratio";
	readonly polarity: "lower";
	readonly target: { readonly max: 0 };
	readonly desc: string;
	readonly formula: string;
};

export function errorRate(): ErrorRateMetricFn {
	const fn = named("errorRate", ({ items }: CheckContext): unknown => {
		const total = items.length;
		const failed = items.filter((item) => item.status !== "ok").length;
		return { value: total === 0 ? 0 : failed / total, total, failed };
	});
	return markAutoDerived(
		Object.assign(fn, {
			kind: "ratio" as const,
			unit: "ratio" as const,
			polarity: "lower" as const,
			target: { max: 0 } as const,
			desc: "Failed batch items over total evaluated batch items",
			formula: "failedItems / totalItems",
		}),
		["kind", "unit", "polarity", "target", "desc", "formula"],
	);
}

export interface ExactCoverCheckOptions<TResult = unknown, TInput = unknown> {
	name: string;
	universe: (ctx: CheckContext<TResult, TInput>) => readonly string[];
	refs: (ctx: CheckContext<TResult, TInput>) => readonly string[];
	desc?: string;
	rule?: string;
	threshold?: string;
}

/** Named evaluate check verifying that `refs(ctx)` covers `universe(ctx)` exactly. */
export function exactCoverCheck<TResult = unknown, TInput = unknown>(
	options: ExactCoverCheckOptions<TResult, TInput>,
): NamedComponent<CheckFn<TResult, TInput>> {
	const inner = setCover<TResult, TInput, string>({
		name: options.name,
		desc: options.desc,
		rule: options.rule,
		threshold: options.threshold,
		mode: "bijection",
		observed: options.refs,
		expected: options.universe,
	});
	const autoKeys: string[] = [];
	if (options.desc === undefined) autoKeys.push("desc");
	if (options.rule === undefined) autoKeys.push("rule");
	if (options.threshold === undefined) autoKeys.push("threshold");
	return markAutoDerived(
		{
			name: options.name,
			desc: options.desc ?? inner.desc,
			rule: options.rule ?? inner.rule,
			threshold: options.threshold ?? inner.threshold,
			run: async (ctx) => {
				const outcome = (await inner.run(ctx)) as CheckOutcome;
				const raw = (outcome.details ?? {}) as {
					ok?: boolean;
					universe?: number;
					selected?: number;
					missing?: string[];
					unknown?: string[];
					duplicates?: string[];
				};
				return {
					status: outcome.status,
					details: {
						unknown: raw.unknown ?? [],
						duplicates: raw.duplicates ?? [],
						missing: raw.missing ?? [],
						selected: raw.selected ?? 0,
						universe: raw.universe ?? 0,
						ok: raw.ok ?? outcome.status === "passed",
					},
				};
			},
		},
		autoKeys,
	);
}

/** The declarative evaluate configuration — carried on the returned function
 * as `components` so registration can snapshot the check/metric contract
 * without executing evaluate (P2 gap #5). */
export interface EvaluateComponents<TResult = unknown, TInput = unknown> {
	checks?: Array<
		CheckFn<TResult, TInput> | NamedComponent<CheckFn<TResult, TInput>>
	>;
	metrics?: Array<
		MetricFn<TResult, TInput> | NamedComponent<MetricFn<TResult, TInput>>
	>;
	artifacts?: Array<{
		name: string;
		pick: (items: CollectedItem[], result: TResult, input: TInput) => unknown;
	}>;
}

/**
 * Shared evaluate factory (the builder delegates here too): returns the
 * ProbeDefinition.evaluate implementation — collect batch items from the
 * workflow result, run checks/metrics/artifacts into the journal.
 * Point-free: `evaluate: evaluateProbe({ checks, metrics, artifacts })`.
 */
export function evaluateProbe<TResult = unknown, TInput = unknown>(
	config: EvaluateComponents<TResult, TInput>,
) {
	const evaluate = async (ctx: ProbeEvaluateContext): Promise<void> => {
		const items = collectItems(ctx.result);
		const maybeEmbedder = (ctx as { embedder?: Embedder }).embedder;
		const checkCtx: CheckContext<TResult, TInput> = {
			...ctx,
			result: ctx.result as TResult,
			input: ctx.input as TInput,
			items,
			...(maybeEmbedder ? { embedder: maybeEmbedder } : {}),
		};
		for (const [index, entry] of (config.checks ?? []).entries()) {
			const check = typeof entry === "function" ? entry : entry.run;
			const outcome = normalizeCheckOutcome(await check(checkCtx));
			await ctx.journal.addCheck(
				ctx.runId,
				componentName(entry, `custom-check-${index + 1}`),
				outcome.status,
				outcome.details,
			);
		}
		for (const [index, entry] of (config.metrics ?? []).entries()) {
			const metric = typeof entry === "function" ? entry : entry.run;
			await ctx.journal.setMetric(
				ctx.runId,
				componentName(entry, `custom-metric-${index + 1}`),
				await metric(checkCtx),
			);
		}
		for (const artifact of config.artifacts ?? []) {
			await ctx.journal.addArtifact(
				ctx.runId,
				artifact.name,
				artifact.pick(items, ctx.result as TResult, ctx.input as TInput),
			);
		}
	};
	// Contract metadata rides the function (same mechanic as named() setting
	// fn.name): prepareProbeWorkflow snapshots it into definitions.content_json.
	return Object.assign(evaluate, {
		components: config as unknown as EvaluateComponents,
	});
}

/**
 * Finds the batch-collected array in the workflow result: prefers the array
 * whose elements are CollectItemResult-shaped, regardless of key order.
 */
function collectItems(result: unknown): CollectedItem[] {
	const isCollected = (value: unknown): value is CollectedItem[] =>
		Array.isArray(value) &&
		value.every(
			(item) => item && typeof item === "object" && "itemKey" in item,
		);
	if (isCollected(result)) return result;
	if (result && typeof result === "object") {
		for (const value of Object.values(result)) {
			if (isCollected(value)) return value;
		}
	}
	return [];
}

/**
 * No LLM attempt ended unrecovered (status "error" after retries). Opt-in:
 * declare it explicitly when partial results are NOT acceptable — with
 * collect-containment an item error is a valid outcome, so the runner does
 * not force this gate (review decision 2026-11-18).
 */
export function noFailedAttempts(): ((
	ctx: CheckContext,
) => Promise<CheckOutcome>) & {
	readonly desc: string;
	readonly rule: string;
	readonly threshold: string;
} {
	const inner = attemptInvariant({
		name: "noFailedAttempts",
		maxFailed: 0,
	});
	const fn = named(
		"noFailedAttempts",
		async (ctx: CheckContext): Promise<CheckOutcome> => {
			const outcome = (await inner.run(ctx)) as CheckOutcome;
			const failed =
				(outcome.details as { failedAttempts?: number } | undefined)
					?.failedAttempts ?? 0;
			return {
				status: outcome.status,
				details: { failedAttempts: failed },
			};
		},
	);
	return markAutoDerived(
		Object.assign(fn, {
			desc: "No unrecovered failed LLM attempts",
			rule: inner.rule ?? "failedAttempts <= 0 && runawayAttempts <= inf",
			threshold: inner.threshold ?? "0 violations",
		}),
		["desc", "rule", "threshold"],
	);
}

export { formatCallbackExpr } from "./expr-format";

export {
	attemptInvariant,
	cardinality,
	check,
	computeQuoteGrounding,
	createBoundCheck,
	everyItem,
	foreignKey,
	functionalDependency,
	groundedQuote,
	implication,
	setCover,
	uniqueBy,
	type AttemptInvariantOptions,
	type BoundCheckNamespace,
	type CardinalityCheckOptions,
	type CheckContractMeta,
	type CheckNullishPolicy,
	type EmptyCollectionPolicy,
	type EveryItemCheckOptions,
	type ForeignKeyCheckOptions,
	type FunctionalDependencyCheckOptions,
	type GroundedQuoteCheckOptions,
	type ImplicationCheckOptions,
	type ItemPredicateResult,
	type QuoteGroundingResult,
	type SetCoverCheckOptions,
	type UniqueByCheckOptions,
} from "./checks";
export {
	categoryEntropy,
	createBoundMetric,
	degeneration,
	distribution,
	fieldEcho,
	fillRate,
	funnel,
	metric,
	quoteGrounding,
	ratio,
	redundancy,
	retryRate,
	scalar,
	summaryStats,
	verbosity,
	violationRate,
	type BoundMetricNamespace,
	type CategoryEntropyMetricOptions,
	type DegenerationMetricOptions,
	type DistributionMetricOptions,
	type FieldEchoMetricOptions,
	type FillRateMetricOptions,
	type FunnelMetricOptions,
	type FunnelStageSpec,
	type MetricContractMeta,
	type QuoteGroundingMetricOptions,
	type RatioDirectMetricOptions,
	type RatioMetricOptions,
	type RatioOverMetricOptions,
	type RedundancyMetricOptions,
	type RetryRateMetricOptions,
	type ScalarItemsMetricOptions,
	type ScalarMetricOptions,
	type ScalarReduceMode,
	type ScalarValueMetricOptions,
	type SummaryStatsItemsMetricOptions,
	type SummaryStatsMetricOptions,
	type SummaryStatsValuesMetricOptions,
	type VerbosityMeasure,
	type VerbosityMetricOptions,
	type ViolationRateCheckInput,
	type ViolationRateMetricOptions,
} from "./metrics";
