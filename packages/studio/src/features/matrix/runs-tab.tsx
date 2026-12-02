import {
	type Column,
	DataTable,
	Grid3,
	LegendRow,
	NaBadge,
	Section,
	StateBlock,
	StatusBadge,
	TONE_BADGE_OUTLINE,
} from "@/components/core";
import { GlossaryTerm } from "@/components/core";
import { Tip } from "@/components/core";
import { Badge } from "@/components/ui/badge";
import { BarChart, ChartBox } from "@/components/viz";
import {
	PRESENCE_META,
	QUEUED_LEGEND_ITEM,
	QUEUED_META,
} from "@/components/viz";
import { fmtNumber, fmtRatio, fmtUsd } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { MatrixRunRow, StabilityReport } from "@aqven/shared";
/**
 * Matrix Runs tab (§1.5, R7/R9/R20/R26): per-rep quality table (8 columns,
 * from persisted run_golden), 3 by-run BarCharts in a row (from zero,
 * outlier >1.5×avg), step×repeat status heatmap (lives HERE — no Workflow
 * tab). Cell click → the rep's run Steps tab.
 * R67 (owner @52): the FULL planned grid is visible immediately — columns
 * Rep 1…repeatsPlanned (fallback runs.length for old reports); repeats with
 * no run yet render grey disabled «queued» squares, never hidden.
 */
import { useNavigate } from "react-router-dom";

export function RunsTab({ report }: { report: StabilityReport }) {
	const navigate = useNavigate();
	/* Supersession (owner @245): a replay REPLACES its rep — superseded rows
	   stay listed (badge → successor) but charts/heatmap/counters align with
	   the ACTIVE runs only, exactly like the backend aggregates. */
	const activeRuns = report.runs.filter((r) => r.supersededBy === undefined);
	const supersededCount = report.runs.length - activeRuns.length;
	const labels = activeRuns.map((r) => String(r.rep));
	/* Planned grid (data-first): repeatsPlanned from the launch; old reports
	   and backends that do not serve it yet fall back to the executed runs. */
	const planned = report.repeatsPlanned ?? report.runs.length;
	const maxRep = report.runs.reduce((a, r) => Math.max(a, r.rep), 0);
	const repNumbers = Array.from(
		{ length: Math.max(planned, maxRep) },
		(_, i) => i + 1,
	);
	const hasQueued = repNumbers.some(
		(rep) => !report.runs.some((r) => r.rep === rep),
	);
	const chartHeadlines = report.byRunCharts.headline;
	const headlineLabels = [
		...new Set(chartHeadlines.map((headline) => headline.label)),
	];
	const headlineChartLabel = `${headlineLabels.join(" / ") || "Headline metric"} by run`;
	const headlineSources = [
		...new Set(chartHeadlines.map((headline) => headline.source)),
	];
	const headlineValues = chartHeadlines.map((headline) => headline.value);

	const columns: Column<MatrixRunRow>[] = [
		{
			key: "rep",
			label: "Repeat",
			render: (r) => (
				<button
					type="button"
					className="cursor-pointer text-left font-mono text-xs font-semibold text-accent underline-offset-3 hover:underline"
					onClick={(e) => {
						e.stopPropagation();
						navigate(`/runs/${r.runId}`);
					}}
				>
					<span className="block">Rep {r.rep}</span>
					<span className="block text-[10px] font-normal text-muted-foreground">
						{r.runId.slice(0, 8)}
					</span>
				</button>
			),
		},
		{
			key: "status",
			label: "Status",
			render: (r) => (
				<div className="flex flex-col items-start gap-1">
					<StatusBadge domain="run" value={r.status} size="xs" />
					{r.supersededBy !== undefined && (
						<Tip
							content={`Replaced by replay ${r.supersededBy.slice(0, 8)} (same rep) — excluded from matrix aggregates; open the successor run`}
						>
							<Badge
								asChild
								variant="outline"
								className={cn(
									"h-auto rounded-[6px] px-1.5 py-0.5 text-[10px] font-medium",
									TONE_BADGE_OUTLINE.info,
								)}
							>
								<button
									type="button"
									className="cursor-pointer underline-offset-2 hover:underline"
									onClick={(e) => {
										e.stopPropagation();
										navigate(`/runs/${r.supersededBy}`);
									}}
								>
									superseded by replay → {r.supersededBy.slice(0, 8)}
								</button>
							</Badge>
						</Tip>
					)}
				</div>
			),
		},
		{
			key: "headline",
			label: "Headline metric",
			termKey: "headline",
			num: true,
			render: (r) => (
				<div className="text-right">
					<div>{r.headline.label}</div>
					<div className="tabular-nums">{fmtNumber(r.headline.value)}</div>
					<div className="text-[10px] font-normal text-muted-foreground">
						{r.headline.source}
					</div>
				</div>
			),
		},
		{
			key: "coverage",
			label: "Coverage",
			termKey: "coverage",
			render: (r) =>
				r.coverage == null ? (
					<NaBadge reason="no golden reference bound" />
				) : (
					<span className="tabular-nums">{fmtRatio(r.coverage)}</span>
				),
		},
		{
			key: "checks",
			label: "Checks",
			termKey: "checks",
			render: (r) => <span className="tabular-nums">{fmtRatio(r.checks)}</span>,
		},
		{
			key: "attempts",
			label: "Attempts",
			termKey: "attempts",
			render: (r) => (
				<span className="tabular-nums">
					{r.attempts.ok}/{r.attempts.total}
				</span>
			),
		},
		{
			key: "durationS",
			label: "Duration",
			termKey: "duration",
			num: true,
			render: (r) => `${r.durationS.toFixed(0)}s`,
		},
		{
			key: "costUsd",
			label: "Cost",
			termKey: "cost",
			num: true,
			render: (r) => fmtUsd(r.costUsd, 3),
		},
	];

	return (
		<div className="space-y-[var(--sp-5)]">
			<Grid3>
				<ChartBox
					title={
						<GlossaryTerm termKey="headline">{headlineChartLabel}</GlossaryTerm>
					}
					hint={`${headlineSources.join(" · ") || "no metric"} · outlier >1.5×avg`}
				>
					{headlineValues.every((value) => value != null) ? (
						<BarChart
							values={headlineValues as number[]}
							fmtKind="int"
							labels={labels}
						/>
					) : (
						<StateBlock
							kind="no-data"
							title="Headline metric unavailable for one or more runs"
							hint="No zero is substituted; per-run labels, values and sources remain in the table."
						/>
					)}
				</ChartBox>
				<ChartBox
					title={
						<GlossaryTerm termKey="duration">Duration by run</GlossaryTerm>
					}
					hint="outlier >1.5×avg"
				>
					<BarChart
						values={report.byRunCharts.durationS}
						fmtKind="s"
						labels={labels}
					/>
				</ChartBox>
				<ChartBox
					title={<GlossaryTerm termKey="cost">Cost by run</GlossaryTerm>}
					hint="outlier >1.5×avg"
				>
					<BarChart
						values={report.byRunCharts.costUsd}
						fmtKind="usd3"
						labels={labels}
					/>
				</ChartBox>
			</Grid3>

			<Section
				title={`Repeats (${activeRuns.length}${supersededCount > 0 ? ` + ${supersededCount} superseded` : ""})`}
				subtitle={
					report.goldenRepeatability != null
						? "per-rep quality from the saved run_golden reports"
						: "per-rep quality from the saved run reports (no reference bound)"
				}
			>
				<DataTable
					columns={columns}
					rows={report.runs}
					rowKey={(r) => r.runId}
					stickyFirst
					size="sm"
					onRowClick={(r) => navigate(`/runs/${r.runId}`)}
				/>
			</Section>

			{report.stepStatuses.length > 0 && (
				<Section
					title={
						<>
							Step status by repeat{" "}
							<Badge
								variant="outline"
								className="ml-1 h-5 px-2 text-[11px] tabular-nums"
							>
								{activeRuns.length}/{repNumbers.length} run
							</Badge>
						</>
					}
					subtitle="click a cell to open that rep's run steps"
				>
					<div className="overflow-x-auto rounded-lg border border-border bg-card p-3">
						<table className="border-separate border-spacing-[3px]">
							<thead>
								<tr>
									<th className="pr-2 text-left text-[11px] font-normal text-secondary-foreground">
										Step
									</th>
									{repNumbers.map((rep) => (
										<th
											key={rep}
											className="text-center text-[10px] font-normal text-muted-foreground"
										>
											Rep {rep}
										</th>
									))}
								</tr>
							</thead>
							<tbody>
								{report.stepStatuses.map((s) => (
									<tr key={s.stepId}>
										<th className="pr-2 text-left font-mono text-[11px] font-normal whitespace-nowrap text-secondary-foreground">
											{s.stepId}
										</th>
										{repNumbers.map((rep) => {
											/* Heatmap columns align with the ACTIVE runs (the
											   backend stepStatuses excludes superseded reps). */
											const runIndex = activeRuns.findIndex(
												(r) => r.rep === rep,
											);
											const run =
												runIndex >= 0 ? activeRuns[runIndex] : undefined;
											/* No run for a planned rep → queued (grey disabled,
											   not a fake result). States align with runs order. */
											if (!run) {
												return (
													<td key={rep}>
														<Tip
															content={`${s.stepId}, rep ${rep}: queued — not run yet`}
														>
															<button
																type="button"
																disabled
																aria-label={`${s.stepId} rep ${rep}: queued — not run yet`}
																style={QUEUED_META.style}
																className="block size-[22px] cursor-not-allowed rounded-[5px] border opacity-70"
															/>
														</Tip>
													</td>
												);
											}
											const state = s.states[runIndex] ?? "no-result";
											const meta = PRESENCE_META[state] ?? {
												label: String(state),
												style: {
													background: "var(--secondary)",
													borderColor: "var(--input)",
												},
											};
											return (
												<td key={rep}>
													<Tip
														content={`${s.stepId}, rep ${rep}: ${meta.label}`}
													>
														<button
															type="button"
															aria-label={`${s.stepId} rep ${rep}: ${meta.label} — open run steps`}
															style={meta.style}
															className={cn(
																"block size-[22px] cursor-pointer rounded-[5px] border transition-transform hover:scale-110",
															)}
															onClick={() =>
																navigate(`/runs/${run.runId}?tab=steps`)
															}
														/>
													</Tip>
												</td>
											);
										})}
									</tr>
								))}
							</tbody>
						</table>
					</div>
					{/* R48: ONE legend under the heatmap; step meanings are the
				    legend words themselves (no duplicate definition line).
				    R67: queued entry appears when planned reps have no run. */}
					<LegendRow
						className="mt-2"
						items={[
							...(["present", "error", "running", "no-result"] as const).map(
								(s) => ({
									color: PRESENCE_META[s].style.background as string,
									label:
										s === "present"
											? "present — step success"
											: s === "error"
												? "error — failed step"
												: s === "running"
													? "running — in progress"
													: "no result — skipped step",
								}),
							),
							...(hasQueued ? [QUEUED_LEGEND_ITEM] : []),
						]}
					/>
				</Section>
			)}
		</div>
	);
}
