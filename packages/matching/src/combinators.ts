import {
	type AnyFieldMatcher,
	type DetailedMatchResult,
	type Extractor,
	type FactoryDescriptor,
	type FactoryDescriptorEntry,
	type FieldExtractor,
	type FieldMatchContext,
	type FieldMatcher,
	type MatchFeatureResult,
	type MatchResult,
	type MatcherResources,
	type MaybePromise,
	type NullishPolicy,
	type PrepareExtractedValues,
	attachFactoryDescriptor,
	createFactoryDescriptor,
	factoryDescriptorBrand,
	factoryProvenance,
	fieldExtractorBrand,
	fieldMatcherBrand,
} from "./declarations";
import {
	type EmbeddingPreparationOptions,
	bindEmbeddingMatcher,
	isDeferredEmbeddingMatcher,
} from "./embedding";
import { EmbeddingContractError, MatcherConfigError } from "./errors";
import {
	assertNullishPolicy,
	assertThreshold,
	isNullish,
	resolveNullishComparison,
} from "./matcher";

/** Variance-safe matcher boundary for combinators preserving input type `Input`
 * while erasing the internal `Prepared` state without `any`. */
export interface InputFieldMatcher<Input = unknown> {
	readonly [fieldMatcherBrand]: true;
	readonly prepare?: (values: readonly Input[]) => MaybePromise<unknown>;
	readonly compare: (left: Input, right: Input, context: never) => MatchResult;
	readonly compareDetailed?: (
		left: Input,
		right: Input,
		context: never,
	) => DetailedMatchResult;
}

interface CombinatorMeta {
	readonly hasDeferred: () => boolean;
	readonly bind: (resources: MatcherResources) => AnyFieldMatcher;
}

const combinatorRegistry = new WeakMap<object, CombinatorMeta>();

function isBrandedMatcher(value: unknown): value is AnyFieldMatcher {
	return (
		typeof value === "object" &&
		value !== null &&
		(value as { readonly [fieldMatcherBrand]?: unknown })[fieldMatcherBrand] ===
			true &&
		typeof (value as { compare?: unknown }).compare === "function"
	);
}

function assertBrandedMatcher(value: unknown, label: string): AnyFieldMatcher {
	if (!isBrandedMatcher(value)) {
		throw new MatcherConfigError(`${label} must be a branded FieldMatcher`);
	}
	return value;
}

function descriptorOf(value: object): FactoryDescriptor | undefined {
	return (
		factoryProvenance(value) ??
		(value as { readonly [factoryDescriptorBrand]?: FactoryDescriptor })[
			factoryDescriptorBrand
		]
	);
}

function stripFeatures(result: DetailedMatchResult): MatchResult {
	return {
		score: result.score,
		threshold: result.threshold,
		passed: result.passed,
		...(result.notApplicable ? { notApplicable: true } : {}),
	};
}

function compareWithOptionalDetails(
	matcher: AnyFieldMatcher,
	left: unknown,
	right: unknown,
	context: FieldMatchContext<unknown, unknown>,
): DetailedMatchResult {
	if (typeof matcher.compareDetailed === "function") {
		return matcher.compareDetailed(
			left as never,
			right as never,
			context as never,
		);
	}
	return matcher.compare(left as never, right as never, context as never);
}

function registerCombinator<Extracted, Prepared>(
	matcher: FieldMatcher<Extracted, Prepared>,
	descriptor: FactoryDescriptor,
	meta: CombinatorMeta,
): FieldMatcher<Extracted, Prepared> {
	const attached = attachFactoryDescriptor(matcher, descriptor);
	combinatorRegistry.set(attached, meta);
	return attached;
}

/** Detect whether a matcher (or any nested combinator child) contains an
 * unbound deferred `embeddingMatcher()`. */
export function hasDeferredMatcher(matcher: unknown): boolean {
	if (isDeferredEmbeddingMatcher(matcher)) return true;
	if (typeof matcher === "object" && matcher !== null) {
		return combinatorRegistry.get(matcher)?.hasDeferred() ?? false;
	}
	return false;
}

/** Recursively bind any deferred `embeddingMatcher()` inside a primitive or
 * composite matcher, returning a fresh matcher without mutating declarations. */
export function bindMatcher<Extracted, Prepared = unknown>(
	matcher: FieldMatcher<Extracted, Prepared>,
	resources?: MatcherResources,
): FieldMatcher<Extracted, Prepared> {
	assertBrandedMatcher(matcher, "bindMatcher");
	if (isDeferredEmbeddingMatcher(matcher)) {
		if (
			!resources ||
			typeof resources !== "object" ||
			resources.embedder === undefined ||
			resources.embedder === null
		) {
			throw new EmbeddingContractError(
				"bindMatcher requires resources with an embedder for deferred embeddingMatcher",
			);
		}
		return bindEmbeddingMatcher(
			matcher,
			resources as EmbeddingPreparationOptions,
		) as unknown as FieldMatcher<Extracted, Prepared>;
	}
	const meta = combinatorRegistry.get(matcher);
	if (meta) {
		if (!meta.hasDeferred()) return matcher;
		return meta.bind(resources ?? {}) as unknown as FieldMatcher<
			Extracted,
			Prepared
		>;
	}
	return matcher;
}

export interface ByOptions {
	readonly name?: string;
}

function readDotPath(value: unknown, path: string): unknown {
	let current: unknown = value;
	for (const segment of path.split(".")) {
		if (
			current === null ||
			current === undefined ||
			typeof current !== "object"
		) {
			return undefined;
		}
		current = (current as Record<string, unknown>)[segment];
	}
	return current;
}

interface ChildPreparationState {
	readonly prepared: unknown;
	readonly values: readonly unknown[];
}

function childContextFrom(
	state: ChildPreparationState | undefined,
): FieldMatchContext<unknown, unknown> {
	return state
		? { prepared: state.prepared, values: state.values }
		: { prepared: undefined, values: [] };
}

function extractorTargetLabel(descriptor: FactoryDescriptor): string {
	if (
		descriptor.factory === "custom" &&
		typeof descriptor.options.name === "string" &&
		descriptor.options.name.length > 0
	) {
		return descriptor.options.name;
	}
	return descriptor.factory;
}

function createByMatcher<
	Item = unknown,
	Extracted = unknown,
	Prepared = unknown,
>(
	keyOrAccessor: string | Extractor<Item, Extracted>,
	matcher: FieldMatcher<Extracted, Prepared>,
	options: ByOptions = {},
	overrideEntries?: readonly FactoryDescriptorEntry[],
): FieldMatcher<Item, ChildPreparationState | undefined> {
	assertBrandedMatcher(matcher, "by matcher");
	const isPath = typeof keyOrAccessor === "string";
	if (!isPath && typeof keyOrAccessor !== "function") {
		throw new MatcherConfigError(
			"by requires a property path string or accessor function",
		);
	}
	if (isPath && keyOrAccessor.trim().length === 0) {
		throw new MatcherConfigError("by property path must be non-empty");
	}
	const extractorPrepare =
		!isPath &&
		typeof (keyOrAccessor as FieldExtractor<Item, Extracted>).prepare ===
			"function"
			? (keyOrAccessor as FieldExtractor<Item, Extracted>).prepare
			: undefined;

	const extract = (item: Item): Extracted =>
		isPath
			? (readDotPath(item, keyOrAccessor) as Extracted)
			: keyOrAccessor(item);

	const extractorDescriptor = !isPath ? descriptorOf(keyOrAccessor) : undefined;
	const targetLabel =
		options.name ??
		(isPath
			? keyOrAccessor
			: extractorDescriptor
				? extractorTargetLabel(extractorDescriptor)
				: keyOrAccessor.name || "accessor");
	const childDescriptor = descriptorOf(matcher);
	const descriptorEntries: readonly FactoryDescriptorEntry[] | undefined =
		overrideEntries ??
		(isPath
			? undefined
			: [
					extractorDescriptor
						? { key: "extractor", descriptor: extractorDescriptor }
						: { key: "extractor", source: keyOrAccessor.toString() },
				]);

	const prepareFn = matcher.prepare ?? extractorPrepare;
	const prepare:
		| PrepareExtractedValues<Item, ChildPreparationState | undefined>
		| undefined = prepareFn
		? async (items) => {
				const childValues = [...new Set(items.map(extract))];
				const prepared = await prepareFn(childValues as never);
				return { prepared, values: childValues };
			}
		: undefined;

	const compareDetailed = (
		left: Item,
		right: Item,
		context: FieldMatchContext<ChildPreparationState | undefined, Item>,
	): DetailedMatchResult => {
		const leftValue = extract(left);
		const rightValue = extract(right);
		return compareWithOptionalDetails(
			matcher as unknown as AnyFieldMatcher,
			leftValue,
			rightValue,
			childContextFrom(context?.prepared),
		);
	};

	const built: FieldMatcher<Item, ChildPreparationState | undefined> = {
		[fieldMatcherBrand]: true,
		...(prepare === undefined ? {} : { prepare }),
		compare: (left, right, context) =>
			stripFeatures(compareDetailed(left, right, context)),
		compareDetailed,
		bind: (resources) =>
			createByMatcher(
				keyOrAccessor,
				bindMatcher(matcher, resources),
				options,
				overrideEntries,
			),
	};

	const extra: {
		readonly children?: FactoryDescriptor["children"];
		readonly entries?: FactoryDescriptor["entries"];
	} = {
		...(childDescriptor ? { children: [childDescriptor] } : {}),
		...(descriptorEntries && descriptorEntries.length > 0
			? { entries: descriptorEntries }
			: {}),
	};

	return registerCombinator(
		built,
		createFactoryDescriptor(
			"by",
			{ target: targetLabel },
			undefined,
			Object.keys(extra).length > 0 ? extra : undefined,
		),
		{
			hasDeferred: () => hasDeferredMatcher(matcher),
			bind: (resources) =>
				createByMatcher(
					keyOrAccessor,
					bindMatcher(matcher, resources),
					options,
					overrideEntries,
				) as unknown as AnyFieldMatcher,
		},
	);
}

/** Project a property dot-path or selector/extractor into a child matcher. */
export function by<Item = unknown, Extracted = unknown, Prepared = unknown>(
	keyOrAccessor: string | Extractor<Item, Extracted>,
	matcher: FieldMatcher<Extracted, Prepared>,
	options: ByOptions = {},
): FieldMatcher<Item, ChildPreparationState | undefined> {
	return createByMatcher(keyOrAccessor, matcher, options);
}

export interface FeatureRuleEntry<
	Item = unknown,
	Value = never,
	Extracted = never,
> {
	readonly select?: (item: Readonly<Item>) => Value;
	readonly extractor?: Extractor<Value, Extracted>;
	readonly matcher: InputFieldMatcher<Extracted>;
	readonly weight?: number;
}

export type FeatureEntry<Item = unknown> =
	| InputFieldMatcher<Item>
	| FeatureRuleEntry<Item, never, never>
	| {
			readonly select?: (item: Readonly<Item>) => unknown;
			readonly extractor?: (value: never) => unknown;
			readonly matcher: AnyFieldMatcher;
			readonly weight?: number;
	  };

export interface FeaturesOptions {
	readonly threshold?: number;
	readonly weights?: Readonly<Record<string, number>>;
}

interface NormalizedEntry {
	readonly key: string;
	readonly matcher: AnyFieldMatcher;
	readonly weight?: number;
}

function normalizeFeatureEntry<Item>(
	key: string,
	entry: FeatureEntry<Item>,
	overrideWeight?: number,
): NormalizedEntry {
	if (isBrandedMatcher(entry)) {
		return {
			key,
			matcher: entry,
			...(overrideWeight === undefined ? {} : { weight: overrideWeight }),
		};
	}
	if (!entry || typeof entry !== "object" || !("matcher" in entry)) {
		throw new MatcherConfigError(
			`feature ${JSON.stringify(key)} must be a FieldMatcher or { matcher, ... } rule`,
		);
	}
	const rule = entry as {
		readonly select?: (item: Readonly<unknown>) => unknown;
		readonly extractor?: (value: unknown) => unknown;
		readonly matcher: AnyFieldMatcher;
		readonly weight?: number;
	};
	assertBrandedMatcher(rule.matcher, `feature ${JSON.stringify(key)} matcher`);
	if (rule.select !== undefined && typeof rule.select !== "function") {
		throw new MatcherConfigError(
			`feature ${JSON.stringify(key)} select must be a function`,
		);
	}
	if (rule.extractor !== undefined && typeof rule.extractor !== "function") {
		throw new MatcherConfigError(
			`feature ${JSON.stringify(key)} extractor must be a function`,
		);
	}
	let matcher = rule.matcher as unknown as FieldMatcher<unknown, unknown>;
	if (rule.select !== undefined && rule.extractor === undefined) {
		matcher = createByMatcher(rule.select, matcher, {
			name: key,
		}) as unknown as FieldMatcher<unknown, unknown>;
	} else if (rule.select === undefined && rule.extractor !== undefined) {
		const extractorDescriptor = descriptorOf(rule.extractor);
		const targetName = extractorDescriptor
			? extractorTargetLabel(extractorDescriptor)
			: rule.extractor.name || key;
		matcher = createByMatcher(
			rule.extractor as Extractor<unknown, unknown>,
			matcher,
			{ name: targetName },
		) as unknown as FieldMatcher<unknown, unknown>;
	} else if (rule.select !== undefined && rule.extractor !== undefined) {
		const select = rule.select;
		const extractor = rule.extractor;
		const extractorDescriptor = descriptorOf(extractor);
		const extractorPrepare =
			(extractor as unknown as FieldExtractor<unknown, unknown>)[
				fieldExtractorBrand
			] === true
				? (extractor as unknown as FieldExtractor<unknown, unknown>).prepare
				: undefined;
		const accessor = Object.assign(
			(item: unknown) => extractor(select(item as Readonly<unknown>)),
			extractorPrepare ? { prepare: extractorPrepare } : {},
		) as Extractor<unknown, unknown>;
		const targetName = extractorDescriptor
			? extractorTargetLabel(extractorDescriptor)
			: key;
		const entries: FactoryDescriptorEntry[] = [
			{ key: "select", source: select.toString() },
			extractorDescriptor
				? { key: "extractor", descriptor: extractorDescriptor }
				: { key: "extractor", source: extractor.toString() },
		];
		matcher = createByMatcher(
			accessor,
			matcher,
			{ name: targetName },
			entries,
		) as unknown as FieldMatcher<unknown, unknown>;
	}
	const weight = overrideWeight ?? rule.weight;
	return {
		key,
		matcher: matcher as unknown as AnyFieldMatcher,
		...(weight === undefined ? {} : { weight }),
	};
}

function validateWeight(weight: number, label: string): number {
	if (!Number.isFinite(weight) || weight < 0) {
		throw new MatcherConfigError(
			`${label} weight must be a finite non-negative number; received ${weight}`,
		);
	}
	return weight;
}

function aggregateNormalizedEntries(
	entries: readonly NormalizedEntry[],
	leftValues: readonly unknown[],
	rightValues: readonly unknown[],
	childStates: ReadonlyMap<string, ChildPreparationState> | undefined,
	explicitThreshold: number | undefined,
	useWeights: boolean,
): DetailedMatchResult {
	const featuresRecord: Record<string, MatchFeatureResult> = {};
	const evaluated: Array<{
		entry: NormalizedEntry;
		result: DetailedMatchResult;
	}> = [];

	for (let index = 0; index < entries.length; index += 1) {
		const entry = entries[index];
		const leftValue = leftValues[index];
		const rightValue = rightValues[index];
		const result = compareWithOptionalDetails(
			entry.matcher,
			leftValue,
			rightValue,
			childContextFrom(childStates?.get(entry.key)),
		);
		featuresRecord[entry.key] = {
			name: entry.key,
			...(entry.weight === undefined ? {} : { weight: entry.weight }),
			leftValue,
			rightValue,
			score: result.score,
			threshold: result.threshold,
			passed: result.passed,
			...(result.notApplicable ? { notApplicable: true } : {}),
		};
		evaluated.push({ entry, result });
	}

	const applicable = evaluated.filter((item) => !item.result.notApplicable);
	if (applicable.length === 0) {
		const threshold =
			explicitThreshold !== undefined
				? explicitThreshold
				: useWeights
					? 0.5
					: 1;
		return {
			score: 1,
			threshold,
			passed: true,
			notApplicable: true,
			features: featuresRecord,
		};
	}

	if (useWeights) {
		const threshold = explicitThreshold ?? 0.5;
		let totalWeight = 0;
		let weightedSum = 0;
		for (const item of applicable) {
			const weight = item.entry.weight ?? 1;
			totalWeight += weight;
			weightedSum += weight * item.result.score;
		}
		if (totalWeight <= 0) {
			return {
				score: 1,
				threshold,
				passed: true,
				notApplicable: true,
				features: featuresRecord,
			};
		}
		const score = weightedSum / totalWeight;
		return {
			score,
			threshold,
			passed: score >= threshold,
			features: featuresRecord,
		};
	}

	const score = Math.min(...applicable.map((item) => item.result.score));
	if (explicitThreshold !== undefined) {
		return {
			score,
			threshold: explicitThreshold,
			passed: score >= explicitThreshold,
			features: featuresRecord,
		};
	}
	const allPassed = applicable.every((item) => item.result.passed);
	const threshold = allPassed
		? Math.min(...applicable.map((item) => item.result.threshold))
		: Math.max(
				...applicable
					.filter((item) => !item.result.passed)
					.map((item) => item.result.threshold),
			);
	return {
		score,
		threshold,
		passed: allPassed,
		features: featuresRecord,
	};
}

function buildRecordComposite<Item>(
	factoryName: "features" | "object",
	entries: readonly NormalizedEntry[],
	readFieldValue: (item: Item, key: string) => unknown,
	options: {
		readonly threshold?: number;
		readonly explicitThreshold: boolean;
		readonly useWeights: boolean;
		readonly nullish?: NullishPolicy;
	},
	rebind: (boundEntries: readonly NormalizedEntry[]) => AnyFieldMatcher,
): FieldMatcher<Item, ReadonlyMap<string, ChildPreparationState>> {
	const anyPrepare = entries.some(
		(entry) => typeof entry.matcher.prepare === "function",
	);
	const prepare:
		| PrepareExtractedValues<Item, ReadonlyMap<string, ChildPreparationState>>
		| undefined = anyPrepare
		? async (items) => {
				const states = new Map<string, ChildPreparationState>();
				for (const entry of entries) {
					if (typeof entry.matcher.prepare === "function") {
						const rawValues = items.map((item) =>
							readFieldValue(item, entry.key),
						);
						const uniqueValues = [...new Set(rawValues)];
						const prepared = await entry.matcher.prepare(uniqueValues as never);
						states.set(entry.key, { prepared, values: uniqueValues });
					}
				}
				return states;
			}
		: undefined;

	const nullish =
		options.nullish === undefined
			? undefined
			: assertNullishPolicy(options.nullish);
	const fallbackNullishThreshold =
		options.threshold ?? (options.useWeights ? 0.5 : 1);

	const stringPairMemo = new WeakMap<
		object,
		Map<string, DetailedMatchResult>
	>();

	const compareDetailed = (
		left: Item,
		right: Item,
		context: FieldMatchContext<
			ReadonlyMap<string, ChildPreparationState>,
			Item
		>,
	): DetailedMatchResult => {
		if (nullish !== undefined) {
			const nullishResult = resolveNullishComparison(
				left,
				right,
				fallbackNullishThreshold,
				nullish,
			);
			if (nullishResult) return nullishResult;
		}
		const preparedMap = context?.prepared;
		let pairMap: Map<string, DetailedMatchResult> | undefined;
		let pairKey: string | undefined;
		if (
			factoryName === "features" &&
			typeof left === "string" &&
			typeof right === "string" &&
			preparedMap &&
			typeof preparedMap === "object"
		) {
			pairMap = stringPairMemo.get(preparedMap);
			if (!pairMap) {
				pairMap = new Map<string, DetailedMatchResult>();
				stringPairMemo.set(preparedMap, pairMap);
			}
			pairKey = `${left}\u0000${right}`;
			const cached = pairMap.get(pairKey);
			if (cached !== undefined) return cached;
		}
		if (factoryName === "object") {
			const leftIsObj =
				typeof left === "object" && left !== null && !Array.isArray(left);
			const rightIsObj =
				typeof right === "object" && right !== null && !Array.isArray(right);
			if (!leftIsObj || !rightIsObj) {
				return {
					score: 0,
					threshold: fallbackNullishThreshold,
					passed: false,
				};
			}
		}
		const leftValues = entries.map((entry) => readFieldValue(left, entry.key));
		const rightValues = entries.map((entry) =>
			readFieldValue(right, entry.key),
		);
		const computed = aggregateNormalizedEntries(
			entries,
			leftValues,
			rightValues,
			preparedMap,
			options.threshold,
			options.useWeights,
		);
		if (
			pairMap !== undefined &&
			pairKey !== undefined &&
			pairMap.size < 500_000
		) {
			pairMap.set(pairKey, computed);
		}
		return computed;
	};

	const childDescriptors: Record<string, FactoryDescriptor> = {};
	const descriptorEntries: FactoryDescriptorEntry[] = [];
	for (const entry of entries) {
		const childDesc = descriptorOf(entry.matcher);
		if (childDesc) childDescriptors[entry.key] = childDesc;
		descriptorEntries.push({
			key: entry.key,
			...(entry.weight === undefined ? {} : { weight: entry.weight }),
			...(childDesc === undefined ? {} : { descriptor: childDesc }),
		});
	}

	const built: FieldMatcher<
		Item,
		ReadonlyMap<string, ChildPreparationState>
	> = {
		[fieldMatcherBrand]: true,
		...(prepare === undefined ? {} : { prepare }),
		compare: (left, right, context) =>
			stripFeatures(compareDetailed(left, right, context)),
		compareDetailed,
		bind: (resources) =>
			rebind(
				entries.map((entry) => ({
					...entry,
					matcher: bindMatcher(
						entry.matcher as unknown as FieldMatcher<unknown>,
						resources,
					) as unknown as AnyFieldMatcher,
				})),
			) as unknown as FieldMatcher<
				Item,
				ReadonlyMap<string, ChildPreparationState>
			>,
	};

	return registerCombinator(
		built,
		createFactoryDescriptor(
			factoryName,
			{
				...(options.threshold === undefined
					? {}
					: { threshold: options.threshold }),
				...(options.nullish === undefined ? {} : { nullish: options.nullish }),
				...(options.useWeights ? { weighted: true } : {}),
			},
			options.explicitThreshold ? true : undefined,
			{
				children: childDescriptors,
				entries: descriptorEntries,
			},
		),
		{
			hasDeferred: () =>
				entries.some((entry) => hasDeferredMatcher(entry.matcher)),
			bind: (resources) =>
				rebind(
					entries.map((entry) => ({
						...entry,
						matcher: bindMatcher(
							entry.matcher as unknown as FieldMatcher<unknown>,
							resources,
						) as unknown as AnyFieldMatcher,
					})),
				),
		},
	);
}

/** Combine multiple sub-matchers (AND-gate by default, or weighted average when
 * weights are provided). Skips `notApplicable` features cleanly. */
export function features<Item = unknown>(
	recordOfMatchers: Readonly<Record<string, FeatureEntry<NoInfer<Item>>>>,
	options: FeaturesOptions = {},
): FieldMatcher<Item, ReadonlyMap<string, ChildPreparationState>> {
	if (!recordOfMatchers || typeof recordOfMatchers !== "object") {
		throw new MatcherConfigError(
			"features requires a record of feature matchers",
		);
	}
	const rawEntries = Object.entries(recordOfMatchers);
	if (rawEntries.length === 0) {
		throw new MatcherConfigError("features requires at least one feature");
	}
	const explicitThreshold = options.threshold !== undefined;
	const threshold = explicitThreshold
		? assertThreshold(options.threshold as number)
		: undefined;
	const normalized = rawEntries.map(([key, entry]) => {
		const weightOverride = options.weights?.[key];
		if (weightOverride !== undefined) {
			validateWeight(weightOverride, `feature ${JSON.stringify(key)}`);
		}
		const item = normalizeFeatureEntry(key, entry, weightOverride);
		if (item.weight !== undefined) {
			validateWeight(item.weight, `feature ${JSON.stringify(key)}`);
		}
		return item;
	});
	const useWeights = normalized.some((entry) => entry.weight !== undefined);
	if (useWeights && normalized.every((entry) => (entry.weight ?? 1) === 0)) {
		throw new MatcherConfigError(
			"features with weights requires at least one positive weight",
		);
	}

	const createFromEntries = (entries: readonly NormalizedEntry[]) =>
		buildRecordComposite<Item>(
			"features",
			entries,
			(item) => item,
			{
				threshold,
				explicitThreshold,
				useWeights,
			},
			createFromEntries as (
				bound: readonly NormalizedEntry[],
			) => AnyFieldMatcher,
		);

	return createFromEntries(normalized);
}

/** Semantic alias for `features` (AND-gate over sub-matchers). */
export const allOf = features;

export interface WeightedEntry<Item = unknown> {
	readonly name?: string;
	readonly matcher: InputFieldMatcher<Item>;
	readonly weight: number;
	readonly select?: (item: Readonly<Item>) => never;
	readonly extractor?: Extractor<never, never>;
}

export interface WeightedOptions {
	readonly threshold?: number;
}

/** Weighted sum combinator normalizing over applicable (non-skipped) weights. */
export function weighted<Item = unknown>(
	entries:
		| readonly WeightedEntry<NoInfer<Item>>[]
		| Readonly<Record<string, WeightedEntry<NoInfer<Item>>>>,
	options: WeightedOptions = {},
): FieldMatcher<Item, ReadonlyMap<string, ChildPreparationState>> {
	const explicitThreshold = options.threshold !== undefined;
	const threshold = assertThreshold(options.threshold ?? 0.5);
	const list: Array<readonly [string, WeightedEntry<Item>]> = Array.isArray(
		entries,
	)
		? entries.map((entry, index) => [entry.name ?? String(index), entry])
		: Object.entries(entries);
	if (list.length === 0) {
		throw new MatcherConfigError("weighted requires at least one entry");
	}
	const normalized = list.map(([key, entry]) => {
		validateWeight(entry.weight, `weighted entry ${JSON.stringify(key)}`);
		return normalizeFeatureEntry(key, entry, entry.weight);
	});
	if (normalized.every((entry) => (entry.weight ?? 0) === 0)) {
		throw new MatcherConfigError(
			"weighted requires at least one positive weight",
		);
	}

	const createFromEntries = (bound: readonly NormalizedEntry[]) =>
		buildRecordComposite<Item>(
			"features",
			bound,
			(item) => item,
			{
				threshold,
				explicitThreshold,
				useWeights: true,
			},
			createFromEntries as (b: readonly NormalizedEntry[]) => AnyFieldMatcher,
		);

	return createFromEntries(normalized);
}

export interface AnyOfOptions {
	readonly threshold?: number;
}

/** Disjunctive OR combinator taking the maximum score across applicable
 * branches (ignoring `notApplicable` branches). */
export function anyOf<Item = unknown>(
	matchers: readonly InputFieldMatcher<NoInfer<Item>>[],
	options: AnyOfOptions = {},
): FieldMatcher<Item, ReadonlyMap<string, ChildPreparationState>> {
	if (!Array.isArray(matchers) || matchers.length === 0) {
		throw new MatcherConfigError("anyOf requires at least one matcher");
	}
	const explicitThreshold = options.threshold !== undefined;
	const explicitThresholdValue = explicitThreshold
		? assertThreshold(options.threshold as number)
		: undefined;
	const normalized = matchers.map((matcher, index) => {
		assertBrandedMatcher(matcher, `anyOf[${index}]`);
		return {
			key: String(index),
			matcher: matcher as unknown as AnyFieldMatcher,
		};
	});

	const createFromEntries = (
		entries: readonly NormalizedEntry[],
	): FieldMatcher<Item, ReadonlyMap<string, ChildPreparationState>> => {
		const anyPrepare = entries.some(
			(entry) => typeof entry.matcher.prepare === "function",
		);
		const prepare:
			| PrepareExtractedValues<Item, ReadonlyMap<string, ChildPreparationState>>
			| undefined = anyPrepare
			? async (items) => {
					const uniqueValues = [...new Set(items)];
					const states = new Map<string, ChildPreparationState>();
					for (const entry of entries) {
						if (typeof entry.matcher.prepare === "function") {
							const prepared = await entry.matcher.prepare(
								uniqueValues as never,
							);
							states.set(entry.key, { prepared, values: uniqueValues });
						}
					}
					return states;
				}
			: undefined;

		const compareDetailed = (
			left: Item,
			right: Item,
			context: FieldMatchContext<
				ReadonlyMap<string, ChildPreparationState>,
				Item
			>,
		): DetailedMatchResult => {
			const featuresRecord: Record<string, MatchFeatureResult> = {};
			const evaluated: Array<{
				key: string;
				result: DetailedMatchResult;
			}> = [];
			for (const entry of entries) {
				const result = compareWithOptionalDetails(
					entry.matcher,
					left,
					right,
					childContextFrom(context?.prepared?.get(entry.key)),
				);
				featuresRecord[entry.key] = {
					name: entry.key,
					score: result.score,
					threshold: result.threshold,
					passed: result.passed,
					...(result.notApplicable ? { notApplicable: true } : {}),
				};
				evaluated.push({ key: entry.key, result });
			}
			const applicable = evaluated.filter((item) => !item.result.notApplicable);
			if (applicable.length === 0) {
				return {
					score: 1,
					threshold: explicitThresholdValue ?? 1,
					passed: true,
					notApplicable: true,
					features: featuresRecord,
				};
			}
			const score = Math.max(...applicable.map((item) => item.result.score));
			if (explicitThresholdValue !== undefined) {
				return {
					score,
					threshold: explicitThresholdValue,
					passed: score >= explicitThresholdValue,
					features: featuresRecord,
				};
			}
			const passedBranches = applicable.filter((item) => item.result.passed);
			const anyPassed = passedBranches.length > 0;
			const threshold = anyPassed
				? Math.min(...passedBranches.map((item) => item.result.threshold))
				: Math.max(...applicable.map((item) => item.result.threshold));
			return {
				score,
				threshold,
				passed: anyPassed,
				features: featuresRecord,
			};
		};

		const children = entries
			.map((entry) => descriptorOf(entry.matcher))
			.filter((desc): desc is FactoryDescriptor => desc !== undefined);

		const built: FieldMatcher<
			Item,
			ReadonlyMap<string, ChildPreparationState>
		> = {
			[fieldMatcherBrand]: true,
			...(prepare === undefined ? {} : { prepare }),
			compare: (left, right, context) =>
				stripFeatures(compareDetailed(left, right, context)),
			compareDetailed,
			bind: (resources) =>
				createFromEntries(
					entries.map((entry) => ({
						...entry,
						matcher: bindMatcher(
							entry.matcher as unknown as FieldMatcher<unknown>,
							resources,
						) as unknown as AnyFieldMatcher,
					})),
				),
		};

		return registerCombinator(
			built,
			createFactoryDescriptor(
				"anyOf",
				explicitThresholdValue === undefined
					? {}
					: { threshold: explicitThresholdValue },
				explicitThreshold ? true : undefined,
				children.length > 0 ? { children } : undefined,
			),
			{
				hasDeferred: () =>
					entries.some((entry) => hasDeferredMatcher(entry.matcher)),
				bind: (resources) =>
					createFromEntries(
						entries.map((entry) => ({
							...entry,
							matcher: bindMatcher(
								entry.matcher as unknown as FieldMatcher<unknown>,
								resources,
							) as unknown as AnyFieldMatcher,
						})),
					) as unknown as AnyFieldMatcher,
			},
		);
	};

	return createFromEntries(normalized);
}

export interface ObjectMatcherOptions {
	readonly threshold?: number;
	readonly nullish?: NullishPolicy;
	readonly weights?: Readonly<Record<string, number>>;
}

/** Structural object matcher comparing each declared property against its
 * corresponding field matcher. */
export function objectMatcher<
	Shape extends Record<string, unknown> = Record<string, unknown>,
>(
	fields: {
		readonly [Key in keyof Shape & string]?: FeatureEntry<Shape[Key]>;
	},
	options: ObjectMatcherOptions = {},
): FieldMatcher<Shape, ReadonlyMap<string, ChildPreparationState>> {
	if (!fields || typeof fields !== "object") {
		throw new MatcherConfigError("objectMatcher requires a field map");
	}
	const rawEntries = Object.entries(fields).filter(
		(pair): pair is [string, FeatureEntry<unknown>] => pair[1] !== undefined,
	);
	if (rawEntries.length === 0) {
		throw new MatcherConfigError("objectMatcher requires at least one field");
	}
	const explicitThreshold = options.threshold !== undefined;
	const threshold = explicitThreshold
		? assertThreshold(options.threshold as number)
		: undefined;
	const nullish = assertNullishPolicy(options.nullish);
	const normalized = rawEntries.map(([key, entry]) => {
		const weightOverride = options.weights?.[key];
		if (weightOverride !== undefined) {
			validateWeight(weightOverride, `object field ${JSON.stringify(key)}`);
		}
		const item = normalizeFeatureEntry(key, entry, weightOverride);
		if (item.weight !== undefined) {
			validateWeight(item.weight, `object field ${JSON.stringify(key)}`);
		}
		return item;
	});
	const useWeights = normalized.some((entry) => entry.weight !== undefined);
	if (useWeights && normalized.every((entry) => (entry.weight ?? 1) === 0)) {
		throw new MatcherConfigError(
			"objectMatcher with weights requires at least one positive weight",
		);
	}

	const createFromEntries = (
		entries: readonly NormalizedEntry[],
	): FieldMatcher<Shape, ReadonlyMap<string, ChildPreparationState>> =>
		buildRecordComposite<Shape>(
			"object",
			entries,
			(item, key) =>
				item !== null && item !== undefined && typeof item === "object"
					? (item as Record<string, unknown>)[key]
					: undefined,
			{
				threshold,
				explicitThreshold,
				useWeights,
				nullish: options.nullish === undefined ? undefined : nullish,
			},
			createFromEntries as (
				bound: readonly NormalizedEntry[],
			) => AnyFieldMatcher,
		);

	return createFromEntries(normalized);
}

/** Kuhn–Munkres / Hungarian algorithm for maximum-weight bipartite matching
 * over a non-negative `rows x cols` weight matrix. When `rowAssignments` is
 * supplied, fills `rowAssignments[row]` with the matched column index (or `-1`
 * when unmatched or only paired on a zero-weight edge). */
export function maxWeightBipartiteMatch(
	weights: readonly (readonly number[])[],
	rowAssignments?: number[],
): number {
	const rows = weights.length;
	if (rowAssignments) {
		rowAssignments.length = rows;
		rowAssignments.fill(-1);
	}
	if (rows === 0) return 0;
	const cols = weights[0]?.length ?? 0;
	if (cols === 0) return 0;
	const n = Math.max(rows, cols);
	let maxWeight = 0;
	for (let i = 0; i < rows; i += 1) {
		for (let j = 0; j < cols; j += 1) {
			const w = Math.max(0, weights[i][j]);
			if (w > maxWeight) maxWeight = w;
		}
	}

	const u = new Float64Array(n + 1);
	const v = new Float64Array(n + 1);
	const p = new Int32Array(n + 1);
	const way = new Int32Array(n + 1);

	for (let i = 1; i <= n; i += 1) {
		p[0] = i;
		let j0 = 0;
		const minv = new Float64Array(n + 1).fill(Number.POSITIVE_INFINITY);
		const used = new Uint8Array(n + 1);
		do {
			used[j0] = 1;
			const i0 = p[j0];
			let delta = Number.POSITIVE_INFINITY;
			let j1 = 0;
			for (let j = 1; j <= n; j += 1) {
				if (!used[j]) {
					const w =
						i0 <= rows && j <= cols ? Math.max(0, weights[i0 - 1][j - 1]) : 0;
					const cur = maxWeight - w - u[i0] - v[j];
					if (cur < minv[j]) {
						minv[j] = cur;
						way[j] = j0;
					}
					if (minv[j] < delta) {
						delta = minv[j];
						j1 = j;
					}
				}
			}
			for (let j = 0; j <= n; j += 1) {
				if (used[j]) {
					u[p[j]] += delta;
					v[j] -= delta;
				} else {
					minv[j] -= delta;
				}
			}
			j0 = j1;
		} while (p[j0] !== 0);
		do {
			const j1 = way[j0];
			p[j0] = p[j1];
			j0 = j1;
		} while (j0 !== 0);
	}

	let total = 0;
	for (let j = 1; j <= n; j += 1) {
		const i = p[j];
		if (i >= 1 && i <= rows && j <= cols) {
			const w = Math.max(0, weights[i - 1][j - 1]);
			total += w;
			if (rowAssignments && w > 0) {
				rowAssignments[i - 1] = j - 1;
			}
		}
	}
	return total;
}

export type ArrayMatcherMode = "bipartite" | "any" | "all" | "ordered";

export interface ArrayMatcherOptions {
	readonly mode?: ArrayMatcherMode;
	readonly threshold?: number;
	readonly nullish?: NullishPolicy;
	readonly emptyMatch?: boolean;
}

/** Compare arrays of elements using `"bipartite"` (Hungarian max-weight),
 * `"any"`, `"all"`, or `"ordered"` semantics. Flattens and batches all element
 * `.prepare` calls into a single pass. */
export function arrayMatcher<Element = unknown, Prepared = unknown>(
	elementMatcher: FieldMatcher<Element, Prepared>,
	options: ArrayMatcherOptions = {},
): FieldMatcher<readonly Element[], ChildPreparationState | undefined> {
	assertBrandedMatcher(elementMatcher, "arrayMatcher elementMatcher");
	const mode: ArrayMatcherMode = options.mode ?? "bipartite";
	if (
		mode !== "bipartite" &&
		mode !== "any" &&
		mode !== "all" &&
		mode !== "ordered"
	) {
		throw new MatcherConfigError(
			`arrayMatcher mode is invalid; received ${String(mode)}`,
		);
	}
	const explicitThreshold = options.threshold !== undefined;
	const defaultThreshold = mode === "ordered" || mode === "all" ? 1 : 0.5;
	const threshold = assertThreshold(options.threshold ?? defaultThreshold);
	const nullish = assertNullishPolicy(options.nullish);
	const emptyMatch = options.emptyMatch ?? true;
	const childDescriptor = descriptorOf(elementMatcher);

	const prepare:
		| PrepareExtractedValues<
				readonly Element[],
				ChildPreparationState | undefined
		  >
		| undefined = elementMatcher.prepare
		? async (arrays) => {
				const uniqueElements: Element[] = [];
				const seen = new Set<Element>();
				for (const array of arrays) {
					if (!Array.isArray(array)) continue;
					for (const element of array) {
						if (!seen.has(element)) {
							seen.add(element);
							uniqueElements.push(element);
						}
					}
				}
				const prepared = await elementMatcher.prepare?.(uniqueElements);
				return { prepared, values: uniqueElements };
			}
		: undefined;

	const compareDetailed = (
		left: readonly Element[],
		right: readonly Element[],
		context: FieldMatchContext<
			ChildPreparationState | undefined,
			readonly Element[]
		>,
	): DetailedMatchResult => {
		const nullishResult = resolveNullishComparison(
			left,
			right,
			threshold,
			nullish,
		);
		if (nullishResult) return nullishResult;

		if (!Array.isArray(left) || !Array.isArray(right)) {
			return { score: 0, threshold, passed: false };
		}
		if (left.length === 0 && right.length === 0) {
			return emptyMatch
				? { score: 1, threshold, passed: 1 >= threshold }
				: { score: 0, threshold, passed: false };
		}
		if (left.length === 0 || right.length === 0) {
			return { score: 0, threshold, passed: false };
		}

		const childCtx = childContextFrom(context?.prepared);
		const element = elementMatcher as unknown as AnyFieldMatcher;
		const rows = left.length;
		const cols = right.length;
		const maxLen = Math.max(rows, cols);

		if (mode === "ordered") {
			const minLen = Math.min(rows, cols);
			let sum = 0;
			let applicableCount = 0;
			for (let i = 0; i < minLen; i += 1) {
				const res = compareWithOptionalDetails(
					element,
					left[i],
					right[i],
					childCtx,
				);
				if (!res.notApplicable) {
					sum += Math.max(0, res.score);
					applicableCount += 1;
				}
			}
			if (applicableCount === 0 && rows === cols) {
				return { score: 1, threshold, passed: true, notApplicable: true };
			}
			const denominator = applicableCount + (maxLen - minLen);
			const score = sum / denominator;
			return { score, threshold, passed: score >= threshold };
		}

		const matrix: DetailedMatchResult[][] = [];
		let applicablePairs = 0;
		for (let i = 0; i < rows; i += 1) {
			const row: DetailedMatchResult[] = [];
			for (let j = 0; j < cols; j += 1) {
				const res = compareWithOptionalDetails(
					element,
					left[i],
					right[j],
					childCtx,
				);
				if (!res.notApplicable) applicablePairs += 1;
				row.push(res);
			}
			matrix.push(row);
		}
		if (applicablePairs === 0) {
			return { score: 1, threshold, passed: true, notApplicable: true };
		}

		if (mode === "bipartite") {
			const applicableRows = matrix.filter((row) =>
				row.some((cell) => !cell.notApplicable),
			).length;
			let applicableCols = 0;
			for (let j = 0; j < cols; j += 1) {
				if (matrix.some((row) => !row[j]?.notApplicable)) {
					applicableCols += 1;
				}
			}
			const denominator = Math.max(applicableRows, applicableCols);
			const weights = matrix.map((row) =>
				row.map((cell) => (cell.notApplicable ? 0 : Math.max(0, cell.score))),
			);
			const totalWeight = maxWeightBipartiteMatch(weights);
			const score = Math.min(1, totalWeight / denominator);
			return { score, threshold, passed: score >= threshold };
		}

		if (mode === "any") {
			const applicableCells = matrix
				.flat()
				.filter((cell) => !cell.notApplicable);
			const bestScore = Math.max(...applicableCells.map((cell) => cell.score));
			if (explicitThreshold) {
				return {
					score: bestScore,
					threshold,
					passed: bestScore >= threshold,
				};
			}
			const passing = applicableCells.filter((cell) => cell.passed);
			const anyPassed = passing.length > 0;
			const gateThreshold = anyPassed
				? Math.min(...passing.map((cell) => cell.threshold))
				: Math.max(...applicableCells.map((cell) => cell.threshold));
			return {
				score: bestScore,
				threshold: gateThreshold,
				passed: anyPassed,
			};
		}

		// mode === "all": every element on both sides must match at least one counterpart.
		const bestPerRow: number[] = [];
		const passedPerRow: boolean[] = [];
		const rowGateThresholds: number[] = [];
		for (let i = 0; i < rows; i += 1) {
			const applicableRow = matrix[i].filter((cell) => !cell.notApplicable);
			if (applicableRow.length === 0) continue;
			const best = Math.max(...applicableRow.map((cell) => cell.score));
			const passing = applicableRow.filter((cell) => cell.passed);
			bestPerRow.push(best);
			passedPerRow.push(passing.length > 0);
			rowGateThresholds.push(
				passing.length > 0
					? Math.min(...passing.map((cell) => cell.threshold))
					: Math.max(...applicableRow.map((cell) => cell.threshold)),
			);
		}
		const bestPerCol: number[] = [];
		const passedPerCol: boolean[] = [];
		const colGateThresholds: number[] = [];
		for (let j = 0; j < cols; j += 1) {
			const applicableCol = matrix
				.map((row) => row[j])
				.filter((cell) => !cell.notApplicable);
			if (applicableCol.length === 0) continue;
			const best = Math.max(...applicableCol.map((cell) => cell.score));
			const passing = applicableCol.filter((cell) => cell.passed);
			bestPerCol.push(best);
			passedPerCol.push(passing.length > 0);
			colGateThresholds.push(
				passing.length > 0
					? Math.min(...passing.map((cell) => cell.threshold))
					: Math.max(...applicableCol.map((cell) => cell.threshold)),
			);
		}

		const allBest = [...bestPerRow, ...bestPerCol];
		const score = Math.min(...allBest);
		if (explicitThreshold) {
			return { score, threshold, passed: score >= threshold };
		}
		const allPassed = [...passedPerRow, ...passedPerCol].every(Boolean);
		const allThresholds = [...rowGateThresholds, ...colGateThresholds];
		const failingThresholds = [
			...rowGateThresholds.filter((_, idx) => !passedPerRow[idx]),
			...colGateThresholds.filter((_, idx) => !passedPerCol[idx]),
		];
		const gateThreshold = allPassed
			? Math.min(...allThresholds)
			: Math.max(...failingThresholds);
		return { score, threshold: gateThreshold, passed: allPassed };
	};

	const built: FieldMatcher<
		readonly Element[],
		ChildPreparationState | undefined
	> = {
		[fieldMatcherBrand]: true,
		...(prepare === undefined ? {} : { prepare }),
		compare: (left, right, context) =>
			stripFeatures(compareDetailed(left, right, context)),
		compareDetailed,
		bind: (resources) =>
			arrayMatcher(bindMatcher(elementMatcher, resources), options),
	};

	return registerCombinator(
		built,
		createFactoryDescriptor(
			"array",
			{
				mode,
				threshold,
				...(options.nullish === undefined ? {} : { nullish }),
				...(options.emptyMatch === undefined ? {} : { emptyMatch }),
			},
			explicitThreshold,
			childDescriptor ? { children: [childDescriptor] } : undefined,
		),
		{
			hasDeferred: () => hasDeferredMatcher(elementMatcher),
			bind: (resources) =>
				arrayMatcher(
					bindMatcher(elementMatcher, resources),
					options,
				) as unknown as AnyFieldMatcher,
		},
	);
}

function unwrapDescriptorThreshold(
	descriptor: FactoryDescriptor | undefined,
): number | undefined {
	let current = descriptor;
	while (current) {
		if (typeof current.options.threshold === "number") {
			return current.options.threshold;
		}
		if (
			(current.factory === "by" || current.factory === "withNullish") &&
			Array.isArray(current.children) &&
			current.children.length === 1
		) {
			current = current.children[0];
			continue;
		}
		break;
	}
	return undefined;
}

/** Override the nullish policy of any `FieldMatcher` without mutating it. */
export function withNullish<Extracted, Prepared = unknown>(
	policy: NullishPolicy,
	matcher: FieldMatcher<Extracted, Prepared>,
): FieldMatcher<Extracted, Prepared> {
	const resolvedPolicy = assertNullishPolicy(policy);
	assertBrandedMatcher(matcher, "withNullish matcher");
	const childDescriptor = descriptorOf(matcher);
	const fallbackThreshold = unwrapDescriptorThreshold(childDescriptor) ?? 1;

	const compareDetailed = (
		left: Extracted,
		right: Extracted,
		context: FieldMatchContext<Prepared, Extracted>,
	): DetailedMatchResult => {
		if (isNullish(left) || isNullish(right)) {
			return resolveNullishComparison(
				left,
				right,
				fallbackThreshold,
				resolvedPolicy,
			) as DetailedMatchResult;
		}
		return compareWithOptionalDetails(
			matcher as unknown as AnyFieldMatcher,
			left,
			right,
			context as FieldMatchContext<unknown, unknown>,
		);
	};

	const built: FieldMatcher<Extracted, Prepared> = {
		[fieldMatcherBrand]: true,
		...(matcher.prepare === undefined ? {} : { prepare: matcher.prepare }),
		compare: (left, right, context) =>
			stripFeatures(compareDetailed(left, right, context)),
		compareDetailed,
		bind: (resources) =>
			withNullish(resolvedPolicy, bindMatcher(matcher, resources)),
	};

	return registerCombinator(
		built,
		createFactoryDescriptor(
			"withNullish",
			{ nullish: resolvedPolicy, threshold: fallbackThreshold },
			undefined,
			childDescriptor ? { children: [childDescriptor] } : undefined,
		),
		{
			hasDeferred: () => hasDeferredMatcher(matcher),
			bind: (resources) =>
				withNullish(
					resolvedPolicy,
					bindMatcher(matcher, resources),
				) as unknown as AnyFieldMatcher,
		},
	);
}
