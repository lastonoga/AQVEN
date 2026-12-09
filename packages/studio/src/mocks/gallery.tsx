import {
	AriMeter,
	AttentionStrip,
	Card,
	type Column,
	DataTable,
	Delta,
	Drawer,
	EntityHeader,
	FieldStructure,
	FilterChips,
	FreshnessStrip,
	GlossaryTerm,
	GoldenIndicator,
	Grid2,
	Grid3,
	JsonViewer,
	KeyValue,
	LegendRow,
	MetaStrip,
	Meter,
	NoteCard,
	type PageSizeOption,
	Pagination,
	PanelHeading,
	PhaseSteps,
	RunProgress,
	ScoreBar,
	SearchInput,
	Section,
	Segmented,
	StateBlock,
	type StateKind,
	StatusBadge,
	Tabs,
	ToneAlert,
	Toolbar,
	ToolbarSpacer,
	VerdictBanner,
	slicePage,
} from "@/components/core";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
	AriHeatmap,
	BarChart,
	ChartBox,
	DiffChip,
	DiffSummary,
	PRESENCE_LEGEND_ITEMS,
	PresenceStrip,
	REP_SQUARES_LEGEND,
	type RepSquare,
	RepSquares,
	Sparkline,
	TrendLine,
	WorkflowGraph,
	type WorkflowNode,
} from "@/components/viz";
import { fmtNumber, fmtRatio, fmtScore, fmtUsd } from "@/lib/format";
import { DOMAIN_ENUMS, type StatusDomain, statusMeta } from "@/lib/tones";
import {
	MATRIX_ID_10,
	PROBE_ID,
	RUN_A_ID,
	RUN_B_ID,
	overviewData,
	useCompare,
	useMatrix,
	useOverview,
	useProbe,
} from "@/mocks";
import type {
	KpiDescriptor,
	MatrixRunRow,
	StabilityReport,
} from "@aqven/shared";
import { ArrowRight, Play, Settings2 } from "lucide-react";
/**
 * Component gallery — dev-only visual check of the core layer (phase 3).
 * Data comes from the mock hooks (real inventory fixtures), never literals.
 * Replaced by real screens in phase 5; not part of the component contract.
 */
import { useMemo, useState } from "react";

const STATE_KINDS: StateKind[] = [
	"running",
	"error",
	"stale",
	"not_computed",
	"no-reference",
	"empty",
	"no-results",
	"no-data",
	"no-runs",
];

function infraKpis(report: StabilityReport): KpiDescriptor[] {
	return [
		{
			label: "Cost",
			termKey: "cost",
			value: fmtUsd(report.infra.costUsd, 3),
			secondary: "all repeats",
		},
		{
			label: "Duration",
			termKey: "duration",
			value: `${(report.infra.durationMs.avg / 1000).toFixed(1)}s`,
			secondary: `avg · min ${(report.infra.durationMs.min / 1000).toFixed(1)}s · max ${(report.infra.durationMs.max / 1000).toFixed(1)}s`,
		},
		{
			label: "Retries",
			value: report.infra.retries,
			secondary: `${report.infra.errorAttempts} error attempts`,
		},
		{ label: "Model", value: report.infra.model, text: true },
		{ label: "Dataset", value: report.infra.datasetLabel, text: true },
	];
}

function findNode(steps: WorkflowNode[], id: string): WorkflowNode | null {
	for (const s of steps) {
		if (s.id === id) return s;
		const nested = s.children ? findNode(s.children, id) : null;
		if (nested) return nested;
	}
	return null;
}

const SECONDARY_PROBE_ID = overviewData().probes[1]?.id ?? PROBE_ID;

export function Gallery() {
	const probe = useProbe(PROBE_ID);
	const secondaryProbe = useProbe(SECONDARY_PROBE_ID);
	const matrix = useMatrix(MATRIX_ID_10);
	const overview = useOverview();
	const compare = useCompare(RUN_A_ID, RUN_B_ID);
	const [drawer, setDrawer] = useState<
		| { kind: "run"; row: MatrixRunRow }
		| { kind: "golden" }
		| { kind: "raw" }
		| { kind: "pair"; i: number; j: number }
		| { kind: "step"; id: string }
		| null
	>(null);
	const [nested, setNested] = useState(false);
	const [tab, setTab] = useState("runs");
	const [view, setView] = useState("byItem");
	const [filters, setFilters] = useState<Record<string, string[]>>({});
	const [search, setSearch] = useState("");
	const [page, setPage] = useState(1);
	const [pageSize, setPageSize] = useState<PageSizeOption>(10);

	const report = matrix.data;
	const issues = useMemo(() => {
		if (!report) return [];
		const kinds = filters.kind ?? [];
		return report.issues.filter(
			(i) =>
				(kinds.length === 0 || kinds.includes(i.kind)) &&
				(search === "" || i.text.toLowerCase().includes(search.toLowerCase())),
		);
	}, [report, filters, search]);
	const pageIssues = slicePage(issues, page, pageSize);

	/* Viz derivations — all from mock DTOs, never literals. */
	const partition = report?.partitionReport ?? null;
	const heatmapLabels = useMemo(() => {
		if (!partition || !report) return [];
		return partition.heatmap.runIds.map(
			(id) => `Rep ${report.runs.find((r) => r.runId === id)?.rep ?? "?"}`,
		);
	}, [partition, report]);
	const repExamples = useMemo(() => {
		if (!partition) return [];
		const out: {
			entityId: string;
			name: string;
			group: string;
			reps: RepSquare[];
		}[] = [];
		for (const m of partition.memberships) {
			const counts = new Map<string, number>();
			for (const c of m.clusters)
				if (c != null) counts.set(c, (counts.get(c) ?? 0) + 1);
			let majority: string | null = null;
			let best = 0;
			for (const [c, k] of counts)
				if (k > best) {
					best = k;
					majority = c;
				}
			/* interesting = mixed presence (not stable, not empty) */
			if (!majority || best === 0 || best === m.clusters.length) continue;
			out.push({
				entityId: m.entityId,
				name: String(m.fields?.name ?? m.entityId),
				group: majority,
				reps: m.clusters.map((c, i) => ({
					n: i + 1,
					present: c === majority,
					group: majority,
				})),
			});
			if (out.length >= 3) break;
		}
		return out;
	}, [partition]);

	if (
		probe.loading ||
		matrix.loading ||
		overview.loading ||
		compare.loading ||
		secondaryProbe.loading
	) {
		return (
			<div className="space-y-4 p-6">
				<Skeleton className="h-8 w-1/3" />
				<Skeleton className="h-24 w-full" />
				<Skeleton className="h-64 w-full" />
			</div>
		);
	}
	if (!probe.data || !report || !overview.data) {
		return <StateBlock kind="error" title="Mock data unavailable" />;
	}
	const p = probe.data;
	const goldenItems = p.golden.items ?? [];
	const chartHeadlines = report.byRunCharts.headline;
	const headlineLabels = [
		...new Set(chartHeadlines.map((headline) => headline.label)),
	];
	const headlineSources = [
		...new Set(chartHeadlines.map((headline) => headline.source)),
	];
	const headlineValues = chartHeadlines.map((headline) => headline.value);

	const runColumns: Column<MatrixRunRow>[] = [
		{
			key: "runId",
			label: "Run",
			render: (r) => (
				<span className="font-mono text-[11px]">{r.runId.slice(0, 8)}</span>
			),
		},
		{ key: "rep", label: "Rep", num: true },
		{
			key: "status",
			label: "Status",
			render: (r) => <StatusBadge domain="run" value={r.status} size="xs" />,
		},
		{
			key: "headline",
			label: "Headline metric",
			termKey: "headline",
			num: true,
			render: (r) =>
				`${r.headline.label}: ${fmtNumber(r.headline.value)} (${r.headline.source})`,
		},
		{
			key: "coverage",
			label: "Coverage",
			termKey: "coverage",
			render: (r) => fmtRatio(r.coverage),
		},
		{
			key: "checks",
			label: "Checks",
			termKey: "checks",
			render: (r) => fmtRatio(r.checks),
		},
		{
			key: "attempts",
			label: "Attempts",
			termKey: "attempts",
			render: (r) => `${r.attempts.ok}/${r.attempts.total}`,
		},
		{
			key: "durationS",
			label: "Duration",
			termKey: "duration",
			num: true,
			render: (r) => `${r.durationS.toFixed(1)}s`,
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
		<div className="mx-auto max-w-[1160px] space-y-[var(--sp-6)] px-4 py-6 text-[13px]">
			<PanelHeading
				title="Core component gallery"
				subtitle="Phase 3 visual check — data from mock hooks (real inventory fixtures). Dev-only; screens arrive in phase 5."
			/>

			<Section title="StatusBadge — enum domains, unknown → neutral raw">
				<div className="space-y-2">
					{(Object.keys(DOMAIN_ENUMS) as StatusDomain[]).map((domain) => (
						<div key={domain} className="flex flex-wrap items-center gap-2">
							<span className="w-20 text-xs text-muted-foreground">
								{domain}
							</span>
							{DOMAIN_ENUMS[domain].map((v) => (
								<StatusBadge key={v} domain={domain} value={v} />
							))}
							<StatusBadge domain={domain} value="future_unknown_value" />
							<StatusBadge
								domain={domain}
								value={DOMAIN_ENUMS[domain][0]}
								size="xs"
								soft
							/>
						</div>
					))}
				</div>
			</Section>

			<Section title="Meters — honest scales, thresholds, null ≠ 0">
				<Grid3>
					<Card>
						<GlossaryTerm termKey="coverage">Found from reference</GlossaryTerm>
						<Meter value={65 / 68} threshold={0.95} tone="warning" />
						<Meter value={null} />
						<AriMeter value={0.897} />
						<AriMeter value={-0.08} />
						<AriMeter value={null} />
					</Card>
					<Card>
						<div className="space-y-2">
							<ScoreBar score={0.91} threshold={0.85} />
							<ScoreBar score={0.79} threshold={0.85} />
							<ScoreBar score={null} threshold={0.85} />
						</div>
					</Card>
					<Card>
						<div className="flex flex-wrap gap-3">
							<Delta value={0.012} />
							<Delta value={-0.004} />
							<Delta value={0} />
							<Delta
								value={-0.003}
								invert
								suffix="$"
								tip="vs base run (cost: lower is better)"
							/>
							<Delta value={12} invert suffix="s" />
						</div>
						<LegendRow
							className="mt-3"
							items={[
								{ color: "var(--success)", label: "identical" },
								{ color: "var(--warning)", label: "moderate" },
								{ color: "var(--error)", label: "weak" },
							]}
						/>
					</Card>
				</Grid3>
			</Section>

			<Section title="EntityHeader — probe (breadcrumb → uuid → freshness → verdict → KPI)">
				<EntityHeader
					breadcrumb={[
						{ label: "Overview", to: "/" },
						{ label: "Probes" },
						{ label: p.id },
					]}
					title={p.id}
					uuid={p.hash}
					subtitle={p.description}
					meta={[
						{
							label: "Model",
							value: <span className="font-mono text-[11px]">{p.model}</span>,
						},
					]}
					dataset={{
						name: p.dataset.label,
						source: p.dataset.note || undefined,
						ref: p.dataset.ref || undefined,
					}}
					status={p.status}
					statusDomain="run"
					freshness={p.freshness}
					onRecompute={() => undefined}
					golden={p.golden}
					headline={p.headline}
					kpis={p.qualityKpis}
					secondary={p.processKpis}
					primaryAction={
						<>
							<Button size="sm" variant="outline">
								<Settings2 aria-hidden /> Configure
							</Button>
							<Button size="sm">
								<Play aria-hidden /> Launch run
							</Button>
						</>
					}
				/>
			</Section>

			<Section title="MetaStrip — matrix infra as KPI cards (R32/R34 text values)">
				<MetaStrip kpis={infraKpis(report)} />
			</Section>

			<Section title="States — 9 kinds, one pattern; reason + action">
				<div className="space-y-3">
					{STATE_KINDS.map((kind) => (
						<StateBlock
							key={kind}
							kind={kind}
							reason={
								kind === "stale"
									? "probe hash changed 4d8e568c → 9a1c02f7"
									: undefined
							}
							pct={kind === "running" ? 42 : undefined}
							partial={
								kind === "running"
									? "step evaluate · attempt 2 · 31/68 items"
									: undefined
							}
							actions={
								<Button size="xs" variant="outline">
									Primary action
								</Button>
							}
						/>
					))}
					<PhaseSteps
						phases={[
							{ label: "extract", done: true },
							{ label: "evaluate", active: true },
							{ label: "checks" },
						]}
					/>
					<RunProgress pct={64} />
					<RunProgress pct={null} />
					<Grid2>
						<ToneAlert tone="info" title="LLM calls">
							Attempts are billed per call; retries counted separately.
						</ToneAlert>
						<ToneAlert tone="warning" title="Draft reference">
							This golden set is a draft — approve before full runs.
						</ToneAlert>
					</Grid2>
				</div>
			</Section>

			<Section title="Freshness + golden + verdict">
				<div className="space-y-3">
					<FreshnessStrip
						state="fresh"
						computedAt={report.freshness.computedAt}
						golden={report.golden}
					/>
					<FreshnessStrip
						state="stale"
						computedAt={report.freshness.computedAt}
						staleReasons={["probe hash changed", "2 new runs"]}
						recompute={{ onAction: () => undefined }}
					/>
					<FreshnessStrip
						state="not_computed"
						recompute={{
							disabledReason: "Embedder unavailable: EMBEDDER_API_KEY not set",
						}}
					/>
					<GoldenIndicator
						binding={{ bound: false, kind: "file" }}
						onBind={() => undefined}
					/>
					<VerdictBanner
						tone="warning"
						sentence="Grouping is moderate across repeats — 89 items need attention."
						links={[
							{ label: "Issues", drawer: "issues" },
							{ label: "Partition", to: "/" },
						]}
						onDrawer={() => setDrawer({ kind: "raw" })}
					/>
				</div>
			</Section>

			<Section
				title="DataTable — sticky first, rowlink → drawer, whole-cell heat, showing N of M"
				subtitle="Scroll is horizontal and lives only inside the table wrapper (R27)."
			>
				<Toolbar>
					<SearchInput
						value={search}
						onChange={(v) => {
							setSearch(v);
							setPage(1);
						}}
						ariaLabel="Search issues"
					/>
					<FilterChips
						groups={[
							{
								id: "kind",
								label: "Kind",
								items: DOMAIN_ENUMS.issueKind.map((k) => ({
									id: k,
									label: statusMeta("issueKind", k).label,
									count: report.issues.filter((i) => String(i.kind) === k)
										.length,
								})),
							},
						]}
						value={filters}
						onChange={(next) => {
							setFilters(next);
							setPage(1);
						}}
					/>
					<ToolbarSpacer />
					<Segmented
						items={[
							{ id: "byItem", label: "By item" },
							{ id: "raw", label: "Raw values" },
						]}
						value={view}
						onChange={setView}
						ariaLabel="Fields view"
					/>
				</Toolbar>
				{view === "byItem" ? (
					<>
						<DataTable
							columns={runColumns}
							rows={report.runs}
							rowKey={(r) => r.runId}
							stickyFirst
							size="sm"
							onRowClick={(row) => setDrawer({ kind: "run", row })}
						/>
						<div className="mt-4">
							<DataTable
								columns={[
									{ key: "text", label: "Item" },
									{
										key: "kind",
										label: "Kind",
										render: (r) => (
											<StatusBadge
												domain="issueKind"
												value={String(r.kind)}
												size="xs"
												soft
											/>
										),
									},
									{
										key: "present",
										label: "Presence",
										termKey: "presence",
										render: (r) => `${r.present}/${r.runs}`,
									},
									{
										key: "nearestScore",
										label: "Nearest",
										render: (r) => (
											<ScoreBar
												score={r.nearestScore}
												threshold={r.threshold}
											/>
										),
									},
								]}
								rows={pageIssues}
								rowKey={(r) => r.id}
								total={issues.length}
								footer={
									<span>filters applied · full access via pagination</span>
								}
							/>
							<Pagination
								className="mt-2"
								page={page}
								perPage={
									pageSize === "all" ? Math.max(1, issues.length) : pageSize
								}
								pageSize={pageSize}
								onPageSizeChange={setPageSize}
								total={issues.length}
								onPage={setPage}
							/>
						</div>
					</>
				) : (
					<DataTable
						columns={[
							{ key: "name", label: "Reference item" },
							...Array.from({ length: report.runs.length }, (_, i) => ({
								key: `rep-${i}`,
								label: `R${i + 1}`,
								render: (
									r: StabilityReport["fieldsData"]["rawValues"][number],
								) => {
									const cell = r.cells[i];
									const frac = cell?.passedFraction ?? 0;
									return {
										content: cell?.value ?? "—",
										bg: `color-mix(in srgb, var(--success) ${Math.round(frac * 55)}%, var(--card))`,
									};
								},
							})),
						]}
						rows={report.fieldsData.rawValues.slice(0, 8)}
						rowKey={(r) => r.goldenId}
						stickyFirst
						total={report.fieldsData.rawValues.length}
						footer={
							<Button
								size="xs"
								variant="outline"
								onClick={() => setDrawer({ kind: "raw" })}
							>
								Show all ({report.fieldsData.rawValues.length}){" "}
								<ArrowRight aria-hidden />
							</Button>
						}
					/>
				)}
			</Section>

			<Section title="Tabs with counts + golden preview (8 of 68, full access)">
				<Tabs
					items={[
						{
							id: "runs",
							label: "Runs",
							count: report.runs.length,
							content: (
								<KeyValue>{report.runs.length} repeats in this matrix</KeyValue>
							),
						},
						{
							id: "issues",
							label: "Issues",
							count: report.issues.length,
							content: (
								<KeyValue>
									{report.neverCount ?? "n/a"} blind spots · {report.flakyCount}{" "}
									flaky
								</KeyValue>
							),
						},
						{
							id: "golden",
							label: "Golden",
							count: goldenItems.length,
							content: (
								<DataTable
									columns={[
										{ key: "name", label: "Name" },
										{ key: "kind", label: "Kind" },
										{ key: "group", label: "Group" },
										{
											key: "matched",
											label: "Matched",
											render: (r) => (
												<StatusBadge
													domain="check"
													value={r.matched ? "passed" : "failed"}
													size="xs"
												/>
											),
										},
									]}
									rows={goldenItems.slice(0, 8)}
									rowKey={(r) => r.id}
									total={goldenItems.length}
									footer={
										<Button
											size="xs"
											variant="outline"
											onClick={() => setDrawer({ kind: "golden" })}
										>
											Full table ({goldenItems.length}){" "}
											<ArrowRight aria-hidden />
										</Button>
									}
								/>
							),
						},
					]}
					value={tab}
					onChange={setTab}
				/>
			</Section>

			<Section title="AttentionStrip + notes + JSON + structured fields">
				<AttentionStrip
					items={[
						{
							label: "coverage regressions",
							count: overview.data.attention.regressions,
							to: "/",
						},
						{
							label: "stale reports",
							count: overview.data.attention.staleReports,
							to: "/",
						},
						{
							label: "error probes",
							count: overview.data.attention.errorProbes,
							to: "/",
						},
					]}
				/>
				<Grid2>
					<div className="space-y-2">
						<NoteCard
							kind="human"
							text="Owner accepted the smoke before the full matrix."
							meta="23 Nov 2026"
						/>
						<NoteCard
							kind="auto"
							text="run_golden recomputed after probe hash change."
							meta="auto"
						/>
						<FieldStructure
							title="partition spec"
							rows={[
								{ key: "of", value: "items", mono: true },
								{ key: "clusterBy", value: "group", mono: true },
								{
									key: "method",
									value: "cosineKernel (cosine) on word stem + numbers exact",
								},
							]}
						/>
					</div>
					<JsonViewer
						data={{
							ari: report.partitionReport?.ari,
							runs: report.runs.length,
							gates: report.matchingRules.gates.map((g) => g.field),
						}}
						title="report summary"
						defaultOpen
					/>
				</Grid2>
			</Section>

			{/* ---------- Phase 4: custom viz ---------- */}
			<Section
				title="Viz — Sparkline (shared 0.5–1.0 axis stated once; local scale in tip; gaps not joined)"
				subtitle="Phase 4 visual check — trends from probe summaries; endpoint dot + latest value at right."
			>
				<Card>
					<div className="space-y-2">
						{overview.data.probes.map((pr) => (
							<div
								key={pr.id}
								className="flex flex-wrap items-center justify-between gap-2"
							>
								<span className="font-mono text-xs text-accent">{pr.id}</span>
								<Sparkline values={pr.trend} shared={[0.5, 1]} />
							</div>
						))}
						<div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2">
							<span className="text-xs text-secondary-foreground">
								local scale (shared=null, R37) · gap in series
							</span>
							<Sparkline values={[0.7, 0.72, 0.71, null, 0.74]} shared={null} />
						</div>
					</div>
				</Card>
			</Section>

			<Section title="Viz — TrendLine (fixed axis) + BarChart (from zero) in ChartBox">
				<ChartBox
					title={
						<GlossaryTerm termKey="coverage">
							Coverage across the series
						</GlossaryTerm>
					}
					hint="fixed axis 0–1 · target 0.95"
				>
					<TrendLine
						values={overview.data.probes[0].trend}
						min={0}
						max={1}
						target={0.95}
						labels={overview.data.probes[0].trend.map((_, i) => `r${i + 1}`)}
					/>
				</ChartBox>
				<Grid3>
					<ChartBox
						title={
							<GlossaryTerm termKey="headline">
								{`${headlineLabels.join(" / ") || "Headline metric"} by run`}
							</GlossaryTerm>
						}
						hint={`${headlineSources.join(" · ") || "no metric"} · outlier >1.5×avg`}
					>
						{headlineValues.every((value) => value != null) ? (
							<BarChart
								values={headlineValues as number[]}
								fmtKind="int"
								labels={report.runs.map((r) => String(r.rep))}
							/>
						) : (
							<StateBlock
								kind="no-data"
								title="Headline metric unavailable for one or more runs"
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
							labels={report.runs.map((r) => String(r.rep))}
						/>
					</ChartBox>
					<ChartBox
						title={<GlossaryTerm termKey="cost">Cost by run</GlossaryTerm>}
						hint="outlier >1.5×avg"
					>
						<BarChart
							values={report.byRunCharts.costUsd}
							fmtKind="usd3"
							labels={report.runs.map((r) => String(r.rep))}
						/>
					</ChartBox>
				</Grid3>
			</Section>

			<Section
				title="Viz — AriHeatmap (buckets b0…b6, degenerate hatched, click → pair drawer)"
				subtitle="Numbers at ≤12 runs · legend in words · horizontal scroll only in the heatmap wrapper."
			>
				{partition ? (
					<AriHeatmap
						labels={heatmapLabels}
						values={partition.heatmap.values}
						onCellClick={(i, j) => setDrawer({ kind: "pair", i, j })}
					/>
				) : (
					<StateBlock kind="no-data" title="Partition report unavailable" />
				)}
			</Section>

			<Section title="Viz — PresenceStrip + RepSquares (digit centered, group name above)">
				<Grid2>
					<Card>
						<GlossaryTerm termKey="presence">
							Item presence across runs
						</GlossaryTerm>
						<div className="mt-2 space-y-2">
							{report.issues.slice(0, 3).map((issue) => (
								<div key={issue.id} className="flex items-center gap-3">
									<span className="w-40 truncate text-xs">{issue.text}</span>
									<PresenceStrip
										states={issue.presence}
										labels={report.runs.map((r) => `Rep ${r.rep}`)}
									/>
									<span className="text-xs tabular-nums text-secondary-foreground">
										{issue.present}/{issue.runs}
									</span>
								</div>
							))}
							{report.stepStatuses.slice(0, 1).map((s) => (
								<div key={s.stepId} className="flex items-center gap-3">
									<span className="w-40 truncate font-mono text-xs">
										{s.stepId}
									</span>
									<PresenceStrip
										states={s.states}
										labels={report.runs.map((r) => `Rep ${r.rep}`)}
									/>
								</div>
							))}
						</div>
						<LegendRow className="mt-3" items={PRESENCE_LEGEND_ITEMS} />
					</Card>
					<Card>
						<span className="text-[13px] font-medium">Group by run</span>
						<div className="mt-2 space-y-3">
							{repExamples.map((ex) => (
								<div key={ex.entityId}>
									<div className="text-xs text-accent">{ex.name}</div>
									<RepSquares
										reps={ex.reps}
										group={ex.group}
										className="mt-1"
									/>
								</div>
							))}
						</div>
						<LegendRow className="mt-3" items={REP_SQUARES_LEGEND} />
					</Card>
				</Grid2>
			</Section>

			<Section title="Viz — DiffSummary + DiffChip (compare A/B)">
				{compare.data ? (
					<Card>
						<DiffSummary
							removed={compare.data.itemDiff.removed}
							added={compare.data.itemDiff.added}
							moved={compare.data.itemDiff.moved}
							unchanged={compare.data.itemDiff.unchanged}
						/>
						<div className="mt-2 flex flex-wrap gap-1.5">
							<DiffChip kind="added" />
							<DiffChip kind="removed" />
							<DiffChip kind="moved" />
							<DiffChip kind="changed" />
						</div>
					</Card>
				) : (
					<StateBlock kind="no-data" title="Compare unavailable" />
				)}
			</Section>

			<Section
				title="Viz — WorkflowGraph (Probe only, R22; click node → schema drawer; foreach sub-graph)"
				subtitle="Definition-level contracts; status tone when present, neutral dot otherwise."
			>
				<Grid2>
					<Card>
						<span className="text-[13px] font-medium">
							{p.id} · {p.definition.pipeline.length} steps
						</span>
						<WorkflowGraph
							steps={p.definition.pipeline}
							onNodeClick={(id) => setDrawer({ kind: "step", id })}
							className="mt-2"
						/>
					</Card>
					<Card>
						<span className="text-[13px] font-medium">
							{secondaryProbe.data
								? `${secondaryProbe.data.id} · foreach children`
								: "foreach example"}
						</span>
						{secondaryProbe.data && (
							<WorkflowGraph
								steps={secondaryProbe.data.definition.pipeline}
								onNodeClick={(id) => setDrawer({ kind: "step", id })}
								className="mt-2"
							/>
						)}
					</Card>
				</Grid2>
			</Section>

			{/* Drawers: level 1 (run / golden / raw) + level 2 nested */}
			<Drawer
				open={drawer?.kind === "run"}
				onOpenChange={(open) => !open && setDrawer(null)}
				title={
					drawer?.kind === "run"
						? `Run ${drawer.row.runId.slice(0, 8)} · rep ${drawer.row.rep}`
						: "Run"
				}
			>
				{drawer?.kind === "run" && (
					<>
						<FieldStructure
							title="Execution"
							rows={[
								{
									key: "status",
									value: (
										<StatusBadge
											domain="run"
											value={drawer.row.status}
											size="xs"
										/>
									),
								},
								{
									key: drawer.row.headline.label,
									value: `${fmtNumber(drawer.row.headline.value)} (${drawer.row.headline.source})`,
								},
								{ key: "coverage", value: fmtRatio(drawer.row.coverage) },
								{ key: "cost", value: fmtUsd(drawer.row.costUsd) },
							]}
						/>
						<JsonViewer data={drawer.row} title="run row JSON" defaultOpen />
						<Button size="sm" variant="outline" onClick={() => setNested(true)}>
							Open nested drawer (level 2)
						</Button>
					</>
				)}
			</Drawer>
			<Drawer
				open={drawer?.kind === "golden"}
				onOpenChange={(open) => !open && setDrawer(null)}
				title={`Golden items — full table (${goldenItems.length})`}
			>
				<DataTable
					columns={[
						{ key: "name", label: "Name" },
						{ key: "kind", label: "Kind" },
						{ key: "group", label: "Group" },
					]}
					rows={goldenItems}
					rowKey={(r) => r.id}
					size="sm"
				/>
			</Drawer>
			<Drawer
				open={drawer?.kind === "raw"}
				onOpenChange={(open) => !open && setDrawer(null)}
				title={`Raw values — all ${report.fieldsData.rawValues.length} reference items`}
			>
				<DataTable
					columns={[
						{ key: "name", label: "Reference item" },
						...Array.from({ length: report.runs.length }, (_, i) => ({
							key: `rep-${i}`,
							label: `R${i + 1}`,
							render: (
								r: StabilityReport["fieldsData"]["rawValues"][number],
							) => {
								const cell = r.cells[i];
								const frac = cell?.passedFraction ?? 0;
								return {
									content: cell?.value ?? "—",
									bg: `color-mix(in srgb, var(--success) ${Math.round(frac * 55)}%, var(--card))`,
								};
							},
						})),
					]}
					rows={report.fieldsData.rawValues}
					rowKey={(r) => r.goldenId}
					stickyFirst
					size="sm"
				/>
			</Drawer>
			<Drawer
				open={nested}
				onOpenChange={setNested}
				level={2}
				title="Nested drawer (level 2 of 2)"
			>
				<p className="text-secondary-foreground">
					Escape, overlay click, close button and trigger re-click all close
					this panel; focus returns to the trigger. No layout shift.
				</p>
				<JsonViewer
					data={{ nested: true, score: fmtScore(0.897) }}
					title="nested JSON"
					defaultOpen
				/>
			</Drawer>
			<Drawer
				open={drawer?.kind === "pair"}
				onOpenChange={(open) => !open && setDrawer(null)}
				title={
					drawer?.kind === "pair" && partition
						? `Pair ${heatmapLabels[drawer.i]} × ${heatmapLabels[drawer.j]}`
						: "Pair"
				}
			>
				{drawer?.kind === "pair" &&
					partition &&
					(() => {
						const ids = partition.heatmap.runIds;
						const a = ids[drawer.i];
						const b = ids[drawer.j];
						const pair = partition.pairs.find(
							(pr) =>
								(pr.aRunId === a && pr.bRunId === b) ||
								(pr.aRunId === b && pr.bRunId === a),
						);
						return pair ? (
							<>
								<FieldStructure
									title="Pair metrics"
									rows={[
										{ key: "ARI", value: fmtScore(pair.ari), mono: true },
										{ key: "F1", value: fmtScore(pair.f1), mono: true },
										{ key: "shared entities", value: pair.intersectionSize },
										{
											key: "degenerate",
											value: pair.degenerate ? "yes" : "no",
										},
									]}
								/>
								<JsonViewer data={pair} title="pair JSON" defaultOpen />
							</>
						) : (
							<StateBlock
								kind="no-data"
								title="Pair not in report"
								hint="Self pair or missing measurement."
							/>
						);
					})()}
			</Drawer>
			<Drawer
				open={drawer?.kind === "step"}
				onOpenChange={(open) => !open && setDrawer(null)}
				title={
					drawer?.kind === "step" ? `Step contract · ${drawer.id}` : "Step"
				}
			>
				{drawer?.kind === "step" &&
					(() => {
						const node =
							findNode(p.definition.pipeline, drawer.id) ??
							(secondaryProbe.data
								? findNode(secondaryProbe.data.definition.pipeline, drawer.id)
								: null);
						if (!node)
							return <StateBlock kind="no-data" title="Step not found" />;
						const contract = node as WorkflowNode & {
							inputSchema?: unknown;
							outputSchema?: unknown;
							agent?: string;
							prompt?: string;
						};
						return (
							<>
								<FieldStructure
									title="Contract"
									rows={[
										{ key: "pattern", value: node.pattern, mono: true },
										{ key: "purpose", value: node.purpose ?? "—" },
										{ key: "LLM", value: node.llm ? "yes" : "no" },
										...(contract.agent
											? [{ key: "agent", value: contract.agent, mono: true }]
											: []),
									]}
								/>
								<JsonViewer
									data={contract.inputSchema ?? null}
									title="Input JSON Schema"
									defaultOpen
								/>
								<JsonViewer
									data={contract.outputSchema ?? null}
									title="Output JSON Schema"
									defaultOpen
								/>
							</>
						);
					})()}
			</Drawer>
		</div>
	);
}
