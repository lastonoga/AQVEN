import {
	type FactoryDescriptor,
	type FieldExtractor,
	type FieldMatchContext,
	type FieldMatcher,
	type MatchResult,
	type NullishPolicy,
	type PrepareExtractedValues,
	attachFactoryDescriptor,
	createFactoryDescriptor,
	factoryDescriptorBrand,
	fieldExtractorBrand,
	fieldMatcherBrand,
} from "./declarations";
import { MatcherConfigError, MatcherExecutionError } from "./errors";
import { normalizeText } from "./extractors";

export interface ThresholdOptions {
	threshold?: number;
}

export interface ExactMatcherOptions extends ThresholdOptions {
	nullish?: NullishPolicy;
}

export interface NormalizedMatcherOptions extends ThresholdOptions {
	nullish?: NullishPolicy;
}

export type SetMatcherMode = "jaccard" | "overlap";

export interface SetMatcherOptions extends ThresholdOptions {
	mode?: SetMatcherMode;
	nullish?: NullishPolicy;
	normalize?: boolean;
}

export type ExactSetMatcherOptions = Omit<SetMatcherOptions, "threshold">;

export interface CustomMatcherOptions<Extracted, Prepared = unknown> {
	readonly name: string;
	readonly threshold?: number;
	readonly nullish?: NullishPolicy;
	readonly prepare?: PrepareExtractedValues<Extracted, Prepared>;
	readonly score: (
		left: Extracted,
		right: Extracted,
		context: FieldMatchContext<Prepared, Extracted>,
	) => number | MatchResult;
}

export interface CustomExtractorOptions<Value, Extracted, Prepared = unknown> {
	readonly name: string;
	readonly extract: (value: Value) => Extracted;
	readonly prepare?: PrepareExtractedValues<Extracted, Prepared>;
}

export function assertThreshold(threshold: number): number {
	if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
		throw new MatcherConfigError(
			`matcher threshold must be a finite number between 0 and 1; received ${threshold}`,
		);
	}
	return threshold;
}

export function assertNullishPolicy(
	policy: NullishPolicy | undefined,
): NullishPolicy {
	const resolved = policy ?? "mismatch";
	if (
		resolved !== "mismatch" &&
		resolved !== "skip" &&
		resolved !== "bothNullMatch"
	) {
		throw new MatcherConfigError(
			`nullish policy is invalid; received ${String(policy)}`,
		);
	}
	return resolved;
}

export function isNullish(value: unknown): value is null | undefined {
	return value === null || value === undefined;
}

export function resolveNullishComparison(
	left: unknown,
	right: unknown,
	threshold: number,
	nullish: NullishPolicy = "mismatch",
): MatchResult | undefined {
	const leftNull = isNullish(left);
	const rightNull = isNullish(right);
	if (!leftNull && !rightNull) return undefined;
	switch (nullish) {
		case "skip":
			return { score: 1, threshold, passed: true, notApplicable: true };
		case "bothNullMatch":
			return leftNull && rightNull
				? { score: 1, threshold, passed: 1 >= threshold }
				: { score: 0, threshold, passed: false };
		case "mismatch":
			return { score: 0, threshold, passed: false };
	}
}

export function resultAtThreshold(
	score: number,
	threshold: number,
): MatchResult {
	if (!Number.isFinite(score)) {
		throw new MatcherExecutionError(
			`matcher score must be finite; received ${score}`,
		);
	}
	return { score, threshold, passed: score >= threshold };
}

function brandedMatcher<Extracted, Prepared = unknown>(
	compare: FieldMatcher<Extracted, Prepared>["compare"],
	descriptor: FactoryDescriptor,
	prepare?: FieldMatcher<Extracted, Prepared>["prepare"],
): FieldMatcher<Extracted, Prepared> {
	return attachFactoryDescriptor(
		{
			[fieldMatcherBrand]: true,
			compare,
			...(prepare === undefined ? {} : { prepare }),
		},
		descriptor,
	);
}

function canonicalEqualsInternal(
	left: unknown,
	right: unknown,
	seen: WeakMap<object, WeakSet<object>>,
): boolean {
	if (left === right) return true;
	if (
		typeof left === "number" &&
		typeof right === "number" &&
		Number.isNaN(left) &&
		Number.isNaN(right)
	) {
		return true;
	}
	if (
		left === null ||
		right === null ||
		typeof left !== "object" ||
		typeof right !== "object"
	) {
		return false;
	}
	if (left instanceof Date || right instanceof Date) {
		if (!(left instanceof Date) || !(right instanceof Date)) return false;
		const leftTime = left.getTime();
		const rightTime = right.getTime();
		return (
			leftTime === rightTime ||
			(Number.isNaN(leftTime) && Number.isNaN(rightTime))
		);
	}
	if (left instanceof RegExp || right instanceof RegExp) {
		if (!(left instanceof RegExp) || !(right instanceof RegExp)) return false;
		return left.source === right.source && left.flags === right.flags;
	}
	const paired = seen.get(left);
	if (paired?.has(right)) return true;
	if (paired) paired.add(right);
	else seen.set(left, new WeakSet([right]));

	if (Array.isArray(left) || Array.isArray(right)) {
		if (!Array.isArray(left) || !Array.isArray(right)) return false;
		if (left.length !== right.length) return false;
		for (let index = 0; index < left.length; index += 1) {
			if (!canonicalEqualsInternal(left[index], right[index], seen)) {
				return false;
			}
		}
		return true;
	}

	const leftRecord = left as Record<string, unknown>;
	const rightRecord = right as Record<string, unknown>;
	const leftKeys = Object.keys(leftRecord).filter(
		(key) => leftRecord[key] !== undefined,
	);
	const rightKeys = Object.keys(rightRecord).filter(
		(key) => rightRecord[key] !== undefined,
	);
	if (leftKeys.length !== rightKeys.length) return false;
	for (const key of leftKeys) {
		if (
			!Object.prototype.hasOwnProperty.call(rightRecord, key) ||
			rightRecord[key] === undefined
		) {
			return false;
		}
		if (!canonicalEqualsInternal(leftRecord[key], rightRecord[key], seen)) {
			return false;
		}
	}
	return true;
}

/** Canonical deep structural JSON equality (primitives, arrays, plain objects
 * ignoring key order and undefined-valued properties). */
export function canonicalEquals(left: unknown, right: unknown): boolean {
	return canonicalEqualsInternal(left, right, new WeakMap());
}

/** Canonical deep equality matcher with strict primitive semantics and
 * configurable nullish handling (`mismatch` by default). */
export function exactMatcher<Extracted = unknown>(
	options: ExactMatcherOptions = {},
): FieldMatcher<Extracted> {
	const thresholdExplicit = options.threshold !== undefined;
	const threshold = assertThreshold(
		options.threshold === undefined ? 1 : options.threshold,
	);
	const nullish = assertNullishPolicy(options.nullish);
	return brandedMatcher(
		(left, right) => {
			const nullishResult = resolveNullishComparison(
				left,
				right,
				threshold,
				nullish,
			);
			if (nullishResult) return nullishResult;
			return resultAtThreshold(canonicalEquals(left, right) ? 1 : 0, threshold);
		},
		createFactoryDescriptor(
			"exact",
			{
				threshold,
				...(options.nullish === undefined ? {} : { nullish }),
			},
			thresholdExplicit,
		),
	);
}

/** Unicode-normalized equality with an independent captured threshold. */
export function normalizedMatcher<Extracted = unknown>(
	options: NormalizedMatcherOptions = {},
): FieldMatcher<Extracted> {
	const thresholdExplicit = options.threshold !== undefined;
	const threshold = assertThreshold(
		options.threshold === undefined ? 1 : options.threshold,
	);
	const nullish = assertNullishPolicy(options.nullish);
	return brandedMatcher(
		(left, right) => {
			const nullishResult = resolveNullishComparison(
				left,
				right,
				threshold,
				nullish,
			);
			if (nullishResult) return nullishResult;
			const equal =
				normalizeText(String(left)) === normalizeText(String(right));
			return resultAtThreshold(equal ? 1 : 0, threshold);
		},
		createFactoryDescriptor(
			"normalized",
			{
				threshold,
				...(options.nullish === undefined ? {} : { nullish }),
			},
			thresholdExplicit,
		),
	);
}

function toSetKey(
	item: unknown,
	normalize: boolean,
	refs: WeakMap<object, string> = new WeakMap(),
	identityIds: Map<unknown, number> = new Map(),
	ancestors: WeakSet<object> = new WeakSet(),
): string {
	if (typeof item === "string") {
		return normalize ? `s:${normalizeText(item)}` : `s:${item}`;
	}
	if (item === undefined) return "u:undefined";
	if (item === null) return "null";
	if (typeof item === "number") {
		if (Number.isNaN(item)) return "n:NaN";
		if (Object.is(item, -0)) return "n:0";
		return `n:${String(item)}`;
	}
	if (typeof item === "boolean") return `bool:${item}`;
	if (typeof item === "bigint") return `b:${item.toString()}`;
	if (typeof item === "symbol") {
		const globalKey = Symbol.keyFor(item);
		if (globalKey !== undefined) return `sym:for:${globalKey}`;
		let id = identityIds.get(item);
		if (id === undefined) {
			id = identityIds.size;
			identityIds.set(item, id);
		}
		return `sym:local:${id}`;
	}
	if (typeof item === "function") {
		let id = identityIds.get(item);
		if (id === undefined) {
			id = identityIds.size;
			identityIds.set(item, id);
		}
		return `fn:${id}`;
	}
	if (item instanceof Date) return `d:${item.getTime()}`;
	if (item instanceof RegExp) return `r:${item.source}:${item.flags}`;
	if (typeof item === "object") {
		const cached = refs.get(item);
		if (cached !== undefined) return cached;
		if (ancestors.has(item)) return "cycle";
		ancestors.add(item);
		let key: string;
		if (Array.isArray(item)) {
			const parts = item.map((entry) =>
				toSetKey(entry, normalize, refs, identityIds, ancestors),
			);
			key = `a:${JSON.stringify(parts)}`;
		} else {
			const record = item as Record<string, unknown>;
			const sortedKeys = Object.keys(record)
				.filter((k) => record[k] !== undefined)
				.sort();
			const entries = sortedKeys.map((k) => [
				k,
				toSetKey(record[k], normalize, refs, identityIds, ancestors),
			]);
			key = `o:${JSON.stringify(entries)}`;
		}
		ancestors.delete(item);
		refs.set(item, key);
		return key;
	}
	return `other:${String(item)}`;
}

function setScore(
	left: readonly unknown[],
	right: readonly unknown[],
	mode: SetMatcherMode,
	normalize: boolean,
): number {
	const refs = new WeakMap<object, string>();
	const identityIds = new Map<unknown, number>();
	const leftSet = new Set(
		left.map((item) => toSetKey(item, normalize, refs, identityIds)),
	);
	const rightSet = new Set(
		right.map((item) => toSetKey(item, normalize, refs, identityIds)),
	);
	if (leftSet.size === 0 && rightSet.size === 0) return 1;
	if (leftSet.size === 0 || rightSet.size === 0) return 0;
	let intersection = 0;
	for (const value of leftSet) {
		if (rightSet.has(value)) intersection += 1;
	}
	if (mode === "overlap") {
		return intersection / Math.min(leftSet.size, rightSet.size);
	}
	const unionSize = leftSet.size + rightSet.size - intersection;
	return intersection / unionSize;
}

/** Set similarity over arrays using canonical structural keys (never
 * `[object Object]` coercion). Supports Jaccard and overlap coefficients. */
export function setMatcher<Extracted = unknown>(
	options: SetMatcherOptions = {},
): FieldMatcher<Extracted> {
	const thresholdExplicit = options.threshold !== undefined;
	const threshold = assertThreshold(
		options.threshold === undefined ? 0.5 : options.threshold,
	);
	const mode: SetMatcherMode = options.mode ?? "jaccard";
	if (mode !== "jaccard" && mode !== "overlap") {
		throw new MatcherConfigError(
			`set matcher mode is invalid; received ${String(mode)}`,
		);
	}
	const nullish = assertNullishPolicy(options.nullish);
	const normalize = options.normalize ?? false;
	return brandedMatcher(
		(left, right) => {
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
			return resultAtThreshold(
				setScore(left, right, mode, normalize),
				threshold,
			);
		},
		createFactoryDescriptor(
			"set",
			{
				threshold,
				...(mode === "jaccard" ? {} : { mode }),
				...(options.nullish === undefined ? {} : { nullish }),
				...(options.normalize === undefined ? {} : { normalize }),
			},
			thresholdExplicit,
		),
	);
}

/** Shortcut for exact set equality (`setMatcher({ ...options, threshold: 1 })`). */
export function exactSetMatcher<Extracted = unknown>(
	options: ExactSetMatcherOptions = {},
): FieldMatcher<Extracted> {
	return setMatcher<Extracted>({ ...options, threshold: 1 });
}

function customImplementationSource(
	primary: { toString(): string },
	prepare?: { toString(): string },
): string {
	const primarySource = primary.toString();
	return prepare === undefined
		? primarySource
		: `${primarySource}\n${prepare.toString()}`;
}

/** First-class custom matcher integrated into the factory provenance system. */
export function customMatcher<Extracted = unknown, Prepared = unknown>(
	options: CustomMatcherOptions<Extracted, Prepared>,
): FieldMatcher<Extracted, Prepared> {
	if (!options || typeof options !== "object") {
		throw new MatcherConfigError("customMatcher requires an options object");
	}
	const name = options.name;
	if (typeof name !== "string" || name.trim().length === 0) {
		throw new MatcherConfigError("customMatcher requires a non-empty name");
	}
	if (typeof options.score !== "function") {
		throw new MatcherConfigError("customMatcher requires a score function");
	}
	if (options.prepare !== undefined && typeof options.prepare !== "function") {
		throw new MatcherConfigError("customMatcher prepare must be a function");
	}
	const thresholdExplicit = options.threshold !== undefined;
	const threshold = assertThreshold(
		options.threshold === undefined ? 0.5 : options.threshold,
	);
	const nullish =
		options.nullish === undefined
			? undefined
			: assertNullishPolicy(options.nullish);
	const scoreFn = options.score;
	const source = customImplementationSource(scoreFn, options.prepare);

	return brandedMatcher(
		(left, right, context) => {
			if (nullish !== undefined) {
				const nullishResult = resolveNullishComparison(
					left,
					right,
					threshold,
					nullish,
				);
				if (nullishResult) return nullishResult;
			}
			const raw = scoreFn(left, right, context);
			if (typeof raw === "number") {
				return resultAtThreshold(raw, threshold);
			}
			if (
				!raw ||
				typeof raw !== "object" ||
				!Number.isFinite(raw.score) ||
				!Number.isFinite(raw.threshold) ||
				typeof raw.passed !== "boolean"
			) {
				throw new MatcherExecutionError(
					`customMatcher(${JSON.stringify(name)}) must return a finite number or valid MatchResult`,
				);
			}
			return raw;
		},
		createFactoryDescriptor(
			"custom",
			{
				name: name.trim(),
				threshold,
				...(nullish === undefined ? {} : { nullish }),
				source,
			},
			thresholdExplicit,
		),
		options.prepare,
	);
}

/** First-class custom extractor integrated into the factory provenance system. */
export function customExtractor<
	Value = unknown,
	Extracted = Value,
	Prepared = unknown,
>(
	options: CustomExtractorOptions<Value, Extracted, Prepared>,
): FieldExtractor<Value, Extracted, Prepared> & {
	readonly [factoryDescriptorBrand]: FactoryDescriptor<"custom">;
} {
	if (!options || typeof options !== "object") {
		throw new MatcherConfigError("customExtractor requires an options object");
	}
	const name = options.name;
	if (typeof name !== "string" || name.trim().length === 0) {
		throw new MatcherConfigError("customExtractor requires a non-empty name");
	}
	if (typeof options.extract !== "function") {
		throw new MatcherConfigError(
			"customExtractor requires an extract function",
		);
	}
	if (options.prepare !== undefined && typeof options.prepare !== "function") {
		throw new MatcherConfigError("customExtractor prepare must be a function");
	}
	const source = customImplementationSource(options.extract, options.prepare);
	const fn = Object.assign((value: Value) => options.extract(value), {
		[fieldExtractorBrand]: true as const,
		...(options.prepare === undefined ? {} : { prepare: options.prepare }),
	});
	return attachFactoryDescriptor(
		fn,
		createFactoryDescriptor("custom", { name: name.trim(), source }),
	);
}
