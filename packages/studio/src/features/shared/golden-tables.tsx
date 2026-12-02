import {
	type Column,
	DataTable,
	GlossaryTerm,
	KpiStrip,
	ScoreBar,
	Section,
} from "@/components/core";
import { TONE_BADGE_SOFT } from "@/components/core";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { fmtPct, fmtRatio } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { GoldenItem, RunGoldenReport } from "@aqven/shared";
/**
 * Golden breakdown tables (§1.5, RU Golden tab + MX Raw values):
 * GoldenStatCards — 3 flat stat cards Missing/Run-only/Moved (R18/R24,
 * no nested outline, no coverage/ARI duplication — those live in the header).
 * GoldenItemsTable — reference preview + INLINE full access (R68).
 * FieldCoverageTable — per-field coverage, always visible, weakest badge.
 * RunOnlyTable — INLINE section (R35): showing 4 of N + Show all/Collapse,
 * never hidden behind a button. Threshold comes from the caller's field
 * rules (data).
 */
import { useState } from "react";

/* ---------- GoldenStatCards (R18) ---------- */

export function GoldenStatCards({
	report,
	itemsBreakdown,
}: { report: RunGoldenReport; itemsBreakdown?: string }) {
	const t = report.totals;
	const p = report.partition;
	const nearMisses = t.runOnlyLinked;
	return (
		<KpiStrip
			kpis={[
				{
					label: "Missing from run",
					value: t.missing,
					meter: {
						kind: "ratio",
						value: t.golden > 0 ? t.missing / t.golden : null,
					},
					secondary: "reference items no run item passes the full rule for",
				},
				{
					label: "Run-only",
					value: `${t.runOnlyClusters} clusters`,
					meter: {
						kind: "ratio",
						value:
							t.runOnlyClusters > 0 ? nearMisses / t.runOnlyClusters : null,
					},
					secondary: `${nearMisses} of ${t.runOnlyClusters} are near-misses of missing reference rows, not new items`,
				},
				{
					label: "Items compared",
					termKey: "runItems",
					value: t.runItems,
					secondary:
						itemsBreakdown ??
						"stability items evaluated against reference",
				},
				{
					label: "Moved between groups",
					value: p ? p.moved.length : 0,
					meter: { kind: "ratio", value: null },
					secondary: p
						? `universe ${p.universeSize}, run ${p.runClusters} vs reference ${p.goldenClusters} clusters, F1 ${p.f1.toFixed(3)}`
						: "grouping comparison not computed",
				},
			]}
		/>
	);
}

/* ---------- GoldenItemsTable ---------- */

function itemColumns(matchedLabel: string): Column<GoldenItem>[] {
	return [
		{
			key: "name",
			label: "Reference item",
			render: (i) => <span className="text-xs font-medium">{i.name}</span>,
		},
		{
			key: "kind",
			label: "Kind",
			render: (i) => (
				<span className="text-xs text-secondary-foreground">{i.kind}</span>
			),
		},
		{
			key: "group",
			label: "Group",
			render: (i) => <span className="text-xs">{i.group}</span>,
		},
		{
			key: "matched",
			label: matchedLabel,
			render: (i) =>
				i.matched == null ? (
					<span className="text-xs text-muted-foreground">—</span>
				) : (
					<Badge
						variant="outline"
						className={cn(
							"h-5 px-2 text-[11px]",
							TONE_BADGE_SOFT[i.matched ? "success" : "warning"],
						)}
					>
						{i.matched ? "matched" : "not found"}
					</Badge>
				),
		},
	];
}

export function GoldenItemsTable({
	items,
	previewN = 8,
	matchedLabel = "In run",
}: { items: GoldenItem[]; previewN?: number; matchedLabel?: string }) {
	/* R68 (owner @52): full access is INLINE (RunOnlyTable pattern) — the
	   table grows in place with Show all (M)/Collapse, never a drawer. */
	const [expanded, setExpanded] = useState(false);
	if (items.length === 0) {
		return <p className="text-xs text-muted-foreground">No reference items.</p>;
	}
	return (
		<Section
			title={`Golden items (${items.length})`}
			actions={
				items.length > previewN ? (
					<Button
						size="xs"
						variant="outline"
						onClick={() => setExpanded((e) => !e)}
					>
						{expanded ? "Collapse" : `Show all (${items.length})`}
					</Button>
				) : undefined
			}
		>
			<DataTable
				columns={itemColumns(matchedLabel)}
				rows={expanded ? items : items.slice(0, previewN)}
				rowKey={(i) => i.id}
				stickyFirst
				total={items.length}
			/>
		</Section>
	);
}

/* ---------- FieldCoverageTable ---------- */

export function FieldCoverageTable({
	fields,
	rows,
}: {
	fields: RunGoldenReport["fields"];
	/** Report rows → per-field mean/min score, matrix-style (Mean J / Min J). */
	rows?: RunGoldenReport["rows"];
}) {
	if (fields.length === 0) return null;
	const fractions = fields.map((f) => (f.total > 0 ? f.passed / f.total : 1));
	const weakest = fractions.indexOf(Math.min(...fractions));
	/* Per-field scores derived from the persisted rows (no invented numbers). */
	const scoresOf = (field: string): number[] =>
		(rows ?? [])
			.flatMap((r) => r.fieldScores ?? [])
			.filter((fs) => fs.field === field && !fs.notApplicable)
			.map((fs) => fs.score);
	const meanOf = (field: string): number | null => {
		const s = scoresOf(field);
		return s.length > 0 ? s.reduce((a, b) => a + b, 0) / s.length : null;
	};
	const minOf = (field: string): number | null => {
		const s = scoresOf(field);
		return s.length > 0 ? Math.min(...s) : null;
	};
	/* Method + gate come from the field rule (data-first, never literals). */
	const methodOf = (f: RunGoldenReport["fields"][number]): string =>
		f.type === "exact"
			? "exact"
			: f.type === "features"
				? `cosine ≥ ${f.threshold}`
				: f.type;
	const termOf = (f: RunGoldenReport["fields"][number]): string =>
		f.type === "features" ? "stem" : "match";
	type F = RunGoldenReport["fields"][number];
	const columns: Column<F>[] = [
		{
			key: "field",
			label: "Field",
			render: (f) => (
				<span className="font-mono text-xs font-semibold">{f.field}</span>
			),
		},
		{
			key: "method",
			label: "Method · gate",
			render: (f) => (
				<GlossaryTerm
					termKey={termOf(f)}
					className="text-xs text-secondary-foreground"
				>
					{methodOf(f)}
				</GlossaryTerm>
			),
		},
		{
			key: "coverage",
			label: "Coverage",
			termKey: "coverage",
			render: (f) => {
				const frac = f.total > 0 ? f.passed / f.total : 1;
				return (
					<span className="inline-flex items-center gap-1.5 whitespace-nowrap">
						<span
							role="img"
							aria-label={`coverage ${f.passed} of ${f.total}`}
							className="relative block h-2 w-16 shrink-0 rounded-full"
							style={{
								background: "var(--chart-track)",
								boxShadow: "inset 0 0 0 1px var(--chart-track-border)",
							}}
						>
							<span
								className="absolute inset-y-0 left-0 rounded-full"
								style={{
									width: `${frac * 100}%`,
									background: frac >= 1 ? "var(--success)" : "var(--warning)",
								}}
							/>
						</span>
						<span className="text-xs tabular-nums">
							{f.passed}/{f.total} · {fmtPct(frac, 0)}
						</span>
					</span>
				);
			},
		},
		...(rows
			? ([
					{
						key: "mean",
						label: "Mean score",
						render: (f: F) => (
							<ScoreBar
								score={meanOf(f.field)}
								threshold={f.threshold}
								termKey={termOf(f)}
							/>
						),
					},
					{
						key: "min",
						label: "Min score",
						render: (f: F) => (
							<ScoreBar
								score={minOf(f.field)}
								threshold={f.threshold}
								termKey={termOf(f)}
							/>
						),
					},
				] as Column<F>[])
			: []),
		{
			key: "note",
			label: "Note",
			render: (f) => {
				const i = fields.indexOf(f);
				if (i === weakest && fractions[i] < 1) {
					return (
						<Badge
							variant="outline"
							className={cn("h-5 px-2 text-[11px]", TONE_BADGE_SOFT.warning)}
						>
							weakest
						</Badge>
					);
				}
				return (
					<span className="text-xs text-secondary-foreground">
						{f.missing === 0 ? "all found" : `${f.missing} missing`}
					</span>
				);
			},
		},
	];
	return (
		<Section
			title="Field coverage"
			subtitle="per-field gate, coverage and score spread from the saved report — same metrics as the matrix Fields view"
		>
			<DataTable
				columns={columns}
				rows={fields}
				rowKey={(f) => f.field}
				size="sm"
			/>
		</Section>
	);
}

/* ---------- RunOnlyTable (R35 inline) ---------- */

export type RunOnlyRow = {
	value: string;
	nearest?: string | null;
	score?: number | null;
	/** Gated field scores that DECIDED the near-miss (raw cosine ≠ gate). */
	gated?: {
		field: string;
		score: number;
		threshold: number;
		passed: boolean;
	}[];
};

export function RunOnlyTable({
	rows,
	threshold,
	title = "Run-only values",
	subtitle = "values present in runs but absent from the reference",
	previewN = 4,
}: {
	rows: RunOnlyRow[];
	/** gate threshold from the probe field rules (data, not a literal). */
	threshold: number;
	title?: string;
	subtitle?: string;
	previewN?: number;
}) {
	const [expanded, setExpanded] = useState(false);
	if (rows.length === 0) {
		return (
			<Section title={title} subtitle={subtitle}>
				<p className="text-xs text-muted-foreground">No run-only values.</p>
			</Section>
		);
	}
	const shown = expanded ? rows : rows.slice(0, previewN);
	const hasGated = rows.some((r) => r.gated && r.gated.length > 0);
	const columns: Column<RunOnlyRow>[] = [
		{
			key: "value",
			label: "Run-only",
			render: (r) => <span className="text-xs font-medium">{r.value}</span>,
		},
		{
			key: "nearest",
			label: "Nearest reference",
			render: (r) =>
				r.nearest ? (
					<span className="text-xs">{r.nearest}</span>
				) : (
					<span className="text-xs text-muted-foreground">—</span>
				),
		},
		{
			key: "score",
			label: "Raw cosine",
			render: (r) =>
				r.nearest && r.score != null ? (
					<ScoreBar score={r.score} threshold={threshold} />
				) : (
					<span className="text-xs text-secondary-foreground">new item</span>
				),
		},
		/* Both scores visible (§5.3): raw cosine can pass while the AND-gate
		   fails — showing only one makes the match look like a bug. */
		...(hasGated
			? [
					{
						key: "gated",
						label: "Gated score",
						render: (r: RunOnlyRow) => {
							const failed = (r.gated ?? []).filter((g) => !g.passed);
							if (failed.length === 0)
								return <span className="text-xs text-muted-foreground">—</span>;
							return (
								<span className="flex flex-col gap-1">
									{failed.map((g) => (
										<span key={g.field} className="flex items-center gap-1.5">
											<span className="font-mono text-[10px] text-muted-foreground">
												{g.field}
											</span>
											<ScoreBar score={g.score} threshold={g.threshold} />
										</span>
									))}
								</span>
							);
						},
					} as Column<RunOnlyRow>,
				]
			: []),
	];
	return (
		<Section
			title={
				<>
					{title}{" "}
					<Badge
						variant="outline"
						className="ml-1 h-5 px-2 text-[11px] tabular-nums"
					>
						{rows.length}
					</Badge>
				</>
			}
			subtitle={subtitle}
			actions={
				rows.length > previewN ? (
					<Button
						size="xs"
						variant="outline"
						onClick={() => setExpanded((e) => !e)}
					>
						{expanded ? "Collapse" : `Show all (${rows.length})`}
					</Button>
				) : undefined
			}
		>
			<DataTable
				columns={columns}
				rows={shown}
				rowKey={(r) => r.value}
				stickyFirst
				size="sm"
				total={rows.length}
			/>
		</Section>
	);
}

/** Coverage fraction helper for stat meters. */
export function coveragePct(matched: number, total: number): string {
	return total > 0 ? fmtPct(matched / total) : "—";
}

/** Ratio display re-export for golden screens. */
export { fmtRatio };
