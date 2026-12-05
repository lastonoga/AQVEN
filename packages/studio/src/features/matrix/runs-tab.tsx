import {
	Card,
	type Column,
	DataTable,
	Grid3,
	LegendRow,
	Meter,
	NaBadge,
	Section,
	StateBlock,
	StatusBadge,
	TONE_BADGE_OUTLINE,
	TONE_BADGE_SOFT,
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
import {
	DIST_PALETTE,
	FormulaDisclosureBadge,
	MetricHeader,
	evaluateTargetTone,
	formatMetricScalar,
	formatTargetText,
	resolveMetricDisplayLabel,
	thresholdOfTarget,
} from "@/features/shared/metric-helpers";
import { fmtNumber, fmtPct, fmtRatio, fmtScore, fmtUsd } from "@/lib/format";
import { statusMeta } from "@/lib/tones";
import { cn } from "@/lib/utils";
import type {
	MatrixCheckSummary,
	MatrixMetricSummary,
	MatrixRunRow,
	StabilityReport,
	Tone,
} from "@aqven/shared";
/**
 * Matrix Runs tab (§1.5, R7/R9/R20/R26): per-rep quality table (8 columns,
 * from persisted run_golden), 3 by-run BarCharts in a row (from zero,
 * outlier >1.5×avg), step×repeat status heatmap (lives HERE — no Workflow
 * tab). Cell click → the rep's run Steps tab.
 * R67 (owner @52): the FULL planned grid is visible immediately — columns
 * Rep 1…repeatsPlanned (fallback runs.length for old reports); repeats with
 * no run yet render grey disabled «queued» squares, never hidden.
 */
import { Link, useNavigate } from "react-router-dom";

function MatrixMetricByRunRow({
	m,
	byRun,
	formatValue,
}: {
	m: MatrixMetricSummary;
	byRun: { rep: number; runId: string; value: number | null }[];
	formatValue: (v: number) => string;
}) {
	if (byRun.length <= 1) return null;
	const ordered = [...byRun].sort((a, b) => a.rep - b.rep);
	const finite = ordered.filter(
		(r): r is { rep: number; runId: string; value: number } =>
			typeof r.value === "number" && Number.isFinite(r.value),
	);
	let minEntry: { rep: number; runId: string; value: number } | null = null;
	let maxEntry: { rep: number; runId: string; value: number } | null = null;
	for (const r of finite) {
		if (!minEntry || r.value < minEntry.value) minEntry = r;
		if (!maxEntry || r.value > maxEntry.value) maxEntry = r;
	}
	const canCompareExtremes =
		minEntry !== null &&
		maxEntry !== null &&
		minEntry.runId !== maxEntry.runId &&
		minEntry.value !== maxEntry.value;

	return (
		<div className="pt-0.5 text-[11px]">
			<details className="group">
				<summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2 text-muted-foreground select-none hover:text-foreground">
					<span className="inline-flex items-center gap-1 font-mono text-[10px]">
						<span className="transition-transform group-open:rotate-90">▸</span>
						<span>By repeat ({ordered.length})</span>
					</span>
					{canCompareExtremes && minEntry && maxEntry && (
						<Link
							to={`/compare?a=${encodeURIComponent(minEntry.runId)}&b=${encodeURIComponent(maxEntry.runId)}`}
							onClick={(e) => e.stopPropagation()}
							className="font-mono text-[10px] text-accent underline-offset-2 hover:underline"
							title={`Compare min (Rep ${minEntry.rep}) vs max (Rep ${maxEntry.rep})`}
						>
							Compare R{minEntry.rep} vs R{maxEntry.rep} →
						</Link>
					)}
				</summary>
				<div className="mt-1.5 flex flex-wrap gap-1.5">
					{ordered.map((entry) => {
						const tone =
							entry.value != null
								? evaluateTargetTone(entry.value, m.target, m.polarity)
								: "neutral";
						return (
							<Link
								key={`${entry.rep}-${entry.runId}`}
								to={`/runs/${encodeURIComponent(entry.runId)}`}
								title={`Open Rep ${entry.rep} (${entry.runId})`}
								className={cn(
									"inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10px] tabular-nums transition-colors hover:border-foreground/40",
									tone === "error"
										? TONE_BADGE_SOFT.error
										: tone === "success" && m.target !== undefined
											? TONE_BADGE_SOFT.success
											: "border-border/60 bg-background/60 text-secondary-foreground",
								)}
							>
								<span className="text-muted-foreground">R{entry.rep}</span>
								<span className="font-semibold">
									{entry.value == null ? "—" : formatValue(entry.value)}
								</span>
							</Link>
						);
					})}
				</div>
			</details>
		</div>
	);
}

function renderMatrixMetricBody(m: MatrixMetricSummary, label: string) {
	if (m.scalar) {
		const s = m.scalar;
		const evalRuns = s.evaluatedRuns || m.evaluatedRuns;
		if (evalRuns === 0 || s.mean == null) {
			return <NaBadge reason="no evaluated runs" />;
		}
		const tone = evaluateTargetTone(s.mean, m.target, m.polarity);
		return (
			<div className="space-y-1">
				<div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs">
					<span className="inline-flex items-baseline gap-1.5">
						<span className="font-mono text-[10px] text-muted-foreground">
							mean
						</span>
						<span
							className={cn(
								"text-base font-semibold tabular-nums",
								tone === "error" && "text-error",
								tone === "success" && m.target !== undefined && "text-success",
							)}
						>
							{formatMetricScalar(s.mean, m.unit)}
						</span>
					</span>
					<span className="font-mono text-[11px] text-secondary-foreground tabular-nums">
						min {formatMetricScalar(s.min, m.unit)} · p50{" "}
						{formatMetricScalar(s.p50, m.unit)} · max{" "}
						{formatMetricScalar(s.max, m.unit)}
					</span>
					<span className="text-[11px] text-muted-foreground tabular-nums">
						({evalRuns} {evalRuns === 1 ? "run" : "runs"})
					</span>
				</div>
				<MatrixMetricByRunRow
					m={m}
					byRun={s.byRun}
					formatValue={(v) => formatMetricScalar(v, m.unit)}
				/>
			</div>
		);
	}

	if (m.ratio) {
		const rt = m.ratio;
		if (rt.denominatorSum === 0 || rt.pooledValue == null) {
			return (
				<div className="flex items-center gap-2">
					<NaBadge reason="denominator is 0 across runs" />
					<span className="font-mono text-[11px] text-muted-foreground tabular-nums">
						0 / 0
					</span>
				</div>
			);
		}
		const tone = evaluateTargetTone(rt.pooledValue, m.target, m.polarity);
		return (
			<div className="space-y-1.5">
				<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs">
					<span className="inline-flex items-baseline gap-1.5">
						<span className="font-mono text-[10px] text-muted-foreground">
							pooled
						</span>
						<span className="text-base font-semibold tabular-nums">
							{fmtPct(rt.pooledValue, 1)}
						</span>
						<span className="font-mono text-secondary-foreground tabular-nums">
							({fmtNumber(rt.numeratorSum)}/{fmtNumber(rt.denominatorSum)})
						</span>
					</span>
					<span className="font-mono text-[11px] text-secondary-foreground tabular-nums">
						per-run mean {rt.mean != null ? fmtPct(rt.mean, 1) : "—"} · range{" "}
						{rt.min != null ? fmtPct(rt.min, 1) : "—"}–
						{rt.max != null ? fmtPct(rt.max, 1) : "—"}
					</span>
				</div>
				<Meter
					value={rt.pooledValue}
					threshold={thresholdOfTarget(m.target)}
					tone={tone}
					label={`${label} pooled: ${fmtPct(rt.pooledValue, 1)}`}
				/>
				<MatrixMetricByRunRow
					m={m}
					byRun={rt.byRun}
					formatValue={(v) => fmtPct(v, 1)}
				/>
			</div>
		);
	}

	if (m.distribution) {
		const d = m.distribution;
		const buckets = d.buckets ?? [];
		const sumMeans = buckets.reduce((acc, b) => acc + Math.max(0, b.mean), 0);
		if (buckets.length === 0 || sumMeans <= 0) {
			return (
				<span className="text-xs text-muted-foreground tabular-nums">
					0 total across runs
				</span>
			);
		}
		return (
			<div className="space-y-2">
				<div
					role="img"
					aria-label={`${label} mean distribution`}
					className="flex h-2.5 w-full overflow-hidden rounded-full bg-muted"
				>
					{buckets.map((b, idx) => {
						const share =
							b.share != null ? b.share : sumMeans > 0 ? b.mean / sumMeans : 0;
						const pct = Math.max(0, share * 100);
						if (pct <= 0) return null;
						return (
							<div
								key={b.key}
								title={`${b.key}: mean ${fmtNumber(b.mean)} (${pct.toFixed(1)}%)`}
								style={{
									width: `${pct}%`,
									background: DIST_PALETTE[idx % DIST_PALETTE.length],
								}}
								className="h-full"
							/>
						);
					})}
				</div>
				<div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
					{buckets.map((b, idx) => {
						const share =
							b.share != null
								? b.share
								: sumMeans > 0
									? b.mean / sumMeans
									: null;
						return (
							<span
								key={b.key}
								className="inline-flex items-center gap-1.5 tabular-nums"
							>
								<span
									aria-hidden
									style={{
										background: DIST_PALETTE[idx % DIST_PALETTE.length],
									}}
									className="size-2 rounded-full"
								/>
								<span className="font-mono text-[11px]">{b.key}:</span>
								<span className="font-semibold">{fmtNumber(b.mean)}</span>
								<span className="font-mono text-[11px] text-muted-foreground">
									({fmtNumber(b.min)}–{fmtNumber(b.max)})
								</span>
								{share != null && (
									<span className="text-[11px] text-secondary-foreground">
										· {fmtPct(share, 1)}
									</span>
								)}
							</span>
						);
					})}
				</div>
			</div>
		);
	}

	if (m.funnel) {
		const stages = m.funnel.stages ?? [];
		const maxMean = Math.max(1, ...stages.map((s) => s.mean));
		if (stages.length === 0) {
			return <NaBadge reason="no funnel stages" />;
		}
		return (
			<div className="space-y-1.5">
				{stages.map((st, idx) => {
					const widthPct = Math.min(
						100,
						Math.max(0, (st.mean / maxMean) * 100),
					);
					const isHeadline = m.headlineKey === st.stage;
					return (
						<div
							key={`${st.stage}-${idx}`}
							className="grid grid-cols-[minmax(100px,150px)_1fr_auto] items-center gap-2.5 text-xs"
						>
							<span
								className={cn(
									"truncate font-mono text-[11px]",
									isHeadline && "font-semibold text-accent",
								)}
							>
								{st.stage}
							</span>
							<div className="h-2 overflow-hidden rounded-full bg-muted">
								<div
									style={{
										width: `${widthPct}%`,
										background: "var(--accent)",
									}}
									className="h-full rounded-full"
								/>
							</div>
							<span className="font-mono text-[11px] whitespace-nowrap tabular-nums">
								<b className="text-foreground">{fmtNumber(st.mean)}</b>{" "}
								<span className="text-muted-foreground">
									({fmtNumber(st.min)}–{fmtNumber(st.max)})
								</span>
							</span>
						</div>
					);
				})}
			</div>
		);
	}

	if (m.stats) {
		const st = m.stats;
		if (st.countMean === 0) {
			return <NaBadge reason="empty sample across runs (avg n = 0)" />;
		}
		return (
			<div className="space-y-1.5">
				<div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
					{(
						[
							["mean", st.meanOfMeans],
							["median (p50)", st.p50Mean],
							["p95", st.p95Mean],
						] as const
					).map(([k, val]) => (
						<div
							key={k}
							className="rounded border border-border/60 bg-background/50 px-2 py-1"
						>
							<div className="font-mono text-[10px] text-muted-foreground">
								{k}
							</div>
							<div className="font-semibold tabular-nums">
								{val == null
									? "—"
									: m.unit === undefined
										? fmtScore(val, 2)
										: formatMetricScalar(val, m.unit)}
							</div>
						</div>
					))}
					<div className="rounded border border-border/60 bg-background/50 px-2 py-1">
						<div className="font-mono text-[10px] text-muted-foreground">
							range (avg n = {fmtNumber(st.countMean)})
						</div>
						<div className="font-mono font-semibold tabular-nums">
							{formatMetricScalar(st.min, m.unit)}–
							{formatMetricScalar(st.max, m.unit)}
						</div>
					</div>
				</div>
			</div>
		);
	}

	if (m.recordFields) {
		const { numeric, categorical } = m.recordFields;
		if (numeric.length === 0 && categorical.length === 0) {
			return <NaBadge reason="no record fields evaluated" />;
		}
		const orderedNumeric = [...numeric].sort((a, b) =>
			a.key === m.headlineKey ? -1 : b.key === m.headlineKey ? 1 : 0,
		);
		return (
			<div className="space-y-2">
				{orderedNumeric.length > 0 && (
					<div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-3">
						{orderedNumeric.map((nf) => {
							const isHeadline = m.headlineKey === nf.key;
							return (
								<div
									key={nf.key}
									className={cn(
										"rounded border px-2.5 py-1.5",
										isHeadline
											? "border-accent/60 bg-accent/5"
											: "border-border/60 bg-background/50",
									)}
								>
									<div className="flex items-center justify-between gap-1 font-mono text-[10px]">
										<span
											className={cn(
												isHeadline
													? "font-semibold text-accent"
													: "text-muted-foreground",
											)}
										>
											{nf.key}
										</span>
										{isHeadline && (
											<span className="text-[9px] text-accent">headline</span>
										)}
									</div>
									<div className="mt-0.5 font-mono text-xs tabular-nums">
										<b className="text-sm text-foreground">
											{fmtNumber(nf.mean)}
										</b>{" "}
										<span className="text-[11px] text-muted-foreground">
											[{fmtNumber(nf.min)}–{fmtNumber(nf.max)}]
										</span>
									</div>
								</div>
							);
						})}
					</div>
				)}
				{categorical.length > 0 && (
					<div className="flex flex-wrap gap-2 text-xs">
						{categorical.map((cf) => (
							<div
								key={cf.key}
								className="inline-flex flex-wrap items-center gap-1.5 rounded border border-border/60 bg-background/50 px-2.5 py-1"
							>
								<span className="font-mono text-[11px] text-muted-foreground">
									{cf.key}:
								</span>
								{Object.entries(cf.counts).map(([val, cnt]) => (
									<Badge
										key={val}
										variant="outline"
										className="h-4 px-1.5 font-mono text-[10px] tabular-nums"
									>
										{val} ×{cnt}
									</Badge>
								))}
							</div>
						))}
					</div>
				)}
			</div>
		);
	}

	return <NaBadge reason="not evaluated across runs" />;
}

export function MatrixProbeMetricsSection({
	metrics,
}: {
	metrics: MatrixMetricSummary[];
}) {
	if (metrics.length === 0) return null;
	return (
		<Section
			title={`Probe metrics across repeats (${metrics.length})`}
			subtitle="Cross-repeat aggregates, polarity, and target pass counts"
		>
			<div className="grid grid-cols-1 gap-3 md:grid-cols-2">
				{metrics.map((m) => {
					const label = resolveMetricDisplayLabel(m.name);
					const zeroDenomRatio = Boolean(
						m.ratio &&
							(m.ratio.denominatorSum === 0 || m.ratio.pooledValue == null),
					);
					if (zeroDenomRatio) {
						return (
							<div
								key={m.name}
								data-metric={m.name}
								className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-card/50 px-3.5 py-2 text-xs text-muted-foreground"
							>
								<span className="inline-flex flex-wrap items-center gap-2">
									<span className="font-medium text-secondary-foreground">
										{label}
									</span>
									<NaBadge reason="not batched — denominator is 0 across runs" />
									<span className="tabular-nums">
										not batched (0 / 0 items evaluated)
									</span>
								</span>
								{m.formula && (
									<FormulaDisclosureBadge
										expression={m.formula}
										rawKey={m.name !== label ? m.name : undefined}
									/>
								)}
							</div>
						);
					}

					const targetMetRuns =
						m.scalar?.targetMetRuns ?? m.ratio?.targetMetRuns;
					const targetEvalRuns =
						m.scalar?.evaluatedRuns ??
						m.ratio?.evaluatedRuns ??
						m.evaluatedRuns;
					const hasEvaluatedTargetRuns =
						m.target !== undefined &&
						targetMetRuns !== undefined &&
						targetEvalRuns > 0;
					const metTone: Tone = !hasEvaluatedTargetRuns
						? "neutral"
						: targetMetRuns === targetEvalRuns
							? "success"
							: targetMetRuns > 0
								? "warning"
								: "error";
					const targetTxt = formatTargetText(m.target, m.unit);
					const metGlyph =
						metTone === "success" ? "✓ " : metTone === "error" ? "× " : "";

					const targetBadgeExtra = hasEvaluatedTargetRuns ? (
						<Badge
							variant="outline"
							className={cn(
								"h-4 px-1.5 font-mono text-[10px] tabular-nums",
								TONE_BADGE_SOFT[metTone],
							)}
						>
							{metGlyph}
							{targetTxt ? `${targetTxt} · ` : ""}
							{targetMetRuns}/{targetEvalRuns} met target
						</Badge>
					) : undefined;

					return (
						<Card key={m.name} className="gap-2 px-3.5 py-2.5">
							<MetricHeader
								m={m}
								label={label}
								targetBadgeExtra={targetBadgeExtra}
							/>
							{renderMatrixMetricBody(m, label)}
						</Card>
					);
				})}
			</div>
		</Section>
	);
}

export function MatrixProbeChecksSection({
	checks,
}: {
	checks: MatrixCheckSummary[];
}) {
	const navigate = useNavigate();
	if (checks.length === 0) return null;

	const columns: Column<MatrixCheckSummary>[] = [
		{
			key: "name",
			label: "Check",
			render: (c) => (
				<span className="font-mono text-xs font-semibold">{c.name}</span>
			),
		},
		{
			key: "passRate",
			label: "Pass rate",
			render: (c) => {
				const tone: Tone =
					c.evaluatedRuns > 0 &&
					c.failedRuns === 0 &&
					c.passedRuns === c.evaluatedRuns
						? "success"
						: c.failedRuns > 0
							? "error"
							: "neutral";
				return (
					<span className="inline-flex flex-wrap items-center gap-1.5">
						<Badge
							variant="outline"
							className={cn(
								"h-5 px-2 font-mono text-[11px] tabular-nums",
								TONE_BADGE_SOFT[tone],
							)}
						>
							{c.passedRuns}/{c.evaluatedRuns} runs passed
						</Badge>
						{c.skippedRuns > 0 && (
							<span className="text-[11px] text-muted-foreground tabular-nums">
								({c.skippedRuns} skipped)
							</span>
						)}
					</span>
				);
			},
		},
		{
			key: "rule",
			label: "What it checks",
			render: (c) => (
				<span className="inline-flex flex-wrap items-center gap-2">
					{c.desc ? (
						<span className="text-xs text-secondary-foreground">{c.desc}</span>
					) : !c.rule ? (
						<span className="text-xs text-muted-foreground">—</span>
					) : null}
					{c.rule && (
						<FormulaDisclosureBadge
							expression={c.rule}
							prefix="rule"
							label="Rule"
						/>
					)}
				</span>
			),
		},
		{
			key: "threshold",
			label: "Threshold",
			render: (c) => (
				<span className="font-mono text-xs tabular-nums">
					{c.threshold || "—"}
				</span>
			),
		},
		{
			key: "byRun",
			label: "By repeat",
			render: (c) => (
				<span className="inline-flex flex-wrap items-center gap-1">
					{c.byRun.map((b) => {
						const meta = statusMeta("check", b.status);
						return (
							<Tip key={b.runId} content={`Rep ${b.rep}: ${b.status}`}>
								<button
									type="button"
									aria-label={`${c.name} Rep ${b.rep}: ${b.status}`}
									onClick={(e) => {
										e.stopPropagation();
										navigate(`/runs/${b.runId}?tab=result`);
									}}
									className={cn(
										"inline-flex size-5 cursor-pointer items-center justify-center rounded-[5px] border font-mono text-[10px] font-semibold transition-transform hover:scale-110",
										TONE_BADGE_SOFT[meta.tone],
									)}
								>
									{meta.glyph}
								</button>
							</Tip>
						);
					})}
				</span>
			),
		},
	];

	return (
		<Section
			title={`Contract checks across repeats (${checks.length})`}
			subtitle="Deterministic invariants evaluated per repeat — click a repeat cell to open that run's Result tab"
		>
			<DataTable
				columns={columns}
				rows={checks}
				rowKey={(c) => c.name}
				stickyFirst
				size="sm"
			/>
		</Section>
	);
}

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

	const rowHeadlineLabels = [
		...new Set(report.runs.map((row) => row.headline.label)),
	];
	const uniformRowHeadlineLabel =
		rowHeadlineLabels.length === 1 && rowHeadlineLabels[0] !== "No metric"
			? (rowHeadlineLabels[0] ?? null)
			: null;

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
			label: uniformRowHeadlineLabel
				? `Headline · ${uniformRowHeadlineLabel}`
				: "Headline metric",
			termKey: "headline",
			num: true,
			className: "pr-5",
			render: (r) => (
				<Tip
					content={
						<span className="font-mono text-[11px]">
							{r.headline.label}: {fmtNumber(r.headline.value)} (
							{r.headline.source})
						</span>
					}
				>
					<span
						// biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor
						tabIndex={0}
						aria-label={`${r.headline.label}: ${fmtNumber(r.headline.value)} (${r.headline.source})`}
						className="inline-flex cursor-help items-baseline justify-end gap-1.5 text-right"
					>
						{!uniformRowHeadlineLabel && (
							<span className="text-xs text-secondary-foreground">
								{r.headline.label}
							</span>
						)}
						<span className="font-semibold tabular-nums">
							{fmtNumber(r.headline.value)}
						</span>
					</span>
				</Tip>
			),
		},
		{
			key: "coverage",
			label: "Coverage",
			termKey: "coverage",
			className: "pl-4",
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

			{report.probeMetrics && report.probeMetrics.length > 0 && (
				<MatrixProbeMetricsSection metrics={report.probeMetrics} />
			)}

			{report.probeChecks && report.probeChecks.length > 0 && (
				<MatrixProbeChecksSection checks={report.probeChecks} />
			)}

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
