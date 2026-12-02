/**
 * Between-runs raw VALUE universe rows (owner @310/@321, R80): «в between
 * runs мы показываем все значения … и относительно этого смотрим». For a
 * SINGLE selected field, rows = the VALUE clusters of that field over ALL
 * reps (run-only values included), aligned by the derive's matcher gate —
 * NEVER entities, NEVER a golden or reference anchor. The first column is
 * the canonical (majority) value; rep columns carry the surface form in
 * that rep (null = absent); heat = presence fraction.
 *
 * «All» in Between runs is NOT this view: it shows entity-aligned matcher
 * clusters with multi-field cells (owner @318 — «чтобы были объекты для
 * сравнения»), reusing the byItem rows/columns. Vs golden keeps the
 * golden-keyed field-rows.ts path.
 *
 * The additive payload field `fieldsData.betweenValues` is persisted by the
 * matrix derive (lifecycle.ts), passed through by the mapper and carried by
 * the shared contract (StabilityReport.fieldsData.betweenValues).
 *
 * Pure + data-first so the mechanics are unit-testable without a DOM
 * (between-rows.test.ts). No hardcoded field literals.
 */
import type { StabilityReport } from "@aqven/shared";

export type BetweenValues = NonNullable<
	StabilityReport["fieldsData"]["betweenValues"]
>;
export type BetweenValueCluster = BetweenValues[string][number];
export type BetweenValueCell = BetweenValueCluster["cells"][number];

/** Read the additive between-runs universe off the persisted DTO.
 *  undefined = old payload (honest no-data + recompute hint in the UI). */
export function readBetweenValues(
	fd: StabilityReport["fieldsData"],
): BetweenValues | undefined {
	return fd.betweenValues;
}

export type BetweenRow = {
	/** Canonical (majority) value of the cluster — the first column. */
	value: string;
	present: number;
	runs: number;
	/** Presence fraction — the Between-runs heat (NOT a golden gate). */
	fraction: number;
	cells: BetweenValueCell[];
};

/** Which row universe the Raw values view shows (R80 routing, owner
 *  @310/@318): Between runs «All» = entity-aligned byItem rows (objects to
 *  compare — NEVER empty); a single field = the value-cluster universe
 *  (old payload without it → honest no-data); Vs golden = golden-keyed rows. */
export function betweenRawSource(opts: {
	view: string;
	mode: "between" | "golden";
	field: string;
	hasBetweenValues: boolean;
}): "byItem" | "values" | "golden" | "no-data" {
	if (opts.view === "byItem") return "byItem";
	if (opts.mode === "golden") return "golden";
	if (opts.field === "all") return "byItem";
	return opts.hasBetweenValues ? "values" : "no-data";
}

/** Value-cluster rows for ONE concrete field; undefined = the payload has
 *  no between-runs universe at all (old report → recompute, never invent).
 *  An unknown / empty field yields [] (honest no-results). */
export function buildBetweenRows(opts: {
	betweenValues: BetweenValues | undefined;
	field: string;
	search: string;
}): BetweenRow[] | undefined {
	const { betweenValues, field, search } = opts;
	if (!betweenValues) return undefined;
	const clusters = betweenValues[field] ?? [];
	return clusters
		.filter(
			(c) => !search || c.value.toLowerCase().includes(search.toLowerCase()),
		)
		.map((c) => {
			const present = c.cells.filter((cell) => cell.value != null).length;
			const runs = c.cells.length;
			return {
				value: c.value,
				present,
				runs,
				fraction: runs > 0 ? present / runs : 0,
				cells: c.cells,
			};
		});
}
