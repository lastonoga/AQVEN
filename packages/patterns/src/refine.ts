import { z } from "zod";

/**
 * Schema-first invariants: factories return zod check objects (z.check is
 * the official zod v4 extension point) — used directly on schemas:
 *
 *   z.object({...}).strict()
 *     .check(uniqueBy((m) => m.items.map((i) => i.id)))
 *     .check(exactlyCovers((o) => o.decisions.map((d) => d.id), () => ids))
 *
 * The same check objects run cross-document via verify() (verify.ts adapts
 * them to Violation reports). One implementation, two surfaces.
 */

type ZodCheck<T = unknown> = ReturnType<typeof z.check> & {
	_zod: {
		check: (payload: { value: T; issues: unknown[] }, ctx?: unknown) => void;
	};
};

/** Every selected value occurs at most once. */
export function uniqueBy<T>(select: (data: T) => string[]): ZodCheck<T> {
	return z.check((payload) => {
		const data = payload.value as T;
		const seen = new Set<string>();
		for (const value of select(data)) {
			if (seen.has(value)) {
				payload.issues.push({
					code: "custom",
					message: `duplicate value: ${value}`,
					input: data,
				});
			}
			seen.add(value);
		}
	}) as ZodCheck<T>;
}

/** Every selected reference points into the universe set. */
export function refsWithin<T>(
	refs: (data: T) => string[],
	universe: (data: T) => string[],
): ZodCheck<T> {
	return z.check((payload) => {
		const data = payload.value as T;
		const allowed = new Set(universe(data));
		for (const ref of refs(data)) {
			if (!allowed.has(ref)) {
				payload.issues.push({
					code: "custom",
					message: `unknown reference: ${ref}`,
					input: data,
				});
			}
		}
	}) as ZodCheck<T>;
}

/** No blank strings in the selected fields. */
export function nonBlank<T>(
	select: (data: T) => Array<{ path: (string | number)[]; value: string }>,
): ZodCheck<T> {
	return z.check((payload) => {
		const data = payload.value as T;
		for (const entry of select(data)) {
			if (entry.value.trim().length === 0) {
				payload.issues.push({
					code: "custom",
					path: entry.path,
					message: "must not be blank",
					input: data,
				});
			}
		}
	}) as ZodCheck<T>;
}

/**
 * The selected refs must equal the universe as a SET: no duplicates, no
 * unknown refs, no missing universe members (subset + unique + complete).
 * Typical use: one decision per input id.
 */
export function exactlyCovers<T>(
	refs: (data: T) => string[],
	universe: (data: T) => string[],
): ZodCheck<T> {
	return z.check((payload) => {
		const data = payload.value as T;
		const selected = refs(data);
		const allowed = new Set(universe(data));
		const seen = new Set<string>();
		for (const ref of selected) {
			if (!allowed.has(ref)) {
				payload.issues.push({
					code: "custom",
					message: `unknown reference: ${ref}`,
					input: data,
				});
			}
			if (seen.has(ref)) {
				payload.issues.push({
					code: "custom",
					message: `duplicate reference: ${ref}`,
					input: data,
				});
			}
			seen.add(ref);
		}
		for (const expected of allowed) {
			if (!seen.has(expected)) {
				payload.issues.push({
					code: "custom",
					message: `missing decision for: ${expected}`,
					input: data,
				});
			}
		}
	}) as ZodCheck<T>;
}

export type { ZodCheck };
