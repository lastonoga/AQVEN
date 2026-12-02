/**
 * Compare aggregate (backend-gaps #10, owner §8.11): BOTH persisted
 * run_golden reports aligned by goldenId (one golden file), item-diff
 * added/removed/moved/unchanged + run-only sets, metrics A/B/Δ, guards,
 * full structural result diff — NO cap (owner rule 2026-11-23). No live
 * matcher/embedder: persisted reports only (the live `compare --run` path
 * is the ±1-jitter artifact, §0.1).
 */
import { contentHash, stableStringify } from "@aqven/core";
import type { CompareResult } from "@aqven/shared";
import type { Client } from "@libsql/client";
import { bodyValue, decodeStoredBody, storedJson } from "../journal-read/dto";
import { getArtifact } from "../journal-read/model";
import type { RunGoldenComparisonDto, RunGoldenRowDto } from "../run-golden";
import { probeOf } from "./context";
import type { ApiContext } from "./context";
import {
	type RunRecord,
	diffCount,
	msBetween,
	numericMetricLeaves,
	round4,
	toRunSummary,
} from "./journal";

type Row = Record<string, unknown>;

function formatClusterFields(
	fields: Record<string, unknown> | null | undefined,
	keys: readonly string[],
): string {
	if (!fields || keys.length === 0) return "—";
	const parts = keys
		.map((key) => fields[key])
		.filter((value) => value !== undefined && value !== null)
		.map(String);
	return parts.length > 0 ? parts.join(", ") : "—";
}

function inferComparisonKeys(
	pairs: Array<{ ra: RunGoldenRowDto; rb: RunGoldenRowDto }>,
	clusterBy?: string | readonly string[],
): string[] {
	if (clusterBy !== undefined) {
		return typeof clusterBy === "string" ? [clusterBy] : [...clusterBy];
	}
	const changed: string[] = [];
	const seen = new Set<string>();
	for (const { ra, rb } of pairs) {
		if (
			!ra.matched ||
			!rb.matched ||
			!ra.candidateFields ||
			!rb.candidateFields
		)
			continue;
		const keys = new Set([
			...Object.keys(ra.candidateFields),
			...Object.keys(rb.candidateFields),
		]);
		for (const key of keys) {
			if (
				stableStringify(ra.candidateFields[key]) !==
					stableStringify(rb.candidateFields[key]) &&
				!seen.has(key)
			) {
				seen.add(key);
				changed.push(key);
			}
		}
	}
	if (changed.length > 0) return changed;
	for (const { ra, rb } of pairs) {
		const sample = ra.candidateFields ?? rb.candidateFields;
		if (!sample) continue;
		const fallbackKeys = Object.keys(sample).filter(
			(key) => String(sample[key] ?? "") !== ra.goldenText,
		);
		if (fallbackKeys.length > 0) {
			return [fallbackKeys[fallbackKeys.length - 1] as string];
		}
	}
	return [];
}

/** Item-level diff aligned by goldenId (Phase A realItemDiff mechanic). */
export function itemDiffOf(
	a: RunGoldenComparisonDto,
	b: RunGoldenComparisonDto,
	clusterBy?: string | readonly string[],
): CompareResult["itemDiff"] {
	const rows: CompareResult["itemDiff"]["rows"] = [];
	let added = 0;
	let removed = 0;
	let moved = 0;
	let unchanged = 0;
	const queueByIdB = new Map<string, RunGoldenRowDto[]>();
	for (const row of b.rows) {
		const list = queueByIdB.get(row.goldenId);
		if (list) list.push(row);
		else queueByIdB.set(row.goldenId, [row]);
	}
	const pairs: Array<{ ra: RunGoldenRowDto; rb: RunGoldenRowDto }> = [];
	for (const ra of a.rows) {
		const list = queueByIdB.get(ra.goldenId);
		const rb = list?.shift();
		if (rb) {
			pairs.push({ ra, rb });
		} else if (ra.matched) {
			removed += 1;
			const ga = formatClusterFields(
				ra.candidateFields,
				clusterBy !== undefined
					? typeof clusterBy === "string"
						? [clusterBy]
						: [...clusterBy]
					: [],
			);
			rows.push({ name: ra.goldenText, change: "removed", a: ga, b: null });
		}
	}
	for (const remaining of queueByIdB.values()) {
		for (const rb of remaining) {
			if (!rb.matched) continue;
			added += 1;
			const gb = formatClusterFields(
				rb.candidateFields,
				clusterBy !== undefined
					? typeof clusterBy === "string"
						? [clusterBy]
						: [...clusterBy]
					: [],
			);
			rows.push({ name: rb.goldenText, change: "added", a: null, b: gb });
		}
	}
	const keys = inferComparisonKeys(pairs, clusterBy);
	for (const { ra, rb } of pairs) {
		const ga = ra.matched
			? formatClusterFields(ra.candidateFields, keys)
			: null;
		const gb = rb.matched
			? formatClusterFields(rb.candidateFields, keys)
			: null;
		if (ra.matched && !rb.matched) {
			removed += 1;
			rows.push({ name: ra.goldenText, change: "removed", a: ga, b: null });
		} else if (!ra.matched && rb.matched) {
			added += 1;
			rows.push({ name: ra.goldenText, change: "added", a: null, b: gb });
		} else if (ra.matched && rb.matched && ga !== gb) {
			moved += 1;
			rows.push({ name: ra.goldenText, change: "moved", a: ga, b: gb });
		} else if (ra.matched && rb.matched) {
			unchanged += 1;
		}
	}

	const countRunOnly = (
		entries: RunGoldenComparisonDto["runOnly"],
	): Map<string, number> => {
		const counts = new Map<string, number>();
		for (const entry of entries) {
			const weight =
				typeof entry.count === "number" && entry.count > 0 ? entry.count : 1;
			counts.set(entry.text, (counts.get(entry.text) ?? 0) + weight);
		}
		return counts;
	};
	const runOnlyA = countRunOnly(a.runOnly);
	const runOnlyB = countRunOnly(b.runOnly);
	const allRunOnlyTexts = new Set([...runOnlyA.keys(), ...runOnlyB.keys()]);
	for (const text of allRunOnlyTexts) {
		const ca = runOnlyA.get(text) ?? 0;
		const cb = runOnlyB.get(text) ?? 0;
		if (cb > ca) {
			for (let i = 0; i < cb - ca; i += 1) {
				added += 1;
				rows.push({ name: text, change: "added", a: null, b: "run-only" });
			}
		} else if (ca > cb) {
			for (let i = 0; i < ca - cb; i += 1) {
				removed += 1;
				rows.push({ name: text, change: "removed", a: "run-only", b: null });
			}
		}
	}
	return { removed, added, moved, unchanged, rows };
}

interface StepIo {
	stepId: string;
	inputHash: string;
	outputHash: string;
	input: unknown;
	output: unknown;
}

async function stepIos(client: Client, runId: string): Promise<StepIo[]> {
	const rows = (
		await client.execute({
			sql: `SELECT step_id,
			             CAST(input_json AS BLOB) AS input_json, typeof(input_json) AS input_json_storage,
			             CAST(output_json AS BLOB) AS output_json, typeof(output_json) AS output_json_storage
			      FROM steps WHERE run_id = ? ORDER BY started_at, step_row_id`,
			args: [runId],
		})
	).rows as unknown as Row[];
	return rows.map((row) => {
		const inputRaw = decodeStoredBody(row.input_json, row.input_json_storage);
		const outputRaw = decodeStoredBody(
			row.output_json,
			row.output_json_storage,
		);
		const inputText = inputRaw == null ? "" : String(inputRaw);
		const outputText = outputRaw == null ? "" : String(outputRaw);
		return {
			stepId: String(row.step_id),
			inputHash: contentHash(inputText),
			outputHash: contentHash(outputText),
			input: storedJson(inputRaw),
			output: storedJson(outputRaw),
		};
	});
}

async function resultOf(client: Client, runId: string): Promise<unknown> {
	try {
		const artifact = await getArtifact(client, runId, "result");
		return bodyValue(artifact.raw, true);
	} catch {
		return null;
	}
}

const usd = (v: number): string => `$${v.toFixed(4)}`;

export async function compareOf(
	ctx: ApiContext,
	aId: string,
	bId: string,
	index: RunRecord[],
): Promise<CompareResult | null> {
	const find = (id: string): RunRecord | undefined =>
		index.find((run) => run.id === id || run.id.slice(0, 8) === id);
	const a = find(aId);
	const b = find(bId);
	if (!a || !b) return null;
	const summaryA = toRunSummary(a);
	const summaryB = toRunSummary(b);
	const rgA = a.golden;
	const rgB = b.golden;

	const bindingOf = (probeId: string): string => {
		const binding = probeOf(ctx, probeId)?.golden;
		return binding?.file ?? binding?.set ?? "";
	};
	const sameDataset = a.datasetRef === b.datasetRef;
	const sameGolden =
		rgA && rgB
			? rgA.goldenTarget === rgB.goldenTarget
			: bindingOf(a.probeId) === bindingOf(b.probeId);
	const sameHash = a.probeHash === b.probeHash;
	const guards: string[] = [];
	if (!sameHash) {
		guards.push(
			`probe_hash A (${a.probeHash.slice(0, 8)}) ≠ B (${b.probeHash.slice(0, 8)}) — quality delta is not trustworthy; pick a run of the same version`,
		);
	}
	if (!sameDataset) {
		guards.push(
			"runs use different datasets — one dataset = one comparison series",
		);
	}
	if (!sameGolden) {
		guards.push("runs compare against different golden references");
	}
	if (!rgA)
		guards.push(`no persisted run_golden report for A (${a.id.slice(0, 8)})`);
	if (!rgB)
		guards.push(`no persisted run_golden report for B (${b.id.slice(0, 8)})`);

	/* metrics A/B/Δ — generic flattening + cost/duration (invert: down = good). */
	const metricsA = numericMetricLeaves(a.metrics);
	const metricsB = numericMetricLeaves(b.metrics);
	const names = [
		...new Set([...metricsA, ...metricsB].map((m) => m.name)),
	].sort();
	const metricsAB: CompareResult["metricsAB"] = names.map((name) => {
		const va = metricsA.find((m) => m.name === name)?.value ?? null;
		const vb = metricsB.find((m) => m.name === name)?.value ?? null;
		return {
			name,
			a: va,
			b: vb,
			delta: va == null || vb == null ? null : round4(vb - va),
		};
	});
	const costA = round4(a.costUsd);
	const costB = round4(b.costUsd);
	const durA = round4(msBetween(a.startedAt, a.finishedAt) / 1000);
	const durB = round4(msBetween(b.startedAt, b.finishedAt) / 1000);
	metricsAB.push(
		{
			name: "infrastructure.cost",
			a: costA,
			b: costB,
			delta: round4(costB - costA),
			invert: true,
			origin: "infrastructure",
		},
		{
			name: "infrastructure.durationS",
			a: durA,
			b: durB,
			delta: round4(durB - durA),
			invert: true,
			origin: "infrastructure",
		},
	);

	const goldenAB: CompareResult["goldenAB"] = [];
	if (rgA && rgB) {
		const push = (measure: string, va: number, vb: number): void => {
			goldenAB.push({ measure, a: va, b: vb, delta: round4(vb - va) });
		};
		push("matched", rgA.totals.matched, rgB.totals.matched);
		push("missing", rgA.totals.missing, rgB.totals.missing);
		push("run-only", rgA.totals.runOnlyClusters, rgB.totals.runOnlyClusters);
		push(
			"run-only near-misses",
			rgA.totals.runOnlyLinked,
			rgB.totals.runOnlyLinked,
		);
		if (rgA.partition?.status === "ok" && rgB.partition?.status === "ok") {
			push("partition ARI", rgA.partition.ari, rgB.partition.ari);
			push("partition F1", rgA.partition.f1, rgB.partition.f1);
		}
	}
	const partition = probeOf(ctx, a.probeId)?.stability?.partition;
	const clusterBy =
		partition && !("extract" in partition) ? partition.clusterBy : undefined;
	const itemDiff =
		rgA && rgB
			? itemDiffOf(rgA, rgB, clusterBy)
			: { removed: 0, added: 0, moved: 0, unchanged: 0, rows: [] };

	/* checks flips + step diffs + full result diff (no cap). */
	const checksBByName = new Map(b.checks.map((c) => [c.name, c.status]));
	const checkFlips = a.checks.filter(
		(c) => checksBByName.has(c.name) && checksBByName.get(c.name) !== c.status,
	).length;
	const [stepsA, stepsB, resultA, resultB] = await Promise.all([
		stepIos(ctx.client, a.id),
		stepIos(ctx.client, b.id),
		resultOf(ctx.client, a.id),
		resultOf(ctx.client, b.id),
	]);
	const stepIds = [...new Set([...stepsA, ...stepsB].map((s) => s.stepId))];
	const stepDiffs: CompareResult["stepDiffs"] = stepIds.map((stepId) => {
		const sa = stepsA.find((s) => s.stepId === stepId);
		const sb = stepsB.find((s) => s.stepId === stepId);
		return {
			stepId,
			deltaIn: sa && sb ? diffCount(sa.input, sb.input) : 0,
			deltaOut: sa && sb ? diffCount(sa.output, sb.output) : 0,
			changed:
				(sa?.inputHash ?? "") !== (sb?.inputHash ?? "") ||
				(sa?.outputHash ?? "") !== (sb?.outputHash ?? ""),
		};
	});
	const changedSteps = stepDiffs.filter((step) => step.changed).length;
	const resultDiffCount =
		resultA != null && resultB != null ? diffCount(resultA, resultB) : 0;

	/* verdict from the REAL deltas (no invented narrative). */
	const covA = rgA?.totals.matched ?? null;
	const covB = rgB?.totals.matched ?? null;
	const coverageClause =
		covA != null && covB != null && rgA && rgB
			? covA === covB
				? `the same coverage ${covB}/${rgB.totals.golden}`
				: `coverage ${covA}/${rgA.totals.golden} → ${covB}/${rgB.totals.golden}`
			: "no persisted coverage comparison";
	const headlineA = a.headline.value;
	const headlineB = b.headline.value;
	const headlineClause =
		headlineA == null || headlineB == null
			? "Headline metric unavailable for comparison"
			: a.headline.source !== b.headline.source
				? `Headline metric changed: ${a.headline.label} ${headlineA} (${a.headline.source}) → ${b.headline.label} ${headlineB} (${b.headline.source})`
				: headlineA !== headlineB
					? `${headlineB > headlineA ? "More" : "Fewer"} ${b.headline.label.toLowerCase()} (${headlineA} → ${headlineB}, ${headlineB > headlineA ? "+" : ""}${headlineB - headlineA})`
					: `${summaryB.headline.label} unchanged (${headlineB})`;
	const costClause =
		costB < costA
			? `cheaper: ${usd(costA)} → ${usd(costB)}`
			: costB > costA
				? `costlier: ${usd(costA)} → ${usd(costB)}`
				: `same cost ${usd(costB)}`;
	const verdict: CompareResult["verdict"] = !sameHash
		? {
				tone: "warning",
				sentence:
					"Comparison in question: runs on different definition versions. Numbers shown but the quality delta is not trustworthy.",
			}
		: {
				tone:
					covA != null && covB != null
						? covB > covA
							? "success"
							: covB < covA
								? "warning"
								: costB <= costA
									? "success"
									: "warning"
						: "neutral",
				sentence: `${headlineClause} at ${coverageClause} — ${costClause}, ${durA}s → ${durB}s.`,
			};

	return {
		a: summaryA,
		b: summaryB,
		comparability: { sameDataset, sameGolden, sameHash, guards },
		verdict,
		counters: { improved: itemDiff.added, regressed: itemDiff.removed },
		checkFlips,
		changedSteps,
		metricsAB,
		goldenAB,
		itemDiff,
		stepDiffs,
		resultDiffCount,
	};
}
