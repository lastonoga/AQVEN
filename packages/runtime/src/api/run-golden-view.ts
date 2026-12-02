/**
 * Persisted RunGoldenComparisonDto → @aqven/shared RunGoldenReport.
 * The stored report is the truth (65/68, owner §8.11); state comes from the
 * fingerprint read (readRunGoldenReport), staleReasons from evidence diff.
 * Non-ok partition variants carry honest zero-fill (nothing was measured) —
 * the status string stays visible for the UI's n/a rendering.
 */
import type { RunGoldenReport } from "@aqven/shared";
import type { RunGoldenComparisonDto } from "../run-golden";

export function rgToContract(
	comparison: RunGoldenComparisonDto,
	state: RunGoldenReport["reportState"],
	computedAt: string | undefined,
	staleReasons: string[] | undefined,
): RunGoldenReport {
	const partition = comparison.partition;
	const mappedPartition: RunGoldenReport["partition"] =
		partition === null
			? null
			: partition.status === "ok"
				? {
						status: partition.status,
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
						universeSize: 0,
						ari: 0,
						f1: 0,
						degenerate: false,
						runClusters: 0,
						goldenClusters: 0,
						moved: [],
						missing: [],
					};
	return {
		reportState: state,
		...(computedAt ? { computedAt } : {}),
		...(staleReasons ? { staleReasons } : {}),
		goldenTarget: comparison.goldenTarget,
		...(comparison.embeddingModel
			? { embeddingModel: comparison.embeddingModel }
			: {}),
		totals: comparison.totals,
		fields: comparison.fields.map((field) => {
			const extended = field as typeof field & {
				applicable?: number;
				notApplicable?: number;
			};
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
			return {
				...field,
				total,
			};
		}),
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
