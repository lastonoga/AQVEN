import type { AllowedEnumMap } from "./inference";
import { type ZodCheck, exactlyCovers } from "./refine";

/**
 * Resolve-time validators: checks that need call-time data (allowed-set
 * values) and attach to the resolved output schema. Two inputs shape them:
 * - refs: what the output actually returned (selector over parsed output);
 * - universe: the required set — named allowed set resolved per call.
 */

export interface ResolveContext {
	/** Values of a named allowed set resolved for this call. */
	valuesOf: (name: string) => string[];
	allowed: AllowedEnumMap;
	/** The inference input (for input-dependent checks). */
	input: unknown;
}

export type ResolveValidator<O> = (ctx: ResolveContext) => ZodCheck<O>;

/** refs must equal the named allowed set as a SET (unique + complete). */
export function exactCoverage<O>(
	universe: string,
	refs: (output: O) => string[],
): ResolveValidator<O> {
	const validator: ResolveValidator<O> = (ctx) =>
		exactlyCovers(refs, () => ctx.valuesOf(universe));
	// Introspection: expose validator metadata explicitly to the UI and journal.
	(validator as { meta?: unknown }).meta = {
		kind: "exactCoverage",
		universe,
	};
	return validator;
}
