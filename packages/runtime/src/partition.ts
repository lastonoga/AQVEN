/**
 * Label-free stability of entity partitions (Hubert–Arabie adjusted Rand index).
 * This is deliberately separate from item matching: cluster names and generated
 * cluster ids have no meaning, only entity co-membership does.
 */
import { AqvenValidationError } from "@aqven/core";
import type { PartitionErrorCode, PartitionReportStatus } from "@aqven/db";
import { RuntimeValidationError } from "./errors";

/** A local cluster label. Labels are compared only by equality within one run. */
export type PartitionLabel = string | number;

/** The partition extracted from one completed run result. */
export interface PartitionExtraction {
	/** Every entity id in the probe-declared fixed universe. Runs must declare
	 * exactly the same set; duplicate ids are a measurement error. */
	universe: string[];
	/** Assigned entities mapped to a local anonymous cluster key. A universe
	 * entity missing from this map becomes a singleton cluster. Assignments
	 * outside the universe or duplicate assignments are measurement errors. */
	assignments: ReadonlyMap<string, string>;
}

/** Declarative partition over stability items, optionally filtered by a discriminator field. */
export interface PartitionByItemFields {
	/** Optional value of the discriminator field (`discriminatorField ?? "kind"`)
	 * selected as partition entities. When omitted, all items carrying `clusterBy`
	 * participate in the partition universe. */
	of?: string;
	/** Discriminator field name when `of` is specified (defaults to `"kind"`). */
	discriminatorField?: string;
	/** Declared field name, or a tuple of names, whose raw values form a
	 * run-local cluster key. Values are never compared across runs. */
	clusterBy: string | readonly string[];
}

/** Custom id-keyed partition extraction for result shapes not expressible from items. */
export interface CustomPartitionSpec<Declaration = unknown> {
	/** Serializable custom contract, included in the persisted report fingerprint. */
	declaration?: Declaration;
	extract: (result: unknown) => PartitionExtraction;
}

/** Partition configuration: fields over stability items, or a custom extract. */
export type StabilityPartitionSpec<Declaration = unknown> =
	| PartitionByItemFields
	| CustomPartitionSpec<Declaration>;

/** Structured reason why partition measurement cannot be trusted. */
export type PartitionMeasurementErrorCode = PartitionErrorCode;

/** One explicit partition measurement error; the scorer never intersects away. */
export interface PartitionMeasurementError {
	code: PartitionMeasurementErrorCode;
	message: string;
	runId?: string;
	entityId?: string;
	/** Aggregate count for errors such as missing cluster values. */
	count?: number;
}

/** Per-run partition shape summary. */
export interface PartitionRunReport {
	runId: string;
	itemCount: number;
	clusterCount: number;
	degenerate: boolean;
}

/** Pairwise ARI between two completed runs. */
export interface PartitionPairReport {
	aRunId: string;
	bRunId: string;
	ari: number;
	/** Pairwise precision/recall F1 over co-membership pairs. */
	f1: number;
	/** Number of union-identity entities present in both runs. */
	intersectionSize: number;
	/** True when either side is all-singleton or one-cluster. */
	degenerate: boolean;
}

/** Per-entity co-membership diagnostics across every run pair. */
export interface PartitionEntityReport {
	entityId: string;
	/** Fields of the aligned entity representative — the object render in
	 * tables (owner 2026-11-24). Absent for custom-extract partitions. */
	fields?: Record<string, unknown>;
	meanJaccard: number;
	minJaccard: number;
	/** True when the entity has the same neighbor set in every completed run. */
	exactNeighborhoodAllRuns: boolean;
	/** The first lowest-Jaccard pair, oriented from aRunId to bRunId. */
	worstPair: {
		aRunId: string;
		bRunId: string;
		jaccard: number;
		added: string[];
		removed: string[];
	};
}

/** Per-run group membership of one entity, in display terms: the clusterBy
 * value the run assigned, or null when the entity is absent from that run
 * (an absent entity scores as a singleton). This is the display layer for
 * the two headline questions — which entities sit in different groups
 * across runs, and which are missing from some runs. */
export interface PartitionMembershipReport {
	entityId: string;
	/** Fields of the aligned entity representative — the object render in
	 * tables (owner 2026-11-24). Absent for custom-extract partitions. */
	fields?: Record<string, unknown>;
	/** Same order as report.runIds; null = absent in that run. */
	clusters: Array<string | null>;
}

/** Persisted partition report: computed ARI, explicit n/a, or explicit error. */
export type PartitionReport =
	| {
			status: Extract<PartitionReportStatus, "ok">;
			runIds: string[];
			runs: PartitionRunReport[];
			universeSize: number;
			pairCount: number;
			ari: { mean: number; min: number; max: number };
			f1: { mean: number; min: number; max: number };
			exactPairs: number;
			exactPairRate: number;
			degeneratePairs: number;
			pairs: PartitionPairReport[];
			heatmap: { runIds: string[]; values: number[][] };
			entities: PartitionEntityReport[];
			/** Per-run group of every entity (display layer: which matched
			 * entities sit in different groups across runs, and which are missing).
			 * Optional for backward compatibility with stored reports. */
			memberships?: PartitionMembershipReport[];
			/** Deterministic many-to-one crisp resolutions applied while
			 * building the per-run assignments (owner 2026-11-24). Present
			 * only when at least one resolution happened. */
			resolutions?: PartitionResolutionEvent[];
	  }
	| {
			status: Extract<PartitionReportStatus, "not_applicable">;
			reason: "empty_universe" | "insufficient_completed_runs";
			runIds: string[];
			universeSize: number;
	  }
	| {
			status: Extract<PartitionReportStatus, "measurement_error">;
			runIds: string[];
			universeSize: null;
			errors: PartitionMeasurementError[];
	  };

/** Error raised by a partition extractor for invalid shape or duplicate assignment. */
export class PartitionExtractionError extends AqvenValidationError {
	declare readonly code: Extract<
		PartitionMeasurementErrorCode,
		"invalid_shape" | "duplicate_assignment"
	>;
	readonly entityId?: string;

	constructor(
		code: Extract<
			PartitionMeasurementErrorCode,
			"invalid_shape" | "duplicate_assignment"
		>,
		message: string,
		entityId?: string,
	) {
		super(message, { code });
		this.name = "PartitionExtractionError";
		this.entityId = entityId;
	}
}

function compareStrings(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function chooseTwo(value: number): number {
	return (value * (value - 1)) / 2;
}

function canonicalLabels(labels: readonly PartitionLabel[]): number[] {
	const ids = new Map<PartitionLabel, number>();
	return labels.map((label) => {
		const existing = ids.get(label);
		if (existing !== undefined) return existing;
		const id = ids.size;
		ids.set(label, id);
		return id;
	});
}

/**
 * Adjusted Rand Index with sklearn adjusted_rand_score semantics: symmetric,
 * label-independent, 1 for the same partition (including all-singleton and
 * one-cluster partitions), and 0 when a degenerate partition differs from the
 * other one. Empty input is identical here; report-level policy marks it n/a.
 */
export function adjustedRandIndex(
	a: readonly PartitionLabel[],
	b: readonly PartitionLabel[],
): number {
	if (a.length !== b.length) {
		throw new RuntimeValidationError(
			`ARI requires equal entity counts, received ${a.length} and ${b.length}`,
		);
	}
	const canonicalA = canonicalLabels(a);
	const canonicalB = canonicalLabels(b);
	if (canonicalA.every((label, index) => label === canonicalB[index])) return 1;
	if (a.length < 2) return 0;

	const rows = new Map<PartitionLabel, number>();
	const columns = new Map<PartitionLabel, number>();
	const cells = new Map<PartitionLabel, Map<PartitionLabel, number>>();
	for (let index = 0; index < a.length; index += 1) {
		const row = a[index];
		const column = b[index];
		if (row === undefined || column === undefined) continue;
		rows.set(row, (rows.get(row) ?? 0) + 1);
		columns.set(column, (columns.get(column) ?? 0) + 1);
		const cellRow = cells.get(row) ?? new Map<PartitionLabel, number>();
		cellRow.set(column, (cellRow.get(column) ?? 0) + 1);
		cells.set(row, cellRow);
	}
	const sum = (values: Iterable<number>): number =>
		[...values].reduce((total, value) => total + chooseTwo(value), 0);
	const rowSum = sum(rows.values());
	const columnSum = sum(columns.values());
	let cellSum = 0;
	for (const cellRow of cells.values()) cellSum += sum(cellRow.values());
	const total = chooseTwo(a.length);
	const expected = (rowSum * columnSum) / total;
	const denominator = (rowSum + columnSum) / 2 - expected;
	if (denominator === 0) return 0;
	const score = (cellSum - expected) / denominator;
	return Object.is(score, -0) ? 0 : score;
}

/** Pairwise F1 over co-membership pairs: precision and recall for "together". */
export function partitionF1(
	a: readonly PartitionLabel[],
	b: readonly PartitionLabel[],
): number {
	if (a.length !== b.length) {
		throw new RuntimeValidationError(
			`pairwise F1 requires equal entity counts, received ${a.length} and ${b.length}`,
		);
	}
	const canonicalA = canonicalLabels(a);
	const canonicalB = canonicalLabels(b);
	if (canonicalA.every((label, index) => label === canonicalB[index])) return 1;
	let truePositive = 0;
	let falsePositive = 0;
	let falseNegative = 0;
	for (let left = 0; left < canonicalA.length; left += 1) {
		for (let right = left + 1; right < canonicalA.length; right += 1) {
			const togetherA = canonicalA[left] === canonicalA[right];
			const togetherB = canonicalB[left] === canonicalB[right];
			if (togetherA && togetherB) truePositive += 1;
			else if (togetherA) falsePositive += 1;
			else if (togetherB) falseNegative += 1;
		}
	}
	if (truePositive + falsePositive + falseNegative === 0) return 1;
	const precision =
		truePositive === 0 ? 0 : truePositive / (truePositive + falsePositive);
	const recall =
		truePositive === 0 ? 0 : truePositive / (truePositive + falseNegative);
	return precision + recall === 0
		? 0
		: (2 * precision * recall) / (precision + recall);
}

/** The minimal stability item shape consumed by field-based partition config. */
export interface PartitionStabilityItem {
	id: string;
	fields: Record<string, unknown>;
}

/** One matcher-aligned entity and its item from every run, when present. */
export interface PartitionAlignedCluster {
	rep: PartitionStabilityItem;
	runMask: readonly boolean[];
	itemsByRun: ReadonlyArray<readonly PartitionStabilityItem[]>;
}

/** One deterministic many-to-one crisp resolution: multiple items from one run
 * landing in the same aligned entity are collapsed deterministically into a
 * crisp partition via argmax score + stable tie-breaking. Resolution events are
 * persisted as report data without console warnings. */
export interface PartitionResolutionEvent {
	runId: string;
	/** Display id of the matcher-aligned entity (cluster representative id). */
	entityId: string;
	/** Internal aligned-entity key, for deterministic lookups when distinct
	 * entities share a display name (same-name duplicates, owner 2026-11-24). */
	entityKey?: string;
	/** Every candidate item claiming the entity in this run, in resolution
	 * order (winner first). */
	candidates: Array<{
		itemId: string;
		/** Display of the candidate's clusterBy value(s). */
		clusterValue: string;
		/** item↔representative score used by the argmax. */
		score: number;
	}>;
	/** The chosen assignment (winner's clusterBy display value). */
	chosen: string;
	/** The resolution rule, as applied. */
	rule: string;
}

/** Inputs required by the field-based partition form. */
export interface PartitionComputationContext {
	/** Cross-run entities built by the same matcher as item stability. */
	alignedClusters?: readonly PartitionAlignedCluster[];
	declaredFields?: ReadonlySet<string>;
	/** Score of an item against its entity representative (the stability
	 * kernel). REQUIRED for many-to-one crisp resolution; without it a
	 * duplicate assignment stays a measurement_error (backward compatible). */
	itemScore?: (a: PartitionStabilityItem, b: PartitionStabilityItem) => number;
	/** Human-facing entity label (owner 2026-11-24: display, never the
	 * bookkeeping composite identity). Supplied by the platform as the same
	 * derive used for item display (itemText); falls back to the rep id. */
	entityDisplay?: (item: PartitionStabilityItem) => string;
}

interface PreparedRun {
	runId: string;
	labels: number[];
	present: boolean[];
	neighborhoods: Array<Set<string>>;
	itemCount: number;
	clusterCount: number;
	degenerate: boolean;
}

function preparedRun(
	runId: string,
	universe: readonly string[],
	extraction: PartitionExtraction,
	itemCount: number,
): PreparedRun {
	const clusterIds = new Map<string, number>();
	let nextCluster = 0;
	const present: boolean[] = [];
	const labels = universe.map((entity) => {
		const key = extraction.assignments.get(entity);
		present.push(key !== undefined);
		if (key === undefined) {
			const singleton = nextCluster;
			nextCluster += 1;
			return singleton;
		}
		const existing = clusterIds.get(key);
		if (existing !== undefined) return existing;
		const cluster = nextCluster;
		nextCluster += 1;
		clusterIds.set(key, cluster);
		return cluster;
	});
	// Key neighborhoods by unique entity identity so distinct entities sharing
	// a display label never collapse inside the Set.
	const neighborhoods = universe.map(() => new Set<string>());
	for (let a = 0; a < universe.length; a += 1) {
		for (let b = 0; b < universe.length; b += 1) {
			if (a !== b && labels[a] === labels[b]) {
				neighborhoods[a]?.add(universe[b] ?? "");
			}
		}
	}
	const clusterCount = new Set(labels).size;
	return {
		runId,
		labels,
		present,
		neighborhoods,
		itemCount,
		clusterCount,
		degenerate: clusterCount === 1 || clusterCount === universe.length,
	};
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
	if (a.size === 0 && b.size === 0) return 1;
	let intersection = 0;
	for (const entity of a) if (b.has(entity)) intersection += 1;
	return intersection / (a.size + b.size - intersection);
}

function stableValueKey(value: unknown): string {
	const canonical = (input: unknown): unknown => {
		if (Array.isArray(input)) return input.map(canonical);
		if (input && typeof input === "object") {
			return Object.fromEntries(
				Object.keys(input as Record<string, unknown>)
					.sort(compareStrings)
					.map((key) => [
						key,
						canonical((input as Record<string, unknown>)[key]),
					]),
			);
		}
		return input;
	};
	return JSON.stringify(canonical(value));
}

/** Deterministic recompute from completed-run result artifacts only. */
export function computePartitionReport(
	outcomes: ReadonlyArray<{ runId: string; result: unknown }>,
	spec: StabilityPartitionSpec,
	context: PartitionComputationContext = {},
): PartitionReport {
	const runIds = outcomes.map((outcome) => outcome.runId);
	const errors: PartitionMeasurementError[] = [];
	const resolutions: PartitionResolutionEvent[] = [];
	const extracted: PartitionExtraction[] = [];
	/** Human-facing cluster value per entity per run (display layer for
	 * memberships); parallel to `extracted`. Custom extracts keep their
	 * opaque key; field-based partitions show the clusterBy value. */
	const clusterDisplays: Array<Map<string, string>> = [];
	const itemCounts: number[] = [];
	let unionUniverse: Set<string> | undefined;
	let displayUniverse: string[] | undefined;
	/** Representative item fields per universe entity (object render in UI);
	 * only field-based partitions have items — custom extracts do not. */
	let displayFields: Array<Record<string, unknown> | undefined> | undefined;

	if ("extract" in spec) {
		for (const outcome of outcomes) {
			try {
				const extraction = spec.extract(outcome.result);
				const seen = new Set<string>();
				for (const entity of extraction.universe) {
					if (seen.has(entity)) {
						errors.push({
							code: "duplicate_universe_entity",
							runId: outcome.runId,
							entityId: entity,
							message: `duplicate entity "${entity}" in the declared universe`,
						});
					}
					seen.add(entity);
				}
				extracted.push(extraction);
				clusterDisplays.push(new Map(extraction.assignments));
				itemCounts.push(extraction.universe.length);
			} catch (error) {
				errors.push({
					code:
						error instanceof PartitionExtractionError ? error.code : "extract",
					runId: outcome.runId,
					...(error instanceof PartitionExtractionError && error.entityId
						? { entityId: error.entityId }
						: {}),
					message: error instanceof Error ? error.message : String(error),
				});
			}
		}
	} else {
		const declaredFields = context.declaredFields ?? new Set<string>();
		const discriminatorField = spec.discriminatorField ?? "kind";
		if (spec.of !== undefined && !declaredFields.has(discriminatorField)) {
			errors.push({
				code: "invalid_shape",
				message: `partition field "${discriminatorField}" is not declared in stability.fields`,
			});
		}
		const clusterFields = Array.isArray(spec.clusterBy)
			? [...spec.clusterBy]
			: [spec.clusterBy];
		for (const field of clusterFields) {
			if (!declaredFields.has(field)) {
				errors.push({
					code: "invalid_shape",
					message: `partition clusterBy field "${field}" is not declared in stability.fields`,
				});
			}
		}
		if (!context.alignedClusters) {
			errors.push({
				code: "invalid_shape",
				message:
					"field-based partition requires matcher-aligned stability item clusters",
			});
		}
		if (errors.length > 0) {
			return {
				status: "measurement_error",
				runIds,
				universeSize: null,
				errors,
			};
		}
		const itemCarriesClusterBy = (item: PartitionStabilityItem): boolean =>
			clusterFields.every(
				(field) =>
					item.fields?.[field] !== undefined && item.fields?.[field] !== null,
			);
		unionUniverse = new Set<string>();
		displayUniverse = [];
		displayFields = [];
		const entityKeys: string[] = [];
		const alignedEntities =
			spec.of !== undefined
				? (context.alignedClusters ?? []).filter(
						(cluster) => cluster.rep.fields?.[discriminatorField] === spec.of,
					)
				: (context.alignedClusters ?? []).filter(
						(cluster) =>
							itemCarriesClusterBy(cluster.rep) ||
							cluster.itemsByRun.some((runItems) =>
								runItems.some(itemCarriesClusterBy),
							),
					);
		for (const [entityIndex, cluster] of alignedEntities.entries()) {
			const entityKey = `aligned:${entityIndex}`;
			entityKeys.push(entityKey);
			displayUniverse.push(
				context.entityDisplay?.(cluster.rep) ?? cluster.rep.id,
			);
			displayFields.push(cluster.rep.fields);
			unionUniverse.add(entityKey);
		}
		for (const [runIndex, outcome] of outcomes.entries()) {
			const assignments = new Map<string, string>();
			const displays = new Map<string, string>();
			let itemCount = 0;
			let missingClusterValues = 0;
			for (const [entityIndex, cluster] of alignedEntities.entries()) {
				const entityKey = entityKeys[entityIndex] ?? `aligned:${entityIndex}`;
				const entityDisplay =
					context.entityDisplay?.(cluster.rep) ?? cluster.rep.id;
				const rawItems = cluster.itemsByRun[runIndex] ?? [];
				const items =
					spec.of !== undefined
						? rawItems
						: rawItems.filter(itemCarriesClusterBy);
				itemCount += items.length;
				let item = items[0];
				if (items.length > 1) {
					// Deterministic many-to-one crisp resolution in the algorithmic layer:
					// argmax by item↔representative score (stability kernel from context),
					// with stable tie-breaking: lexicographic item id → lexicographic
					// cluster key → document order. Without a scorer, preserve
					// measurement_error for backward compatibility.
					const scorer = context.itemScore;
					if (!scorer) {
						errors.push({
							code: "duplicate_assignment",
							runId: outcome.runId,
							entityId: entityDisplay,
							count: items.length,
							message: `${items.length} items from one run belong to matcher-aligned entity "${entityDisplay}" and no resolution scorer is configured`,
						});
						continue;
					}
					const scored = items.map((candidate, index) => {
						const values = clusterFields.map(
							(field) => candidate.fields[field],
						);
						return {
							candidate,
							index,
							score: scorer(candidate, cluster.rep),
							values,
							clusterKey: stableValueKey(
								values.length === 1 ? values[0] : values,
							),
							clusterDisplay: values
								.map((value) => String(value ?? "∅"))
								.join(" | "),
						};
					});
					scored.sort(
						(a, b) =>
							b.score - a.score ||
							compareStrings(a.candidate.id, b.candidate.id) ||
							compareStrings(a.clusterKey, b.clusterKey) ||
							a.index - b.index,
					);
					const winner = scored[0];
					if (!winner) continue;
					resolutions.push({
						runId: outcome.runId,
						entityId: entityDisplay,
						entityKey,
						candidates: scored.map((entry) => ({
							itemId: entry.candidate.id,
							clusterValue: entry.clusterDisplay,
							score: entry.score,
						})),
						chosen: winner.clusterDisplay,
						rule: "argmax item↔entity score (stability kernel); tie-break: lexicographic item id, then lexicographic cluster key, then document order",
					});
					item = winner.candidate;
				}
				if (!item) continue;
				const values = clusterFields.map((field) => item.fields[field]);
				if (values.some((value) => value === undefined || value === null)) {
					missingClusterValues += 1;
					continue;
				}
				assignments.set(
					entityKey,
					stableValueKey(values.length === 1 ? values[0] : values),
				);
				displays.set(
					entityKey,
					values.map((value) => String(value ?? "∅")).join(" | "),
				);
			}
			if (missingClusterValues > 0) {
				errors.push({
					code: "missing_cluster_value",
					runId: outcome.runId,
					count: missingClusterValues,
					message: `${missingClusterValues} partition item(s) have no clusterBy value for ${clusterFields.join(",")}`,
				});
			}
			extracted.push({ universe: entityKeys, assignments });
			clusterDisplays.push(displays);
			itemCounts.push(itemCount);
		}
	}
	if (errors.length > 0) {
		return { status: "measurement_error", runIds, universeSize: null, errors };
	}

	const first = extracted[0];
	const universe = unionUniverse
		? [...unionUniverse]
		: [...(first?.universe ?? [])].sort(compareStrings);
	const declared = new Set(universe);
	if (!unionUniverse) {
		for (let index = 1; index < extracted.length; index += 1) {
			const current = new Set(extracted[index]?.universe ?? []);
			const missing = universe.filter((entity) => !current.has(entity));
			const unexpected = [...current]
				.filter((entity) => !declared.has(entity))
				.sort(compareStrings);
			if (missing.length > 0 || unexpected.length > 0) {
				errors.push({
					code: "universe_mismatch",
					runId: runIds[index],
					message: `declared universe differs from ${runIds[0]}: missing=[${missing.join(",")}] unexpected=[${unexpected.join(",")}]`,
				});
			}
		}
	}
	for (const [index, extraction] of extracted.entries()) {
		for (const [entity, cluster] of extraction.assignments) {
			if (!declared.has(entity)) {
				errors.push({
					code: "unknown_entity",
					runId: runIds[index],
					entityId: entity,
					message: `entity "${entity}" is assigned but absent from the declared universe`,
				});
			}
			if (typeof cluster !== "string") {
				errors.push({
					code: "invalid_shape",
					runId: runIds[index],
					entityId: entity,
					message: `cluster key for entity "${entity}" must be a string`,
				});
			}
		}
	}
	if (errors.length > 0) {
		return { status: "measurement_error", runIds, universeSize: null, errors };
	}
	if (universe.length === 0) {
		return {
			status: "not_applicable",
			reason: "empty_universe",
			runIds,
			universeSize: 0,
		};
	}
	if (extracted.length < 2) {
		return {
			status: "not_applicable",
			reason: "insufficient_completed_runs",
			runIds,
			universeSize: universe.length,
		};
	}

	const runs = extracted.map((extraction, index) =>
		preparedRun(
			runIds[index] ?? "",
			universe,
			extraction,
			itemCounts[index] ?? 0,
		),
	);
	const displayByKey = new Map(
		universe.map((key, index) => [key, displayUniverse?.[index] ?? key]),
	);
	const coordinates: Array<[number, number]> = [];
	for (let a = 0; a < runs.length; a += 1) {
		for (let b = a + 1; b < runs.length; b += 1) coordinates.push([a, b]);
	}
	const heatmap: number[][] = runs.map((_, a) =>
		runs.map((__, b) => (a === b ? 1 : 0)),
	);
	const pairs: PartitionPairReport[] = [];
	let exactPairs = 0;
	let degeneratePairs = 0;
	for (const [aIndex, bIndex] of coordinates) {
		const a = runs[aIndex];
		const b = runs[bIndex];
		if (!a || !b) continue;
		const ari = adjustedRandIndex(a.labels, b.labels);
		const f1 = partitionF1(a.labels, b.labels);
		const degenerate = a.degenerate || b.degenerate;
		const intersectionSize = a.present.reduce(
			(total, present, index) => total + (present && b.present[index] ? 1 : 0),
			0,
		);
		if (ari === 1) exactPairs += 1;
		if (degenerate) degeneratePairs += 1;
		pairs.push({
			aRunId: a.runId,
			bRunId: b.runId,
			ari,
			f1,
			intersectionSize,
			degenerate,
		});
		heatmap[aIndex][bIndex] = ari;
		heatmap[bIndex][aIndex] = ari;
	}
	const scores = pairs.map((pair) => pair.ari);
	const f1Scores = pairs.map((pair) => pair.f1);
	const entities: PartitionEntityReport[] = universe.map(
		(entityKey, entityIndex) => {
			const entityId = displayUniverse?.[entityIndex] ?? entityKey;
			const fields = displayFields?.[entityIndex];
			let sum = 0;
			let min = 1;
			let exact = true;
			let worst: PartitionEntityReport["worstPair"] | undefined;
			for (const [aIndex, bIndex] of coordinates) {
				const a = runs[aIndex];
				const b = runs[bIndex];
				if (!a || !b) continue;
				const neighborsA = a.neighborhoods[entityIndex] ?? new Set<string>();
				const neighborsB = b.neighborhoods[entityIndex] ?? new Set<string>();
				const score = jaccard(neighborsA, neighborsB);
				sum += score;
				min = Math.min(min, score);
				if (score !== 1) exact = false;
				if (!worst || score < worst.jaccard) {
					worst = {
						aRunId: a.runId,
						bRunId: b.runId,
						jaccard: score,
						added: [...neighborsB]
							.filter((entity) => !neighborsA.has(entity))
							.map((entity) => displayByKey.get(entity) ?? entity)
							.sort(compareStrings),
						removed: [...neighborsA]
							.filter((entity) => !neighborsB.has(entity))
							.map((entity) => displayByKey.get(entity) ?? entity)
							.sort(compareStrings),
					};
				}
			}
			if (!worst) {
				throw new RuntimeValidationError(
					"partition pair state is unexpectedly empty",
				);
			}
			return {
				entityId,
				...(fields ? { fields } : {}),
				meanJaccard: sum / coordinates.length,
				minJaccard: min,
				exactNeighborhoodAllRuns: exact,
				worstPair: worst,
			};
		},
	);
	entities.sort(
		(a, b) =>
			a.meanJaccard - b.meanJaccard || compareStrings(a.entityId, b.entityId),
	);
	const memberships: PartitionMembershipReport[] = universe.map(
		(entityKey, entityIndex) => {
			const fields = displayFields?.[entityIndex];
			return {
				entityId: displayUniverse?.[entityIndex] ?? entityKey,
				...(fields ? { fields } : {}),
				clusters: extracted.map(
					(_extraction, runIndex) =>
						clusterDisplays[runIndex]?.get(entityKey) ?? null,
				),
			};
		},
	);
	return {
		status: "ok",
		runIds,
		runs: runs.map((run) => ({
			runId: run.runId,
			itemCount: run.itemCount,
			clusterCount: run.clusterCount,
			degenerate: run.degenerate,
		})),
		universeSize: universe.length,
		pairCount: pairs.length,
		ari: {
			mean: scores.reduce((sum, score) => sum + score, 0) / scores.length,
			min: Math.min(...scores),
			max: Math.max(...scores),
		},
		f1: {
			mean: f1Scores.reduce((sum, score) => sum + score, 0) / f1Scores.length,
			min: Math.min(...f1Scores),
			max: Math.max(...f1Scores),
		},
		exactPairs,
		exactPairRate: exactPairs / pairs.length,
		degeneratePairs,
		pairs,
		heatmap: { runIds: [...runIds], values: heatmap },
		entities,
		memberships,
		...(resolutions.length > 0 ? { resolutions } : {}),
	};
}
