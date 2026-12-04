import {
	type Column,
	DataTable,
	FilterChips,
	KpiStrip,
	MediaValue,
	NaBadge,
	ScoreBar,
	Section,
	StructuredComparisonCell,
	StructuredValueCell,
	TONE_BADGE_SOFT,
	Tip,
	formatFieldValueText,
	isStructuredFieldValue,
	renderOptionalScoreBar,
	stripNullishDeep,
	summarizeStructuredItem,
} from "@/components/core";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { fmtPct, fmtRatio, fmtScore } from "@/lib/format";
import { ratioTone } from "@/lib/tones";
import { cn } from "@/lib/utils";
import type {
	ContentDescriptor,
	GoldenItem,
	GoldenTargets,
	RunGoldenReport,
} from "@aqven/shared";
/**
 * Golden breakdown tables (§1.5, RU Golden tab + MX Raw values):
 * - GoldenStatCards: Precision, F1, Missing, Run-only (Near-misses vs Unlinked extras),
 *   Items compared, and Moved between clusters.
 * - ConfusionMatricesSection: automatic Reference × Run confusion matrix per
 *   non-identity exact field.
 * - GoldenItemsTable: data-first per-field reference & run comparison + <MediaValue>
 *   + full-domain filter support (chips ≤12 values, Select >12 values).
 * - FieldCoverageTable: per-field coverage & score spread from contract rules.
 * - RunOnlyTable: inline section with ×count badge and all nearestOf entries.
 */
import { useState } from "react";

/* ---------- GoldenStatCards ---------- */

export function computeGoldenPrecisionAndF1(
	totals: RunGoldenReport["totals"],
): {
	recall: number | null;
	precision: number | null;
	f1: number | null;
	denomRun: number;
	unlinked: number;
} {
	const recall = totals.golden > 0 ? totals.matched / totals.golden : null;
	const denomRun =
		totals.runItems > 0
			? totals.runItems
			: totals.matched + totals.runOnlyClusters;
	const precision =
		totals.precision !== undefined
			? totals.precision
			: denomRun > 0
				? totals.matched / denomRun
				: null;
	const f1 =
		totals.f1 !== undefined
			? totals.f1
			: precision != null && recall != null
				? precision + recall > 0
					? (2 * precision * recall) / (precision + recall)
					: 0
				: null;
	const unlinked =
		totals.unlinkedRunOnly ??
		Math.max(0, totals.runOnlyClusters - totals.runOnlyLinked);
	return { recall, precision, f1, denomRun, unlinked };
}

/**
 * Concise <= 18-char gate summary for table column headers (e.g. "exact",
 * "cosine ≥ 0.85", "features ≥ 0.85", "alias ≥ 0.85"). Full rule goes into <Tip>.
 */
export function shortFieldGateLabel(
	f: Pick<
		RunGoldenReport["fields"][number],
		"type" | "threshold" | "rule" | "method"
	>,
): string {
	if (f.type === "exact") return "exact";
	const rawMethod = f.method?.trim();
	let word: string;
	if (rawMethod && !/\s/.test(rawMethod) && rawMethod.length <= 9) {
		word = rawMethod.toLowerCase();
	} else if (
		f.type === "embedding" ||
		(f.rule && /\bcosine\b/i.test(f.rule) && f.type !== "features")
	) {
		word = "cosine";
	} else {
		word = f.type.slice(0, 9);
	}
	const out = f.threshold < 1 ? `${word} ≥ ${f.threshold}` : word;
	return out.length <= 18 ? out : f.threshold < 1 ? `≥ ${f.threshold}` : "gate";
}

export function GoldenRulesBanner({ report }: { report: RunGoldenReport }) {
	const t = report.totals;
	const identityLabel = report.identitySource ?? report.resolvedIdentity;
	const scoringTip = (
		<span className="block space-y-1">
			<strong className="block font-semibold text-accent">
				How 1-to-1 scoring works
			</strong>
			{identityLabel && (
				<span className="block font-mono text-[11px] text-foreground">
					Identity: {identityLabel}
				</span>
			)}
			<span className="block">
				Each reference item is matched 1-to-1 (bipartite) to at most one run
				item. Every applicable field gate must pass simultaneously; fields
				marked <code className="font-mono">n/a</code> are skipped without
				penalty.
			</span>
			<span className="block text-muted-foreground">
				Hover any metric title below to inspect its live plugged-in formula.
			</span>
		</span>
	);

	return (
		<div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 rounded-lg border border-border/70 bg-card/60 px-3.5 py-2 text-xs">
			<div className="flex flex-wrap items-center gap-1.5">
				<span className="text-secondary-foreground">
					Matched 1-to-1 across {report.fields.length}{" "}
					{report.fields.length === 1 ? "field" : "fields"}:
				</span>
				{report.fields.map((f) => {
					const fullRule = fieldMethodLabel(f);
					const tipDetails = [
						fullRule ? `Rule: ${fullRule}` : null,
						f.method && f.method !== fullRule ? `Method: ${f.method}` : null,
						f.threshold < 1 ? `Gate: ≥ ${f.threshold}` : null,
					]
						.filter(Boolean)
						.join(" · ");
					const chip = (
						<Badge
							variant="outline"
							className="h-5 gap-1 px-2 text-[11px] font-normal"
						>
							<span className="font-mono font-medium text-foreground">
								{f.field}
							</span>
							{f.type !== "exact" && (
								<span className="text-secondary-foreground tabular-nums">
									{f.threshold < 1
										? `≥ ${f.threshold}`
										: shortFieldGateLabel(f)}
								</span>
							)}
						</Badge>
					);
					if (!tipDetails) {
						return <span key={f.field}>{chip}</span>;
					}
					return (
						<Tip key={f.field} content={tipDetails}>
							{/* biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor */}
							<span tabIndex={0} className="inline-flex cursor-help">
								{chip}
							</span>
						</Tip>
					);
				})}
			</div>
			<div className="flex flex-wrap items-center gap-2.5 text-[11px] text-muted-foreground">
				<span className="tabular-nums">
					{t.golden} reference · {t.runItems} run items
				</span>
				<Tip content={scoringTip}>
					<span
						// biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor
						tabIndex={0}
						className="cursor-help font-medium text-accent underline decoration-dotted decoration-current/55 underline-offset-3"
					>
						How scoring works
					</span>
				</Tip>
			</div>
		</div>
	);
}

export function GoldenStatCards({
	report,
	targets,
	itemsBreakdown,
}: {
	report: RunGoldenReport;
	targets?: GoldenTargets;
	itemsBreakdown?: string;
}) {
	const t = report.totals;
	const p = report.partition;
	const nearMisses = t.runOnlyLinked;
	const { recall, precision, f1, denomRun, unlinked } =
		computeGoldenPrecisionAndF1(t);
	const clusterLabel = p?.clusterBy || "cluster";
	return (
		<KpiStrip
			kpis={[
				{
					label: "Precision",
					termKey: "precision",
					formula: `Precision = matched / runItems = ${t.matched} / ${denomRun} = ${precision != null ? fmtPct(precision, 1) : "n/a"}`,
					value: precision != null ? fmtPct(precision, 1) : "n/a",
					meter: {
						kind: "ratio",
						value: precision,
						threshold: targets?.precision,
					},
					secondary:
						precision != null
							? `${t.matched} of ${denomRun} run items matched`
							: "no stability items produced",
				},
				{
					label: "F1",
					termKey: "goldenF1",
					formula: `F1 = 2·P·R / (P + R) = ${f1 != null ? fmtScore(f1, 3) : "n/a"} (Recall = ${t.matched}/${t.golden} = ${recall != null ? fmtPct(recall, 1) : "n/a"})`,
					value: f1 != null ? fmtScore(f1, 3) : "n/a",
					meter: {
						kind: "ratio",
						value: f1,
						threshold: targets?.f1,
					},
					secondary: `recall ${recall != null ? fmtPct(recall, 1) : "—"} · precision ${precision != null ? fmtPct(precision, 1) : "—"}`,
				},
				{
					label: "Missing from run",
					termKey: "missingFromRun",
					formula: `Missing = reference − matched = ${t.golden} − ${t.matched} = ${t.missing}`,
					value: t.missing,
					meter: {
						kind: "ratio",
						value: t.golden > 0 ? t.missing / t.golden : null,
					},
					secondary: `${t.missing} of ${t.golden} reference items unmatched`,
				},
				{
					label: "Run-only",
					termKey: "runOnly",
					formula: `Run-only = ${nearMisses} near-misses + ${unlinked} unlinked extras = ${t.runOnlyClusters}`,
					value: `${t.runOnlyClusters} clusters`,
					meter: {
						kind: "ratio",
						value:
							t.runOnlyClusters > 0 ? nearMisses / t.runOnlyClusters : null,
					},
					secondary: `${nearMisses} near-misses · ${unlinked} unlinked extras`,
				},
				{
					label: "Items compared",
					termKey: "runItems",
					formula: `Compared = ${t.runItems} run items vs ${t.golden} reference items`,
					value: t.runItems,
					secondary:
						itemsBreakdown ?? `${t.runItems} run vs ${t.golden} reference`,
				},
				...(p != null
					? [
							{
								label: `Moved (${clusterLabel})`,
								termKey: "movedCluster",
								formula: `Moved = ${p.moved.length} of ${p.universeSize} matched items changed ${clusterLabel}`,
								value: p.moved.length,
								meter: { kind: "ratio" as const, value: null },
								secondary: `${p.runClusters} run vs ${p.goldenClusters} reference clusters (${p.universeSize} matched)`,
							},
						]
					: []),
			]}
		/>
	);
}

/* ---------- ConfusionMatricesSection ---------- */

export type ConfusionMatrixView = NonNullable<
	RunGoldenReport["confusionMatrices"]
>[number];

export function deriveConfusionMatrices(
	report: RunGoldenReport,
): ConfusionMatrixView[] {
	if (report.confusionMatrices && report.confusionMatrices.length > 0) {
		return report.confusionMatrices;
	}
	const allRows = report.rows;
	if (allRows.length === 0) return [];
	const out: ConfusionMatrixView[] = [];

	for (const f of report.fields) {
		if (f.type !== "exact") continue;
		if (
			allRows.some(
				(r) =>
					isStructuredFieldValue(r.goldenFields?.[f.field]) ||
					isStructuredFieldValue(r.candidateFields?.[f.field]),
			)
		) {
			continue;
		}
		if (report.fields.length > 1) {
			const duplicatesAnchor = allRows.every((r) => {
				const gv = formatGoldenFieldValue(r.goldenFields?.[f.field]);
				const cv = formatGoldenFieldValue(r.candidateFields?.[f.field]);
				return gv === r.goldenText && (!r.matched || cv === r.goldenText);
			});
			if (duplicatesAnchor) continue;
		}
		const pairs: [string, string][] = [];
		const labelSet = new Set<string>();
		for (const r of allRows) {
			const gv = formatGoldenFieldValue(r.goldenFields?.[f.field]);
			const cv = formatGoldenFieldValue(r.candidateFields?.[f.field]);
			if (gv == null || cv == null) continue;
			labelSet.add(gv);
			labelSet.add(cv);
			pairs.push([gv, cv]);
		}
		const labels = [...labelSet];
		if (labels.length < 2 || labels.length > 12 || pairs.length === 0) continue;
		const indexByLabel = new Map(labels.map((l, idx) => [l, idx]));
		const matrix = Array.from({ length: labels.length }, () =>
			Array.from({ length: labels.length }, () => 0),
		);
		for (const [gv, cv] of pairs) {
			const gi = indexByLabel.get(gv);
			const ci = indexByLabel.get(cv);
			if (gi !== undefined && ci !== undefined && matrix[gi]) {
				matrix[gi][ci] = (matrix[gi][ci] ?? 0) + 1;
			}
		}
		out.push({ field: f.field, labels, matrix });
	}
	return out;
}

export function ConfusionMatricesSection({
	report,
}: { report: RunGoldenReport }) {
	const matrices = deriveConfusionMatrices(report);
	if (matrices.length === 0) return null;

	return (
		<div className="space-y-[var(--sp-4)]">
			{matrices.map((cm) => {
				const rowTotals = cm.matrix.map((row) =>
					row.reduce((sum, n) => sum + n, 0),
				);
				const grandTotal = rowTotals.reduce((sum, n) => sum + n, 0);
				const diagonal = cm.labels.reduce(
					(sum, _, idx) => sum + (cm.matrix[idx]?.[idx] ?? 0),
					0,
				);
				const agreement = grandTotal > 0 ? diagonal / grandTotal : null;
				return (
					<Section
						key={cm.field}
						title={
							<>
								Confusion matrix — <span className="font-mono">{cm.field}</span>
							</>
						}
						subtitle={`Reference (rows) × Run (columns)${agreement != null ? ` · exact agreement ${fmtPct(agreement, 1)} (${diagonal}/${grandTotal})` : ""}`}
					>
						<div className="overflow-x-auto rounded-lg border border-border bg-card">
							<table className="w-full border-collapse text-xs">
								<thead>
									<tr className="border-b border-border bg-muted/40">
										<th className="px-3 py-2 text-left font-mono text-[11px] text-muted-foreground">
											Reference \ Run
										</th>
										{cm.labels.map((label) => (
											<th
												key={label}
												className="px-3 py-2 text-right font-mono text-[11px]"
											>
												{label}
											</th>
										))}
										<th className="px-3 py-2 text-right text-[11px] text-muted-foreground">
											Total
										</th>
									</tr>
								</thead>
								<tbody>
									{cm.labels.map((rowLabel, ri) => (
										<tr
											key={rowLabel}
											className="border-b border-border/60 last:border-b-0"
										>
											<th className="px-3 py-1.5 text-left font-mono text-[11px] font-semibold">
												{rowLabel}
											</th>
											{cm.labels.map((colLabel, ci) => {
												const count = cm.matrix[ri]?.[ci] ?? 0;
												const isDiag = ri === ci;
												return (
													<td
														key={colLabel}
														style={
															count > 0
																? {
																		background: isDiag
																			? "color-mix(in srgb, var(--success) 18%, var(--card))"
																			: "color-mix(in srgb, var(--warning) 18%, var(--card))",
																	}
																: undefined
														}
														className={cn(
															"px-3 py-1.5 text-right font-mono tabular-nums",
															count === 0
																? "text-muted-foreground"
																: isDiag
																	? "font-semibold text-success"
																	: "font-semibold text-warning",
														)}
													>
														{count}
													</td>
												);
											})}
											<td className="px-3 py-1.5 text-right font-mono text-muted-foreground tabular-nums">
												{rowTotals[ri] ?? 0}
											</td>
										</tr>
									))}
								</tbody>
							</table>
						</div>
					</Section>
				);
			})}
		</div>
	);
}

/* ---------- Data-first field helpers & GoldenItemsTable ---------- */

export { isStructuredFieldValue, stripNullishDeep, summarizeStructuredItem };

export function formatGoldenFieldValue(value: unknown): string | null {
	return formatFieldValueText(value);
}

export function fieldMethodLabel(
	f: Pick<
		RunGoldenReport["fields"][number],
		"type" | "threshold" | "rule" | "method"
	>,
): string {
	if (f.rule) return f.rule;
	if (f.method) return f.method;
	if (f.type === "exact") return "exact";
	return f.threshold < 1 ? `${f.type} ≥ ${f.threshold}` : f.type;
}

export function renderGoldenFieldComparisonCell(
	r: RunGoldenReport["rows"][number],
	f: Pick<
		RunGoldenReport["fields"][number],
		"field" | "type" | "threshold" | "content"
	>,
	baseRef?: string,
) {
	const fs = (r.fieldScores ?? []).find((entry) => entry.field === f.field);
	const rawG = r.goldenFields?.[f.field];
	const rawC = r.candidateFields?.[f.field];
	const gtxt = formatGoldenFieldValue(rawG);
	const ctxt = formatGoldenFieldValue(rawC);
	const structured =
		!f.content &&
		(isStructuredFieldValue(rawG) || isStructuredFieldValue(rawC));

	const renderVal = (raw: unknown, txt: string | null) =>
		f.content && raw != null && raw !== "" ? (
			<MediaValue
				value={raw}
				descriptor={f.content}
				variant="cell"
				baseRef={baseRef}
			/>
		) : (
			<span>{txt ?? "—"}</span>
		);

	if (!fs || fs.notApplicable) {
		if (structured && isStructuredFieldValue(rawG)) {
			return <StructuredValueCell value={rawG} notApplicable />;
		}
		return (
			<span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
				{renderVal(rawG, gtxt)}
				<NaBadge reason="skipped as not applicable" />
			</span>
		);
	}
	if (structured) {
		return (
			<StructuredComparisonCell
				goldenValue={rawG}
				runValue={rawC}
				same={gtxt === ctxt}
				passed={fs.passed}
				scoreBar={renderOptionalScoreBar(
					f.type !== "exact",
					fs.score,
					fs.threshold,
				)}
			/>
		);
	}
	if (f.type === "exact") {
		if (fs.passed && gtxt === ctxt) {
			if (f.content && rawG != null && rawG !== "") {
				return renderVal(rawG, gtxt);
			}
			return (
				<Badge variant="outline" className="h-5 px-2 font-mono text-[11px]">
					{gtxt ?? "—"}
				</Badge>
			);
		}
		return (
			<span className="inline-flex flex-wrap items-center gap-1 text-xs">
				<span className="font-medium">{renderVal(rawG, gtxt)}</span>
				<span className="text-muted-foreground"> ↔ </span>
				<span className={cn(!fs.passed && "text-warning")}>
					{renderVal(rawC, ctxt)}
				</span>
			</span>
		);
	}
	if (gtxt === ctxt) {
		return (
			<span className="flex flex-col gap-1">
				<span className="text-xs font-medium">{renderVal(rawG, gtxt)}</span>
				<ScoreBar
					score={fs.score}
					threshold={fs.threshold}
					showThreshold={false}
				/>
			</span>
		);
	}
	return (
		<span className="flex flex-col gap-1">
			<span className="inline-flex flex-wrap items-center gap-1 text-xs">
				<span className="font-medium">{renderVal(rawG, gtxt)}</span>
				<span className="text-muted-foreground"> ↔ </span>
				<span
					className={cn(
						!fs.passed ? "text-warning" : "text-secondary-foreground",
					)}
				>
					{renderVal(rawC, ctxt)}
				</span>
			</span>
			<ScoreBar
				score={fs.score}
				threshold={fs.threshold}
				showThreshold={false}
			/>
		</span>
	);
}

const RESERVED_ITEM_KEYS = new Set(["id", "name", "fields", "matched"]);

/** Derive displayable field keys directly from GoldenItem payloads (never hardcoded). */
export function deriveGoldenItemFieldKeys(items: GoldenItem[]): string[] {
	const hasStructuredFields = items.some(
		(i) => i.fields && Object.keys(i.fields).length > 0,
	);
	if (hasStructuredFields) {
		const seen = new Set<string>();
		for (const item of items) {
			for (const [k, v] of Object.entries(item.fields ?? {})) {
				if (formatGoldenFieldValue(v) != null) seen.add(k);
			}
		}
		const allKeys = [...seen];
		return allKeys.filter((key) => {
			if (allKeys.length <= 1) return true;
			const identicalToName = items.every((item) => {
				const fv = formatGoldenFieldValue(item.fields?.[key]);
				return fv == null || fv === item.name;
			});
			return !identicalToName;
		});
	}
	/* Legacy objects without `fields` map: inspect extra keys dynamically. */
	const extra = new Set<string>();
	for (const item of items) {
		for (const [k, v] of Object.entries(item as Record<string, unknown>)) {
			if (RESERVED_ITEM_KEYS.has(k)) continue;
			const txt = formatGoldenFieldValue(v);
			if (txt != null && txt !== "—") extra.add(k);
		}
	}
	return [...extra];
}

export function getGoldenItemFieldRaw(item: GoldenItem, key: string): unknown {
	if (item.fields && key in item.fields) {
		return item.fields[key];
	}
	return (item as Record<string, unknown>)[key];
}

export function getGoldenItemFieldText(item: GoldenItem, key: string): string {
	return formatGoldenFieldValue(getGoldenItemFieldRaw(item, key)) ?? "—";
}

function itemColumns(
	items: GoldenItem[],
	matchedLabel: string,
	fieldContent?: Record<string, ContentDescriptor>,
	baseRef?: string,
): Column<GoldenItem>[] {
	const fieldKeys = deriveGoldenItemFieldKeys(items);
	return [
		{
			key: "name",
			label: "Reference item",
			render: (i) => <span className="text-xs font-medium">{i.name}</span>,
		},
		...fieldKeys.map((fieldKey): Column<GoldenItem> => {
			const desc = fieldContent?.[fieldKey];
			return {
				key: `field:${fieldKey}`,
				label: fieldKey,
				render: (i) => {
					const raw = getGoldenItemFieldRaw(i, fieldKey);
					if (desc && raw != null && raw !== "") {
						return (
							<MediaValue
								value={raw}
								descriptor={desc}
								variant="cell"
								baseRef={baseRef}
							/>
						);
					}
					if (isStructuredFieldValue(raw)) {
						return <StructuredValueCell value={raw} />;
					}
					return (
						<span className="text-xs text-secondary-foreground">
							{getGoldenItemFieldText(i, fieldKey)}
						</span>
					);
				},
			};
		}),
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
	report,
	fieldContent,
	baseRef,
	previewN = 12,
	matchedLabel = "In run",
}: {
	items: GoldenItem[];
	/** When present, renders per-field golden ↔ run comparison + scores for every row. */
	report?: RunGoldenReport;
	fieldContent?: Record<string, ContentDescriptor>;
	baseRef?: string;
	previewN?: number;
	matchedLabel?: string;
}) {
	const [expanded, setExpanded] = useState(false);
	const [filters, setFilters] = useState<Record<string, string[]>>({});
	const effectiveBaseRef = report?.goldenTarget ?? baseRef;

	if (report && report.rows.length > 0) {
		const allRows = report.rows;
		const chipGroups: {
			id: string;
			label: string;
			single: boolean;
			items: { id: string; label: string }[];
		}[] = [];
		const selectGroups: {
			id: string;
			field: string;
			items: { id: string; label: string }[];
		}[] = [];

		if (report.totals.matched > 0 && report.totals.missing > 0) {
			chipGroups.push({
				id: "__match",
				label: "Status",
				single: true,
				items: [
					{ id: "all", label: `All (${allRows.length})` },
					{ id: "matched", label: `matched (${report.totals.matched})` },
					{ id: "missing", label: `not found (${report.totals.missing})` },
				],
			});
		}

		const visibleFields = report.fields.filter((f) => {
			if (report.fields.length <= 1 || f.type !== "exact") return true;
			const duplicatesAnchor = allRows.every((r) => {
				const gv = formatGoldenFieldValue(r.goldenFields?.[f.field]);
				const cv = formatGoldenFieldValue(r.candidateFields?.[f.field]);
				return gv === r.goldenText && (!r.matched || cv === r.goldenText);
			});
			return !duplicatesAnchor;
		});

		const filterableFieldNames: string[] = [];
		for (const f of visibleFields) {
			if (f.type !== "exact") continue;
			if (
				allRows.some((r) => isStructuredFieldValue(r.goldenFields?.[f.field]))
			) {
				continue;
			}
			const counts = new Map<string, number>();
			for (const r of allRows) {
				const val = formatGoldenFieldValue(r.goldenFields?.[f.field]);
				if (val != null) counts.set(val, (counts.get(val) ?? 0) + 1);
			}
			if (counts.size < 2) continue;
			filterableFieldNames.push(f.field);
			const options = [
				{ id: "all", label: `All (${allRows.length})` },
				...[...counts.entries()].map(([val, count]) => ({
					id: val,
					label: `${val} (${count})`,
				})),
			];
			if (counts.size <= 12) {
				chipGroups.push({
					id: `field:${f.field}`,
					label: f.field,
					single: true,
					items: options,
				});
			} else {
				selectGroups.push({
					id: `field:${f.field}`,
					field: f.field,
					items: options,
				});
			}
		}

		const filteredRows = allRows.filter((r) => {
			const matchSel = filters.__match?.[0] ?? "all";
			if (matchSel === "matched" && !r.matched) return false;
			if (matchSel === "missing" && r.matched) return false;
			for (const fieldName of filterableFieldNames) {
				const sel = filters[`field:${fieldName}`]?.[0] ?? "all";
				if (sel !== "all") {
					const val = formatGoldenFieldValue(r.goldenFields?.[fieldName]);
					if (val !== sel) return false;
				}
			}
			return true;
		});

		const hasUnmatched = filteredRows.some((r) => !r.matched);
		type Row = RunGoldenReport["rows"][number];
		const reportColumns: Column<Row>[] = [
			{
				key: "goldenText",
				label: "Reference item",
				render: (r) => (
					<span className="text-xs font-medium">{r.goldenText}</span>
				),
			},
			...visibleFields.map((f): Column<Row> => {
				const mergedField = {
					...f,
					content: f.content ?? fieldContent?.[f.field],
				};
				const shortGate = shortFieldGateLabel(f);
				const fullRule = fieldMethodLabel(f);
				return {
					key: `field:${f.field}`,
					label: (
						<span className="whitespace-nowrap">
							<span className="font-mono font-semibold text-foreground">
								{f.field}
							</span>
							<span className="ml-1 font-normal text-muted-foreground">
								· {shortGate}
							</span>
						</span>
					),
					tip: `${f.field} — ${fullRule}`,
					render: (r) =>
						renderGoldenFieldComparisonCell(r, mergedField, effectiveBaseRef),
				};
			}),
			...(hasUnmatched
				? ([
						{
							key: "candidate",
							label: "Run item",
							render: (r: Row) => (
								<span className="text-xs">{r.candidateText ?? "—"}</span>
							),
						},
					] as Column<Row>[])
				: []),
			{
				key: "matched",
				label: matchedLabel,
				render: (r) => (
					<Badge
						variant="outline"
						className={cn(
							"h-5 px-2 text-[11px]",
							TONE_BADGE_SOFT[r.matched ? "success" : "warning"],
						)}
					>
						{r.matched ? "matched" : "not found"}
					</Badge>
				),
			},
		];

		const activeChipValue: Record<string, string[]> = {};
		for (const g of chipGroups) {
			activeChipValue[g.id] = [filters[g.id]?.[0] ?? "all"];
		}

		return (
			<Section
				title={`Golden items (${filteredRows.length === allRows.length ? allRows.length : `${filteredRows.length} of ${allRows.length}`})`}
				subtitle="Reference value ↔ run value per declared field; n/a marks fields skipped as not applicable by the probe's comparison rules."
				actions={
					filteredRows.length > previewN ? (
						<Button
							size="xs"
							variant="outline"
							onClick={() => setExpanded((e) => !e)}
						>
							{expanded ? "Collapse" : `Show all (${filteredRows.length})`}
						</Button>
					) : undefined
				}
			>
				{(chipGroups.length > 0 || selectGroups.length > 0) && (
					<div className="flex flex-wrap items-center gap-3">
						{chipGroups.length > 0 && (
							<FilterChips
								groups={chipGroups}
								value={activeChipValue}
								onChange={(next) =>
									setFilters((prev) => ({ ...prev, ...next }))
								}
							/>
						)}
						{selectGroups.map((sg) => {
							const currentVal = filters[sg.id]?.[0] ?? "all";
							return (
								<div key={sg.id} className="flex items-center gap-1.5 text-xs">
									<span className="font-mono text-[11px] text-muted-foreground">
										{sg.field}:
									</span>
									<Select
										value={currentVal}
										onValueChange={(v) =>
											setFilters((prev) => ({ ...prev, [sg.id]: [v] }))
										}
									>
										<SelectTrigger
											aria-label={`Filter by ${sg.field}`}
											className="h-7 w-48 bg-muted text-xs"
										>
											<SelectValue />
										</SelectTrigger>
										<SelectContent>
											{sg.items.map((opt) => (
												<SelectItem
													key={opt.id}
													value={opt.id}
													className="text-xs"
												>
													{opt.label}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
								</div>
							);
						})}
					</div>
				)}
				<DataTable
					columns={reportColumns}
					rows={expanded ? filteredRows : filteredRows.slice(0, previewN)}
					rowKey={(r) => r.goldenId}
					stickyFirst
					size="sm"
					total={filteredRows.length}
				/>
			</Section>
		);
	}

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
				columns={itemColumns(
					items,
					matchedLabel,
					fieldContent,
					effectiveBaseRef,
				)}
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
	rows?: RunGoldenReport["rows"];
}) {
	if (fields.length === 0) return null;
	const fractions = fields.map((f) => (f.total > 0 ? f.passed / f.total : 1));
	const weakest = fractions.indexOf(Math.min(...fractions));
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
			render: (f) => {
				const full = fieldMethodLabel(f);
				const concise = full.length > 40 ? shortFieldGateLabel(f) : full;
				return (
					<Tip content={full}>
						<span
							// biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor
							tabIndex={0}
							className="cursor-help text-xs text-secondary-foreground underline decoration-dotted decoration-current/45 underline-offset-3"
						>
							{concise}
						</span>
					</Tip>
				);
			},
		},
		{
			key: "coverage",
			label: "Coverage",
			termKey: "coverage",
			render: (f) => {
				const frac = f.total > 0 ? f.passed / f.total : 1;
				const tone = ratioTone(frac, f.threshold);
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
									background: `var(--${tone})`,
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
								termKey="match"
								showThreshold={false}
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
								termKey="match"
								showThreshold={false}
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
				if (i === weakest && (fractions[i] ?? 1) < 1) {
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
			subtitle="per-field gate, coverage and score spread from the saved report"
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

/* ---------- RunOnlyTable ---------- */

export type RunOnlyRow = {
	value: string;
	count?: number;
	nearest?: string | null;
	score?: number | null;
	gated?: {
		field: string;
		score: number;
		threshold: number;
		passed: boolean;
	}[];
	nearestOf?: {
		goldenId: string;
		goldenText: string;
		score: number;
		failedFields: {
			field: string;
			score: number;
			threshold: number;
			passed: boolean;
		}[];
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
	const hasGated = rows.some(
		(r) =>
			(r.gated && r.gated.length > 0) ||
			r.nearestOf?.some((entry) => entry.failedFields.length > 0),
	);
	const columns: Column<RunOnlyRow>[] = [
		{
			key: "value",
			label: "Run-only",
			render: (r) => (
				<span className="inline-flex flex-wrap items-center gap-1.5">
					<span className="text-xs font-medium">{r.value}</span>
					{r.count != null && (
						<Badge
							variant="outline"
							className="h-4 px-1.5 font-mono text-[10px] tabular-nums"
						>
							×{r.count}
						</Badge>
					)}
				</span>
			),
		},
		{
			key: "nearest",
			label: "Nearest reference",
			render: (r) => {
				if (r.nearestOf && r.nearestOf.length > 0) {
					return (
						<span className="flex flex-col gap-1">
							{r.nearestOf.map((entry) => (
								<span key={entry.goldenId} className="text-xs">
									{entry.goldenText}
								</span>
							))}
						</span>
					);
				}
				return r.nearest ? (
					<span className="text-xs">{r.nearest}</span>
				) : (
					<span className="text-xs text-muted-foreground">—</span>
				);
			},
		},
		{
			key: "score",
			label: "Similarity",
			render: (r) => {
				if (r.nearestOf && r.nearestOf.length > 0) {
					return (
						<span className="flex flex-col gap-1">
							{r.nearestOf.map((entry) => (
								<ScoreBar
									key={entry.goldenId}
									score={entry.score}
									threshold={threshold}
								/>
							))}
						</span>
					);
				}
				return r.nearest && r.score != null ? (
					<ScoreBar score={r.score} threshold={threshold} />
				) : (
					<span className="text-xs text-secondary-foreground">new item</span>
				);
			},
		},
		...(hasGated
			? [
					{
						key: "gated",
						label: "Gated score",
						render: (r: RunOnlyRow) => {
							const groups =
								r.nearestOf && r.nearestOf.length > 0
									? r.nearestOf.map((entry) => ({
											key: entry.goldenId,
											failed: entry.failedFields.filter((g) => !g.passed),
										}))
									: [
											{
												key: "single",
												failed: (r.gated ?? []).filter((g) => !g.passed),
											},
										];
							const nonEmpty = groups.filter((g) => g.failed.length > 0);
							if (nonEmpty.length === 0)
								return <span className="text-xs text-muted-foreground">—</span>;
							return (
								<span className="flex flex-col gap-1.5">
									{nonEmpty.map((grp) => (
										<span key={grp.key} className="flex flex-col gap-1">
											{grp.failed.map((g) => (
												<span
													key={g.field}
													className="flex items-center gap-1.5"
												>
													<span className="font-mono text-[10px] text-muted-foreground">
														{g.field}
													</span>
													<ScoreBar score={g.score} threshold={g.threshold} />
												</span>
											))}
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
				rowKey={(r, idx) => `${r.value}#${idx}`}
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

export { fmtRatio };
