import {
	type Column,
	DataTable,
	ScoreBar,
	Section,
	StateBlock,
} from "@/components/core";
import { TONE_BADGE_SOFT } from "@/components/core";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	FieldCoverageTable,
	GoldenItemsTable,
	GoldenStatCards,
	RunOnlyTable,
} from "@/features/shared/golden-tables";
import { cn } from "@/lib/utils";
/**
 * Run Golden tab (§1.5, R18/R24/R35): freshness strip, 3 flat stat cards
 * (Missing / Run-only / Moved), missing-from-run table, RunOnlyTable INLINE
 * (showing 4 of N), moved-between-groups, FieldCoverageTable always visible,
 * GoldenItemsTable preview + full drawer. Coverage/ARI stay in the run
 * header — not duplicated here (R18).
 */
import type { GoldenItem, RunDetail } from "@aqven/shared";

export function GoldenTab({
	run,
	onRecompute,
}: {
	run: RunDetail;
	/** R49: immediate recompute action owned by the run screen (no drawer). */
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
			<>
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
			</>
		);
	}

	const nameGate =
		report.fields.find((f) => f.field === "name") ?? report.fields[0];
	const threshold = nameGate?.threshold ?? 1;
	const missing = report.rows.filter((r) => !r.matched);
	const runOnlyRows = report.runOnly.map((r) => ({
		value: r.text,
		nearest: r.nearestOf[0]?.goldenText ?? null,
		score: r.nearestOf[0]?.score ?? null,
		gated: r.nearestOf[0]?.failedFields ?? [],
	}));
	const itemsBreakdown = undefined;
	const items: GoldenItem[] = run.golden.items
		? run.golden.items.map((i) => ({
				...i,
				matched:
					report.rows.find((r) => r.goldenId === i.id)?.matched ?? i.matched,
			}))
		: report.rows.map((r) => ({
				id: r.goldenId,
				name: r.goldenText,
				kind: String(r.goldenFields?.kind ?? "—"),
				group: String(r.goldenFields?.group ?? "—"),
				matched: r.matched,
			}));

	/* Clear field-by-field comparison (owner @661): each row = ONE reference
	   item vs ONE run item; a match requires ALL fields to pass (AND). Each
	   field column shows golden value ↔ run value + score vs threshold, so the
	   user sees exactly what is compared (name↔name cosine, kind↔kind exact,
	   group↔group). This is item matching, NOT the partition/grouping ARI. */
	const fieldCell = (r: (typeof missing)[number], field: string) => {
		const fs = (r.fieldScores ?? []).find((f) => f.field === field);
		const gtxt =
			r.goldenFields?.[field] == null ? "—" : String(r.goldenFields[field]);
		const ctxt =
			r.candidateFields?.[field] == null
				? "—"
				: String(r.candidateFields[field]);
		if (!fs || fs.notApplicable) {
			return (
				<span className="flex flex-col gap-0.5">
					<span className="text-xs">{gtxt}</span>
					<span className="text-[10px] text-muted-foreground">n/a</span>
				</span>
			);
		}
		return (
			<span className="flex flex-col gap-1">
				<span className="text-xs">
					<span className="font-medium">{gtxt}</span>
					<span className="text-muted-foreground"> ↔ </span>
					<span className={cn(!fs.passed && "text-warning")}>{ctxt}</span>
				</span>
				<ScoreBar score={fs.score} threshold={fs.threshold} />
			</span>
		);
	};
	/* Field columns come from the probe's field rules (data-first, 1…N —
	   same as matrix R44), never hardcoded kind/name/group or thresholds. */
	const fieldColumns: Column<(typeof missing)[number]>[] = report.fields.map(
		(f) => ({
			key: f.field,
			label: `${f.field} · ${
				f.type === "exact"
					? "exact"
					: f.type === "features"
						? `cosine ≥ ${f.threshold}`
						: f.type
			}`,
			render: (r) => fieldCell(r, f.field),
		}),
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

	return (
		<div className="space-y-[var(--sp-5)]">
			<GoldenStatCards report={report} itemsBreakdown={itemsBreakdown} />

			{/* R41: no dev/helper explanations — section subtitles are product-only. */}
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
				subtitle={`Each reference item is matched to one run item field-by-field — ${report.fields
					.map(
						(f) =>
							`${f.field} (${f.type === "exact" ? "exact" : f.type === "features" ? `cosine ≥ ${f.threshold} + numbers` : f.type})`,
					)
					.join(
						", ",
					)}; ALL must pass. This is item matching, not the grouping agreement (ARI).`}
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

			<Section
				title={
					<>
						Moved between groups{" "}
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
								{ key: "runCluster", label: "Run group" },
								{ key: "goldenCluster", label: "Reference group" },
							] as Column<(typeof moved)[number]>[]
						}
						rows={moved}
						rowKey={(m) => m.entityId}
						size="sm"
					/>
				) : (
					<p className="text-xs text-muted-foreground">
						No matched entity changed group versus the reference.
					</p>
				)}
			</Section>

			<FieldCoverageTable fields={report.fields} rows={report.rows} />
			<GoldenItemsTable items={items} />
		</div>
	);
}
