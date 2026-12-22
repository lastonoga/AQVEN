/** Runtime brands prevent accidentally treating arbitrary functions as prepared
 * matcher/extractor implementations while keeping the call signatures small. */
export const fieldExtractorBrand = Symbol.for("@aqven/matching/FieldExtractor");
export const fieldMatcherBrand = Symbol.for("@aqven/matching/FieldMatcher");
export const factoryDescriptorBrand = Symbol.for(
	"@aqven/matching/FactoryDescriptor",
);

export type FactoryOptionValue = string | number | boolean;

export interface FactoryDescriptorEntry {
	readonly key?: string;
	readonly weight?: number;
	readonly descriptor?: FactoryDescriptor;
	readonly source?: string;
}

/** JSON-safe semantic factory identity. Runtime resources deliberately have no
 * representation here; thresholdExplicit distinguishes omitted defaults from
 * explicitly supplied thresholds. */
export interface FactoryDescriptor<Factory extends string = string> {
	readonly factory: Factory;
	readonly options: Readonly<Record<string, FactoryOptionValue>>;
	readonly thresholdExplicit?: boolean;
	readonly children?:
		| Readonly<Record<string, FactoryDescriptor>>
		| readonly FactoryDescriptor[];
	readonly entries?: readonly FactoryDescriptorEntry[];
}

export type MatchDescriptor<Factory extends string = string> =
	FactoryDescriptor<Factory>;

/** Read-only descriptor query for branded factory matchers and extractors.
 * Returns `undefined` when the value has no valid `FactoryDescriptor` brand. */
export function factoryProvenance(
	value: unknown,
): FactoryDescriptor | undefined {
	if (
		(typeof value !== "object" || value === null) &&
		typeof value !== "function"
	) {
		return undefined;
	}
	const descriptor = (value as { readonly [factoryDescriptorBrand]?: unknown })[
		factoryDescriptorBrand
	];
	if (
		typeof descriptor !== "object" ||
		descriptor === null ||
		Array.isArray(descriptor) ||
		typeof (descriptor as { factory?: unknown }).factory !== "string"
	) {
		return undefined;
	}
	return descriptor as FactoryDescriptor;
}

/** Read-only query verifying a value is a factory-produced matcher. */
export function isFactoryMatcher(value: unknown): value is AnyFieldMatcher {
	return (
		typeof value === "object" &&
		value !== null &&
		(value as { readonly [fieldMatcherBrand]?: unknown })[fieldMatcherBrand] ===
			true &&
		typeof (value as { compare?: unknown }).compare === "function" &&
		factoryProvenance(value) !== undefined
	);
}

/** @internal Built-ins attach one deeply frozen, non-writable descriptor. */
export function createFactoryDescriptor<Factory extends string>(
	factory: Factory,
	options: FactoryDescriptor["options"] = {},
	thresholdExplicit?: boolean,
	extra?: {
		readonly children?: FactoryDescriptor["children"];
		readonly entries?: FactoryDescriptor["entries"];
	},
): FactoryDescriptor<Factory> {
	return Object.freeze({
		factory,
		options: Object.freeze({ ...options }),
		...(thresholdExplicit === undefined ? {} : { thresholdExplicit }),
		...(extra?.children === undefined ? {} : { children: extra.children }),
		...(extra?.entries === undefined ? {} : { entries: extra.entries }),
	});
}

/** @internal Descriptor identity is metadata, never an execution registry. */
export function attachFactoryDescriptor<
	Implementation extends object,
	Descriptor extends FactoryDescriptor,
>(
	implementation: Implementation,
	descriptor: Descriptor,
): Implementation & { readonly [factoryDescriptorBrand]: Descriptor } {
	Object.defineProperty(implementation, factoryDescriptorBrand, {
		value: descriptor,
		enumerable: false,
		writable: false,
		configurable: false,
	});
	return implementation as Implementation & {
		readonly [factoryDescriptorBrand]: Descriptor;
	};
}

export type MaybePromise<Value> = Value | Promise<Value>;

export type NullishPolicy = "mismatch" | "skip" | "bothNullMatch";

export type ClusteringPolicy =
	| "connected"
	| "complete"
	| { readonly mode: "bounded"; readonly maxSize: number };

export interface MatcherResources {
	readonly embedder?: unknown;
	readonly cache?: unknown;
}

/** All scores and thresholds must be finite. `passed` includes the equality
 * boundary: a comparison passes exactly when `score >= threshold`. */
export interface MatchResult {
	score: number;
	threshold: number;
	passed: boolean;
	notApplicable?: boolean;
}

export interface MatchFeatureResult extends MatchResult {
	readonly name?: string;
	readonly weight?: number;
	readonly leftValue?: unknown;
	readonly rightValue?: unknown;
}

export interface DetailedMatchResult extends MatchResult {
	readonly features?: Readonly<Record<string, MatchFeatureResult>>;
}

/** Context produced once per field from all unique extracted values. */
export interface FieldMatchContext<Prepared = unknown, Extracted = unknown> {
	/** Result of the matcher preparation hook. If the matcher has no hook, the
	 * extractor's preparation result is supplied instead. */
	prepared: Prepared;
	/** Unique extracted values in first-seen item order. */
	values: readonly Extracted[];
}

export type PrepareExtractedValues<Extracted, Prepared> = (
	values: readonly Extracted[],
) => MaybePromise<Prepared>;

/** Converts a selected raw value. Selection from Item is deliberately a field
 * adapter concern, not part of the extractor itself. */
export interface FieldExtractor<Value, Extracted = Value, Prepared = unknown> {
	(value: Value): Extracted;
	readonly [fieldExtractorBrand]: true;
	readonly [factoryDescriptorBrand]?: FactoryDescriptor;
	/** Optional batch hook. The merge engine supplies all unique extracted
	 * values in deterministic first-seen order. */
	readonly prepare?: PrepareExtractedValues<Extracted, Prepared>;
}

/** A custom extractor may be a plain function; batch preparation requires the
 * branded FieldExtractor form. Built-in factories always return the brand. */
export type Extractor<Value, Extracted = Value> =
	| FieldExtractor<Value, Extracted>
	| ((value: Value) => Extracted);

/** A synchronous comparator. Expensive batch work belongs in `prepare`, whose
 * result is passed back through FieldMatchContext. */
export interface FieldMatcher<Extracted, Prepared = unknown> {
	readonly [fieldMatcherBrand]: true;
	readonly [factoryDescriptorBrand]?: FactoryDescriptor;
	readonly prepare?: PrepareExtractedValues<Extracted, Prepared>;
	readonly compare: (
		left: Extracted,
		right: Extracted,
		context: FieldMatchContext<Prepared, Extracted>,
	) => MatchResult;
	readonly compareDetailed?: (
		left: Extracted,
		right: Extracted,
		context: FieldMatchContext<Prepared, Extracted>,
	) => DetailedMatchResult;
	readonly bind?: (
		resources: MatcherResources,
	) => FieldMatcher<Extracted, Prepared>;
}

export type BoundFieldMatcher<Extracted, Prepared = unknown> = FieldMatcher<
	Extracted,
	Prepared
>;

/** Concrete field declarations preserve the select -> extract -> compare value
 * relationship. `select` belongs to the patterns/config adapter; extractors and
 * matchers themselves never receive a whole Item unless that Item is the value. */
export interface FieldRule<
	Item = unknown,
	Value = unknown,
	Extracted = Value,
	Prepared = unknown,
> {
	readonly select?: (item: Readonly<Item>) => Value;
	readonly extractor?: Extractor<Value, Extracted>;
	readonly matcher: FieldMatcher<Extracted, Prepared>;
}

/** Variance-safe heterogeneous record boundary. `never` inputs accept every
 * concrete field without using `any`; the engine erases a rule only after this
 * boundary and validates all runtime outputs. */
export type AnyFieldExtractor = ((value: never) => unknown) & {
	readonly [fieldExtractorBrand]?: true;
	readonly prepare?: (values: readonly never[]) => MaybePromise<unknown>;
};

export interface AnyFieldMatcher {
	readonly [fieldMatcherBrand]: true;
	readonly prepare?: (values: readonly never[]) => MaybePromise<unknown>;
	compare(left: never, right: never, context: never): MatchResult;
	compareDetailed?(
		left: never,
		right: never,
		context: never,
	): DetailedMatchResult;
	bind?(resources: MatcherResources): AnyFieldMatcher;
}

export interface AnyFieldRule<Item = unknown> {
	readonly select?: (item: Readonly<Item>) => unknown;
	readonly extractor?: AnyFieldExtractor;
	readonly matcher: AnyFieldMatcher;
}

/** Structural field rule shape shared with `@aqven/runtime` stability rules. */
export interface FactoryFieldRule<Item = unknown> extends AnyFieldRule<Item> {
	readonly type?: undefined;
	readonly rule?: undefined;
	readonly extract?: undefined;
	readonly features?: undefined;
}

export type MergeFieldEntry<Item = unknown> =
	| AnyFieldRule<Item>
	| AnyFieldMatcher;

export type MergeFields<Item = unknown> = Readonly<
	Record<string, MergeFieldEntry<Item>>
>;

export interface ItemRef {
	index: number;
	writerId: string;
}

export interface IndexedItem<Item> extends ItemRef {
	item: Item;
}

export interface FieldComparisonValues {
	leftValue: unknown;
	rightValue: unknown;
	leftExtracted: unknown;
	rightExtracted: unknown;
	score: number;
	threshold: number;
	passed: boolean;
	notApplicable?: boolean;
}

export interface MatchRelation<_Item = unknown> {
	left: ItemRef;
	right: ItemRef;
	match: boolean;
	score: number;
	fields: Record<string, FieldComparisonValues>;
}

export interface MatchedGroup<Item> {
	groupId: string;
	items: readonly Item[];
	relations: readonly MatchRelation<Item>[];
}

export interface FieldMergeStats {
	comparisonCount: number;
	matchCount: number;
	meanScore: number;
	minScore: number;
	maxScore: number;
}

export interface MergeStats {
	inputCount: number;
	matchedItemCount: number;
	unmatchedItemCount: number;
	matchedGroupCount: number;
	comparisonCount: number;
	/** Fields with no comparisons have count/match/mean/min/max all equal to 0. */
	byField: Record<string, FieldMergeStats>;
}

export interface MergeResult<Item> {
	items: readonly IndexedItem<Item>[];
	comparisons: readonly MatchRelation<Item>[];
	matched: readonly MatchedGroup<Item>[];
	unmatched: readonly IndexedItem<Item>[];
	stats: MergeStats;
}

export type MergeStrategy<Item> = (
	items: readonly IndexedItem<Item>[],
) => MaybePromise<MergeResult<Item>>;

export interface MergeFieldsConfig<Item = unknown> {
	fields: MergeFields<Item>;
	clustering?: ClusteringPolicy;
	groupIdPrefix?: string;
	readonly includeComparisons?: boolean;
	strategy?: never;
}

export type MergeLogic<Item> =
	| MergeFieldsConfig<Item>
	| {
			fields?: never;
			clustering?: never;
			groupIdPrefix?: never;
			readonly includeComparisons?: never;
			strategy: MergeStrategy<Item>;
	  };

export interface MergeDiagnostics<Item> {
	stats: MergeStats;
	/** Included only when `includeComparisons: true` is set on `andMerge`.
	 * Standalone `mergeItems()` retains full `comparisons` unless
	 * `includeComparisons: false` is passed. */
	comparisons?: readonly MatchRelation<Item>[];
}

/** `merge` is reserved for engine diagnostics, even when an erased or
 * schema-transforming author supplied a colliding property at runtime. */
export type MergeOutput<OutputValue, Item> = OutputValue extends unknown
	? Omit<OutputValue, "merge"> & { merge: MergeDiagnostics<Item> }
	: never;
