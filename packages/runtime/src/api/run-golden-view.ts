/**
 * Persisted RunGoldenComparisonDto → @aqven/shared RunGoldenReport.
 * The stored report is the truth (65/68, owner §8.11); state comes from the
 * fingerprint read (readRunGoldenReport), staleReasons from evidence diff.
 * Non-ok partition variants carry honest zero-fill (nothing was measured) —
 * the status string stays visible for the UI's n/a rendering.
 */
import type {
	ContentDescriptor,
	FieldRule,
	RunGoldenReport,
} from "@aqven/shared";
import type { RunGoldenComparisonDto } from "../run-golden";
import { round4 } from "./journal";

export interface RgToContractOptions {
	fieldRules?: readonly FieldRule[];
	clusterBy?: string;
	identityFields?: readonly string[];
	contentByField?: Readonly<Record<string, ContentDescriptor>>;
	resolvedIdentity?: string;
	identitySource?: string;
}

function formatConfusionLabel(value: unknown): string | null {
	if (value === null || value === undefined || value === "") return null;
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean")
		return String(value);
	return JSON.stringify(value);
}

function computeConfusionMatrices(
	comparison: RunGoldenComparisonDto,
	identityFields?: readonly string[],
): NonNullable<RunGoldenReport["confusionMatrices"]> {
	const persisted = (
		comparison as {
			confusionMatrices?: RunGoldenReport["confusionMatrices"];
		}
	).confusionMatrices;
	if (Array.isArray(persisted) && persisted.length > 0) return persisted;

	const identitySet = new Set(identityFields ?? []);
	const out: NonNullable<RunGoldenReport["confusionMatrices"]> = [];
	for (const field of comparison.fields) {
		if (field.type !== "exact" || identitySet.has(field.field)) continue;
		const pairs: Array<{
			g: string;
			c: string;
			row: RunGoldenComparisonDto["rows"][number];
		}> = [];
		for (const row of comparison.rows) {
			if (!row.candidateFields) continue;
			const fs = row.fieldScores.find((entry) => entry.field === field.field);
			if (fs?.notApplicable === true) continue;
			const g = formatConfusionLabel(row.goldenFields?.[field.field]);
			const c = formatConfusionLabel(row.candidateFields[field.field]);
			if (g === null || c === null) continue;
			pairs.push({ g, c, row });
		}
		if (pairs.length === 0) continue;
		// Auto-detect identity field on historical reports when identityFields wasn't supplied.
		if (
			identitySet.size === 0 &&
			pairs.every((p) => p.g === p.row.goldenText) &&
			new Set(pairs.map((p) => p.g)).size === pairs.length
		) {
			continue;
		}
		const labels = [
			...new Set(pairs.flatMap((pair) => [pair.g, pair.c])),
		].sort();
		if (labels.length < 2 || labels.length > 20) continue;
		const indexByLabel = new Map(labels.map((label, idx) => [label, idx]));
		const matrix = Array.from({ length: labels.length }, () =>
			Array.from({ length: labels.length }, () => 0),
		);
		for (const pair of pairs) {
			const gi = indexByLabel.get(pair.g);
			const ci = indexByLabel.get(pair.c);
			if (gi !== undefined && ci !== undefined && matrix[gi]) {
				matrix[gi][ci] = (matrix[gi][ci] ?? 0) + 1;
			}
		}
		out.push({ field: field.field, labels, matrix });
	}
	return out;
}

export function rgToContract(
	comparison: RunGoldenComparisonDto,
	state: RunGoldenReport["reportState"],
	computedAt: string | undefined,
	staleReasons: string[] | undefined,
	options?: RgToContractOptions,
): RunGoldenReport {
	const partition = comparison.partition;
	const partitionClusterBy =
		(partition &&
		"clusterBy" in partition &&
		typeof partition.clusterBy === "string"
			? partition.clusterBy
			: undefined) ?? options?.clusterBy;
	const mappedPartition: RunGoldenReport["partition"] =
		partition === null
			? null
			: partition.status === "ok"
				? {
						status: partition.status,
						...(partitionClusterBy ? { clusterBy: partitionClusterBy } : {}),
						universeSize: partition.universeSize,
						ari: partition.ari,
						f1: partition.f1,
						degenerate: partition.degenerate,
						runClusters: partition.runClusters,
						goldenClusters: partition.goldenClusters,
						meanEntityJaccard: partition.meanEntityJaccard,
						minEntityJaccard: partition.minEntityJaccard,
						entities: partition.entities,
						moved: partition.moved,
						missing: partition.missing,
					}
				: {
						status: partition.status,
						...(partitionClusterBy ? { clusterBy: partitionClusterBy } : {}),
						universeSize: 0,
						ari: 0,
						f1: 0,
						degenerate: false,
						runClusters: 0,
						goldenClusters: 0,
						moved: [],
						missing: [],
					};

	const rawTotals = comparison.totals as RunGoldenComparisonDto["totals"] & {
		runOnlyItems?: number;
		precision?: number | null;
		f1?: number | null;
		unlinkedRunOnly?: number;
	};
	const totalRunItems =
		typeof rawTotals.runItems === "number"
			? rawTotals.runItems
			: rawTotals.matched +
				(rawTotals.runOnlyItems ?? rawTotals.runOnlyClusters);
	const computedPrecision =
		rawTotals.precision !== undefined
			? rawTotals.precision
			: totalRunItems > 0
				? round4(rawTotals.matched / totalRunItems)
				: null;
	const computedF1 =
		rawTotals.f1 !== undefined
			? rawTotals.f1
			: rawTotals.golden > 0 && totalRunItems > 0
				? rawTotals.matched === 0
					? 0
					: round4((2 * rawTotals.matched) / (rawTotals.golden + totalRunItems))
				: null;
	const computedUnlinked =
		rawTotals.unlinkedRunOnly !== undefined
			? rawTotals.unlinkedRunOnly
			: Math.max(0, rawTotals.runOnlyClusters - rawTotals.runOnlyLinked);

	const ruleByField = new Map(
		(options?.fieldRules ?? []).map((r) => [r.field, r]),
	);
	const confusionMatrices = computeConfusionMatrices(
		comparison,
		options?.identityFields,
	);

	return {
		reportState: state,
		...(computedAt ? { computedAt } : {}),
		...(staleReasons ? { staleReasons } : {}),
		goldenTarget: comparison.goldenTarget,
		...(comparison.embeddingModel
			? { embeddingModel: comparison.embeddingModel }
			: {}),
		...(options?.resolvedIdentity !== undefined
			? { resolvedIdentity: options.resolvedIdentity }
			: {}),
		...(options?.identitySource !== undefined
			? { identitySource: options.identitySource }
			: {}),
		totals: {
			golden: rawTotals.golden,
			matched: rawTotals.matched,
			missing: rawTotals.missing,
			runItems: totalRunItems,
			runOnlyClusters: rawTotals.runOnlyClusters,
			runOnlyLinked: rawTotals.runOnlyLinked,
			precision: computedPrecision,
			f1: computedF1,
			unlinkedRunOnly: computedUnlinked,
		},
		fields: comparison.fields.map((field) => {
			const extended = field as typeof field & {
				applicable?: number;
				notApplicable?: number;
				rule?: string;
				method?: string;
				content?: ContentDescriptor;
			};
			const declaredRule = ruleByField.get(field.field);
			const notApplicableCount = comparison.rows.filter((row) =>
				row.fieldScores.some(
					(entry) =>
						entry.field === field.field && entry.notApplicable === true,
				),
			).length;
			let total = comparison.totals.golden;
			if (typeof extended.applicable === "number") {
				total = extended.applicable;
			} else if (
				notApplicableCount > 0 ||
				typeof extended.notApplicable === "number"
			) {
				const sum = field.passed + field.missing;
				total =
					notApplicableCount > 0 && sum === comparison.totals.golden
						? Math.max(0, comparison.totals.golden - notApplicableCount)
						: sum;
			}
			const rule = extended.rule ?? declaredRule?.rule;
			const method = extended.method ?? declaredRule?.method;
			const content =
				extended.content ??
				declaredRule?.content ??
				options?.contentByField?.[field.field];
			return {
				...field,
				...(rule !== undefined ? { rule } : {}),
				...(method !== undefined ? { method } : {}),
				...(content !== undefined ? { content } : {}),
				total,
			};
		}),
		...(confusionMatrices.length > 0 ? { confusionMatrices } : {}),
		rows: comparison.rows.map((row) => ({
			goldenId: row.goldenId,
			goldenText: row.goldenText,
			matched: row.matched,
			...(row.candidateText != null
				? { candidateText: row.candidateText }
				: {}),
			nearestScore: row.nearestScore,
			candidateRunOnlyIndex: row.candidateRunOnlyIndex,
			goldenFields: row.goldenFields,
			...(row.candidateFields != null
				? { candidateFields: row.candidateFields }
				: {}),
			fieldScores: row.fieldScores.map((entry) => ({
				field: entry.field,
				score: entry.score,
				threshold: entry.threshold,
				passed: entry.passed,
				...(entry.notApplicable !== undefined
					? { notApplicable: entry.notApplicable }
					: {}),
			})),
		})),
		runOnly: comparison.runOnly,
		partition: mappedPartition,
	};
}
