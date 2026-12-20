import {
	type AnyFieldMatcher,
	type AnyFieldRule,
	type ClusteringPolicy,
	type Embedder,
	type EmbedderInput,
	type EmbeddingVectorCache,
	type FieldMatcher,
	type MatcherResources,
	type MergeDiagnostics,
	type MergeFieldEntry,
	type MergeFields,
	type MergeLogic,
	type MergeOutput,
	type MergeResult,
	type MergeStrategy,
	bindMatcher,
	fieldMatcherBrand,
	hasDeferredMatcher,
	mergeItems,
} from "@aqven/matching";
import { PatternConfigError, PatternContractError } from "./errors";

type OutputGuard<OutputValue> = [OutputValue] extends [object]
	? [Extract<OutputValue, readonly unknown[]>] extends [never]
		? [Extract<OutputValue, (...args: never[]) => unknown>] extends [never]
			? unknown
			: never
		: never
	: never;

/** Materializers expose their raw return without an intersection. andMerge
 * resolves it once and applies the existing object/key validation witness. */
export type OutputMaterializer<Item, OutputValue extends object> = (
	result: MergeResult<Item>,
) => OutputValue;

export interface OutputSchema<OutputValue extends object> {
	parse(input: unknown): OutputValue;
}

export interface OutputByIdOptions<Item, OutputValue extends object> {
	by: keyof Item | ((item: Readonly<Item>) => string);
	schema: OutputSchema<OutputValue>;
}

type SelectedValue<Item, Rule> = Rule extends { select?: unknown }
	? Extract<Rule["select"], (item: Readonly<Item>) => unknown> extends (
			item: Readonly<Item>,
		) => infer Value
		? Value
		: Item
	: Item;
type ExtractorOf<Rule> = Rule extends { extractor?: unknown }
	? Extract<Rule["extractor"], (value: never) => unknown>
	: never;
type ExtractorInput<Item, Rule> = [ExtractorOf<Rule>] extends [never]
	? SelectedValue<Item, Rule>
	: ExtractorOf<Rule> extends (value: infer Input) => unknown
		? Input
		: SelectedValue<Item, Rule>;
type ExtractedValue<Item, Rule> = [ExtractorOf<Rule>] extends [never]
	? SelectedValue<Item, Rule>
	: ExtractorOf<Rule> extends (value: never) => infer Extracted
		? Extracted
		: SelectedValue<Item, Rule>;
type MatcherInputs<Rule> = Rule extends {
	matcher: {
		compare(
			left: infer Left,
			right: infer Right,
			context: infer _Context,
		): unknown;
	};
}
	? { left: Left; right: Right }
	: Rule extends {
				readonly [fieldMatcherBrand]: true;
				compare(
					left: infer Left,
					right: infer Right,
					context: infer _Context,
				): unknown;
			}
		? { left: Left; right: Right }
		: { left: unknown; right: unknown };
type MatcherInput<Rule> = MatcherInputs<Rule> extends {
	left: infer Left;
	right: infer Right;
}
	? [Left] extends [Right]
		? [Right] extends [Left]
			? Left
			: never
		: never
	: never;
type CorrelatedField<Item, Rule> = Rule extends AnyFieldRule<Item>
	? SelectedValue<Item, Rule> extends ExtractorInput<Item, Rule>
		? ExtractedValue<Item, Rule> extends MatcherInput<Rule>
			? Rule
			: never
		: never
	: Rule extends AnyFieldMatcher
		? Readonly<Item> extends MatcherInput<Rule>
			? Rule
			: never
		: never;
type CorrelatedFields<Item, Fields> = {
	[Name in keyof Fields]: CorrelatedField<Item, Fields[Name]>;
};

export type MergeConfigInput<
	Item,
	OutputValue extends object = MergeResult<Item>,
> = {
	id: string;
	includeComparisons?: boolean;
	output?: OutputMaterializer<Item, OutputValue | Promise<OutputValue>>;
} & (
	| {
			fields: Readonly<Record<string, FieldInferenceContext<Item>>>;
			clustering?: ClusteringPolicy;
			groupIdPrefix?: string;
			strategy?: never;
	  }
	| {
			fields?: never;
			clustering?: never;
			groupIdPrefix?: never;
			strategy: MergeStrategy<Item>;
	  }
);

interface UniversalFieldMatcher {
	readonly [fieldMatcherBrand]: true;
	readonly prepare?: (values: readonly unknown[]) => unknown;
	readonly compare: (
		left: unknown,
		right: unknown,
		context: never,
	) => {
		score: number;
		threshold: number;
		passed: boolean;
	};
}
interface UniversalFieldRule<Item> {
	readonly select?: (item: Readonly<Item>) => unknown;
	readonly extractor?: (value: unknown) => unknown;
	readonly matcher: NoInfer<UniversalFieldMatcher>;
}
export type UniversalMergeFields<Item> = Readonly<
	Record<string, UniversalFieldRule<Item> | NoInfer<UniversalFieldMatcher>>
>;

/** Broad annotations intentionally accept only universally safe unknown-valued
 * fields. Use `satisfies MergeConfigInput<Item>` to preserve concrete field
 * extractors/matchers for full correlation at the merge call. */
export type AndMergeConfig<
	Item,
	OutputValue extends object = MergeResult<Item>,
> = {
	id: string;
	includeComparisons?: boolean;
	output?: OutputMaterializer<Item, OutputValue | Promise<OutputValue>>;
} & (
	| {
			fields: UniversalMergeFields<Item>;
			clustering?: ClusteringPolicy;
			groupIdPrefix?: string;
			strategy?: never;
	  }
	| {
			fields?: never;
			clustering?: never;
			groupIdPrefix?: never;
			strategy: MergeStrategy<Item>;
	  }
);

export type FieldInferenceContext<Item> =
	| {
			select?: (item: Readonly<Item>) => unknown;
			extractor?: unknown;
			matcher: {
				readonly [fieldMatcherBrand]: true;
				compare: unknown;
			};
	  }
	| {
			readonly [fieldMatcherBrand]: true;
			compare: unknown;
	  };

type InvalidFieldNames<Item, Fields> = {
	[Name in keyof Fields]: [CorrelatedField<Item, Fields[Name]>] extends [never]
		? Name
		: never;
}[keyof Fields];
/** Valid calls need no extra argument. A mismatched field requires `never`. */
export type ValidateCorrelatedFields<Item, Fields> = [
	InvalidFieldNames<Item, Fields>,
] extends [never]
	? []
	: [never];

type OptionalOutputValidation<
	Item,
	Config,
	OutputValue extends object = MergeResult<Item>,
> = "output" extends keyof Config
	? Config extends { output: unknown }
		? []
		: NonNullable<
					Config extends { output?: infer Materializer } ? Materializer : never
				> extends OutputMaterializer<Item, OutputValue | Promise<OutputValue>>
			? []
			: [never]
	: [];
type FieldConfigValidation<Item, Config> = Config extends {
	fields: infer Fields;
}
	? { fields: Fields & CorrelatedFields<Item, Fields> }
	: unknown;
type MergeKeyValidation<Output> = Output extends unknown
	? "merge" extends keyof Output
		? [never]
		: []
	: never;
export type MergeOutputValidation<Output> = [
	OutputGuard<Awaited<Output>>,
] extends [never]
	? [never]
	: MergeKeyValidation<Awaited<Output>>;
type OptionalOutputConfigValidation<
	Item,
	Config,
	OutputValue extends object,
> = [OptionalOutputValidation<Item, Config, OutputValue>] extends [never]
	? { output: never }
	: unknown;
export type MergeConfigValidation<
	Item,
	Config,
	OutputValue extends object,
> = FieldConfigValidation<Item, Config> &
	OptionalOutputConfigValidation<Item, Config, OutputValue>;

export type MergeOutputRequirement<Item, OutputValue extends object> = {
	output?: OutputMaterializer<Item, OutputValue | Promise<OutputValue>>;
} & ([OutputValue] extends [MergeResult<Item>]
	? unknown
	: {
			output: unknown;
		});

export type MergeItem<Current> = Current extends readonly (infer Item)[]
	? Item
	: never;

export type MergeItemFrom<Current, Config> = Config extends {
	items: (context: never) => infer ItemsResult;
}
	? Awaited<ItemsResult> extends readonly (infer Item)[]
		? Item
		: never
	: MergeItem<Current>;

/** The non-array branch is never, so a DivergentResult (or any other object)
 * must be explicitly normalized by andThen (or via config.items) before andMerge is callable. */
export type AndMergeConfigFor<Current, OutputValue extends object> = [
	Current,
] extends [readonly unknown[]]
	? MergeConfigInput<MergeItem<Current>, OutputValue>
	: never;

export type AndMergeInputConfig<
	Current,
	Item,
	OutputValue extends object,
	Context,
> = [Current] extends [readonly unknown[]]
	? MergeConfigInput<MergeItem<Current>, OutputValue>
	: {
			id: string;
			includeComparisons?: boolean;
			items: (context: Context) => readonly Item[] | Promise<readonly Item[]>;
		} & (
			| {
					fields: Readonly<
						Record<string, FieldInferenceContext<NoInfer<Item>>>
					>;
					clustering?: ClusteringPolicy;
					strategy?: never;
			  }
			| {
					fields?: never;
					clustering?: never;
					strategy: MergeStrategy<NoInfer<Item>>;
			  }
		);

/** Canonical inference rule: a required config.output determines resolved O;
 * without output, the real output is the complete MergeResult<Item>. */
export type MergeResolvedOutput<Config, Item> = [Config] extends [never]
	? MergeResult<Item>
	: Config extends { output: infer Materializer }
		? [Materializer] extends [never]
			? MergeResult<Item>
			: Materializer extends (result: MergeResult<Item>) => infer Output
				? Awaited<Output> extends object
					? Awaited<Output>
					: never
				: never
		: MergeResult<Item>;

export type MergeCurrent<Current, OutputValue extends object> = [
	Current,
] extends [readonly unknown[]]
	? MergeOutput<Awaited<OutputValue>, MergeItem<Current>>
	: never;

/** Schema-validated mechanical projection. Matched groups come first in engine
 * order, followed by one single-item component per unmatched input. */
export function outputById<Item, OutputValue extends object>(
	options: OutputByIdOptions<Item, OutputValue>,
	..._validation: MergeOutputValidation<NoInfer<OutputValue>>
): OutputMaterializer<Item, OutputValue> {
	if (
		!options ||
		(typeof options.by !== "function" &&
			!["string", "number", "symbol"].includes(typeof options.by))
	) {
		throw new PatternConfigError("outputById requires an Item key or selector");
	}
	if (typeof options.schema?.parse !== "function") {
		throw new PatternConfigError("outputById requires schema.parse");
	}
	const idOf = (item: Item, label: string): string => {
		const selected: unknown =
			typeof options.by === "function"
				? options.by(item)
				: (item as unknown as Record<PropertyKey, unknown>)[options.by];
		if (typeof selected !== "string") {
			throw new PatternContractError(
				`${label} selected by output.by must be a string`,
			);
		}
		return selected;
	};
	return (result) => {
		const components: Array<{ id: string; items: Item[] }> = [];
		for (const [index, group] of result.matched.entries()) {
			const first = group.items[0];
			if (first === undefined) {
				throw new PatternContractError(
					`matched group ${index} cannot be materialized empty`,
				);
			}
			components.push({
				id: idOf(first, `matched group ${index}`),
				items: [...group.items],
			});
		}
		for (const unmatched of result.unmatched) {
			components.push({
				id: idOf(unmatched.item, `unmatched item ${unmatched.index}`),
				items: [unmatched.item],
			});
		}
		return options.schema.parse({ components });
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonblank(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

/** Reject values JSON artifacts would coerce, drop, or fail to serialize. */
function assertJsonDurable(value: unknown, label: string): void {
	const active = new WeakSet<object>();
	const pathSegments: Array<string | number> = [];
	const formatPath = (): string => {
		let out = label;
		for (let i = 0; i < pathSegments.length; i += 1) {
			const seg = pathSegments[i] as string | number;
			out += typeof seg === "number" ? `[${seg}]` : `.${seg}`;
		}
		return out;
	};
	const fail = (reason: string): never => {
		throw new PatternContractError(
			`${label} is not JSON-durable: ${reason} at ${formatPath()}`,
		);
	};
	const visit = (current: unknown): void => {
		if (
			current === null ||
			typeof current === "string" ||
			typeof current === "boolean"
		) {
			return;
		}
		if (typeof current === "number") {
			if (!Number.isFinite(current)) fail("non-finite number");
			return;
		}
		if (typeof current !== "object") {
			fail(`unsupported ${typeof current}`);
		}
		const object = current as object;
		if (active.has(object)) fail("cycle");
		if ("toJSON" in object) fail("custom toJSON");
		if (!Array.isArray(object)) {
			const prototype = Object.getPrototypeOf(object) as unknown;
			if (prototype !== Object.prototype && prototype !== null) {
				fail("non-JSON object");
			}
		}
		active.add(object);
		try {
			if (Array.isArray(object)) {
				for (let index = 0; index < object.length; index += 1) {
					pathSegments.push(index);
					visit(object[index]);
					pathSegments.pop();
				}
				return;
			}
			const record = object as Record<string, unknown>;
			const keys = Object.keys(record);
			for (let i = 0; i < keys.length; i += 1) {
				const key = keys[i] as string;
				pathSegments.push(key);
				visit(record[key]);
				pathSegments.pop();
			}
		} finally {
			active.delete(object);
		}
	};
	visit(value);
}

function owns(value: object, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(value, key);
}

function preparedRecord(
	value: unknown,
	label: string,
): Record<string, unknown> {
	if (!isRecord(value)) {
		throw new PatternContractError(`${label} must be an object`);
	}
	return value;
}

function preparedArray(
	value: Record<string, unknown>,
	key: string,
	label: string,
): unknown[] {
	if (!owns(value, key) || !Array.isArray(value[key])) {
		throw new PatternContractError(`${label}.${key} must be an array`);
	}
	return value[key];
}

function preparedNumber(value: unknown, label: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new PatternContractError(`${label} must be finite`);
	}
	return value;
}

function preparedCount(value: unknown, label: string, expected?: number): void {
	if (
		typeof value !== "number" ||
		!Number.isInteger(value) ||
		value < 0 ||
		(expected !== undefined && value !== expected)
	) {
		throw new PatternContractError(
			`${label} must be a non-negative integer${expected === undefined ? "" : ` equal to ${expected}`}`,
		);
	}
}

interface PreparedItemRef {
	index: number;
	writerId: string;
}

interface PreparedIndexed extends PreparedItemRef {
	item: unknown;
}

function preparedItemRef(value: unknown, label: string): PreparedItemRef {
	const ref = preparedRecord(value, label);
	preparedCount(ref.index, `${label}.index`);
	if (typeof ref.writerId !== "string") {
		throw new PatternContractError(`${label}.writerId must be a string`);
	}
	return ref as unknown as PreparedItemRef;
}

function preparedIndexed(value: unknown, label: string): PreparedIndexed {
	preparedItemRef(value, label);
	const record = value as Record<string, unknown>;
	if (!owns(record, "item")) {
		throw new PatternContractError(`${label}.item is required`);
	}
	return record as unknown as PreparedIndexed;
}

/** Structural equality over already-validated durable JSON values. This is
 * deliberately not reference identity: replay duplicates cross-reference
 * objects while preserving their complete values. */
function durableEqual(left: unknown, right: unknown): boolean {
	if (Object.is(left, right)) return true;
	if (
		typeof left !== "object" ||
		left === null ||
		typeof right !== "object" ||
		right === null
	) {
		return false;
	}
	if (Array.isArray(left) || Array.isArray(right)) {
		if (
			!Array.isArray(left) ||
			!Array.isArray(right) ||
			left.length !== right.length
		) {
			return false;
		}
		return left.every((item, index) => durableEqual(item, right[index]));
	}
	if (Array.isArray(left) || Array.isArray(right)) return false;
	const leftRecord = left as Record<string, unknown>;
	const rightRecord = right as Record<string, unknown>;
	const leftKeys = Object.keys(leftRecord);
	const rightKeys = Object.keys(rightRecord);
	return (
		leftKeys.length === rightKeys.length &&
		leftKeys.every(
			(key) =>
				owns(rightRecord, key) &&
				durableEqual(leftRecord[key], rightRecord[key]),
		)
	);
}

function resolvePreparedRef(
	items: readonly PreparedIndexed[],
	ref: PreparedItemRef,
	label: string,
): void {
	const source = items[ref.index];
	if (
		!source ||
		source.writerId !== ref.writerId ||
		(owns(ref as unknown as Record<string, unknown>, "item") &&
			!durableEqual(
				source.item,
				(ref as unknown as Record<string, unknown>).item,
			))
	) {
		throw new PatternContractError(
			`${label} must resolve to the declared input index and writerId`,
		);
	}
}

function resolvePreparedItem(
	items: readonly PreparedIndexed[],
	indexed: PreparedIndexed,
	label: string,
): void {
	const source = items[indexed.index];
	if (
		!source ||
		source.writerId !== indexed.writerId ||
		!durableEqual(source.item, indexed.item)
	) {
		throw new PatternContractError(
			`${label} must resolve to the declared input index, writerId and item`,
		);
	}
}

const REQUIRED_COMPARISON_FIELD_KEYS = [
	"leftValue",
	"rightValue",
	"leftExtracted",
	"rightExtracted",
	"score",
	"threshold",
	"passed",
] as const;

interface FieldAggregateAccumulator {
	count: number;
	matches: number;
	sum: number;
	min: number;
	max: number;
}

interface AssertPreparedResultOptions {
	readonly includeComparisons?: boolean;
	readonly hasCustomStrategy?: boolean;
}

function validatePreparedFieldsMap(
	rawFieldsValue: unknown,
	parentLabel: string,
	fieldNames: readonly string[],
	configuredFields: ReadonlySet<string>,
	aggregates: Map<string, FieldAggregateAccumulator>,
): {
	applicableCount: number;
	allApplicablePassed: boolean;
	minApplicableScore: number;
} {
	const fields = preparedRecord(rawFieldsValue, `${parentLabel}.fields`);
	const keys = Object.keys(fields);
	if (
		keys.length !== configuredFields.size ||
		fieldNames.some((name) => !owns(fields, name))
	) {
		throw new PatternContractError(
			`${parentLabel}.fields must contain exactly every configured field; missing or extra keys are invalid`,
		);
	}
	let applicableCount = 0;
	let allApplicablePassed = true;
	let minApplicableScore = Number.POSITIVE_INFINITY;
	for (let i = 0; i < keys.length; i += 1) {
		const name = keys[i] as string;
		const fieldLabel = `${parentLabel}.fields.${name}`;
		if (!configuredFields.has(name)) {
			throw new PatternContractError(
				`${fieldLabel} is not a configured/declared field`,
			);
		}
		const field = preparedRecord(fields[name], fieldLabel);
		for (const key of REQUIRED_COMPARISON_FIELD_KEYS) {
			if (!owns(field, key)) {
				throw new PatternContractError(`${fieldLabel}.${key} is required`);
			}
		}
		const score = preparedNumber(field.score, `${fieldLabel}.score`);
		const threshold = preparedNumber(
			field.threshold,
			`${fieldLabel}.threshold`,
		);
		if (
			typeof field.passed !== "boolean" ||
			field.passed !== score >= threshold
		) {
			throw new PatternContractError(`${fieldLabel}.passed is inconsistent`);
		}
		if (
			field.notApplicable !== undefined &&
			typeof field.notApplicable !== "boolean"
		) {
			throw new PatternContractError(
				`${fieldLabel}.notApplicable must be boolean`,
			);
		}
		if (field.notApplicable !== true) {
			applicableCount += 1;
			if (!field.passed) allApplicablePassed = false;
			if (score < minApplicableScore) minApplicableScore = score;
			let agg = aggregates.get(name);
			if (!agg) {
				agg = { count: 0, matches: 0, sum: 0, min: 0, max: 0 };
				aggregates.set(name, agg);
			}
			agg.count += 1;
			if (field.passed) agg.matches += 1;
			agg.sum += score;
			agg.min = agg.count === 1 ? score : Math.min(agg.min, score);
			agg.max = agg.count === 1 ? score : Math.max(agg.max, score);
		}
	}
	return { applicableCount, allApplicablePassed, minApplicableScore };
}

/** Validate durable replay data structurally rather than casting JSON back to
 * MergeResult. Object identity is intentionally not required after a roundtrip. */
function assertPreparedResult<Item>(
	value: unknown,
	label: string,
	fieldNames: readonly string[],
	options?: AssertPreparedResultOptions,
): asserts value is MergeResult<Item> {
	assertJsonDurable(value, label);
	const result = preparedRecord(value, label);
	const items = preparedArray(result, "items", label).map((item, index) => {
		const validated = preparedIndexed(item, `${label}.items[${index}]`);
		preparedCount(validated.index, `${label}.items[${index}].index`, index);
		return validated;
	});
	const comparisons = preparedArray(result, "comparisons", label);
	const includeComparisons = options?.includeComparisons ?? true;
	const hasCustomStrategy = options?.hasCustomStrategy ?? false;
	const isOmittedComparisonsMode =
		!includeComparisons && !hasCustomStrategy && comparisons.length === 0;

	const validatedComparisons = new Map<string, Record<string, unknown>>();
	const configuredFields = new Set(fieldNames);
	const byField = new Map<string, FieldAggregateAccumulator>();
	const relationByField = new Map<string, FieldAggregateAccumulator>();
	for (const name of fieldNames) {
		byField.set(name, { count: 0, matches: 0, sum: 0, min: 0, max: 0 });
		relationByField.set(name, { count: 0, matches: 0, sum: 0, min: 0, max: 0 });
	}

	if (!isOmittedComparisonsMode) {
		for (const [comparisonIndex, rawComparison] of comparisons.entries()) {
			const comparisonLabel = `${label}.comparisons[${comparisonIndex}]`;
			const comparison = preparedRecord(rawComparison, comparisonLabel);
			const left = preparedItemRef(comparison.left, `${comparisonLabel}.left`);
			const right = preparedItemRef(
				comparison.right,
				`${comparisonLabel}.right`,
			);
			resolvePreparedRef(items, left, `${comparisonLabel}.left`);
			resolvePreparedRef(items, right, `${comparisonLabel}.right`);
			const pair = `${left.index}:${right.index}`;
			if (validatedComparisons.has(pair)) {
				throw new PatternContractError(
					`${comparisonLabel} duplicates comparison ${pair}`,
				);
			}
			if (typeof comparison.match !== "boolean") {
				throw new PatternContractError(
					`${comparisonLabel}.match must be boolean`,
				);
			}
			preparedNumber(comparison.score, `${comparisonLabel}.score`);
			validatePreparedFieldsMap(
				comparison.fields,
				comparisonLabel,
				fieldNames,
				configuredFields,
				byField,
			);
			validatedComparisons.set(pair, comparison);
		}
	}

	const unmatched = preparedArray(result, "unmatched", label).map(
		(item, index) => preparedIndexed(item, `${label}.unmatched[${index}]`),
	);
	const unmatchedIndices = new Set<number>();
	for (const [index, item] of unmatched.entries()) {
		if (unmatchedIndices.has(item.index)) {
			throw new PatternContractError(
				`${label}.unmatched contains duplicate indices`,
			);
		}
		unmatchedIndices.add(item.index);
		resolvePreparedItem(items, item, `${label}.unmatched[${index}]`);
	}
	const remaining = items.filter((item) => !unmatchedIndices.has(item.index));
	const matched = preparedArray(result, "matched", label);
	const groupIds = new Set<string>();
	let matchedItemCount = 0;
	for (const [groupIndex, rawGroup] of matched.entries()) {
		const groupLabel = `${label}.matched[${groupIndex}]`;
		const group = preparedRecord(rawGroup, groupLabel);
		if (typeof group.groupId !== "string") {
			throw new PatternContractError(`${groupLabel}.groupId must be a string`);
		}
		if (groupIds.has(group.groupId)) {
			throw new PatternContractError(`${groupLabel}.groupId is duplicated`);
		}
		groupIds.add(group.groupId);
		const groupItems = preparedArray(group, "items", groupLabel);
		if (groupItems.length < 2) {
			throw new PatternContractError(
				`${groupLabel}.items must contain at least two items`,
			);
		}
		matchedItemCount += groupItems.length;
		const componentIndices = new Set<number>();
		for (const item of groupItems) {
			const remainingIndex = remaining.findIndex((candidate) =>
				durableEqual(candidate.item, item),
			);
			if (remainingIndex < 0) {
				throw new PatternContractError(
					`${groupLabel}.items contains a foreign or duplicate item`,
				);
			}
			const [declared] = remaining.splice(remainingIndex, 1);
			if (declared) componentIndices.add(declared.index);
		}
		const relationPairs = new Set<string>();
		for (const [relationIndex, relation] of preparedArray(
			group,
			"relations",
			groupLabel,
		).entries()) {
			const relationLabel = `${groupLabel}.relations[${relationIndex}]`;
			if (!isRecord(relation) || relation.match !== true) {
				throw new PatternContractError(
					`${relationLabel} must be a matching relation`,
				);
			}
			const left = preparedItemRef(relation.left, `${relationLabel}.left`);
			const right = preparedItemRef(relation.right, `${relationLabel}.right`);
			resolvePreparedRef(items, left, `${relationLabel}.left`);
			resolvePreparedRef(items, right, `${relationLabel}.right`);
			const pair = `${left.index}:${right.index}`;
			if (relationPairs.has(pair)) {
				throw new PatternContractError(`${relationLabel} is duplicated`);
			}
			relationPairs.add(pair);
			if (
				!componentIndices.has(left.index) ||
				!componentIndices.has(right.index)
			) {
				throw new PatternContractError(
					`${relationLabel} belongs to a different component`,
				);
			}
			if (isOmittedComparisonsMode) {
				const relScore = preparedNumber(
					relation.score,
					`${relationLabel}.score`,
				);
				const summary = validatePreparedFieldsMap(
					relation.fields,
					relationLabel,
					fieldNames,
					configuredFields,
					relationByField,
				);
				if (summary.applicableCount === 0 || !summary.allApplicablePassed) {
					throw new PatternContractError(
						`${relationLabel} fields are inconsistent with match=true`,
					);
				}
				if (relScore !== summary.minApplicableScore) {
					throw new PatternContractError(
						`${relationLabel}.score is inconsistent with fields`,
					);
				}
			} else {
				const retainedComparison = validatedComparisons.get(pair);
				if (
					!retainedComparison ||
					!durableEqual(retainedComparison, relation)
				) {
					throw new PatternContractError(
						`${relationLabel} must reference a retained comparison`,
					);
				}
			}
		}
	}
	if (
		remaining.length > 0 ||
		matchedItemCount + unmatched.length !== items.length
	) {
		throw new PatternContractError(
			`${label} matched/unmatched items do not cover the exact input multiset`,
		);
	}

	const stats = preparedRecord(result.stats, `${label}.stats`);
	preparedCount(stats.inputCount, `${label}.stats.inputCount`, items.length);
	preparedCount(
		stats.matchedItemCount,
		`${label}.stats.matchedItemCount`,
		matchedItemCount,
	);
	preparedCount(
		stats.unmatchedItemCount,
		`${label}.stats.unmatchedItemCount`,
		unmatched.length,
	);
	preparedCount(
		stats.matchedGroupCount,
		`${label}.stats.matchedGroupCount`,
		matched.length,
	);
	const expectedPairCount =
		items.length < 2 ? 0 : (items.length * (items.length - 1)) / 2;
	preparedCount(
		stats.comparisonCount,
		`${label}.stats.comparisonCount`,
		isOmittedComparisonsMode ? expectedPairCount : comparisons.length,
	);
	const actualByField = preparedRecord(stats.byField, `${label}.stats.byField`);
	if (
		Object.keys(actualByField).length !== fieldNames.length ||
		fieldNames.some((name) => !owns(actualByField, name))
	) {
		throw new PatternContractError(
			`${label}.stats.byField must cover exactly configured fields`,
		);
	}

	if (isOmittedComparisonsMode) {
		const eps = 1e-12;
		for (const name of fieldNames) {
			const aggregate = preparedRecord(
				actualByField[name],
				`${label}.stats.byField.${name}`,
			);
			const relAgg = relationByField.get(name) ?? {
				count: 0,
				matches: 0,
				sum: 0,
				min: 0,
				max: 0,
			};
			preparedCount(
				aggregate.comparisonCount,
				`${label}.stats.byField.${name}.comparisonCount`,
			);
			const compCount = aggregate.comparisonCount as number;
			if (compCount < relAgg.count || compCount > expectedPairCount) {
				throw new PatternContractError(
					`${label}.stats.byField.${name}.comparisonCount is inconsistent with retained relations`,
				);
			}
			preparedCount(
				aggregate.matchCount,
				`${label}.stats.byField.${name}.matchCount`,
			);
			const matchCount = aggregate.matchCount as number;
			if (matchCount < relAgg.matches || matchCount > compCount) {
				throw new PatternContractError(
					`${label}.stats.byField.${name}.matchCount is inconsistent with retained relations`,
				);
			}
			const meanScore = preparedNumber(
				aggregate.meanScore,
				`${label}.stats.byField.${name}.meanScore`,
			);
			const minScore = preparedNumber(
				aggregate.minScore,
				`${label}.stats.byField.${name}.minScore`,
			);
			const maxScore = preparedNumber(
				aggregate.maxScore,
				`${label}.stats.byField.${name}.maxScore`,
			);
			if (compCount === 0) {
				if (meanScore !== 0 || minScore !== 0 || maxScore !== 0) {
					throw new PatternContractError(
						`${label}.stats.byField.${name} zero-comparison scores must be 0`,
					);
				}
			} else {
				if (
					minScore > maxScore + eps ||
					meanScore < minScore - eps ||
					meanScore > maxScore + eps
				) {
					throw new PatternContractError(
						`${label}.stats.byField.${name} score bounds are inconsistent`,
					);
				}
				if (
					relAgg.count > 0 &&
					(minScore > relAgg.min + eps || maxScore < relAgg.max - eps)
				) {
					throw new PatternContractError(
						`${label}.stats.byField.${name} score bounds conflict with retained relations`,
					);
				}
			}
		}
		return;
	}

	for (const name of byField.keys()) {
		if (!owns(actualByField, name)) {
			throw new PatternContractError(
				`${label}.stats.byField is missing comparison field ${name}`,
			);
		}
	}
	for (const name of fieldNames) {
		const aggregate = preparedRecord(
			actualByField[name],
			`${label}.stats.byField.${name}`,
		);
		const entries = byField.get(name) ?? {
			count: 0,
			matches: 0,
			sum: 0,
			min: 0,
			max: 0,
		};
		preparedCount(
			aggregate.comparisonCount,
			`${label}.stats.byField.${name}.comparisonCount`,
			entries.count,
		);
		preparedCount(
			aggregate.matchCount,
			`${label}.stats.byField.${name}.matchCount`,
			entries.matches,
		);
		const expected = {
			meanScore: entries.count === 0 ? 0 : entries.sum / entries.count,
			minScore: entries.count === 0 ? 0 : entries.min,
			maxScore: entries.count === 0 ? 0 : entries.max,
		};
		for (const key of ["meanScore", "minScore", "maxScore"] as const) {
			if (
				preparedNumber(
					aggregate[key],
					`${label}.stats.byField.${name}.${key}`,
				) !== expected[key]
			) {
				throw new PatternContractError(
					`${label}.stats.byField.${name}.${key} is inconsistent`,
				);
			}
		}
	}
}

function isBareMatcher(value: unknown): value is AnyFieldMatcher {
	return (
		isRecord(value) &&
		(value as unknown as { readonly [fieldMatcherBrand]?: unknown })[
			fieldMatcherBrand
		] === true &&
		typeof value.compare === "function"
	);
}

function validateField(name: string, entry: MergeFieldEntry<unknown>): void {
	if (!isRecord(entry)) {
		throw new PatternConfigError(
			`andMerge field ${JSON.stringify(name)} must be an object`,
		);
	}
	if (isBareMatcher(entry)) {
		if (entry.prepare !== undefined && typeof entry.prepare !== "function") {
			throw new PatternConfigError(
				`andMerge field ${JSON.stringify(name)} matcher prepare must be a function`,
			);
		}
		return;
	}
	const rule = entry as AnyFieldRule<unknown>;
	if (rule.select !== undefined && typeof rule.select !== "function") {
		throw new PatternConfigError(
			`andMerge field ${JSON.stringify(name)} select must be a function`,
		);
	}
	if (rule.extractor !== undefined && typeof rule.extractor !== "function") {
		throw new PatternConfigError(
			`andMerge field ${JSON.stringify(name)} extractor must be a function`,
		);
	}
	if (
		rule.extractor?.prepare !== undefined &&
		typeof rule.extractor.prepare !== "function"
	) {
		throw new PatternConfigError(
			`andMerge field ${JSON.stringify(name)} extractor prepare must be a function`,
		);
	}
	if (
		!isRecord(rule.matcher) ||
		rule.matcher[fieldMatcherBrand] !== true ||
		typeof rule.matcher.compare !== "function"
	) {
		throw new PatternConfigError(
			`andMerge field ${JSON.stringify(name)} matcher must be a branded FieldMatcher`,
		);
	}
	if (
		rule.matcher.prepare !== undefined &&
		typeof rule.matcher.prepare !== "function"
	) {
		throw new PatternConfigError(
			`andMerge field ${JSON.stringify(name)} matcher prepare must be a function`,
		);
	}
}

function validateClustering(clustering: unknown): void {
	if (clustering === undefined) return;
	if (clustering === "connected" || clustering === "complete") return;
	if (
		isRecord(clustering) &&
		clustering.mode === "bounded" &&
		typeof clustering.maxSize === "number" &&
		Number.isInteger(clustering.maxSize) &&
		clustering.maxSize >= 1
	) {
		return;
	}
	throw new PatternConfigError(
		`andMerge clustering must be "connected", "complete", or { mode: "bounded", maxSize >= 1 }`,
	);
}

/** Build-time validation deliberately invokes no selector, extractor, matcher,
 * strategy, output author or provider. The engine still validates its values. */
function validateConfig<Item, OutputValue extends object>(
	config: MergeConfigInput<Item, OutputValue> & {
		items?: (context: never) => unknown;
	},
): void {
	if (!isRecord(config) || !nonblank(config.id)) {
		throw new PatternConfigError("andMerge requires a nonblank id");
	}
	if (config.items !== undefined && typeof config.items !== "function") {
		throw new PatternConfigError("andMerge items must be a function");
	}
	const hasFields = config.fields !== undefined;
	const hasStrategy = config.strategy !== undefined;
	if (hasFields === hasStrategy) {
		throw new PatternConfigError(
			"andMerge requires exactly one of fields or strategy",
		);
	}
	if (
		config.includeComparisons !== undefined &&
		typeof config.includeComparisons !== "boolean"
	) {
		throw new PatternConfigError(
			"andMerge includeComparisons must be a boolean",
		);
	}
	if (config.output !== undefined && typeof config.output !== "function") {
		throw new PatternConfigError(
			"andMerge output must be an OutputMaterializer",
		);
	}
	if (hasStrategy) {
		if (config.clustering !== undefined) {
			throw new PatternConfigError(
				"andMerge clustering cannot be used with strategy",
			);
		}
		if (config.groupIdPrefix !== undefined) {
			throw new PatternConfigError(
				"andMerge groupIdPrefix cannot be used with strategy",
			);
		}
		if (typeof config.strategy !== "function") {
			throw new PatternConfigError("andMerge strategy must be a function");
		}
		return;
	}
	validateClustering(config.clustering);
	if (config.groupIdPrefix !== undefined && !nonblank(config.groupIdPrefix)) {
		throw new PatternConfigError(
			"andMerge groupIdPrefix must be a nonblank string",
		);
	}
	if (!isRecord(config.fields) || Object.keys(config.fields).length === 0) {
		throw new PatternConfigError(
			"andMerge fields must declare at least one field",
		);
	}
	for (const [name, rule] of Object.entries(config.fields)) {
		validateField(name, rule as MergeFieldEntry<unknown>);
	}
}

export interface MergeRuntimeResources {
	embedder?: EmbedderInput;
	cache?: EmbeddingVectorCache;
}

function logicOf<Item, OutputValue extends object>(
	config: MergeConfigInput<Item, OutputValue>,
	resources?: MergeRuntimeResources,
): MergeLogic<Item> {
	if (config.strategy !== undefined) return { strategy: config.strategy };
	const fallbackEmbedder: Embedder = async () => {
		throw new PatternConfigError(
			`andMerge "${config.id}" embeddingMatcher requires aqven.config resources.embedder`,
		);
	};
	const matcherResources: MatcherResources = {
		embedder: resources?.embedder ?? fallbackEmbedder,
		...(resources?.cache === undefined ? {} : { cache: resources.cache }),
	};
	const rawFields = config.fields as MergeFields<Item>;
	const boundFields: Record<string, MergeFieldEntry<Item>> = {};
	for (const [name, entry] of Object.entries(rawFields)) {
		if (isBareMatcher(entry)) {
			boundFields[name] = hasDeferredMatcher(entry)
				? (bindMatcher(
						entry as unknown as FieldMatcher<unknown>,
						matcherResources,
					) as unknown as AnyFieldMatcher)
				: entry;
		} else {
			boundFields[name] = hasDeferredMatcher(entry.matcher)
				? {
						...entry,
						matcher: bindMatcher(
							entry.matcher as unknown as FieldMatcher<unknown>,
							matcherResources,
						) as unknown as AnyFieldMatcher,
					}
				: entry;
		}
	}
	return {
		fields: boundFields as MergeFields<Item>,
		includeComparisons: Boolean(config.includeComparisons),
		...(config.clustering === undefined
			? {}
			: { clustering: config.clustering }),
		...(config.groupIdPrefix === undefined
			? {}
			: { groupIdPrefix: config.groupIdPrefix }),
	};
}

function needsPreparation<Item>(logic: MergeLogic<Item>): boolean {
	if (logic.fields === undefined) return false;
	return Object.values(logic.fields).some((entry) =>
		isBareMatcher(entry)
			? entry.prepare !== undefined
			: entry.matcher.prepare !== undefined ||
				entry.extractor?.prepare !== undefined,
	);
}

export interface MergeStep extends Record<string, unknown> {
	id: string;
	execute: (context: { data: unknown }) => Promise<unknown>;
}

/**
 * Native-step adapter over the single matching engine. When a field has a
 * preparation hook, the prepare step runs mergeItems once and durably records
 * its complete result; the final step only materializes it. Thus replaying the
 * final step cannot re-enter an embedder. Without hooks there is one final
 * native step and no synthetic preparation phase.
 */
export function buildMerge<
	Item,
	OutputValue extends object = MergeResult<Item>,
>(
	config: MergeConfigInput<Item, OutputValue> & {
		items?: (context: { data: unknown }) =>
			| readonly Item[]
			| Promise<readonly Item[]>;
	},
	resources?: MergeRuntimeResources,
): { prepare?: MergeStep; merge: MergeStep } {
	validateConfig(config);
	const logic = logicOf(config, resources);
	const preparedFieldNames = logic.fields ? Object.keys(logic.fields) : [];
	const preparedOptions: AssertPreparedResultOptions = {
		includeComparisons: Boolean(config.includeComparisons),
		hasCustomStrategy: config.strategy !== undefined,
	};
	const resolveItems = async (context: { data: unknown }): Promise<unknown> =>
		config.items ? await config.items(context as never) : context.data;
	const prepare = needsPreparation(logic)
		? ({
				id: `${config.id}-prepare`,
				pattern: "embed",
				platformGraph: { pattern: "embed", parentStepId: config.id },
				execute: async (context): Promise<MergeResult<Item>> => {
					const rawItems = await resolveItems(context);
					if (!Array.isArray(rawItems)) {
						throw new PatternContractError(
							"andMerge requires the current data to be an array",
						);
					}
					assertJsonDurable(rawItems, `${config.id} input`);
					const result = await mergeItems(
						rawItems as readonly Item[],
						logic,
						resources,
					);
					assertPreparedResult(
						result,
						`${config.id} prepared result`,
						preparedFieldNames,
						preparedOptions,
					);
					return result;
				},
			} satisfies MergeStep)
		: undefined;

	const merge: MergeStep = {
		id: config.id,
		pattern: "converge",
		execute: async (
			context,
		): Promise<MergeOutput<Awaited<OutputValue>, Item>> => {
			let result: MergeResult<Item>;
			if (prepare) {
				assertPreparedResult<Item>(
					context.data,
					`${config.id} prepared result`,
					preparedFieldNames,
					preparedOptions,
				);
				result = context.data;
			} else {
				const rawItems = await resolveItems(context);
				if (!Array.isArray(rawItems)) {
					throw new PatternContractError(
						"andMerge requires the current data to be an array",
					);
				}
				assertJsonDurable(rawItems, `${config.id} input`);
				result = await mergeItems(
					rawItems as readonly Item[],
					logic,
					resources,
				);
			}
			const authored: unknown = config.output
				? await config.output(result)
				: result;
			if (!isRecord(authored)) {
				throw new PatternContractError(
					"andMerge output must be a non-array object",
				);
			}
			if ("merge" in authored) {
				throw new PatternContractError(
					"andMerge authored output may not define the reserved merge property",
				);
			}
			assertJsonDurable(authored, `${config.id} real output`);
			const diagnostics: MergeDiagnostics<Item> = config.includeComparisons
				? {
						stats: result.stats,
						comparisons: result.comparisons,
					}
				: {
						stats: result.stats,
					};
			const output = { ...authored, merge: diagnostics } as MergeOutput<
				Awaited<OutputValue>,
				Item
			>;
			assertJsonDurable(output, `${config.id} extended output`);
			return output;
		},
	};
	return { ...(prepare ? { prepare } : {}), merge };
}
