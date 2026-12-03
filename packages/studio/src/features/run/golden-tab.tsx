import {
	type Column,
	DataTable,
	Section,
	StateBlock,
	TONE_BADGE_SOFT,
} from "@/components/core";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	ConfusionMatricesSection,
	FieldCoverageTable,
	GoldenItemsTable,
	GoldenRulesBanner,
	GoldenStatCards,
	RunOnlyTable,
	fieldMethodLabel,
	renderGoldenFieldComparisonCell,
	shortFieldGateLabel,
} from "@/features/shared/golden-tables";
import { cn } from "@/lib/utils";
/**
 * Run Golden tab (§1.5, R18/R24/R35): Precision/F1/Missing/Run-only/Moved
 * KPI strip, missing-from-run table, RunOnlyTable INLINE (with ×count + all
 * nearestOf entries), moved-between-clusters, ConfusionMatricesSection,
 * FieldCoverageTable, and GoldenItemsTable.
 */
import type { GoldenItem, RunDetail } from "@aqven/shared";

export function GoldenTab({
	run,
	onRecompute,
}: {
	run: RunDetail;
	onRecompute: () => void;
}) {
	const report = run.goldenReport;

	if (!run.golden.bound) {
		return (
			<StateBlock
				kind="no-reference"
				hint="No golden reference is bound to this probe — the Golden tab has nothing to compare against."
			/>
		);
	}
	if (!report) {
		return (
			<StateBlock
				kind={
					run.freshness?.state === "not_computed" ? "not_computed" : "empty"
				}
				title="Golden report not computed"
				hint="The run finished but no run_golden report is saved. Recompute is explicit — it never launches an LLM run."
				actions={
					<Button size="xs" variant="outline" onClick={onRecompute}>
						Recompute
					</Button>
				}
			/>
		);
	}

	const simGate =
		report.fields.find(
			(f) => f.type === "embedding" || f.type === "features",
		) ?? report.fields[0];
	const threshold = simGate?.threshold ?? 1;
	const baseRef = report.goldenTarget ?? run.golden.target;
	const missing = report.rows.filter((r) => !r.matched);
	const runOnlyRows = report.runOnly.map((r) => ({
		value: r.text,
		count: r.count,
		nearest: r.nearestOf[0]?.goldenText ?? null,
		score: r.nearestOf[0]?.score ?? null,
		gated: r.nearestOf[0]?.failedFields ?? [],
		nearestOf: r.nearestOf,
	}));
	const items: GoldenItem[] = run.golden.items
		? run.golden.items.map((i) => ({
				...i,
				matched:
					report.rows.find((r) => r.goldenId === i.id)?.matched ?? i.matched,
			}))
		: report.rows.map((r) => ({
				id: r.goldenId,
				name: r.goldenText,
				fields: r.goldenFields,
				matched: r.matched,
			}));

	const fieldColumns: Column<(typeof missing)[number]>[] = report.fields.map(
		(f) => {
			const mergedField = {
				...f,
				content: f.content ?? run.golden.fieldContent?.[f.field],
			};
			return {
				key: f.field,
				label: (
					<span className="whitespace-nowrap">
						<span className="font-mono font-semibold text-foreground">
							{f.field}
						</span>
						<span className="ml-1 font-normal text-muted-foreground">
							· {shortFieldGateLabel(f)}
						</span>
					</span>
				),
				tip: `${f.field} — ${fieldMethodLabel(f)}`,
				render: (r) => renderGoldenFieldComparisonCell(r, mergedField, baseRef),
			};
		},
	);
	const missingColumns: Column<(typeof missing)[number]>[] = [
		{
			key: "goldenText",
			label: "Reference item",
			render: (r) => (
				<span className="text-xs font-medium">{r.goldenText}</span>
			),
		},
		...fieldColumns,
		{
			key: "candidate",
			label: "Nearest run item",
			render: (r) => <span className="text-xs">{r.candidateText ?? "—"}</span>,
		},
		{
			key: "status",
			label: "Match",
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

	const moved = report.partition?.moved ?? [];
	const clusterLabel = report.partition?.clusterBy || "cluster";
	const zeroMismatches = missing.length === 0 && runOnlyRows.length === 0;

	return (
		<div className="space-y-[var(--sp-5)]">
			<GoldenRulesBanner report={report} />
			<GoldenStatCards report={report} targets={run.golden.targets} />

			{zeroMismatches ? (
				<div className="flex flex-wrap items-center gap-2 rounded-lg border border-border/70 bg-card/50 px-3.5 py-2 text-xs text-secondary-foreground">
					<span className="font-semibold text-success" aria-hidden>
						✓
					</span>
					<span className="tabular-nums">
						0 missing reference items · 0 unmatched run-only items
					</span>
				</div>
			) : (
				<>
					<Section
						title={
							<>
								Missing from run{" "}
								<Badge
									variant="outline"
									className="ml-1 h-5 px-2 text-[11px] tabular-nums"
								>
									{missing.length}
								</Badge>
							</>
						}
						subtitle="Reference items where no run item passed every applicable field gate"
					>
						{missing.length > 0 ? (
							<DataTable
								columns={missingColumns}
								rows={missing}
								rowKey={(r) => r.goldenId}
								stickyFirst
								size="sm"
							/>
						) : (
							<p className="text-xs text-muted-foreground">
								Every reference item is matched by this run.
							</p>
						)}
					</Section>

					<RunOnlyTable
						rows={runOnlyRows}
						threshold={threshold}
						title="Run-only"
						subtitle="values present in this run but absent from the reference"
					/>
				</>
			)}

			{report.partition != null && (
				<Section
					title={
						<>
							Moved ({clusterLabel}){" "}
							<Badge
								variant="outline"
								className="ml-1 h-5 px-2 text-[11px] tabular-nums"
							>
								{moved.length}
							</Badge>
						</>
					}
				>
					{moved.length > 0 ? (
						<DataTable
							columns={
								[
									{
										key: "entityId",
										label: "Entity",
										render: (m) => (
											<span className="text-xs font-medium">{m.entityId}</span>
										),
									},
									{ key: "runCluster", label: `Run ${clusterLabel}` },
									{ key: "goldenCluster", label: `Reference ${clusterLabel}` },
								] as Column<(typeof moved)[number]>[]
							}
							rows={moved}
							rowKey={(m) => m.entityId}
							size="sm"
						/>
					) : (
						<p className="text-xs text-muted-foreground">
							No matched entity changed {clusterLabel} versus the reference.
						</p>
					)}
				</Section>
			)}

			<ConfusionMatricesSection report={report} />
			<FieldCoverageTable fields={report.fields} rows={report.rows} />
			<GoldenItemsTable
				items={items}
				report={report}
				fieldContent={run.golden.fieldContent}
				baseRef={baseRef}
			/>
		</div>
	);
}
