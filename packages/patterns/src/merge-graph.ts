import { stableStringify } from "@aqven/core";
import type { MergeResult } from "@aqven/matching";
import { PatternConfigError, PatternContractError } from "./errors";
import { exactCover } from "./exact-cover";
import type { ValidateIssue } from "./inference";

export type MergeGraphAction = "keep" | "merge" | "drop";

export interface DefaultMergeDecision {
	readonly id: string;
	readonly action: MergeGraphAction;
	readonly mergeIntoId?: string | null;
}

export interface MergeGraphSpec<TDecision> {
	readonly id: (decision: TDecision) => string;
	readonly action: (decision: TDecision) => MergeGraphAction;
	readonly targetId: (decision: TDecision) => string | null | undefined;
	readonly pathPrefix?: readonly (string | number)[];
	readonly idField?: string;
	readonly targetField?: string;
	readonly universe?: readonly string[];
}

export interface ResolvedMergeGroup<TDecision> {
	readonly rootId: string;
	readonly memberIds: string[];
	readonly rootDecision: TDecision;
	readonly memberDecisions: TDecision[];
}

export interface ResolvedMergeDrop<TDecision> {
	readonly id: string;
	readonly decision: TDecision;
}

export interface ResolvedMergeGraph<TDecision> {
	readonly rootById: Record<string, string>;
	readonly membersByRootId: Record<string, string[]>;
	readonly keptIds: string[];
	readonly droppedIds: string[];
	readonly groups: ResolvedMergeGroup<TDecision>[];
	readonly dropped: ResolvedMergeDrop<TDecision>[];
}

function defaultMergeGraphSpec<
	TDecision extends DefaultMergeDecision,
>(): MergeGraphSpec<TDecision> {
	return {
		id: (decision) => decision.id,
		action: (decision) => decision.action,
		targetId: (decision) => decision.mergeIntoId,
	};
}

function resolveChainRoot<TDecision>(
	startId: string,
	byId: ReadonlyMap<string, TDecision>,
	spec: MergeGraphSpec<TDecision>,
): { rootId: string | null; error?: string } {
	const seen = new Set<string>();
	let currentId: string | null | undefined = startId;

	while (currentId !== null && currentId !== undefined) {
		if (seen.has(currentId)) {
			return {
				rootId: null,
				error: `cycle detected in merge chain involving "${currentId}"`,
			};
		}
		seen.add(currentId);
		const decision = byId.get(currentId);
		if (!decision) {
			return {
				rootId: null,
				error: `merge target references unknown node "${currentId}"`,
			};
		}
		const action = spec.action(decision);
		if (action === "keep") {
			return { rootId: currentId };
		}
		if (action === "drop") {
			return {
				rootId: null,
				error: `cannot merge into dropped node "${currentId}"`,
			};
		}
		const nextId = spec.targetId(decision);
		if (typeof nextId !== "string" || nextId.trim().length === 0) {
			return {
				rootId: null,
				error: `merge node "${currentId}" has empty target`,
			};
		}
		currentId = nextId;
	}
	return { rootId: null, error: "unresolved merge chain" };
}

/** Validate a directed `keep | merge | drop` decision graph for duplicate IDs,
 * missing universe IDs, self-merges, missing/dropped merge targets, and cycles. */
export function validateMergeGraph<TDecision extends DefaultMergeDecision>(
	decisions: readonly TDecision[],
	spec?: MergeGraphSpec<TDecision>,
): ValidateIssue[];
export function validateMergeGraph<TDecision>(
	decisions: readonly TDecision[],
	spec: MergeGraphSpec<TDecision>,
): ValidateIssue[];
export function validateMergeGraph<TDecision>(
	decisions: readonly TDecision[],
	maybeSpec?: MergeGraphSpec<TDecision>,
): ValidateIssue[] {
	const spec =
		maybeSpec ??
		(defaultMergeGraphSpec() as unknown as MergeGraphSpec<TDecision>);
	const prefix = spec.pathPrefix ?? ["decisions"];
	const idField = spec.idField ?? "id";
	const targetField = spec.targetField ?? "mergeIntoId";

	const issues: ValidateIssue[] = [];
	const byId = new Map<string, TDecision>();

	for (const [index, decision] of decisions.entries()) {
		const id = spec.id(decision);
		if (byId.has(id)) {
			issues.push({
				path: [...prefix, index, idField],
				message: `duplicate decision for "${id}"`,
			});
		} else {
			byId.set(id, decision);
		}
	}

	if (spec.universe) {
		for (const expectedId of spec.universe) {
			if (!byId.has(expectedId)) {
				issues.push({
					path: [...prefix],
					message: `missing decision for "${expectedId}"`,
				});
			}
		}
		const universeSet = new Set(spec.universe);
		for (const [index, decision] of decisions.entries()) {
			const id = spec.id(decision);
			if (!universeSet.has(id)) {
				issues.push({
					path: [...prefix, index, idField],
					message: `unknown decision node "${id}" outside universe`,
				});
			}
		}
	}

	for (const [index, decision] of decisions.entries()) {
		const id = spec.id(decision);
		const action = spec.action(decision);
		if (action !== "keep" && action !== "merge" && action !== "drop") {
			issues.push({
				path: [...prefix, index, "action"],
				message: `invalid merge graph action "${String(action)}" for "${id}"`,
			});
			continue;
		}
		if (action !== "merge") continue;

		const targetId = spec.targetId(decision);
		if (typeof targetId !== "string" || targetId.trim().length === 0) {
			issues.push({
				path: [...prefix, index, targetField],
				message: `${targetField} is required when action is "merge"`,
			});
			continue;
		}
		if (targetId === id) {
			issues.push({
				path: [...prefix, index, targetField],
				message: `node "${id}" cannot merge into itself; use action="keep"`,
			});
			continue;
		}
		const resolved = resolveChainRoot(id, byId, spec);
		if (resolved.rootId === null) {
			issues.push({
				path: [...prefix, index, targetField],
				message: resolved.error ?? "invalid merge target",
			});
		}
	}

	return issues;
}

/** Validate and resolve every `keep` and transitive `merge` node to its `keep` root.
 * Throws when `validateMergeGraph` reports any structural graph violation. */
export function resolveMergeGraph<TDecision extends DefaultMergeDecision>(
	decisions: readonly TDecision[],
	spec?: MergeGraphSpec<TDecision>,
): ResolvedMergeGraph<TDecision>;
export function resolveMergeGraph<TDecision>(
	decisions: readonly TDecision[],
	spec: MergeGraphSpec<TDecision>,
): ResolvedMergeGraph<TDecision>;
export function resolveMergeGraph<TDecision>(
	decisions: readonly TDecision[],
	maybeSpec?: MergeGraphSpec<TDecision>,
): ResolvedMergeGraph<TDecision> {
	const spec =
		maybeSpec ??
		(defaultMergeGraphSpec() as unknown as MergeGraphSpec<TDecision>);
	const issues = validateMergeGraph(decisions, spec);
	if (issues.length > 0) {
		const summary = issues
			.map((issue) => {
				const pathStr =
					issue.path && issue.path.length > 0
						? issue.path.map(String).join(".")
						: "$";
				return `${pathStr}: ${issue.message}`;
			})
			.join("; ");
		throw new PatternContractError(`Invalid merge graph: ${summary}`);
	}

	const byId = new Map<string, TDecision>();
	for (const decision of decisions) {
		byId.set(spec.id(decision), decision);
	}

	const orderedIds = spec.universe
		? [...spec.universe]
		: decisions.map((decision) => spec.id(decision));

	const rootById: Record<string, string> = {};
	const membersMap = new Map<string, string[]>();
	const keptIds: string[] = [];
	const droppedIds: string[] = [];
	const dropped: ResolvedMergeDrop<TDecision>[] = [];

	for (const id of orderedIds) {
		const decision = byId.get(id);
		if (!decision) continue;
		const action = spec.action(decision);
		if (action === "drop") {
			droppedIds.push(id);
			dropped.push({ id, decision });
			continue;
		}
		const rootId =
			action === "keep" ? id : resolveChainRoot(id, byId, spec).rootId;
		if (!rootId) {
			throw new PatternContractError(
				`Failed to resolve merge root for "${id}"`,
			);
		}
		if (action === "keep") {
			keptIds.push(id);
			if (!membersMap.has(id)) membersMap.set(id, []);
		}
		rootById[id] = rootId;
		const list = membersMap.get(rootId) ?? [];
		list.push(id);
		membersMap.set(rootId, list);
	}

	const membersByRootId: Record<string, string[]> = {};
	const groups: ResolvedMergeGroup<TDecision>[] = [];

	for (const rootId of keptIds) {
		const rootDecision = byId.get(rootId) as TDecision;
		const rawMembers = membersMap.get(rootId) ?? [rootId];
		// Ensure `rootId` is always included and preserve deterministic order.
		const memberIds = rawMembers.includes(rootId)
			? [...new Set(rawMembers)]
			: [rootId, ...new Set(rawMembers)];
		membersByRootId[rootId] = memberIds;
		groups.push({
			rootId,
			memberIds,
			rootDecision,
			memberDecisions: memberIds.map((id) => byId.get(id) as TDecision),
		});
	}

	return {
		rootById,
		membersByRootId,
		keptIds,
		droppedIds,
		groups,
		dropped,
	};
}

export interface MergeShard<TItem> {
	readonly shardId: string;
	readonly itemIds: string[];
	readonly items: TItem[];
}

export interface PackMergeShardsOptions<TItem> {
	readonly idOf: (item: TItem) => string;
	readonly maxShardSize: number;
	readonly shardIdPrefix?: string;
	readonly padWidth?: number;
	readonly sortKey?: (
		item: TItem,
	) => string | number | readonly (string | number)[];
}

function compareSortKeys(
	left: string | number | readonly (string | number)[],
	right: string | number | readonly (string | number)[],
): number {
	const leftArr = Array.isArray(left) ? left : [left];
	const rightArr = Array.isArray(right) ? right : [right];
	const len = Math.min(leftArr.length, rightArr.length);
	for (let i = 0; i < len; i += 1) {
		const a = leftArr[i];
		const b = rightArr[i];
		if (a === b) continue;
		if (typeof a === "number" && typeof b === "number") return a - b;
		return String(a) < String(b) ? -1 : 1;
	}
	return leftArr.length - rightArr.length;
}

/** Pack connected components from `MergeResult` into bounded shards using
 * deterministic First-Fit bin packing, asserting a 1-to-1 bijection over `items`. */
export function packMergeShards<TItem>(
	mergeResult: MergeResult<TItem>,
	items: readonly TItem[],
	options: PackMergeShardsOptions<TItem>,
): MergeShard<TItem>[] {
	const { maxShardSize, idOf } = options;
	if (!Number.isInteger(maxShardSize) || maxShardSize < 1) {
		throw new PatternConfigError(
			`packMergeShards maxShardSize must be a positive integer; received ${maxShardSize}`,
		);
	}
	const prefix = options.shardIdPrefix ?? "shard";
	const padWidth = options.padWidth ?? 4;

	const indexById = new Map<string, number>();
	const universe: string[] = [];
	for (const [index, item] of items.entries()) {
		const id = idOf(item);
		if (indexById.has(id)) {
			throw new PatternContractError(
				`packMergeShards items contain duplicate id "${id}"`,
			);
		}
		indexById.set(id, index);
		universe.push(id);
	}

	const rawComponents: TItem[][] = [
		...mergeResult.matched.map((group) => [...group.items]),
		...mergeResult.unmatched.map((entry) => [entry.item]),
	];

	const chunkedComponents: TItem[][] = [];
	for (const members of rawComponents) {
		const ordered = [...members].sort(
			(a, b) => (indexById.get(idOf(a)) ?? 0) - (indexById.get(idOf(b)) ?? 0),
		);
		for (let offset = 0; offset < ordered.length; offset += maxShardSize) {
			chunkedComponents.push(ordered.slice(offset, offset + maxShardSize));
		}
	}

	chunkedComponents.sort((left, right) => {
		const firstLeft = left[0];
		const firstRight = right[0];
		if (
			options.sortKey &&
			firstLeft !== undefined &&
			firstRight !== undefined
		) {
			const cmp = compareSortKeys(
				options.sortKey(firstLeft),
				options.sortKey(firstRight),
			);
			if (cmp !== 0) return cmp;
		}
		const idxLeft =
			firstLeft !== undefined ? (indexById.get(idOf(firstLeft)) ?? 0) : 0;
		const idxRight =
			firstRight !== undefined ? (indexById.get(idOf(firstRight)) ?? 0) : 0;
		return idxLeft - idxRight;
	});

	const buckets: TItem[][] = [];
	for (const component of chunkedComponents) {
		const target = buckets.find(
			(bucket) => bucket.length + component.length <= maxShardSize,
		);
		if (target) {
			target.push(...component);
		} else {
			buckets.push([...component]);
		}
	}

	const shards: MergeShard<TItem>[] = buckets.map((bucket, index) => ({
		shardId: `${prefix}-${String(index + 1).padStart(padWidth, "0")}`,
		itemIds: bucket.map(idOf),
		items: bucket,
	}));

	exactCover<MergeShard<TItem>[]>({
		refs: (packed) => packed.flatMap((shard) => shard.itemIds),
		universe: () => universe,
	}).assert(shards);

	return shards;
}

export interface CrossShardGroup<TEntry> {
	readonly groupId: string;
	readonly shardIds: string[];
	readonly itemIds: string[];
	readonly items: TEntry[];
}

export interface SelectCrossShardGroupsOptions<TEntry> {
	readonly shardOf: (entry: TEntry) => string;
	readonly idOf?: (entry: TEntry) => string;
	readonly groupIdPrefix?: string;
	readonly padWidth?: number;
}

/** Select matched clusters spanning at least 2 items across at least 2 distinct shards. */
export function selectCrossShardGroups<TEntry>(
	mergeResult: MergeResult<TEntry>,
	options: SelectCrossShardGroupsOptions<TEntry>,
): CrossShardGroup<TEntry>[] {
	const prefix = options.groupIdPrefix ?? "xshard";
	const padWidth = options.padWidth ?? 4;
	const groups: CrossShardGroup<TEntry>[] = [];

	for (const group of mergeResult.matched) {
		if (group.items.length < 2) continue;
		const distinctShards = [...new Set(group.items.map(options.shardOf))];
		if (distinctShards.length < 2) continue;
		const index = groups.length;
		groups.push({
			groupId: `${prefix}-${String(index + 1).padStart(padWidth, "0")}`,
			shardIds: distinctShards,
			itemIds: options.idOf ? group.items.map(options.idOf) : [],
			items: [...group.items],
		});
	}

	return groups;
}

/** Flatten item lists and deduplicate deterministically by canonical `stableStringify(keyOf(item))`,
 * preserving first-seen order without delimiter collisions. */
export function uniqueByKey<TItem>(
	lists: ReadonlyArray<readonly TItem[]>,
	keyOf: (item: TItem) => unknown = (item) => item,
): TItem[] {
	const seen = new Set<string>();
	const out: TItem[] = [];
	for (const list of lists) {
		for (const item of list) {
			const serialized = stableStringify(keyOf(item));
			if (seen.has(serialized)) continue;
			seen.add(serialized);
			out.push(item);
		}
	}
	return out;
}

export type FrequencyCandidate =
	| string
	| { readonly value: string; readonly weight?: number };

/** Pick the candidate string with highest cumulative frequency/weight; break ties
 * deterministically by shortest trimmed length, then first-input index. */
export function pickMostFrequent(
	candidates: readonly FrequencyCandidate[],
): string {
	const counts = new Map<string, { weight: number; firstIndex: number }>();
	for (const [index, entry] of candidates.entries()) {
		const raw = typeof entry === "string" ? entry : entry.value;
		const weight = typeof entry === "string" ? 1 : (entry.weight ?? 1);
		if (!Number.isFinite(weight) || weight < 0) {
			throw new PatternContractError(
				`pickMostFrequent candidate weight must be non-negative finite; received ${weight}`,
			);
		}
		const trimmed = raw.trim();
		if (trimmed.length === 0) continue;
		const prev = counts.get(trimmed);
		counts.set(trimmed, {
			weight: (prev?.weight ?? 0) + weight,
			firstIndex: prev?.firstIndex ?? index,
		});
	}
	const winner = [...counts.entries()].sort(
		([leftVal, left], [rightVal, right]) =>
			right.weight - left.weight ||
			leftVal.length - rightVal.length ||
			left.firstIndex - right.firstIndex,
	)[0];
	if (!winner) {
		throw new PatternContractError(
			"pickMostFrequent requires at least one non-blank candidate",
		);
	}
	return winner[0];
}

const HH_MM_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

/** Parse strict 24-hour `"HH:mm"` (`00:00`..`23:59`) into minutes since midnight (`0`..`1439`), or `null` when invalid. */
export function parseHhMmToMinute(value: string): number | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	if (!HH_MM_PATTERN.test(trimmed)) return null;
	const hours = Number(trimmed.slice(0, 2));
	const minutes = Number(trimmed.slice(3, 5));
	const total = hours * 60 + minutes;
	return total >= 0 && total <= 1439 ? total : null;
}

/** Format an integer minute in `[0, 1439]` to zero-padded 24-hour `"HH:mm"`. */
export function formatMinuteToHhMm(minute: number): string {
	if (!Number.isInteger(minute) || minute < 0 || minute > 1439) {
		throw new PatternContractError(
			`formatMinuteToHhMm expects an integer minute in [0, 1439]; received ${minute}`,
		);
	}
	const hours = Math.floor(minute / 60);
	const mins = minute % 60;
	return `${String(hours).padStart(2, "0")}:${String(mins).padStart(2, "0")}`;
}

/** Validate an array of `{ start, end? }` time slots (`"HH:mm"` format + `start < end`),
 * returning human-readable violation strings (`[]` when all slots are valid). */
export function validateScheduleSlots(
	slots: readonly { start: string; end?: string | null }[],
): string[] {
	const errors: string[] = [];
	for (const [index, slot] of slots.entries()) {
		const startMinute = parseHhMmToMinute(slot.start);
		if (startMinute === null) {
			errors.push(
				`slot[${index}].start "${slot.start}" must match 24-hour "HH:mm" (00:00..23:59)`,
			);
		}
		if (slot.end !== undefined && slot.end !== null) {
			const endMinute = parseHhMmToMinute(slot.end);
			if (endMinute === null) {
				errors.push(
					`slot[${index}].end "${slot.end}" must match 24-hour "HH:mm" (00:00..23:59) or be null`,
				);
			} else if (startMinute !== null && startMinute >= endMinute) {
				errors.push(
					`slot[${index}].end "${slot.end}" must be strictly later than slot[${index}].start "${slot.start}"`,
				);
			}
		}
	}
	return errors;
}
