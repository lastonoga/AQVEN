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
import { maxWeightBipartiteMatch } from "@aqven/matching";
import type { Client } from "@libsql/client";
import { projectEmbedderOf } from "./config";
import { createDbEmbeddingCache, resolveEmbedder } from "./embedding-cache";
import {
	type GoldenState,
	type LifecycleContext,
	type LifecycleRun,
	loadGoldenState,
	loadResultHashes,
	parseFingerprintInputs,
	parseFingerprintInputsJson,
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
	deriveFromCompare,
	fieldScoreEntryPasses,
	itemText,
	prepareCompareMatcher,
	resolveCompareRules,
	resolveFieldRule,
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
	passed: number;
	missing: number;
	/** Number of golden items where this field comparison is applicable. */
	applicable?: number;
	missingGoldenIds: string[];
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
 * clusterBy value (owner 2026-11-24: «какие зоны мэтчатся, но в разных
 * группах»). This is the headline answer; neighbor diffs are the drill-down. */
export interface RunGoldenPartitionMovedDto {
	entityId: string;
	/** Fields of the aligned entity representative — the object render. */
	fields: Record<string, unknown>;
	/** clusterBy display value in the run partition. */
	runCluster: string;
	/** clusterBy display value in the golden partition. */
	goldenCluster: string;
}

/** An entity present on one side only (owner 2026-11-24: «какие зоны
 * missing — их нету в группах»). Absent entities score as singletons. */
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
	| { status: "not_applicable"; reason: string; message: string }
	| {
			status: "measurement_error";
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
	};
	fields: RunGoldenFieldDto[];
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
	const compareRules = resolveCompareRules(spec);
	const match =
		input.match ??
		spec.match ??
		(compareRules
			? deriveFromCompare(compareRules).match
			: (a: StabilityItem, b: StabilityItem) => a.id === b.id);
	const alignedClusters = buildAlignedItemClusters(
		[input.runItems, input.goldenItems],
		match,
		2,
	);
	const alignedEntities = alignedClusters.filter(
		(cluster) => cluster.rep.fields.kind === partitionSpec.of,
	);
	const runHasEntities = alignedEntities.some(
		(cluster) => (cluster.itemsByRun[0]?.length ?? 0) > 0,
	);
	const goldenHasEntities = alignedEntities.some(
		(cluster) => (cluster.itemsByRun[1]?.length ?? 0) > 0,
	);
	if (!goldenHasEntities && runHasEntities) {
		return {
			status: "not_applicable",
			reason: "no_golden_entities",
			message: `The golden reference has no partition entities of kind "${partitionSpec.of}" with a ${clusterFields.join(", ")} value.`,
		};
	}
	if (!runHasEntities && goldenHasEntities) {
		return {
			status: "not_applicable",
			reason: "no_run_entities",
			message: `The run has no partition entities of kind "${partitionSpec.of}" with a ${clusterFields.join(", ")} value.`,
		};
	}
	const shared = alignedEntities.some(
		(cluster) =>
			(cluster.itemsByRun[0]?.length ?? 0) > 0 &&
			(cluster.itemsByRun[1]?.length ?? 0) > 0,
	);
	if (runHasEntities && goldenHasEntities && !shared) {
		return {
			status: "measurement_error",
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
			// Display-слой entity — общий itemText-derive платформы
			// (owner 2026-11-24).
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
		// Headline answers, derived from the aligned entities in scope: which
		// matched entities sit in a different group, and which are absent on
		// one side. A many-to-one side reuses the scorer's crisp resolution
		// (recorded as report data), a single-item side shows its own value.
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
			// Lookup by the internal aligned key: distinct entities may share a
			// display name (same-name duplicates), the entityId is not unique.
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
				cluster.itemsByRun[0] ?? [],
				input.runId,
				entityKey,
			);
			const goldenCluster = sideCluster(
				cluster.itemsByRun[1] ?? [],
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
			reason: report.reason,
			message:
				report.reason === "empty_universe"
					? `No items of kind "${partitionSpec.of}" on either side — the partition universe is empty.`
					: "Partition comparison is not applicable.",
		};
	}
	return {
		status: "measurement_error",
		message: `${report.errors.length} partition measurement error(s); ARI/F1 are not computed.`,
		errors: report.errors.map((error) => ({
			code: error.code,
			message: error.message,
			...(error.entityId ? { entityId: error.entityId } : {}),
		})),
	};
}

function modelOf(embedder: Embedder | undefined): string | null {
	if (!embedder) return null;
	return "model" in embedder ? String(embedder.model) : "unlabelled";
}

export interface DeriveRunGoldenInput {
	client: Client;
	runId: string;
	probeId: string;
	probes?: Map<string, { definition: ProbeDefinition }>;
	/** Project config embedder; spec.embedder takes precedence when declared. */
	embedder?: Embedder;
	/** Force recompute and overwrite even when the stored report is fresh. */
	recompute?: boolean;
}

/** Cheap inputs for the fingerprint and the live derive: DB/file reads only,
 * never an embedder call. */
interface RunGoldenInput {
	definition: ProbeDefinition;
	probeId: string;
	spec: StabilitySpec;
	embedder?: Embedder;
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
	const embedder = spec.embedder
		? resolveEmbedder(spec.embedder)
		: input.embedder;
	const fingerprintInputs: Record<string, unknown> = {
		...stabilityFingerprintBase({
			definition,
			probeHash: runRow?.probe_hash,
			spec,
			embedder,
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
			embedder,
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
	const embedder = spec.embedder
		? resolveEmbedder(spec.embedder)
		: input.embedder;
	const fingerprintInputs: Record<string, unknown> = {
		...stabilityFingerprintBase({
			definition,
			probeHash: runRow?.probe_hash,
			spec,
			embedder,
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
	// DTO shape guard (owner 2026-11-24): a stored partition DTO from before
	// the moved/missing schema is NOT fresh for rendering — recompute it
	// deterministically instead of serving a shape the UI cannot read.
	const storedShapeUsable =
		storedComparison?.partition?.status !== "ok" ||
		(Array.isArray(storedComparison.partition.moved) &&
			Array.isArray(storedComparison.partition.missing));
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
		if (!outcome.ok) throw new Error(outcome.message);
		return;
	}
	await deriveRunGoldenComparison({
		client: ctx.client,
		runId: run.runId,
		probeId,
		probes: ctx.probes,
		embedder: projectEmbedderOf(ctx.config),
	});
}

/** The live computation (previously the whole derive). Kept behaviour-identical;
 * persistence wraps it, never changes it. */
async function deriveRunGoldenLive(
	input: RunGoldenInput,
	runId: string,
	cache?: EmbeddingVectorCache,
): Promise<
	| { status: "ok"; comparison: RunGoldenComparisonDto }
	| { status: Exclude<RunGoldenDeriveStatus, "ok">; message: string }
> {
	const { spec, golden, goldenTarget } = input;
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
	const needsEmbedder = Object.values(compareRules ?? {}).some((comparison) => {
		const resolved = resolveFieldRule(comparison);
		return (
			resolved.type === "embedding" ||
			(resolved.features ?? []).some((feature) => feature.type === "embedding")
		);
	});
	if (needsEmbedder && embedder === undefined) {
		return {
			status: "no_embedder",
			message:
				"Embedding comparison is declared, but no embedder is configured (spec.embedder or aqven.config resources.embedder).",
		};
	}
	const derived = compareRules
		? await prepareCompareMatcher(
				compareRules,
				embedder,
				[...runItems, ...golden.items],
				cache ? { cache } : undefined,
			)
		: undefined;
	const match =
		derived?.match ??
		spec.match ??
		((a: StabilityItem, b: StabilityItem) => a.id === b.id);
	const kernel =
		derived?.kernel ??
		((a: StabilityItem, b: StabilityItem) => (match(a, b) ? 1 : 0));

	const toScoreDto = (entry: FieldScoreEntry): RunGoldenFieldScoreDto => ({
		field: entry.field,
		score: entry.score,
		threshold: entry.threshold,
		notApplicable: entry.notApplicable ?? false,
		passed: fieldScoreEntryPasses(entry),
	});

	// Optimal 1-to-1 bipartite matching: each golden item matches at most one
	// run item (and vice versa), preventing duplicate/close golden rows from
	// double-counting the same run item.
	const matchWeights = golden.items.map((goldenItem) =>
		runItems.map((candidate) =>
			match(goldenItem, candidate)
				? 1 + Math.max(0, kernel(goldenItem, candidate))
				: 0,
		),
	);
	const matchedRunByGolden: number[] = [];
	maxWeightBipartiteMatch(matchWeights, matchedRunByGolden);
	canonicalizeBipartiteTies(matchWeights, matchedRunByGolden);
	const matchedRunIndices = new Set<number>(
		matchedRunByGolden.filter((runIndex) => runIndex >= 0),
	);

	const goldenRows = golden.items.map((goldenItem, goldenIndex) => {
		const matchedRunIndex = matchedRunByGolden[goldenIndex] ?? -1;
		const matched =
			matchedRunIndex >= 0 ? runItems[matchedRunIndex] : undefined;
		let candidate = matched;
		let bestScore = matched ? 1 : -1;
		if (!candidate) {
			for (const item of runItems) {
				const score = kernel(goldenItem, item);
				if (score > bestScore) {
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

	// Diagnosis link: a missing golden row's nearest candidate that itself sits
	// in run-only is a near-miss, not a truly new item (owner 2026-11-24:
	// «Берёзовая аллея потерялась в run only items — не понимаю»).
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
			failedFields: row.fieldScores.filter((entry) => !entry.passed),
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

	const fields: RunGoldenFieldDto[] = (derived?.fields ?? []).map(
		({ field, type, threshold }) => {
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
				// When the run produced no items, check whether the golden item's
				// value is non-applicable under this field rule (e.g. nullish: "skip")
				// so missing nullish fields are not reported as applicable failures.
				const selfEntry = derived
					?.fieldScores(row.goldenItem, row.goldenItem)
					.find((item) => item.field === field);
				if (selfEntry?.notApplicable) continue;
				applicable += 1;
				missingGoldenIds.push(row.goldenItem.id);
			}
			return {
				field,
				type:
					typeof type === "function" ? "custom" : (type as FieldComparisonKind),
				threshold,
				passed,
				missing: missingGoldenIds.length,
				applicable,
				missingGoldenIds,
			};
		},
	);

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
	return {
		status: "ok",
		comparison: {
			runId,
			probeId: input.probeId,
			goldenTarget,
			embeddingModel: needsEmbedder ? modelOf(embedder) : null,
			totals: {
				golden: rows.length,
				matched,
				missing: rows.length - matched,
				runItems: runItems.length,
				runOnlyClusters: runOnly.length,
				runOnlyLinked: runOnly.filter((cluster) => cluster.nearestOf.length > 0)
					.length,
			},
			fields,
			rows,
			runOnly,
			partition,
		},
	};
}

/** Canonicalize exact-weight ties deterministically in favor of earlier
 *  golden/run indices without changing the optimal total bipartite weight. */
function canonicalizeBipartiteTies(
	weights: readonly (readonly number[])[],
	matchedRunByGolden: number[],
): void {
	const runCount = weights[0]?.length ?? 0;
	const matchedGoldenByRun = new Array<number>(runCount).fill(-1);
	for (let gi = 0; gi < matchedRunByGolden.length; gi += 1) {
		const ri = matchedRunByGolden[gi] ?? -1;
		if (ri >= 0) matchedGoldenByRun[ri] = gi;
	}
	let changed = true;
	while (changed) {
		changed = false;
		for (let g0 = 0; g0 < matchedRunByGolden.length; g0 += 1) {
			if ((matchedRunByGolden[g0] ?? -1) >= 0) continue;
			for (let ri = 0; ri < runCount; ri += 1) {
				const g1 = matchedGoldenByRun[ri] ?? -1;
				if (g1 <= g0) continue;
				const w0 = weights[g0]?.[ri] ?? 0;
				const w1 = weights[g1]?.[ri] ?? 0;
				if (w0 > 0 && w0 === w1) {
					matchedRunByGolden[g0] = ri;
					matchedRunByGolden[g1] = -1;
					matchedGoldenByRun[ri] = g0;
					changed = true;
					break;
				}
			}
		}
		for (let gi = 0; gi < matchedRunByGolden.length; gi += 1) {
			const r1 = matchedRunByGolden[gi] ?? -1;
			if (r1 < 0) continue;
			for (let r0 = 0; r0 < r1; r0 += 1) {
				if ((matchedGoldenByRun[r0] ?? -1) >= 0) continue;
				const w0 = weights[gi]?.[r0] ?? 0;
				const w1 = weights[gi]?.[r1] ?? 0;
				if (w0 > 0 && w0 === w1) {
					matchedRunByGolden[gi] = r0;
					matchedGoldenByRun[r1] = -1;
					matchedGoldenByRun[r0] = gi;
					changed = true;
					break;
				}
			}
		}
	}
}
