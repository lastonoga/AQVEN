/**
 * Route key formatting and cascading concurrency/rate-limit resolution:
 * `provider+model -> provider (or vendor prefix) -> defaultLimit -> fallback`.
 */
import type {
	LlmQueueOptions,
	RouteLimit,
	RouteStrategy,
} from "../ports/llm-port";

export type { LlmQueueOptions, RouteLimit, RouteStrategy };

export interface ResolvedRouteLimit {
	strategy: RouteStrategy;
	capacity: number;
	initialCapacity: number;
	maxCapacity: number;
	ratePerMinute?: number;
	maxQuotaWaitMs: number;
	increaseEvery: number;
}

export const DEFAULT_MAX_QUOTA_WAIT_MS = 30 * 60_000;
export const DEFAULT_INCREASE_EVERY = 8;

export function clampPositiveInt(
	value: number | undefined,
	fallback: number,
): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
		return fallback;
	}
	return Math.max(1, Math.floor(value));
}

export function routeKeyOf(input: {
	provider?: string;
	model?: string;
}): string {
	return `${input.provider ?? "default"}|${input.model ?? "unknown"}`;
}

function inferLayerStrategy(
	rule: RouteLimit | undefined,
): RouteStrategy | undefined {
	if (!rule) return undefined;
	if (rule.strategy !== undefined) return rule.strategy;
	if (rule.capacity !== undefined && rule.maxCapacity === undefined) {
		return "fixed";
	}
	if (rule.initialCapacity !== undefined || rule.maxCapacity !== undefined) {
		return "auto";
	}
	return undefined;
}

function hasCapacityOverride(rule: RouteLimit | undefined): boolean {
	return (
		rule !== undefined &&
		(rule.capacity !== undefined ||
			rule.initialCapacity !== undefined ||
			rule.maxCapacity !== undefined)
	);
}

/**
 * Cascading specificity order: `provider+model -> provider -> defaultLimit -> fallback`.
 * Child rules override strategy and capacity bounds when specified while inheriting
 * orthogonal route policies (`ratePerMinute`, `maxQuotaWaitMs`, `increaseEvery`,
 * and `strategy` when the child only tunes orthogonal knobs).
 */
export function resolveRouteLimit(
	options: LlmQueueOptions,
	key: string,
): ResolvedRouteLimit {
	const sepIndex = key.indexOf("|");
	const provider = sepIndex >= 0 ? key.slice(0, sepIndex) : key;
	const model = sepIndex >= 0 ? key.slice(sepIndex + 1) : undefined;
	const defaultRule = options.defaultLimit;
	const dotIndex = provider.indexOf(".");
	const vendorPrefix = dotIndex > 0 ? provider.slice(0, dotIndex) : undefined;
	const providerRule =
		options.providers?.[provider] ??
		(vendorPrefix !== undefined
			? options.providers?.[vendorPrefix]
			: undefined);
	const modelRule =
		model && model !== "unknown" ? providerRule?.models?.[model] : undefined;

	const strategy: RouteStrategy =
		inferLayerStrategy(modelRule) ??
		inferLayerStrategy(providerRule) ??
		inferLayerStrategy(defaultRule) ??
		"auto";

	// Resolve capacity bounds from the most specific layer that declares any capacity knob
	// so outer strategy bounds (e.g. defaultLimit.maxCapacity=16) never pollute an inner
	// fixed override (e.g. modelRule={ capacity: 2 }), while allowing pure ratePerMinute
	// overrides to inherit outer capacity bounds cleanly.
	const capSource: RouteLimit = hasCapacityOverride(modelRule)
		? (modelRule as RouteLimit)
		: hasCapacityOverride(providerRule)
			? (providerRule as RouteLimit)
			: (defaultRule ?? {});

	let initialCapacity: number;
	let maxCapacity: number;
	let capacity: number;

	if (strategy === "fixed") {
		capacity = clampPositiveInt(
			capSource.capacity ?? capSource.maxCapacity ?? capSource.initialCapacity,
			8,
		);
		initialCapacity = capacity;
		maxCapacity = capacity;
	} else if (strategy === "max") {
		capacity = clampPositiveInt(
			capSource.maxCapacity ?? capSource.capacity,
			32,
		);
		initialCapacity = capacity;
		maxCapacity = capacity;
	} else {
		initialCapacity = clampPositiveInt(
			capSource.initialCapacity ?? capSource.capacity,
			4,
		);
		maxCapacity = Math.max(
			initialCapacity,
			clampPositiveInt(capSource.maxCapacity, 16),
		);
		capacity = initialCapacity;
	}

	const rawRatePerMinute =
		modelRule?.ratePerMinute ??
		providerRule?.ratePerMinute ??
		defaultRule?.ratePerMinute;
	const ratePerMinute =
		typeof rawRatePerMinute === "number" &&
		Number.isFinite(rawRatePerMinute) &&
		rawRatePerMinute >= 1
			? Math.floor(rawRatePerMinute)
			: undefined;

	const rawMaxQuotaWaitMs =
		modelRule?.maxQuotaWaitMs ??
		providerRule?.maxQuotaWaitMs ??
		defaultRule?.maxQuotaWaitMs;
	const maxQuotaWaitMs =
		typeof rawMaxQuotaWaitMs === "number" &&
		Number.isFinite(rawMaxQuotaWaitMs) &&
		rawMaxQuotaWaitMs >= 0
			? Math.floor(rawMaxQuotaWaitMs)
			: DEFAULT_MAX_QUOTA_WAIT_MS;

	const rawIncreaseEvery =
		modelRule?.increaseEvery ??
		providerRule?.increaseEvery ??
		defaultRule?.increaseEvery;
	const increaseEvery = clampPositiveInt(
		rawIncreaseEvery,
		DEFAULT_INCREASE_EVERY,
	);

	return {
		strategy,
		capacity,
		initialCapacity,
		maxCapacity,
		...(ratePerMinute !== undefined ? { ratePerMinute } : {}),
		maxQuotaWaitMs,
		increaseEvery,
	};
}
