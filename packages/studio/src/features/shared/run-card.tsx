import {
	Card,
	Drawer,
	KeyValue,
	NoteCard,
	StateBlock,
	StatusBadge,
} from "@/components/core";
import { Button } from "@/components/ui/button";
import { resolveRunBadgeTarget } from "@/features/shared/hitl-workbench";
import { useRun } from "@/lib/api";
import {
	datasetCardOf,
	fmtDateTime,
	fmtDuration,
	fmtNumber,
	fmtRatio,
	fmtUsd,
} from "@/lib/format";
import type { RunSummary } from "@aqven/shared";
import { ArrowRight, FileText } from "lucide-react";
/**
 * RunCard — fixed 2-row run card (R17/R36): TOP identity, BOTTOM always
 * visible KPIs. No inline expand / layout shift; deep details live in
 * RunCardDrawer. MatrixGroupTag (R30) is the run→matrix entry; the header
 * button «Open stability matrix →» is the other (R31/R33).
 */
import { type ReactNode, useState } from "react";
import { Link } from "react-router-dom";
import { ScreenError } from "./screen";

export function MatrixGroupTag({ matrixId }: { matrixId: string | null }) {
	if (!matrixId) {
		return (
			<span className="text-[11px] text-muted-foreground">not in a matrix</span>
		);
	}
	const displayId =
		matrixId.length > 22 ? `${matrixId.slice(0, 22)}…` : matrixId;
	return (
		<Link
			to={`/matrix/${encodeURIComponent(matrixId)}`}
			title={matrixId}
			className="inline-flex items-center gap-1 rounded-md border border-border bg-secondary px-1.5 py-0.5 text-[11px] font-medium text-accent underline-offset-3 hover:underline"
		>
			matrix group
			<span className="font-mono text-[10px] text-secondary-foreground">
				{displayId}
			</span>
			<ArrowRight aria-hidden className="size-3" />
		</Link>
	);
}

export function PipelineGroupTag({
	pipelineRunId,
	itemLabel,
}: {
	pipelineRunId: string;
	itemLabel?: string | null;
}) {
	const shortId = pipelineRunId.slice(0, 8);
	return (
		<Link
			to={`/pipeline-runs/${encodeURIComponent(pipelineRunId)}`}
			title={`Pipeline run ${pipelineRunId}${itemLabel ? ` · ${itemLabel}` : ""}`}
			className="inline-flex max-w-64 items-center gap-1 rounded-md border border-border bg-secondary px-1.5 py-0.5 text-[11px] font-medium text-accent underline-offset-3 hover:underline"
		>
			pipeline
			<span className="font-mono text-[10px] text-secondary-foreground">
				{shortId}
			</span>
			{itemLabel && (
				<span className="truncate text-[10px] text-muted-foreground">
					· {itemLabel}
				</span>
			)}
			<ArrowRight aria-hidden className="size-3 shrink-0" />
		</Link>
	);
}

function Kpi({
	label,
	value,
	sub,
}: { label: string; value: ReactNode; sub?: string }) {
	return (
		<div className="min-w-0">
			<div className="text-[10px] tracking-wide text-muted-foreground uppercase">
				{label}
			</div>
			<div className="text-[13px] font-semibold tabular-nums">{value}</div>
			{sub && (
				<div className="truncate text-[10px] text-muted-foreground">{sub}</div>
			)}
		</div>
	);
}

export function RunCard({
	run,
	onDetails,
}: { run: RunSummary; onDetails: (run: RunSummary) => void }) {
	return (
		<Card className="gap-2.5">
			{/* TOP: identity */}
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
				<Link
					to={`/runs/${run.id}`}
					className="font-mono text-[13px] font-semibold text-accent underline-offset-3 hover:underline"
				>
					{run.shortId}
				</Link>
				{(() => {
					const badge = resolveRunBadgeTarget(run);
					return (
						<StatusBadge domain={badge.domain} value={badge.value} size="xs" />
					);
				})()}
				<StatusBadge domain="runKind" value={run.kind} size="xs" soft />
				<Link
					to={
						run.pipelineId
							? `/pipelines/${encodeURIComponent(run.pipelineId)}`
							: `/probes/${encodeURIComponent(run.probeId)}`
					}
					className="text-xs text-secondary-foreground underline-offset-3 hover:text-foreground hover:underline"
				>
					{run.pipelineId ?? run.probeId}
				</Link>
				<span className="text-[11px] text-muted-foreground">
					{fmtDateTime(run.startedAt)}
				</span>
				{run.pipelineRunId ? (
					<PipelineGroupTag
						pipelineRunId={run.pipelineRunId}
						itemLabel={run.itemLabel ?? run.itemKey}
					/>
				) : (
					<MatrixGroupTag matrixId={run.matrixId} />
				)}
				<span className="flex-1" />
				<Button size="xs" variant="outline" onClick={() => onDetails(run)}>
					Details <ArrowRight aria-hidden />
				</Button>
			</div>
			{/* BOTTOM: KPIs always visible (R36) */}
			<div className="grid grid-cols-2 gap-x-4 gap-y-2 border-t border-border pt-2.5 sm:grid-cols-3 lg:grid-cols-6">
				<Kpi
					label={run.headline.label}
					value={fmtNumber(run.headline.value)}
					sub={run.headline.source}
				/>
				<Kpi
					label="Coverage"
					value={fmtRatio(run.coverage)}
					sub={run.coverage ? "vs reference" : "no reference"}
				/>
				<Kpi label="Checks" value={fmtRatio(run.checks)} />
				<Kpi
					label="Attempts"
					value={`${run.attempts.ok}/${run.attempts.total}`}
					sub="ok"
				/>
				<Kpi label="Duration" value={fmtDuration(run.durationMs)} />
				<Kpi label="Cost" value={fmtUsd(run.costUsd)} />
			</div>
		</Card>
	);
}

/** Deep run details without leaving the list (≤1 level here). */
export function RunCardDrawer({
	runId,
	open,
	onOpenChange,
}: {
	runId: string | null;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const run = useRun(runId ?? "");
	const detail = run.data;
	const dsCard = detail
		? datasetCardOf({
				ref: detail.datasetRef,
				label: detail.datasetLabel,
				note: detail.datasetNote,
			})
		: null;
	return (
		<Drawer
			open={open}
			onOpenChange={onOpenChange}
			title={detail ? `Run ${detail.shortId}` : "Run"}
			description="Run execution details"
		>
			{run.error && <ScreenError error={run.error} reload={run.reload} />}
			{run.loading && <KeyValue>Loading run…</KeyValue>}
			{detail && (
				<>
					<div className="flex flex-wrap items-center gap-2">
						{(() => {
							const badge = resolveRunBadgeTarget(detail);
							return <StatusBadge domain={badge.domain} value={badge.value} />;
						})()}
						<StatusBadge domain="runKind" value={detail.kind} size="xs" soft />
						<KeyValue>
							{detail.pipeline ? "Pipeline:" : "Probe:"}{" "}
							<Link
								to={
									detail.pipeline
										? `/pipelines/${encodeURIComponent(detail.pipeline.pipelineId)}`
										: `/probes/${encodeURIComponent(detail.probeId)}`
								}
								className="font-mono font-semibold text-accent underline-offset-3 hover:underline"
							>
								{detail.pipeline ? detail.pipeline.pipelineId : detail.probeId}
							</Link>
						</KeyValue>
						{detail.pipeline && (
							<KeyValue>
								Item:{" "}
								<b className="text-foreground">
									{detail.pipeline.itemLabel ?? detail.pipeline.itemKey}
								</b>
							</KeyValue>
						)}
						<KeyValue>
							Started:{" "}
							<b className="text-foreground">{fmtDateTime(detail.startedAt)}</b>
						</KeyValue>
					</div>
					<div className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
						<KeyValue>
							Kind:{" "}
							<StatusBadge
								domain="runKind"
								value={detail.kind}
								size="xs"
								soft
							/>
						</KeyValue>
						<KeyValue>
							Dataset:{" "}
							{dsCard?.ref ? (
								<Link
									to={`/datasets/${encodeURIComponent(dsCard.ref)}`}
									className="font-semibold text-accent underline-offset-3 hover:underline"
								>
									{dsCard.name}
								</Link>
							) : (
								<b className="text-foreground">{dsCard?.name}</b>
							)}
							{dsCard?.source && (
								<span className="block text-[10px] text-muted-foreground">
									{dsCard.source}
								</span>
							)}
						</KeyValue>
						<KeyValue>
							probe_hash:{" "}
							<span className="font-mono text-foreground">
								{detail.probeHash}
							</span>
						</KeyValue>
						<KeyValue>
							Rep: <b className="text-foreground">{detail.rep ?? "—"}</b>
						</KeyValue>
						<KeyValue>
							Tokens:{" "}
							<b className="text-foreground tabular-nums">
								{fmtNumber(detail.tokensIn)}→{fmtNumber(detail.tokensOut)}
							</b>
						</KeyValue>
						<KeyValue>
							Cost:{" "}
							<b className="text-foreground tabular-nums">
								{fmtUsd(detail.costUsd)}
							</b>
						</KeyValue>
						<KeyValue>
							Duration:{" "}
							<b className="text-foreground tabular-nums">
								{fmtDuration(detail.durationMs)}
							</b>
						</KeyValue>
						<KeyValue>
							Variant:{" "}
							<span className="font-mono text-foreground">
								{detail.variant ? JSON.stringify(detail.variant) : "—"}
							</span>
						</KeyValue>
					</div>
					{detail.coverage && (
						<div className="grid grid-cols-2 gap-x-4 text-xs">
							<KeyValue>
								Coverage vs reference:{" "}
								<b className="text-foreground tabular-nums">
									{fmtRatio(detail.coverage)}
								</b>
							</KeyValue>
							{detail.goldenReport && (
								<KeyValue>
									Cluster ARI:{" "}
									<b className="text-foreground tabular-nums">
										{detail.goldenReport.partition?.ari ?? "—"}
									</b>
								</KeyValue>
							)}
						</div>
					)}
					{detail.notes.map((n, idx) => (
						<NoteCard
							key={`${n.at}-${idx}`}
							kind={n.kind}
							text={n.text}
							meta={fmtDateTime(n.at)}
						/>
					))}
					{detail.steps.length > 0 && (
						<div>
							<div className="mb-1.5 text-xs font-medium">
								Workflow (step status)
							</div>
							<div className="space-y-1.5">
								{detail.steps.map((s) => (
									<div key={s.id} className="flex items-center gap-2">
										<span className="w-28 truncate font-mono text-[11px]">
											{s.id}
										</span>
										<StatusBadge domain="step" value={s.status} size="xs" />
									</div>
								))}
							</div>
						</div>
					)}
					{detail.files.length > 0 && (
						<div className="flex flex-wrap gap-2">
							{detail.files.map((f) => (
								<span
									key={f}
									className="inline-flex items-center gap-1 text-[11px] text-secondary-foreground"
								>
									<FileText aria-hidden className="size-3.5" /> {f}
								</span>
							))}
						</div>
					)}
					<Button size="sm" variant="outline" asChild>
						<Link to={`/runs/${detail.id}`}>
							Open full run page <ArrowRight aria-hidden />
						</Link>
					</Button>
				</>
			)}
			{!run.loading && !run.error && !detail && (
				<StateBlock kind="empty" title="Run not found" />
			)}
		</Drawer>
	);
}

/** List of RunCards + the shared details drawer (OV Runs, PR Runs). */
export function RunCardList({ runs }: { runs: RunSummary[] }) {
	const [details, setDetails] = useState<RunSummary | null>(null);
	return (
		<>
			<div className="space-y-[var(--sp-3)]">
				{runs.map((run) => (
					<RunCard key={run.id} run={run} onDetails={setDetails} />
				))}
			</div>
			<RunCardDrawer
				runId={details?.id ?? null}
				open={details != null}
				onOpenChange={(o) => !o && setDetails(null)}
			/>
		</>
	);
}
