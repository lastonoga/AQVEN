import type { Column, PageSizeOption } from "@/components/core";
import {
	DataTable,
	Drawer,
	EntityHeader,
	KeyValue,
	Pagination,
	StateBlock,
	Tabs,
	ToneAlert,
	resolveQueryPerPage,
} from "@/components/core";
import { GlossaryTerm } from "@/components/core";
import { Button } from "@/components/ui/button";
import { ChartBox, DiffSummary, TrendLine } from "@/components/viz";
import {
	BindingCard,
	type GoldenReportRow,
} from "@/features/shared/binding-card";
import {
	GoldenItemsTable,
	deriveGoldenItemFieldKeys,
	getGoldenItemFieldText,
} from "@/features/shared/golden-tables";
import { RunCardList } from "@/features/shared/run-card";
import { VersionsTable } from "@/features/shared/versions-table";
import {
	useApiMode,
	useProbe,
	useProbeRuns,
	useProbeVersions,
	useRecompute,
	useRecomputeEvaluation,
	useRun,
} from "@/lib/api";
import { datasetCardOf, ratioFraction } from "@/lib/format";
import { runInProgress } from "@/lib/live";
import { statusMeta } from "@/lib/tones";
import {
	ArrowRight,
	BookMarked,
	GitCompareArrows,
	LoaderCircle,
	Play,
	RefreshCw,
	Settings2,
} from "lucide-react";
/**
 * Probe (/probes/:id) — unified EntityHeader (dataset = LABEL, R38),
 * quality KPIs first, process secondary; tabs Runs / Review / Definition /
 * Versions. Run smoke / Run full / Stability matrix open config drawers
 * (R38); «Open stability matrix» navigates when a matrix group exists.
 * States (done/stale/running/error/not_computed/no-reference/no-runs) are
 * DATA variants rendered through StateBlock.
 */
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";

import { ScreenSkeleton } from "@/components/layout/app-shell";
import { MatrixConfigDrawer } from "@/features/config/matrix-config-drawer";
import { RunConfigDrawer } from "@/features/config/run-config-drawer";
import { NotFound, ScreenError, useTabParam } from "@/features/shared/screen";
import { DefinitionTab } from "./definition-tab";
import { ValidationStrip } from "./validation-strip";

const TABS = ["runs", "review", "definition", "versions"] as const;

export default function ProbeScreen() {
	const { id = "" } = useParams();
	const navigate = useNavigate();
	const probe = useProbe(id);
	const [runsPage, setRunsPage] = useState(1);
	const [runsPageSize, setRunsPageSize] = useState<PageSizeOption>(6);
	const runs = useProbeRuns(id, {
		page: runsPage,
		perPage: resolveQueryPerPage(runsPageSize),
	});
	const latest = useProbeRuns(id, { page: 1, perPage: 2 });
	const series = useProbeRuns(id, { page: 1, perPage: 12 });
	const versions = useProbeVersions(id);
	const [tab, setTab] = useTabParam(TABS, "runs");

	const [cfg, setCfg] = useState<"smoke" | "full" | "matrix" | null>(null);
	const [blindOpen, setBlindOpen] = useState(false);
	const [partitionOpen, setPartitionOpen] = useState(false);
	const {
		pending: recomputePending,
		error: recomputeError,
		recompute,
	} = useRecompute();
	const evalRecompute = useRecomputeEvaluation();
	const mode = useApiMode();

	const p = probe.data;
	const latestRun = latest.data?.items[0] ?? null;
	const prevRun = latest.data?.items[1] ?? null;
	const latestDetail = useRun(latestRun?.id ?? "");

	if (probe.loading) return <ScreenSkeleton />;
	if (probe.error)
		return <ScreenError error={probe.error} reload={probe.reload} />;
	if (!p)
		return <NotFound what="Probe" to="/probes" toLabel="Back to Probes" />;

	/* R49: recompute is an immediate action, never a drawer. Failure is
	   surfaced as data (gap #13 endpoint live; probe id targets the report
	   backing the probe freshness — latest run_golden, else latest matrix). */
	const doRecompute = () => {
		void recompute("run_golden", p.id).then((ok) => {
			if (ok) probe.reload();
		});
	};

	/* Blind spots come from the latest PERSISTED report (matched is a per-run
	   property, not of the binding — §7.1). */
	const latestReport = latestDetail.data?.goldenReport ?? null;
	const missingItems = (p.golden.items ?? [])
		.map((i) => ({
			...i,
			matched: latestReport?.rows.find((r) => r.goldenId === i.id)?.matched,
		}))
		.filter((i) => i.matched === false);
	const trendValues = (series.data?.items ?? [])
		.map((r) => ratioFraction(r.coverage))
		.reverse();
	const trendLabels = (series.data?.items ?? [])
		.map((r) => r.shortId)
		.reverse();

	const stateBlock =
		p.rollup.runs === 0 ? (
			<StateBlock
				kind="no-runs"
				actions={
					<Button size="xs" onClick={() => setCfg("smoke")}>
						<Play aria-hidden /> Run smoke
					</Button>
				}
			/>
		) : runInProgress(p.status) ? (
			<StateBlock
				kind="running"
				pct={
					p.rollup.runs > 0
						? Math.round((p.rollup.done / p.rollup.runs) * 100)
						: null
				}
				partial={`${p.rollup.running} run(s) in progress, results appear as steps complete`}
			/>
		) : statusMeta("run", p.status).tone === "error" ? (
			<StateBlock
				kind="error"
				reason={p.headline?.sentence}
				actions={
					latestRun && (
						<Button size="xs" variant="outline" asChild>
							<Link to={`/runs/${latestRun.id}`}>Open latest run</Link>
						</Button>
					)
				}
			/>
		) : p.freshness?.state === "not_computed" ? (
			<StateBlock
				kind="not_computed"
				actions={
					<Button size="xs" variant="outline" onClick={doRecompute}>
						Recompute
					</Button>
				}
			/>
		) : /* R63 (@572): NO stale StateBlock here — the freshness
		       strip is the ONE place with the stale badge + reasons + Recompute;
		       a second block below duplicated them. */
		!p.golden.bound ? (
			<StateBlock
				kind="no-reference"
				actions={
					<>
						{p.rollup.done > 0 && (
							<Button
								size="xs"
								variant="outline"
								disabled={evalRecompute.pending || mode === "mocks"}
								onClick={() => {
									void evalRecompute
										.recomputeEvaluation("probe", p.id)
										.then((res) => {
											if (res) probe.reload();
										});
								}}
							>
								{evalRecompute.pending ? (
									<LoaderCircle aria-hidden className="animate-spin" />
								) : (
									<RefreshCw aria-hidden />
								)}
								{evalRecompute.pending ? "Recomputing…" : "Recompute checks"}
							</Button>
						)}
						<Button size="xs" variant="outline" asChild>
							<Link to={`/golden/${p.id}`}>
								<BookMarked aria-hidden /> Bind golden
							</Link>
						</Button>
					</>
				}
			/>
		) : null;

	const onDrawer = (drawerId: string) => {
		if (drawerId === "issues") setBlindOpen(true);
		else if (drawerId === "partition") setPartitionOpen(true);
		else if (drawerId === "recompute") doRecompute();
		else if (drawerId === "golden") navigate(`/golden/${p.id}`);
		else if (drawerId === "attempt" && latestRun)
			navigate(`/runs/${latestRun.id}?tab=steps`);
	};

	const reviewReports: GoldenReportRow[] = latestDetail.data?.goldenReport
		? [
				{
					runId: latestDetail.data.id,
					shortId: latestDetail.data.shortId,
					state: latestDetail.data.goldenReport.reportState,
					coverage: latestDetail.data.coverage,
					computedAt: latestDetail.data.goldenReport.computedAt,
				},
			]
		: [];

	const partition = latestDetail.data?.goldenReport?.partition ?? null;

	return (
		<div className="space-y-[var(--sp-5)]">
			<EntityHeader
				breadcrumb={[
					{ label: "Overview", to: "/" },
					{ label: "Probes", to: "/probes" },
					{ label: p.id },
				]}
				title={p.id}
				uuid={p.hash}
				/* R62 (@572): compact one-row header cells (R58 pattern) — Model +
				   counts + Dataset share a single row; long values in tooltips. */
				compactMeta
				meta={[
					{ label: "Model", value: p.model, mono: true, tip: p.model },
					{ label: "Runs", value: p.rollup.runs },
					{ label: "Done", value: p.rollup.done },
					{ label: "Error", value: p.rollup.error },
					{ label: "Aborted", value: p.rollup.aborted },
					...(p.rollup.running > 0
						? [{ label: "Running", value: p.rollup.running }]
						: []),
				]}
				dataset={datasetCardOf(p.dataset)}
				status={p.status}
				freshness={p.freshness}
				onRecompute={doRecompute}
				recomputePending={recomputePending}
				golden={p.golden}
				headline={p.headline}
				kpis={p.qualityKpis}
				secondary={p.processKpis}
				onDrawer={onDrawer}
				stateBlock={stateBlock}
				live={probe}
				primaryAction={
					<>
						<Button
							size="sm"
							disabled={!latestRun || !prevRun}
							onClick={() =>
								latestRun &&
								prevRun &&
								navigate(`/compare?a=${prevRun.id}&b=${latestRun.id}`)
							}
						>
							<GitCompareArrows aria-hidden /> Compare latest
						</Button>
						<Button size="sm" variant="outline" onClick={() => setCfg("smoke")}>
							<Play aria-hidden /> Run smoke
						</Button>
						<Button size="sm" variant="outline" onClick={() => setCfg("full")}>
							<Play aria-hidden /> Run full
						</Button>
						<Button
							size="sm"
							variant="outline"
							onClick={() => setCfg("matrix")}
						>
							<Settings2 aria-hidden /> Stability matrix
						</Button>
					</>
				}
			/>

			{/* R75: definition validation (the CLI validate checks) — the strip
			    is the header entry; the cards live in the Definition tab.
			    Healthy probe → no validation field → nothing renders. */}
			<ValidationStrip
				validation={p.validation}
				onOpen={() => {
					setTab("definition");
					requestAnimationFrame(() => {
						document
							.getElementById("def-validation")
							?.scrollIntoView({ behavior: "smooth", block: "start" });
					});
				}}
			/>

			{/* Recompute failure is data (gap #13 endpoint live: gated/conflict errors). */}
			{(recomputeError || evalRecompute.error) && (
				<ToneAlert tone="error" title="Recompute failed">
					{(recomputeError ?? evalRecompute.error)?.message}
				</ToneAlert>
			)}

			<Tabs
				value={tab}
				onChange={setTab}
				items={[
					{
						id: "runs",
						label: "Runs",
						count: p.rollup.runs,
						content: (
							<div className="space-y-[var(--sp-4)]">
								{trendValues.some((v) => v != null) &&
									(() => {
										const recallTarget =
											p.definition.goldenTargets?.recall ??
											p.golden.targets?.recall;
										const shownRuns =
											series.data?.items.length ?? trendValues.length;
										const totalRuns = series.data?.total ?? p.rollup.runs;
										return (
											<ChartBox
												title={
													<GlossaryTerm termKey="coverage">
														Coverage across the series
													</GlossaryTerm>
												}
												hint={`latest ${shownRuns} of ${totalRuns} runs · axis 0–1${recallTarget != null ? `, target ${recallTarget}` : ""}`}
											>
												<TrendLine
													values={trendValues}
													min={0}
													max={1}
													target={recallTarget}
													labels={trendLabels}
												/>
											</ChartBox>
										);
									})()}
								{runs.loading ? (
									<KeyValue>Loading runs…</KeyValue>
								) : runs.error ? (
									<ScreenError error={runs.error} reload={runs.reload} />
								) : runs.data && runs.data.items.length > 0 ? (
									<>
										<RunCardList runs={runs.data.items} />
										<Pagination
											page={runs.data.page}
											perPage={runs.data.perPage}
											pageSize={runsPageSize}
											onPageSizeChange={setRunsPageSize}
											total={runs.data.total}
											onPage={setRunsPage}
										/>
									</>
								) : (
									<StateBlock
										kind="no-runs"
										actions={
											<Button size="xs" onClick={() => setCfg("smoke")}>
												<Play aria-hidden /> Run smoke
											</Button>
										}
									/>
								)}
							</div>
						),
					},
					{
						id: "review",
						label: "Review",
						content: (
							<div className="space-y-[var(--sp-4)]">
								<BindingCard
									binding={p.golden}
									reports={reviewReports}
									onOpenFile={() => navigate(`/golden/${p.id}`)}
								/>
								{p.golden.bound &&
									p.golden.items &&
									p.golden.items.length > 0 && (
										<GoldenItemsTable
											items={p.golden.items.map((i) => ({
												...i,
												matched: latestReport?.rows.find(
													(r) => r.goldenId === i.id,
												)?.matched,
											}))}
											report={latestReport ?? undefined}
											fieldContent={p.golden.fieldContent}
											baseRef={p.golden.target}
											matchedLabel="In latest run"
										/>
									)}
							</div>
						),
					},
					{
						id: "definition",
						label: "Definition",
						content: (
							<DefinitionTab
								definition={p.definition}
								probeId={p.id}
								validation={p.validation}
								onGoldenNavigate={() => setTab("review")}
							/>
						),
					},
					{
						id: "versions",
						label: "Versions",
						count: versions.data?.length,
						content: versions.loading ? (
							<KeyValue>Loading versions…</KeyValue>
						) : versions.error ? (
							<ScreenError error={versions.error} reload={versions.reload} />
						) : (
							<VersionsTable versions={versions.data ?? []} probeId={p.id} />
						),
					},
				]}
			/>

			{/* Config drawers (R38) — lazy-mounted when opened; mock never launches */}
			{cfg === "smoke" && (
				<RunConfigDrawer
					probeId={p.id}
					kind="smoke"
					probeModel={p.model}
					open
					onOpenChange={(o) => !o && setCfg(null)}
					onSwitchToMatrix={() => setCfg("matrix")}
				/>
			)}
			{cfg === "full" && (
				<RunConfigDrawer
					probeId={p.id}
					kind="full"
					probeModel={p.model}
					open
					onOpenChange={(o) => !o && setCfg(null)}
					onSwitchToMatrix={() => setCfg("matrix")}
				/>
			)}
			{cfg === "matrix" && (
				<MatrixConfigDrawer
					probeId={p.id}
					probeModel={p.model}
					existingMatrixId={latestRun?.matrixId}
					open
					onOpenChange={(o) => !o && setCfg(null)}
				/>
			)}

			{/* Blind spots = missing reference items (data, not literals) */}
			<Drawer
				open={blindOpen}
				onOpenChange={setBlindOpen}
				title="Blind spots"
				description="Reference items no run item passes the full rule for"
			>
				{missingItems.length > 0 ? (
					<>
						<KeyValue>
							{missingItems.length} reference items are not found by the latest
							run.
						</KeyValue>
						<DataTable
							columns={
								[
									{
										key: "name",
										label: "Reference item",
										render: (i) => (
											<span className="text-xs font-medium">{i.name}</span>
										),
									},
									...deriveGoldenItemFieldKeys(missingItems).map(
										(fieldKey): Column<(typeof missingItems)[number]> => ({
											key: `field:${fieldKey}`,
											label: fieldKey,
											render: (i) => (
												<span className="text-xs text-secondary-foreground">
													{getGoldenItemFieldText(i, fieldKey)}
												</span>
											),
										}),
									),
								] as Column<(typeof missingItems)[number]>[]
							}
							rows={missingItems}
							rowKey={(i) => i.id}
							size="sm"
						/>
						{latestRun && (
							<Button size="sm" variant="outline" asChild>
								<Link to={`/runs/${latestRun.id}?tab=golden`}>
									Open run Golden <ArrowRight aria-hidden />
								</Link>
							</Button>
						)}
					</>
				) : (
					<StateBlock
						kind="empty"
						title="No blind spots"
						hint="Every reference item is matched by the latest run (or no reference is bound)."
					/>
				)}
			</Drawer>

			{/* Which groups diverged — latest run grouping vs reference */}
			<Drawer
				open={partitionOpen}
				onOpenChange={setPartitionOpen}
				title="Grouping vs reference"
				description="Latest run partition breakdown"
			>
				{partition ? (
					<>
						<DiffSummary
							removed={partition.missing.length}
							added={0}
							moved={partition.moved.length}
						/>
						<div className="grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
							<KeyValue>
								ARI{" "}
								<b className="text-foreground tabular-nums">
									{partition.ari.toFixed(3)}
								</b>
							</KeyValue>
							<KeyValue>
								F1{" "}
								<b className="text-foreground tabular-nums">
									{partition.f1.toFixed(3)}
								</b>
							</KeyValue>
							<KeyValue>
								Universe{" "}
								<b className="text-foreground tabular-nums">
									{partition.universeSize}
								</b>
							</KeyValue>
							<KeyValue>
								Clusters{" "}
								<b className="text-foreground tabular-nums">
									{partition.runClusters}
								</b>{" "}
								run vs{" "}
								<b className="text-foreground tabular-nums">
									{partition.goldenClusters}
								</b>{" "}
								reference
							</KeyValue>
						</div>
						{partition.moved.length > 0 && (
							<DataTable
								columns={
									[
										{
											key: "entityId",
											label: "Entity",
											render: (m) => (
												<span className="text-xs font-medium">
													{m.entityId}
												</span>
											),
										},
										{
											key: "runCluster",
											label: `Run ${partition.clusterBy ?? p.definition.partition?.clusterBy ?? "cluster"}`,
										},
										{
											key: "goldenCluster",
											label: `Reference ${partition.clusterBy ?? p.definition.partition?.clusterBy ?? "cluster"}`,
										},
									] as Column<(typeof partition.moved)[number]>[]
								}
								rows={partition.moved}
								rowKey={(m) => m.entityId}
								size="sm"
							/>
						)}
						{latestRun && (
							<Button size="sm" variant="outline" asChild>
								<Link to={`/runs/${latestRun.id}?tab=golden`}>
									Open run Golden <ArrowRight aria-hidden />
								</Link>
							</Button>
						)}
					</>
				) : (
					<StateBlock
						kind="not_computed"
						title="Grouping report not computed"
						hint="The latest run has no saved run_golden partition breakdown. Recompute is explicit."
					/>
				)}
			</Drawer>
		</div>
	);
}
