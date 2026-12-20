import { PolicyConfigError } from "./aqven-error";

export type ConcurrencyPolicy =
	| "max"
	| "safe"
	| "sequential"
	| `manual:${number}`;
export type RetryPolicyName = "standard" | "aggressive" | "none";

export interface ResolvedPolicy {
	concurrency: ConcurrencyPolicy;
	concurrencyLimit: number;
	retry: RetryPolicyName;
	maxRetries: number;
}

/**
 * Protective ceiling for "max": unbounded fan-out on hundreds of items just
 * turns into provider 429s and retry storms. Tunable per run via manual:N.
 */
export const MAX_CONCURRENCY_CEILING = 64;
export const SAFE_CONCURRENCY = 8;

export function resolveConcurrencyLimit(policy: ConcurrencyPolicy): number {
	if (policy === "max") return MAX_CONCURRENCY_CEILING;
	if (policy === "safe") return SAFE_CONCURRENCY;
	if (policy === "sequential") return 1;
	const match = /^manual:(\d+)$/.exec(policy);
	if (!match)
		throw new PolicyConfigError(`Unknown concurrency policy: ${policy}`);
	const limit = Number(match[1]);
	if (!Number.isInteger(limit) || limit < 1) {
		throw new PolicyConfigError(`Invalid manual concurrency: ${policy}`);
	}
	return limit;
}

export function resolveMaxRetries(retry: RetryPolicyName): number {
	switch (retry) {
		case "standard":
			return 3;
		case "aggressive":
			return 6;
		case "none":
			return 0;
	}
}

export interface PolicyOverrides {
	concurrency?: ConcurrencyPolicy;
	retry?: RetryPolicyName;
}

/**
 * Priority: CLI > probe default > global default (max concurrency,
 * standard retry — both are standing user requirements, not options).
 */
export function resolvePolicy(overrides: {
	probe?: PolicyOverrides;
	cli?: PolicyOverrides;
}): ResolvedPolicy {
	const concurrency =
		overrides.cli?.concurrency ?? overrides.probe?.concurrency ?? "max";
	const retry = overrides.cli?.retry ?? overrides.probe?.retry ?? "standard";
	return {
		concurrency,
		concurrencyLimit: resolveConcurrencyLimit(concurrency),
		retry,
		maxRetries: resolveMaxRetries(retry),
	};
}
