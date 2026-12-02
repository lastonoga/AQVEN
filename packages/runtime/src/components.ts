import type { Journal } from "@aqven/journal";
import { exactCover } from "@aqven/patterns";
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

function normalizeCheckOutcome(raw: CheckResult): CheckOutcome {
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

export interface CheckContext<TResult = unknown> {
	journal: Journal;
	runId: string;
	result: TResult;
	items: CollectedItem[];
}

export type CheckFn<TResult = unknown> = (
	ctx: CheckContext<TResult>,
) => Promise<CheckResult> | CheckResult;

export type MetricFn<TResult = unknown> = (
	ctx: CheckContext<TResult>,
) => Promise<unknown> | unknown;

/** Named metric/check for inline definitions: { name, run }.
 * Optional COMPUTATIONAL contract (owner §8.10, P2 gap #5): desc/rule/
 * threshold for checks, primary for metrics — persisted into the definition
 * snapshot at registration so historical hashes render their own checks
 * info. NOT display metadata (no label/unit/order — data-first). */
export interface NamedComponent<T> {
	name: string;
	run: T;
	desc?: string;
	rule?: string;
	threshold?: string;
	primary?: boolean;
}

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
	Object.defineProperty(fn, "name", { value: name });
	return fn;
}

export interface CoverageOptions {
	/** Expected keys — dataset ids, an allowed set, anything the probe knows. */
	expect: (ctx: CheckContext) => string[];
	/**
	 * Keys covered by one ok item's output.
	 * Default: the item's own key.
	 */
	cover?: (item: CollectedItem) => string[];
}

/**
 * coverage() — every input item produced an ok result.
 * coverage({ expect, cover }) — keyed coverage: every expected key (allowed
 * set, dataset ids, …) is covered by the outputs; details list what is
 * uncovered.
 */
export function coverage(
	options?: CoverageOptions,
): (ctx: CheckContext) => CheckOutcome {
	if (!options) {
		return named("coverage", ({ items }: CheckContext): CheckOutcome => {
			const total = items.length;
			// Zero items is never a pass: an empty selection must be loud
			// (the «500→20 went unnoticed» lesson, probe-quality-metrics §8).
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
					// КТО именно упал и почему — метрика без физической ошибки
					// заставляет искать по шагам (инцидент 2026-11-20, UI).
					// Полный список — check details хранятся как есть; top-N
					// делает только UI (owner rule 2026-11-23).
					failedItems: failedItems.map((item) => ({
						itemKey: item.itemKey,
						error: item.error,
					})),
				},
			};
		});
	}
	return named("coverage", (ctx: CheckContext): CheckOutcome => {
		const coverOf = options.cover ?? ((item: CollectedItem) => [item.itemKey]);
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
	});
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

export function errorRate(): MetricFn {
	return named("errorRate", ({ items }: CheckContext): unknown => {
		const total = items.length;
		const failed = items.filter((item) => item.status !== "ok").length;
		return { value: total === 0 ? 0 : failed / total, total, failed };
	});
}

export interface ExactCoverCheckOptions<TResult = unknown> {
	name: string;
	universe: (ctx: CheckContext<TResult>) => string[];
	refs: (ctx: CheckContext<TResult>) => string[];
	desc?: string;
	rule?: string;
	threshold?: string;
}

/** Named evaluate check verifying that `refs(ctx)` covers `universe(ctx)` exactly. */
export function exactCoverCheck<TResult = unknown>(
	options: ExactCoverCheckOptions<TResult>,
): NamedComponent<CheckFn<TResult>> {
	return {
		name: options.name,
		...(options.desc !== undefined ? { desc: options.desc } : {}),
		...(options.rule !== undefined ? { rule: options.rule } : {}),
		...(options.threshold !== undefined
			? { threshold: options.threshold }
			: {}),
		run: (ctx) =>
			exactCover<CheckContext<TResult>>({
				universe: options.universe,
				refs: options.refs,
			})
				.asCheck({
					name: options.name,
					data: (checkCtx) => checkCtx as CheckContext<TResult>,
				})
				.run(ctx),
	};
}

/** The declarative evaluate configuration — carried on the returned function
 * as `components` so registration can snapshot the check/metric contract
 * without executing evaluate (P2 gap #5). */
export interface EvaluateComponents<TResult = unknown> {
	checks?: Array<CheckFn<TResult> | NamedComponent<CheckFn<TResult>>>;
	metrics?: Array<MetricFn<TResult> | NamedComponent<MetricFn<TResult>>>;
	artifacts?: Array<{
		name: string;
		pick: (items: CollectedItem[], result: TResult) => unknown;
	}>;
}

/**
 * Shared evaluate factory (the builder delegates here too): returns the
 * ProbeDefinition.evaluate implementation — collect batch items from the
 * workflow result, run checks/metrics/artifacts into the journal.
 * Point-free: `evaluate: evaluateProbe({ checks, metrics, artifacts })`.
 */
export function evaluateProbe<TResult = unknown>(
	config: EvaluateComponents<TResult>,
) {
	const evaluate = async (ctx: ProbeEvaluateContext): Promise<void> => {
		const items = collectItems(ctx.result);
		const checkCtx = {
			...ctx,
			result: ctx.result as TResult,
			items,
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
				artifact.pick(items, ctx.result as TResult),
			);
		}
	};
	// Contract metadata rides the function (same mechanic as named() setting
	// fn.name): prepareProbeWorkflow snapshots it into definitions.content_json.
	return Object.assign(evaluate, { components: config as EvaluateComponents });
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
export function noFailedAttempts(): (
	ctx: CheckContext,
) => Promise<CheckOutcome> {
	return named(
		"noFailedAttempts",
		async ({ journal, runId }: CheckContext): Promise<CheckOutcome> => {
			const failed = await journal.countAttempts(runId, "error");
			return {
				status: failed === 0 ? "passed" : "failed",
				details: { failedAttempts: failed },
			};
		},
	);
}
