import {
	Card,
	type Column,
	DataTable,
	Drawer,
	EntityHeader,
	FieldStructure,
	FilterChips,
	KpiStrip,
	type PageSizeOption,
	Pagination,
	Section,
	StateBlock,
	StatusBadge,
	TONE_BADGE_SOFT,
	TONE_TEXT,
	Tabs,
	Tip,
	ToneAlert,
	Toolbar,
	slicePage,
} from "@/components/core";
import { ScreenSkeleton } from "@/components/layout/app-shell";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
	ValidationCards,
	ValidationStrip,
} from "@/features/probe/validation-strip";
import { ChecksTable } from "@/features/shared/checks-table";
import {
	FormulaDisclosureBadge,
	formatTargetValueOnly,
	resolveMetricDisplayLabel,
} from "@/features/shared/metric-helpers";
import { NotFound, ScreenError, useTabParam } from "@/features/shared/screen";
import { usePipeline, usePipelineBatchReadiness } from "@/lib/api";
import { datasetCardOf, fmtDateTime, fmtDuration, fmtUsd } from "@/lib/format";
import { metricKindMeta, metricPolarityMeta, statusMeta } from "@/lib/tones";
import { cn } from "@/lib/utils";
import { BATCH_STAGE_MODES, type RunKind } from "@aqven/db/enums";
import type {
	MetricContract,
	PipelineBatchReadinessReport,
	PipelineGraphNodeDto,
	PipelineRunListItem,
	PipelineStageBatchReadiness,
} from "@aqven/shared";
import { ArrowRight, CircleCheck, Play, Rocket } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { PipelineDagGraph } from "./pipeline-dag-graph";
import { PipelineRunConfigDrawer } from "./pipeline-run-config-drawer";

const TABS = ["runs", "definition", "batch"] as const;
const RUNS_PER_PAGE = 6;

const METRIC_CONTRACT_COLUMNS: Column<MetricContract>[] = [
	{
		key: "name",
		label: "Metric",
		render: (m) => (
			<span className="inline-flex flex-wrap items-center gap-1.5">
				<span className="font-mono text-xs font-semibold">
					{resolveMetricDisplayLabel(m.name)}
				</span>
				{m.primary && (
					<Badge
						variant="outline"
						className={cn("h-4 px-1.5 text-[10px]", TONE_BADGE_SOFT.info)}
					>
						primary
					</Badge>
				)}
			</span>
		),
	},
	{
		key: "kind",
		label: "Kind",
		render: (m) => (
			<span className="font-mono text-xs text-secondary-foreground">
				{m.kind ? metricKindMeta(m.kind).label : "—"}
			</span>
		),
	},
	{
		key: "desc",
		label: "Description & formula",
		render: (m) => (
			<span className="inline-flex flex-wrap items-center gap-2">
				{m.desc && (
					<span className="text-xs text-secondary-foreground">{m.desc}</span>
				)}
				{m.formula && <FormulaDisclosureBadge expression={m.formula} />}
			</span>
		),
	},
	{
		key: "target",
		label: "Target",
		render: (m) => {
			const t = formatTargetValueOnly(m.target);
			const pm = m.polarity ? metricPolarityMeta(m.polarity) : null;
			return (
				<span className="font-mono text-xs text-secondary-foreground">
					{[t, pm?.known && m.polarity !== "neutral" ? pm.label : null]
						.filter(Boolean)
						.join(" · ") || "—"}
				</span>
			);
		},
	},
];

function CardStat({
	label,
	value,
	sub,
	tip,
}: {
	label: string;
	value: ReactNode;
	sub?: ReactNode;
	tip?: string;
}) {
	const inner = (
		<div className="min-w-0">
			<div className="text-[10px] tracking-wide text-muted-foreground uppercase">
				{label}
			</div>
			<div className="truncate text-[13px] font-semibold tabular-nums">
				{value}
			</div>
			{sub && (
				<div className="truncate text-[10px] text-muted-foreground">{sub}</div>
			)}
		</div>
	);
	return tip ? <Tip content={tip}>{inner}</Tip> : inner;
}

function PipelineRunCard({ run }: { run: PipelineRunListItem }) {
	const ds = datasetCardOf({
		ref: run.datasetRef,
		label: run.datasetLabel,
	});
	return (
		<Card className="gap-2.5">
			{/* TOP: identity + tag badges (matches RunCard 2-row composition) */}
			<div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
				<Link
					to={`/pipeline-runs/${encodeURIComponent(run.id)}`}
					className="font-mono text-[13px] font-semibold text-accent underline-offset-3 hover:underline"
				>
					{run.shortId}
				</Link>
				<StatusBadge domain="pipelineRun" value={run.status} size="xs" />
				<StatusBadge domain="runKind" value={run.kind} size="xs" soft />
				<Badge
					variant="outline"
					className={cn(
						"h-5 px-1.5 font-mono text-[10px]",
						TONE_BADGE_SOFT.neutral,
					)}
				>
					{run.mode}
				</Badge>
				<Badge
					variant="outline"
					className={cn(
						"h-5 px-1.5 font-mono text-[10px]",
						run.onCheckFail === "suspend"
							? TONE_BADGE_SOFT.warning
							: TONE_BADGE_SOFT.neutral,
					)}
				>
					gate:{run.onCheckFail}
				</Badge>
				<span className="text-[11px] text-muted-foreground">
					{fmtDateTime(run.startedAt)}
				</span>
				<span className="flex-1" />
				<Button size="xs" variant="outline" asChild>
					<Link to={`/pipeline-runs/${encodeURIComponent(run.id)}`}>
						Open run <ArrowRight aria-hidden />
					</Link>
				</Button>
			</div>

			{/* BOTTOM: structured KPI grid */}
			<div className="grid grid-cols-2 gap-x-4 gap-y-2 border-t border-border pt-2 sm:grid-cols-3 lg:grid-cols-6">
				<CardStat
					label="Items done"
					value={`${run.counts.done}/${run.itemsTotal}`}
					sub={
						(run.counts.waitingBatch ?? 0) > 0
							? `${run.counts.waitingBatch} waiting batch`
							: run.counts.running > 0
								? `${run.counts.running} running`
								: undefined
					}
				/>
				<CardStat
					label="Suspended (HITL)"
					value={run.counts.suspended}
					sub={run.counts.suspended > 0 ? "needs review" : "none"}
				/>
				<CardStat
					label="Blocked / Error"
					value={`${run.counts.blocked} / ${run.counts.error}`}
				/>
				<CardStat
					label="Dataset"
					value={
						ds.ref ? (
							<Link
								to={`/datasets/${encodeURIComponent(ds.ref)}`}
								className="font-medium text-accent underline-offset-3 hover:underline"
							>
								{ds.name}
							</Link>
						) : (
							ds.name
						)
					}
					sub={ds.source}
					tip={run.datasetRef}
				/>
				<CardStat label="Duration" value={fmtDuration(run.durationMs)} />
				<CardStat label="Cost" value={fmtUsd(run.costUsd, 4)} />
			</div>
		</Card>
	);
}

function StageContractDrawer({
	node,
	stageBatch,
	open,
	onOpenChange,
	onOpenBatchTab,
}: {
	node: PipelineGraphNodeDto | null;
	stageBatch?: PipelineStageBatchReadiness | null;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onOpenBatchTab?: () => void;
}) {
	return (
		<Drawer
			open={open}
			onOpenChange={onOpenChange}
			title={node ? `Stage: ${node.id}` : "Stage"}
			description="Connected stage contract"
		>
			{node && (
				<div className="space-y-4">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<div className="flex flex-wrap items-center gap-1.5">
							<Badge
								variant="outline"
								className={cn(
									"h-5 px-2 font-mono text-[11px]",
									node.kind === "probe"
										? TONE_BADGE_SOFT.info
										: TONE_BADGE_SOFT.neutral,
								)}
							>
								{node.kind}
							</Badge>
							{stageBatch && (
								<StatusBadge
									domain="batchStageMode"
									value={stageBatch.mode}
									size="xs"
									soft
								/>
							)}
							{node.onCheckFail && (
								<Badge
									variant="outline"
									className={cn(
										"h-5 px-2 font-mono text-[11px]",
										node.onCheckFail === "suspend"
											? TONE_BADGE_SOFT.warning
											: TONE_BADGE_SOFT.neutral,
									)}
								>
									gate:{node.onCheckFail}
								</Badge>
							)}
							{node.conditional && (
								<Badge
									variant="outline"
									className={cn(
										"h-5 px-2 text-[11px]",
										TONE_BADGE_SOFT.neutral,
									)}
								>
									conditional
								</Badge>
							)}
						</div>
						<div className="flex flex-wrap items-center gap-1.5">
							{stageBatch && onOpenBatchTab && (
								<Button size="xs" variant="outline" onClick={onOpenBatchTab}>
									Batch readiness
								</Button>
							)}
							{node.probeId && (
								<Button size="xs" variant="outline" asChild>
									<Link to={`/probes/${encodeURIComponent(node.probeId)}`}>
										Open probe {node.probeId} <ArrowRight aria-hidden />
									</Link>
								</Button>
							)}
						</div>
					</div>

					<FieldStructure
						title="Stage wiring"
						rows={[
							{ key: "stageId", value: node.id, mono: true },
							...(node.label !== node.id
								? [{ key: "label", value: node.label }]
								: []),
							...(node.probeId
								? [{ key: "probeId", value: node.probeId, mono: true }]
								: []),
							{
								key: "dependsOn",
								value:
									node.dependsOn.length > 0
										? node.dependsOn.join(", ")
										: "(entry stage)",
								mono: true,
							},
							...(node.branchGroup
								? [
										{
											key: "parallelBranch",
											value: `${node.branchGroup} / ${node.branchKey ?? ""}`,
											mono: true,
										},
									]
								: []),
						]}
					/>

					<Section title={`Checks (${node.checks?.length ?? 0})`}>
						{node.checks && node.checks.length > 0 ? (
							<ChecksTable
								mode="definition"
								checks={node.checks.map((c) => ({
									name: c.name,
									info: {
										name: c.name,
										desc: c.desc ?? "",
										rule: c.rule ?? "",
										threshold: c.threshold ?? "",
										details: "",
									},
								}))}
							/>
						) : (
							<span className="text-xs text-muted-foreground">
								No checks declared on this stage.
							</span>
						)}
					</Section>

					<Section title={`Metrics (${node.metrics?.length ?? 0})`}>
						{node.metrics && node.metrics.length > 0 ? (
							<DataTable
								columns={METRIC_CONTRACT_COLUMNS}
								rows={node.metrics}
								rowKey={(m) => m.name}
								size="sm"
							/>
						) : (
							<span className="text-xs text-muted-foreground">
								No metrics declared on this stage.
							</span>
						)}
					</Section>
				</div>
			)}
		</Drawer>
	);
}

const MAX_INLINE_MODELS = 2;
const MAX_INLINE_MEDIA_FIELDS = 3;

function conciseMediaTypeLabel(mediaType: string): string {
	const clean = mediaType.trim().toLowerCase();
	if (clean === "application/pdf") return "pdf";
	if (clean.endsWith("/*")) return clean.slice(0, -2);
	return clean;
}

function stripRedundantStagePrefix(stageId: string, message: string): string {
	const prefix = `Stage "${stageId}" `;
	if (message.startsWith(prefix)) {
		const rest = message.slice(prefix.length);
		return rest.length > 0
			? `${rest[0]?.toUpperCase() ?? ""}${rest.slice(1)}`
			: message;
	}
	return message;
}

export function PipelineBatchReadinessPanel({
	report,
}: {
	report: PipelineBatchReadinessReport;
}) {
	const [modeFilter, setModeFilter] = useState<string | null>(null);

	// Avoid duplicating stage-scoped issues in BOTH the top alert AND each stage row:
	// top alert surfaces pipeline-wide config issues (issue.stageId == null), while
	// stage-specific diagnostics render inline on their stage row.
	const pipelineWideIssues = useMemo(
		() => report.issues.filter((i) => !i.stageId),
		[report.issues],
	);
	const pipelineWideErrorCount = pipelineWideIssues.filter(
		(i) => i.severity === "error",
	).length;

	const errorCount = report.issues.filter((i) => i.severity === "error").length;
	const warningCount = report.issues.filter(
		(i) => i.severity === "warning",
	).length;
	const batchStageCount = report.stages.filter(
		(s) => s.mode === "batch",
	).length;
	const totalMediaFields = report.stages.reduce(
		(sum, s) => sum + s.mediaFields.length,
		0,
	);
	const stagerMediaFields = report.stages.reduce(
		(sum, s) =>
			sum + s.mediaFields.filter((mf) => mf.requiresMediaStager).length,
		0,
	);

	const distinctTransports = useMemo(
		() =>
			new Set(
				report.stages
					.map((s) => s.transportId)
					.filter((t): t is string => Boolean(t)),
			),
		[report.stages],
	);

	const observedModes = useMemo(
		() =>
			BATCH_STAGE_MODES.filter((mode) =>
				report.stages.some((s) => s.mode === mode),
			),
		[report.stages],
	);

	const filteredStages = useMemo(
		() =>
			modeFilter
				? report.stages.filter((s) => s.mode === modeFilter)
				: report.stages,
		[report.stages, modeFilter],
	);

	const readinessColumns: Column<PipelineStageBatchReadiness>[] = [
		{
			key: "stage",
			label: "Stage",
			render: (s) => (
				<div className="min-w-32 space-y-0.5">
					{s.probeId && s.probeId === s.stageId ? (
						<Link
							to={`/probes/${encodeURIComponent(s.probeId)}`}
							className="font-mono text-xs font-semibold text-accent underline-offset-3 hover:underline"
						>
							{s.stageId}
						</Link>
					) : (
						<>
							<span className="font-mono text-xs font-semibold">
								{s.stageId}
							</span>
							{s.probeId && (
								<div>
									<Link
										to={`/probes/${encodeURIComponent(s.probeId)}`}
										className="font-mono text-[11px] text-accent underline-offset-2 hover:underline"
									>
										probe:{s.probeId}
									</Link>
								</div>
							)}
						</>
					)}
				</div>
			),
		},
		{
			key: "mode",
			label: "Routing mode",
			render: (s) => {
				const showTransportChip =
					s.transportId != null &&
					(s.transportId !== report.defaultTransportId ||
						distinctTransports.size > 1);
				return (
					<div className="flex flex-wrap items-center gap-1.5">
						<StatusBadge
							domain="batchStageMode"
							value={s.mode}
							size="xs"
							soft
						/>
						{showTransportChip && (
							<Badge
								variant="outline"
								className={cn(
									"h-4 px-1.5 font-mono text-[10px]",
									TONE_BADGE_SOFT.neutral,
								)}
							>
								{s.transportId}
							</Badge>
						)}
					</div>
				);
			},
		},
		{
			key: "models",
			label: "Models",
			render: (s) => {
				const uniqueModels = [...new Set(s.models.filter(Boolean))];
				if (uniqueModels.length === 0) {
					return <span className="text-xs text-muted-foreground">—</span>;
				}
				const shown = uniqueModels.slice(0, MAX_INLINE_MODELS);
				const hidden = uniqueModels.slice(MAX_INLINE_MODELS);
				return (
					<div className="flex max-w-52 flex-wrap gap-1">
						{shown.map((m) => (
							<Tip key={m} content={m}>
								<Badge
									variant="outline"
									className={cn(
										"h-5 max-w-48 justify-start overflow-hidden px-1.5 font-mono text-[10px]",
										TONE_BADGE_SOFT.neutral,
									)}
								>
									<span className="truncate">{m}</span>
								</Badge>
							</Tip>
						))}
						{hidden.length > 0 && (
							<Tip content={hidden.join(", ")}>
								<Badge
									variant="outline"
									className={cn(
										"h-5 px-1.5 font-mono text-[10px] tabular-nums",
										TONE_BADGE_SOFT.neutral,
									)}
								>
									+{hidden.length}
								</Badge>
							</Tip>
						)}
					</div>
				);
			},
		},
		{
			key: "media",
			label: "Zod media fields",
			render: (s) => {
				if (s.mediaFields.length === 0) {
					return <span className="text-xs text-muted-foreground">—</span>;
				}
				const shown = s.mediaFields.slice(0, MAX_INLINE_MEDIA_FIELDS);
				const hidden = s.mediaFields.slice(MAX_INLINE_MEDIA_FIELDS);
				return (
					<div className="flex max-w-60 flex-wrap gap-1">
						{shown.map((mf) => (
							<Tip
								key={`${mf.path}:${mf.mediaType}`}
								content={
									mf.reason ??
									`${mf.path} · ${mf.mediaType} · source=${mf.source}${mf.requiresMediaStager ? " · requires media stager" : ""}`
								}
							>
								<Badge
									variant="outline"
									className={cn(
										"h-5 max-w-56 justify-start overflow-hidden px-1.5 font-mono text-[10px]",
										!mf.supportedInBatch
											? TONE_BADGE_SOFT.warning
											: mf.requiresMediaStager
												? TONE_BADGE_SOFT.info
												: TONE_BADGE_SOFT.success,
									)}
								>
									<span className="truncate">
										{mf.path} ({conciseMediaTypeLabel(mf.mediaType)}
										{!mf.supportedInBatch
											? " · sync"
											: mf.requiresMediaStager
												? " · stager"
												: ""}
										)
									</span>
								</Badge>
							</Tip>
						))}
						{hidden.length > 0 && (
							<Tip
								content={hidden
									.map((mf) => `${mf.path} (${mf.mediaType}, ${mf.source})`)
									.join(" · ")}
							>
								<Badge
									variant="outline"
									className={cn(
										"h-5 px-1.5 font-mono text-[10px] tabular-nums",
										TONE_BADGE_SOFT.neutral,
									)}
								>
									+{hidden.length}
								</Badge>
							</Tip>
						)}
					</div>
				);
			},
		},
		{
			key: "issues",
			label: "Pre-flight",
			render: (s) => {
				// Suppress repetitive per-row "no configured BatchTransport" wall-of-text
				// when the pipeline-wide alert already states batch.transports is unconfigured.
				const stageSpecificIssues = !report.batchConfigured
					? s.issues.filter((iss) => iss.code !== "batch-no-transport")
					: s.issues;

				if (stageSpecificIssues.length === 0) {
					if (!report.batchConfigured && s.issues.length > 0) {
						return (
							<span className="text-xs text-muted-foreground">
								awaiting transport
							</span>
						);
					}
					return (
						<span
							className={cn(
								"inline-flex items-center gap-1 text-xs",
								TONE_TEXT.neutral,
							)}
						>
							<CircleCheck
								className={cn("size-3.5", TONE_TEXT.success)}
								aria-hidden
							/>
							clean
						</span>
					);
				}

				return (
					<div className="min-w-0 max-w-sm space-y-1.5 whitespace-normal">
						{stageSpecificIssues.map((iss, idx) => (
							<div
								key={`${iss.code}:${idx}`}
								className="space-y-1 text-[11px] leading-relaxed"
							>
								<div>
									<Badge
										variant="outline"
										className={cn(
											"h-4 px-1 font-mono text-[10px]",
											TONE_BADGE_SOFT[iss.severity],
										)}
									>
										{iss.code}
									</Badge>
								</div>
								<p className="break-words text-secondary-foreground">
									{stripRedundantStagePrefix(s.stageId, iss.message)}
								</p>
							</div>
						))}
					</div>
				);
			},
		},
	];

	return (
		<div className="space-y-[var(--sp-5)]">
			<KpiStrip
				kpis={[
					{
						label: "Batch-routed stages",
						value: `${batchStageCount}/${report.stages.length}`,
						meter: {
							kind: "ratio",
							value:
								report.stages.length > 0
									? batchStageCount / report.stages.length
									: null,
						},
						secondary:
							batchStageCount === report.stages.length &&
							report.stages.length > 0
								? "all stages eligible for provider batching"
								: `${report.stages.length - batchStageCount} stage(s) run via sync or deterministic step`,
					},
					{
						label: "Default transport",
						value: report.defaultTransportId ?? "n/a",
						text: true,
						secondary: report.batchConfigured
							? "configured in aqven.config.ts"
							: "no batch transports configured",
					},
					{
						label: "Multimodal fields",
						value: totalMediaFields,
						secondary:
							stagerMediaFields > 0
								? `${stagerMediaFields} field(s) require media stager`
								: totalMediaFields > 0
									? "supported inline or by URL"
									: "no Zod media fields detected",
					},
					{
						label: "Pre-flight status",
						value:
							!report.ready || errorCount > 0
								? `${errorCount} error(s)`
								: warningCount > 0
									? `${warningCount} warning(s)`
									: "Ready",
						text: true,
						secondary:
							report.issues.length === 0
								? "zero pre-flight warnings or errors"
								: `${report.issues.length} diagnostic item(s) across pipeline`,
					},
				]}
			/>

			{pipelineWideIssues.length > 0 && (
				<ToneAlert
					tone={pipelineWideErrorCount > 0 ? "error" : "warning"}
					title={`Pipeline batch configuration (${pipelineWideIssues.length})`}
				>
					<ul className="mt-1 m-0 list-none space-y-1.5 p-0">
						{pipelineWideIssues.map((issue, idx) => (
							<li
								key={`pipeline:${issue.code}:${idx}`}
								className="flex flex-wrap items-center gap-1.5 text-xs"
							>
								<Badge
									variant="outline"
									className={cn(
										"h-4 px-1.5 font-mono text-[10px]",
										TONE_BADGE_SOFT[issue.severity],
									)}
								>
									{issue.code}
								</Badge>
								<span className="text-foreground">{issue.message}</span>
							</li>
						))}
					</ul>
				</ToneAlert>
			)}

			<Section
				title={`Stage batch routing (${filteredStages.length})`}
				subtitle="automatic routing mode, resolved transport, models, and detected Zod multimodal fields per stage"
			>
				{observedModes.length > 1 && (
					<Toolbar>
						<FilterChips
							groups={[
								{
									id: "mode",
									label: "Mode",
									single: true,
									items: observedModes.map((mode) => ({
										id: mode,
										label: statusMeta("batchStageMode", mode).label,
										count: report.stages.filter((s) => s.mode === mode).length,
									})),
								},
							]}
							value={{ mode: modeFilter ? [modeFilter] : [] }}
							onChange={(next) => {
								setModeFilter(next.mode?.[0] ?? null);
							}}
						/>
					</Toolbar>
				)}
				<DataTable
					columns={readinessColumns}
					rows={filteredStages}
					rowKey={(s) => s.stageId}
					total={report.stages.length}
				/>
			</Section>
		</div>
	);
}

export default function PipelineScreen() {
	const { id = "" } = useParams();
	const navigate = useNavigate();
	const pipeline = usePipeline(id);
	const batchReadiness = usePipelineBatchReadiness(id);
	const [tab, setTab] = useTabParam(TABS, "runs");
	const [runsPage, setRunsPage] = useState(1);
	const [runsPageSize, setRunsPageSize] =
		useState<PageSizeOption>(RUNS_PER_PAGE);
	const [drawerStageId, setDrawerStageId] = useState<string | null>(null);
	const [launchKind, setLaunchKind] = useState<RunKind | null>(null);

	if (pipeline.loading) return <ScreenSkeleton />;
	if (pipeline.error) {
		return <ScreenError error={pipeline.error} reload={pipeline.reload} />;
	}
	const p = pipeline.data;
	if (!p) {
		return (
			<NotFound what="Pipeline" to="/pipelines" toLabel="Back to Pipelines" />
		);
	}

	const latestRun = p.latestRun;
	const doneRuns = p.runs.filter((r) => r.status === "done").length;
	const suspendedRuns = p.runs.filter((r) => r.status === "suspended").length;
	const waitingBatchRuns = p.runs.filter(
		(r) => r.status === "waiting_batch",
	).length;
	const runningRuns = p.runs.filter((r) => r.status === "running").length;
	const errorRuns = p.runs.filter(
		(r) => statusMeta("pipelineRun", r.status).tone === "error",
	).length;

	const pagedRuns = slicePage(p.runs, runsPage, runsPageSize);
	const drawerNode = drawerStageId
		? (p.graph.nodes.find((n) => n.id === drawerStageId) ?? null)
		: null;
	const drawerStageBatch = drawerStageId
		? (batchReadiness.data?.stages.find((s) => s.stageId === drawerStageId) ??
			null)
		: null;

	const stateBlock =
		p.runs.length === 0 ? (
			<StateBlock
				kind="no-runs"
				hint={`Run a synchronous smoke across all ${p.stageCount} stages to verify stage contracts and unlock full campaign ROI extrapolation.`}
				actions={
					<Button size="xs" onClick={() => setLaunchKind("smoke")}>
						<Play aria-hidden className="size-3" /> Run smoke
					</Button>
				}
			/>
		) : runningRuns > 0 || waitingBatchRuns > 0 ? (
			<StateBlock
				kind="running"
				title={
					waitingBatchRuns > 0 && runningRuns === 0
						? "Waiting on Provider Batch"
						: undefined
				}
				pct={
					latestRun && latestRun.itemsTotal > 0
						? Math.round((latestRun.counts.done / latestRun.itemsTotal) * 100)
						: null
				}
				partial={
					waitingBatchRuns > 0 && runningRuns === 0
						? `${waitingBatchRuns} campaign(s) awaiting asynchronous provider batch completion`
						: `${runningRuns + waitingBatchRuns} run(s) in progress — stage metrics update live as items finish`
				}
				actions={
					latestRun && (
						<Button size="xs" variant="outline" asChild>
							<Link to={`/pipeline-runs/${encodeURIComponent(latestRun.id)}`}>
								Open active campaign
							</Link>
						</Button>
					)
				}
			/>
		) : null;

	const stageColumns: Column<PipelineGraphNodeDto>[] = [
		{
			key: "id",
			label: "Stage",
			render: (n) => (
				<div className="space-y-0.5">
					<div className="flex flex-wrap items-center gap-1.5">
						<span className="font-mono text-xs font-semibold">{n.id}</span>
						{n.branchGroup && (
							<Badge
								variant="outline"
								className={cn(
									"h-4 px-1.5 font-mono text-[10px]",
									TONE_BADGE_SOFT.neutral,
								)}
							>
								{n.branchGroup}/{n.branchKey}
							</Badge>
						)}
					</div>
					{n.label !== n.id && (
						<div className="text-[11px] text-secondary-foreground">
							{n.label}
						</div>
					)}
				</div>
			),
		},
		{
			key: "kind",
			label: "Kind",
			render: (n) => (
				<Badge
					variant="outline"
					className={cn(
						"h-5 px-2 font-mono text-[11px]",
						n.kind === "probe" ? TONE_BADGE_SOFT.info : TONE_BADGE_SOFT.neutral,
					)}
				>
					{n.kind}
				</Badge>
			),
		},
		{
			key: "probe",
			label: "Connected probe",
			render: (n) =>
				n.probeId ? (
					<Link to={`/probes/${encodeURIComponent(n.probeId)}`}>
						<Badge
							variant="outline"
							className={cn(
								"h-5 px-2 font-mono text-[11px] hover:underline",
								TONE_BADGE_SOFT.info,
							)}
						>
							{n.probeId}
						</Badge>
					</Link>
				) : (
					<span className="text-xs text-muted-foreground">—</span>
				),
		},
		{
			key: "dependsOn",
			label: "Depends on",
			render: (n) =>
				n.dependsOn.length > 0 ? (
					<div className="flex flex-wrap gap-1">
						{n.dependsOn.map((dep) => (
							<Badge
								key={dep}
								variant="outline"
								className={cn(
									"h-5 px-1.5 font-mono text-[10px]",
									TONE_BADGE_SOFT.neutral,
								)}
							>
								{dep}
							</Badge>
						))}
					</div>
				) : (
					<Badge
						variant="outline"
						className={cn(
							"h-5 px-1.5 font-mono text-[10px]",
							TONE_BADGE_SOFT.neutral,
						)}
					>
						entry
					</Badge>
				),
		},
		{
			key: "policy",
			label: "Check gate",
			render: (n) => {
				const gate = n.onCheckFail ?? p.onCheckFail;
				return (
					<div className="flex flex-wrap items-center gap-1">
						<Badge
							variant="outline"
							className={cn(
								"h-5 px-1.5 font-mono text-[10px]",
								gate === "suspend"
									? TONE_BADGE_SOFT.warning
									: TONE_BADGE_SOFT.neutral,
							)}
						>
							{gate}
						</Badge>
						{n.conditional && (
							<Badge
								variant="outline"
								className={cn(
									"h-5 px-1.5 text-[10px]",
									TONE_BADGE_SOFT.neutral,
								)}
							>
								when
							</Badge>
						)}
					</div>
				);
			},
		},
		{
			key: "contract",
			label: "Contract",
			num: true,
			render: (n) => (
				<Button
					size="xs"
					variant="outline"
					onClick={() => setDrawerStageId(n.id)}
				>
					{n.checks?.length ?? 0} checks · {n.metrics?.length ?? 0} metrics
				</Button>
			),
		},
	];

	const cleanSubtitle = p.name && p.name !== p.id ? p.name : undefined;

	return (
		<div className="space-y-[var(--sp-5)]">
			<EntityHeader
				breadcrumb={[
					{ label: "Overview", to: "/" },
					{ label: "Pipelines", to: "/pipelines" },
					{ label: p.id },
				]}
				title={p.id}
				subtitle={cleanSubtitle}
				uuid={p.hash}
				status={latestRun?.status}
				statusDomain="pipelineRun"
				compactMeta
				meta={[
					{ label: "Stages", value: p.stageCount },
					{ label: "Mode", value: p.mode, mono: true },
					{ label: "Gate", value: p.onCheckFail, mono: true },
					{ label: "Runs", value: p.runsTotal },
					{ label: "Done", value: doneRuns },
					...(waitingBatchRuns > 0
						? [{ label: "Waiting batch", value: waitingBatchRuns }]
						: []),
					...(suspendedRuns > 0
						? [{ label: "Suspended", value: suspendedRuns }]
						: []),
					...(errorRuns > 0 ? [{ label: "Error", value: errorRuns }] : []),
				]}
				dataset={
					latestRun
						? datasetCardOf({
								ref: latestRun.datasetRef,
								label: latestRun.datasetLabel,
							})
						: undefined
				}
				stateBlock={stateBlock}
				live={pipeline}
				primaryAction={
					<>
						<Button
							size="sm"
							variant={p.runs.length === 0 ? "default" : "outline"}
							onClick={() => setLaunchKind("smoke")}
						>
							<Play aria-hidden className="size-3.5" /> Run smoke
						</Button>
						<Button
							size="sm"
							variant="outline"
							onClick={() => setLaunchKind("full")}
						>
							<Rocket aria-hidden className="size-3.5" /> Run full…
						</Button>
						{latestRun && (
							<Button size="sm" asChild>
								<Link to={`/pipeline-runs/${encodeURIComponent(latestRun.id)}`}>
									Open latest run <ArrowRight aria-hidden />
								</Link>
							</Button>
						)}
					</>
				}
			/>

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

			<Tabs
				value={tab}
				onChange={setTab}
				items={[
					{
						id: "runs",
						label: "Runs",
						count: p.runs.length,
						content:
							p.runs.length === 0 ? (
								<StateBlock kind="no-runs" />
							) : (
								<div className="space-y-3">
									{pagedRuns.map((r) => (
										<PipelineRunCard key={r.id} run={r} />
									))}
									<Pagination
										page={runsPage}
										perPage={
											runsPageSize === "all"
												? Math.max(1, p.runs.length)
												: runsPageSize
										}
										pageSize={runsPageSize}
										onPageSizeChange={setRunsPageSize}
										total={p.runs.length}
										onPage={setRunsPage}
									/>
								</div>
							),
					},
					{
						id: "definition",
						label: "Definition",
						count: p.stageCount,
						content: (
							<div className="space-y-[var(--sp-5)]">
								<ValidationCards validation={p.validation} />
								<Section
									title={`Workflow graph (${p.stageCount} stages)`}
									actions={
										<span className="text-xs text-muted-foreground">
											click any node to inspect its stage contract
										</span>
									}
								>
									<PipelineDagGraph
										graph={p.graph}
										selectedStageId={drawerStageId}
										onSelectStage={(sid) => setDrawerStageId(sid)}
									/>
								</Section>

								<Section title={`Connected stages (${p.graph.nodes.length})`}>
									<DataTable
										columns={stageColumns}
										rows={p.graph.nodes}
										rowKey={(n) => n.id}
									/>
								</Section>

								{p.checks && p.checks.length > 0 && (
									<Section
										title={`Pipeline contract checks (${p.checks.length})`}
									>
										<ChecksTable
											mode="definition"
											checks={p.checks.map((c) => ({
												name: c.name,
												info: {
													name: c.name,
													desc: c.desc ?? "",
													rule: c.rule ?? "",
													threshold: c.threshold ?? "",
													details: "",
												},
											}))}
										/>
									</Section>
								)}

								{p.metrics && p.metrics.length > 0 && (
									<Section title={`Pipeline metrics (${p.metrics.length})`}>
										<DataTable
											columns={METRIC_CONTRACT_COLUMNS}
											rows={p.metrics}
											rowKey={(m) => m.name}
										/>
									</Section>
								)}
							</div>
						),
					},
					{
						id: "batch",
						label: "Batch readiness",
						count: batchReadiness.data?.stages.length ?? p.stageCount,
						content: batchReadiness.loading ? (
							<div className="space-y-3" aria-busy="true">
								<Skeleton className="h-24 w-full" />
								<Skeleton className="h-48 w-full" />
							</div>
						) : batchReadiness.error ? (
							<StateBlock
								kind="error"
								title="Could not load batch readiness"
								reason={batchReadiness.error.message}
								actions={
									<Button
										size="xs"
										variant="outline"
										onClick={batchReadiness.reload}
									>
										Retry
									</Button>
								}
							/>
						) : !batchReadiness.data ? (
							<StateBlock
								kind="not_computed"
								title="Batch readiness unavailable"
								hint="Connect the live runtime API with an on-disk pipeline definition to inspect automatic stage batch routing and Zod media pre-flight checks."
							/>
						) : (
							<PipelineBatchReadinessPanel report={batchReadiness.data} />
						),
					},
				]}
			/>

			<StageContractDrawer
				node={drawerNode}
				stageBatch={drawerStageBatch}
				open={drawerNode !== null}
				onOpenChange={(open) => {
					if (!open) setDrawerStageId(null);
				}}
				onOpenBatchTab={() => {
					setDrawerStageId(null);
					setTab("batch");
				}}
			/>

			<PipelineRunConfigDrawer
				pipeline={p}
				kind={launchKind ?? "smoke"}
				open={launchKind !== null}
				onOpenChange={(open) => {
					if (!open) setLaunchKind(null);
				}}
				batchReadiness={batchReadiness.data}
				onSwitchKind={(nextKind) => setLaunchKind(nextKind)}
				onLaunched={(res) => {
					pipeline.reload();
					if (res.pipelineRunId) {
						navigate(`/pipeline-runs/${encodeURIComponent(res.pipelineRunId)}`);
					}
				}}
			/>
		</div>
	);
}
