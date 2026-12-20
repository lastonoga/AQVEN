/**
 * Single-run vs golden comparison — the derive behind the run page Golden tab
 * and `aqven run <id> --golden`. One source of truth: both surfaces render
 * the same DTO; neither re-implements matching. Uses the same matcher/kernel
 * as the stability matrix (prepareCompareMatcher + the resolved embedder:
 * spec.embedder ?? config embedder, per StabilitySpec contract).
 *
 * Persistence (owner 2026-11-24): the comparison is a derived report in the
 * SAME storage model as matrix reports — stability_reports scoped by
 * report_kind "run_golden" with the shared fingerprint formula
 * (spec+embedder+golden+run). Reads never recompute; deriveRunGoldenComparison
 * is the get-or-persist point: a fresh stored report is served without any
 * embedder call, a stale/missing one is recomputed and atomically overwritten.
 */
import { contentHash } from "@aqven/core";
import { REPORT_KINDS, type StabilityReportState } from "@aqven/db";
import type { Client } from "@libsql/client";
import {
	type AqvenConfig,
	type EmbedderInput,
	projectEmbedderOf,
} from "./config";
import {
	createDbEmbeddingCache,
	embedderIdentityKey,
	isEmbeddingAdapterLike,
	resolveEmbedder,
} from "./embedding-cache";
import { RuntimeStateError } from "./errors";
import {
	type GoldenState,
	type LifecycleContext,
	type LifecycleRun,
	loadGoldenState,
	loadResultHashes,
	parseFingerprintInputs,
	parseFingerprintInputsJson,
	projectEmbeddingThresholdOf,
	readStoredReportMetaRow,
	readStoredReportRow,
	stabilityFingerprintBase,
	upsertStoredReportRow,
} from "./lifecycle";
import { computePartitionReport } from "./partition";
import { createWorkerRecomputeExecutor } from "./recompute-executor";
import type { ProbeDefinition } from "./runtime";
import {
	type Embedder,
	type EmbeddingVectorCache,
	type FieldComparisonKind,
	type FieldScoreEntry,
	type StabilityItem,
	type StabilitySpec,
	buildAlignedItemClusters,
	compareRulesNeedEmbedder,
	deriveFromCompare,
	describeFieldRule,
	fieldScoreEntryPasses,
	itemText,
	matchGoldenToRunBipartite,
	normalizeText,
	prepareCompareMatcher,
	prepareKernel,
	prepareMatch,
	readDerivedFieldValue,
	resolveCompareRules,
	toStabilityItem,
} from "./stability";

const [, REPORT_KIND_RUN_GOLDEN] = REPORT_KINDS;

export interface RunGoldenFieldScoreDto {
	field: string;
	score: number;
	threshold: number;
	notApplicable: boolean;
	passed: boolean;
}

export interface RunGoldenRowDto {
	goldenId: string;
	goldenText: string;
	matched: boolean;
	/** Matched run item, or the nearest candidate for a missing golden item. */
	candidateText: string | null;
	/** Kernel score of the nearest candidate; null when fully matched. */
	nearestScore: number | null;
	/** Index into runOnly when the candidate has no full match to any golden
	 * item (it shows up in the run-only list); null otherwise. */
	candidateRunOnlyIndex: number | null;
	/** Raw field values of the golden item (per-field value display). */
	goldenFields: Record<string, unknown>;
	/** Raw field values of the candidate run item; null without a candidate. */
	candidateFields: Record<string, unknown> | null;
	fieldScores: RunGoldenFieldScoreDto[];
}

export interface RunGoldenFieldDto {
	field: string;
	/** Base comparison kind ("exact" | "embedding" | …) or "custom". */
	type: string;
	threshold: number;
	rule?: string;
	method?: string;
	passed: number;
	missing: number;
	/** Number of golden items where this field comparison is applicable. */
	applicable?: number;
	missingGoldenIds: string[];
}

export interface RunGoldenConfusionMatrixDto {
	field: string;
	labels: string[];
	matrix: number[][];
}

export interface RunGoldenRunOnlyLinkDto {
	goldenId: string;
	goldenText: string;
	/** Kernel score of this run-only item against the missing golden item. */
	score: number;
	/** Fields below their threshold — the reason the pair is not a match. */
	failedFields: RunGoldenFieldScoreDto[];
}

export interface RunGoldenRunOnlyDto {
	text: string;
	count: number;
	/** Missing golden rows for which this cluster is the nearest candidate. */
	nearestOf: RunGoldenRunOnlyLinkDto[];
}

export interface RunGoldenPartitionEntityDto {
	entityId: string;
	/** Fields of the aligned entity representative — the object render in
	 * tables (owner 2026-11-24). */
	fields?: Record<string, unknown>;
	/** Co-membership Jaccard of this entity's neighbors, run vs golden. */
	jaccard: number;
	/** Co-members present in the golden partition but absent in the run. */
	goldenOnlyNeighbors: string[];
	/** Co-members present in the run partition but absent in golden. */
	runOnlyNeighbors: string[];
}

/** An entity that matched between run and golden but sits under a different
 * `clusterBy` value. Neighbor diffs provide the drill-down. */
export interface RunGoldenPartitionMovedDto {
	entityId: string;
	/** Fields of the aligned entity representative — the object render. */
	fields: Record<string, unknown>;
	/** clusterBy display value in the run partition. */
	runCluster: string;
	/** clusterBy display value in the golden partition. */
	goldenCluster: string;
}

/** An entity present on one side only. Absent entities score as singletons. */
export interface RunGoldenPartitionMissingDto {
	entityId: string;
	/** Fields of the aligned entity representative — the object render. */
	fields: Record<string, unknown>;
	/** Which side lacks the entity. */
	missingIn: "run" | "golden";
	/** clusterBy display value on the side where the entity exists. */
	presentCluster: string;
}

export type RunGoldenPartitionDto =
	| {
			status: "ok";
			clusterBy?: string;
			universeSize: number;
			/** ARI(run partition, golden partition) — computePartitionReport. */
			ari: number;
			/** Pairwise F1(run partition, golden partition). */
			f1: number;
			degenerate: boolean;
			runClusters: number;
			goldenClusters: number;
			meanEntityJaccard: number;
			minEntityJaccard: number;
			entities: RunGoldenPartitionEntityDto[];
			moved: RunGoldenPartitionMovedDto[];
			missing: RunGoldenPartitionMissingDto[];
	  }
	| {
			status: "not_applicable";
			clusterBy?: string;
			reason: string;
			message: string;
	  }
	| {
			status: "measurement_error";
			clusterBy?: string;
			message: string;
			errors: Array<{ code: string; message: string; entityId?: string }>;
	  };

export interface RunGoldenComparisonDto {
	runId: string;
	probeId: string;
	goldenTarget: string;
	embeddingModel: string | null;
	totals: {
		golden: number;
		matched: number;
		missing: number;
		runItems: number;
		runOnlyClusters: number;
		/** Run-only clusters that are nearest candidates of missing golden rows. */
		runOnlyLinked: number;
		precision?: number | null;
		f1?: number | null;
		unlinkedRunOnly?: number;
	};
	fields: RunGoldenFieldDto[];
	confusionMatrices?: RunGoldenConfusionMatrixDto[];
	/** One row per golden item, in golden reference order. */
	rows: RunGoldenRowDto[];
	runOnly: RunGoldenRunOnlyDto[];
	/** Run-vs-golden partition comparison (spec.partition); null when the
	 * probe declares no partition. */
	partition: RunGoldenPartitionDto | null;
}

export type RunGoldenDeriveStatus =
	| "ok"
	| "no_probe"
	| "no_golden_binding"
	| "no_stability_spec"
	| "no_golden_items"
	| "no_result"
	| "no_embedder"
	| "itemize_error";

export type RunGoldenDeriveOk = {
	status: "ok";
	comparison: RunGoldenComparisonDto;
	/** fresh = computed for the current fingerprint (served from storage or
	 * just recomputed); stale = the stored comparison could not be recomputed
	 * now (e.g. embedder unavailable), shown honestly as the last save. */
	reportState: Extract<StabilityReportState, "fresh" | "stale">;
	fingerprint: string;
	computedAt: string;
};

export type RunGoldenDeriveResult =
	| RunGoldenDeriveOk
	| { status: Exclude<RunGoldenDeriveStatus, "ok">; message: string };

/** Read-only view of the persisted report (matrix-style read: no recompute,
 * no embedder call, no writes). */
export type RunGoldenReportReadResult =
	| { state: Extract<StabilityReportState, "not_computed"> }
	| {
			state: Extract<StabilityReportState, "fresh" | "stale">;
			comparison: RunGoldenComparisonDto;
			fingerprint: string;
			computedAt: string;
			currentFingerprint: string;
			/** Persisted fingerprint inputs of the stored report (undefined
			 * for pre-migration rows) and the current ones — concrete
			 * staleReasons diff material (P2). */
			storedInputs?: Record<string, unknown>;
			currentInputs: Record<string, unknown>;
	  }
	| {
			state: "unavailable";
			status: Exclude<RunGoldenDeriveStatus, "ok">;
			message: string;
	  };

/**
 * Run partition vs golden partition through the same matcher as item stability.
 * The golden side is one more run in the aligned-cluster universe; absent
 * entities become singletons and many-to-one cases are measurement errors.
 */
export function deriveRunGoldenPartition(input: {
	runId: string;
	result: unknown;
	spec: StabilitySpec;
	runItems: StabilityItem[];
	goldenItems: StabilityItem[];
	match?: (a: StabilityItem, b: StabilityItem) => boolean;
	/** Stability kernel for deterministic many-to-one crisp resolution
	 * (owner 2026-11-24); without it duplicates stay measurement errors. */
	itemScore?: (a: StabilityItem, b: StabilityItem) => number;
}): RunGoldenPartitionDto | null {
	const { spec } = input;
	if (!spec.partition) return null;
	if ("extract" in spec.partition) {
		return {
			status: "not_applicable",
			reason: "custom_extract",
			message:
				"Partition uses a custom extract over the run result shape; a golden-side partition cannot be derived from it.",
		};
	}
	const partitionSpec = spec.partition;
	const clusterFields = Array.isArray(partitionSpec.clusterBy)
		? [...partitionSpec.clusterBy]
		: [partitionSpec.clusterBy];
	const clusterByLabel = clusterFields.join(", ");
	const discriminatorField = partitionSpec.discriminatorField ?? "kind";
	const itemCarriesClusterBy = (item: StabilityItem): boolean =>
		clusterFields.every(
			(field) =>
				item.fields?.[field] !== undefined && item.fields?.[field] !== null,
		);
	const compareRules = resolveCompareRules(spec);
	const derivedFromRules = compareRules
		? deriveFromCompare(compareRules)
		: undefined;
	const match =
		input.match ??
		spec.match ??
		derivedFromRules?.match ??
		((a: StabilityItem, b: StabilityItem) => a.id === b.id);
	const scoreFn =
		input.itemScore ??
		derivedFromRules?.kernel ??
		((a: StabilityItem, b: StabilityItem) => (a.id === b.id ? 1 : 0));
	const alignedClusters = buildAlignedItemClusters(
		[input.runItems, input.goldenItems],
		match,
		2,
		scoreFn,
	);
	const alignedEntities =
		partitionSpec.of !== undefined
			? alignedClusters.filter(
					(cluster) =>
						cluster.rep.fields?.[discriminatorField] === partitionSpec.of,
				)
			: alignedClusters.filter(
					(cluster) =>
						itemCarriesClusterBy(cluster.rep) ||
						cluster.itemsByRun.some((items) =>
							items.some(itemCarriesClusterBy),
						),
				);
	const sideItemsOf = (items: readonly StabilityItem[] | undefined) =>
		partitionSpec.of !== undefined
			? (items ?? [])
			: (items ?? []).filter(itemCarriesClusterBy);
	const runHasEntities = alignedEntities.some(
		(cluster) => sideItemsOf(cluster.itemsByRun[0]).length > 0,
	);
	const goldenHasEntities = alignedEntities.some(
		(cluster) => sideItemsOf(cluster.itemsByRun[1]).length > 0,
	);
	const kindQualifier =
		partitionSpec.of !== undefined
			? ` of ${discriminatorField} "${partitionSpec.of}"`
			: "";
	if (!goldenHasEntities && runHasEntities) {
		return {
			status: "not_applicable",
			clusterBy: clusterByLabel,
			reason: "no_golden_entities",
			message: `The golden reference has no partition entities${kindQualifier} with a ${clusterByLabel} value.`,
		};
	}
	if (!runHasEntities && goldenHasEntities) {
		return {
			status: "not_applicable",
			clusterBy: clusterByLabel,
			reason: "no_run_entities",
			message: `The run has no partition entities${kindQualifier} with a ${clusterByLabel} value.`,
		};
	}
	const shared = alignedEntities.some(
		(cluster) =>
			sideItemsOf(cluster.itemsByRun[0]).length > 0 &&
			sideItemsOf(cluster.itemsByRun[1]).length > 0,
	);
	if (runHasEntities && goldenHasEntities && !shared) {
		return {
			status: "measurement_error",
			clusterBy: clusterByLabel,
			message:
				"Run and golden partition entities never match under the configured matcher (0 shared aligned entities). ARI over two disjoint singleton universes is not reported.",
			errors: [],
		};
	}
	const report = computePartitionReport(
		[
			{ runId: input.runId, result: input.result },
			{ runId: "golden", result: null },
		],
		partitionSpec,
		{
			alignedClusters,
			declaredFields: new Set(Object.keys(spec.fields ?? {})),
			...(input.itemScore ? { itemScore: input.itemScore } : {}),
			// Entity display uses the shared itemText helper across the platform.
			entityDisplay: itemText,
		},
	);
	if (report.status === "ok") {
		const pair = report.pairs[0];
		const entities: RunGoldenPartitionEntityDto[] = report.entities.map(
			(entity) => ({
				entityId: entity.entityId,
				...(entity.fields ? { fields: entity.fields } : {}),
				jaccard: entity.worstPair.jaccard,
				// Pair orientation is run → golden: "added" neighbors exist only
				// on the golden side, "removed" only on the run side.
				goldenOnlyNeighbors: entity.worstPair.added,
				runOnlyNeighbors: entity.worstPair.removed,
			}),
		);
		const displayOf = (item: StabilityItem): string =>
			clusterFields
				.map((field) => String(item.fields[field] ?? "∅"))
				.join(" | ");
		const sideCluster = (
			items: readonly StabilityItem[],
			runId: string,
			entityKey: string,
		): string | null => {
			const first = items[0];
			if (!first) return null;
			if (items.length === 1) return displayOf(first);
			const chosen = report.resolutions?.find(
				(event) => event.runId === runId && event.entityKey === entityKey,
			)?.chosen;
			return chosen ?? displayOf(first);
		};
		const moved: RunGoldenPartitionMovedDto[] = [];
		const missing: RunGoldenPartitionMissingDto[] = [];
		for (const [entityIndex, cluster] of alignedEntities.entries()) {
			const entityId = itemText(cluster.rep);
			const entityKey = `aligned:${entityIndex}`;
			const entityFields = cluster.rep.fields;
			const runCluster = sideCluster(
				sideItemsOf(cluster.itemsByRun[0]),
				input.runId,
				entityKey,
			);
			const goldenCluster = sideCluster(
				sideItemsOf(cluster.itemsByRun[1]),
				"golden",
				entityKey,
			);
			if (runCluster === null && goldenCluster === null) continue;
			if (runCluster === null) {
				missing.push({
					entityId,
					fields: entityFields,
					missingIn: "run",
					presentCluster: goldenCluster ?? "",
				});
			} else if (goldenCluster === null) {
				missing.push({
					entityId,
					fields: entityFields,
					missingIn: "golden",
					presentCluster: runCluster,
				});
			} else if (runCluster !== goldenCluster) {
				moved.push({
					entityId,
					fields: entityFields,
					runCluster,
					goldenCluster,
				});
			}
		}
		return {
			status: "ok",
			clusterBy: clusterByLabel,
			universeSize: report.universeSize,
			ari: pair?.ari ?? 1,
			f1: pair?.f1 ?? 1,
			degenerate: pair?.degenerate ?? false,
			runClusters:
				report.runs.find((entry) => entry.runId === input.runId)
					?.clusterCount ?? 0,
			goldenClusters:
				report.runs.find((entry) => entry.runId === "golden")?.clusterCount ??
				0,
			meanEntityJaccard:
				entities.length === 0
					? 1
					: entities.reduce((sum, entity) => sum + entity.jaccard, 0) /
						entities.length,
			minEntityJaccard:
				entities.length === 0
					? 1
					: Math.min(...entities.map((entity) => entity.jaccard)),
			entities,
			moved,
			missing,
		};
	}
	if (report.status === "not_applicable") {
		return {
			status: "not_applicable",
			clusterBy: clusterByLabel,
			reason: report.reason,
			message:
				report.reason === "empty_universe"
					? `No partition items${kindQualifier} on either side — the partition universe is empty.`
					: "Partition comparison is not applicable.",
		};
	}
	return {
		status: "measurement_error",
		clusterBy: clusterByLabel,
		message: `${report.errors.length} partition measurement error(s); ARI/F1 are not computed.`,
		errors: report.errors.map((error) => ({
			code: error.code,
			message: error.message,
			...(error.entityId ? { entityId: error.entityId } : {}),
		})),
	};
}

function modelOf(embedder: EmbedderInput | undefined): string | null {
	if (!embedder) return null;
	if (isEmbeddingAdapterLike(embedder)) {
		const model = embedder.getModelName();
		return model || `unlabelled:${embedderIdentityKey(embedder)}`;
	}
	if ("model" in embedder && embedder.model !== undefined) {
		return String(embedder.model);
	}
	return "unlabelled";
}

export interface DeriveRunGoldenInput {
	client: Client;
	runId: string;
	probeId: string;
	probes?: Map<string, { definition: ProbeDefinition }>;
	/** Project config embedder; spec.embedder takes precedence when declared. */
	embedder?: EmbedderInput;
	/** Project configuration (supplies `resources.embedder` and `config.embeddingThreshold`). */
	config?: AqvenConfig;
	/** Explicit embedding threshold override (takes precedence over `config.config.embeddingThreshold`). */
	embeddingThreshold?: number;
	/** Force recompute and overwrite even when the stored report is fresh. */
	recompute?: boolean;
}

function resolveRunGoldenEmbedder(
	spec: StabilitySpec,
	input: DeriveRunGoldenInput,
): { rawEmbedder?: EmbedderInput; embedder?: Embedder } {
	const rawEmbedder =
		spec.embedder ?? input.embedder ?? input.config?.resources?.embedder;
	return {
		rawEmbedder,
		embedder: rawEmbedder ? resolveEmbedder(rawEmbedder) : undefined,
	};
}

function resolveRunGoldenConfigForFingerprint(input: DeriveRunGoldenInput): {
	config?: AqvenConfig;
	embeddingThreshold?: number;
} {
	const embeddingThreshold =
		input.embeddingThreshold ?? projectEmbeddingThresholdOf(input.config);
	if (embeddingThreshold === undefined) {
		return { config: input.config, embeddingThreshold: undefined };
	}
	return {
		embeddingThreshold,
		config: {
			...(input.config ?? {}),
			config: {
				...(input.config?.config ?? {}),
				embeddingThreshold,
			},
		},
	};
}

/** Cheap inputs for the fingerprint and the live derive: DB/file reads only,
 * never an embedder call. */
interface RunGoldenInput {
	definition: ProbeDefinition;
	probeId: string;
	spec: StabilitySpec;
	rawEmbedder?: EmbedderInput;
	embedder?: Embedder;
	embeddingThreshold?: number;
	golden: GoldenState;
	goldenTarget: string;
	resultRaw: string;
	runRow: { probeHash: unknown; model: unknown; status: unknown };
	fingerprint: string;
	/** Structured inputs the fingerprint was computed from — persisted with
	 * the report for concrete staleReasons attribution (P2). */
	fingerprintInputs: Record<string, unknown>;
}

type RunGoldenInputLoad =
	| { ok: true; value: RunGoldenInput }
	| {
			ok: false;
			result: {
				status: Exclude<RunGoldenDeriveStatus, "ok">;
				message: string;
			};
	  };

async function loadRunGoldenInput(
	input: DeriveRunGoldenInput,
): Promise<RunGoldenInputLoad> {
	const definition = input.probes?.get(input.probeId)?.definition;
	if (!definition) {
		return {
			ok: false,
			result: {
				status: "no_probe",
				message: `Probe "${input.probeId}" is not registered in this process; golden comparison is unavailable.`,
			},
		};
	}
	if (!definition.golden) {
		return {
			ok: false,
			result: {
				status: "no_golden_binding",
				message: `Probe "${input.probeId}" has no golden reference bound.`,
			},
		};
	}
	const spec = definition.stability;
	if (!spec) {
		return {
			ok: false,
			result: {
				status: "no_stability_spec",
				message: `Probe "${input.probeId}" declares golden but no stability spec; cannot derive the comparison rule.`,
			},
		};
	}
	const golden = await loadGoldenState(input.client, definition, spec);
	const goldenTarget = golden.binding?.set ?? golden.binding?.file ?? "golden";
	if (golden.items.length === 0) {
		return {
			ok: false,
			result: {
				status: "no_golden_items",
				message: `Golden is bound (${goldenTarget}), but no golden items are available.`,
			},
		};
	}
	const [artifact, runRowResult] = await Promise.all([
		input.client.execute({
			sql: "SELECT json FROM artifacts WHERE run_id = ? AND name = 'result'",
			args: [input.runId],
		}),
		input.client.execute({
			sql: "SELECT probe_hash, status, model_requested FROM runs WHERE run_id = ?",
			args: [input.runId],
		}),
	]);
	const raw = artifact.rows[0]?.json;
	if (raw === undefined || raw === null) {
		return {
			ok: false,
			result: {
				status: "no_result",
				message:
					"No result artifact; golden comparison starts when the run finishes.",
			},
		};
	}
	const runRow = runRowResult.rows[0];
	const { rawEmbedder, embedder } = resolveRunGoldenEmbedder(spec, input);
	const { config, embeddingThreshold } =
		resolveRunGoldenConfigForFingerprint(input);
	const fingerprintInputs: Record<string, unknown> = {
		...stabilityFingerprintBase({
			definition,
			probeHash: runRow?.probe_hash,
			spec,
			embedder: rawEmbedder ?? embedder,
			config,
			golden,
		}),
		run: {
			runId: input.runId,
			probeHash:
				runRow?.probe_hash === undefined ? null : String(runRow.probe_hash),
			model: runRow?.model_requested ?? null,
			status: runRow?.status === undefined ? null : String(runRow.status),
			resultHash: contentHash(String(raw)),
		},
	};
	const fingerprint = contentHash(fingerprintInputs);
	return {
		ok: true,
		value: {
			definition,
			probeId: input.probeId,
			spec,
			rawEmbedder,
			embedder,
			embeddingThreshold,
			golden,
			goldenTarget,
			resultRaw: String(raw),
			runRow: {
				probeHash: runRow?.probe_hash,
				model: runRow?.model_requested,
				status: runRow?.status,
			},
			fingerprint,
			fingerprintInputs,
		},
	};
}

/** Cheap fingerprint-only load (owner @669/@676 perf): the SAME inputs and
 * formula as loadRunGoldenInput, but the golden may be a preloaded process
 * invariant and the result hash comes from the persisted artifacts.result_hash
 * — no golden-file read, no ~315KB result blob read, no per-request re-hash.
 * Byte-identical fingerprint to the full derive (verified against the live
 * journal). `golden` omitted → fresh loadGoldenState (write/derive paths). */
interface RunGoldenFingerprint {
	definition: ProbeDefinition;
	probeId: string;
	spec: StabilitySpec;
	embedder?: Embedder;
	golden: GoldenState;
	goldenTarget: string;
	fingerprint: string;
	fingerprintInputs: Record<string, unknown>;
}

async function loadRunGoldenFingerprint(
	input: DeriveRunGoldenInput,
	golden?: GoldenState,
): Promise<
	| { ok: true; value: RunGoldenFingerprint }
	| {
			ok: false;
			result: {
				status: Exclude<RunGoldenDeriveStatus, "ok">;
				message: string;
			};
	  }
> {
	const definition = input.probes?.get(input.probeId)?.definition;
	if (!definition) {
		return {
			ok: false,
			result: {
				status: "no_probe",
				message: `Probe "${input.probeId}" is not registered in this process; golden comparison is unavailable.`,
			},
		};
	}
	if (!definition.golden) {
		return {
			ok: false,
			result: {
				status: "no_golden_binding",
				message: `Probe "${input.probeId}" has no golden reference bound.`,
			},
		};
	}
	const spec = definition.stability;
	if (!spec) {
		return {
			ok: false,
			result: {
				status: "no_stability_spec",
				message: `Probe "${input.probeId}" declares golden but no stability spec; cannot derive the comparison rule.`,
			},
		};
	}
	const goldenState =
		golden ?? (await loadGoldenState(input.client, definition, spec));
	const goldenTarget =
		goldenState.binding?.set ?? goldenState.binding?.file ?? "golden";
	if (goldenState.items.length === 0) {
		return {
			ok: false,
			result: {
				status: "no_golden_items",
				message: `Golden is bound (${goldenTarget}), but no golden items are available.`,
			},
		};
	}
	const [hashes, runRowResult] = await Promise.all([
		loadResultHashes(input.client, [input.runId]),
		input.client.execute({
			sql: "SELECT probe_hash, status, model_requested FROM runs WHERE run_id = ?",
			args: [input.runId],
		}),
	]);
	const resultHash = hashes.get(input.runId) ?? null;
	if (resultHash === null) {
		return {
			ok: false,
			result: {
				status: "no_result",
				message:
					"No result artifact; golden comparison starts when the run finishes.",
			},
		};
	}
	const runRow = runRowResult.rows[0];
	const { rawEmbedder, embedder } = resolveRunGoldenEmbedder(spec, input);
	const { config } = resolveRunGoldenConfigForFingerprint(input);
	const fingerprintInputs: Record<string, unknown> = {
		...stabilityFingerprintBase({
			definition,
			probeHash: runRow?.probe_hash,
			spec,
			embedder: rawEmbedder ?? embedder,
			config,
			golden: goldenState,
		}),
		run: {
			runId: input.runId,
			probeHash:
				runRow?.probe_hash === undefined ? null : String(runRow.probe_hash),
			model: runRow?.model_requested ?? null,
			status: runRow?.status === undefined ? null : String(runRow.status),
			resultHash,
		},
	};
	return {
		ok: true,
		value: {
			definition,
			probeId: input.probeId,
			spec,
			embedder,
			golden: goldenState,
			goldenTarget,
			fingerprint: contentHash(fingerprintInputs),
			fingerprintInputs,
		},
	};
}

/** Get-or-persist: a fresh stored report is served without recompute or any
 * embedder call; a stale/missing one is recomputed and atomically overwritten
 * through the shared persistence layer. Interface is unchanged for the run
 * page and the CLI (owner 2026-11-24). */
export async function deriveRunGoldenComparison(
	input: DeriveRunGoldenInput,
): Promise<RunGoldenDeriveResult> {
	const loaded = await loadRunGoldenInput(input);
	if (!loaded.ok) return loaded.result;
	const ctx = loaded.value;
	const scope = { kind: REPORT_KIND_RUN_GOLDEN, id: input.runId };
	const stored = input.recompute
		? undefined
		: await readStoredReportRow(input.client, scope);
	const storedComparison = stored
		? (JSON.parse(stored.reportJson) as RunGoldenComparisonDto)
		: undefined;
	// DTO shape guard: recompute deterministically when a stored report lacks
	// current partition or precision/confusion-matrix fields.
	const storedShapeUsable =
		(storedComparison?.partition?.status !== "ok" ||
			(Array.isArray(storedComparison.partition.moved) &&
				Array.isArray(storedComparison.partition.missing))) &&
		"precision" in (storedComparison?.totals ?? {}) &&
		Array.isArray(storedComparison?.confusionMatrices);
	if (
		stored &&
		storedComparison &&
		storedShapeUsable &&
		stored.fingerprint === ctx.fingerprint
	) {
		return {
			status: "ok",
			comparison: storedComparison,
			reportState: "fresh",
			fingerprint: stored.fingerprint,
			computedAt: stored.computedAt,
		};
	}
	const derived = await deriveRunGoldenLive(
		ctx,
		input.runId,
		ctx.embedder
			? createDbEmbeddingCache(input.client, ctx.embedder)
			: undefined,
	);
	if (derived.status === "ok") {
		const row = await upsertStoredReportRow(input.client, scope, {
			probeId: input.probeId,
			fingerprint: ctx.fingerprint,
			reportJson: JSON.stringify(derived.comparison),
			fingerprintInputs: ctx.fingerprintInputs,
		});
		return {
			status: "ok",
			comparison: derived.comparison,
			reportState: "fresh",
			fingerprint: ctx.fingerprint,
			computedAt: row.computedAt,
		};
	}
	if (stored && storedComparison && storedShapeUsable) {
		// The recompute is impossible right now (e.g. embedder no longer
		// configured): serve the last save, honestly marked stale.
		return {
			status: "ok",
			comparison: storedComparison,
			reportState: "stale",
			fingerprint: stored.fingerprint,
			computedAt: stored.computedAt,
		};
	}
	return derived;
}

/** Matrix-style read of the persisted report: state only, never a recompute.
 * `opts.golden` may carry the preloaded process invariant (API read path) so
 * the fingerprint is assembled without re-reading the golden file/result blob. */
export async function readRunGoldenReport(
	input: DeriveRunGoldenInput,
	opts?: { golden?: GoldenState },
): Promise<RunGoldenReportReadResult> {
	const loaded = await loadRunGoldenFingerprint(input, opts?.golden);
	if (!loaded.ok) {
		return {
			state: "unavailable",
			status: loaded.result.status,
			message: loaded.result.message,
		};
	}
	const scope = { kind: REPORT_KIND_RUN_GOLDEN, id: input.runId };
	const stored = await readStoredReportRow(input.client, scope);
	if (!stored) return { state: "not_computed" };
	const storedInputs = parseFingerprintInputs(stored);
	return {
		state: stored.fingerprint === loaded.value.fingerprint ? "fresh" : "stale",
		comparison: JSON.parse(stored.reportJson) as RunGoldenComparisonDto,
		fingerprint: stored.fingerprint,
		computedAt: stored.computedAt,
		currentFingerprint: loaded.value.fingerprint,
		...(storedInputs ? { storedInputs } : {}),
		currentInputs: loaded.value.fingerprintInputs,
	};
}

/** Freshness-only run_golden read (owner @669/@676 perf): state + fingerprint
 * inputs + the stored embeddingModel label, WITHOUT transferring/parsing the
 * comparison payload. The overview freshness strip needs exactly this. */
export type RunGoldenReportMeta =
	| { state: Extract<StabilityReportState, "not_computed"> }
	| {
			state: "unavailable";
			status: Exclude<RunGoldenDeriveStatus, "ok">;
			message: string;
	  }
	| {
			state: Extract<StabilityReportState, "fresh" | "stale">;
			fingerprint: string;
			computedAt: string;
			currentFingerprint: string;
			storedInputs?: Record<string, unknown>;
			currentInputs: Record<string, unknown>;
			embeddingModel: string | null;
	  };

export async function readRunGoldenReportMeta(
	input: DeriveRunGoldenInput,
	opts?: { golden?: GoldenState },
): Promise<RunGoldenReportMeta> {
	const loaded = await loadRunGoldenFingerprint(input, opts?.golden);
	if (!loaded.ok) {
		return {
			state: "unavailable",
			status: loaded.result.status,
			message: loaded.result.message,
		};
	}
	const scope = { kind: REPORT_KIND_RUN_GOLDEN, id: input.runId };
	const row = await readStoredReportMetaRow(input.client, scope, [
		"embeddingModel",
	]);
	if (!row) return { state: "not_computed" };
	const storedInputs = parseFingerprintInputsJson(row.fingerprintInputsJson);
	return {
		state: row.fingerprint === loaded.value.fingerprint ? "fresh" : "stale",
		fingerprint: row.fingerprint,
		computedAt: row.computedAt,
		currentFingerprint: loaded.value.fingerprint,
		...(storedInputs ? { storedInputs } : {}),
		currentInputs: loaded.value.fingerprintInputs,
		embeddingModel: row.embeddingModel,
	};
}

/** Lifecycle adapter entry (runCompleted): compute and persist the run's
 * report when the probe binds a golden. Trend persist (owner §8.6): every
 * DONE run gets its run_golden report at finalize — the embedder cost per
 * done run is accepted, so trend series fill without manual recomputes.
 * Non-done runs are skipped (no embedder spend on error/aborted runs).
 * Expected gaps (probe not in this registry, no result artifact, no embedder
 * configured) persist nothing — the report surfaces as not_computed and is
 * derived on first view instead. */
export async function persistRunGoldenReport(
	run: LifecycleRun,
	ctx: LifecycleContext,
): Promise<void> {
	const result = await ctx.client.execute({
		sql: "SELECT probe_id, status FROM runs WHERE run_id = ?",
		args: [run.runId],
	});
	const row = result.rows[0];
	if (!row) return;
	if (String(row.status) !== "done") return;
	const probeId = run.probeId ?? String(row.probe_id);
	// Worker path (owner @96): same get-or-persist semantics (recompute:false)
	// on a worker thread when the context opts in — the finalize hook must not
	// block the run process's event loop with the synchronous derive either.
	if (ctx.recomputeWorker) {
		const outcome = await createWorkerRecomputeExecutor().run({
			reportKind: "run_golden",
			id: run.runId,
			probeId,
			dbUrl: ctx.recomputeWorker.dbUrl,
			probeDir: ctx.recomputeWorker.probeDir,
			recompute: false,
		});
		if (!outcome.ok) throw new RuntimeStateError(outcome.message);
		return;
	}
	const definition = ctx.probes?.get(probeId)?.definition;
	await deriveRunGoldenComparison({
		client: ctx.client,
		runId: run.runId,
		probeId,
		probes: ctx.probes,
		config: ctx.config,
		embedder: projectEmbedderOf(ctx.config, definition?.stability?.embedder),
	});
}

/** Live run-vs-golden computation wrapped by get-or-persist storage. */
async function deriveRunGoldenLive(
	input: RunGoldenInput,
	runId: string,
	cache?: EmbeddingVectorCache,
): Promise<
	| { status: "ok"; comparison: RunGoldenComparisonDto }
	| { status: Exclude<RunGoldenDeriveStatus, "ok">; message: string }
> {
	const { spec, golden, goldenTarget, embeddingThreshold } = input;
	let result: unknown;
	try {
		result = JSON.parse(input.resultRaw);
	} catch {
		return {
			status: "no_result",
			message: "The result artifact is not valid JSON; cannot compare.",
		};
	}
	let runItems: StabilityItem[];
	try {
		runItems = spec
			.items(result)
			.map((fields) => toStabilityItem(fields, spec, "run"));
	} catch (error) {
		return {
			status: "itemize_error",
			message: `Could not itemize the run result for golden comparison: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	const compareRules = resolveCompareRules(spec);
	const embedder = input.embedder;
	const needsEmbedder =
		compareRulesNeedEmbedder(compareRules) ||
		(!compareRules && !spec.match && spec.kernel === "embedding");
	if (needsEmbedder && embedder === undefined) {
		return {
			status: "no_embedder",
			message:
				"Embedding comparison is declared, but no embedder is configured (spec.embedder or aqven.config resources.embedder).",
		};
	}
	const allItems = [...runItems, ...golden.items];
	const derived = compareRules
		? await prepareCompareMatcher(compareRules, embedder, allItems, {
				...(embeddingThreshold !== undefined ? { embeddingThreshold } : {}),
				...(cache ? { cache } : {}),
			})
		: undefined;
	const allTexts = derived ? [] : allItems.map(itemText);
	const match =
		derived?.match ??
		(await prepareMatch(spec, embedder, allTexts, embeddingThreshold, cache));
	const kernel =
		derived?.kernel ??
		(spec.kernel
			? await prepareKernel(spec.kernel, embedder, allTexts, cache)
			: (a: StabilityItem, b: StabilityItem) => (match(a, b) ? 1 : 0));

	const toScoreDto = (entry: FieldScoreEntry): RunGoldenFieldScoreDto => ({
		field: entry.field,
		score: entry.score,
		threshold: entry.threshold,
		notApplicable: entry.notApplicable ?? false,
		passed: entry.notApplicable ? true : fieldScoreEntryPasses(entry),
	});

	// Optimal 1-to-1 bipartite matching: each golden item matches at most one
	// run item (and vice versa), preventing duplicate/close golden rows from
	// double-counting the same run item.
	const matchedRunByGolden = matchGoldenToRunBipartite(
		golden.items,
		runItems,
		match,
		kernel,
	);
	const matchedRunIndices = new Set<number>(
		matchedRunByGolden.filter((runIndex) => runIndex >= 0),
	);

	const resolveIdentityFieldName = (
		goldenItem: StabilityItem,
	): string | undefined => {
		if (!derived || derived.fields.length === 0) return undefined;
		if (
			typeof spec.identity === "string" &&
			derived.fields.some((entry) => entry.field === spec.identity)
		) {
			return spec.identity;
		}
		if (goldenItem.id.length > 0) {
			const byNormalizedId = derived.fields.find((entry) => {
				const raw = goldenItem.fields[entry.field];
				return (
					typeof raw === "string" &&
					raw.length > 0 &&
					normalizeText(raw) === goldenItem.id
				);
			});
			if (byNormalizedId) return byNormalizedId.field;
		}
		return undefined;
	};

	const goldenRows = golden.items.map((goldenItem, goldenIndex) => {
		const matchedRunIndex = matchedRunByGolden[goldenIndex] ?? -1;
		const matched =
			matchedRunIndex >= 0 ? runItems[matchedRunIndex] : undefined;
		let candidate = matched;
		let bestScore = matched ? 1 : -1;
		if (!candidate) {
			const identityFieldName = resolveIdentityFieldName(goldenItem);
			let bestTier = -1;
			let bestIdentityScore = -1;
			for (const [runIndex, item] of runItems.entries()) {
				const score = kernel(goldenItem, item);
				const isConsumed = matchedRunIndices.has(runIndex);
				const fullMatch = match(goldenItem, item);
				let identityScore = score;
				let identityPassed =
					goldenItem.id.length > 0 && goldenItem.id === item.id;
				if (derived && identityFieldName !== undefined) {
					const idEntry = derived
						.fieldScores(goldenItem, item)
						.find((entry) => entry.field === identityFieldName);
					if (idEntry && !idEntry.notApplicable) {
						identityScore = idEntry.score;
						if (fieldScoreEntryPasses(idEntry)) {
							identityPassed = true;
						}
					}
				}
				// Tier priority:
				// 3 = unmatched (`runOnly`) item whose identity field matched (1-to-1 near-miss)
				// 2 = `2 -> 1` collapse into an already-matched item whose identity/full match passed
				// 1 = unmatched (`runOnly`) item (genuine missing entity)
				// 0 = already-matched item (fallback when `runOnly` is empty)
				const tier =
					!isConsumed && identityPassed
						? 3
						: isConsumed && (fullMatch || identityPassed)
							? 2
							: !isConsumed
								? 1
								: 0;
				const better =
					tier > bestTier ||
					(tier === bestTier &&
						(identityScore > bestIdentityScore + 1e-12 ||
							(Math.abs(identityScore - bestIdentityScore) <= 1e-12 &&
								score > bestScore)));
				if (better) {
					bestTier = tier;
					bestIdentityScore = identityScore;
					bestScore = score;
					candidate = item;
				}
			}
		}
		const fieldScores = candidate
			? (derived?.fieldScores(goldenItem, candidate) ?? []).map(toScoreDto)
			: [];
		return {
			goldenItem,
			candidate,
			matched: matched !== undefined,
			nearestScore: matched ? null : Math.max(0, bestScore),
			fieldScores,
		};
	});

	const runOnlyClusters: Array<{ rep: StabilityItem; count: number }> = [];
	for (const [runIndex, item] of runItems.entries()) {
		if (matchedRunIndices.has(runIndex)) continue;
		const existing = runOnlyClusters.find((cluster) =>
			match(item, cluster.rep),
		);
		if (existing) existing.count += 1;
		else runOnlyClusters.push({ rep: item, count: 1 });
	}

	// Diagnosis link: a missing golden row's nearest candidate that sits in
	// run-only is a near-miss rather than an unrelated extra item.
	const nearestOfByCluster = runOnlyClusters.map(
		() => [] as RunGoldenRunOnlyLinkDto[],
	);
	const candidateRunOnlyIndex: Array<number | null> = goldenRows.map(
		() => null,
	);
	goldenRows.forEach((row, rowIndex) => {
		if (row.matched || !row.candidate) return;
		const clusterIndex = runOnlyClusters.findIndex((cluster) =>
			match(row.candidate as StabilityItem, cluster.rep),
		);
		if (clusterIndex < 0) return;
		candidateRunOnlyIndex[rowIndex] = clusterIndex;
		nearestOfByCluster[clusterIndex].push({
			goldenId: row.goldenItem.id,
			goldenText: itemText(row.goldenItem),
			score: row.nearestScore ?? 0,
			failedFields: row.fieldScores.filter(
				(entry) => !entry.notApplicable && !entry.passed,
			),
		});
	});

	const rows: RunGoldenRowDto[] = goldenRows.map((row, rowIndex) => ({
		goldenId: row.goldenItem.id,
		goldenText: itemText(row.goldenItem),
		matched: row.matched,
		candidateText: row.candidate ? itemText(row.candidate) : null,
		nearestScore: row.nearestScore,
		candidateRunOnlyIndex: candidateRunOnlyIndex[rowIndex],
		goldenFields: row.goldenItem.fields,
		candidateFields: row.candidate ? row.candidate.fields : null,
		fieldScores: row.fieldScores,
	}));

	const embeddingModel = needsEmbedder
		? modelOf(input.rawEmbedder ?? embedder)
		: null;
	const fields: RunGoldenFieldDto[] = (derived?.fields ?? []).map(
		(fieldEntry) => {
			const { field, type, threshold } = fieldEntry;
			let passed = 0;
			let applicable = 0;
			const missingGoldenIds: string[] = [];
			for (const row of goldenRows) {
				const entry = row.fieldScores.find((item) => item.field === field);
				if (entry) {
					if (entry.notApplicable) continue;
					applicable += 1;
					if (entry.passed) passed += 1;
					else missingGoldenIds.push(row.goldenItem.id);
					continue;
				}
				const selfEntry = derived
					?.fieldScores(row.goldenItem, row.goldenItem)
					.find((item) => item.field === field);
				if (selfEntry?.notApplicable) continue;
				applicable += 1;
				missingGoldenIds.push(row.goldenItem.id);
			}
			const comparison = compareRules?.[field];
			const described = comparison
				? describeFieldRule(comparison, {
						...(embeddingThreshold !== undefined ? { embeddingThreshold } : {}),
						embeddingModel,
					})
				: { rule: String(type), method: String(type) };
			return {
				field,
				type:
					typeof type === "function" ? "custom" : (type as FieldComparisonKind),
				threshold,
				rule: described.rule,
				method: described.method,
				passed,
				missing: missingGoldenIds.length,
				applicable,
				missingGoldenIds,
			};
		},
	);

	// Confusion matrices for every non-identity `exact` field in compareRules
	// whose paired rows span 2..20 distinct non-null labels.
	const confusionMatrices: RunGoldenConfusionMatrixDto[] = [];
	for (const fieldEntry of derived?.fields ?? []) {
		if (fieldEntry.type !== "exact") continue;
		if (
			typeof spec.identity === "string" &&
			fieldEntry.field === spec.identity
		) {
			continue;
		}
		const pairs: Array<[string, string]> = [];
		const labelSet = new Set<string>();
		for (const row of goldenRows) {
			if (!row.candidate) continue;
			const gVal = readDerivedFieldValue(fieldEntry, row.goldenItem);
			const cVal = readDerivedFieldValue(fieldEntry, row.candidate);
			if (gVal === null || cVal === null) continue;
			labelSet.add(gVal);
			labelSet.add(cVal);
			pairs.push([gVal, cVal]);
		}
		if (labelSet.size < 2 || labelSet.size > 20) continue;
		const labels = [...labelSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
		const labelIndex = new Map(labels.map((label, idx) => [label, idx]));
		const matrix = Array.from({ length: labels.length }, () =>
			new Array<number>(labels.length).fill(0),
		);
		for (const [gVal, cVal] of pairs) {
			const gIdx = labelIndex.get(gVal);
			const cIdx = labelIndex.get(cVal);
			if (gIdx !== undefined && cIdx !== undefined) {
				matrix[gIdx][cIdx] = (matrix[gIdx]?.[cIdx] ?? 0) + 1;
			}
		}
		confusionMatrices.push({ field: fieldEntry.field, labels, matrix });
	}

	const runOnly: RunGoldenRunOnlyDto[] = runOnlyClusters.map(
		(cluster, index) => ({
			text: itemText(cluster.rep),
			count: cluster.count,
			nearestOf: nearestOfByCluster[index],
		}),
	);

	const partition = deriveRunGoldenPartition({
		runId,
		result,
		spec,
		runItems,
		goldenItems: golden.items,
		match,
		itemScore: kernel,
	});

	const matched = rows.filter((row) => row.matched).length;
	const runOnlyCount = runOnly.length;
	const runOnlyLinked = runOnly.filter(
		(cluster) => cluster.nearestOf.length > 0,
	).length;
	const unlinkedRunOnly = Math.max(0, runOnlyCount - runOnlyLinked);
	const precision =
		matched + runOnlyCount > 0 ? matched / (matched + runOnlyCount) : null;
	const recall = rows.length > 0 ? matched / rows.length : null;
	const f1 =
		precision !== null && recall !== null
			? precision + recall > 0
				? (2 * precision * recall) / (precision + recall)
				: 0
			: null;
	return {
		status: "ok",
		comparison: {
			runId,
			probeId: input.probeId,
			goldenTarget,
			embeddingModel,
			totals: {
				golden: rows.length,
				matched,
				missing: rows.length - matched,
				runItems: runItems.length,
				runOnlyClusters: runOnlyCount,
				runOnlyLinked,
				precision,
				f1,
				unlinkedRunOnly,
			},
			fields,
			confusionMatrices,
			rows,
			runOnly,
			partition,
		},
	};
}
