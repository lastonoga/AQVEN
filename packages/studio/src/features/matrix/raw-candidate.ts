/**
 * Vs-golden model output (owner @318/@321, R80): a Vs-golden cell ALWAYS
 * shows what the model returned in that rep — the matched value, or the
 * NEAREST CANDIDATE surface when the gate failed («лучшее значение такое-то,
 * но оно не подходит — показывать лучше, чем скрывать»). A failed gate is
 * value + warning score vs gate; only a rep with NO candidate at all is
 * honestly absent. The candidate comes from the SAME persisted run_golden
 * row as the gates (lifecycle.ts loadRunGoldenGates → mapper rawValues
 * cells.candidate, additive).
 *
 * The candidate is carried by the shared contract
 * (StabilityReport.fieldsData.rawValues[].cells[].candidate).
 */
import type { StabilityReport } from "@aqven/shared";

export type RawCell =
	StabilityReport["fieldsData"]["rawValues"][number]["cells"][number];

export type RawCandidate = NonNullable<RawCell["candidate"]>;

/** Read the additive candidate off a persisted raw cell (undefined = old
 *  payload without it — honest no-data, never invented). */
export function candidateOf(cell: RawCell): RawCandidate | undefined {
	return cell.candidate;
}

/** The value a Vs-golden cell displays: matched value when present, else the
 *  nearest candidate surface (fail NEVER hides the model output), else null
 *  = honestly absent (no candidate in that rep). */
export function goldenDisplayValue(cell: RawCell): string | null {
	return cell.value ?? candidateOf(cell)?.value ?? null;
}
