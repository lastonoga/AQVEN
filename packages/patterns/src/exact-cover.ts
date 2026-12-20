import { z } from "zod";
import { PatternConfigError, PatternContractError } from "./errors";
import type { ZodCheck } from "./refine";

/**
 * exactCover — the partition invariant declared ONCE, materialized to every
 * surface: "the selected refs cover the universe exactly — no unknown ref,
 * no duplicate, no missing member" (one decision per input id).
 *
 * Without this, every probe hand-writes the same countBy/missing/duplicate
 * logic per surface: a zod superRefine in the schema, a throw in apply, an
 * evaluate check — three copies to keep in sync on every rule change.
 *
 *   const cover = exactCover({
 *     refs: (out) => out.decisions.map((d) => d.itemId),
 *     universe: (out) => out.inputIds,
 *   });
 *   schema.check(cover.asZodCheck());        // parse surface
 *   cover.assert(output);                    // apply/loader surface (throws)
 *   evaluateProbe({ checks: [cover.asCheck({ name: "cover", data: (ctx) => ctx.result })] });
 *   const ratio = cover.report(output);      // metrics/ratio fields
 */

export interface ExactCoverReport {
	/** refs pointing outside the universe */
	unknown: string[];
	/** refs occurring more than once */
	duplicates: string[];
	/** universe members with no ref */
	missing: string[];
	selected: number;
	universe: number;
	ok: boolean;
}

/** Minimal evaluate-check context (structurally compatible with the
 * runtime's CheckContext — patterns must not import the runtime). */
export interface CoverCheckContext {
	result: unknown;
	items: unknown[];
}

export interface ExactCover<T> {
	report(data: T): ExactCoverReport;
	/** zod surface: schema.check(cover.asZodCheck()) */
	asZodCheck(): ZodCheck<T>;
	/** throw surface for apply/loaders: returns the report when ok. */
	assert(data: T): ExactCoverReport;
	/** evaluate surface: a named check for evaluateProbe({ checks: [...] }). */
	asCheck(config: {
		name: string;
		data: (ctx: CoverCheckContext) => T;
	}): {
		name: string;
		run: (ctx: CoverCheckContext) => {
			status: "passed" | "failed";
			details: ExactCoverReport;
		};
	};
}

function computeReport<T>(
	config: {
		refs: (data: T) => readonly string[];
		universe: (data: T) => readonly string[];
	},
	data: T,
): ExactCoverReport {
	const selected = config.refs(data);
	const allowed = new Set(config.universe(data));
	const seen = new Set<string>();
	const unknown: string[] = [];
	const duplicates: string[] = [];
	for (const ref of selected) {
		if (!allowed.has(ref)) unknown.push(ref);
		if (seen.has(ref)) duplicates.push(ref);
		seen.add(ref);
	}
	const missing = [...allowed].filter((member) => !seen.has(member));
	return {
		unknown,
		duplicates,
		missing,
		selected: selected.length,
		universe: allowed.size,
		ok: unknown.length === 0 && duplicates.length === 0 && missing.length === 0,
	};
}

function reportMessage(report: ExactCoverReport): string {
	const parts: string[] = [];
	if (report.unknown.length > 0)
		parts.push(`unknown: ${report.unknown.join(", ")}`);
	if (report.duplicates.length > 0)
		parts.push(`duplicates: ${report.duplicates.join(", ")}`);
	if (report.missing.length > 0)
		parts.push(`missing: ${report.missing.join(", ")}`);
	return parts.join("; ");
}

export function exactCover<T>(config: {
	refs: (data: T) => readonly string[];
	universe: (data: T) => readonly string[];
}): ExactCover<T> {
	return {
		report: (data) => computeReport(config, data),

		asZodCheck(): ZodCheck<T> {
			return z.check((payload) => {
				const data = payload.value as T;
				const report = computeReport(config, data);
				for (const ref of report.unknown) {
					payload.issues.push({
						code: "custom",
						message: `unknown reference: ${ref}`,
						input: data,
					});
				}
				for (const ref of report.duplicates) {
					payload.issues.push({
						code: "custom",
						message: `duplicate reference: ${ref}`,
						input: data,
					});
				}
				for (const member of report.missing) {
					payload.issues.push({
						code: "custom",
						message: `missing decision for: ${member}`,
						input: data,
					});
				}
			}) as ZodCheck<T>;
		},

		assert(data) {
			const report = computeReport(config, data);
			if (!report.ok) {
				throw new PatternContractError(
					`partition violated — ${reportMessage(report)}`,
				);
			}
			return report;
		},

		asCheck({ name, data }) {
			return {
				name,
				run: (ctx) => {
					const report = computeReport(config, data(ctx));
					return {
						status: report.ok ? ("passed" as const) : ("failed" as const),
						details: report,
					};
				},
			};
		},
	};
}

export interface ExactCoverIssue {
	code: "exact_cover";
	path?: (string | number)[];
	message: string;
}

export interface ExactCoverCheckResult {
	id?: string;
	pass: boolean;
	ok: boolean;
	report: ExactCoverReport;
	issues: ExactCoverIssue[];
}

export interface ExactCoverCheckValuesSpec {
	id?: string;
	refs: readonly string[];
	universe: readonly string[];
	path?: (string | number)[];
}

export interface ExactCoverCheckSelectorSpec<T = unknown> {
	id?: string;
	refs: (data: T) => readonly string[];
	universe: (data: T) => readonly string[];
	path?: (string | number)[];
}

export interface ExactCoverNamedCheckSpec<T = unknown>
	extends ExactCoverCheckSelectorSpec<T> {
	name: string;
}

function issuesFromReport(
	report: ExactCoverReport,
	path?: (string | number)[],
): ExactCoverIssue[] {
	const issues: ExactCoverIssue[] = [];
	const push = (message: string): void => {
		issues.push({
			code: "exact_cover",
			...(path !== undefined ? { path } : {}),
			message,
		});
	};
	for (const ref of report.unknown) push(`unknown reference: ${ref}`);
	for (const ref of report.duplicates) push(`duplicate reference: ${ref}`);
	for (const member of report.missing) push(`missing decision for: ${member}`);
	return issues;
}

function buildCheckResult(
	report: ExactCoverReport,
	id: string | undefined,
	path: (string | number)[] | undefined,
): ExactCoverCheckResult {
	return {
		...(id !== undefined ? { id } : {}),
		pass: report.ok,
		ok: report.ok,
		report,
		issues: issuesFromReport(report, path),
	};
}

/** Exact-cover helper returning `{ id?, pass, ok, report, issues }` for
 * `validate` callbacks, `(data) => ExactCoverCheckResult` for selector specs,
 * or `{ name, run }` when `name` is supplied. */
export function exactCoverCheck(
	spec: ExactCoverCheckValuesSpec,
): ExactCoverCheckResult;
export function exactCoverCheck<T>(spec: ExactCoverNamedCheckSpec<T>): {
	id?: string;
	name: string;
	run: (data: T) => {
		status: "passed" | "failed";
		pass: boolean;
		details: ExactCoverReport;
		issues: ExactCoverIssue[];
	};
};
export function exactCoverCheck<T>(
	spec: ExactCoverCheckSelectorSpec<T>,
): (data: T) => ExactCoverCheckResult;
export function exactCoverCheck<T>(
	spec:
		| ExactCoverCheckValuesSpec
		| ExactCoverCheckSelectorSpec<T>
		| ExactCoverNamedCheckSpec<T>,
):
	| ExactCoverCheckResult
	| ((data: T) => ExactCoverCheckResult)
	| {
			id?: string;
			name: string;
			run: (data: T) => {
				status: "passed" | "failed";
				pass: boolean;
				details: ExactCoverReport;
				issues: ExactCoverIssue[];
			};
	  } {
	if (Array.isArray(spec.refs) && Array.isArray(spec.universe)) {
		const report = computeReport(
			{
				refs: () => spec.refs as readonly string[],
				universe: () => spec.universe as readonly string[],
			},
			undefined,
		);
		return buildCheckResult(report, spec.id, spec.path);
	}
	if (typeof spec.refs !== "function" || typeof spec.universe !== "function") {
		throw new PatternConfigError(
			"exactCoverCheck requires refs and universe as arrays or functions",
		);
	}
	const selectorSpec = spec as ExactCoverCheckSelectorSpec<T>;
	if ("name" in spec && typeof spec.name === "string") {
		const namedSpec = spec as ExactCoverNamedCheckSpec<T>;
		return {
			...(namedSpec.id !== undefined ? { id: namedSpec.id } : {}),
			name: namedSpec.name,
			run: (data: T) => {
				const report = computeReport(selectorSpec, data);
				return {
					status: report.ok ? ("passed" as const) : ("failed" as const),
					pass: report.ok,
					details: report,
					issues: issuesFromReport(report, namedSpec.path),
				};
			},
		};
	}
	return (data: T) => {
		const report = computeReport(selectorSpec, data);
		return buildCheckResult(report, selectorSpec.id, selectorSpec.path);
	};
}
