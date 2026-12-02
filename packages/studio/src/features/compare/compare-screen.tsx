import {
	Card,
	type Column,
	DataTable,
	Delta,
	EntityHeader,
	FilterChips,
	Grid2,
	KpiStrip,
	NaBadge,
	Pagination,
	StateBlock,
	StatusBadge,
	Tabs,
	ToneAlert,
	VerdictBanner,
} from "@/components/core";
import { TONE_BADGE_SOFT } from "@/components/core";
import { ScreenSkeleton } from "@/components/layout/app-shell";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DiffChip, DiffSummary } from "@/components/viz";
import { NotFound, ScreenError, useTabParam } from "@/features/shared/screen";
import { fmtDateTime, fmtNumber, fmtRatio, fmtUsd } from "@/lib/format";
import { cn } from "@/lib/utils";
import {
	datasetCardForLabel,
	useCompare,
	useOverview,
	useProbeRuns,
	useRun,
} from "@/mocks";
import type { CompareResult, RunSummary, Tone } from "@aqven/shared";
import { ArrowRight } from "lucide-react";
/**
 * Compare (/compare?a=&b=) — pair verdict + improved/regressed counters,
 * comparability guard, A/B panels, metrics Δ (cost/duration inverted),
 * golden A/B, item-level diff by identity (DiffSummary + DiffChip + table),
 * step diffs and the FULL structural result-diff count (no cap).
 * Empty state = RunPickerTable (pick A/B among runs, same-probe hint).
 */
import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";

const TABS = ["overview", "items", "steps", "result"] as const;

function deltaTone(delta: number | null, invert?: boolean): Tone {
	if (delta == null || delta === 0) return "neutral";
	return delta > 0 !== !!invert ? "success" : "error";
}

function formatMetricValue(
	metric: CompareResult["metricsAB"][number],
	value: number | null,
): string {
	return metric.origin === "infrastructure" &&
		metric.name === "infrastructure.cost"
		? fmtUsd(value)
		: fmtNumber(value);
}

function RunPickerTable({
	runs,
	total,
	page,
	onPage,
	baseHash,
	onPick,
}: {
	runs: RunSummary[];
	total: number;
	page: number;
	onPage: (p: number) => void;
	baseHash?: string | null;
	onPick: (slot: "a" | "b", run: RunSummary) => void;
}) {
	const columns: Column<RunSummary>[] = [
		{
			key: "shortId",
			label: "Run",
			render: (r) => (
				<span className="font-mono text-xs font-semibold text-accent">
					{r.shortId}
				</span>
			),
		},
		{
			key: "status",
			label: "Status",
			render: (r) => <StatusBadgeCell status={r.status} />,
		},
		{
			key: "probeId",
			label: "Probe",
			render: (r) => <span className="font-mono text-[11px]">{r.probeId}</span>,
		},
		{
			key: "hash",
			label: "Definition",
			render: (r) =>
				baseHash ? (
					<Badge
						variant="outline"
						className={cn(
							"h-5 px-2 text-[11px]",
							TONE_BADGE_SOFT[r.probeHash === baseHash ? "success" : "warning"],
						)}
					>
						{r.probeHash === baseHash ? "same version" : "different version"}
					</Badge>
				) : (
					<span className="font-mono text-[11px] text-secondary-foreground">
						{r.probeHash}
					</span>
				),
		},
		{
			key: "startedAt",
			label: "Started",
			render: (r) => (
				<span className="text-xs text-secondary-foreground">
					{fmtDateTime(r.startedAt)}
				</span>
			),
		},
		{
			key: "pick",
			label: "Pick",
			render: (r) => (
				<span className="flex gap-1.5">
					<Button size="xs" variant="outline" onClick={() => onPick("a", r)}>
						Set A
					</Button>
					<Button size="xs" variant="outline" onClick={() => onPick("b", r)}>
						Set B
					</Button>
				</span>
			),
		},
	];
	return (
		<div>
			<DataTable
				columns={columns}
				rows={runs}
				rowKey={(r) => r.id}
				stickyFirst
				size="sm"
				total={total}
			/>
			<Pagination
				className="mt-2"
				page={page}
				perPage={10}
				total={total}
				onPage={onPage}
			/>
		</div>
	);
}

function StatusBadgeCell({ status }: { status: string }) {
	return <StatusBadge domain="run" value={status} size="xs" />;
}

function ComparePanels({ a, b }: { a: RunSummary; b: RunSummary }) {
	/* Structured panel fields — not a «probe · dataset · hash · date» line. */
	const panel = (label: string, r: RunSummary) => {
		const ds = datasetCardForLabel(r.datasetLabel);
		return (
			<Card className="gap-2">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div>
						<div className="text-[10px] font-medium tracking-wide text-muted-foreground uppercase">
							{label}
						</div>
						<Link
							to={`/runs/${r.id}`}
							className="font-mono text-[13px] font-semibold text-accent underline-offset-3 hover:underline"
						>
							{r.shortId}
						</Link>
					</div>
					<StatusBadgeCell status={r.status} />
				</div>
				<div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-[11px]">
					<div>
						<div className="text-[10px] text-muted-foreground">Probe</div>
						<div className="font-mono">{r.probeId}</div>
					</div>
					<div>
						<div className="text-[10px] text-muted-foreground">probe_hash</div>
						<div className="font-mono">{r.probeHash}</div>
					</div>
					<div>
						<div className="text-[10px] text-muted-foreground">Dataset</div>
						<div>{ds.name}</div>
						{ds.source && (
							<div className="text-[10px] text-muted-foreground">
								{ds.source}
							</div>
						)}
					</div>
					<div>
						<div className="text-[10px] text-muted-foreground">Started</div>
						<div>{fmtDateTime(r.startedAt)}</div>
					</div>
				</div>
			</Card>
		);
	};
	return (
		<Grid2>
			{panel("Base A", a)}
			{panel("Run B", b)}
		</Grid2>
	);
}

function ComparabilityBadges({
	c,
}: { c: CompareResult["comparability"] & { checkFlips: number } }) {
	const badge = (ok: boolean, yes: string, no: string) => (
		<Badge
			variant="outline"
			className={cn(
				"h-5 px-2 text-[11px]",
				TONE_BADGE_SOFT[ok ? "success" : "warning"],
			)}
		>
			{ok ? yes : no}
		</Badge>
	);
	return (
		<div className="flex flex-wrap gap-1.5">
			{badge(c.sameHash, "Definition identical", "Definition changed")}
			{badge(
				c.checkFlips === 0,
				`Checks match (${c.checkFlips} flips)`,
				`Checks differ (${c.checkFlips} flips)`,
			)}
			{badge(c.sameDataset, "Dataset identical", "Dataset different")}
			{badge(c.sameGolden, "Golden identical", "Golden different")}
		</div>
	);
}

export default function CompareScreen() {
	const [params, setParams] = useSearchParams();
	const a = params.get("a") ?? "";
	const b = params.get("b") ?? "";
	const [page, setPage] = useState(1);
	const [tab, setTab] = useTabParam(TABS, "overview");
	const [filter, setFilter] = useState<Record<string, string[]>>({});

	const overview = useOverview({ page, perPage: 10 });
	const runA = useRun(a);
	const probeRuns = useProbeRuns(runA.data?.probeId ?? "", {
		page,
		perPage: 10,
	});
	const compare = useCompare(a, b);

	const pick = (slot: "a" | "b", run: RunSummary) => {
		const next = new URLSearchParams(params);
		next.set(slot, run.id);
		setParams(next, { replace: true });
	};

	/* ---------- empty / pick state ---------- */
	if (!a || !b) {
		const pickerRuns = a ? probeRuns.data : overview.data?.runs;
		const loading = a ? probeRuns.loading : overview.loading;
		const error = a ? probeRuns.error : overview.error;
		return (
			<div className="space-y-[var(--sp-5)]">
				<EntityHeader
					breadcrumb={[{ label: "Overview", to: "/" }, { label: "Compare" }]}
					title="Compare runs"
					subtitle={
						a
							? `Base run A: ${runA.data?.shortId ?? a} — pick run B`
							: "Pick a base run A and a run B"
					}
				/>
				{!a && (
					<ToneAlert tone="info" title="Pick two runs">
						Choose a base run A, then run B. The comparability guard warns when
						datasets / golden / definition versions differ.
					</ToneAlert>
				)}
				{a && !b && runA.data && (
					<ToneAlert
						tone="info"
						title={`Pick B among ${runA.data.probeId} runs`}
					>
						Same-probe runs are listed first; «different version» rows are
						guarded, not hidden.
					</ToneAlert>
				)}
				{loading ? (
					<ScreenSkeleton />
				) : error ? (
					<ScreenError error={error} />
				) : pickerRuns && pickerRuns.items.length > 0 ? (
					<RunPickerTable
						runs={pickerRuns.items}
						total={pickerRuns.total}
						page={page}
						onPage={setPage}
						baseHash={runA.data?.probeHash ?? null}
						onPick={pick}
					/>
				) : (
					<StateBlock kind="no-runs" />
				)}
			</div>
		);
	}

	/* ---------- loaded pair ---------- */
	if (compare.loading) return <ScreenSkeleton />;
	if (compare.error)
		return <ScreenError error={compare.error} reload={compare.reload} />;
	const c = compare.data;
	if (!c)
		return (
			<NotFound what="Run pair" to="/compare" toLabel="Back to run picker" />
		);

	const regressionsOnly = (filter.view ?? []).includes("regressed");
	const metrics = regressionsOnly
		? c.metricsAB.filter((m) => deltaTone(m.delta, m.invert) === "error")
		: c.metricsAB;
	const golden = regressionsOnly
		? c.goldenAB.filter(
				(m) =>
					deltaTone(
						m.delta,
						m.measure === "missing" || m.measure === "run-only",
					) === "error",
			)
		: c.goldenAB;
	const primary = c.metricsAB[0];
	const covA = c.a.coverage;
	const covB = c.b.coverage;

	const metricColumns: Column<CompareResult["metricsAB"][number]>[] = [
		{
			key: "name",
			label: "Metric",
			render: (m) => <span className="font-mono text-xs">{m.name}</span>,
		},
		{
			key: "a",
			label: "A",
			num: true,
			render: (m) => formatMetricValue(m, m.a),
		},
		{
			key: "b",
			label: "B",
			num: true,
			render: (m) => formatMetricValue(m, m.b),
		},
		{
			key: "delta",
			label: "Δ",
			num: true,
			render: (m) =>
				m.delta == null ? (
					<NaBadge reason="metric missing on one side" />
				) : (
					<Delta value={m.delta} invert={m.invert} tip="B vs base run A" />
				),
		},
	];
	const fmtMeasure = (v: number | null | undefined) =>
		v == null ? "—" : Number.isInteger(v) ? String(v) : v.toFixed(4);
	const goldenColumns: Column<CompareResult["goldenAB"][number]>[] = [
		{ key: "measure", label: "Measure (aligned by goldenId)" },
		{ key: "a", label: "A", num: true, render: (m) => fmtMeasure(m.a) },
		{ key: "b", label: "B", num: true, render: (m) => fmtMeasure(m.b) },
		{
			key: "delta",
			label: "Δ",
			num: true,
			render: (m) => (
				<Delta
					value={m.delta}
					invert={
						m.measure !== "matched" && !m.measure.startsWith("partition ")
					}
					tip="B vs base run A"
				/>
			),
		},
	];
	const itemColumns: Column<CompareResult["itemDiff"]["rows"][number]>[] = [
		{
			key: "name",
			label: "Item (identity)",
			render: (r) => <span className="text-xs font-medium">{r.name}</span>,
		},
		{
			key: "change",
			label: "Change",
			render: (r) => <DiffChip kind={r.change} />,
		},
		{
			key: "a",
			label: "A group",
			render: (r) => <span className="text-xs">{r.a ?? "—"}</span>,
		},
		{
			key: "b",
			label: "B group",
			render: (r) => <span className="text-xs">{r.b ?? "—"}</span>,
		},
	];
	const stepColumns: Column<CompareResult["stepDiffs"][number]>[] = [
		{
			key: "stepId",
			label: "Step",
			render: (s) => <span className="font-mono text-xs">{s.stepId}</span>,
		},
		{
			key: "deltaIn",
			label: "Δ in",
			num: true,
			render: (s) => <Delta value={s.deltaIn} tip="items in: B vs A" />,
		},
		{
			key: "deltaOut",
			label: "Δ out",
			num: true,
			render: (s) => <Delta value={s.deltaOut} tip="items out: B vs A" />,
		},
		{
			key: "changed",
			label: "Changed",
			render: (s) =>
				s.changed ? (
					<DiffChip kind="changed" />
				) : (
					<span className="text-xs text-muted-foreground">identical</span>
				),
		},
	];

	return (
		<div className="space-y-[var(--sp-5)]">
			<EntityHeader
				breadcrumb={[{ label: "Overview", to: "/" }, { label: "Compare" }]}
				title="Compare runs"
				meta={[
					{
						label: "Run A (base)",
						value: <span className="font-mono text-[11px]">{c.a.shortId}</span>,
					},
					{
						label: "Run B",
						value: <span className="font-mono text-[11px]">{c.b.shortId}</span>,
					},
				]}
				live={compare}
			/>

			<ComparePanels a={c.a} b={c.b} />
			<ComparabilityBadges
				c={{ ...c.comparability, checkFlips: c.checkFlips }}
			/>

			{c.comparability.guards.length > 0 && (
				<ToneAlert tone="warning" title="Comparability guard">
					<ul className="list-disc space-y-1 pl-4">
						{c.comparability.guards.map((g) => (
							<li key={g}>{g}</li>
						))}
					</ul>
				</ToneAlert>
			)}

			<VerdictBanner
				tone={c.verdict.tone}
				sentence={c.verdict.sentence}
				links={c.verdict.links}
				onDrawer={(d) => {
					if (d === "compare") setTab("items");
				}}
			/>

			<div className="flex flex-wrap items-center gap-3">
				<Badge
					variant="outline"
					className={cn("h-5 px-2 text-[11px]", TONE_BADGE_SOFT.success)}
				>
					▲ improved {c.counters.improved}
				</Badge>
				<Badge
					variant="outline"
					className={cn("h-5 px-2 text-[11px]", TONE_BADGE_SOFT.error)}
				>
					▼ regressed {c.counters.regressed}
				</Badge>
				<FilterChips
					groups={[
						{
							id: "view",
							label: "",
							single: true,
							items: [
								{ id: "all", label: "All changes" },
								{
									id: "regressed",
									label: `Regressions only (${c.counters.regressed})`,
								},
							],
						},
					]}
					value={{ view: regressionsOnly ? ["regressed"] : ["all"] }}
					onChange={(next) => setFilter(next)}
				/>
			</div>

			<KpiStrip
				kpis={[
					{
						label: "Coverage A→B",
						termKey: "coverage",
						value: `${fmtRatio(covA)} → ${fmtRatio(covB)}`,
						meter: {
							kind: "ratio",
							value: covB && covB.total > 0 ? covB.matched / covB.total : null,
						},
						secondary:
							covA && covB
								? covB.matched === covA.matched
									? "→ 0 (unchanged)"
									: `Δ ${covB.matched - covA.matched}`
								: "no reference",
					},
					{
						label: primary ? `${primary.name} A→B` : "Headline A→B",
						termKey: "headline",
						value: primary
							? `${formatMetricValue(primary, primary.a)} → ${formatMetricValue(primary, primary.b)}`
							: "—",
						secondary: primary
							? primary.delta == null
								? "Δ n/a — metric missing on one side"
								: `Δ ${primary.delta > 0 ? "+" : ""}${primary.delta}`
							: undefined,
					},
					{
						label: "Changed steps",
						value: `${c.changedSteps} of ${c.stepDiffs.length || c.changedSteps}`,
						secondary: c.changedSteps > 0 ? "steps changed" : "no step changes",
					},
					{
						label: "Check flips",
						termKey: "checks",
						value: c.checkFlips,
						meter: { kind: "ratio", value: c.checkFlips === 0 ? 1 : 0 },
						secondary: c.checkFlips === 0 ? "checks match" : "checks differ",
					},
				]}
			/>

			<Tabs
				value={tab}
				onChange={setTab}
				items={[
					{
						id: "overview",
						label: "Overview",
						content: (
							<div className="space-y-[var(--sp-5)]">
								<div>
									<div className="mb-2 text-[13px] font-semibold">
										Metrics A / B / Δ
									</div>
									{metrics.length > 0 ? (
										<DataTable
											columns={metricColumns}
											rows={metrics}
											rowKey={(m) => `${m.origin ?? "journal"}:${m.name}`}
											size="sm"
										/>
									) : (
										<StateBlock
											kind="no-results"
											title="No regressed metrics"
										/>
									)}
								</div>
								<div>
									<div className="mb-2 text-[13px] font-semibold">
										Golden comparison (aligned by goldenId)
									</div>
									{golden.length > 0 ? (
										<DataTable
											columns={goldenColumns}
											rows={golden}
											rowKey={(m) => m.measure}
											size="sm"
										/>
									) : (
										<StateBlock
											kind="no-results"
											title="No regressed golden measures"
										/>
									)}
								</div>
							</div>
						),
					},
					{
						id: "items",
						label: "Items",
						count: c.itemDiff.rows.length,
						content: (
							<div className="space-y-[var(--sp-4)]">
								<DiffSummary
									removed={c.itemDiff.removed}
									added={c.itemDiff.added}
									moved={c.itemDiff.moved}
									unchanged={c.itemDiff.unchanged}
								/>
								{c.itemDiff.rows.length > 0 ? (
									<DataTable
										columns={itemColumns}
										rows={c.itemDiff.rows}
										rowKey={(r) => `${r.name}-${r.change}`}
										stickyFirst
										size="sm"
									/>
								) : (
									<StateBlock
										kind="empty"
										title="No item-level changes"
										hint="Identity-aligned items are unchanged between A and B."
									/>
								)}
							</div>
						),
					},
					{
						id: "steps",
						label: "Workflow steps",
						count: c.stepDiffs.length,
						content:
							c.stepDiffs.length > 0 ? (
								<DataTable
									columns={stepColumns}
									rows={c.stepDiffs}
									rowKey={(s) => s.stepId}
									size="sm"
								/>
							) : (
								<StateBlock kind="empty" title="No step diffs" />
							),
					},
					{
						id: "result",
						label: "Result",
						content: (
							<div className="space-y-[var(--sp-4)]">
								<ToneAlert
									tone="info"
									title={`${c.resultDiffCount} structural changes`}
								>
									The structural diff between result.json A and B holds{" "}
									{c.resultDiffCount} changes — the count is never capped. Open
									the full result JSONs to inspect every change.
								</ToneAlert>
								<div className="flex flex-wrap gap-2">
									<Button size="sm" variant="outline" asChild>
										<Link to={`/runs/${c.a.id}?tab=result`}>
											Result A <ArrowRight aria-hidden />
										</Link>
									</Button>
									<Button size="sm" variant="outline" asChild>
										<Link to={`/runs/${c.b.id}?tab=result`}>
											Result B <ArrowRight aria-hidden />
										</Link>
									</Button>
								</div>
							</div>
						),
					},
				]}
			/>
		</div>
	);
}
