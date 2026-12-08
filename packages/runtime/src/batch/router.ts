/**
 * Batch route resolution, provider failover candidate discovery, and
 * minimum/concurrency threshold resolution.
 */
import type { AqvenBatchConfig, BatchRouteRule, BatchTransport } from "./types";

export const SELFTEST_ALLOW_SINGLE_BATCH = Symbol.for(
	"aqven.selftest.allowSingleBatch",
);

export const DEFAULT_MIN_BATCH_SIZE = 2;
export const DEFAULT_MAX_CONCURRENT_BATCHES = 8;

/**
 * Resolve effective `minBatchSize` (default `2`, minimum floor `2` so a single
 * request never spins up a remote batch job in production, while honoring the
 * internal `$0` `SELFTEST_ALLOW_SINGLE_BATCH` marker when `minBatchSize` is unset).
 */
export function resolveEffectiveMinBatchSize(
	batchConfig: AqvenBatchConfig | undefined,
): number {
	const raw = batchConfig?.minBatchSize;
	if (
		raw === undefined &&
		batchConfig !== undefined &&
		(batchConfig as Record<symbol, unknown>)[SELFTEST_ALLOW_SINGLE_BATCH] ===
			true
	) {
		return 1;
	}
	if (typeof raw === "number" && Number.isFinite(raw)) {
		return Math.max(DEFAULT_MIN_BATCH_SIZE, Math.floor(raw));
	}
	return DEFAULT_MIN_BATCH_SIZE;
}

/**
 * Resolve workspace cap on concurrent active remote batch jobs (`default: 8`, `floor: 1`).
 */
export function resolveEffectiveMaxConcurrentBatches(
	batchConfig: AqvenBatchConfig | undefined,
): number {
	const raw = batchConfig?.maxConcurrentBatches;
	if (typeof raw === "number" && Number.isFinite(raw)) {
		return Math.max(1, Math.floor(raw));
	}
	return DEFAULT_MAX_CONCURRENT_BATCHES;
}

export interface ResolvedBatchRoute {
	readonly transport: BatchTransport;
	readonly batchModelId: string;
	readonly providerPin?: string;
}

export function candidateProvidersForModel(
	batchConfig: AqvenBatchConfig | undefined,
	modelRequested: string,
): string[] {
	const routes = batchConfig?.routes;
	if (!routes || !modelRequested) return [];
	const seen = new Set<string>();
	const add = (pin: string | undefined) => {
		const trimmed = pin?.trim();
		if (trimmed) seen.add(trimmed);
	};
	for (const [key, rule] of Object.entries(routes)) {
		if (rule.enabled === false) continue;
		const pipeIdx = key.indexOf("|");
		const matches =
			key === modelRequested ||
			(pipeIdx >= 0 && key.slice(pipeIdx + 1) === modelRequested);
		if (!matches) continue;
		add(rule.providerPin);
		for (const fb of rule.fallbackProviderPins ?? []) {
			add(fb);
		}
	}
	return [...seen];
}

function lookupRouteRule(
	routes: Readonly<Record<string, BatchRouteRule>> | undefined,
	provider: string | undefined,
	model: string,
): BatchRouteRule | undefined {
	if (!routes) return undefined;
	const keys: string[] = [];
	if (provider) {
		keys.push(`${provider}|${model}`);
	}
	keys.push(model);
	if (provider) {
		keys.push(provider);
	}
	keys.push("*");

	// Preserve exact `provider|model` -> `provider` / `model` -> `*` lookup semantics:
	// specific model rule overrides broad provider rule only when `provider|model` or
	// direct `model` is matched; check `provider|model`, `provider`, `model`, `*`.
	const orderedKeys = provider
		? [`${provider}|${model}`, model, provider, "*"]
		: [model, "*"];

	// If both `routes[provider]` and `routes[model]` exist, model-specific rule
	// (`routes[model]`, e.g. `enabled: false` for a single model) is more specific
	// than a broad provider rule.
	for (const key of orderedKeys) {
		if (Object.hasOwn(routes, key) && routes[key]) {
			return routes[key];
		}
	}
	return undefined;
}

function lookupConfiguredTransport(
	transports: Readonly<Record<string, BatchTransport>>,
	keyOrId: string,
): BatchTransport | undefined {
	if (Object.hasOwn(transports, keyOrId)) {
		return transports[keyOrId];
	}
	return Object.values(transports).find((t) => t.id === keyOrId);
}

export function resolveTransportById(
	transportId: string,
	batchConfig: AqvenBatchConfig | undefined,
	transportOverride?: BatchTransport,
): BatchTransport | undefined {
	if (transportOverride) {
		if (
			transportOverride.id === transportId ||
			!batchConfig?.transports ||
			!lookupConfiguredTransport(batchConfig.transports, transportId)
		) {
			return transportOverride;
		}
	}
	if (!batchConfig?.transports) return undefined;
	return (
		lookupConfiguredTransport(batchConfig.transports, transportId) ??
		(batchConfig.defaultTransport
			? lookupConfiguredTransport(
					batchConfig.transports,
					batchConfig.defaultTransport,
				)
			: undefined)
	);
}

export async function resolveBatchRoute(input: {
	batchConfig: AqvenBatchConfig | undefined;
	transportOverride?: BatchTransport;
	provider?: string;
	model: string;
	providerPin?: string;
}): Promise<ResolvedBatchRoute | null> {
	const { batchConfig, transportOverride, provider, model } = input;
	const rule = lookupRouteRule(batchConfig?.routes, provider, model);

	if (rule?.enabled === false) {
		return null;
	}

	let transport: BatchTransport | undefined = transportOverride;
	if (!transport && batchConfig?.transports) {
		const entries = Object.entries(batchConfig.transports);
		if (rule?.transport) {
			transport = lookupConfiguredTransport(
				batchConfig.transports,
				rule.transport,
			);
		} else if (batchConfig.defaultTransport) {
			transport = lookupConfiguredTransport(
				batchConfig.transports,
				batchConfig.defaultTransport,
			);
		} else if (entries.length > 0) {
			transport = entries[0]?.[1];
		}
	}
	if (!transport) {
		return null;
	}

	const effectiveProviderPin = rule?.providerPin ?? input.providerPin;
	if (transport.supportsModel) {
		const supported = await transport.supportsModel(
			rule?.batchModelId ?? model,
			effectiveProviderPin,
		);
		if (!supported) return null;
	}

	const batchModelId =
		rule?.batchModelId ??
		(transport.resolveBatchModelId
			? transport.resolveBatchModelId(model, effectiveProviderPin)
			: model);

	return {
		transport,
		batchModelId,
		...(effectiveProviderPin ? { providerPin: effectiveProviderPin } : {}),
	};
}
