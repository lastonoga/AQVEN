import type { KpiDescriptor, StabilityReport } from "@aqven/shared";

import { fmtPct, fmtScore } from "../../lib/format";

export type DecisionKpiDescriptor = KpiDescriptor & {
	/** One plain-language sentence visible without opening the algorithm tip. */
	explanation: string;
};

function allCompletedRuns(runCount: number): string {
	if (runCount <= 0) return "every completed run";
	return `all ${runCount} completed ${runCount === 1 ? "run" : "runs"}`;
}

/** The DTO carries a rate and the reference size, not a separate all-runs count. */
function referenceAllRunsCount(
	rate: number,
	total: number | undefined,
): number | null {
	if (
		total == null ||
		!Number.isInteger(total) ||
		total < 0 ||
		!Number.isFinite(rate)
	)
		return null;
	const count = Math.round(rate * total);
	return count >= 0 && count <= total ? count : null;
}

/**
 * R87: the four decision KPIs explain themselves in plain English. Counts and
 * rates come only from the StabilityReport DTO; formulas stay in glossary tips.
 */
export function decisionKpis(r: StabilityReport): DecisionKpiDescriptor[] {
	/* no-golden honesty (owner @106): reference-side KPIs are n/a when the
	   report has no goldenRepeatability (no reference bound) — never fake 0%. */
	const gr = r.goldenRepeatability;
	const runCount = r.rollup.done;
	const referenceTotal = r.golden.itemsCount;
	const referenceCount = gr
		? referenceAllRunsCount(gr.allRunsRate, referenceTotal)
		: null;
	const pr = r.partitionReport;
	const groupingAvailable = pr?.status === "ok";
	const someRunsRange =
		runCount > 1 ? ` (1–${runCount - 1} of ${runCount} runs)` : "";

	return [
		{
			label: "Reference items in every run",
			termKey: "goldenRepeatability",
			value: gr ? fmtPct(gr.allRunsRate) : "n/a",
			meter: { kind: "ratio", value: gr ? gr.allRunsRate : null },
			explanation: gr
				? `${
						referenceCount != null && referenceTotal != null
							? `${referenceCount} of ${referenceTotal} reference items`
							: `${fmtPct(gr.allRunsRate)} of reference items`
					} found in ${allCompletedRuns(runCount)}.`
				: "No reference dataset is linked, so reference repeatability cannot be measured.",
			secondary: gr
				? `Reference coverage across ${allCompletedRuns(runCount)}: ${fmtPct(gr.meanCoverage)} on average (${fmtPct(gr.minCoverage, 0)}–${fmtPct(gr.maxCoverage, 0)} per run).`
				: "No golden reference is bound; only between-run stability is shown.",
			link: gr
				? {
						label: "Open Fields: Vs golden →",
						to: "?tab=fields&view=raw&mode=golden&field=all&q=",
					}
				: {
						label: "Open Fields: By item →",
						to: "?tab=fields&view=byItem&mode=between&field=all&q=",
					},
		},
		{
			label: "Stable in every run",
			termKey: "passAtM",
			value: fmtPct(r.passAtM),
			meter: { kind: "ratio", value: r.passAtM, threshold: r.passAt1 },
			explanation: `${r.stableCount} of ${r.itemsTotal} distinct items appear in ${allCompletedRuns(runCount)}.`,
			secondary: `Across all ${r.itemsTotal} distinct items, mean presence is ${fmtPct(r.passAt1)} of runs · ${fmtScore(r.gap, 2)} above the all-runs share.`,
			link: {
				label: "Open Fields: By item →",
				to: "?tab=fields&view=byItem&mode=between&field=all&q=",
			},
		},
		{
			label: "Items in only some runs",
			termKey: "flaky",
			value: `${r.flakyCount} of ${r.itemsTotal}`,
			meter: {
				kind: "ratio",
				value: r.itemsTotal > 0 ? r.flakyCount / r.itemsTotal : null,
			},
			explanation: `${r.flakyCount} of ${r.itemsTotal} distinct items appear in only some runs${someRunsRange}.`,
			secondary:
				r.neverCount == null
					? `${r.stableCount} appear in every run · never-found count is unavailable without a reference.`
					: `${r.stableCount} appear in every run · ${r.neverCount}${referenceTotal == null ? "" : ` of ${referenceTotal}`} reference items were never found in any run.`,
			link: { label: "Open Issues: Flaky →", to: "?tab=issues&kind=flaky" },
		},
		{
			label: "Grouping similarity",
			termKey: "ari",
			value: groupingAvailable ? fmtScore(pr.ari.mean) : "n/a",
			meter: { kind: "ari", value: groupingAvailable ? pr.ari.mean : null },
			explanation: groupingAvailable
				? `How similarly items are grouped across ${pr.pairCount} completed-run ${pr.pairCount === 1 ? "pair" : "pairs"} (1.0 = identical${r.matchingRules?.partition?.clusterBy ? `, grouped by ${r.matchingRules.partition.clusterBy}` : ""}).`
				: "Grouping similarity is not available for this matrix.",
			secondary: groupingAvailable
				? `F1 ${fmtScore(pr.f1.mean)} · range ${fmtScore(pr.ari.min)}–${fmtScore(pr.ari.max)} · identical run pairs ${pr.exactPairs}/${pr.pairCount}.`
				: pr
					? "The partition report does not contain a usable grouping comparison."
					: "No partition report is available for this matrix.",
			link: { label: "Open Partition →", to: "?tab=partition" },
		},
	];
}
