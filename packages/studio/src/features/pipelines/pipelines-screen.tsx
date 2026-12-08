import {
	type Column,
	DataTable,
	FilterChips,
	LiveIndicator,
	PanelHeading,
	SearchInput,
	Segmented,
	StateBlock,
	StatusBadge,
	TONE_BADGE_SOFT,
	Tip,
	Toolbar,
	ToolbarSpacer,
} from "@/components/core";
import { ScreenSkeleton } from "@/components/layout/app-shell";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ScreenError } from "@/features/shared/screen";
import { usePipelines } from "@/lib/api";
import { datasetCardOf, fmtDuration, fmtRatio, fmtUsd } from "@/lib/format";
import { ratioTone, statusMeta } from "@/lib/tones";
import { cn } from "@/lib/utils";
import type { PipelineSummary } from "@aqven/shared";
import { RefreshCw } from "lucide-react";
import { useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";

const ATTENTION = ["suspended", "blocked", "error"] as const;
const MAX_INLINE_STAGE_TAGS = 4;

function concisePipelineSummary(p: PipelineSummary): string {
	if (p.name && p.name !== p.id) return p.name;
	if (!p.description) return "";
	const beforeColon = p.description.split(":")[0]?.trim() ?? "";
	return beforeColon.length > 0 ? beforeColon : p.description;
}

export default function PipelinesScreen() {
	const pipelines = usePipelines();
	const [params, setParams] = useSearchParams();
	const raw = params.get("attention");
	const attention =
		raw && (ATTENTION as readonly string[]).includes(raw) ? raw : null;
	const [search, setSearch] = useState("");
	const [sort, setSort] = useState("attention");

	const list = pipelines.data ?? [];

	const attentionCounts = useMemo(() => {
		let suspended = 0;
		let blocked = 0;
		let error = 0;
		for (const p of list) {
			const latest = p.latestRun;
			if (!latest) continue;
			if (latest.status === "suspended" || latest.counts.suspended > 0) {
				suspended += 1;
			}
			if (latest.counts.blocked > 0) {
				blocked += 1;
			}
			if (
				statusMeta("pipelineRun", latest.status).tone === "error" ||
				latest.counts.error > 0
			) {
				error += 1;
			}
		}
		return { suspended, blocked, error };
	}, [list]);

	const rows = useMemo(() => {
		let out = list;
		if (attention === "suspended") {
			out = out.filter(
				(p) =>
					p.latestRun != null &&
					(p.latestRun.status === "suspended" ||
						p.latestRun.counts.suspended > 0),
			);
		} else if (attention === "blocked") {
			out = out.filter(
				(p) => p.latestRun != null && p.latestRun.counts.blocked > 0,
			);
		} else if (attention === "error") {
			out = out.filter(
				(p) =>
					p.latestRun != null &&
					(statusMeta("pipelineRun", p.latestRun.status).tone === "error" ||
						p.latestRun.counts.error > 0),
			);
		}
		if (search) {
			const q = search.toLowerCase();
			out = out.filter(
				(p) =>
					p.id.toLowerCase().includes(q) ||
					p.name.toLowerCase().includes(q) ||
					p.description.toLowerCase().includes(q),
			);
		}
		const scoreOf = (p: PipelineSummary): number => {
			const l = p.latestRun;
			if (!l) return 0;
			return (
				(l.counts.error > 0 ? 4 : 0) +
				(l.counts.suspended > 0 ? 2 : 0) +
				(l.counts.blocked > 0 ? 1 : 0)
			);
		};
		return [...out].sort((a, b) =>
			sort === "attention"
				? scoreOf(b) - scoreOf(a) || a.id.localeCompare(b.id)
				: a.id.localeCompare(b.id),
		);
	}, [list, attention, search, sort]);

	if (pipelines.loading) return <ScreenSkeleton />;
	if (pipelines.error) {
		return <ScreenError error={pipelines.error} reload={pipelines.reload} />;
	}

	const columns: Column<PipelineSummary>[] = [
		{
			key: "id",
			label: "Pipeline",
			render: (p) => {
				const l = p.latestRun;
				const hasHitl = Boolean(l && l.counts.suspended > 0);
				const hasBlocked = Boolean(l && l.counts.blocked > 0);
				const hasErr = Boolean(
					l &&
						(statusMeta("pipelineRun", l.status).tone === "error" ||
							l.counts.error > 0),
				);
				const summaryLine = concisePipelineSummary(p);
				return (
					<div className="min-w-44 max-w-sm">
						<div className="flex flex-wrap items-center gap-1.5">
							<Link
								to={`/pipelines/${encodeURIComponent(p.id)}`}
								className="font-mono text-xs font-semibold text-accent underline-offset-3 hover:underline"
							>
								{p.id}
							</Link>
							<Badge
								variant="outline"
								className={cn(
									"h-4 px-1.5 font-mono text-[10px]",
									TONE_BADGE_SOFT.neutral,
								)}
							>
								v{p.version}
							</Badge>
						</div>
						{summaryLine &&
							(p.description && p.description !== summaryLine ? (
								<Tip content={p.description}>
									<div className="truncate text-[11px] text-secondary-foreground">
										{summaryLine}
									</div>
								</Tip>
							) : (
								<div className="truncate text-[11px] text-secondary-foreground">
									{summaryLine}
								</div>
							))}
						{(hasHitl || hasBlocked || hasErr) && (
							<div className="mt-1 flex flex-wrap gap-1">
								{hasHitl && (
									<Badge
										variant="outline"
										className={cn(
											"h-4 px-1.5 text-[10px]",
											TONE_BADGE_SOFT.warning,
										)}
									>
										{l?.counts.suspended} HITL
									</Badge>
								)}
								{hasBlocked && (
									<Badge
										variant="outline"
										className={cn(
											"h-4 px-1.5 text-[10px]",
											TONE_BADGE_SOFT.error,
										)}
									>
										{l?.counts.blocked} blocked
									</Badge>
								)}
								{hasErr && (
									<Badge
										variant="outline"
										className={cn(
											"h-4 px-1.5 text-[10px]",
											TONE_BADGE_SOFT.error,
										)}
									>
										error
									</Badge>
								)}
							</div>
						)}
					</div>
				);
			},
		},
		{
			key: "stages",
			label: "Stages",
			render: (p) => {
				const shown = p.graph.nodes.slice(0, MAX_INLINE_STAGE_TAGS);
				const hidden = p.graph.nodes.slice(MAX_INLINE_STAGE_TAGS);
				return (
					<div className="flex max-w-sm flex-wrap items-center gap-1">
						{shown.map((node) =>
							node.probeId ? (
								<Link
									key={node.id}
									to={`/probes/${encodeURIComponent(node.probeId)}`}
								>
									<Badge
										variant="outline"
										className={cn(
											"h-5 px-1.5 font-mono text-[10px] hover:underline",
											TONE_BADGE_SOFT.info,
										)}
									>
										{node.id}
									</Badge>
								</Link>
							) : (
								<Badge
									key={node.id}
									variant="outline"
									className={cn(
										"h-5 px-1.5 font-mono text-[10px]",
										TONE_BADGE_SOFT.neutral,
									)}
								>
									{node.id}
								</Badge>
							),
						)}
						{hidden.length > 0 && (
							<Tip content={hidden.map((n) => n.id).join(", ")}>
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
			key: "execution",
			label: "Execution",
			render: (p) => (
				<div className="flex flex-wrap items-center gap-1">
					<Tip content={`Execution mode: ${p.mode}`}>
						<Badge
							variant="outline"
							className={cn(
								"h-5 px-1.5 font-mono text-[10px]",
								TONE_BADGE_SOFT.neutral,
							)}
						>
							{p.mode}
						</Badge>
					</Tip>
					<Tip content={`On stage check fail: ${p.onCheckFail}`}>
						<Badge
							variant="outline"
							className={cn(
								"h-5 px-1.5 font-mono text-[10px]",
								p.onCheckFail === "suspend"
									? TONE_BADGE_SOFT.warning
									: TONE_BADGE_SOFT.neutral,
							)}
						>
							gate:{p.onCheckFail}
						</Badge>
					</Tip>
				</div>
			),
		},
		{
			key: "datasets",
			label: "Dataset(s)",
			render: (p) => {
				if (!p.latestRun) {
					return <span className="text-xs text-muted-foreground">—</span>;
				}
				const card = datasetCardOf({
					ref: p.latestRun.datasetRef,
					label: p.latestRun.datasetLabel,
				});
				return (
					<span className="text-xs">
						{card.ref ? (
							<Link
								to={`/datasets/${encodeURIComponent(card.ref)}`}
								className="text-accent underline-offset-3 hover:underline"
							>
								{card.name}
							</Link>
						) : (
							card.name
						)}
						{card.source && (
							<span className="block text-[10px] text-muted-foreground">
								{card.source}
							</span>
						)}
					</span>
				);
			},
		},
		{
			key: "latest",
			label: "Latest run",
			render: (p) =>
				p.latestRun ? (
					<div>
						<div className="flex items-center gap-1.5">
							<StatusBadge
								domain="pipelineRun"
								value={p.latestRun.status}
								size="xs"
							/>
							<Link
								to={`/pipeline-runs/${encodeURIComponent(p.latestRun.id)}`}
								className="font-mono text-xs font-medium text-accent underline-offset-3 hover:underline"
							>
								{p.latestRun.shortId}
							</Link>
						</div>
						<div className="mt-0.5 text-[11px] text-secondary-foreground tabular-nums">
							{p.runsOk ?? (p.latestRun.status === "done" ? 1 : 0)}/
							{p.runsTotal} successful
						</div>
					</div>
				) : (
					<span className="text-xs text-muted-foreground">no runs</span>
				),
		},
		{
			key: "items",
			label: "Items",
			render: (p) => {
				const l = p.latestRun;
				if (!l || l.itemsTotal === 0) {
					return <span className="text-xs text-muted-foreground">—</span>;
				}
				const ratio = l.counts.done / l.itemsTotal;
				return (
					<div>
						<Badge
							variant="outline"
							className={cn(
								"h-5 px-2 text-xs tabular-nums",
								TONE_BADGE_SOFT[ratioTone(ratio, 1)],
							)}
						>
							{fmtRatio({ matched: l.counts.done, total: l.itemsTotal })}
						</Badge>
						<div className="mt-0.5 text-[11px] text-secondary-foreground tabular-nums">
							{fmtDuration(l.durationMs)}
						</div>
					</div>
				);
			},
		},
		{
			key: "costUsd",
			label: "Cost",
			termKey: "cost",
			num: true,
			render: (p) => (p.latestRun ? fmtUsd(p.latestRun.costUsd) : "—"),
		},
	];

	return (
		<div className="space-y-[var(--sp-5)]">
			<LiveIndicator state={pipelines} variant="notice" />
			<PanelHeading
				title="Pipelines"
				subtitle="which pipelines exist, their latest execution status and what needs attention"
				actions={
					<div className="flex items-center gap-2">
						<LiveIndicator state={pipelines} />
						<Button
							size="xs"
							variant="ghost"
							disabled={pipelines.refreshing}
							onClick={pipelines.reload}
							aria-label="Refresh pipelines"
						>
							<RefreshCw
								aria-hidden
								className={cn("size-3", pipelines.refreshing && "animate-spin")}
							/>
							Refresh
						</Button>
					</div>
				}
			/>
			<Toolbar>
				<FilterChips
					groups={[
						{
							id: "attention",
							label: "Attention",
							single: true,
							items: [
								{
									id: "suspended",
									label: "HITL suspended",
									count: attentionCounts.suspended,
								},
								{
									id: "blocked",
									label: "Blocked items",
									count: attentionCounts.blocked,
								},
								{
									id: "error",
									label: "Errors",
									count: attentionCounts.error,
								},
							],
						},
					]}
					value={{ attention: attention ? [attention] : [] }}
					onChange={(next) => {
						const sel = next.attention?.[0];
						setParams(sel ? { attention: sel } : {}, { replace: true });
					}}
				/>
			</Toolbar>

			{list.length === 0 ? (
				<StateBlock
					kind="empty"
					title="No pipelines discovered"
					hint="Export `export const pipeline = definePipeline({ ... })` from `pipelines/<name>/pipeline.ts` to compose verified probes into a pipeline."
				/>
			) : (
				<div>
					<Toolbar>
						<SearchInput
							value={search}
							onChange={setSearch}
							placeholder="Search pipeline name…"
							ariaLabel="Search pipelines"
						/>
						<ToolbarSpacer />
						<span className="text-muted-foreground">Sort</span>
						<Segmented
							ariaLabel="Sort pipelines"
							value={sort}
							onChange={setSort}
							items={[
								{ id: "attention", label: "Attention first" },
								{ id: "name", label: "By name" },
							]}
						/>
					</Toolbar>
					<DataTable
						columns={columns}
						rows={rows}
						rowKey={(p) => p.id}
						stickyFirst
						total={list.length}
					/>
				</div>
			)}
		</div>
	);
}
