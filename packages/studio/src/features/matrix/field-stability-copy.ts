import type { FieldStability } from "@aqven/shared";

import { fmtPct, fmtScore } from "../../lib/format";

/** Visible axis copy + detailed algorithms. The numbers remain DTO-only. */
export const FIELD_AXIS_COPY = {
	betweenLabel: "Between runs",
	betweenCaption: "Average match among present pairs",
	betweenTip:
		"Between runs measures value similarity, NOT presence. For each item in a completed run, find its best-matching item in another run and record this field's score only when a match is present. Average across both directions and all completed-run pairs; the card shows 0–100%. Majority agreement is separate: for each entity, find the majority field value, calculate the share of runs carrying it, then average those shares across entities. No reference dataset is used.",
	goldenLabel: "Vs golden",
	goldenCaption: "Reference pass rate in present runs",
	goldenTip:
		"Vs golden measures reference quality, NOT between-run presence. The main percentage is the gate pass rate: saved reference-item × present-run comparisons whose field value passes the declared matching rule, divided by all such present comparisons. The secondary number averages the available rule scores; a missing score is not converted to zero. n/a means no reference is linked or no per-field gate results were saved.",
} as const;

export function fieldStabilityCopy(f: FieldStability, goldenBound: boolean) {
	const goldenNa = f.goldenPassRate == null;
	const goldenReason = goldenBound
		? "A reference dataset is linked, but per-field gate results were not saved for this report. Recompute the report to populate them."
		: "No reference dataset is linked to this matrix, so quality against the reference cannot be measured.";

	return {
		goldenNa,
		goldenReason,
		betweenMean: fmtPct(f.mean, 1),
		majority:
			f.majorityAgreement == null
				? "Majority-value share unavailable"
				: `${fmtPct(f.majorityAgreement, 1)} of runs have the majority value`,
		goldenPass: goldenNa ? "n/a" : fmtPct(f.goldenPassRate, 1),
		goldenDetail: goldenNa
			? goldenBound
				? "Reference checks not saved"
				: "No reference linked"
			: f.goldenMeanScore == null
				? "Average rule score unavailable"
				: `Average rule score ${fmtScore(f.goldenMeanScore, 3)}`,
		presence: `Between-run checks passed: ${fmtPct(f.presence, 1)}`,
	};
}
