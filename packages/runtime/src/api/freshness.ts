/**
 * Freshness + staleReasons (backend-gaps #9, data-reconciliation §4.2).
 *
 * The stored report keeps only the fingerprint HASH, so the reasons are
 * attributed from recoverable evidence, comparing the world NOW against the
 * computation moment (computedAt):
 *  - probe folder source mtime > computedAt  → probe source changed
 *    (sourceHash of every .ts file is a fingerprint input, lifecycle.ts:430);
 *  - golden file mtime / approved-set created_at > computedAt → golden changed
 *    (golden fingerprint is an input);
 *  - stored report embeddingModel ≠ current resolved model → embedder changed;
 *  - run_golden: run status no longer done → run lifecycle changed;
 *  - matrix: done/error run counts ≠ stored infra counts → run set changed;
 *  - stale with no recoverable cause → honest generic reason (spec /
 *    goldenAdapter / embedder implementation / threshold are code-derived and
 *    not persisted per report — persisting fingerprint inputs is a P2 gap).
 *
 * Never invented: every reason names a concrete input and the evidence.
 */
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { hasDeferredMatcher } from "@aqven/matching";
import type { Freshness } from "@aqven/shared";
import { projectEmbedderOf } from "../config";
import { isProbeIgnoredSourceDir, isProbeRuntimeSourceFile } from "../registry";
import { resolveCompareRules, resolveFieldRule } from "../stability";
import type { StabilitySpec } from "../stability";
import type { ApiContext } from "./context";

export interface StaleEvidence {
	computedAt: string;
	/** Live probe folder — max mtime of its .ts sources (sourceHash input). */
	probeDir?: string;
	/** Golden binding file path (file-first). */
	goldenFile?: string;
	/** Approved golden set (set binding). */
	goldenSet?: { name: string; createdAt: string };
	/** embeddingModel stored INSIDE the persisted report payload. */
	storedEmbeddingModel?: string | null;
	currentEmbeddingModel?: string | null;
	/** run_golden: current run status. */
	runStatus?: string;
	/** matrix: current vs stored done/error counts. */
	matrixRuns?: {
		doneNow: number;
		errorNow: number;
		doneStored: number;
		errorStored: number;
	};
}

async function newestSourceMtime(dir: string): Promise<number> {
	let newest = 0;
	const walk = async (current: string): Promise<void> => {
		for (const entry of await readdir(current, { withFileTypes: true })) {
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) {
				if (!isProbeIgnoredSourceDir(entry.name)) {
					await walk(full);
				}
			} else if (isProbeRuntimeSourceFile(entry.name)) {
				const info = await stat(full);
				if (info.mtimeMs > newest) newest = info.mtimeMs;
			}
		}
	};
	await walk(dir);
	return newest;
}

const iso = (ms: number): string => new Date(ms).toISOString();

export async function buildStaleReasons(
	state: string,
	evidence: StaleEvidence,
): Promise<string[] | undefined> {
	if (state !== "stale") return undefined;
	const computedMs = Date.parse(evidence.computedAt);
	const reasons: string[] = [];
	if (evidence.probeDir) {
		try {
			const mtime = await newestSourceMtime(evidence.probeDir);
			if (mtime > computedMs) {
				reasons.push(
					`probe source changed after computation (probe folder updated ${iso(mtime)})`,
				);
			}
		} catch {
			/* folder unreadable — no evidence, no claim */
		}
	}
	if (evidence.goldenFile) {
		try {
			const info = await stat(evidence.goldenFile);
			if (info.mtimeMs > computedMs) {
				reasons.push(
					`golden file updated after computation (${evidence.goldenFile}, ${iso(info.mtimeMs)})`,
				);
			}
		} catch {
			reasons.push(
				`golden file is no longer readable (${evidence.goldenFile})`,
			);
		}
	}
	if (
		evidence.goldenSet &&
		Date.parse(evidence.goldenSet.createdAt) > computedMs
	) {
		reasons.push(
			`golden set updated after computation (${evidence.goldenSet.name})`,
		);
	}
	const storedModel = evidence.storedEmbeddingModel ?? null;
	const currentModel = evidence.currentEmbeddingModel ?? null;
	if (storedModel !== currentModel) {
		reasons.push(
			`embedding model changed (${storedModel ?? "none"} → ${currentModel ?? "none"})`,
		);
	}
	if (evidence.runStatus !== undefined && evidence.runStatus !== "done") {
		reasons.push(
			`run status changed after computation (now: ${evidence.runStatus})`,
		);
	}
	if (evidence.matrixRuns) {
		const { doneNow, errorNow, doneStored, errorStored } = evidence.matrixRuns;
		if (doneNow !== doneStored || errorNow !== errorStored) {
			reasons.push(
				`run set changed after computation (done ${doneStored} → ${doneNow}, error ${errorStored} → ${errorNow})`,
			);
		}
	}
	if (reasons.length === 0) {
		reasons.push(
			"stability spec, golden adapter or embedder implementation/threshold changed after computation (these fingerprint inputs are not persisted per report)",
		);
	}
	return reasons;
}

function comparisonNeedsEmbedder(comparison: unknown): boolean {
	if (comparison === "embedding") return true;
	if (hasDeferredMatcher(comparison)) return true;
	if (
		comparison &&
		typeof comparison === "object" &&
		!Array.isArray(comparison)
	) {
		const record = comparison as Record<string, unknown>;
		if ("matcher" in record && hasDeferredMatcher(record.matcher)) return true;
		if (record.rule === "embedding") return true;
		if (
			record.type === "features" &&
			record.features &&
			typeof record.features === "object" &&
			!Array.isArray(record.features)
		) {
			return Object.values(record.features).some((feature) =>
				comparisonNeedsEmbedder(feature),
			);
		}
	}
	return false;
}

/** Does the spec need an embedder for matching? (read-only resolution) */
export function specNeedsEmbedder(spec: StabilitySpec | undefined): boolean {
	if (!spec) return false;
	if (spec.kernel === "embedding") return true;
	const rules = resolveCompareRules(spec);
	if (!rules) return false;
	return Object.values(rules).some((comparison) => {
		if (comparisonNeedsEmbedder(comparison)) return true;
		const resolved = resolveFieldRule(comparison);
		return (
			resolved.type === "embedding" ||
			(resolved.features ?? []).some((feature) => feature.type === "embedding")
		);
	});
}

export function recomputeAvailability(
	ctx: ApiContext,
	spec: StabilitySpec | undefined,
): { available: boolean; disabledReason?: string } {
	const embedder = projectEmbedderOf(ctx.config, spec?.embedder);
	if (specNeedsEmbedder(spec) && !embedder) {
		return {
			available: false,
			disabledReason:
				"embedder unavailable (no spec.embedder or aqven.config resources.embedder)",
		};
	}
	return { available: true };
}

/** Single-run recompute availability: only requires the stability embedder
 *  when a golden reference is bound; non-golden runs recompute `probe.evaluate`
 *  from the persisted result artifact without needing `stability` embeddings. */
export function runRecomputeAvailability(
	ctx: ApiContext,
	definition: { golden?: unknown; stability?: StabilitySpec } | undefined,
): { available: boolean; disabledReason?: string } {
	if (!definition?.golden) return { available: true };
	return recomputeAvailability(ctx, definition.stability);
}

export function freshnessOf(
	state: Freshness["state"],
	computedAt: string | undefined,
	staleReasons: string[] | undefined,
	recompute: { available: boolean; disabledReason?: string },
): Freshness {
	return {
		state,
		...(computedAt ? { computedAt } : {}),
		...(staleReasons ? { staleReasons } : {}),
		recompute,
	};
}
