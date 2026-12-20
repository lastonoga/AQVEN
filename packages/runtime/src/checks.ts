import { stableStringify } from "@aqven/core";
import type { SetRelationMode } from "@aqven/db/enums";
import { canonicalEquals } from "@aqven/matching";
import {
	type BoundCheck,
	type CheckContext,
	type CheckFn,
	type CheckOutcome,
	type CoverageCheckFn,
	type CoverageOptions,
	type NamedComponent,
	coverage,
} from "./components";
import { RuntimeValidationError } from "./errors";
import { formatCallbackExpr, markAutoDerived } from "./expr-format";

export type EmptyCollectionPolicy = "pass" | "fail" | "skip";

export type CheckNullishPolicy =
	| "skip"
	| "ignore"
	| "equal"
	| "bothNullMatch"
	| "fail"
	| "mismatch";

export interface CheckContractMeta {
	name: string;
	desc?: string;
	rule?: string;
	threshold?: string;
}

const expr = (fn: unknown): string =>
	formatCallbackExpr(fn as ((...args: never[]) => unknown) | undefined);

function autoCheckKeys(meta: {
	desc?: string;
	rule?: string;
	threshold?: string;
}): string[] {
	const keys: string[] = [];
	if (meta.desc === undefined) keys.push("desc");
	if (meta.rule === undefined) keys.push("rule");
	if (meta.threshold === undefined) keys.push("threshold");
	return keys;
}

export type ItemPredicateResult =
	| boolean
	| { ok: boolean; reason?: string; details?: unknown }
	| { passed: boolean; reason?: string; details?: unknown };

function evaluatePredicateResult(raw: ItemPredicateResult): {
	ok: boolean;
	reason?: string;
	details?: unknown;
} {
	if (typeof raw === "boolean") {
		return { ok: raw };
	}
	if ("ok" in raw && typeof raw.ok === "boolean") {
		return {
			ok: raw.ok,
			...(raw.reason !== undefined ? { reason: raw.reason } : {}),
			...(raw.details !== undefined ? { details: raw.details } : {}),
		};
	}
	const passedProp = raw as {
		passed: boolean;
		reason?: string;
		details?: unknown;
	};
	return {
		ok: passedProp.passed,
		...(passedProp.reason !== undefined ? { reason: passedProp.reason } : {}),
		...(passedProp.details !== undefined
			? { details: passedProp.details }
			: {}),
	};
}

function isNullishValue(value: unknown): value is null | undefined {
	return value === null || value === undefined;
}

function defaultItemId(item: unknown, index: number): string {
	if (item && typeof item === "object") {
		const record = item as Record<string, unknown>;
		if (typeof record.id === "string" || typeof record.id === "number") {
			return String(record.id);
		}
		if (
			typeof record.itemKey === "string" ||
			typeof record.itemKey === "number"
		) {
			return String(record.itemKey);
		}
	}
	return String(index);
}

function hashFingerprint(value: unknown): string {
	if (value === undefined) return "__undefined__";
	if (typeof value === "number" && Number.isNaN(value)) return "__nan__";
	if (typeof value === "number" && !Number.isFinite(value)) {
		return value > 0 ? "__inf__" : "__ninf__";
	}
	return stableStringify(value);
}

/**
 * Canonical value index backed by `stableStringify` hash buckets and verified
 * with `canonicalEquals` so composite tuples, nested objects, `NaN`, and
 * `-0`/`+0` follow exact canonical equality in O(1) expected time.
 */
class CanonicalBucketMap<K, V> {
	private readonly buckets = new Map<string, Array<{ key: K; value: V }>>();
	private count = 0;

	get size(): number {
		return this.count;
	}

	get(key: K): V | undefined {
		const bucket = this.buckets.get(hashFingerprint(key));
		if (!bucket) return undefined;
		const found = bucket.find((entry) => canonicalEquals(entry.key, key));
		return found?.value;
	}

	has(key: K): boolean {
		const bucket = this.buckets.get(hashFingerprint(key));
		if (!bucket) return false;
		return bucket.some((entry) => canonicalEquals(entry.key, key));
	}

	set(key: K, value: V): void {
		const fp = hashFingerprint(key);
		let bucket = this.buckets.get(fp);
		if (!bucket) {
			bucket = [{ key, value }];
			this.buckets.set(fp, bucket);
			this.count += 1;
			return;
		}
		const existing = bucket.find((entry) => canonicalEquals(entry.key, key));
		if (existing) {
			existing.value = value;
			return;
		}
		bucket.push({ key, value });
		this.count += 1;
	}

	*entries(): IterableIterator<readonly [K, V]> {
		for (const bucket of this.buckets.values()) {
			for (const entry of bucket) {
				yield [entry.key, entry.value] as const;
			}
		}
	}
}

/* ---------- 1. everyItem ---------- */

export interface EveryItemCheckOptions<
	TResult = unknown,
	TItem = unknown,
	TInput = unknown,
> extends CheckContractMeta {
	items: (
		ctx: CheckContext<TResult, TInput>,
	) => Promise<readonly TItem[]> | readonly TItem[];
	key: (item: TItem, index: number) => string | number;
	where: (
		item: TItem,
		ctx: CheckContext<TResult, TInput>,
	) => Promise<ItemPredicateResult> | ItemPredicateResult;
	onEmpty?: EmptyCollectionPolicy;
}

/** Tuple predicate invariant: for every item x in R, P(x) holds. */
export function everyItem<TResult = unknown, TItem = unknown, TInput = unknown>(
	options: EveryItemCheckOptions<TResult, TItem, TInput>,
): NamedComponent<CheckFn<TResult, TInput>> {
	const onEmpty = options.onEmpty ?? "pass";
	const itemsExpr = expr(options.items);
	return markAutoDerived(
		{
			name: options.name,
			desc: options.desc ?? "Every item satisfies the predicate",
			rule:
				options.rule ??
				`for all in ${itemsExpr} (key: ${expr(options.key)}): ${expr(options.where)}`,
			threshold: options.threshold ?? "0 violations",
			run: async (ctx): Promise<CheckOutcome> => {
				const list = await options.items(ctx);
				const total = list.length;
				if (total === 0) {
					if (onEmpty === "fail") {
						return {
							status: "failed",
							details: {
								total: 0,
								passed: 0,
								failed: 0,
								reason: "empty item collection",
								violations: [],
							},
						};
					}
					if (onEmpty === "skip") {
						return {
							status: "skipped",
							details: { total: 0, reason: "empty item collection" },
						};
					}
					return {
						status: "passed",
						details: { total: 0, passed: 0, failed: 0, violations: [] },
					};
				}

				const violations: Array<{
					key: string;
					reason?: string;
					details?: unknown;
				}> = [];
				for (let index = 0; index < total; index += 1) {
					const item = list[index] as TItem;
					const verdict = evaluatePredicateResult(
						await options.where(item, ctx),
					);
					if (!verdict.ok) {
						violations.push({
							key: String(options.key(item, index)),
							...(verdict.reason !== undefined
								? { reason: verdict.reason }
								: {}),
							...(verdict.details !== undefined
								? { details: verdict.details }
								: {}),
						});
					}
				}

				return {
					status: violations.length === 0 ? "passed" : "failed",
					details: {
						total,
						passed: total - violations.length,
						failed: violations.length,
						violations,
					},
				};
			},
		},
		autoCheckKeys(options),
	);
}

/* ---------- 2. cardinality ---------- */

export interface CardinalityCheckOptions<
	TResult = unknown,
	TItem = unknown,
	TInput = unknown,
> extends CheckContractMeta {
	items: (
		ctx: CheckContext<TResult, TInput>,
	) => Promise<readonly TItem[]> | readonly TItem[];
	/** Optional child collection or count per item; when omitted, checks |items|. */
	of?: (item: TItem) => readonly unknown[] | ReadonlySet<unknown> | number;
	key?: (item: TItem, index: number) => string | number;
	min?: number;
	max?: number;
	onEmpty?: EmptyCollectionPolicy;
}

function formatBoundsRule(min: number | undefined, max: number | undefined) {
	if (min !== undefined && max !== undefined) {
		return min === max ? `count == ${min}` : `${min} <= count <= ${max}`;
	}
	if (min !== undefined) return `count >= ${min}`;
	return `count <= ${String(max)}`;
}

function countChildSize(
	value: readonly unknown[] | ReadonlySet<unknown> | number,
): number {
	if (typeof value === "number") return value;
	if (Array.isArray(value)) return value.length;
	if (value instanceof Set) return value.size;
	return Array.from(value as Iterable<unknown>).length;
}

/** Relation or per-item child collection cardinality invariant: |R| in [min, max]. */
export function cardinality<
	TResult = unknown,
	TItem = unknown,
	TInput = unknown,
>(
	options: CardinalityCheckOptions<TResult, TItem, TInput>,
): NamedComponent<CheckFn<TResult, TInput>> {
	const { min, max } = options;
	if (min === undefined && max === undefined) {
		throw new RuntimeValidationError(
			"check.cardinality requires at least one of min or max",
		);
	}
	if (min !== undefined && max !== undefined && min > max) {
		throw new RuntimeValidationError(
			`check.cardinality min (${min}) cannot exceed max (${max})`,
		);
	}
	const bounds = formatBoundsRule(min, max);
	const inRange = (count: number): boolean =>
		(min === undefined || count >= min) && (max === undefined || count <= max);
	const itemsExpr = expr(options.items);
	const ofExpr = options.of ? expr(options.of) : "";

	return markAutoDerived(
		{
			name: options.name,
			desc: options.desc ?? "Collection count stays within bounds",
			rule:
				options.rule ??
				(options.of
					? `for all in ${itemsExpr}: ${bounds} on ${ofExpr}`
					: `|${itemsExpr}| satisfies ${bounds}`),
			threshold: options.threshold ?? (options.of ? "0 violations" : bounds),
			run: async (ctx): Promise<CheckOutcome> => {
				const list = await options.items(ctx);
				if (!options.of) {
					const count = list.length;
					if (count === 0 && options.onEmpty === "skip") {
						return {
							status: "skipped",
							details: {
								count: 0,
								...(min !== undefined ? { min } : {}),
								...(max !== undefined ? { max } : {}),
								reason: "empty item collection",
							},
						};
					}
					if (count === 0 && options.onEmpty === "fail") {
						return {
							status: "failed",
							details: {
								count: 0,
								...(min !== undefined ? { min } : {}),
								...(max !== undefined ? { max } : {}),
								ok: false,
								reason: "empty item collection",
							},
						};
					}
					if (count === 0 && options.onEmpty === "pass") {
						return {
							status: "passed",
							details: {
								count: 0,
								...(min !== undefined ? { min } : {}),
								...(max !== undefined ? { max } : {}),
								ok: true,
							},
						};
					}
					const ok = inRange(count);
					return {
						status: ok ? "passed" : "failed",
						details: {
							count,
							...(min !== undefined ? { min } : {}),
							...(max !== undefined ? { max } : {}),
							ok,
						},
					};
				}

				const total = list.length;
				const onEmpty = options.onEmpty ?? "pass";
				if (total === 0) {
					if (onEmpty === "fail") {
						return {
							status: "failed",
							details: {
								total: 0,
								passed: 0,
								failed: 0,
								...(min !== undefined ? { min } : {}),
								...(max !== undefined ? { max } : {}),
								reason: "empty item collection",
								violations: [],
							},
						};
					}
					if (onEmpty === "skip") {
						return {
							status: "skipped",
							details: { total: 0, reason: "empty item collection" },
						};
					}
					return {
						status: "passed",
						details: {
							total: 0,
							passed: 0,
							failed: 0,
							...(min !== undefined ? { min } : {}),
							...(max !== undefined ? { max } : {}),
							violations: [],
						},
					};
				}

				const violations: Array<{
					key: string;
					count: number;
					min?: number;
					max?: number;
				}> = [];
				for (let index = 0; index < total; index += 1) {
					const item = list[index] as TItem;
					const count = countChildSize(options.of(item));
					if (!inRange(count)) {
						const itemKey = options.key
							? String(options.key(item, index))
							: defaultItemId(item, index);
						violations.push({
							key: itemKey,
							count,
							...(min !== undefined ? { min } : {}),
							...(max !== undefined ? { max } : {}),
						});
					}
				}

				return {
					status: violations.length === 0 ? "passed" : "failed",
					details: {
						total,
						passed: total - violations.length,
						failed: violations.length,
						...(min !== undefined ? { min } : {}),
						...(max !== undefined ? { max } : {}),
						violations,
					},
				};
			},
		},
		autoCheckKeys(options),
	);
}

/* ---------- 3. uniqueBy ---------- */

export interface UniqueByCheckOptions<
	TResult = unknown,
	TItem = unknown,
	TKey = unknown,
	TInput = unknown,
> extends CheckContractMeta {
	items: (
		ctx: CheckContext<TResult, TInput>,
	) => Promise<readonly TItem[]> | readonly TItem[];
	key?: (item: TItem) => TKey;
	/** Fan-out key extractor asserting cross-item (and intra-item) disjointness. */
	keys?: (item: TItem) => readonly TKey[];
	itemId?: (item: TItem, index: number) => string | number;
	nullish?: CheckNullishPolicy;
}

/** SQL UNIQUE / cross-item disjointness invariant over scalar, composite, or fan-out keys. */
export function uniqueBy<
	TResult = unknown,
	TItem = unknown,
	TKey = unknown,
	TInput = unknown,
>(
	options: UniqueByCheckOptions<TResult, TItem, TKey, TInput>,
): NamedComponent<CheckFn<TResult, TInput>> {
	if (!options.key && !options.keys) {
		throw new RuntimeValidationError(
			"check.uniqueBy requires either key or keys",
		);
	}
	if (options.key && options.keys) {
		throw new RuntimeValidationError(
			"check.uniqueBy accepts either key or keys, not both",
		);
	}
	const nullish = options.nullish ?? "skip";
	const itemsExpr = expr(options.items);
	const byExpr = Array.isArray(options.keys)
		? options.keys.map((k) => expr(k)).join(", ")
		: expr(options.keys ?? options.key);

	return markAutoDerived(
		{
			name: options.name,
			desc: options.desc ?? "Keys are unique across items",
			rule: options.rule ?? `unique(${itemsExpr} by ${byExpr})`,
			threshold: options.threshold ?? "0 duplicates",
			run: async (ctx): Promise<CheckOutcome> => {
				const list = await options.items(ctx);
				const seen = new CanonicalBucketMap<unknown, string[]>();
				const nullishViolations: Array<{
					key: null;
					count: number;
					items: string[];
					reason: string;
				}> = [];

				const recordKey = (rawKey: unknown, id: string): void => {
					if (isNullishValue(rawKey)) {
						if (nullish === "skip" || nullish === "ignore") {
							return;
						}
						if (nullish === "fail" || nullish === "mismatch") {
							nullishViolations.push({
								key: null,
								count: 1,
								items: [id],
								reason: "nullish_key",
							});
							return;
						}
						// "equal" / "bothNullMatch": canonicalize null/undefined together as null
						const normalizedNull = null;
						const existing = seen.get(normalizedNull);
						if (existing) existing.push(id);
						else seen.set(normalizedNull, [id]);
						return;
					}
					const existing = seen.get(rawKey);
					if (existing) {
						existing.push(id);
					} else {
						seen.set(rawKey, [id]);
					}
				};

				for (let index = 0; index < list.length; index += 1) {
					const item = list[index] as TItem;
					const id = options.itemId
						? String(options.itemId(item, index))
						: defaultItemId(item, index);
					if (options.keys) {
						const extracted = options.keys(item) ?? [];
						for (const k of extracted) {
							recordKey(k, id);
						}
					} else if (options.key) {
						recordKey(options.key(item), id);
					}
				}

				const duplicates: Array<{
					key: unknown;
					count: number;
					items: string[];
					reason?: string;
				}> = [...nullishViolations];

				for (const [key, itemIds] of seen.entries()) {
					if (itemIds.length > 1) {
						duplicates.push({
							key,
							count: itemIds.length,
							items: itemIds,
						});
					}
				}

				return {
					status: duplicates.length === 0 ? "passed" : "failed",
					details: {
						total: list.length,
						uniqueKeys: seen.size,
						duplicates,
					},
				};
			},
		},
		autoCheckKeys(options),
	);
}

/* ---------- 4. foreignKey ---------- */

export interface ForeignKeyCheckOptions<
	TResult = unknown,
	TFrom = unknown,
	TTo = unknown,
	TKey = unknown,
	TInput = unknown,
> extends CheckContractMeta {
	from: (
		ctx: CheckContext<TResult, TInput>,
	) => Promise<readonly TFrom[]> | readonly TFrom[];
	fromId?: (item: TFrom, index: number) => string | number;
	ref?: (item: TFrom) => TKey | null | undefined;
	refs?: (
		item: TFrom,
	) => readonly (TKey | null | undefined)[] | null | undefined;
	to: (
		ctx: CheckContext<TResult, TInput>,
	) => Promise<readonly TTo[]> | readonly TTo[];
	toKey: (target: TTo) => TKey;
	consistent?: (
		child: TFrom,
		parent: TTo,
		ctx: CheckContext<TResult, TInput>,
	) => Promise<ItemPredicateResult> | ItemPredicateResult;
	nullish?: CheckNullishPolicy;
}

/** Inclusion dependency (FOREIGN KEY) with optional equi-join consistency predicate. */
export function foreignKey<
	TResult = unknown,
	TFrom = unknown,
	TTo = unknown,
	TKey = unknown,
	TInput = unknown,
>(
	options: ForeignKeyCheckOptions<TResult, TFrom, TTo, TKey, TInput>,
): NamedComponent<CheckFn<TResult, TInput>> {
	if (!options.ref && !options.refs) {
		throw new RuntimeValidationError(
			"check.foreignKey requires either ref or refs",
		);
	}
	if (options.ref && options.refs) {
		throw new RuntimeValidationError(
			"check.foreignKey accepts either ref or refs, not both",
		);
	}
	const nullish = options.nullish ?? "skip";
	const fromExpr = expr(options.from);
	const refExpr = expr(options.ref ?? options.refs);
	const toExpr = expr(options.to);
	const toKeyExpr = expr(options.toKey);

	return markAutoDerived(
		{
			name: options.name,
			desc: options.desc ?? "Referenced keys exist in target collection",
			rule:
				options.rule ??
				`${fromExpr}[${refExpr}] -> ${toExpr}[${toKeyExpr}]${options.consistent ? ` where ${expr(options.consistent)}` : ""}${options.nullish ? ` (nullish: ${options.nullish})` : ""}`,
			threshold: options.threshold ?? "0 violations",
			run: async (ctx): Promise<CheckOutcome> => {
				const [children, parents] = await Promise.all([
					options.from(ctx),
					options.to(ctx),
				]);
				const parentIndex = new CanonicalBucketMap<unknown, TTo>();
				for (const parent of parents) {
					const pk = options.toKey(parent);
					if (!isNullishValue(pk) && !parentIndex.has(pk)) {
						parentIndex.set(pk, parent);
					}
				}

				let checkedRefs = 0;
				const violations: Array<{
					from: string;
					ref: unknown;
					reason: string;
					details?: unknown;
				}> = [];

				const checkSingleRef = async (
					child: TFrom,
					childId: string,
					rawRef: unknown,
				): Promise<void> => {
					if (isNullishValue(rawRef)) {
						if (nullish === "fail" || nullish === "mismatch") {
							violations.push({
								from: childId,
								ref: null,
								reason: "nullish_ref",
							});
						}
						return;
					}
					checkedRefs += 1;
					const target = parentIndex.get(rawRef);
					if (target === undefined) {
						violations.push({
							from: childId,
							ref: rawRef,
							reason: "missing_target",
						});
						return;
					}
					if (options.consistent) {
						const verdict = evaluatePredicateResult(
							await options.consistent(child, target, ctx),
						);
						if (!verdict.ok) {
							violations.push({
								from: childId,
								ref: rawRef,
								reason: verdict.reason ?? "inconsistent_target",
								...(verdict.details !== undefined
									? { details: verdict.details }
									: {}),
							});
						}
					}
				};

				for (let index = 0; index < children.length; index += 1) {
					const child = children[index] as TFrom;
					const childId = options.fromId
						? String(options.fromId(child, index))
						: defaultItemId(child, index);
					if (options.refs) {
						const refList = options.refs(child);
						if (isNullishValue(refList)) {
							if (nullish === "fail" || nullish === "mismatch") {
								violations.push({
									from: childId,
									ref: null,
									reason: "nullish_ref",
								});
							}
							continue;
						}
						for (const rawRef of refList) {
							await checkSingleRef(child, childId, rawRef);
						}
					} else if (options.ref) {
						await checkSingleRef(child, childId, options.ref(child));
					}
				}

				return {
					status: violations.length === 0 ? "passed" : "failed",
					details: {
						fromCount: children.length,
						toCount: parents.length,
						checkedRefs,
						violations,
					},
				};
			},
		},
		autoCheckKeys(options),
	);
}

/* ---------- 5. functionalDependency ---------- */

export interface FunctionalDependencyCheckOptions<
	TResult = unknown,
	TItem = unknown,
	TDet = unknown,
	TDep = unknown,
	TInput = unknown,
> extends CheckContractMeta {
	items: (
		ctx: CheckContext<TResult, TInput>,
	) => Promise<readonly TItem[]> | readonly TItem[];
	determinant: (item: TItem) => TDet;
	dependent: (item: TItem) => TDep;
	itemId?: (item: TItem, index: number) => string | number;
	nullish?: "skip" | "equal";
}

/** Codd functional dependency X -> Y: X(a) = X(b) implies Y(a) = Y(b). */
export function functionalDependency<
	TResult = unknown,
	TItem = unknown,
	TDet = unknown,
	TDep = unknown,
	TInput = unknown,
>(
	options: FunctionalDependencyCheckOptions<TResult, TItem, TDet, TDep, TInput>,
): NamedComponent<CheckFn<TResult, TInput>> {
	const nullish = options.nullish ?? "skip";
	const itemsExpr = expr(options.items);
	const detExpr = expr(options.determinant);
	const depExpr = expr(options.dependent);

	return markAutoDerived(
		{
			name: options.name,
			desc: options.desc ?? "Determinant uniquely determines dependent value",
			rule: options.rule ?? `in ${itemsExpr}: ${detExpr} -> ${depExpr}`,
			threshold: options.threshold ?? "0 conflicting determinants",
			run: async (ctx): Promise<CheckOutcome> => {
				const list = await options.items(ctx);
				const groups = new CanonicalBucketMap<
					unknown,
					CanonicalBucketMap<unknown, string[]>
				>();

				for (let index = 0; index < list.length; index += 1) {
					const item = list[index] as TItem;
					const rawDet = options.determinant(item);
					if (isNullishValue(rawDet) && nullish === "skip") {
						continue;
					}
					const detKey = isNullishValue(rawDet) ? null : rawDet;
					const rawDep = options.dependent(item);
					const id = options.itemId
						? String(options.itemId(item, index))
						: defaultItemId(item, index);

					let depMap = groups.get(detKey);
					if (!depMap) {
						depMap = new CanonicalBucketMap<unknown, string[]>();
						groups.set(detKey, depMap);
					}
					const depItems = depMap.get(rawDep);
					if (depItems) {
						depItems.push(id);
					} else {
						depMap.set(rawDep, [id]);
					}
				}

				const violations: Array<{
					determinant: unknown;
					dependents: Array<{ value: unknown; count: number; items: string[] }>;
				}> = [];

				for (const [det, depMap] of groups.entries()) {
					if (depMap.size > 1) {
						const dependents: Array<{
							value: unknown;
							count: number;
							items: string[];
						}> = [];
						for (const [depVal, itemIds] of depMap.entries()) {
							dependents.push({
								value: depVal,
								count: itemIds.length,
								items: itemIds,
							});
						}
						violations.push({ determinant: det, dependents });
					}
				}

				return {
					status: violations.length === 0 ? "passed" : "failed",
					details: {
						total: list.length,
						determinants: groups.size,
						violations,
					},
				};
			},
		},
		autoCheckKeys(options),
	);
}

/* ---------- 6. setCover ---------- */

export interface SetCoverCheckOptions<
	TResult = unknown,
	TInput = unknown,
	TElement = unknown,
> extends CheckContractMeta {
	mode: SetRelationMode;
	observed: (
		ctx: CheckContext<TResult, TInput>,
	) => Promise<readonly TElement[]> | readonly TElement[];
	expected: (
		ctx: CheckContext<TResult, TInput>,
	) => Promise<readonly TElement[]> | readonly TElement[];
	onEmptyExpected?: EmptyCollectionPolicy;
}

function setCoverDefaultDesc(mode: SetRelationMode): string {
	switch (mode) {
		case "bijection":
			return "1-to-1 bijection between observed and expected sets";
		case "setEqual":
			return "Observed and expected sets contain the same elements";
		case "superset":
			return "Observed set is a superset of expected";
		case "subset":
			return "Observed set is a subset of expected";
		case "disjoint":
			return "Observed and expected sets are disjoint";
	}
}

/** Universal set-relation check (bijection | setEqual | superset | subset | disjoint). */
export function setCover<TResult = unknown, TInput = unknown>(
	options: SetCoverCheckOptions<TResult, TInput>,
): BoundCheck<TResult, TInput>;
export function setCover<
	TResult = unknown,
	TInput = unknown,
	TElement = unknown,
>(
	options: SetCoverCheckOptions<TResult, TInput, TElement>,
): BoundCheck<TResult, TInput>;
export function setCover<
	TResult = unknown,
	TInput = unknown,
	TElement = unknown,
>(
	options: SetCoverCheckOptions<TResult, TInput, TElement>,
): BoundCheck<TResult, TInput> {
	const run: CheckFn<TResult, TInput> = async (ctx): Promise<CheckOutcome> => {
		const [obsList, expList] = await Promise.all([
			options.observed(ctx),
			options.expected(ctx),
		]);

		const expectedMap = new CanonicalBucketMap<unknown, true>();
		for (const member of expList) {
			expectedMap.set(member, true);
		}

		const seenObserved = new CanonicalBucketMap<unknown, number>();
		const unknown: unknown[] = [];
		const duplicates: unknown[] = [];
		const overlap: unknown[] = [];

		for (const element of obsList) {
			const prevCount = seenObserved.get(element) ?? 0;
			const inExpected = expectedMap.has(element);
			if (!inExpected) {
				unknown.push(element);
			} else if (prevCount === 0) {
				overlap.push(element);
			}
			if (prevCount >= 1) {
				duplicates.push(element);
			}
			seenObserved.set(element, prevCount + 1);
		}

		const missing: unknown[] = [];
		for (const [member] of expectedMap.entries()) {
			if (!seenObserved.has(member)) {
				missing.push(member);
			}
		}

		if (expectedMap.size === 0 && options.onEmptyExpected !== undefined) {
			if (options.onEmptyExpected === "skip") {
				return {
					status: "skipped",
					details: {
						mode: options.mode,
						ok: false,
						universe: 0,
						selected: obsList.length,
						missing,
						unknown,
						duplicates,
						reason: "empty expected set",
					},
				};
			}
			if (options.onEmptyExpected === "fail") {
				return {
					status: "failed",
					details: {
						mode: options.mode,
						ok: false,
						universe: 0,
						selected: obsList.length,
						missing,
						unknown,
						duplicates,
						reason: "empty expected set",
					},
				};
			}
		}

		let ok: boolean;
		switch (options.mode) {
			case "bijection":
				ok =
					unknown.length === 0 &&
					duplicates.length === 0 &&
					missing.length === 0;
				break;
			case "setEqual":
				ok = unknown.length === 0 && missing.length === 0;
				break;
			case "superset":
				ok = missing.length === 0;
				break;
			case "subset":
				ok = unknown.length === 0;
				break;
			case "disjoint":
				ok = overlap.length === 0;
				break;
		}

		return {
			status: ok ? "passed" : "failed",
			details: {
				mode: options.mode,
				ok,
				universe: expectedMap.size,
				selected: obsList.length,
				missing,
				unknown,
				duplicates,
				...(options.mode === "disjoint" ? { overlap } : {}),
			},
		};
	};
	const obsExpr = expr(options.observed);
	const expExpr = expr(options.expected);
	const fn: CheckFn<TResult, TInput> = (ctx) => run(ctx);
	Object.defineProperty(fn, "name", {
		value: options.name,
		configurable: true,
	});
	return markAutoDerived(
		Object.assign(fn, {
			desc: options.desc ?? setCoverDefaultDesc(options.mode),
			rule:
				options.rule ??
				`${options.mode}(observed: ${obsExpr}, expected: ${expExpr})`,
			threshold: options.threshold ?? "0 violations",
			run,
		}) as BoundCheck<TResult, TInput>,
		autoCheckKeys(options),
	);
}

/* ---------- 7. attemptInvariant ---------- */

export interface AttemptInvariantOptions {
	name?: string;
	desc?: string;
	rule?: string;
	threshold?: string;
	maxFailed?: number;
	maxRunaway?: number;
	maxRetries?: number;
}

/** Layer-1 execution invariant over journaled attempt failures, max_tokens runaways, and retries. */
export function attemptInvariant<TResult = unknown, TInput = unknown>(
	options?: AttemptInvariantOptions,
): NamedComponent<CheckFn<TResult, TInput>> {
	const hasExplicitBound =
		options?.maxFailed !== undefined ||
		options?.maxRunaway !== undefined ||
		options?.maxRetries !== undefined;
	const maxFailed = hasExplicitBound ? options?.maxFailed : 0;
	const maxRunaway = options?.maxRunaway;
	const maxRetries = options?.maxRetries;

	const defaultRule = `failedAttempts <= ${maxFailed ?? "inf"} && runawayAttempts <= ${maxRunaway ?? "inf"}${maxRetries !== undefined ? ` && retries <= ${maxRetries}` : ""}`;

	return markAutoDerived(
		{
			name: options?.name ?? "attempts",
			desc:
				options?.desc ?? "LLM failed and truncated attempts stay within limits",
			rule: options?.rule ?? defaultRule,
			threshold: options?.threshold ?? "0 violations",
			run: async ({ journal, runId }): Promise<CheckOutcome> => {
				let failedAttempts = 0;
				let runawayAttempts = 0;
				let retries = 0;
				let totalAttempts = 0;

				if (typeof journal.runStats === "function") {
					const stats = await journal.runStats(runId);
					failedAttempts = stats.attempts.error;
					runawayAttempts = stats.attempts.runaway;
					totalAttempts = stats.attempts.total;
					if (typeof journal.countRetries === "function") {
						retries = await journal.countRetries(runId);
					} else {
						retries = stats.attempts.retried;
					}
				} else if (typeof journal.countAttempts === "function") {
					failedAttempts = await journal.countAttempts(runId, "error");
					if (maxRetries !== undefined) {
						retries = await journal.countAttempts(runId, "retried");
					}
				}

				const violations: string[] = [];
				if (maxFailed !== undefined && failedAttempts > maxFailed) {
					violations.push(`failedAttempts ${failedAttempts} > ${maxFailed}`);
				}
				if (maxRunaway !== undefined && runawayAttempts > maxRunaway) {
					violations.push(`runawayAttempts ${runawayAttempts} > ${maxRunaway}`);
				}
				if (maxRetries !== undefined && retries > maxRetries) {
					violations.push(`retries ${retries} > ${maxRetries}`);
				}

				return {
					status: violations.length === 0 ? "passed" : "failed",
					details: {
						failedAttempts,
						runawayAttempts,
						retries,
						totalAttempts,
						...(maxFailed !== undefined ? { maxFailed } : {}),
						...(maxRunaway !== undefined ? { maxRunaway } : {}),
						...(maxRetries !== undefined ? { maxRetries } : {}),
						...(violations.length > 0 ? { violations } : {}),
					},
				};
			},
		},
		autoCheckKeys(options ?? {}),
	);
}

/* ---------- 8. implication ---------- */

export interface ImplicationCheckOptions<
	TResult = unknown,
	TItem = unknown,
	TInput = unknown,
> extends CheckContractMeta {
	items: (
		ctx: CheckContext<TResult, TInput>,
	) => Promise<readonly TItem[]> | readonly TItem[];
	key?: (item: TItem, index: number) => string | number;
	when: (
		item: TItem,
		ctx: CheckContext<TResult, TInput>,
	) => Promise<boolean> | boolean;
	then: (
		item: TItem,
		ctx: CheckContext<TResult, TInput>,
	) => Promise<ItemPredicateResult> | ItemPredicateResult;
	onEmpty?: EmptyCollectionPolicy;
}

/** Conditional tuple implication invariant: for every item x in R, when(x) => then(x). */
export function implication<
	TResult = unknown,
	TItem = unknown,
	TInput = unknown,
>(
	options: ImplicationCheckOptions<TResult, TItem, TInput>,
): BoundCheck<TResult, TInput> {
	const onEmpty = options.onEmpty ?? "pass";
	const itemsExpr = expr(options.items);
	const whenExpr = expr(options.when);
	const thenExpr = expr(options.then);

	const run: CheckFn<TResult, TInput> = async (ctx): Promise<CheckOutcome> => {
		const list = await options.items(ctx);
		const total = list.length;
		if (total === 0) {
			if (onEmpty === "fail") {
				return {
					status: "failed",
					details: {
						total: 0,
						applicable: 0,
						passed: 0,
						failed: 0,
						reason: "empty item collection",
						violations: [],
					},
				};
			}
			if (onEmpty === "skip") {
				return {
					status: "skipped",
					details: {
						total: 0,
						applicable: 0,
						reason: "empty item collection",
					},
				};
			}
			return {
				status: "passed",
				details: {
					total: 0,
					applicable: 0,
					passed: 0,
					failed: 0,
					violations: [],
				},
			};
		}

		let applicable = 0;
		const violations: Array<{
			key: string;
			reason?: string;
			details?: unknown;
		}> = [];

		for (let index = 0; index < total; index += 1) {
			const item = list[index] as TItem;
			if (!(await options.when(item, ctx))) {
				continue;
			}
			applicable += 1;
			const verdict = evaluatePredicateResult(await options.then(item, ctx));
			if (!verdict.ok) {
				const itemKey = options.key
					? String(options.key(item, index))
					: defaultItemId(item, index);
				violations.push({
					key: itemKey,
					...(verdict.reason !== undefined ? { reason: verdict.reason } : {}),
					...(verdict.details !== undefined
						? { details: verdict.details }
						: {}),
				});
			}
		}

		return {
			status: violations.length === 0 ? "passed" : "failed",
			details: {
				total,
				applicable,
				passed: applicable - violations.length,
				failed: violations.length,
				violations,
			},
		};
	};

	const fn: CheckFn<TResult, TInput> = (ctx) => run(ctx);
	Object.defineProperty(fn, "name", {
		value: options.name,
		configurable: true,
	});
	return markAutoDerived(
		Object.assign(fn, {
			desc:
				options.desc ??
				"Conditional field/tuple implication holds whenever antecedent is true",
			rule:
				options.rule ?? `for all in ${itemsExpr}: ${whenExpr} => ${thenExpr}`,
			threshold: options.threshold ?? "0 violations",
			run,
		}) as BoundCheck<TResult, TInput>,
		autoCheckKeys(options),
	);
}

/* ---------- 9. groundedQuote ---------- */

export interface QuoteGroundingResult {
	exactSubstring: boolean;
	tokenContainment: number;
	score: number;
}

const DOUBLE_QUOTE_FOLD_RE =
	/[\u00AB\u00BB\u201E\u201C\u201D\u201F\u300C\u300D\u300E\u300F]/gu;
const SINGLE_QUOTE_FOLD_RE = /[\u2018\u2019\u201A\u201B\u2039\u203A]/gu;
const DASH_FOLD_RE = /[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/gu;
const ALNUM_TOKEN_RE = /[\p{L}\p{N}]+/gu;

function normalizeQuoteSurface(text: string): string {
	return text
		.normalize("NFKC")
		.replace(DOUBLE_QUOTE_FOLD_RE, '"')
		.replace(SINGLE_QUOTE_FOLD_RE, "'")
		.replace(DASH_FOLD_RE, "-")
		.toLowerCase()
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * Pure domain- and language-agnostic quote grounding scorer shared between
 * `check.groundedQuote` and `metric.quoteGrounding`.
 */
export function computeQuoteGrounding(
	rawQuote: string,
	rawSource: string | null | undefined,
): QuoteGroundingResult {
	if (
		!rawSource ||
		typeof rawSource !== "string" ||
		!rawQuote ||
		typeof rawQuote !== "string" ||
		rawQuote.trim().length === 0
	) {
		return { exactSubstring: false, tokenContainment: 0, score: 0 };
	}

	const normQuote = normalizeQuoteSurface(rawQuote)
		.replace(/^["']+|["']+$/g, "")
		.trim();
	if (normQuote.length === 0) {
		return { exactSubstring: false, tokenContainment: 0, score: 0 };
	}

	const normSource = normalizeQuoteSurface(rawSource);
	if (normSource.includes(normQuote)) {
		return { exactSubstring: true, tokenContainment: 1, score: 1 };
	}

	const qTokens = normQuote.match(ALNUM_TOKEN_RE) ?? [];
	const sTokensList = normSource.match(ALNUM_TOKEN_RE) ?? [];
	if (qTokens.length === 0 || sTokensList.length === 0) {
		return { exactSubstring: false, tokenContainment: 0, score: 0 };
	}

	const alnumFoldedQuote = qTokens.join(" ");
	const alnumFoldedSource = sTokensList.join(" ");
	if (
		alnumFoldedQuote.length > 0 &&
		alnumFoldedSource.includes(alnumFoldedQuote)
	) {
		return { exactSubstring: true, tokenContainment: 1, score: 1 };
	}

	const sTokens = new Set(sTokensList);
	const qTokensSet = new Set<string>();
	for (const qt of qTokens) {
		if (sTokens.has(qt)) {
			qTokensSet.add(qt);
		}
	}
	if (qTokensSet.size === 0) {
		return { exactSubstring: false, tokenContainment: 0, score: 0 };
	}

	const hits: Array<{ pos: number; tok: string }> = [];
	for (let pos = 0; pos < sTokensList.length; pos += 1) {
		const tok = sTokensList[pos] as string;
		if (qTokensSet.has(tok)) {
			hits.push({ pos, tok });
		}
	}

	const qLen = qTokens.length;
	const maxWindowSpan = Math.max(qLen + 6, Math.ceil(qLen * 1.5));
	const dp = new Uint32Array(qLen + 1);
	let bestMatched = 0;

	for (let hIdx = 0; hIdx < hits.length; hIdx += 1) {
		if (hits.length - hIdx <= bestMatched) break;
		const startPos = (hits[hIdx] as { pos: number; tok: string }).pos;
		let endIdx = hIdx;
		while (
			endIdx < hits.length &&
			(hits[endIdx] as { pos: number; tok: string }).pos - startPos <
				maxWindowSpan
		) {
			endIdx += 1;
		}
		if (endIdx - hIdx <= bestMatched) continue;

		dp.fill(0);
		for (let wIdx = hIdx; wIdx < endIdx; wIdx += 1) {
			const wt = (hits[wIdx] as { pos: number; tok: string }).tok;
			let prevDiag = 0;
			for (let j = 0; j < qLen; j += 1) {
				const temp = dp[j + 1] as number;
				if (wt === qTokens[j]) {
					dp[j + 1] = prevDiag + 1;
				} else {
					const left = dp[j] as number;
					if (left > temp) dp[j + 1] = left;
				}
				prevDiag = temp;
			}
		}
		const matched = dp[qLen] as number;
		if (matched > bestMatched) {
			bestMatched = matched;
			if (bestMatched === qLen) break;
		}
	}

	const tokenContainment = bestMatched / qLen;
	// Non-contiguous subsequence matches (exactSubstring === false) stay strictly < 1
	// so default minContainment = 1 enforces contiguous substring/token grounding.
	const score = bestMatched === qLen ? qLen / (qLen + 1) : tokenContainment;
	return {
		exactSubstring: false,
		tokenContainment,
		score,
	};
}

export interface GroundedQuoteCheckOptions<
	TResult = unknown,
	TItem = unknown,
	TInput = unknown,
> extends CheckContractMeta {
	items: (
		ctx: CheckContext<TResult, TInput>,
	) => Promise<readonly TItem[]> | readonly TItem[];
	key?: (item: TItem, index: number) => string | number;
	quote: (item: TItem) => string | null | undefined;
	sourceText: (
		item: TItem,
		ctx: CheckContext<TResult, TInput>,
	) => string | null | undefined;
	minContainment?: number;
	onEmpty?: EmptyCollectionPolicy;
}

/** Verifies extracted quotes against their referenced source text. */
export function groundedQuote<
	TResult = unknown,
	TItem = unknown,
	TInput = unknown,
>(
	options: GroundedQuoteCheckOptions<TResult, TItem, TInput>,
): BoundCheck<TResult, TInput> {
	const minContainment = options.minContainment ?? 1;
	if (
		!Number.isFinite(minContainment) ||
		minContainment < 0 ||
		minContainment > 1
	) {
		throw new RuntimeValidationError(
			`check.groundedQuote minContainment must be between 0 and 1; received ${minContainment}`,
		);
	}
	const onEmpty = options.onEmpty ?? "pass";
	const itemsExpr = expr(options.items);
	const quoteExpr = expr(options.quote);
	const sourceExpr = expr(options.sourceText);

	const run: CheckFn<TResult, TInput> = async (ctx): Promise<CheckOutcome> => {
		const list = await options.items(ctx);
		const total = list.length;
		if (total === 0) {
			if (onEmpty === "fail") {
				return {
					status: "failed",
					details: {
						total: 0,
						checked: 0,
						passed: 0,
						failed: 0,
						reason: "empty item collection",
						violations: [],
					},
				};
			}
			if (onEmpty === "skip") {
				return {
					status: "skipped",
					details: {
						total: 0,
						checked: 0,
						reason: "empty item collection",
					},
				};
			}
			return {
				status: "passed",
				details: {
					total: 0,
					checked: 0,
					passed: 0,
					failed: 0,
					violations: [],
				},
			};
		}

		let checked = 0;
		const violations: Array<{
			key: string;
			score: number;
			reason: string;
		}> = [];

		for (let index = 0; index < total; index += 1) {
			const item = list[index] as TItem;
			const rawQuote = options.quote(item);
			if (rawQuote === null || rawQuote === undefined) {
				continue;
			}
			checked += 1;
			const itemKey = options.key
				? String(options.key(item, index))
				: defaultItemId(item, index);
			if (typeof rawQuote !== "string" || rawQuote.trim().length === 0) {
				violations.push({
					key: itemKey,
					score: 0,
					reason: "empty_quote",
				});
				continue;
			}
			const rawSource = options.sourceText(item, ctx);
			if (
				rawSource === null ||
				rawSource === undefined ||
				typeof rawSource !== "string" ||
				rawSource.trim().length === 0
			) {
				violations.push({
					key: itemKey,
					score: 0,
					reason: "missing_source",
				});
				continue;
			}
			const grounding = computeQuoteGrounding(rawQuote, rawSource);
			if (grounding.score < minContainment) {
				violations.push({
					key: itemKey,
					score: grounding.score,
					reason: "ungrounded_quote",
				});
			}
		}

		return {
			status: violations.length === 0 ? "passed" : "failed",
			details: {
				total,
				checked,
				passed: checked - violations.length,
				failed: violations.length,
				violations,
			},
		};
	};

	const fn: CheckFn<TResult, TInput> = (ctx) => run(ctx);
	Object.defineProperty(fn, "name", {
		value: options.name,
		configurable: true,
	});
	return markAutoDerived(
		Object.assign(fn, {
			desc:
				options.desc ??
				"Extracted quotes are grounded in their referenced source text",
			rule:
				options.rule ??
				`for all in ${itemsExpr}: quote(${quoteExpr}) grounded in ${sourceExpr} (>= ${minContainment})`,
			threshold: options.threshold ?? "0 violations",
			run,
		}) as BoundCheck<TResult, TInput>,
		autoCheckKeys(options),
	);
}

export const check = Object.freeze({
	coverage,
	everyItem,
	cardinality,
	uniqueBy,
	foreignKey,
	functionalDependency,
	setCover,
	attempts: attemptInvariant,
	implication,
	groundedQuote,
} as const);

/** Check factory namespace pre-bound to a probe's `<TResult, TInput>` types. */
export interface BoundCheckNamespace<TResult = unknown, TInput = unknown> {
	coverage(
		options?: CoverageOptions<TResult, TInput>,
	): CoverageCheckFn<TResult, TInput>;
	everyItem<TItem = unknown>(
		options: EveryItemCheckOptions<TResult, TItem, TInput>,
	): NamedComponent<CheckFn<TResult, TInput>>;
	cardinality<TItem = unknown>(
		options: CardinalityCheckOptions<TResult, TItem, TInput>,
	): NamedComponent<CheckFn<TResult, TInput>>;
	uniqueBy<TItem = unknown, TKey = unknown>(
		options: UniqueByCheckOptions<TResult, TItem, TKey, TInput>,
	): NamedComponent<CheckFn<TResult, TInput>>;
	foreignKey<TFrom = unknown, TTo = unknown, TKey = unknown>(
		options: ForeignKeyCheckOptions<TResult, TFrom, TTo, TKey, TInput>,
	): NamedComponent<CheckFn<TResult, TInput>>;
	functionalDependency<TItem = unknown, TDet = unknown, TDep = unknown>(
		options: FunctionalDependencyCheckOptions<
			TResult,
			TItem,
			TDet,
			TDep,
			TInput
		>,
	): NamedComponent<CheckFn<TResult, TInput>>;
	setCover<TElement = unknown>(
		options: SetCoverCheckOptions<TResult, TInput, TElement>,
	): BoundCheck<TResult, TInput>;
	attempts(
		options?: AttemptInvariantOptions,
	): NamedComponent<CheckFn<TResult, TInput>>;
	implication<TItem = unknown>(
		options: ImplicationCheckOptions<TResult, TItem, TInput>,
	): BoundCheck<TResult, TInput>;
	groundedQuote<TItem = unknown>(
		options: GroundedQuoteCheckOptions<TResult, TItem, TInput>,
	): BoundCheck<TResult, TInput>;
}

/** Return the `check` factory namespace pre-bound to `<TResult, TInput>`. */
export function createBoundCheck<
	TResult = unknown,
	TInput = unknown,
>(): BoundCheckNamespace<TResult, TInput> {
	return check as unknown as BoundCheckNamespace<TResult, TInput>;
}
