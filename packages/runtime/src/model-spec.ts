/**
 * Provider-agnostic AI SDK `LanguageModelV3` / VoltAgent model inspection,
 * route-key extraction, and deterministic contract serialization (for `probe_hash`,
 * `definitions`, `runs.model_requested`, `LlmQueue`, and Studio UI).
 */

export interface LanguageModelObjectLike {
	readonly provider?: unknown;
	readonly modelId?: unknown;
	readonly settings?: unknown;
	readonly doGenerate: (...args: never[]) => unknown;
}

export interface ResolveProviderRouteInput {
	/** Settings stored directly on an AI SDK `LanguageModelV3` instance (`model.settings`). */
	modelSettings?: unknown;
	/** Call-level or entry-level `providerOptions` (`{ [namespace]: Record<string, unknown> }`). */
	providerOptions?: unknown;
	/** `LanguageModelV3.provider` (e.g. `"anthropic.messages"`, `"google.generative-ai"`, `"openrouter.chat"`). */
	rawModelProvider?: unknown;
	/** Resolved model identifier or `"provider/model"` router string. */
	modelLabel?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function nonEmptyString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function firstNonEmptyString(value: unknown): string | undefined {
	if (!Array.isArray(value)) return undefined;
	for (const item of value) {
		const candidate = nonEmptyString(item);
		if (candidate !== undefined) return candidate;
	}
	return undefined;
}

export function isLanguageModelInstance(
	value: unknown,
): value is LanguageModelObjectLike {
	return (
		isPlainRecord(value) &&
		typeof (value as { doGenerate?: unknown }).doGenerate === "function"
	);
}

/** Whether `value` is a live (non-mock) AI SDK `LanguageModel` object that `$0` `probe test` should intercept. */
export function isLiveLanguageModelInstance(
	value: unknown,
): value is LanguageModelObjectLike {
	if (!isLanguageModelInstance(value)) return false;
	if (value.provider === "mock") return false;
	const ctorName = (value as { constructor?: { name?: string } }).constructor
		?.name;
	if (ctorName === "MockLanguageModelV3") return false;
	return true;
}

/**
 * Extract a sub-provider routing pin from a single provider settings record
 * (e.g. `model.settings` on an AI SDK router model or one namespace inside `providerOptions`).
 */
export function extractSubProviderPin(settings: unknown): string | undefined {
	if (!isPlainRecord(settings)) return undefined;
	const nestedProvider = settings.provider;
	if (isPlainRecord(nestedProvider)) {
		const pinnedOnly = firstNonEmptyString(nestedProvider.only);
		if (pinnedOnly !== undefined) return pinnedOnly;
		const pinnedOrder = firstNonEmptyString(nestedProvider.order);
		if (pinnedOrder !== undefined) return pinnedOrder;
	}
	const topOnly = firstNonEmptyString(settings.only);
	if (topOnly !== undefined) return topOnly;
	const directProvider = nonEmptyString(nestedProvider);
	if (directProvider !== undefined) return directProvider;
	return undefined;
}

/**
 * Provider-agnostic sub-provider pin extraction across any AI SDK / VoltAgent
 * `providerOptions` namespace (`{ [namespace]: Record<string, unknown> }`).
 */
export function extractProviderFromOptions(
	providerOptions: unknown,
): string | undefined {
	if (!isPlainRecord(providerOptions)) return undefined;
	for (const [, nsVal] of Object.entries(providerOptions)) {
		const pin = extractSubProviderPin(nsVal);
		if (pin !== undefined) return pin;
	}
	return undefined;
}

/**
 * Resolve the `LlmQueue` provider lane for `routeKeyOf({ provider, model })`
 * directly from AI SDK `LanguageModelV3` metadata and options:
 * 1. Sub-provider routing pin on `model.settings` (e.g. aggregator `provider.only` / `provider.order`)
 * 2. Sub-provider routing pin inside any `providerOptions` namespace
 * 3. `LanguageModelV3.provider` when non-empty and `!== "mock"`
 * 4. `<provider>/<model>` prefix on `modelLabel`, or single `providerOptions` namespace key
 */
export function resolveProviderRouteKey(
	input: ResolveProviderRouteInput,
): string | undefined {
	const fromSettings = extractSubProviderPin(input.modelSettings);
	if (fromSettings !== undefined) return fromSettings;

	const fromOptions = extractProviderFromOptions(input.providerOptions);
	if (fromOptions !== undefined) return fromOptions;

	const rawProvider = nonEmptyString(input.rawModelProvider);
	if (rawProvider !== undefined && rawProvider !== "mock") {
		return rawProvider;
	}

	if (typeof input.modelLabel === "string") {
		const slashIdx = input.modelLabel.indexOf("/");
		if (slashIdx > 0 && slashIdx < input.modelLabel.length - 1) {
			const prefix = nonEmptyString(input.modelLabel.slice(0, slashIdx));
			if (prefix !== undefined) return prefix;
		}
	}

	if (isPlainRecord(input.providerOptions)) {
		const namespaces = Object.keys(input.providerOptions)
			.map((key) => key.trim())
			.filter((key) => key.length > 0);
		if (namespaces.length === 1) {
			return namespaces[0];
		}
	}

	return undefined;
}

/** Extract the primary requested model ID from a string, `LanguageModelV3`, or fallback array. */
export function extractRequestedModelId(model: unknown): string | undefined {
	const direct = nonEmptyString(model);
	if (direct !== undefined) return direct;

	if (isLanguageModelInstance(model)) {
		return nonEmptyString(model.modelId);
	}

	if (Array.isArray(model)) {
		const first =
			model.find(
				(entry) =>
					isPlainRecord(entry) &&
					(entry as { enabled?: unknown }).enabled !== false,
			) ?? model[0];
		if (!isPlainRecord(first)) return extractRequestedModelId(first);
		return (
			extractRequestedModelId(first.model) ??
			nonEmptyString((first as { id?: unknown }).id)
		);
	}

	if (isPlainRecord(model)) {
		return nonEmptyString((model as { modelId?: unknown }).modelId);
	}

	return undefined;
}

function sanitizeJsonValue(value: unknown): unknown {
	if (
		value === null ||
		typeof value === "string" ||
		typeof value === "boolean"
	) {
		return value;
	}
	if (typeof value === "number") {
		return Number.isFinite(value) ? value : undefined;
	}
	if (
		value === undefined ||
		typeof value === "function" ||
		typeof value === "symbol"
	) {
		return undefined;
	}
	if (Array.isArray(value)) {
		return value
			.map((item) => sanitizeJsonValue(item))
			.filter((item) => item !== undefined);
	}
	if (value instanceof RegExp) {
		return value.toString();
	}
	if (isPlainRecord(value)) {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) {
			const clean = sanitizeJsonValue(v);
			if (clean !== undefined) out[k] = clean;
		}
		return out;
	}
	return undefined;
}

/**
 * Project a model configuration (string, `LanguageModelV3` instance, dynamic fn,
 * or fallback list) into a pure, secret-free JSON structure for `probe_hash` and
 * `definitions.content_json`. Never reads private SDK `config` / `apiKey` / `headers`.
 */
export function serializeModelSpec(model: unknown): unknown {
	if (typeof model === "string") return model;
	if (typeof model === "function") return { dynamic: true };
	if (Array.isArray(model)) {
		return model.map((entry) => {
			if (!isPlainRecord(entry)) return serializeModelSpec(entry);
			return {
				...(entry.id !== undefined ? { id: entry.id } : {}),
				...(entry.enabled !== undefined ? { enabled: entry.enabled } : {}),
				...(entry.maxRetries !== undefined
					? { maxRetries: entry.maxRetries }
					: {}),
				...(entry.providerOptions !== undefined
					? { providerOptions: sanitizeJsonValue(entry.providerOptions) }
					: {}),
				model: serializeModelSpec(entry.model),
			};
		});
	}
	if (isLanguageModelInstance(model)) {
		const provider = nonEmptyString(model.provider);
		const modelId = nonEmptyString(model.modelId);
		const settings = isPlainRecord(model.settings)
			? (sanitizeJsonValue(model.settings) as Record<string, unknown>)
			: undefined;
		return {
			...(provider !== undefined ? { provider } : {}),
			...(modelId !== undefined ? { modelId } : {}),
			...(settings && Object.keys(settings).length > 0 ? { settings } : {}),
		};
	}
	if (isPlainRecord(model)) {
		return sanitizeJsonValue(model);
	}
	return undefined;
}

/** Project an agent declaration into a deterministic, secret-free JSON record for `probe_hash`. */
export function serializeAgentConfigForHash(
	agent: Record<string, unknown>,
): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(agent)) {
		if (key === "model") {
			out.model = serializeModelSpec(value);
		} else if (typeof value !== "function" && typeof value !== "symbol") {
			out[key] = value;
		}
	}
	return out;
}

/** Human-readable model summary string for UI / definition inspection. */
export function summarizeModelDisplayLabel(model: unknown): string {
	if (typeof model === "string") return model;
	if (isLanguageModelInstance(model)) {
		return nonEmptyString(model.modelId) ?? "<model>";
	}
	if (Array.isArray(model)) {
		const labels = model
			.filter(
				(entry) =>
					!isPlainRecord(entry) ||
					(entry as { enabled?: unknown }).enabled !== false,
			)
			.map((entry) => {
				if (!isPlainRecord(entry)) return summarizeModelDisplayLabel(entry);
				return (
					extractRequestedModelId(entry.model) ??
					nonEmptyString((entry as { id?: unknown }).id) ??
					"<model>"
				);
			});
		return labels.length > 0 ? labels.join(" → ") : "<empty>";
	}
	return (
		nonEmptyString(
			isPlainRecord(model)
				? (model as { modelId?: unknown }).modelId
				: undefined,
		) ?? "<prebuilt>"
	);
}

/**
 * Derive display-ready `providerOptions` from `LanguageModelV3.settings` when an
 * agent configures routing/reasoning directly on the AI SDK model instance.
 */
export function synthesizeDisplayProviderOptions(
	model: unknown,
	agentProviderOptions: unknown,
): unknown {
	if (agentProviderOptions !== undefined) return agentProviderOptions;

	const fromSingleModel = (
		candidate: unknown,
	): Record<string, unknown> | undefined => {
		if (!isLanguageModelInstance(candidate)) return undefined;
		if (!isPlainRecord(candidate.settings)) return undefined;
		const cleanSettings = sanitizeJsonValue(candidate.settings);
		if (
			!isPlainRecord(cleanSettings) ||
			Object.keys(cleanSettings).length === 0
		) {
			return undefined;
		}
		const rawProv = nonEmptyString(candidate.provider) ?? "provider";
		const dotIdx = rawProv.indexOf(".");
		const namespace = dotIdx > 0 ? rawProv.slice(0, dotIdx) : rawProv;
		return { [namespace]: cleanSettings };
	};

	const direct = fromSingleModel(model);
	if (direct !== undefined) return direct;

	if (Array.isArray(model)) {
		const first =
			model.find(
				(entry) =>
					isPlainRecord(entry) &&
					(entry as { enabled?: unknown }).enabled !== false,
			) ?? model[0];
		if (isPlainRecord(first)) {
			if (isPlainRecord(first.providerOptions)) return first.providerOptions;
			return fromSingleModel(first.model);
		}
	}

	return undefined;
}
