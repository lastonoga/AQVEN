/**
 * applyPartition — the deterministic skeleton for "LLM returned partition
 * decisions (merge/keep/drop/review), code applies them to the items".
 *
 * The control flow is library mechanics and never varies: index decisions,
 * iterate ITEMS IN INPUT ORDER, execute each merge ONCE (at its first
 * member by input order), drop/review become audit records, a missing
 * decision is an error. What varies per probe — building the merged/kept
 * entity and the audit records — is callbacks:
 *
 *   const { kept, dropped, needsReview, status } = applyPartition({
 *     items: input.zones,
 *     idOf: (z) => z.zoneId,
 *     decisions: output,
 *     idsOf: (m) => m.zoneIds,
 *     idOfDecision: { keep: (k) => k.zoneId, drop: (d) => d.zoneId, review: (r) => r.zoneId },
 *     onMerge: (members, merge) => ({ ... }),   // domain merge body
 *     onKeep: (zone, keep) => ({ ...zone, name: keep.canonicalName }),
 *     onDrop: (zone, drop) => ({ ...zone, rationale: drop.rationale }),
 *     onReview: (zone, review) => ({ ...zone, rationale: review.rationale }),
 *   });
 *
 * Pair with exactCover to VALIDATE the partition before applying it —
 * applyPartition assumes each item has exactly one decision (a missing one
 * throws; duplicates/unknown ids are exactCover's job, not re-checked here).
 */

export interface PartitionResult<Kept, Audit> {
	kept: Kept[];
	dropped: Audit[];
	needsReview: Audit[];
	/** "partial" iff needsReview is non-empty (override via isPartial). */
	status: "complete" | "partial";
}

export function applyPartition<
	Item,
	Kept,
	Audit = never,
	Merge = never,
	Keep = never,
	Drop = never,
	Review = never,
>(config: {
	items: Item[];
	idOf: (item: Item) => string;
	decisions: {
		merges?: Merge[];
		keeps: Keep[];
		drops?: Drop[];
		reviews?: Review[];
	};
	/** The item ids a merge combines (required when decisions.merges is provided). */
	idsOf?: (merge: Merge) => string[];
	idOfDecision: {
		keep: (keep: Keep) => string;
		drop?: (drop: Drop) => string;
		review?: (review: Review) => string;
	};
	/** Called ONCE per merge, at its first member by input order; members
	 * arrive in input order. */
	onMerge?: (members: Item[], merge: Merge) => Kept;
	onKeep: (item: Item, keep: Keep) => Kept;
	onDrop?: (item: Item, drop: Drop) => Audit;
	onReview?: (item: Item, review: Review) => Audit;
	/** Custom partial rule (default: needsReview.length > 0). */
	isPartial?: (result: Omit<PartitionResult<Kept, Audit>, "status">) => boolean;
}): PartitionResult<Kept, Audit> {
	const mergesList = config.decisions.merges ?? [];
	const dropsList = config.decisions.drops ?? [];
	const reviewsList = config.decisions.reviews ?? [];
	if (mergesList.length > 0 && (!config.idsOf || !config.onMerge)) {
		throw new Error(
			"applyPartition requires idsOf and onMerge when decisions.merges is non-empty",
		);
	}
	if (dropsList.length > 0 && (!config.idOfDecision.drop || !config.onDrop)) {
		throw new Error(
			"applyPartition requires idOfDecision.drop and onDrop when decisions.drops is non-empty",
		);
	}
	if (
		reviewsList.length > 0 &&
		(!config.idOfDecision.review || !config.onReview)
	) {
		throw new Error(
			"applyPartition requires idOfDecision.review and onReview when decisions.reviews is non-empty",
		);
	}
	const mergeById = new Map<string, Merge>();
	for (const merge of mergesList) {
		for (const id of (config.idsOf as (m: Merge) => string[])(merge)) {
			mergeById.set(id, merge);
		}
	}
	const keeps = new Map(
		config.decisions.keeps.map((keep) => [
			config.idOfDecision.keep(keep),
			keep,
		]),
	);
	const drops = new Map(
		dropsList.map((drop) => [
			(config.idOfDecision.drop as (d: Drop) => string)(drop),
			drop,
		]),
	);
	const reviews = new Map(
		reviewsList.map((review) => [
			(config.idOfDecision.review as (r: Review) => string)(review),
			review,
		]),
	);

	const kept: Kept[] = [];
	const dropped: Audit[] = [];
	const needsReview: Audit[] = [];

	for (const original of config.items) {
		const id = config.idOf(original);
		const merge = mergeById.get(id);
		if (merge) {
			const memberIds = new Set(
				(config.idsOf as (m: Merge) => string[])(merge),
			);
			const members = config.items.filter((item) =>
				memberIds.has(config.idOf(item)),
			);
			// Each merge executes exactly once — at its first member in input
			// order; later members are absorbed into that execution.
			if (members.length === 0 || config.idOf(members[0]) !== id) continue;
			kept.push(
				(config.onMerge as (members: Item[], merge: Merge) => Kept)(
					members,
					merge,
				),
			);
			continue;
		}
		const keep = keeps.get(id);
		if (keep) {
			kept.push(config.onKeep(original, keep));
			continue;
		}
		const drop = drops.get(id);
		if (drop) {
			dropped.push(
				(config.onDrop as (item: Item, drop: Drop) => Audit)(original, drop),
			);
			continue;
		}
		const review = reviews.get(id);
		if (!review) throw new Error(`Missing decision for: ${id}`);
		needsReview.push(
			(config.onReview as (item: Item, review: Review) => Audit)(
				original,
				review,
			),
		);
	}

	const partial = { kept, dropped, needsReview };
	return {
		...partial,
		status:
			(config.isPartial?.(partial) ?? needsReview.length > 0)
				? "partial"
				: "complete",
	};
}
