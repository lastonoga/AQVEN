import { bindMatcher, hasDeferredMatcher } from "./combinators";
import {
	type AnyFieldMatcher,
	type AnyFieldRule,
	type ClusteringPolicy,
	type FieldComparisonValues,
	type FieldMatchContext,
	type FieldMatcher,
	type FieldMergeStats,
	type IndexedItem,
	type ItemRef,
	type MatchRelation,
	type MatchResult,
	type MatcherResources,
	type MaybePromise,
	type MergeFieldEntry,
	type MergeFieldsConfig,
	type MergeLogic,
	type MergeResult,
	fieldMatcherBrand,
} from "./declarations";
import { MatcherConfigError, MergeContractError } from "./errors";

interface RuntimeExtractor {
	(value: unknown): unknown;
	readonly prepare?: (values: readonly unknown[]) => MaybePromise<unknown>;
}

interface RuntimeMatcher {
	readonly prepare?: (values: readonly unknown[]) => MaybePromise<unknown>;
	compare(
		left: unknown,
		right: unknown,
		context: FieldMatchContext<unknown, unknown>,
	): MatchResult;
}

interface RuntimeField<Item> {
	name: string;
	select?: (item: Readonly<Item>) => unknown;
	extractor: RuntimeExtractor;
	matcher: RuntimeMatcher;
}

interface PreparedField<Item> extends RuntimeField<Item> {
	raw: unknown[];
	extracted: unknown[];
	context: FieldMatchContext<unknown, unknown>;
}

export type ClusterIndicesFn<Item> = (
	items: readonly IndexedItem<Item>[],
	comparisons: readonly MatchRelation<Item>[],
) => readonly (readonly number[])[];

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function owns(value: object, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(value, key);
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

function eraseField<Item>(
	name: string,
	entry: MergeFieldEntry<Item>,
): RuntimeField<Item> {
	if (!isRecord(entry)) {
		throw new MatcherConfigError(
			`field ${JSON.stringify(name)} must be an object`,
		);
	}
	if (isBareMatcher(entry)) {
		if (entry.prepare !== undefined && typeof entry.prepare !== "function") {
			throw new MatcherConfigError(
				`field ${JSON.stringify(name)} matcher prepare must be a function`,
			);
		}
		return {
			name,
			extractor: (value: unknown) => value,
			matcher: entry as unknown as RuntimeMatcher,
		};
	}
	const rule = entry as AnyFieldRule<Item>;
	if (rule.select !== undefined && typeof rule.select !== "function") {
		throw new MatcherConfigError(
			`field ${JSON.stringify(name)} select must be a function`,
		);
	}
	if (rule.extractor !== undefined && typeof rule.extractor !== "function") {
		throw new MatcherConfigError(
			`field ${JSON.stringify(name)} extractor must be a function`,
		);
	}
	if (
		rule.extractor?.prepare !== undefined &&
		typeof rule.extractor.prepare !== "function"
	) {
		throw new MatcherConfigError(
			`field ${JSON.stringify(name)} extractor prepare must be a function`,
		);
	}
	const matcher: unknown = rule.matcher;
	if (
		!isRecord(matcher) ||
		(matcher as unknown as { readonly [fieldMatcherBrand]?: unknown })[
			fieldMatcherBrand
		] !== true ||
		typeof matcher.compare !== "function"
	) {
		throw new MatcherConfigError(
			`field ${JSON.stringify(name)} matcher must be a branded FieldMatcher`,
		);
	}
	if (matcher.prepare !== undefined && typeof matcher.prepare !== "function") {
		throw new MatcherConfigError(
			`field ${JSON.stringify(name)} matcher prepare must be a function`,
		);
	}
	// This is the single heterogeneous-record erasure point. Every selected,
	// extracted and compared value remains unknown throughout the public path.
	return {
		name,
		...(rule.select === undefined ? {} : { select: rule.select }),
		extractor: (rule.extractor ??
			((value: unknown) => value)) as RuntimeExtractor,
		matcher: matcher as unknown as RuntimeMatcher,
	};
}

function validateClusteringPolicy(
	clustering: ClusteringPolicy | undefined,
): ClusteringPolicy {
	if (clustering === undefined) return "connected";
	if (clustering === "connected" || clustering === "complete") {
		return clustering;
	}
	if (
		isRecord(clustering) &&
		clustering.mode === "bounded" &&
		typeof clustering.maxSize === "number" &&
		Number.isInteger(clustering.maxSize) &&
		clustering.maxSize >= 1
	) {
		return clustering as ClusteringPolicy;
	}
	throw new MatcherConfigError(
		`invalid clustering policy: expected "connected", "complete", or { mode: "bounded", maxSize >= 1 }`,
	);
}

function validateMatchResult(name: string, result: MatchResult): MatchResult {
	if (!isRecord(result)) {
		throw new MergeContractError(
			`matcher for field ${JSON.stringify(name)} must return an object`,
		);
	}
	if (!Number.isFinite(result.score) || !Number.isFinite(result.threshold)) {
		throw new MergeContractError(
			`matcher for field ${JSON.stringify(name)} must return finite score and threshold`,
		);
	}
	if (
		typeof result.passed !== "boolean" ||
		result.passed !== result.score >= result.threshold
	) {
		throw new MergeContractError(
			`matcher for field ${JSON.stringify(name)} returned inconsistent passed/score/threshold`,
		);
	}
	return result;
}

async function prepareField<Item>(
	field: RuntimeField<Item>,
	items: readonly IndexedItem<Item>[],
): Promise<PreparedField<Item>> {
	const raw: unknown[] = [];
	const extracted: unknown[] = [];
	for (const indexed of items) {
		const value = field.select ? field.select(indexed.item) : indexed.item;
		raw.push(value);
		extracted.push(field.extractor(value));
	}
	const values = [...new Set(extracted)];
	const prepare = field.matcher.prepare ?? field.extractor.prepare;
	const prepared = prepare ? await prepare(values) : undefined;
	return {
		...field,
		raw,
		extracted,
		context: { prepared, values },
	};
}

function createUnionFind(size: number): {
	union(left: number, right: number): void;
	find(index: number): number;
} {
	const parent = Array.from({ length: size }, (_, index) => index);
	const rank = Array.from({ length: size }, () => 0);
	function find(start: number): number {
		let root = start;
		while (parent[root] !== root) root = parent[root];
		let current = start;
		while (parent[current] !== current) {
			const next = parent[current];
			parent[current] = root;
			current = next;
		}
		return root;
	}
	return {
		find,
		union(left, right) {
			let a = find(left);
			let b = find(right);
			if (a === b) return;
			if (rank[a] < rank[b]) [a, b] = [b, a];
			parent[b] = a;
			if (rank[a] === rank[b]) rank[a] += 1;
		},
	};
}

function componentsFromUnionFind(
	size: number,
	unionFind: ReturnType<typeof createUnionFind>,
): number[][] {
	const components = new Map<number, number[]>();
	for (let index = 0; index < size; index += 1) {
		const root = unionFind.find(index);
		const component = components.get(root);
		if (component) component.push(index);
		else components.set(root, [index]);
	}
	return [...components.values()];
}

function pairKey(left: number, right: number): string {
	return left < right ? `${left}:${right}` : `${right}:${left}`;
}

function completeLinkageClusters<Item>(
	size: number,
	comparisons: readonly MatchRelation<Item>[],
): number[][] {
	const edgeScores = new Map<string, number>();
	for (const comparison of comparisons) {
		if (comparison.match) {
			edgeScores.set(
				pairKey(comparison.left.index, comparison.right.index),
				comparison.score,
			);
		}
	}
	const clusters: number[][] = Array.from({ length: size }, (_, i) => [i]);
	while (clusters.length > 1) {
		let bestA = -1;
		let bestB = -1;
		let bestScore = Number.NEGATIVE_INFINITY;
		for (let a = 0; a < clusters.length; a += 1) {
			for (let b = a + 1; b < clusters.length; b += 1) {
				let minLinkScore = Number.POSITIVE_INFINITY;
				let allMatch = true;
				for (const u of clusters[a]) {
					for (const v of clusters[b]) {
						const edgeScore = edgeScores.get(pairKey(u, v));
						if (edgeScore === undefined) {
							allMatch = false;
							break;
						}
						if (edgeScore < minLinkScore) minLinkScore = edgeScore;
					}
					if (!allMatch) break;
				}
				if (!allMatch) continue;
				if (minLinkScore > bestScore) {
					bestScore = minLinkScore;
					bestA = a;
					bestB = b;
				}
			}
		}
		if (bestA === -1) break;
		clusters[bestA] = [...clusters[bestA], ...clusters[bestB]].sort(
			(x, y) => x - y,
		);
		clusters.splice(bestB, 1);
	}
	return clusters;
}

function boundedClusters<Item>(
	size: number,
	comparisons: readonly MatchRelation<Item>[],
	maxSize: number,
): number[][] {
	if (maxSize === 1) {
		return Array.from({ length: size }, (_, i) => [i]);
	}
	const edges = comparisons
		.filter((c) => c.match)
		.sort((a, b) => {
			if (b.score !== a.score) return b.score - a.score;
			if (a.left.index !== b.left.index) return a.left.index - b.left.index;
			return a.right.index - b.right.index;
		});
	const unionFind = createUnionFind(size);
	const sizes = Array.from({ length: size }, () => 1);
	for (const edge of edges) {
		const rootA = unionFind.find(edge.left.index);
		const rootB = unionFind.find(edge.right.index);
		if (rootA === rootB) continue;
		if (sizes[rootA] + sizes[rootB] <= maxSize) {
			unionFind.union(rootA, rootB);
			const newRoot = unionFind.find(rootA);
			const combined = sizes[rootA] + sizes[rootB];
			sizes[rootA] = combined;
			sizes[rootB] = combined;
			sizes[newRoot] = combined;
		}
	}
	return componentsFromUnionFind(size, unionFind);
}

function clusterByPolicy<Item>(
	items: readonly IndexedItem<Item>[],
	comparisons: readonly MatchRelation<Item>[],
	policy: ClusteringPolicy,
): number[][] {
	if (policy === "complete") {
		return completeLinkageClusters(items.length, comparisons);
	}
	if (policy !== "connected") {
		return boundedClusters(items.length, comparisons, policy.maxSize);
	}
	const unionFind = createUnionFind(items.length);
	for (const comparison of comparisons) {
		if (comparison.match) {
			unionFind.union(comparison.left.index, comparison.right.index);
		}
	}
	return componentsFromUnionFind(items.length, unionFind);
}

function byFieldStats<Item>(
	fieldNames: readonly string[],
	comparisons: readonly MatchRelation<Item>[],
): Record<string, FieldMergeStats> {
	const aggregates = new Map<
		string,
		{ count: number; matches: number; sum: number; min: number; max: number }
	>();
	for (const name of fieldNames) {
		aggregates.set(name, { count: 0, matches: 0, sum: 0, min: 0, max: 0 });
	}
	for (const comparison of comparisons) {
		for (const [name, field] of Object.entries(comparison.fields)) {
			let aggregate = aggregates.get(name);
			if (!aggregate) {
				aggregate = { count: 0, matches: 0, sum: 0, min: 0, max: 0 };
				aggregates.set(name, aggregate);
			}
			if (field.notApplicable) continue;
			aggregate.count += 1;
			if (field.passed) aggregate.matches += 1;
			aggregate.sum += field.score;
			aggregate.min =
				aggregate.count === 1
					? field.score
					: Math.min(aggregate.min, field.score);
			aggregate.max =
				aggregate.count === 1
					? field.score
					: Math.max(aggregate.max, field.score);
		}
	}
	return Object.fromEntries(
		[...aggregates].map(([name, aggregate]) => [
			name,
			{
				comparisonCount: aggregate.count,
				matchCount: aggregate.matches,
				meanScore: aggregate.count === 0 ? 0 : aggregate.sum / aggregate.count,
				minScore: aggregate.count === 0 ? 0 : aggregate.min,
				maxScore: aggregate.count === 0 ? 0 : aggregate.max,
			},
		]),
	);
}

function compareItems<Item>(
	items: readonly IndexedItem<Item>[],
	fields: readonly PreparedField<Item>[],
): MatchRelation<Item>[] {
	const comparisons: MatchRelation<Item>[] = [];
	for (let leftIndex = 0; leftIndex < items.length; leftIndex += 1) {
		for (
			let rightIndex = leftIndex + 1;
			rightIndex < items.length;
			rightIndex += 1
		) {
			const left = items[leftIndex];
			const right = items[rightIndex];
			const fieldEntries: Array<[string, FieldComparisonValues]> = [];
			for (const field of fields) {
				const leftValue = field.raw[leftIndex];
				const rightValue = field.raw[rightIndex];
				const leftExtracted = field.extracted[leftIndex];
				const rightExtracted = field.extracted[rightIndex];
				const result = validateMatchResult(
					field.name,
					field.matcher.compare(leftExtracted, rightExtracted, field.context),
				);
				fieldEntries.push([
					field.name,
					{
						leftValue,
						rightValue,
						leftExtracted,
						rightExtracted,
						score: result.score,
						threshold: result.threshold,
						passed: result.passed,
						...(result.notApplicable ? { notApplicable: true } : {}),
					},
				]);
			}
			const values = fieldEntries.map(([, field]) => field);
			const applicable = values.filter((field) => !field.notApplicable);
			comparisons.push({
				left: { index: left.index, writerId: left.writerId },
				right: { index: right.index, writerId: right.writerId },
				match:
					applicable.length > 0 && applicable.every((field) => field.passed),
				score:
					applicable.length === 0
						? 0
						: Math.min(...applicable.map((field) => field.score)),
				fields: Object.fromEntries(fieldEntries),
			});
		}
	}
	return comparisons;
}

function streamMergeItems<Item>(
	items: readonly IndexedItem<Item>[],
	fields: readonly PreparedField<Item>[],
	clustering: ClusteringPolicy,
	groupIdPrefix: string,
): MergeResult<Item> {
	const fieldCount = fields.length;
	const counts = new Array<number>(fieldCount).fill(0);
	const matches = new Array<number>(fieldCount).fill(0);
	const sums = new Float64Array(fieldCount);
	const mins = new Float64Array(fieldCount);
	const maxs = new Float64Array(fieldCount);

	const scratchScores = new Float64Array(fieldCount);
	const scratchThresholds = new Float64Array(fieldCount);
	const scratchPassed = new Uint8Array(fieldCount);
	const scratchNotApplicable = new Uint8Array(fieldCount);

	const matchingRelations: MatchRelation<Item>[] = [];
	const itemCount = items.length;

	for (let leftIndex = 0; leftIndex < itemCount; leftIndex += 1) {
		const left = items[leftIndex] as IndexedItem<Item>;
		for (
			let rightIndex = leftIndex + 1;
			rightIndex < itemCount;
			rightIndex += 1
		) {
			const right = items[rightIndex] as IndexedItem<Item>;
			let applicableCount = 0;
			let allApplicablePassed = true;
			let minApplicableScore = Number.POSITIVE_INFINITY;

			for (let f = 0; f < fieldCount; f += 1) {
				const field = fields[f] as PreparedField<Item>;
				const leftExtracted = field.extracted[leftIndex];
				const rightExtracted = field.extracted[rightIndex];
				const result = validateMatchResult(
					field.name,
					field.matcher.compare(leftExtracted, rightExtracted, field.context),
				);
				const na = Boolean(result.notApplicable);
				scratchScores[f] = result.score;
				scratchThresholds[f] = result.threshold;
				scratchPassed[f] = result.passed ? 1 : 0;
				scratchNotApplicable[f] = na ? 1 : 0;

				if (!na) {
					applicableCount += 1;
					if (!result.passed) allApplicablePassed = false;
					if (result.score < minApplicableScore) {
						minApplicableScore = result.score;
					}
					const nextCount = (counts[f] as number) + 1;
					counts[f] = nextCount;
					if (result.passed) {
						matches[f] = (matches[f] as number) + 1;
					}
					sums[f] = (sums[f] as number) + result.score;
					mins[f] =
						nextCount === 1
							? result.score
							: Math.min(mins[f] as number, result.score);
					maxs[f] =
						nextCount === 1
							? result.score
							: Math.max(maxs[f] as number, result.score);
				}
			}

			if (applicableCount > 0 && allApplicablePassed) {
				const fieldsRecord: Record<string, FieldComparisonValues> = {};
				for (let f = 0; f < fieldCount; f += 1) {
					const field = fields[f] as PreparedField<Item>;
					fieldsRecord[field.name] = {
						leftValue: field.raw[leftIndex],
						rightValue: field.raw[rightIndex],
						leftExtracted: field.extracted[leftIndex],
						rightExtracted: field.extracted[rightIndex],
						score: scratchScores[f] as number,
						threshold: scratchThresholds[f] as number,
						passed: scratchPassed[f] === 1,
						...(scratchNotApplicable[f] === 1 ? { notApplicable: true } : {}),
					};
				}
				matchingRelations.push({
					left: { index: left.index, writerId: left.writerId },
					right: { index: right.index, writerId: right.writerId },
					match: true,
					score: minApplicableScore,
					fields: fieldsRecord,
				});
			}
		}
	}

	const components = clusterByPolicy(items, matchingRelations, clustering);
	const matchedComponents = components.filter(
		(component) => component.length > 1,
	);
	const matched = matchedComponents.map((component) => {
		const first = component[0] as number;
		const members = new Set(component);
		return {
			groupId: `${groupIdPrefix}-${first}`,
			items: component.map((index) => (items[index] as IndexedItem<Item>).item),
			relations: matchingRelations.filter(
				(relation) =>
					members.has(relation.left.index) && members.has(relation.right.index),
			),
		};
	});
	const matchedIndices = new Set(matchedComponents.flat());
	const unmatched = items.filter((item) => !matchedIndices.has(item.index));
	const matchedItemCount = matched.reduce(
		(count, group) => count + group.items.length,
		0,
	);

	const byField: Record<string, FieldMergeStats> = {};
	for (let f = 0; f < fieldCount; f += 1) {
		const field = fields[f] as PreparedField<Item>;
		const count = counts[f] as number;
		byField[field.name] = {
			comparisonCount: count,
			matchCount: matches[f] as number,
			meanScore: count === 0 ? 0 : (sums[f] as number) / count,
			minScore: count === 0 ? 0 : (mins[f] as number),
			maxScore: count === 0 ? 0 : (maxs[f] as number),
		};
	}

	return {
		items,
		comparisons: [],
		matched,
		unmatched,
		stats: {
			inputCount: itemCount,
			matchedItemCount,
			unmatchedItemCount: unmatched.length,
			matchedGroupCount: matched.length,
			comparisonCount: itemCount < 2 ? 0 : (itemCount * (itemCount - 1)) / 2,
			byField,
		},
	};
}

function normalizeCustomComponents(
	size: number,
	rawGroups: readonly (readonly number[])[],
): number[][] {
	const seen = new Set<number>();
	const groups: number[][] = [];
	for (const group of rawGroups) {
		if (!Array.isArray(group)) {
			throw new MergeContractError(
				"clusterFn must return an array of index arrays",
			);
		}
		if (group.length === 0) continue;
		const normalized: number[] = [];
		for (const idx of group) {
			if (!Number.isInteger(idx) || idx < 0 || idx >= size) {
				throw new MergeContractError(
					`clusterFn index ${idx} is out of bounds [0, ${size})`,
				);
			}
			if (seen.has(idx)) {
				throw new MergeContractError(`clusterFn duplicated item index ${idx}`);
			}
			seen.add(idx);
			normalized.push(idx);
		}
		groups.push(normalized);
	}
	for (let i = 0; i < size; i += 1) {
		if (!seen.has(i)) groups.push([i]);
	}
	return groups;
}

export interface BuildMergeResultOptions {
	readonly groupIdPrefix?: string;
}

function validateGroupIdPrefix(prefix: string | undefined): string {
	if (prefix === undefined) return "group";
	if (typeof prefix !== "string" || prefix.trim().length === 0) {
		throw new MatcherConfigError("groupIdPrefix must be a non-empty string");
	}
	return prefix.trim();
}

/** Assemble a complete, validated `MergeResult<Item>` from indexed items,
 * pairwise comparisons, and either a `ClusteringPolicy` or custom `clusterFn`. */
export function buildMergeResult<Item>(
	items: readonly IndexedItem<Item>[],
	comparisons: readonly MatchRelation<Item>[],
	clustering: ClusteringPolicy | ClusterIndicesFn<Item> = "connected",
	fieldNames: readonly string[] = [],
	options?: BuildMergeResultOptions,
): MergeResult<Item> {
	const groupPrefix = validateGroupIdPrefix(options?.groupIdPrefix);
	const components =
		typeof clustering === "function"
			? normalizeCustomComponents(items.length, clustering(items, comparisons))
			: clusterByPolicy(
					items,
					comparisons,
					validateClusteringPolicy(clustering),
				);

	const matchedComponents = components.filter(
		(component) => component.length > 1,
	);
	const matched = matchedComponents.map((component) => {
		const first = component[0];
		const members = new Set(component);
		return {
			groupId: `${groupPrefix}-${first}`,
			items: component.map((index) => items[index].item),
			relations: comparisons.filter(
				(comparison) =>
					comparison.match &&
					members.has(comparison.left.index) &&
					members.has(comparison.right.index),
			),
		};
	});
	const matchedIndices = new Set(matchedComponents.flat());
	const unmatched = items.filter((item) => !matchedIndices.has(item.index));
	const matchedItemCount = matched.reduce(
		(count, group) => count + group.items.length,
		0,
	);
	const allFieldNamesSet = new Set<string>(fieldNames);
	for (const comparison of comparisons) {
		for (const key of Object.keys(comparison.fields)) {
			allFieldNamesSet.add(key);
		}
	}
	const allFieldNames = [...allFieldNamesSet];
	return {
		items,
		comparisons,
		matched,
		unmatched,
		stats: {
			inputCount: items.length,
			matchedItemCount,
			unmatchedItemCount: unmatched.length,
			matchedGroupCount: matched.length,
			comparisonCount: comparisons.length,
			byField: byFieldStats(allFieldNames, comparisons),
		},
	};
}

/** Extract all resulting components from a `MergeResult<Item>`: matched groups
 * first in engine order, followed by one singleton array per unmatched item. */
export function mergeComponents<Item>(
	result: MergeResult<Item>,
): readonly (readonly Item[])[] {
	return [
		...result.matched.map((group) => [...group.items]),
		...result.unmatched.map((entry) => [entry.item]),
	];
}

/** Pick one representative per component (matched groups and unmatched
 * singletons). Defaults to the first item of each component. */
export function pickRepresentatives<Item, Rep = Item>(
	result: MergeResult<Item>,
	pick: (component: readonly Item[]) => Rep = (component) =>
		component[0] as unknown as Rep,
): Rep[] {
	return mergeComponents(result).map((component) => pick(component));
}

function requiredArray(
	result: Record<string, unknown>,
	key: string,
): unknown[] {
	if (!owns(result, key) || !Array.isArray(result[key])) {
		throw new MergeContractError(
			`custom strategy result must include an array ${key}`,
		);
	}
	return result[key];
}

function validateIndexedReference<Item>(
	value: unknown,
	expected: readonly IndexedItem<Item>[],
	label: string,
): IndexedItem<Item> {
	if (!isRecord(value) || !Number.isInteger(value.index)) {
		throw new MergeContractError(
			`${label} must be an IndexedItem with an integer index`,
		);
	}
	const index = value.index as number;
	const source = expected[index];
	if (
		!source ||
		value.index !== source.index ||
		value.writerId !== source.writerId ||
		!owns(value, "item") ||
		!Object.is(value.item, source.item)
	) {
		throw new MergeContractError(
			`${label} does not preserve the input IndexedItem at index ${index}`,
		);
	}
	return value as unknown as IndexedItem<Item>;
}

function validateItemRef<Item>(
	value: unknown,
	expected: readonly IndexedItem<Item>[],
	label: string,
): ItemRef {
	if (!isRecord(value) || !Number.isInteger(value.index)) {
		throw new MergeContractError(
			`${label} must be an ItemRef with an integer index`,
		);
	}
	const index = value.index as number;
	const source = expected[index];
	if (
		!source ||
		value.index !== source.index ||
		value.writerId !== source.writerId ||
		(owns(value, "item") && !Object.is(value.item, source.item))
	) {
		throw new MergeContractError(
			`${label} does not preserve the input IndexedItem at index ${index}`,
		);
	}
	return value as unknown as ItemRef;
}

function validateComparison<Item>(
	value: unknown,
	expected: readonly IndexedItem<Item>[],
	label: string,
): MatchRelation<Item> {
	if (!isRecord(value))
		throw new MergeContractError(`${label} must be an object`);
	validateItemRef(value.left, expected, `${label}.left`);
	validateItemRef(value.right, expected, `${label}.right`);
	if (typeof value.match !== "boolean" || !Number.isFinite(value.score)) {
		throw new MergeContractError(
			`${label} must include boolean match and finite score`,
		);
	}
	if (!isRecord(value.fields))
		throw new MergeContractError(`${label}.fields must be an object`);
	for (const [name, rawField] of Object.entries(value.fields)) {
		const fieldLabel = `${label}.fields.${name}`;
		if (!isRecord(rawField))
			throw new MergeContractError(`${fieldLabel} must be an object`);
		for (const key of [
			"leftValue",
			"rightValue",
			"leftExtracted",
			"rightExtracted",
			"score",
			"threshold",
			"passed",
		]) {
			if (!owns(rawField, key))
				throw new MergeContractError(`${fieldLabel} is missing ${key}`);
		}
		validateMatchResult(fieldLabel, rawField as unknown as MatchResult);
	}
	return value as unknown as MatchRelation<Item>;
}

function numericStat(stats: Record<string, unknown>, key: string): number {
	const value = stats[key];
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new MergeContractError(`custom strategy stats.${key} must be finite`);
	}
	return value;
}

function assertCount(
	stats: Record<string, unknown>,
	key: string,
	expected: number,
): void {
	const actual = numericStat(stats, key);
	if (!Number.isInteger(actual) || actual !== expected) {
		throw new MergeContractError(
			`custom strategy stats.${key} must equal ${expected}; received ${actual}`,
		);
	}
}

function validateCustomByField(
	byField: unknown,
	expected: Record<string, FieldMergeStats>,
): void {
	if (!isRecord(byField))
		throw new MergeContractError(
			"custom strategy stats.byField must be an object",
		);
	const actualNames = Object.keys(byField);
	const expectedNames = Object.keys(expected);
	if (
		actualNames.length !== expectedNames.length ||
		expectedNames.some((name) => !owns(byField, name))
	) {
		throw new MergeContractError(
			"custom strategy stats.byField must cover exactly the comparison fields",
		);
	}
	for (const [name, expectedStats] of Object.entries(expected)) {
		const actual = byField[name];
		if (!isRecord(actual))
			throw new MergeContractError(
				`custom strategy stats.byField.${name} must be an object`,
			);
		for (const key of [
			"comparisonCount",
			"matchCount",
			"meanScore",
			"minScore",
			"maxScore",
		] as const) {
			const value = numericStat(actual, key);
			if (value !== expectedStats[key]) {
				throw new MergeContractError(
					`custom strategy stats.byField.${name}.${key} must equal ${expectedStats[key]}; received ${value}`,
				);
			}
		}
	}
}

/** Validate rather than repair a custom result. Besides required properties,
 * this checks complete input coverage, indexed-item identity, relation field
 * values, and every count/aggregate in stats. */
function assertCompleteCustomResult<Item>(
	result: unknown,
	expectedItems: readonly IndexedItem<Item>[],
): asserts result is MergeResult<Item> {
	if (!isRecord(result))
		throw new MergeContractError(
			"custom strategy must return a MergeResult object",
		);
	const rawItems = requiredArray(result, "items");
	const rawComparisons = requiredArray(result, "comparisons");
	const rawMatched = requiredArray(result, "matched");
	const rawUnmatched = requiredArray(result, "unmatched");
	if (rawItems.length !== expectedItems.length) {
		throw new MergeContractError(
			`custom strategy items must retain all ${expectedItems.length} inputs`,
		);
	}
	const items = rawItems.map((item, index) =>
		validateIndexedReference(item, expectedItems, `items[${index}]`),
	);
	const comparisons = rawComparisons.map((comparison, index) =>
		validateComparison(comparison, items, `comparisons[${index}]`),
	);
	const unmatched = rawUnmatched.map((item, index) =>
		validateIndexedReference(item, items, `unmatched[${index}]`),
	);
	const unmatchedIndices = new Set<number>();
	for (const item of unmatched) {
		if (unmatchedIndices.has(item.index)) {
			throw new MergeContractError(
				`custom strategy unmatched contains duplicate index ${item.index}`,
			);
		}
		unmatchedIndices.add(item.index);
	}
	const remaining = new Map<Item, number>();
	for (const item of items) {
		if (!unmatchedIndices.has(item.index)) {
			remaining.set(item.item, (remaining.get(item.item) ?? 0) + 1);
		}
	}
	let matchedItemCount = 0;
	const groupIds = new Set<string>();
	for (const [groupIndex, rawGroup] of rawMatched.entries()) {
		const label = `matched[${groupIndex}]`;
		if (!isRecord(rawGroup) || typeof rawGroup.groupId !== "string") {
			throw new MergeContractError(`${label} must include a string groupId`);
		}
		if (groupIds.has(rawGroup.groupId)) {
			throw new MergeContractError(
				`${label} duplicates groupId ${JSON.stringify(rawGroup.groupId)}`,
			);
		}
		groupIds.add(rawGroup.groupId);
		const groupItems = requiredArray(rawGroup, "items");
		const relations = requiredArray(rawGroup, "relations");
		if (groupItems.length < 2)
			throw new MergeContractError(`${label} must contain at least two items`);
		matchedItemCount += groupItems.length;
		for (const item of groupItems) {
			const count = remaining.get(item as Item) ?? 0;
			if (count === 0)
				throw new MergeContractError(
					`${label} contains an unmatched, duplicate, or foreign item`,
				);
			remaining.set(item as Item, count - 1);
		}
		for (const relation of relations) {
			if (!comparisons.includes(relation as MatchRelation<Item>)) {
				throw new MergeContractError(
					`${label}.relations must reference retained comparisons`,
				);
			}
			if (!(relation as MatchRelation<Item>).match) {
				throw new MergeContractError(
					`${label}.relations may contain only matching relations`,
				);
			}
		}
	}
	for (const count of remaining.values()) {
		if (count !== 0)
			throw new MergeContractError(
				"custom strategy matched/unmatched must cover every input item",
			);
	}

	if (!owns(result, "stats") || !isRecord(result.stats)) {
		throw new MergeContractError("custom strategy result must include stats");
	}
	assertCount(result.stats, "inputCount", items.length);
	assertCount(result.stats, "matchedItemCount", matchedItemCount);
	assertCount(result.stats, "unmatchedItemCount", unmatched.length);
	assertCount(result.stats, "matchedGroupCount", rawMatched.length);
	assertCount(result.stats, "comparisonCount", comparisons.length);
	if (matchedItemCount + unmatched.length !== items.length) {
		throw new MergeContractError(
			"custom strategy matched and unmatched counts must cover inputCount",
		);
	}
	const comparisonFields = [
		...new Set(
			comparisons.flatMap((comparison) => Object.keys(comparison.fields)),
		),
	];
	validateCustomByField(
		result.stats.byField,
		byFieldStats(comparisonFields, comparisons),
	);
}

/** Pure deterministic merge engine used by patterns. Items are indexed in
 * input order with writerId String(index); writerId is diagnostic only and is
 * never read for matching. Field mode optionally binds deferred embedding
 * matchers via `resources`, prepares each field once, compares every unordered
 * pair i<j, ANDs applicable field outcomes, and clusters according to
 * `clustering` (`"connected"` by default). */
export async function mergeItems<Item>(
	items: readonly Item[],
	logic: MergeLogic<Item>,
	resources?: MatcherResources,
): Promise<MergeResult<Item>> {
	if (!Array.isArray(items))
		throw new MergeContractError("mergeItems items must be a readonly array");
	if (!isRecord(logic))
		throw new MatcherConfigError(
			"mergeItems requires exactly one of fields or strategy",
		);
	const hasFields = logic.fields !== undefined;
	const hasStrategy = logic.strategy !== undefined;
	if (hasFields === hasStrategy) {
		throw new MatcherConfigError(
			"mergeItems requires exactly one of fields or strategy",
		);
	}
	const indexed = items.map((item, index) => ({
		index,
		writerId: String(index),
		item,
	}));
	if (logic.strategy !== undefined) {
		if (typeof logic.strategy !== "function") {
			throw new MatcherConfigError("mergeItems strategy must be a function");
		}
		const result: unknown = await logic.strategy(indexed);
		assertCompleteCustomResult(result, indexed);
		return result;
	}
	const fieldsLogic = logic as MergeFieldsConfig<Item>;
	if (!isRecord(fieldsLogic.fields))
		throw new MatcherConfigError("mergeItems fields must be an object");
	const entries = Object.entries(fieldsLogic.fields);
	if (entries.length === 0) {
		throw new MatcherConfigError(
			"mergeItems fields must declare at least one field",
		);
	}
	if (
		fieldsLogic.includeComparisons !== undefined &&
		typeof fieldsLogic.includeComparisons !== "boolean"
	) {
		throw new MatcherConfigError(
			"mergeItems includeComparisons must be a boolean",
		);
	}
	const includeComparisons = fieldsLogic.includeComparisons ?? true;
	const clustering = validateClusteringPolicy(fieldsLogic.clustering);
	const groupIdPrefix = validateGroupIdPrefix(fieldsLogic.groupIdPrefix);
	const rawFields = entries.map(([name, entry]) =>
		eraseField(name, entry as MergeFieldEntry<Item>),
	);
	const fields = rawFields.map((field) => {
		if (resources !== undefined || hasDeferredMatcher(field.matcher)) {
			const bound = bindMatcher(
				field.matcher as unknown as FieldMatcher<unknown>,
				resources,
			);
			return { ...field, matcher: bound as unknown as RuntimeMatcher };
		}
		return field;
	});
	const prepared: PreparedField<Item>[] = [];
	for (const field of fields) prepared.push(await prepareField(field, indexed));
	if (!includeComparisons && typeof fieldsLogic.clustering !== "function") {
		return streamMergeItems(indexed, prepared, clustering, groupIdPrefix);
	}
	const comparisons = compareItems(indexed, prepared);
	return buildMergeResult(
		indexed,
		comparisons,
		clustering,
		fields.map((field) => field.name),
		{ groupIdPrefix },
	);
}
