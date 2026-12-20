/**
 * Platform lifecycle hooks and the built-in persisted stability adapter.
 *
 * Built-ins are platform-owned and always run before project hooks. Projects
 * append hooks through aqven.config.ts; reusing a built-in id is a config error.
 * The matrix UI reads only the report written here — never a live embedding
 * computation. Runtime integration point: emit runCompleted after the run row,
 * result artifact and terminal status have been finalized.
 */
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { contentHash, stableStringify } from "@aqven/core";
import {
	ISSUE_KINDS,
	ITEM_STABILITY_STATES,
	type IssueKind,
	type ItemStabilityState,
	REPORT_KINDS,
	type ReportKind,
	type StabilityReportState,
	isOneOf,
} from "@aqven/db/enums";
import {
	ArtifactExistsError,
	Journal,
	extensionForMediaType,
	isMediaBlobRef,
} from "@aqven/journal";
import { matchingImplementationHash } from "@aqven/matching";
import type { Client } from "@libsql/client";
import { type AqvenConfig, type Embedder, projectEmbedderOf } from "./config";
import { probeContractSnapshot } from "./contract-snapshot";
import {
	type EmbeddingVectorCache,
	createDbEmbeddingCache,
	embedderIdentityKey,
	isEmbeddingAdapterLike,
	resolveEmbedder,
} from "./embedding-cache";
import { RuntimeStateError } from "./errors";
import { decodeStoredBody, storedJson } from "./journal-read/dto";
import { resolveJournalId } from "./journal-read/prefix";
import { type PipelineDefinition, compilePipelineItemProbe } from "./pipeline";
import { createWorkerRecomputeExecutor } from "./recompute-executor";
import { reconcilePipelineRunHeaderFromSiblings } from "./repositories/campaign-rollup";
import type { RunGoldenComparisonDto } from "./run-golden";
import type { ProbeDefinition } from "./runtime";
import {
	type BetweenValueCluster,
	type DerivedComparison,
	type EmbedderInput,
	type FieldComparison,
	type FieldComparisonKind,
	type GoldenReport,
	type RunOutcome,
	type StabilityItem,
	type StabilityReport,
	type StabilitySpec,
	buildAlignedItemClusters,
	computeBetweenValueClusters,
	computeGoldenStability,
	computeStability,
	fieldInCompareUniverse,
	fieldScoreEntryPasses,
	itemText,
	loadGoldenItems,
	matchGoldenToRunBipartite,
	prepareCompareMatcher,
	prepareKernel,
	prepareMatch,
	projectFieldComparisonDeclaration,
	readDerivedFieldValue,
	resolveCompareRules,
	resolveFeatureExtractor,
	resolveFieldRule,
	serializeComparedValue,
	toStabilityItem,
} from "./stability";

export const BUILTIN_STABILITY_HOOK_ID = "platform.stability";

const [REPORT_KIND_MATRIX] = REPORT_KINDS;

/** One persistence model for every derived report (owner 2026-11-24): the
 * kind scopes the row — matrix_id for "matrix", run_id for "run_golden". */
export interface ReportScope {
	kind: ReportKind;
	id: string;
}

/** Raw stored row of stability_reports; the payload shape is kind-specific
 * (matrix: StabilityReportPayload, run_golden: RunGoldenComparisonDto). */
export interface StoredReportRow {
	scopeId: string;
	reportKind: ReportKind;
	probeId: string;
	fingerprint: string;
	computedAt: string;
	reportJson: string;
	/** The fingerprint INPUTS (structured object, JSON) persisted alongside
	 * the hash (owner P2, data-reconciliation §4.2): staleReasons diffs these
	 * concrete inputs instead of guessing. NULL for pre-migration rows. */
	fingerprintInputsJson?: string;
}

export interface LifecycleRun {
	runId: string;
	/** Optional fast path; the adapter resolves it from runs when omitted. */
	matrixId?: string | null;
	probeId?: string;
}

export interface LifecycleContext {
	client: Client;
	probes?: Map<string, { definition: ProbeDefinition }>;
	config?: AqvenConfig;
	/** Opt-in worker recompute: when the caller knows the DB URL and the
	 *  on-disk probe registry (live CLI/runtime contexts), the built-in hooks run
	 *  the heavy derive on a worker thread instead of blocking this process's
	 *  event loop. Hand-built/test contexts omit it and keep the in-process path. */
	recomputeWorker?: { dbUrl: string; probeDir: string };
}

export interface LifecycleHook {
	id: string;
	runCompleted?: (
		run: LifecycleRun,
		ctx: LifecycleContext,
	) => Promise<void> | void;
	matrixCompleted?: (
		matrixId: string,
		ctx: LifecycleContext,
	) => Promise<void> | void;
	goldenChanged?: (
		goldenId: string,
		ctx: LifecycleContext,
	) => Promise<void> | void;
}

export interface StoredFieldScore {
	field: string;
	score: number;
	threshold: number;
	rule: string;
	notApplicable?: boolean;
}

/** What the model actually returned in a rep (owner @318): the matched item
 *  or the nearest candidate of a golden row — surface display + raw field
 *  values, stringified. A failed gate NEVER hides this: the UI shows the
 *  value with the warning score vs the gate. */
export interface StoredGoldenCandidate {
	value: string;
	fields: Record<string, string | null>;
}

/** Joined per-rep run_golden data: gates + the model's candidate output. */
export interface StoredRunGoldenCell {
	gates: Record<
		string,
		{ score: number | null; passed: boolean; notApplicable?: boolean }
	>;
	candidate?: StoredGoldenCandidate;
}

export interface StoredIssueCell {
	runId: string;
	state: "present" | "absent" | "no-result";
	item?: StabilityItem;
	/** Scores of the matched present item against this analysis row's target. */
	fieldScores?: Record<string, number>;
	best?: {
		score: number;
		item: StabilityItem;
		fieldScores: StoredFieldScore[];
	};
	/** Per-field gate result of THIS rep against the GOLDEN value (owner @52
	 *  «values relative to golden» mode), joined from the persisted per-rep
	 *  run_golden report by goldenId. score=null for a not-applicable field.
	 *  Absent when no run_golden report was persisted for the rep — honest
	 *  no-data, recompute to fill. */
	golden?: Record<
		string,
		{ score: number | null; passed: boolean; notApplicable?: boolean }
	>;
	/** The model's output for this rep (owner @318): matched item / nearest
	 *  candidate surface + fields from the SAME run_golden row as the gates.
	 *  Absent on old payloads → honest no-data (never invented). */
	candidate?: StoredGoldenCandidate;
}

/** Serializable replacement for the matcher-derived analysis the UI used to
 * rebuild in every request. Custom functions are stored as display labels. */
export interface StoredMatrixItemAnalysis {
	id: string;
	text: string;
	kind: IssueKind;
	target: StabilityItem;
	present: number;
	runs: number;
	cells: StoredIssueCell[];
	nearestScore?: number;
	problemField?: string;
	threshold?: number;
}

export interface IntraRunSplitEntry {
	entityId: string;
	text: string;
	runsWithDuplicates: number;
	totalRuns: number;
	examples: { runId: string; values: string[] }[];
}

export interface StabilityReportPayload {
	schemaVersion: 1;
	report: StabilityReport;
	goldenReport?: GoldenReport;
	itemsByRun: Record<string, StabilityItem[]>;
	goldenItems: StabilityItem[];
	itemAnalysis: StoredMatrixItemAnalysis[];
	/* Between-runs presence heat: per analysis entry × field,
	 * the share of reps whose value is "present" — equal to the majority OR
	 * passing the field gate against it (cosine ≥ threshold for embedding
	 * fields, exact for exact fields). Computed in the derive where the
	 * prepared matcher lives; the mapper writes it into rawValues.passedFraction
	 * for the Between-runs heat. Absent on old payloads → honest fallback. */
	fieldsPresence?: Record<
		string,
		Record<string, { fraction: number; majority: string | null }>
	>;
	/** Between-runs raw VALUE universe: per compare field, the
	 *  value clusters over the union of per-rep values — INCLUDING run-only
	 *  values — aligned by the prepared matcher's per-field gate (cosine ≥
	 *  threshold / features AND-gate; exact for exact fields). Canonical
	 *  majority display + per-rep surface form; NO golden/entity anchor. */
	betweenValues?: Record<string, BetweenValueCluster[]>;
	/** Clusters/entities where a single completed run contributed >= 2 items. */
	intraRunSplits?: IntraRunSplitEntry[];
	/** Planned repeat count persisted at launch: launch event n,
	 *  else registry action.n, else runs.length. Absent on pre-fix reports —
	 *  the API resolves it live for them. */
	repeatsPlanned?: number;
	/** Parallel-reps load profile (owner @101): K>1 when the matrix launched
	 *  with --parallel-reps K — the 429/retry profile differs from sequential,
	 *  so showcase comparisons must read it. Absent = sequential (K=1) or a
	 *  pre-pool report; never persisted as 1 (byte-identical old payloads). */
	parallelReps?: number;
	/** Supersession map (owner @245): superseded runId → the replay runId
	 *  that replaced it (resumed_from lineage, same rep, later done). These
	 *  runs are EXCLUDED from every aggregate in this payload; the API keeps
	 *  them in the Runs rows with a badge. Absent on replay-free matrices —
	 *  their payloads stay byte-identical to the pre-supersession form. */
	supersededRuns?: Record<string, string>;
	display: {
		embeddingModel?: string;
		goldenBinding?: { set?: string; file?: string };
		fieldDescriptions: Record<string, string>;
		fieldRules: Record<string, string>;
		fieldThresholds: Record<string, number>;
		itemSetup: { item: string; id: string };
		comparisonRule: string;
		customMatch: boolean;
	};
}

/** Rebase a persisted field-presence fraction onto result-bearing reps
 * (`no-result` reps are absent observations, not negative ones). */
function rebasedFieldPresenceFraction(
	entry: StoredMatrixItemAnalysis,
	presence: { fraction: number; majority: string | null },
): number {
	const resultCells = entry.cells.filter(
		(cell) => cell.state !== "no-result",
	).length;
	return resultCells > 0
		? (presence.fraction * entry.cells.length) / resultCells
		: 1;
}

function effectiveEntryPresence(entry: StoredMatrixItemAnalysis): {
	present: number;
	runs: number;
} {
	const hasResultCells = entry.cells.some((cell) => cell.state !== "no-result");
	if (!hasResultCells) {
		return { present: entry.present, runs: entry.runs };
	}
	return {
		present: entry.cells.filter((cell) => cell.state === "present").length,
		runs: entry.cells.filter((cell) => cell.state !== "no-result").length,
	};
}

function buildEntryOccurrenceKeys(
	entries: ReadonlyArray<StoredMatrixItemAnalysis>,
): string[] {
	const counts = new Map<string, number>();
	for (const entry of entries) {
		const key = `${entry.kind}\0${entry.id}`;
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	const seen = new Map<string, number>();
	return entries.map((entry) => {
		const key = `${entry.kind}\0${entry.id}`;
		const total = counts.get(key) ?? 1;
		if (total <= 1) return entry.id;
		const next = (seen.get(key) ?? 0) + 1;
		seen.set(key, next);
		return `${entry.id}#${next}`;
	});
}

function lookupEntryFieldsPresence(
	entry: StoredMatrixItemAnalysis,
	occurrenceKey: string,
	fieldsPresence: StabilityReportPayload["fieldsPresence"] | undefined,
): Record<string, { fraction: number; majority: string | null }> | undefined {
	if (!fieldsPresence) return undefined;
	return fieldsPresence[occurrenceKey] ?? fieldsPresence[entry.id];
}

function diagnoseFlakyEntryIssues(
	entry: StoredMatrixItemAnalysis,
	occurrenceKey: string,
	fieldsPresence?: StabilityReportPayload["fieldsPresence"],
): StoredMatrixItemAnalysis[] {
	if (entry.problemField != null) return [entry];
	if (entry.kind !== "flaky") return [];
	const { present, runs } = effectiveEntryPresence(entry);
	if (runs > 0 && present === 0) return [];
	const persisted = lookupEntryFieldsPresence(
		entry,
		occurrenceKey,
		fieldsPresence,
	);
	if (persisted) {
		const failing = Object.entries(persisted)
			.map(([field, presence]) => ({
				field,
				majority: presence.majority,
				fraction: presence.fraction,
				rebased: rebasedFieldPresenceFraction(entry, presence),
			}))
			.filter(
				(item) =>
					item.majority !== null &&
					item.fraction < 1 &&
					item.rebased < 1 - 1e-12,
			);
		if (failing.length > 0) {
			const entityRate = runs > 0 ? present / runs : 1;
			const hasIntraPresentDisagreement = failing.some(
				(item) => item.rebased < entityRate - 1e-12,
			);
			if (!hasIntraPresentDisagreement && present < runs) {
				const weakest = [...failing].sort((a, b) => a.rebased - b.rebased)[0];
				return [{ ...entry, problemField: weakest?.field ?? "item" }];
			}
			return failing.map((item) => ({ ...entry, problemField: item.field }));
		}
		if (present < runs) {
			return [{ ...entry, problemField: "item" }];
		}
		return [];
	}
	const fields = new Set(
		entry.cells.flatMap((cell) =>
			cell.state === "present" && cell.item
				? Object.keys(cell.item.fields)
				: [],
		),
	);
	const disagreeing = [...fields].filter((field) => {
		const values = new Set(
			entry.cells.map((cell) =>
				cell.state === "present" && cell.item?.fields[field] != null
					? serializeComparedValue(cell.item.fields[field])
					: null,
			),
		);
		values.delete(null);
		return values.size > 1;
	});
	if (disagreeing.length > 0) {
		return disagreeing.map((problemField) => ({ ...entry, problemField }));
	}
	if (present < runs) {
		return [{ ...entry, problemField: "item" }];
	}
	return [];
}

/** R85: the canonical issue list. */
export function canonicalIssueAnalysis(
	entries: ReadonlyArray<StoredMatrixItemAnalysis>,
	fieldsPresence?: StabilityReportPayload["fieldsPresence"],
): StoredMatrixItemAnalysis[] {
	const occurrenceKeys = buildEntryOccurrenceKeys(entries);
	return entries.flatMap((entry, index) =>
		diagnoseFlakyEntryIssues(
			entry,
			occurrenceKeys[index] ?? entry.id,
			fieldsPresence,
		),
	);
}

export interface ClassifiedMatrixEntityState {
	entry: StoredMatrixItemAnalysis;
	occurrenceKey: string;
	state: ItemStabilityState;
	problemField?: string;
}

export interface MatrixEntityState {
	entry: StoredMatrixItemAnalysis;
	state: Exclude<ItemStabilityState, "never">;
	problemField?: string;
}

/** Classify every aligned run entity (`1 entity = 1 state`):
 *  - `present === 0` (when `runs > 0`) → `"never"`
 *  - `0 < present < runs` or any field disagreement → `"flaky"`
 *  - `present === runs` with all fields passing majority gates → `"stable"` */
export function classifyMatrixEntityStates(
	entries: ReadonlyArray<StoredMatrixItemAnalysis>,
	fieldsPresence?: StabilityReportPayload["fieldsPresence"],
): ClassifiedMatrixEntityState[] {
	const occurrenceKeys = buildEntryOccurrenceKeys(entries);
	const out: ClassifiedMatrixEntityState[] = [];
	for (const [index, entry] of entries.entries()) {
		if (!isOneOf(ISSUE_KINDS, entry.kind) || entry.kind !== "flaky") continue;
		const occurrenceKey = occurrenceKeys[index] ?? entry.id;
		const { present, runs } = effectiveEntryPresence(entry);
		if (runs > 0 && present === 0) {
			out.push({ entry, occurrenceKey, state: ITEM_STABILITY_STATES[2] });
			continue;
		}
		const issues = diagnoseFlakyEntryIssues(
			entry,
			occurrenceKey,
			fieldsPresence,
		);
		if (issues.length === 0 && present === runs) {
			out.push({ entry, occurrenceKey, state: ITEM_STABILITY_STATES[0] });
			continue;
		}
		const persisted = lookupEntryFieldsPresence(
			entry,
			occurrenceKey,
			fieldsPresence,
		);
		let chosenField = issues[0]?.problemField ?? entry.problemField;
		if (issues.length > 1 && persisted) {
			let weakestScore = Number.POSITIVE_INFINITY;
			for (const issue of issues) {
				const field = issue.problemField;
				if (!field) continue;
				const fieldPresence = persisted[field];
				const frac = fieldPresence
					? rebasedFieldPresenceFraction(entry, fieldPresence)
					: present / Math.max(1, runs);
				if (frac < weakestScore) {
					weakestScore = frac;
					chosenField = field;
				}
			}
		}
		out.push({
			entry,
			occurrenceKey,
			state: ITEM_STABILITY_STATES[1],
			...(chosenField !== undefined ? { problemField: chosenField } : {}),
		});
	}
	return out;
}

/** One `byItem` row per present aligned run entity (`1 entity = 1 state`). */
export function deriveMatrixEntityStates(
	entries: ReadonlyArray<StoredMatrixItemAnalysis>,
	fieldsPresence?: StabilityReportPayload["fieldsPresence"],
): MatrixEntityState[] {
	return classifyMatrixEntityStates(entries, fieldsPresence)
		.filter(
			(
				item,
			): item is ClassifiedMatrixEntityState & {
				state: Exclude<ItemStabilityState, "never">;
			} => isOneOf(ITEM_STABILITY_STATES, item.state) && item.state !== "never",
		)
		.map(({ entry, state, problemField }) => ({
			entry,
			state,
			...(problemField !== undefined ? { problemField } : {}),
		}));
}

/** Keep every flaky-facing aggregate on the `1 entity = 1 state` universe so
 *  `itemsTotal` equals the aligned entity universe count and `gap >= 0`. */
export function withCanonicalFlakyCounts(
	report: StabilityReport,
	entries: ReadonlyArray<StoredMatrixItemAnalysis>,
	fieldsPresence?: StabilityReportPayload["fieldsPresence"],
): StabilityReport {
	const classified = classifyMatrixEntityStates(entries, fieldsPresence);
	const stableCount = classified.filter(
		(item) => item.state === "stable",
	).length;
	const flaky = classified.filter((item) => item.state === "flaky");
	const neverCount = classified.filter((item) => item.state === "never").length;
	const passAtM = classified.length === 0 ? 1 : stableCount / classified.length;
	const passAt1 =
		classified.length === 0
			? 1
			: classified.reduce((sum, item) => {
					if (item.state === "never") return sum;
					if (item.state === "stable") return sum + 1;
					const { entry, occurrenceKey, problemField } = item;
					const persisted = lookupEntryFieldsPresence(
						entry,
						occurrenceKey,
						fieldsPresence,
					);
					const presence =
						problemField !== undefined ? persisted?.[problemField] : undefined;
					const { present, runs } = effectiveEntryPresence(entry);
					const rate = presence
						? rebasedFieldPresenceFraction(entry, presence)
						: runs > 0
							? present / runs
							: 0;
					return sum + Math.max(0, Math.min(1, rate));
				}, 0) / classified.length;
	return {
		...report,
		itemsTotal: classified.length,
		stableCount,
		flakyCount: flaky.length,
		neverCount,
		passAt1,
		passAtM,
		gap: passAt1 - passAtM,
		flaky: flaky.map(({ entry }) => ({
			id: entry.id,
			text: entry.text,
			present: entry.present,
			runs: entry.runs,
		})),
	};
}

export interface StoredStabilityReport {
	matrixId: string;
	probeId: string;
	fingerprint: string;
	computedAt: string;
	payload: StabilityReportPayload;
}

export type StabilityReportReadResult =
	| { state: Extract<StabilityReportState, "not_computed"> }
	| {
			state: Extract<StabilityReportState, "fresh" | "stale">;
			stored: StoredStabilityReport;
			currentFingerprint: string;
			/** Persisted fingerprint inputs of the stored report (undefined
			 * for pre-migration rows) and the current ones — concrete
			 * staleReasons diff material (P2). */
			storedInputs?: Record<string, unknown>;
			currentInputs: Record<string, unknown>;
	  };

/** Parse persisted fingerprint inputs; NULL/malformed → undefined (honest
 * fallback to evidence-based attribution, never a fabricated diff). */
export function parseFingerprintInputs(
	row: StoredReportRow,
): Record<string, unknown> | undefined {
	return parseFingerprintInputsJson(row.fingerprintInputsJson);
}

/** Parse persisted fingerprint inputs JSON; NULL/malformed → undefined. */
export function parseFingerprintInputsJson(
	json: string | undefined,
): Record<string, unknown> | undefined {
	if (!json) return undefined;
	try {
		const parsed = JSON.parse(json) as unknown;
		return parsed && typeof parsed === "object"
			? (parsed as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

type MatrixRun = Record<string, unknown> & {
	run_id: unknown;
	probe_id: unknown;
	probe_hash: unknown;
	status: unknown;
};

/** Numeric variant.rep of a raw runs row; null when absent/malformed. */
function repOfVariantJson(raw: unknown): number | null {
	if (raw === null || raw === undefined) return null;
	try {
		const variant = JSON.parse(String(raw)) as { rep?: unknown };
		const rep = Number(variant.rep);
		return Number.isInteger(rep) ? rep : null;
	} catch {
		return null;
	}
}

/** Canonical rep order (owner @101 parallel reps): reps may START out of rep
 *  order (async workflow prep inside the pool) and complete out of order —
 *  rep identity lives in variant.rep, not in started_at. Runs with a numeric
 *  rep sort by rep; rep-less runs keep their query (started_at) order after
 *  them. Sequential matrices (rep order == started_at order) are unchanged,
 *  so their payloads/fingerprints stay byte-identical. BOTH the full derive
 *  and the cheap fingerprint read must use this same order. */
function sortRunsByRep<T extends Record<string, unknown>>(runs: T[]): T[] {
	const repOf = (run: T): number | null => repOfVariantJson(run.variant_json);
	return [...runs].sort((a, b) => {
		const ra = repOf(a);
		const rb = repOf(b);
		if (ra === null && rb === null) return 0;
		if (ra === null) return 1;
		if (rb === null) return -1;
		return ra - rb;
	});
}

/** Minimal lineage shape shared by the matrix derive (raw journal rows) and
 *  the API mapper (parsed RunRecord) — ONE supersession rule for both. */
export interface LineageRun {
	runId: string;
	status: string;
	startedAt: string;
	rep: number | null;
	resumedFrom: string | null;
}

/** Supersession: a replay replaces the rep it resumed from — it is not an extra
 *  rep. A run is superseded when a later descendant along the resumed_from chain
 *  (same matrix and same variant.rep) reached terminal-success status "done". */
export function supersededByOf(
	runs: readonly LineageRun[],
): Map<string, string> {
	const children = new Map<string, LineageRun[]>();
	for (const run of runs) {
		if (run.resumedFrom !== null) {
			children.set(run.resumedFrom, [
				...(children.get(run.resumedFrom) ?? []),
				run,
			]);
		}
	}
	const startedMs = (run: LineageRun): number => Date.parse(run.startedAt);
	const out = new Map<string, string>();
	for (const run of runs) {
		let best: LineageRun | undefined;
		const seen = new Set<string>([run.runId]);
		const stack = [...(children.get(run.runId) ?? [])];
		while (stack.length > 0) {
			const next = stack.pop() as LineageRun;
			if (seen.has(next.runId)) continue;
			seen.add(next.runId);
			stack.push(...(children.get(next.runId) ?? []));
			if (
				next.status === "done" &&
				next.rep === run.rep &&
				startedMs(next) > startedMs(run) &&
				(!best || startedMs(next) > startedMs(best))
			) {
				best = next;
			}
		}
		if (best) out.set(run.runId, best.runId);
	}
	return out;
}

/** Raw runs rows (loadMatrixInput SELECT incl. resumed_from) → lineage. */
function matrixLineageOf(
	runs: ReadonlyArray<Record<string, unknown>>,
): LineageRun[] {
	return runs.map((run) => ({
		runId: String(run.run_id),
		status: String(run.status),
		startedAt: String(run.started_at ?? ""),
		rep: repOfVariantJson(run.variant_json),
		resumedFrom:
			run.resumed_from === null || run.resumed_from === undefined
				? null
				: String(run.resumed_from),
	}));
}

export interface GoldenState {
	items: StabilityItem[];
	binding?: { set?: string; file?: string };
	fingerprint: string;
}

export interface MatrixInput {
	runs: MatrixRun[];
	outcomes: RunOutcome[];
	probeId: string;
	definition: ProbeDefinition;
	spec?: StabilitySpec;
	embedder?: EmbedderInput;
	golden: GoldenState;
	fingerprint: string;
	/** The exact structured inputs the fingerprint hash was computed from —
	 * persisted with the report for concrete staleReasons attribution. */
	fingerprintInputs: Record<string, unknown>;
}

function resolveConfiguredEmbedder(
	spec: StabilitySpec | undefined,
	config: AqvenConfig | undefined,
): Embedder | undefined {
	return projectEmbedderOf(config, spec?.embedder);
}

export function projectEmbeddingThresholdOf(
	config: AqvenConfig | undefined,
): number | undefined {
	const value = config?.config?.embeddingThreshold;
	return typeof value === "number" ? value : undefined;
}

function modelOf(embedder: EmbedderInput | undefined): string | undefined {
	if (!embedder) return undefined;
	if (isEmbeddingAdapterLike(embedder)) {
		const model = embedder.getModelName();
		return model || `unlabelled:${embedderIdentityKey(embedder)}`;
	}
	if ("model" in embedder && embedder.model !== undefined) {
		return String(embedder.model);
	}
	return `unlabelled:${embedderIdentityKey(embedder)}`;
}

function embedderImplementationOf(
	embedder: EmbedderInput | undefined,
): string | undefined {
	if (!embedder) return undefined;
	return embedderIdentityKey(embedder);
}

function functionSource(value: unknown): unknown {
	return typeof value === "function" ? value.toString() : value;
}

function comparisonFingerprint(value: FieldComparison): unknown {
	const declaration = projectFieldComparisonDeclaration(value);
	return typeof declaration === "object" && declaration !== null
		? {
				...declaration,
				type: functionSource((declaration as { type?: unknown }).type),
			}
		: functionSource(declaration);
}

function specFingerprint(
	spec: StabilitySpec | undefined,
): Record<string, unknown> {
	if (!spec) return { itemizer: "default-envelope-v1" };
	return {
		items: spec.items.toString(),
		fields: Object.fromEntries(
			Object.entries(spec.fields ?? {}).map(([field, comparison]) => [
				field,
				comparisonFingerprint(comparison),
			]),
		),
		identity: functionSource(spec.identity),
		compare: Object.fromEntries(
			Object.entries(spec.compare ?? {}).map(([field, reference]) => [
				field,
				typeof reference === "object" ? { ...reference } : reference,
			]),
		),
		match: functionSource(spec.match),
		kernel: functionSource(spec.kernel),
		partition: spec.partition
			? "extract" in spec.partition
				? {
						custom: true,
						declaration: spec.partition.declaration,
						extract: functionSource(spec.partition.extract),
					}
				: {
						of: spec.partition.of,
						...(spec.partition.discriminatorField !== undefined
							? { discriminatorField: spec.partition.discriminatorField }
							: {}),
						clusterBy: Array.isArray(spec.partition.clusterBy)
							? [...spec.partition.clusterBy]
							: spec.partition.clusterBy,
					}
			: undefined,
		goldenAdapter: undefined,
	};
}

function fieldRuleText(
	comparison: FieldComparison,
	embeddingModel?: string,
): { description: string; rule: string } {
	const { type, threshold, features } = resolveFieldRule(comparison);
	if (typeof type === "function") {
		const name = type.name || "anonymous";
		return {
			description: `${name}(a: StabilityItem, b: StabilityItem) → number; match ≥ ${threshold}`,
			rule: `custom fn ${name} ≥ ${threshold}`,
		};
	}
	switch (type) {
		case "exact":
			return { description: "exact — equality (===)", rule: "exact" };
		case "normalized":
			return {
				description:
					"normalized — normalizeText: NFKC + lowercase; case and punctuation are ignored; match on equality",
				rule: "normalized",
			};
		case "set":
			return {
				description: `set — Jaccard ≥ ${threshold} (|A ∩ B| / |A ∪ B|)`,
				rule: `set Jaccard ≥ ${threshold}`,
			};
		case "embedding":
			return {
				description: `embedding — cosine ≥ ${threshold}; model ${embeddingModel ?? "not specified in aqven.config"}`,
				rule: `embedding ≥ ${threshold}`,
			};
		case "features": {
			const parts = (features ?? []).map((feature) => {
				const extractName = resolveFeatureExtractor(feature.extract).name;
				const label =
					extractName === feature.feature
						? feature.feature
						: `${feature.feature} (${extractName})`;
				const ruleText =
					typeof feature.type === "function"
						? `custom fn ≥ ${feature.threshold}`
						: feature.type === "exact" || feature.type === "normalized"
							? feature.type
							: feature.type === "embedding"
								? `embedding ≥ ${feature.threshold}`
								: `set Jaccard ≥ ${feature.threshold}`;
				return `${label} ${ruleText}`;
			});
			return {
				description: `features — AND-gate over extracted features (each must pass; score = min): ${parts.join("; ") || "no feature rules"}; embedding model ${embeddingModel ?? "not specified in aqven.config"}`,
				rule: `features AND (${parts.join(", ")})`,
			};
		}
	}
}

function storedScoreRule(
	type:
		| FieldComparisonKind
		| "features"
		| ((a: StabilityItem, b: StabilityItem) => number),
	threshold: number,
): string {
	// Persisted composite type without the source declaration: per-feature rules
	// live in display.fieldRules; keep a concise summary label here.
	if (type === "features") return "features AND (per-feature rules)";
	return fieldRuleText({ type, threshold }).rule;
}

function itemSetup(spec: StabilitySpec | undefined): {
	item: string;
	id: string;
} {
	if (!spec) {
		return {
			item: "result.batchResults[] → { itemKey }",
			id: "normalizeText(String(fields.itemKey))",
		};
	}
	return {
		item: "StabilitySpec.items(result) → bare fields objects",
		id:
			typeof spec.identity === "string"
				? `normalizeText(String(fields.${spec.identity}))`
				: typeof spec.identity === "function"
					? "normalizeText(identity(fields))"
					: "join of all fields (runtime default)",
	};
}

function defaultItemizer(result: unknown): Array<Record<string, unknown>> {
	const envelope = (
		result as { batchResults?: Array<{ itemKey: string }> } | null
	)?.batchResults;
	return Array.isArray(envelope)
		? envelope.map((item) => ({ itemKey: item.itemKey }))
		: [];
}

function parseJson(value: unknown): unknown {
	if (value === undefined || value === null) return undefined;
	try {
		return JSON.parse(String(value));
	} catch {
		return undefined;
	}
}

function usageCost(value: unknown): number {
	const usage = parseJson(value) as { raw?: { cost?: unknown } } | undefined;
	return typeof usage?.raw?.cost === "number" ? usage.raw.cost : 0;
}

export async function loadGoldenState(
	client: Client,
	definition: ProbeDefinition,
	spec: StabilitySpec | undefined,
): Promise<GoldenState> {
	const binding = definition.golden;
	if (!binding) return { items: [], fingerprint: "none" };
	if (binding.set) {
		const set = await client.execute({
			sql: `SELECT golden_id, name, version FROM golden_sets
			      WHERE name = ? AND status = 'approved'
			      ORDER BY version DESC LIMIT 1`,
			args: [binding.set],
		});
		const setRow = set.rows[0];
		if (!setRow) {
			return {
				items: [],
				binding: { set: binding.set },
				fingerprint: contentHash({ set: binding.set, approved: null }),
			};
		}
		const rows = await client.execute({
			sql: "SELECT item_key, payload_json FROM golden_items WHERE golden_id = ? ORDER BY item_key",
			args: [setRow.golden_id],
		});
		const items = await loadGoldenItems(
			binding,
			async () => rows.rows as never,
			spec,
		);
		return {
			items,
			binding: { set: binding.set },
			fingerprint: contentHash({
				set: binding.set,
				goldenId: String(setRow.golden_id),
				version: Number(setRow.version),
				items: rows.rows.map((row) => [row.item_key, row.payload_json]),
			}),
		};
	}
	if (binding.file) {
		const source = await readFile(binding.file, "utf8");
		const items = await loadGoldenItems(binding, undefined, spec);
		return {
			items,
			binding: { file: binding.file },
			fingerprint: contentHash({ file: binding.file, source }),
		};
	}
	return { items: [], binding: {}, fingerprint: "empty-binding" };
}

/* ---------- write-time invariants for cheap freshness reads (owner @669/@676) ----------
 * The result artifact of a finished run is immutable; its contentHash is
 * persisted at write time (journal.addArtifact) and backfilled once at
 * startup (db migration). Freshness reads reuse the persisted hash instead of
 * re-reading + re-hashing the ~315KB blob per request. The value is
 * byte-identical to contentHash(String(json)) the full derive computes. */

const NULL_RESULT_HASH = contentHash(null);
const resultHashColumnCache = new WeakMap<Client, boolean>();

async function hasResultHashColumn(client: Client): Promise<boolean> {
	let has = resultHashColumnCache.get(client);
	if (has === undefined) {
		const info = await client.execute("PRAGMA table_info(artifacts)");
		has = info.rows.some((row) => row.name === "result_hash");
		resultHashColumnCache.set(client, has);
	}
	return has;
}

/** runId → contentHash of its result artifact, or null when the run has no
 * result artifact. Reads the persisted result_hash; only NULL/legacy rows
 * fall back to reading the blob (pre-migration read-only DBs). */
export async function loadResultHashes(
	client: Client,
	runIds: string[],
): Promise<Map<string, string | null>> {
	const out = new Map<string, string | null>();
	for (const id of runIds) out.set(id, null);
	if (runIds.length === 0) return out;
	const placeholders = runIds.map(() => "?").join(",");
	if (await hasResultHashColumn(client)) {
		const rows = await client.execute({
			sql: `SELECT run_id, result_hash FROM artifacts
			      WHERE name = 'result' AND run_id IN (${placeholders})`,
			args: runIds,
		});
		const needBlob: string[] = [];
		for (const row of rows.rows) {
			const id = String(row.run_id);
			if (row.result_hash === null || row.result_hash === undefined) {
				needBlob.push(id);
			} else {
				out.set(id, String(row.result_hash));
			}
		}
		if (needBlob.length > 0) {
			const ph = needBlob.map(() => "?").join(",");
			const blobRows = await client.execute({
				sql: `SELECT run_id, json FROM artifacts
				      WHERE name = 'result' AND run_id IN (${ph})`,
				args: needBlob,
			});
			for (const row of blobRows.rows) {
				out.set(String(row.run_id), contentHash(String(row.json)));
			}
		}
		return out;
	}
	const rows = await client.execute({
		sql: `SELECT run_id, json FROM artifacts
		      WHERE name = 'result' AND run_id IN (${placeholders})`,
		args: runIds,
	});
	for (const row of rows.rows) {
		out.set(String(row.run_id), contentHash(String(row.json)));
	}
	return out;
}

/** Write-path guard (lifecycle hooks): persist result_hash for any result
 * artifact still missing it (legacy/raw-SQL writers). Idempotent. */
export async function ensureResultHashes(
	client: Client,
	runIds: string[],
): Promise<void> {
	if (runIds.length === 0 || !(await hasResultHashColumn(client))) return;
	const placeholders = runIds.map(() => "?").join(",");
	const rows = await client.execute({
		sql: `SELECT run_id, json FROM artifacts
		      WHERE name = 'result' AND result_hash IS NULL AND run_id IN (${placeholders})`,
		args: runIds,
	});
	for (const row of rows.rows) {
		await client.execute({
			sql: "UPDATE artifacts SET result_hash = ? WHERE run_id = ? AND name = 'result'",
			args: [contentHash(String(row.json)), row.run_id],
		});
	}
}

/** Shared matrix fingerprint inputs — the ONE formula used by both the full
 * derive (loadMatrixInput) and the cheap read (loadMatrixFingerprint), so the
 * fingerprint is byte-identical regardless of which path computed it. */
function matrixFingerprintInputs(input: {
	definition: ProbeDefinition;
	probeHash: unknown;
	spec?: StabilitySpec;
	embedder?: EmbedderInput;
	config?: AqvenConfig;
	golden: GoldenState;
	runs: Array<{
		run_id: unknown;
		probe_hash: unknown;
		model_requested?: unknown;
		status: unknown;
	}>;
	resultHashByRun: Map<string, string | null>;
}): Record<string, unknown> {
	return {
		...stabilityFingerprintBase({
			definition: input.definition,
			probeHash: input.probeHash,
			spec: input.spec,
			embedder: input.embedder,
			config: input.config,
			golden: input.golden,
		}),
		runs: input.runs.map((run) => ({
			runId: String(run.run_id),
			probeHash: String(run.probe_hash),
			model: run.model_requested,
			status: run.status,
			resultHash:
				input.resultHashByRun.get(String(run.run_id)) ?? NULL_RESULT_HASH,
		})),
	};
}

/** Cheap matrix fingerprint: runs rows + persisted result hashes + golden.
 * No result blobs, no attempts/retries reads, no embedder call. `golden` may
 * be a preloaded process invariant (API read path); omitted → fresh load. */
async function loadMatrixFingerprint(
	matrixId: string,
	ctx: LifecycleContext,
	golden?: GoldenState,
): Promise<{
	probeId: string;
	definition: ProbeDefinition;
	fingerprint: string;
	fingerprintInputs: Record<string, unknown>;
}> {
	const runs = sortRunsByRep(
		(
			await ctx.client.execute({
				sql: `SELECT run_id, probe_id, probe_hash, status, model_requested,
				             variant_json
				      FROM runs WHERE matrix_id = ? ORDER BY started_at`,
				args: [matrixId],
			})
		).rows as unknown as MatrixRun[],
	);
	if (runs.length === 0) {
		throw new RuntimeStateError(
			`Matrix "${matrixId}" has no runs; cannot compute stability`,
		);
	}
	const probeId = String(runs[0]?.probe_id ?? "");
	const definition = ctx.probes?.get(probeId)?.definition ?? {
		id: probeId,
		version: "unknown",
	};
	const spec = definition.stability;
	const embedder = resolveConfiguredEmbedder(spec, ctx.config);
	const goldenState =
		golden ?? (await loadGoldenState(ctx.client, definition, spec));
	const resultHashByRun = await loadResultHashes(
		ctx.client,
		runs.map((run) => String(run.run_id)),
	);
	const fingerprintInputs = matrixFingerprintInputs({
		definition,
		probeHash: runs[0]?.probe_hash,
		spec,
		embedder,
		config: ctx.config,
		golden: goldenState,
		runs,
		resultHashByRun,
	});
	return {
		probeId,
		definition,
		fingerprint: contentHash(fingerprintInputs),
		fingerprintInputs,
	};
}

/** Shared fingerprint formula for every derived report kind (owner 2026-11-24:
 * one formula; the kind adds only its own scope payload — matrix runs or the
 * single run). */
export function stabilityFingerprintBase(input: {
	definition: ProbeDefinition;
	probeHash: unknown;
	spec?: StabilitySpec;
	embedder?: EmbedderInput;
	config?: AqvenConfig;
	golden: GoldenState;
}): Record<string, unknown> {
	return {
		// v2 pins the shared pairwise mechanics. This is deliberately a report
		// freshness input only: never an embedder/cache key or report DTO field.
		fingerprintVersion: 2,
		matchingImplementationHash,
		probe: input.definition.sourceHash ?? input.probeHash,
		stability: {
			...specFingerprint(input.spec),
			goldenAdapter: functionSource(
				input.definition.golden?.stabilityItemAdapter ??
					(input.definition.golden as { adapt?: unknown } | undefined)?.adapt,
			),
		},
		embeddingModel: modelOf(input.embedder),
		embeddingImplementation: embedderImplementationOf(input.embedder),
		embeddingThreshold: projectEmbeddingThresholdOf(input.config),
		golden: input.golden.fingerprint,
	};
}

/** Concrete staleReasons from persisted fingerprint inputs (P2, §4.2):
 * diff the stored inputs against the current ones, naming every changed
 * input. Pure — no DB, no embedder. Returns [] when the inputs are equal;
 * callers fall back to evidence-based attribution when inputs are absent
 * (pre-migration rows). */
export function diffFingerprintInputs(
	stored: Record<string, unknown>,
	current: Record<string, unknown>,
): string[] {
	const same = (a: unknown, b: unknown): boolean =>
		stableStringify(a ?? null) === stableStringify(b ?? null);
	const short = (value: unknown): string =>
		typeof value === "string" ? value.slice(0, 8) : String(value ?? "none");
	const reasons: string[] = [];
	if (!same(stored.fingerprintVersion, current.fingerprintVersion)) {
		reasons.push("fingerprint formula version changed");
	}
	if (
		!same(stored.matchingImplementationHash, current.matchingImplementationHash)
	) {
		reasons.push("matching implementation changed after computation");
	}
	if (!same(stored.probe, current.probe)) {
		reasons.push(
			`probe source changed after computation (sourceHash ${short(stored.probe)} → ${short(current.probe)})`,
		);
	}
	const storedStability = (stored.stability ?? {}) as Record<string, unknown>;
	const currentStability = (current.stability ?? {}) as Record<string, unknown>;
	const stabilityKeys = new Set([
		...Object.keys(storedStability),
		...Object.keys(currentStability),
	]);
	const changedStability = [...stabilityKeys].filter(
		(key) => !same(storedStability[key], currentStability[key]),
	);
	if (changedStability.length > 0) {
		reasons.push(
			`stability spec changed after computation (${changedStability.sort().join(", ")})`,
		);
	}
	if (!same(stored.embeddingModel, current.embeddingModel)) {
		reasons.push(
			`embedding model changed (${String(stored.embeddingModel ?? "none")} → ${String(current.embeddingModel ?? "none")})`,
		);
	}
	if (!same(stored.embeddingImplementation, current.embeddingImplementation)) {
		reasons.push("embedder implementation changed after computation");
	}
	if (!same(stored.embeddingThreshold, current.embeddingThreshold)) {
		reasons.push(
			`embedding threshold changed (${String(stored.embeddingThreshold ?? "default")} → ${String(current.embeddingThreshold ?? "default")})`,
		);
	}
	if (!same(stored.golden, current.golden)) {
		reasons.push(
			"golden reference changed after computation (file/set content hash differs)",
		);
	}
	// Scope payload: matrix run-set or the single run.
	const storedRuns = stored.runs as Array<Record<string, unknown>> | undefined;
	const currentRuns = current.runs as
		| Array<Record<string, unknown>>
		| undefined;
	if (storedRuns || currentRuns) {
		const byId = (runs: Array<Record<string, unknown>> | undefined) =>
			new Map((runs ?? []).map((run) => [String(run.runId), run]));
		const storedById = byId(storedRuns);
		const currentById = byId(currentRuns);
		const added = [...currentById.keys()].filter((id) => !storedById.has(id));
		const removed = [...storedById.keys()].filter((id) => !currentById.has(id));
		if (added.length > 0 || removed.length > 0) {
			reasons.push(
				`run set changed after computation (${added.length} added, ${removed.length} removed)`,
			);
		}
		const changed: string[] = [];
		for (const [id, run] of currentById) {
			const before = storedById.get(id);
			if (!before) continue;
			const keys = ["status", "resultHash", "model", "probeHash"].filter(
				(key) => !same(before[key], run[key]),
			);
			if (keys.length > 0)
				changed.push(`${id.slice(0, 8)} (${keys.join(", ")})`);
		}
		if (changed.length > 0) {
			reasons.push(`runs changed after computation: ${changed.join("; ")}`);
		}
	}
	const storedRun = stored.run as Record<string, unknown> | undefined;
	const currentRun = current.run as Record<string, unknown> | undefined;
	if (storedRun || currentRun) {
		const keys = ["status", "resultHash", "model", "probeHash"].filter(
			(key) => !same(storedRun?.[key], currentRun?.[key]),
		);
		if (keys.length > 0) {
			reasons.push(`run changed after computation (${keys.sort().join(", ")})`);
		}
	}
	return reasons;
}

/** Loads cheap DB/file inputs only. No matcher preparation and no embedder call. */
async function loadMatrixInput(
	matrixId: string,
	ctx: LifecycleContext,
): Promise<MatrixInput> {
	const runs = sortRunsByRep(
		(
			await ctx.client.execute({
				sql: `SELECT run_id, probe_id, probe_hash, status, dataset_ref,
				             model_requested, started_at, finished_at, variant_json,
				             resumed_from
				      FROM runs WHERE matrix_id = ? ORDER BY started_at`,
				args: [matrixId],
			})
		).rows as unknown as MatrixRun[],
	);
	if (runs.length === 0) {
		throw new RuntimeStateError(
			`Matrix "${matrixId}" has no runs; cannot compute stability`,
		);
	}
	const runIds = runs.map((run) => String(run.run_id));
	const placeholders = runIds.map(() => "?").join(",");
	const [artifacts, attempts, retries] = await Promise.all([
		ctx.client.execute({
			sql: `SELECT run_id, json FROM artifacts
			      WHERE name = 'result' AND run_id IN (${placeholders})`,
			args: runIds,
		}),
		ctx.client.execute({
			sql: `SELECT run_id, usage_json, finish_reason, status FROM attempts
			      WHERE run_id IN (${placeholders})`,
			args: runIds,
		}),
		ctx.client.execute({
			sql: `SELECT run_id, COUNT(*) AS n FROM run_events
			      WHERE type = 'llm_retry' AND run_id IN (${placeholders})
			      GROUP BY run_id`,
			args: runIds,
		}),
	]);
	const resultByRun = new Map(
		artifacts.rows.map((row) => [String(row.run_id), String(row.json)]),
	);
	const attemptsByRun = new Map<string, Array<Record<string, unknown>>>();
	for (const row of attempts.rows) {
		const runId = String(row.run_id);
		attemptsByRun.set(runId, [...(attemptsByRun.get(runId) ?? []), row]);
	}
	const retriesByRun = new Map(
		retries.rows.map((row) => [String(row.run_id), Number(row.n)]),
	);
	const outcomes = runs.map((run): RunOutcome => {
		const runId = String(run.run_id);
		const runAttempts = attemptsByRun.get(runId) ?? [];
		return {
			runId,
			status: String(run.status),
			result: parseJson(resultByRun.get(runId)),
			cost: runAttempts.reduce(
				(sum, row) => sum + usageCost(row.usage_json),
				0,
			),
			durationMs:
				run.finished_at && run.started_at
					? new Date(String(run.finished_at)).getTime() -
						new Date(String(run.started_at)).getTime()
					: undefined,
			retries: retriesByRun.get(runId) ?? 0,
			errorAttempts: runAttempts.filter((row) => row.status === "error").length,
			runawayAttempts: runAttempts.filter(
				(row) => row.finish_reason === "length",
			).length,
		};
	});
	const probeId = String(runs[0]?.probe_id ?? "");
	const definition = ctx.probes?.get(probeId)?.definition ?? {
		id: probeId,
		version: "unknown",
	};
	const spec = definition.stability;
	const embedder = resolveConfiguredEmbedder(spec, ctx.config);
	const golden = await loadGoldenState(ctx.client, definition, spec);
	const resultHashByRun = new Map<string, string | null>(
		runs.map((run) => {
			const raw = resultByRun.get(String(run.run_id));
			return [String(run.run_id), raw === undefined ? null : contentHash(raw)];
		}),
	);
	const fingerprintInputs = matrixFingerprintInputs({
		definition,
		probeHash: runs[0]?.probe_hash,
		spec,
		embedder,
		config: ctx.config,
		golden,
		runs,
		resultHashByRun,
	});
	const fingerprint = contentHash(fingerprintInputs);
	return {
		runs,
		outcomes,
		probeId,
		definition,
		spec,
		embedder,
		golden,
		fingerprint,
		fingerprintInputs,
	};
}

function parseReportRow(row: Record<string, unknown>): StoredReportRow {
	return {
		scopeId: String(row.scope_id),
		reportKind: String(row.report_kind) as ReportKind,
		probeId: String(row.probe_id),
		fingerprint: String(row.fingerprint),
		computedAt: String(row.computed_at),
		reportJson: String(row.report_json),
		...(row.fingerprint_inputs_json === undefined ||
		row.fingerprint_inputs_json === null
			? {}
			: { fingerprintInputsJson: String(row.fingerprint_inputs_json) }),
	};
}

export async function readStoredReportRow(
	client: Client,
	scope: ReportScope,
): Promise<StoredReportRow | undefined> {
	// SELECT * — read-only connections (API) never migrate: on a
	// pre-migration DB fingerprint_inputs_json simply does not exist and
	// parseReportRow honestly yields undefined inputs (evidence fallback).
	const result = await client.execute({
		sql: "SELECT * FROM stability_reports WHERE scope_id = ? AND report_kind = ?",
		args: [scope.id, scope.kind],
	});
	const row = result.rows[0];
	return row ? parseReportRow(row) : undefined;
}

/** Atomically replace the one current report for a scope (INSERT ON CONFLICT
 * overwrite — the single overwrite path for every report kind). */
export async function upsertStoredReportRow(
	client: Client,
	scope: ReportScope,
	entry: {
		probeId: string;
		fingerprint: string;
		reportJson: string;
		/** Structured fingerprint inputs — persisted for staleReasons diffs
		 * (P2). Omitted only by legacy callers; new writes always pass them. */
		fingerprintInputs?: Record<string, unknown>;
	},
): Promise<StoredReportRow> {
	await client.execute({
		sql: `INSERT INTO stability_reports
		      (scope_id, report_kind, probe_id, fingerprint, report_json, fingerprint_inputs_json)
		      VALUES (?, ?, ?, ?, ?, ?)
		      ON CONFLICT(scope_id) DO UPDATE SET
		        report_kind = excluded.report_kind,
		        probe_id = excluded.probe_id,
		        fingerprint = excluded.fingerprint,
		        report_json = excluded.report_json,
		        fingerprint_inputs_json = excluded.fingerprint_inputs_json,
		        computed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
		args: [
			scope.id,
			scope.kind,
			entry.probeId,
			entry.fingerprint,
			entry.reportJson,
			entry.fingerprintInputs === undefined
				? null
				: stableStringify(entry.fingerprintInputs),
		],
	});
	const stored = await readStoredReportRow(client, scope);
	if (!stored) {
		throw new RuntimeStateError(
			`Failed to persist ${scope.kind} report for ${scope.id}`,
		);
	}
	return stored;
}

function parseStoredReport(row: StoredReportRow): StoredStabilityReport {
	return {
		matrixId: row.scopeId,
		probeId: row.probeId,
		fingerprint: row.fingerprint,
		computedAt: row.computedAt,
		payload: JSON.parse(row.reportJson) as StabilityReportPayload,
	};
}

export async function readStabilityReport(
	matrixId: string,
	ctx: LifecycleContext,
): Promise<StabilityReportReadResult> {
	const scope: ReportScope = { kind: REPORT_KIND_MATRIX, id: matrixId };
	const row = await readStoredReportRow(ctx.client, scope);
	if (!row) return { state: "not_computed" };
	const stored = parseStoredReport(row);
	const current = await loadMatrixFingerprint(matrixId, ctx);
	const storedInputs = parseFingerprintInputs(row);
	return {
		state: stored.fingerprint === current.fingerprint ? "fresh" : "stale",
		stored,
		currentFingerprint: current.fingerprint,
		...(storedInputs ? { storedInputs } : {}),
		currentInputs: current.fingerprintInputs,
	};
}

/** Freshness-only matrix read (owner @669/@676 perf): state + fingerprint
 * inputs + the stored embeddingModel label, WITHOUT transferring or parsing
 * the ~1MB report payload and WITHOUT reading result blobs. The overview
 * freshness strip needs exactly this; the matrix page uses readStabilityReport. */
export type StabilityReportMeta =
	| { state: Extract<StabilityReportState, "not_computed"> }
	| {
			state: Extract<StabilityReportState, "fresh" | "stale">;
			computedAt: string;
			currentFingerprint: string;
			storedInputs?: Record<string, unknown>;
			currentInputs: Record<string, unknown>;
			embeddingModel: string | null;
	  };

interface StoredReportMetaRow {
	fingerprint: string;
	computedAt: string;
	fingerprintInputsJson?: string;
	embeddingModel: string | null;
}

/** Freshness-only stored row: fingerprint + inputs + the embeddingModel label
 * extracted in SQL, WITHOUT transferring/parsing the full report payload.
 * `embeddingModelPath` locates the label in the kind-specific payload
 * (matrix: display.embeddingModel; run_golden: embeddingModel). */
export async function readStoredReportMetaRow(
	client: Client,
	scope: ReportScope,
	embeddingModelPath: string[],
): Promise<StoredReportMetaRow | undefined> {
	const jsonPath = `$.${embeddingModelPath.join(".")}`;
	try {
		const result = await client.execute({
			sql: `SELECT fingerprint, computed_at, fingerprint_inputs_json,
			             json_extract(report_json, '${jsonPath}') AS embedding_model
			      FROM stability_reports WHERE scope_id = ? AND report_kind = ?`,
			args: [scope.id, scope.kind],
		});
		const row = result.rows[0];
		if (!row) return undefined;
		return {
			fingerprint: String(row.fingerprint),
			computedAt: String(row.computed_at),
			...(row.fingerprint_inputs_json === null ||
			row.fingerprint_inputs_json === undefined
				? {}
				: { fingerprintInputsJson: String(row.fingerprint_inputs_json) }),
			embeddingModel:
				row.embedding_model === null || row.embedding_model === undefined
					? null
					: String(row.embedding_model),
		};
	} catch {
		// Pre-migration read-only DB (no fingerprint_inputs_json column):
		// honest fallback to the full row, parsing only the display label.
		const full = await readStoredReportRow(client, scope);
		if (!full) return undefined;
		let embeddingModel: string | null = null;
		try {
			let node: unknown = JSON.parse(full.reportJson);
			for (const key of embeddingModelPath) {
				node = (node as Record<string, unknown> | null)?.[key];
			}
			embeddingModel = typeof node === "string" ? node : null;
		} catch {
			/* malformed payload — no label, never a fabricated one */
		}
		return {
			fingerprint: full.fingerprint,
			computedAt: full.computedAt,
			...(full.fingerprintInputsJson
				? { fingerprintInputsJson: full.fingerprintInputsJson }
				: {}),
			embeddingModel,
		};
	}
}

export async function readStabilityReportMeta(
	matrixId: string,
	ctx: LifecycleContext,
	golden?: GoldenState,
): Promise<StabilityReportMeta> {
	const scope: ReportScope = { kind: REPORT_KIND_MATRIX, id: matrixId };
	const row = await readStoredReportMetaRow(ctx.client, scope, [
		"display",
		"embeddingModel",
	]);
	if (!row) return { state: "not_computed" };
	const current = await loadMatrixFingerprint(matrixId, ctx, golden);
	const storedInputs = parseFingerprintInputsJson(row.fingerprintInputsJson);
	return {
		state: row.fingerprint === current.fingerprint ? "fresh" : "stale",
		computedAt: row.computedAt,
		currentFingerprint: current.fingerprint,
		...(storedInputs ? { storedInputs } : {}),
		currentInputs: current.fingerprintInputs,
		embeddingModel: row.embeddingModel,
	};
}

/** Planned repeat count of a matrix (owner @52, battle 2026-11-25). Sources
 *  in priority order:
 *  1. persisted launch events — ui_stability_launch (UI/API audit, carries
 *     n + matrixId) or stability_launch (CLI plan event); latest wins;
 *  2. the launch registry (.aqven/ui-processes.json stabilize entry action.n
 *     linked to this matrixId) — backfill for launches whose audit event
 *     never landed;
 *  3. runs.length — honest fallback for old matrices with no persisted plan.
 *  Never invents a number: an unpersisted plan reads as the observed count. */
export async function resolveRepeatsPlanned(
	client: Client,
	matrixId: string,
	runCount: number,
	cwd: string = process.cwd(),
): Promise<number> {
	const events = await client.execute({
		sql: `SELECT payload_json FROM run_events
		      WHERE type IN ('ui_stability_launch', 'stability_launch')
		        AND json_extract(payload_json, '$.matrixId') = ?
		      ORDER BY event_id DESC LIMIT 1`,
		args: [matrixId],
	});
	if (events.rows[0]) {
		try {
			const payload = JSON.parse(String(events.rows[0].payload_json)) as {
				n?: unknown;
			};
			const n = Number(payload.n);
			if (Number.isInteger(n) && n >= 1) return n;
		} catch {
			/* malformed payload — fall through to the registry */
		}
	}
	try {
		const registry = JSON.parse(
			readFileSync(path.join(cwd, ".aqven", "ui-processes.json"), "utf8"),
		) as {
			entries?: Array<{
				launchedAt?: string;
				matrixId?: string;
				action?: { type?: string; n?: unknown };
			}>;
		};
		const entry = (registry.entries ?? [])
			.filter(
				(candidate) =>
					candidate.action?.type === "stabilize" &&
					candidate.matrixId === matrixId,
			)
			.sort((a, b) =>
				String(b.launchedAt ?? "").localeCompare(String(a.launchedAt ?? "")),
			)[0];
		const n = Number(entry?.action?.n);
		if (Number.isInteger(n) && n >= 1) return n;
	} catch {
		/* no registry (CLI-only project) — fallback below */
	}
	return runCount;
}

/** Parallel-reps load profile of a matrix (owner @101): read from the same
 *  persisted launch events as resolveRepeatsPlanned (stability_launch /
 *  ui_stability_launch, latest wins). Absent/malformed → 1 (sequential) —
 *  old matrices and K=1 launches never carry the field. Never invents a K. */
export async function resolveParallelReps(
	client: Client,
	matrixId: string,
): Promise<number> {
	const events = await client.execute({
		sql: `SELECT payload_json FROM run_events
		      WHERE type IN ('ui_stability_launch', 'stability_launch')
		        AND json_extract(payload_json, '$.matrixId') = ?
		      ORDER BY event_id DESC LIMIT 1`,
		args: [matrixId],
	});
	if (events.rows[0]) {
		try {
			const payload = JSON.parse(String(events.rows[0].payload_json)) as {
				parallelReps?: unknown;
			};
			const k = Number(payload.parallelReps);
			if (Number.isInteger(k) && k >= 1 && k <= 10) return k;
		} catch {
			/* malformed payload — honest sequential default */
		}
	}
	return 1;
}

interface StoredRunGoldenLookup {
	rows: Array<{ goldenId: string; cell?: StoredRunGoldenCell }>;
	byId: Map<string, StoredRunGoldenCell>;
}

/** Per-rep golden gate cells joined from the PERSISTED run_golden reports:
 *  indexed by `goldenIndex` (preserving duplicate `goldenId`s in reference order)
 *  with a `byId` fallback for partial/legacy stored reports. */
async function loadRunGoldenGates(
	client: Client,
	runIds: string[],
): Promise<Map<string, StoredRunGoldenLookup>> {
	const out = new Map<string, StoredRunGoldenLookup>();
	if (runIds.length === 0) return out;
	const placeholders = runIds.map(() => "?").join(",");
	const rows = await client.execute({
		sql: `SELECT scope_id, report_json FROM stability_reports
		      WHERE report_kind = 'run_golden' AND scope_id IN (${placeholders})`,
		args: runIds,
	});
	for (const row of rows.rows) {
		let dto: RunGoldenComparisonDto;
		try {
			dto = JSON.parse(String(row.report_json)) as RunGoldenComparisonDto;
		} catch {
			continue;
		}
		const byIndex: Array<{ goldenId: string; cell?: StoredRunGoldenCell }> = [];
		const byId = new Map<string, StoredRunGoldenCell>();
		for (const goldenRow of dto.rows ?? []) {
			if (
				!Array.isArray(goldenRow.fieldScores) ||
				goldenRow.fieldScores.length === 0
			) {
				byIndex.push({ goldenId: goldenRow.goldenId });
				continue;
			}
			const candidate =
				goldenRow.candidateText != null
					? {
							value: goldenRow.candidateText,
							fields: Object.fromEntries(
								Object.entries(goldenRow.candidateFields ?? {}).map(
									([field, value]) => [field, serializeComparedValue(value)],
								),
							),
						}
					: undefined;
			const cell: StoredRunGoldenCell = {
				gates: Object.fromEntries(
					goldenRow.fieldScores.map((entry) => [
						entry.field,
						{
							score: entry.notApplicable ? null : entry.score,
							passed: entry.passed,
						},
					]),
				),
				...(candidate ? { candidate } : {}),
			};
			byIndex.push({ goldenId: goldenRow.goldenId, cell });
			if (!byId.has(goldenRow.goldenId)) {
				byId.set(goldenRow.goldenId, cell);
			}
		}
		out.set(String(row.scope_id), { rows: byIndex, byId });
	}
	return out;
}

/** Between-runs presence fraction per entry × field: the share of reps whose
 *  field value passes the field gate against the row's majority value.
 *  Uses `readDerivedFieldValue` (`RuntimeRule.select` + `stableStringify`) and
 *  disambiguates colliding same-kind `entry.id`s with `entry.id#occurrence`
 *  so duplicate display identities never overwrite each other. */
export function computeFieldsPresence(
	entries: ReadonlyArray<StoredMatrixItemAnalysis>,
	derived: DerivedComparison,
): Record<
	string,
	Record<string, { fraction: number; majority: string | null }>
> {
	const out: Record<
		string,
		Record<string, { fraction: number; majority: string | null }>
	> = {};
	const occurrenceKeys = buildEntryOccurrenceKeys(entries);
	const flakyIds = new Set(
		entries.filter((e) => e.kind === "flaky").map((e) => e.id),
	);
	for (const [entryIndex, entry] of entries.entries()) {
		const occurrenceKey = occurrenceKeys[entryIndex] ?? entry.id;
		const items = entry.cells.map((cell) =>
			cell.state === "present" && cell.item ? cell.item : null,
		);
		const total = items.length;
		const perField: Record<
			string,
			{ fraction: number; majority: string | null }
		> = {};
		for (const fieldEntry of derived.fields) {
			const { field } = fieldEntry;
			const values = items.map((item) =>
				readDerivedFieldValue(fieldEntry, item),
			);
			const counts = new Map<string, number>();
			for (const value of values)
				if (value != null) counts.set(value, (counts.get(value) ?? 0) + 1);
			let majority: string | null = null;
			let best = 0;
			for (const [value, count] of counts)
				if (count > best) {
					best = count;
					majority = value;
				}
			const majorityItem =
				majority == null
					? null
					: (items.find(
							(item) =>
								item != null &&
								readDerivedFieldValue(fieldEntry, item) === majority,
						) ?? null);
			let present = 0;
			for (const item of items) {
				if (item == null || majorityItem == null) continue;
				const score = derived
					.fieldScores(item, majorityItem)
					.find((e) => e.field === field);
				if (score && fieldScoreEntryPasses(score)) present += 1;
			}
			perField[field] = {
				fraction: total > 0 ? present / total : 0,
				majority,
			};
		}
		if (entry.kind === "blind" && flakyIds.has(entry.id)) {
			if (occurrenceKey !== entry.id) {
				out[occurrenceKey] = perField;
			}
			continue;
		}
		out[occurrenceKey] = perField;
	}
	return out;
}

/** Vs-golden axis per field (owner @263; R81/R84): gate pass rate + mean
 *  gate score across reps, from persisted per-cell run_golden gates. Universe
 *  = partition.of for measured fields; kind spans every kind; no partition =
 *  every reference item. No gate data → null (honest n/a, NEVER a fake 0). */
export function fieldGoldenAxes(
	entries: ReadonlyArray<StoredMatrixItemAnalysis>,
	fields: readonly string[],
	spec?: StabilitySpec,
): Map<
	string,
	{ goldenPassRate: number | null; goldenMeanScore: number | null }
> {
	const universe = entries.filter((entry) => entry.kind === "blind");
	const out = new Map<
		string,
		{ goldenPassRate: number | null; goldenMeanScore: number | null }
	>();
	for (const field of fields) {
		const fieldUniverse = universe.filter((entry) =>
			fieldInCompareUniverse(spec, field, entry.target.fields),
		);
		let passed = 0;
		let total = 0;
		let scoreSum = 0;
		let scoreCount = 0;
		for (const entry of fieldUniverse) {
			for (const cell of entry.cells) {
				const gate = cell.golden?.[field];
				if (!gate || gate.notApplicable === true) {
					continue;
				}
				total += 1;
				if (gate.passed) passed += 1;
				if (gate.score != null) {
					scoreSum += gate.score;
					scoreCount += 1;
				}
			}
		}
		out.set(field, {
			goldenPassRate: total > 0 ? passed / total : null,
			goldenMeanScore: scoreCount > 0 ? scoreSum / scoreCount : null,
		});
	}
	return out;
}

export interface ReportPayloadObserver {
	/** Wrap the already prepared comparison for offline characterization. */
	wrapDerived?: (derived: DerivedComparison) => DerivedComparison;
	/** Marks production stages without changing the persisted payload shape. */
	stage?: (
		stage:
			| "matrix"
			| "golden"
			| "item-analysis-alignment"
			| "item-analysis"
			| "fields-presence"
			| "canonical-counts"
			| "golden-axes"
			| "between-values",
	) => void;
}

/** Build a matrix payload without persistence. Optional observation is intended
 * for frozen offline parity; production recompute supplies no observer. */
export async function buildReportPayload(
	input: MatrixInput,
	ctx: LifecycleContext,
	observer: ReportPayloadObserver = {},
): Promise<StabilityReportPayload> {
	const { spec, golden } = input;
	const embedder = projectEmbedderOf(undefined, input.embedder);
	// Supersession (owner @245): a replay REPLACES its rep — the superseded
	// run is excluded from EVERY aggregate below (metrics, infra, cells,
	// clusters, partition), never from the journal/Runs rows. The fingerprint
	// still covers ALL runs (formula unchanged → replay-free matrices stay
	// byte-identical, and a new replay still stales the stored report).
	const superseded = supersededByOf(matrixLineageOf(input.runs));
	const runs = input.runs.filter((run) => !superseded.has(String(run.run_id)));
	const outcomes = input.outcomes.filter(
		(outcome) => !superseded.has(outcome.runId),
	);
	const rawItemizer = spec?.items ?? defaultItemizer;
	const itemizer = (result: unknown): StabilityItem[] =>
		rawItemizer(result).map((fields) => toStabilityItem(fields, spec));
	const itemsByRun: Record<string, StabilityItem[]> = {};
	for (const outcome of outcomes) {
		if (outcome.result !== undefined) {
			itemsByRun[outcome.runId] = itemizer(outcome.result);
		}
	}
	const allItems = [...Object.values(itemsByRun).flat(), ...golden.items];
	const compareRules = spec ? resolveCompareRules(spec) : undefined;
	// Write-through vector cache (owner WRITE-perf): the first computation
	// persists the embeddings it paid for; recompute reuses them — no
	// embedder call, deterministic report.
	const cache = embedder
		? createDbEmbeddingCache(ctx.client, embedder)
		: undefined;
	const embeddingThreshold = projectEmbeddingThresholdOf(ctx.config);
	const preparedDerived = compareRules
		? await prepareCompareMatcher(compareRules, embedder, allItems, {
				...(embeddingThreshold !== undefined ? { embeddingThreshold } : {}),
				...(cache ? { cache } : {}),
			})
		: undefined;
	const derived =
		preparedDerived && observer.wrapDerived
			? observer.wrapDerived(preparedDerived)
			: preparedDerived;
	const match =
		derived?.match ??
		(await prepareMatch(
			spec ?? {},
			embedder,
			allItems.map(itemText),
			embeddingThreshold,
			cache,
		));
	const kernel = derived
		? undefined
		: await prepareKernel(
				spec?.kernel,
				embedder,
				allItems.map(itemText),
				cache,
			);
	observer.stage?.("matrix");
	const measuredReport = computeStability(outcomes, {
		items: rawItemizer,
		match,
		...(derived ? { derived } : {}),
		...(spec?.compare ? { compare: spec.compare } : {}),
		...(spec?.fields ? { fields: spec.fields } : {}),
		...(spec?.identity ? { identity: spec.identity } : {}),
		...(spec?.partition ? { partition: spec.partition } : {}),
		...(kernel ? { kernel } : {}),
	});
	observer.stage?.("golden");
	const nearestKernel =
		derived?.kernel ??
		kernel ??
		((a: StabilityItem, b: StabilityItem) => (a.id === b.id ? 1 : 0));
	const goldenReport =
		input.definition.golden && golden.items.length > 0
			? computeGoldenStability(outcomes, golden.items, {
					items: rawItemizer,
					...(spec?.identity ? { identity: spec.identity } : {}),
					...(spec?.compare ? { compare: spec.compare } : {}),
					...(spec?.fields ? { fields: spec.fields } : {}),
					...(derived ? { derived } : {}),
					kernel: nearestKernel,
					match,
				})
			: undefined;
	const doneRuns = runs.filter((run) => String(run.status) === "done");
	observer.stage?.("item-analysis-alignment");
	const { entityMatch, entityScore } = ((): {
		entityMatch: (a: StabilityItem, b: StabilityItem) => boolean;
		entityScore: (a: StabilityItem, b: StabilityItem) => number;
	} => {
		if (
			!spec?.partition ||
			"extract" in spec.partition ||
			!derived ||
			!spec.identity
		) {
			return { entityMatch: match, entityScore: nearestKernel };
		}
		const clusterBySet = new Set(
			Array.isArray(spec.partition.clusterBy)
				? spec.partition.clusterBy
				: [spec.partition.clusterBy],
		);
		const hasEntityFields = derived.fields.some(
			(entry) => !clusterBySet.has(entry.field),
		);
		if (!hasEntityFields) {
			return { entityMatch: match, entityScore: nearestKernel };
		}
		return {
			entityMatch: (a, b) => {
				const entries = derived
					.fieldScores(a, b)
					.filter((entry) => !clusterBySet.has(entry.field));
				let applicable = 0;
				for (const entry of entries) {
					if (entry.notApplicable) continue;
					applicable += 1;
					if (!fieldScoreEntryPasses(entry)) return false;
				}
				return applicable > 0;
			},
			entityScore: (a, b) => {
				const entries = derived
					.fieldScores(a, b)
					.filter(
						(entry) => !clusterBySet.has(entry.field) && !entry.notApplicable,
					);
				if (entries.length === 0) return nearestKernel(a, b);
				let sum = 0;
				for (const entry of entries) sum += entry.score;
				return sum / entries.length;
			},
		};
	})();
	const clusters = buildAlignedItemClusters(
		doneRuns.map((run) => itemsByRun[String(run.run_id)] ?? []),
		entityMatch,
		doneRuns.length,
		entityScore,
	);
	const doneRunIndexById = new Map<string, number>(
		doneRuns.map((run, index) => [String(run.run_id), index]),
	);
	const disambiguateIds = (rawIds: readonly string[]): string[] => {
		const counts = new Map<string, number>();
		for (const id of rawIds) counts.set(id, (counts.get(id) ?? 0) + 1);
		const seen = new Map<string, number>();
		return rawIds.map((id) => {
			if ((counts.get(id) ?? 1) <= 1) return id;
			const next = (seen.get(id) ?? 0) + 1;
			seen.set(id, next);
			return `${id}#${next}`;
		});
	};
	const blindEntryIds = disambiguateIds(golden.items.map((item) => item.id));
	const flakyEntryIds = disambiguateIds(
		clusters.map((cluster) => cluster.rep.id),
	);
	const intraRunSplits: IntraRunSplitEntry[] = clusters
		.flatMap((cluster, clusterIndex) => {
			const examples: { runId: string; values: string[] }[] = [];
			for (const [runIndex, run] of doneRuns.entries()) {
				const runClusterItems = cluster.itemsByRun[runIndex] ?? [];
				if (runClusterItems.length >= 2) {
					examples.push({
						runId: String(run.run_id),
						values: runClusterItems.map((item) => itemText(item)),
					});
				}
			}
			if (examples.length === 0) return [];
			return [
				{
					entityId: flakyEntryIds[clusterIndex] ?? cluster.rep.id,
					text: itemText(cluster.rep),
					runsWithDuplicates: examples.length,
					totalRuns: doneRuns.length,
					examples,
				},
			];
		})
		.sort((a, b) => b.runsWithDuplicates - a.runsWithDuplicates);

	const goldenMatchByRun = new Map<string, number[]>();
	if (golden.items.length > 0) {
		for (const run of doneRuns) {
			const runId = String(run.run_id);
			const candidates = itemsByRun[runId] ?? [];
			goldenMatchByRun.set(
				runId,
				matchGoldenToRunBipartite(
					golden.items,
					candidates,
					match,
					nearestKernel,
				),
			);
		}
	}

	const targets: Array<{
		entryId: string;
		goldenIndex?: number;
		clusterIndex?: number;
		target: StabilityItem;
		kind: IssueKind;
		present: number;
	}> = [
		...golden.items.map((target, goldenIndex) => ({
			entryId: blindEntryIds[goldenIndex] ?? target.id,
			goldenIndex,
			target,
			kind: ISSUE_KINDS[0],
			present: goldenReport?.items[goldenIndex]?.present ?? 0,
		})),
		...clusters.map((cluster, clusterIndex) => ({
			entryId: flakyEntryIds[clusterIndex] ?? cluster.rep.id,
			clusterIndex,
			target: cluster.rep,
			kind: ISSUE_KINDS[1],
			present: cluster.runMask.filter(Boolean).length,
		})),
	];
	const runGoldenGates = await loadRunGoldenGates(
		ctx.client,
		runs.map((run) => String(run.run_id)),
	);
	observer.stage?.("item-analysis");
	const itemAnalysis = targets.map(
		({ entryId, goldenIndex, clusterIndex, target, kind, present }) => {
			let nearest:
				| { score: number; fieldScores: StoredFieldScore[] }
				| undefined;
			const cells = runs.map((run): StoredIssueCell => {
				const runId = String(run.run_id);
				const lookup = kind === "blind" ? runGoldenGates.get(runId) : undefined;
				const indexedEntry =
					goldenIndex !== undefined ? lookup?.rows[goldenIndex] : undefined;
				const runGolden =
					indexedEntry && indexedEntry.goldenId === target.id
						? indexedEntry.cell
						: lookup?.byId.get(target.id);
				const goldenPart = runGolden
					? {
							golden: runGolden.gates,
							...(runGolden.candidate
								? { candidate: runGolden.candidate }
								: {}),
						}
					: {};
				const items = itemsByRun[runId];
				if (String(run.status) !== "done" || items === undefined) {
					return { runId, state: "no-result", ...goldenPart };
				}
				const presentItem =
					kind === "blind" && goldenIndex !== undefined
						? (() => {
								const matchedIdx =
									goldenMatchByRun.get(runId)?.[goldenIndex] ?? -1;
								return matchedIdx >= 0 ? items[matchedIdx] : undefined;
							})()
						: clusterIndex !== undefined
							? (() => {
									const doneIdx = doneRunIndexById.get(runId);
									return doneIdx !== undefined
										? clusters[clusterIndex]?.itemsByRun[doneIdx]?.[0]
										: undefined;
								})()
							: items.find((item) => entityMatch(target, item));
				if (presentItem) {
					const fieldScores = derived
						? Object.fromEntries(
								derived
									.fieldScores(target, presentItem)
									.map((entry) => [entry.field, entry.score]),
							)
						: undefined;
					return {
						runId,
						state: "present",
						item: presentItem,
						...(fieldScores ? { fieldScores } : {}),
						...goldenPart,
					};
				}
				let best: StoredIssueCell["best"];
				for (const candidate of items) {
					const score = nearestKernel(target, candidate);
					if (!best || score > best.score) {
						const fieldScores = (
							derived?.fieldScores(target, candidate) ?? []
						).map((entry) => ({
							field: entry.field,
							score: entry.score,
							threshold: entry.threshold,
							rule: storedScoreRule(entry.type, entry.threshold),
							...(entry.notApplicable ? { notApplicable: true } : {}),
						}));
						best = { score, item: candidate, fieldScores };
					}
				}
				if (best && (!nearest || best.score > nearest.score)) {
					nearest = { score: best.score, fieldScores: best.fieldScores };
				}
				return {
					runId,
					state: "absent",
					...(best ? { best } : {}),
					...goldenPart,
				};
			});
			const problem = nearest?.fieldScores
				? [...nearest.fieldScores].sort((a, b) => a.score - b.score)[0]
				: undefined;
			return {
				id: entryId,
				text: itemText(target),
				kind,
				target,
				present,
				runs: doneRuns.length,
				cells,
				...(nearest ? { nearestScore: nearest.score } : {}),
				problemField:
					problem?.field ?? (nearest && !derived ? "item" : undefined),
				threshold: problem
					? problem.threshold
					: nearest && !derived
						? 1
						: undefined,
			};
		},
	);
	// Canonical R85 issues/counts use the same embedding-aware field presence
	// as the heat, including all-present value disagreement without nearest.
	observer.stage?.("fields-presence");
	const fieldsPresence = derived
		? computeFieldsPresence(itemAnalysis, derived)
		: undefined;
	observer.stage?.("canonical-counts");
	const report = withCanonicalFlakyCounts(
		measuredReport,
		itemAnalysis,
		fieldsPresence,
	);
	// Vs-golden axis (owner @263): persisted ONLY when a golden reference was
	// measured — no golden → the keys stay absent (n/a downstream, and the
	// replay-free no-golden payload shape is unchanged).
	observer.stage?.("golden-axes");
	if (report.fieldStability && goldenReport) {
		const axes = fieldGoldenAxes(
			itemAnalysis,
			report.fieldStability.map((field) => field.field),
			spec,
		);
		report.fieldStability = report.fieldStability.map((field) => {
			const axis = axes.get(field.field);
			return {
				...field,
				goldenPassRate: axis?.goldenPassRate ?? null,
				goldenMeanScore: axis?.goldenMeanScore ?? null,
			};
		});
	}
	const embeddingModel = modelOf(embedder);
	// Between-runs raw value universe (owner @310; @341/@344 R81): value
	// clusters per field over ALL reps (run-only values included), aligned by
	// the prepared matcher's per-field gate. Rep grid = the same active-run
	// order as the itemAnalysis cells (no-result reps carry empty items → null
	// cells). Universe = EVERY output entity the probe itemizer emits (any
	// declared entity kind) — NO hardcoded kind filter; the partition.of
	// declaration governs the Partition tab, never this value universe. No
	// golden input — by construction.
	observer.stage?.("between-values");
	const betweenValues = derived
		? computeBetweenValueClusters(
				runs.map((run, index) => ({
					rep: index + 1,
					items: itemsByRun[String(run.run_id)] ?? [],
				})),
				derived,
			)
		: undefined;
	const fieldEntries = Object.entries(compareRules ?? {}).map(
		([field, comparison]) =>
			[field, fieldRuleText(comparison, embeddingModel)] as const,
	);
	return {
		schemaVersion: 1,
		report,
		...(goldenReport ? { goldenReport } : {}),
		itemsByRun,
		goldenItems: golden.items,
		itemAnalysis,
		...(fieldsPresence ? { fieldsPresence } : {}),
		...(betweenValues ? { betweenValues } : {}),
		...(intraRunSplits.length > 0 ? { intraRunSplits } : {}),
		...(superseded.size > 0
			? { supersededRuns: Object.fromEntries(superseded) }
			: {}),
		display: {
			...(embeddingModel ? { embeddingModel } : {}),
			...(golden.binding ? { goldenBinding: golden.binding } : {}),
			fieldDescriptions: Object.fromEntries(
				fieldEntries.map(([field, text]) => [field, text.description]),
			),
			fieldRules: Object.fromEntries(
				fieldEntries.map(([field, text]) => [field, text.rule]),
			),
			fieldThresholds: Object.fromEntries(
				Object.entries(compareRules ?? {}).map(([field, comparison]) => [
					field,
					resolveFieldRule(comparison).threshold,
				]),
			),
			itemSetup: itemSetup(spec),
			comparisonRule: spec?.fields
				? "match = AND across all declared fields; pairwise = mean applicable-field similarity (both-missing = n/a)"
				: spec?.match
					? `match = custom fn ${spec.match.name || "anonymous"}(a, b) → boolean`
					: "match = id equality",
			customMatch: Boolean(spec?.match),
		},
	};
}

export interface DiscoveredProbe {
	definition: ProbeDefinition;
	dir?: string;
}

export interface RecomputeEvaluationResult {
	runId: string;
	probeId: string;
	checksCount: number;
	metricsCount: number;
	status?: string;
	computedAt: string;
}

/** Wrap an embedder with SQLite write-through `embedding_cache` preserving
 *  `.model` and `.identity` so `embedderIdentityKey(cached)` matches the base
 *  embedder's cache key byte-for-byte ($0 warm hits across workflow, golden,
 *  matrix, and evaluate-time matchers). */
export function createCachedEmbedder(
	client: Client,
	rawEmbedder: EmbedderInput,
	explicitCache?: EmbeddingVectorCache,
): Embedder {
	const base = resolveEmbedder(rawEmbedder);
	const cache = explicitCache ?? createDbEmbeddingCache(client, base);
	const identity =
		typeof base.identity === "string" && base.identity.length > 0
			? base.identity
			: base.toString();
	const model = "model" in base ? base.model : undefined;
	return Object.assign(
		async (texts: string[]): Promise<number[][]> => {
			if (texts.length === 0) return [];
			const unique = [...new Set(texts)];
			const cached = await cache.load(unique);
			const missing = unique.filter((text) => !cached.has(text));
			if (missing.length > 0) {
				const fresh = await base(missing);
				if (!Array.isArray(fresh) || fresh.length !== missing.length) {
					throw new RuntimeStateError(
						`embedder returned ${Array.isArray(fresh) ? fresh.length : "non-array"} vectors for ${missing.length} texts`,
					);
				}
				const fetched = missing.map((text, idx) => ({
					text,
					vector: fresh[idx] as number[],
				}));
				for (const entry of fetched) {
					cached.set(entry.text, entry.vector);
				}
				await cache.store(fetched);
			}
			return texts.map((text) => cached.get(text) ?? []);
		},
		{
			...(model !== undefined ? { model } : {}),
			identity,
		},
	);
}

function hasMediaBlobMarker(rootValue: unknown): boolean {
	if (rootValue === null || typeof rootValue !== "object") return false;
	if (isMediaBlobRef(rootValue)) return true;
	const seen = new Set<object>();
	const stack: unknown[] = [rootValue];
	while (stack.length > 0) {
		const current = stack.pop();
		if (current === null || typeof current !== "object") continue;
		if (isMediaBlobRef(current)) return true;
		if (seen.has(current)) continue;
		seen.add(current);
		if (Array.isArray(current)) {
			for (const entry of current) stack.push(entry);
		} else {
			for (const entry of Object.values(current as Record<string, unknown>)) {
				stack.push(entry);
			}
		}
	}
	return false;
}

async function resolveMediaBlobsInValue(
	rootValue: unknown,
	blobsDir: string,
): Promise<unknown> {
	if (!hasMediaBlobMarker(rootValue)) return rootValue;
	const root = path.resolve(blobsDir);
	const memo = new WeakMap<object, unknown>();
	const active = new WeakSet<object>();
	const visit = async (value: unknown): Promise<unknown> => {
		if (value === null || typeof value !== "object") return value;
		if (isMediaBlobRef(value)) {
			const { sha256, mediaType, href, filename } = value.__media;
			const fileName =
				href.split("/").pop() ||
				`${sha256}.${extensionForMediaType(mediaType, filename)}`;
			const target = path.join(root, sha256.slice(0, 2), fileName);
			try {
				const bytes = await readFile(target);
				return `data:${mediaType};base64,${bytes.toString("base64")}`;
			} catch {
				return value;
			}
		}
		if (memo.has(value)) return memo.get(value);
		if (active.has(value)) return value;
		active.add(value);
		try {
			if (Array.isArray(value)) {
				const next = await Promise.all(value.map((item) => visit(item)));
				memo.set(value, next);
				return next;
			}
			const record = value as Record<string, unknown>;
			const entries = await Promise.all(
				Object.entries(record).map(
					async ([k, v]) => [k, await visit(v)] as const,
				),
			);
			const next = Object.fromEntries(entries);
			memo.set(value, next);
			return next;
		} finally {
			active.delete(value);
		}
	};
	return visit(rootValue);
}

async function resolveEvaluateInput(args: {
	client: Client;
	runId: string;
	executionId?: string;
	datasetRef?: string;
	definition: ProbeDefinition;
	blobsDir: string;
}): Promise<unknown> {
	const { client, runId, executionId, datasetRef, definition, blobsDir } = args;
	const inputRow = (
		await client.execute({
			sql: `SELECT CAST(input_json AS BLOB) AS input_json,
			             typeof(input_json) AS input_json_storage
			      FROM run_inputs WHERE run_id = ?`,
			args: [runId],
		})
	).rows[0] as Record<string, unknown> | undefined;
	if (
		inputRow &&
		inputRow.input_json !== null &&
		inputRow.input_json !== undefined
	) {
		const decoded = decodeStoredBody(
			inputRow.input_json,
			inputRow.input_json_storage,
		);
		const parsed = storedJson(decoded);
		return resolveMediaBlobsInValue(parsed, blobsDir);
	}

	const candidateExecIds = [
		...(executionId ? [executionId] : []),
		...(executionId !== runId ? [runId] : []),
	];
	for (const execId of candidateExecIds) {
		try {
			const stateRow = (
				await client.execute({
					sql: "SELECT input FROM voltagent_memory_workflow_states WHERE id = ? LIMIT 1",
					args: [execId],
				})
			).rows[0];
			if (stateRow && stateRow.input !== null && stateRow.input !== undefined) {
				const parsed =
					typeof stateRow.input === "string"
						? JSON.parse(stateRow.input)
						: stateRow.input;
				return resolveMediaBlobsInValue(parsed, blobsDir);
			}
		} catch {
			// Table absent in bare unit-test DBs; continue to prepareInput fallback.
		}
	}

	if (datasetRef && definition.prepareInput) {
		try {
			return await definition.prepareInput({ datasetPath: datasetRef });
		} catch {
			return undefined;
		}
	}
	return undefined;
}

/** Recompute `probe.evaluate` / `pipeline.evaluate` (`checks` + `metrics`) at $0
 *  from the persisted `result` artifact without re-executing workflow steps.
 *  Historical `done` runs never flip to `error`; check-gated `error` runs
 *  (`error LIKE 'checks failed:%'`) promote cleanly to `done` when all checks pass. */
export async function recomputeRunEvaluation(
	runId: string,
	options: {
		client: Client;
		probes: ReadonlyMap<string, DiscoveredProbe>;
		pipelines?: ReadonlyMap<
			string,
			{ definition: PipelineDefinition; dir?: string }
		>;
		config?: AqvenConfig;
		blobDir?: string;
	},
): Promise<RecomputeEvaluationResult> {
	const resolvedRunId = await resolveJournalId(options.client, "run", runId);
	const runRow = (
		await options.client.execute({
			sql: `SELECT run_id, probe_id, status, error, stats_json, pipeline_run_id,
			             dataset_ref, workflow_execution_id
			      FROM runs WHERE run_id = ?`,
			args: [resolvedRunId],
		})
	).rows[0];
	if (!runRow) {
		throw new RuntimeStateError(`Run "${runId}" not found`);
	}
	const probeId = String(runRow.probe_id);
	const blobsDir = options.blobDir ?? path.resolve(".aqven", "blobs");
	const journal = new Journal(options.client, { blobsDir });
	const baseAddArtifact = journal.addArtifact.bind(journal);
	journal.addArtifact = async (
		targetRunId: string,
		name: string,
		value: unknown,
	): Promise<void> => {
		try {
			await baseAddArtifact(targetRunId, name, value);
		} catch (error) {
			if (
				error instanceof ArtifactExistsError &&
				name !== "result" &&
				name !== "replay"
			) {
				await options.client.execute({
					sql: "DELETE FROM artifacts WHERE run_id = ? AND name = ?",
					args: [targetRunId, name],
				});
				await baseAddArtifact(targetRunId, name, value);
				return;
			}
			throw error;
		}
	};

	const result = await journal.getArtifact(resolvedRunId, "result");
	if (result === undefined) {
		throw new RuntimeStateError(
			`Run "${resolvedRunId}" has no persisted result artifact to evaluate`,
		);
	}

	const discovered = options.probes.get(probeId);
	const pipelineEntry = !discovered
		? options.pipelines?.get(probeId)
		: undefined;
	const definition =
		discovered?.definition ??
		(pipelineEntry
			? compilePipelineItemProbe(pipelineEntry.definition)
			: undefined);
	if (!definition) {
		throw new RuntimeStateError(`Probe "${probeId}" not found in registry`);
	}

	const datasetRef =
		runRow.dataset_ref === null || runRow.dataset_ref === undefined
			? undefined
			: String(runRow.dataset_ref);
	const executionId =
		runRow.workflow_execution_id === null ||
		runRow.workflow_execution_id === undefined
			? undefined
			: String(runRow.workflow_execution_id);
	const input = await resolveEvaluateInput({
		client: options.client,
		runId: resolvedRunId,
		executionId,
		datasetRef,
		definition,
		blobsDir,
	});

	const rawEmbedder =
		definition.stability?.embedder ?? options.config?.resources?.embedder;
	const embedder = rawEmbedder
		? createCachedEmbedder(options.client, rawEmbedder)
		: undefined;

	if (definition.evaluate) {
		const contract = probeContractSnapshot(definition);
		if (contract) {
			const liveHash = definition.sourceHash
				? contentHash({
						id: definition.id,
						version: String(definition.version),
						source: definition.sourceHash,
					})
				: contentHash({
						id: definition.id,
						version: String(definition.version),
						contract,
					});
			await journal.registerDefinition({
				hash: liveHash,
				kind: definition.definitionKind ?? "probe",
				id: definition.id,
				version: String(definition.version),
				content: {
					...(definition.content ? (definition.content() as object) : {}),
					id: definition.id,
					version: definition.version,
					...(definition.description
						? { description: definition.description }
						: {}),
					contract,
				},
				...(definition.customGraph ? { graph: definition.customGraph } : {}),
			});
		}
		await options.client.batch(
			[
				{ sql: "DELETE FROM checks WHERE run_id = ?", args: [resolvedRunId] },
				{ sql: "DELETE FROM metrics WHERE run_id = ?", args: [resolvedRunId] },
			],
			"write",
		);
		await definition.evaluate({
			journal,
			runId: resolvedRunId,
			result,
			...(input !== undefined ? { input } : {}),
			...(embedder ? { embedder } : {}),
		});
	}

	const prevStatus = String(runRow.status);
	const prevError =
		runRow.error === null || runRow.error === undefined
			? null
			: String(runRow.error);
	const pipelineRunId =
		runRow.pipeline_run_id === null || runRow.pipeline_run_id === undefined
			? null
			: String(runRow.pipeline_run_id);
	const hadStatsJson =
		runRow.stats_json !== null && runRow.stats_json !== undefined;
	let nextStatus = prevStatus;

	if (
		prevStatus === "error" &&
		prevError !== null &&
		prevError.startsWith("checks failed:")
	) {
		const [stats, checks] = await Promise.all([
			journal.runStats(resolvedRunId),
			journal.listChecks(resolvedRunId),
		]);
		const failedChecks = checks.filter((c) => c.status !== "passed");
		if (failedChecks.length === 0) {
			nextStatus = "done";
			await options.client.execute({
				sql: "UPDATE runs SET status = 'done', error = NULL, stats_json = ? WHERE run_id = ?",
				args: [stableStringify(stats), resolvedRunId],
			});
			await journal.emit(resolvedRunId, "run_status", {
				status: "done",
				recomputed: true,
			});
			if (pipelineRunId) {
				await reconcilePipelineRunHeaderFromSiblings(
					options.client,
					pipelineRunId,
				);
			}
		} else {
			const updatedError = `checks failed: ${failedChecks.map((c) => c.name).join(", ")}`;
			await options.client.execute({
				sql: "UPDATE runs SET error = ?, stats_json = ? WHERE run_id = ?",
				args: [updatedError, stableStringify(stats), resolvedRunId],
			});
		}
	} else if (hadStatsJson) {
		const stats = await journal.runStats(resolvedRunId);
		await options.client.execute({
			sql: "UPDATE runs SET stats_json = ? WHERE run_id = ?",
			args: [stableStringify(stats), resolvedRunId],
		});
	}

	const [checksRow, metricsRow] = await Promise.all([
		options.client.execute({
			sql: "SELECT COUNT(*) AS count FROM checks WHERE run_id = ?",
			args: [resolvedRunId],
		}),
		options.client.execute({
			sql: "SELECT COUNT(*) AS count FROM metrics WHERE run_id = ?",
			args: [resolvedRunId],
		}),
	]);

	return {
		runId: resolvedRunId,
		probeId,
		checksCount: Number(checksRow.rows[0]?.count ?? 0),
		metricsCount: Number(metricsRow.rows[0]?.count ?? 0),
		status: nextStatus,
		computedAt: new Date().toISOString(),
	};
}

/** Recompute and atomically replace the one current report for a matrix. */
export async function recomputeStabilityReport(
	matrixId: string,
	ctx: LifecycleContext,
): Promise<StoredStabilityReport> {
	const input = await loadMatrixInput(matrixId, ctx);
	if (ctx.probes?.has(input.probeId) && input.definition.evaluate) {
		for (const outcome of input.outcomes) {
			if (outcome.status === "done" && outcome.result !== undefined) {
				await recomputeRunEvaluation(outcome.runId, {
					client: ctx.client,
					probes: ctx.probes,
					config: ctx.config,
				});
			}
		}
	}
	const payload = await buildReportPayload(input, ctx);
	// Superseded runs are not reps (owner @245): the honest fallback plan
	// count is the ACTIVE run count; launch events still win when present.
	payload.repeatsPlanned = await resolveRepeatsPlanned(
		ctx.client,
		matrixId,
		input.runs.length - Object.keys(payload.supersededRuns ?? {}).length,
	);
	// Load profile metadata (owner @101): persisted only for a real pool
	// launch — K=1 payloads stay byte-identical to the pre-pool form.
	const parallelReps = await resolveParallelReps(ctx.client, matrixId);
	if (parallelReps > 1) payload.parallelReps = parallelReps;
	const row = await upsertStoredReportRow(
		ctx.client,
		{ kind: REPORT_KIND_MATRIX, id: matrixId },
		{
			probeId: input.probeId,
			fingerprint: input.fingerprint,
			reportJson: JSON.stringify(payload),
			fingerprintInputs: input.fingerprintInputs,
		},
	);
	return parseStoredReport(row);
}

/** Built-in hook matrix derive (owner @96): worker thread when the context
 *  opts in, in-process otherwise. SAME derive function and inputs either way
 *  (the worker reloads the probe registry from probeDir) — byte-identical
 *  report. A worker failure throws, exactly like a failed in-process derive;
 *  the hook caller decides how to surface it (runtime logs, CLI exits). */
async function recomputeMatrixForHook(
	matrixId: string,
	ctx: LifecycleContext,
): Promise<void> {
	if (ctx.recomputeWorker) {
		const outcome = await createWorkerRecomputeExecutor().run({
			reportKind: REPORT_KIND_MATRIX,
			id: matrixId,
			dbUrl: ctx.recomputeWorker.dbUrl,
			probeDir: ctx.recomputeWorker.probeDir,
			recompute: true,
		});
		if (!outcome.ok) throw new RuntimeStateError(outcome.message);
		return;
	}
	await recomputeStabilityReport(matrixId, ctx);
}

async function goldenChanged(
	goldenId: string,
	ctx: LifecycleContext,
): Promise<void> {
	let goldenName = goldenId;
	if (goldenId !== "*") {
		const result = await ctx.client.execute({
			sql: "SELECT name FROM golden_sets WHERE golden_id = ?",
			args: [goldenId],
		});
		goldenName = String(result.rows[0]?.name ?? goldenId);
	}
	const probeIds = [...(ctx.probes?.values() ?? [])]
		.filter(
			({ definition }) =>
				goldenId === "*" ||
				definition.golden?.set === goldenName ||
				definition.golden?.file === goldenId,
		)
		.map(({ definition }) => definition.id);
	if (probeIds.length === 0) return;
	const placeholders = probeIds.map(() => "?").join(",");
	const matrices = await ctx.client.execute({
		sql: `SELECT DISTINCT matrix_id FROM runs
		      WHERE matrix_id IS NOT NULL AND probe_id IN (${placeholders})`,
		args: probeIds,
	});
	for (const row of matrices.rows) {
		await recomputeMatrixForHook(String(row.matrix_id), ctx);
	}
	// run_golden reports of these probes need no physical pass: their state is
	// fingerprint-derived (same mechanism as matrix stale detection), and the
	// golden fingerprint is an input of the shared formula — every stored run
	// report of the probe reads stale from the next read/derive on.
}

/** Matrices currently executing an `aqven stabilize` batch: mid-batch
 *  per-rep matrix recomputes are deferred until `matrixCompleted` runs once
 *  at the end of the batch. */
const activeBatchMatrices = new Set<string>();

export function markMatrixBatchRunning(matrixId: string): void {
	activeBatchMatrices.add(matrixId);
}

export function unmarkMatrixBatchRunning(matrixId: string): void {
	activeBatchMatrices.delete(matrixId);
}

const builtinStabilityHook: LifecycleHook = Object.freeze({
	id: BUILTIN_STABILITY_HOOK_ID,
	runCompleted: async (run, ctx) => {
		// Write-time invariant (owner @669/@676): the finished run's result
		// hash is persisted now, so freshness reads never re-hash the blob.
		await ensureResultHashes(ctx.client, [run.runId]);
		// Persist this run's run_golden report BEFORE matrix recompute so
		// loadRunGoldenGates includes the just-completed run's golden gates.
		// Dynamic import avoids a static back-import cycle with run-golden.ts.
		const { persistRunGoldenReport } = await import("./run-golden");
		await persistRunGoldenReport(run, ctx);
		let matrixId = run.matrixId;
		if (matrixId === undefined || matrixId === null) {
			const result = await ctx.client.execute({
				sql: "SELECT matrix_id FROM runs WHERE run_id = ?",
				args: [run.runId],
			});
			matrixId = result.rows[0]?.matrix_id
				? String(result.rows[0].matrix_id)
				: null;
		}
		if (matrixId && !activeBatchMatrices.has(matrixId)) {
			await recomputeMatrixForHook(matrixId, ctx);
		}
	},
	matrixCompleted: async (matrixId, ctx) => {
		const rows = await ctx.client.execute({
			sql: "SELECT run_id FROM runs WHERE matrix_id = ?",
			args: [matrixId],
		});
		await ensureResultHashes(
			ctx.client,
			rows.rows.map((row) => String(row.run_id)),
		);
		await recomputeMatrixForHook(matrixId, ctx);
	},
	goldenChanged,
} satisfies LifecycleHook);

const BUILTIN_HOOKS: readonly LifecycleHook[] = Object.freeze([
	builtinStabilityHook,
]);
const BUILTIN_IDS = new Set(BUILTIN_HOOKS.map((hook) => hook.id));

export interface LifecycleRegistry {
	ids: () => string[];
	runCompleted: (run: LifecycleRun, ctx: LifecycleContext) => Promise<void>;
	matrixCompleted: (matrixId: string, ctx: LifecycleContext) => Promise<void>;
	goldenChanged: (goldenId: string, ctx: LifecycleContext) => Promise<void>;
}

export function createLifecycleRegistry(
	projectHooks: readonly LifecycleHook[] = [],
): LifecycleRegistry {
	const seen = new Set<string>();
	for (const hook of projectHooks) {
		if (!hook.id) {
			throw new RuntimeStateError("Lifecycle hook id must not be empty");
		}
		if (BUILTIN_IDS.has(hook.id)) {
			throw new RuntimeStateError(
				`Lifecycle hook id "${hook.id}" is reserved for a non-overridable built-in adapter`,
			);
		}
		if (seen.has(hook.id)) {
			throw new RuntimeStateError(
				`Duplicate project lifecycle hook id "${hook.id}"`,
			);
		}
		seen.add(hook.id);
	}
	const hooks = [...BUILTIN_HOOKS, ...projectHooks];
	return {
		ids: () => hooks.map((hook) => hook.id),
		runCompleted: async (run, ctx) => {
			for (const hook of hooks) await hook.runCompleted?.(run, ctx);
		},
		matrixCompleted: async (matrixId, ctx) => {
			for (const hook of hooks) await hook.matrixCompleted?.(matrixId, ctx);
		},
		goldenChanged: async (goldenId, ctx) => {
			for (const hook of hooks) await hook.goldenChanged?.(goldenId, ctx);
		},
	};
}
