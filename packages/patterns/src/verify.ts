import type { z } from "zod";
import { PatternContractError } from "./errors";
import type { ZodCheck } from "./refine";
import { exactlyCovers, nonBlank, refsWithin, uniqueBy } from "./refine";

/**
 * verify — declarative invariant checks over any loaded data (datasets,
 * artifacts, inputs). Niche-agnostic: probes declare invariants, the runner
 * collects ALL violations into one actionable error — fixing dataset issues
 * never goes one-error-at-a-time.
 *
 * One implementation (refine.ts z.check factories), two surfaces:
 * schema.check(...) intra-document, verify(...) cross-document.
 */

export interface Violation {
	check: string;
	detail: string;
}

export interface Invariant<T> {
	name: string;
	check: (data: T) => Violation[] | Promise<Violation[]>;
}

export class ViolationsError extends PatternContractError {
	readonly violations: Violation[];
	constructor(violations: Violation[]) {
		super(
			`Invariant violations:\n${violations
				.map((v) => `  [${v.check}] ${v.detail}`)
				.join("\n")}`,
		);
		this.name = "ViolationsError";
		this.violations = violations;
	}
}

export async function verify<T>(
	data: T,
	invariants: Invariant<T>[],
): Promise<T> {
	const violations: Violation[] = [];
	for (const invariant of invariants) {
		for (const violation of await invariant.check(data)) {
			violations.push({ check: invariant.name, detail: violation.detail });
		}
	}
	if (violations.length > 0) throw new ViolationsError(violations);
	return data;
}

/**
 * Schema-first validation: parse with a zod schema and report ALL issues
 * (zod collects every check violation in one pass) as one actionable error.
 */
export function parseStrict<T>(schema: z.ZodType<T>, data: unknown): T {
	const result = schema.safeParse(data);
	if (result.success) return result.data;
	throw new ViolationsError(
		result.error.issues.map((issue) => ({
			check: "schema",
			detail: `${issue.path.join(".") || "(root)"}: ${issue.message}`,
		})),
	);
}

/** Run a schema check (z.check object) against data, collecting violations. */
export function invariantFromCheck<T>(
	name: string,
	check: ZodCheck<T>,
): Invariant<T> {
	return {
		name,
		check: (data) => {
			const issues: { message?: unknown }[] = [];
			check._zod.check({ value: data, issues });
			return issues.map((issue) => ({
				check: name,
				detail:
					typeof issue.message === "string"
						? issue.message
						: JSON.stringify(issue),
			}));
		},
	};
}

/** Every value occurs at most once. */
export function uniqueValues<T>(
	name: string,
	select: (data: T) => string[],
): Invariant<T> {
	return invariantFromCheck(name, uniqueBy(select));
}

/** Every reference points into the universe set. */
export function referencesWithin<T>(
	name: string,
	refs: (data: T) => string[],
	universe: (data: T) => string[],
): Invariant<T> {
	return invariantFromCheck(name, refsWithin(refs, universe));
}

/** No empty/blank strings in the selected fields. */
export function nonBlankFields<T>(
	name: string,
	select: (data: T) => Array<{ label: string; value: string }>,
): Invariant<T> {
	return invariantFromCheck(
		name,
		nonBlank((data) =>
			select(data).map((entry) => ({
				path: [entry.label],
				value: entry.value,
			})),
		),
	);
}

/** exactlyCovers as a named cross-document invariant. */
export function coverageExactly<T>(
	name: string,
	refs: (data: T) => string[],
	universe: (data: T) => string[],
): Invariant<T> {
	return invariantFromCheck(name, exactlyCovers(refs, universe));
}
