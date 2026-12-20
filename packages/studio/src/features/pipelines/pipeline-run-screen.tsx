import {
	Card,
	type Column,
	ConfirmActionPopover,
	DataTable,
	Drawer,
	EntityHeader,
	FilterChips,
	Meter,
	type PageSizeOption,
	Pagination,
	SearchInput,
	Section,
	StateBlock,
	StatusBadge,
	TONE_BADGE_SOFT,
	TONE_SURFACE,
	TONE_TEXT,
	Tabs,
	Tip,
	ToneAlert,
	Toolbar,
	ToolbarSpacer,
	slicePage,
} from "@/components/core";
import { ScreenSkeleton } from "@/components/layout/app-shell";
import {
	compactExternalBatchId,
	computeBatchProgress,
	formatBatchElapsed,
	formatBytesCompact,
} from "@/components/layout/batch-notifications-dropdown";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CfgCheck, CfgInput, CfgRow, CfgSelect } from "@/features/config/cfg";
import {
	HitlReviewWorkbench,
	RETRY_WITH_NOTE_ACTION,
	humanizeHitlAction,
	isRunWaitingOnBarrier,
	isRunWaitingOnBatch,
	resolveRunBadgeTarget,
} from "@/features/shared/hitl-workbench";
import {
	FormulaDisclosureBadge,
	evaluateTargetTone,
	formatMetricScalar,
} from "@/features/shared/metric-helpers";
import { NotFound, ScreenError, useTabParam } from "@/features/shared/screen";
import {
	activeAlertsOf,
	resolveAlertActionDescriptor,
	useApiMode,
	useCancelBatch,
	useExecuteControllerAlertAction,
	useHitlResume,
	usePipelineRetry,
	usePipelineRun,
	usePipelineRunPauseResume,
	useRecomputeEvaluation,
	useRecoverPipelineBatches,
	useRetryBatch,
	useRetryControllerJob,
	useStopPipelineRun,
	useSyncBatches,
} from "@/lib/api";
import {
	datasetCardOf,
	fmtDateTime,
	fmtDuration,
	fmtNumber,
	fmtRelativeTime,
	fmtUsd,
} from "@/lib/format";
import {
	controllerAlertCodeMeta,
	controllerAlertSeverityTone,
	isActiveBatchStatus,
	isNonTerminalOrchestratorJobPhase,
	statusMeta,
} from "@/lib/tones";
import { cn } from "@/lib/utils";
import {
	BATCH_JOB_STATUSES,
	ORCHESTRATOR_DESIRED_STATES,
	PIPELINE_STAGE_STATUSES,
	RUN_STATUSES,
} from "@aqven/db/enums";
import type {
	BatchJobSummary,
	ControllerAlertItem,
	OrchestratorJobSummary,
	PipelineGraphNodeDto,
	PipelineItemRow,
	PipelineStageMetricRollup,
	PipelineStageRollup,
} from "@aqven/shared";
import {
	ArrowRight,
	Ban,
	FileCode2,
	LoaderCircle,
	Pause,
	Play,
	RefreshCw,
	RotateCw,
	ShieldAlert,
	Square,
	TriangleAlert,
	Wrench,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";

const TABS = ["hitl", "stages", "batches", "items"] as const;
const ITEMS_PER_PAGE = 20;
const BATCH_STUCK_SUBMITTING_MS = 3 * 60_000;
const BATCH_STUCK_COLLECTING_MS = 3 * 60_000;

const BATCH_DEADLOCK_OR_FAILURE_ALERT_CODES: ReadonlySet<string> = new Set([
	"waiting_batch_deadlock",
	"batch_stuck_submitting",
	"batch_collecting_starved",
	"campaign_parked_batch_failure",
	"batch_expired_unsettled",
]);

export type RecoverableBatchDiagnostics = {
	failedBatches: BatchJobSummary[];
	stuckBatches: BatchJobSummary[];
	hasDeadlockOrFailureAlert: boolean;
	needsBatchRecovery: boolean;
};

export function detectRecoverableBatchState(params: {
	status: string;
	batches: readonly BatchJobSummary[];
	alerts?: readonly ControllerAlertItem[];
	nowMs?: number;
}): RecoverableBatchDiagnostics {
	const now = params.nowMs ?? Date.now();
	const activeAlerts = activeAlertsOf(params.alerts);
	const starvedBatchIds = new Set(
		activeAlerts
			.filter((a) => a.code === "batch_collecting_starved" && a.batchJobId)
			.map((a) => a.batchJobId as string),
	);
	const failedBatches = params.batches.filter(
		(b) =>
			b.canRetry === true ||
			(!isActiveBatchStatus(b.status) &&
				statusMeta("batchJob", b.status).tone !== "success" &&
				b.canRetry !== false),
	);
	const isSubmittingStale = (b: BatchJobSummary): boolean => {
		if (b.status !== "submitting") return false;
		const ts = Date.parse(b.submittedAt ?? b.createdAt);
		if (!Number.isFinite(ts)) return b.externalBatchId === null;
		return now - ts >= BATCH_STUCK_SUBMITTING_MS;
	};
	const hasInFlightRemoteOrFreshSubmit = params.batches.some(
		(b) =>
			b.status === "validating" ||
			b.status === "in_progress" ||
			b.status === "finalizing" ||
			(b.status === "submitting" && !isSubmittingStale(b)),
	);
	const stuckBatches = params.batches.filter((b) => {
		if (b.status === "submitting") {
			return isSubmittingStale(b);
		}
		if (b.status === "collecting") {
			if (starvedBatchIds.has(b.batchJobId)) return true;
			if (hasInFlightRemoteOrFreshSubmit) return false;
			const ts = Date.parse(b.createdAt);
			return Number.isFinite(ts) && now - ts >= BATCH_STUCK_COLLECTING_MS;
		}
		return false;
	});
	const hasDeadlockOrFailureAlert = activeAlerts.some((a) =>
		BATCH_DEADLOCK_OR_FAILURE_ALERT_CODES.has(a.code),
	);
	const needsBatchRecovery =
		failedBatches.length > 0 ||
		(params.status === "waiting_batch" &&
			(stuckBatches.length > 0 || hasDeadlockOrFailureAlert));

	return {
		failedBatches,
		stuckBatches,
		hasDeadlockOrFailureAlert,
		needsBatchRecovery,
	};
}

export function resolveCampaignOrchestratorHold(
	job: OrchestratorJobSummary | null | undefined,
): {
	effectivePhase: string;
	isPaused: boolean;
	isBackoffOrNetworkHold: boolean;
} | null {
	if (!job) return null;
	const [, DESIRED_PAUSED] = ORCHESTRATOR_DESIRED_STATES;
	const isPaused =
		job.phase === "paused" || job.desiredState === DESIRED_PAUSED;
	const isBackoffOrNetworkHold =
		job.phase === "crash_loop_backoff" || job.phase === "network_wait";
	if (!isPaused && !isBackoffOrNetworkHold) return null;
	return {
		effectivePhase: isPaused ? "paused" : job.phase,
		isPaused,
		isBackoffOrNetworkHold,
	};
}

export function CampaignOrchestratorHoldBanner({
	job,
	nowMs = Date.now(),
	pauseResumePending,
	retryJobPending,
	disabled,
	onResume,
	onRetryJobNow,
}: {
	job: OrchestratorJobSummary | null | undefined;
	nowMs?: number;
	pauseResumePending?: boolean;
	retryJobPending?: boolean;
	disabled?: boolean;
	onResume?: () => void;
	onRetryJobNow?: (jobId: string) => void;
}) {
	const hold = resolveCampaignOrchestratorHold(job);
	if (!job || !hold) return null;

	const phaseMeta = statusMeta("orchestratorJobPhase", hold.effectivePhase);
	const attemptNumber = job.attemptSeq ?? job.crashCount + 1;

	return (
		<ToneAlert
			tone={phaseMeta.tone}
			title={
				<span className="inline-flex flex-wrap items-center gap-2">
					<span>Orchestrator job state:</span>
					<StatusBadge
						domain="orchestratorJobPhase"
						value={hold.effectivePhase}
						size="xs"
					/>
					<Badge
						variant="outline"
						className={cn(
							"h-4 px-1.5 font-mono text-[10px] tabular-nums",
							TONE_BADGE_SOFT.neutral,
						)}
					>
						attempt #{attemptNumber} · {job.crashCount}/{job.maxCrashes}{" "}
						restarts
					</Badge>
				</span>
			}
			actions={
				<>
					{hold.isPaused && onResume && (
						<Button
							size="xs"
							disabled={disabled || pauseResumePending}
							onClick={onResume}
						>
							{pauseResumePending ? (
								<LoaderCircle aria-hidden className="size-3 animate-spin" />
							) : (
								<Play aria-hidden className="size-3" />
							)}
							Resume campaign
						</Button>
					)}
					{hold.isBackoffOrNetworkHold && onRetryJobNow && (
						<Button
							size="xs"
							variant="outline"
							disabled={disabled || retryJobPending}
							onClick={() => onRetryJobNow(job.jobId)}
						>
							{retryJobPending ? (
								<LoaderCircle aria-hidden className="size-3 animate-spin" />
							) : (
								<RotateCw aria-hidden className="size-3" />
							)}
							Retry job now
						</Button>
					)}
					<Button size="xs" variant="outline" asChild>
						<Link to="/system?tab=jobs">
							Inspect job {job.jobId.slice(0, 8)}
							<ArrowRight aria-hidden className="size-3" />
						</Link>
					</Button>
				</>
			}
		>
			<div className="space-y-1">
				{hold.isPaused && (
					<div>
						Campaign execution, central LLM slots, and batch wave flushes are
						held in place until you resume.
					</div>
				)}
				{job.nextRetryAt && (
					<div>
						Next automatic retry:{" "}
						<span className="font-mono font-medium text-foreground">
							{fmtRelativeTime(job.nextRetryAt, nowMs)}
						</span>{" "}
						({fmtDateTime(job.nextRetryAt)})
					</div>
				)}
				{job.error && (
					<div
						className={cn("font-mono text-[11px] break-words", TONE_TEXT.error)}
					>
						Last error: {job.error}
					</div>
				)}
			</div>
		</ToneAlert>
	);
}

export function CampaignIncidentsBanner({
	alerts,
	actingIncidentKey,
	disabled,
	errorMessage,
	onExecuteAction,
}: {
	alerts: readonly ControllerAlertItem[];
	actingIncidentKey: string | null;
	disabled: boolean;
	errorMessage?: string | null;
	onExecuteAction: (alert: ControllerAlertItem) => void;
}) {
	if (alerts.length === 0) return null;
	const hasCritical = alerts.some(
		(a) => controllerAlertSeverityTone(a.severity) === "error",
	);

	return (
		<Card
			className={cn(
				"gap-2.5 p-3.5",
				hasCritical ? TONE_SURFACE.error : TONE_SURFACE.warning,
			)}
		>
			<div className="flex flex-wrap items-center gap-2 text-xs font-semibold">
				<ShieldAlert
					aria-hidden
					className={cn(
						"size-4 shrink-0",
						hasCritical ? TONE_TEXT.error : TONE_TEXT.warning,
					)}
				/>
				<span>
					Active Campaign Incident{alerts.length === 1 ? "" : "s"} (
					{alerts.length})
				</span>
			</div>
			{errorMessage && (
				<div className={cn("text-xs", TONE_TEXT.error)}>{errorMessage}</div>
			)}
			<div className="space-y-2">
				{alerts.map((alert) => {
					const sevTone = controllerAlertSeverityTone(alert.severity);
					const codeMeta = controllerAlertCodeMeta(alert.code);
					const actionDesc = resolveAlertActionDescriptor(alert);
					const isActing = actingIncidentKey === alert.incidentKey;
					return (
						<div
							key={alert.incidentKey}
							className="flex flex-wrap items-start justify-between gap-2.5 rounded-md border border-border bg-card/90 px-3 py-2 text-xs"
						>
							<div className="min-w-0 flex-1 basis-64 space-y-1">
								<div className="flex flex-wrap items-center gap-1.5">
									<StatusBadge
										domain="controllerAlertSeverity"
										value={alert.severity}
										size="xs"
									/>
									<Badge
										variant="outline"
										className={cn(
											"h-4 px-1.5 font-mono text-[10px]",
											TONE_BADGE_SOFT[codeMeta.tone],
										)}
									>
										{codeMeta.label}
									</Badge>
									{alert.occurrences > 1 && (
										<Badge
											variant="outline"
											className={cn(
												"h-4 px-1.5 font-mono text-[10px] tabular-nums",
												TONE_BADGE_SOFT.neutral,
											)}
										>
											×{alert.occurrences}
										</Badge>
									)}
								</div>
								<div className="font-medium break-words text-foreground">
									{alert.summary}
								</div>
								{(alert.autoHealingAction || alert.suggestedAction) && (
									<div className="flex flex-wrap gap-x-4 gap-y-0.5 text-[11px] text-secondary-foreground">
										{alert.autoHealingAction && (
											<span>Auto-healing: {alert.autoHealingAction}</span>
										)}
										{alert.suggestedAction && (
											<span>Suggested: {alert.suggestedAction}</span>
										)}
									</div>
								)}
							</div>
							{actionDesc && (
								<Button
									size="xs"
									variant={sevTone === "error" ? "destructive" : "outline"}
									disabled={disabled || isActing}
									onClick={() => onExecuteAction(alert)}
								>
									{isActing ? (
										<LoaderCircle aria-hidden className="size-3 animate-spin" />
									) : (
										<Wrench aria-hidden className="size-3" />
									)}
									{actionDesc.label}
								</Button>
							)}
						</div>
					);
				})}
			</div>
		</Card>
	);
}

export interface RecoverableBatchErrorGroup {
	key: string;
	reason: string;
	waves: Array<{
		batchJobId: string;
		shortBatchJobId: string;
		waveIndex: number;
		stageId: string;
		providerPin: string | null;
		status: string;
	}>;
}

/**
 * Groups failed/stuck provider batches by their distinct upstream error reason
 * so `PipelineRunScreen` renders exact error diagnostics without repeating
 * identical error blocks across waves.
 */
export function summarizeRecoverableBatchErrors(
	batches: readonly BatchJobSummary[],
): RecoverableBatchErrorGroup[] {
	const groups = new Map<string, RecoverableBatchErrorGroup>();
	const seenJobIds = new Set<string>();
	for (const b of batches) {
		if (seenJobIds.has(b.batchJobId)) continue;
		seenJobIds.add(b.batchJobId);
		const trimmed = b.error?.trim() ?? "";
		const reason =
			trimmed.length > 0
				? trimmed
				: b.status === "submitting" || b.status === "collecting"
					? `Wave stalled in '${b.status}' without completing upstream submission`
					: `Batch finished with status '${b.status}' (${Math.max(b.failedRequests, 0) || b.totalRequests} failed requests)`;
		const existing = groups.get(reason);
		const waveEntry = {
			batchJobId: b.batchJobId,
			shortBatchJobId: b.shortBatchJobId,
			waveIndex: b.waveIndex,
			stageId: b.stageId,
			providerPin: b.providerPin ?? null,
			status: b.status,
		};
		if (existing) {
			existing.waves.push(waveEntry);
		} else {
			groups.set(reason, {
				key: `${b.batchJobId}:${reason}`,
				reason,
				waves: [waveEntry],
			});
		}
	}
	return [...groups.values()];
}

export function BatchRecoveryAlertView({
	failedBatches,
	stuckBatches,
	actions,
	recoveryErrorMessage,
}: {
	failedBatches: readonly BatchJobSummary[];
	stuckBatches: readonly BatchJobSummary[];
	actions?: ReactNode;
	recoveryErrorMessage?: string | null;
}) {
	const combined = [...failedBatches, ...stuckBatches];
	const failedOrStuckBatchStages = [...new Set(combined.map((b) => b.stageId))];
	const errorGroups = summarizeRecoverableBatchErrors(combined);

	return (
		<ToneAlert
			tone="error"
			icon={TriangleAlert}
			title={
				failedBatches.length > 0
					? `Provider batch recovery required — ${failedBatches.length} failed${stuckBatches.length > 0 ? `, ${stuckBatches.length} stuck` : ""}`
					: stuckBatches.length > 0
						? `Provider batch wave stuck — ${stuckBatches.length} wave(s) stalled in submitting/collecting`
						: "Waiting-batch campaign deadlock detected"
			}
			actions={actions}
		>
			<div className="space-y-2">
				<div>
					{failedOrStuckBatchStages.length > 0
						? `Stage ${failedOrStuckBatchStages.join(", ")} parked in batch mode. Recover failed & stuck waves as new batch requests, fall back to live sync, or poll upstream status.`
						: "Campaign is parked waiting on unsettled batch waves. Recover failed & stuck waves or fall back to live sync."}
				</div>
				{errorGroups.length > 0 && (
					<ul className="m-0 list-none space-y-1.5 p-0">
						{errorGroups.map((group) => (
							<li
								key={group.key}
								className="rounded-md border border-error/25 bg-background/80 px-2.5 py-1.5 text-[11px]"
							>
								<div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-secondary-foreground">
									{group.waves.map((w) => (
										<span
											key={w.batchJobId}
											className="rounded border border-border bg-muted/70 px-1.5 py-px text-foreground"
										>
											w#{w.waveIndex} · {w.stageId}
											{w.providerPin ? ` · pin:${w.providerPin}` : ""} ·{" "}
											{w.shortBatchJobId}
										</span>
									))}
								</div>
								<div
									className={cn(
										"mt-1 font-mono leading-relaxed break-words",
										TONE_TEXT.error,
									)}
								>
									{group.reason}
								</div>
							</li>
						))}
					</ul>
				)}
				{recoveryErrorMessage && (
					<div
						className={cn(
							"mt-1 font-mono text-[11px] break-words",
							TONE_TEXT.error,
						)}
					>
						{recoveryErrorMessage}
					</div>
				)}
			</div>
		</ToneAlert>
	);
}

export function summarizeRunBatches(batches: readonly BatchJobSummary[]): {
	totalBatches: number;
	activeBatches: BatchJobSummary[];
	totalRequests: number;
	completedRequests: number;
	failedRequests: number;
	pct: number;
	settledPct: number;
	activeWaves: number[];
	inFlightWaves: number[];
	queuedWaves: number[];
	activeStages: string[];
} {
	const activeBatches = batches.filter((b) => isActiveBatchStatus(b.status));
	const activeStageSet = new Set(activeBatches.map((b) => b.stageId));
	const scope =
		activeBatches.length > 0
			? batches.filter(
					(b) =>
						isActiveBatchStatus(b.status) ||
						(b.status === "completed" && activeStageSet.has(b.stageId)),
				)
			: batches;
	let totalRequests = 0;
	let completedRequests = 0;
	let failedRequests = 0;
	for (const b of scope) {
		totalRequests += Math.max(0, b.totalRequests);
		completedRequests += Math.max(0, b.completedRequests);
		failedRequests += Math.max(0, b.failedRequests);
	}
	const progress = computeBatchProgress({
		totalRequests,
		completedRequests,
		failedRequests,
	});
	const activeWaves = [...new Set(activeBatches.map((b) => b.waveIndex))].sort(
		(a, b) => a - b,
	);
	const inFlightWaves = [
		...new Set(
			activeBatches
				.filter((b) => b.status !== "collecting")
				.map((b) => b.waveIndex),
		),
	].sort((a, b) => a - b);
	const queuedWaves = [
		...new Set(
			activeBatches
				.filter((b) => b.status === "collecting")
				.map((b) => b.waveIndex),
		),
	].sort((a, b) => a - b);
	const activeStages = [...activeStageSet];
	return {
		totalBatches: batches.length,
		activeBatches,
		totalRequests: progress.total,
		completedRequests: progress.completed,
		failedRequests: progress.failed,
		pct: progress.pct,
		settledPct: progress.settledPct,
		activeWaves,
		inFlightWaves,
		queuedWaves,
		activeStages,
	};
}

function compactTokenCount(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
	if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
	return fmtNumber(n);
}

function StageStatCell({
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
	const box = (
		<div className="min-w-0 rounded-md border border-border bg-secondary/30 px-3 py-2">
			<div className="text-[10px] font-medium tracking-wide text-muted-foreground uppercase">
				{label}
			</div>
			<div className="mt-0.5 truncate text-xs font-semibold tabular-nums">
				{value}
			</div>
			{sub && (
				<div className="mt-0.5 truncate text-[10px] text-muted-foreground">
					{sub}
				</div>
			)}
		</div>
	);
	return tip ? <Tip content={tip}>{box}</Tip> : box;
}

function dominantStageStatus(st: PipelineStageRollup): string {
	if (st.counts.running > 0) return "running";
	if ((st.counts.waitingBatch ?? 0) > 0) return "waiting_batch";
	if ((st.counts.waitingBarrier ?? 0) > 0) return "waiting_barrier";
	if (st.counts.suspended > 0) return "suspended";
	if (st.counts.error > 0) return "error";
	if (st.counts.blocked > 0) return "blocked";
	if (st.counts.done > 0) return "done";
	if (st.counts.skipped > 0) return "skipped";
	return "pending";
}

function OutlierLink({
	item,
}: {
	item?: { itemKey: string; runId: string };
}) {
	if (!item) return null;
	return (
		<Tip content={`${item.itemKey} (run ${item.runId})`}>
			<Link
				to={`/runs/${encodeURIComponent(item.runId)}`}
				className="mt-0.5 block max-w-36 truncate font-mono text-[10px] text-accent underline-offset-2 hover:underline"
			>
				{item.itemKey}
			</Link>
		</Tip>
	);
}

function StageRollupCard({
	st,
	nodeContract,
	singleRun,
}: {
	st: PipelineStageRollup;
	nodeContract?: PipelineGraphNodeDto;
	singleRun?: PipelineItemRow;
}) {
	const contractMetricsByName = new Map(
		(nodeContract?.metrics ?? []).map((cm) => [cm.name, cm]),
	);
	const status = dominantStageStatus(st);
	const evaluated =
		st.counts.done +
		(st.counts.waitingBatch ?? 0) +
		(st.counts.waitingBarrier ?? 0) +
		st.counts.suspended +
		st.counts.blocked +
		st.counts.error +
		st.counts.skipped +
		st.counts.running;
	const checksPassed = st.checks.filter((c) => c.failed === 0).length;

	const funnelExtras = [
		st.counts.running > 0 ? `${st.counts.running} running` : null,
		(st.counts.waitingBatch ?? 0) > 0
			? `${st.counts.waitingBatch} waiting batch`
			: null,
		(st.counts.waitingBarrier ?? 0) > 0
			? `${st.counts.waitingBarrier} waiting barrier`
			: null,
		st.counts.suspended > 0 ? `${st.counts.suspended} HITL` : null,
		st.counts.blocked > 0 ? `${st.counts.blocked} blocked` : null,
		st.counts.error > 0 ? `${st.counts.error} error` : null,
		st.counts.skipped > 0 ? `${st.counts.skipped} skipped` : null,
	]
		.filter(Boolean)
		.join(" · ");

	const durationSub = st.durationMs
		? st.durationMs.min === st.durationMs.max
			? `mean ${fmtDuration(st.durationMs.mean)}`
			: `${fmtDuration(st.durationMs.min)} .. ${fmtDuration(st.durationMs.max)}`
		: undefined;

	const metricColumns: Column<PipelineStageMetricRollup>[] = [
		{
			key: "name",
			label: "Metric",
			render: (m) => {
				const cm = contractMetricsByName.get(m.name);
				return (
					<div className="min-w-44 max-w-md">
						<div className="flex flex-wrap items-center gap-1.5">
							<span className="font-mono text-xs font-semibold">{m.label}</span>
							{m.primary && (
								<Badge
									variant="outline"
									className={cn("h-4 px-1.5 text-[10px]", TONE_BADGE_SOFT.info)}
								>
									primary
								</Badge>
							)}
							{cm?.formula && (
								<FormulaDisclosureBadge expression={cm.formula} />
							)}
						</div>
						{cm?.desc && (
							<div className="line-clamp-1 text-[11px] text-muted-foreground">
								{cm.desc}
							</div>
						)}
					</div>
				);
			},
		},
		{
			key: "count",
			label: "Items",
			num: true,
			render: (m) => (
				<span className="text-xs text-secondary-foreground tabular-nums">
					{m.count}
				</span>
			),
		},
		{
			key: "min",
			label: "Min",
			num: true,
			render: (m) => (
				<div className="flex flex-col items-end">
					<span className="text-xs tabular-nums">
						{formatMetricScalar(m.min, m.unit)}
					</span>
					<OutlierLink item={m.minItem} />
				</div>
			),
		},
		{
			key: "p50",
			label: "P50",
			num: true,
			render: (m) => (
				<span className="text-xs font-semibold tabular-nums">
					{formatMetricScalar(m.p50, m.unit)}
				</span>
			),
		},
		{
			key: "mean",
			label: "Mean",
			num: true,
			render: (m) => {
				const tone = evaluateTargetTone(m.mean, m.target, m.polarity);
				return (
					<span
						className={cn(
							"text-xs tabular-nums",
							tone === "error" && cn("font-semibold", TONE_TEXT.error),
							tone === "success" && m.target !== undefined && TONE_TEXT.success,
						)}
					>
						{formatMetricScalar(m.mean, m.unit)}
					</span>
				);
			},
		},
		{
			key: "max",
			label: "Max",
			num: true,
			render: (m) => (
				<div className="flex flex-col items-end">
					<span className="text-xs tabular-nums">
						{formatMetricScalar(m.max, m.unit)}
					</span>
					<OutlierLink item={m.maxItem} />
				</div>
			),
		},
	];

	return (
		<Card className="gap-3">
			{/* Header: deduplicated stage title + status + clean probe action */}
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex min-w-0 flex-wrap items-center gap-2">
					<span className="font-mono text-sm font-semibold">{st.label}</span>
					{st.stageId !== st.label && (
						<span className="font-mono text-xs text-muted-foreground">
							({st.stageId})
						</span>
					)}
					<StatusBadge domain="pipelineStage" value={status} size="xs" />
					<Badge
						variant="outline"
						className={cn(
							"h-4 px-1.5 font-mono text-[10px]",
							st.kind === "probe"
								? TONE_BADGE_SOFT.info
								: TONE_BADGE_SOFT.neutral,
						)}
					>
						{st.kind}
					</Badge>
				</div>

				<div className="flex flex-wrap items-center gap-1.5">
					{singleRun && (
						<Button size="xs" variant="outline" asChild>
							<Link to={`/runs/${encodeURIComponent(singleRun.runId)}`}>
								Open run ({singleRun.shortRunId}) <ArrowRight aria-hidden />
							</Link>
						</Button>
					)}
					{st.probeId && (
						<Button size="xs" variant="outline" asChild>
							<Link to={`/probes/${encodeURIComponent(st.probeId)}`}>
								{st.probeId === st.label ? "Open probe" : `Probe ${st.probeId}`}{" "}
								<ArrowRight aria-hidden />
							</Link>
						</Button>
					)}
				</div>
			</div>

			{/* Structured 5-card KPI grid (never jams into one overflowing text line) */}
			<div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
				<StageStatCell
					label="Items"
					value={`${st.counts.done}/${evaluated} done`}
					sub={funnelExtras || "all succeeded"}
					tip={funnelExtras || `${st.counts.done} of ${evaluated} done`}
				/>
				<StageStatCell
					label="Checks"
					value={
						st.checks.length > 0
							? `${checksPassed}/${st.checks.length} clean`
							: "—"
					}
					sub={
						st.checks.some((c) => c.failed > 0)
							? `${st.checks.filter((c) => c.failed > 0).length} check(s) with failures`
							: st.checks.length > 0
								? "100% pass rate"
								: "no stage checks"
					}
				/>
				<StageStatCell
					label="Duration (p50)"
					value={st.durationMs ? fmtDuration(st.durationMs.p50) : "—"}
					sub={durationSub}
				/>
				<StageStatCell
					label="Tokens"
					value={
						st.tokensIn + st.tokensOut > 0
							? `${compactTokenCount(st.tokensIn)} in / ${compactTokenCount(st.tokensOut)} out`
							: "—"
					}
					tip={`${fmtNumber(st.tokensIn)} input tokens / ${fmtNumber(st.tokensOut)} output tokens`}
				/>
				<StageStatCell label="Cost" value={fmtUsd(st.costUsd, 4)} />
			</div>

			{/* Stage Metrics Table */}
			{st.metrics.length > 0 && (
				<DataTable
					columns={metricColumns}
					rows={st.metrics}
					rowKey={(m) => m.name}
					size="sm"
				/>
			)}

			{/* Stage Checks Grid (structured cards/badges with clean wrap & truncation) */}
			{st.checks.length > 0 && (
				<div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 xl:grid-cols-3">
					{st.checks.map((c) => (
						<div
							key={c.name}
							className={cn(
								"flex min-w-0 items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs",
								c.failed > 0
									? "border-destructive/50 bg-destructive/10"
									: "border-border bg-secondary/20",
							)}
						>
							<Tip content={c.desc ?? c.name}>
								<span className="truncate font-mono text-[11px] font-medium">
									{c.name}
								</span>
							</Tip>
							<div className="flex shrink-0 items-center gap-1.5 tabular-nums">
								<span
									className={cn(
										"text-[11px] font-semibold",
										c.failed > 0 ? TONE_TEXT.error : TONE_TEXT.success,
									)}
								>
									{c.passed}/{c.total}
								</span>
								{c.failedItems.slice(0, 2).map((fi) => (
									<Link
										key={fi.runId}
										to={`/runs/${encodeURIComponent(fi.runId)}`}
										className="max-w-24 truncate font-mono text-[10px] text-accent underline"
										title={fi.message ?? fi.itemKey}
									>
										{fi.itemKey}
									</Link>
								))}
								{c.failedItems.length > 2 && (
									<span className="text-[10px] text-muted-foreground">
										+{c.failedItems.length - 2}
									</span>
								)}
							</div>
						</div>
					))}
				</div>
			)}
		</Card>
	);
}

export default function PipelineRunScreen() {
	const { id = "" } = useParams();
	const [searchParams, setSearchParams] = useSearchParams();
	const highlightedItemKey = searchParams.get("item");
	const retryItemParam = searchParams.get("retryItem");
	const run = usePipelineRun(id);
	const mode = useApiMode();
	const hitl = useHitlResume();
	const retry = usePipelineRetry();
	const sync = useSyncBatches();
	const cancel = useCancelBatch();
	const batchRetry = useRetryBatch();
	const stopPipeline = useStopPipelineRun();
	const pauseResume = usePipelineRunPauseResume();
	const recoverBatches = useRecoverPipelineBatches();
	const jobRetry = useRetryControllerJob();
	const alertExecutor = useExecuteControllerAlertAction();
	const evalRecompute = useRecomputeEvaluation();
	const [cancelBatchesOnStop, setCancelBatchesOnStop] = useState(true);
	const [batchRetryTarget, setBatchRetryTarget] =
		useState<BatchJobSummary | null>(null);
	const [batchRetryProviderPin, setBatchRetryProviderPin] =
		useState<string>("");
	const [batchesPage, setBatchesPage] = useState(1);
	const [batchesPageSize, setBatchesPageSize] = useState<PageSizeOption>(20);

	const data = run.data;
	const defaultTab =
		data && data.counts.suspended > 0
			? "hitl"
			: data && data.status === "waiting_batch"
				? "batches"
				: "stages";
	const [tab, setTab] = useTabParam(TABS, defaultTab);
	const [selectedStageId, setSelectedStageId] = useState<string | null>(null);
	const [statusFilter, setStatusFilter] = useState<string | null>(null);
	const [batchStatusFilter, setBatchStatusFilter] = useState<string | null>(
		null,
	);
	const [searchQuery, setSearchQuery] = useState<string>("");
	const [itemsPage, setItemsPage] = useState(1);
	const [itemsPageSize, setItemsPageSize] =
		useState<PageSizeOption>(ITEMS_PER_PAGE);
	const [retryDrawerOpen, setRetryDrawerOpen] = useState(false);
	const [retryTargetKeys, setRetryTargetKeys] = useState<string[] | null>(null);
	const [retryStageId, setRetryStageId] = useState<string>("__failed__");
	const [retryModelOverride, setRetryModelOverride] = useState<string>("");
	const [forceDangerAck, setForceDangerAck] = useState(false);
	const [nowMs, setNowMs] = useState(() => Date.now());
	const isLiveElapsed = Boolean(
		data &&
			data.finishedAt === null &&
			statusMeta("pipelineRun", data.status).live,
	);

	useEffect(() => {
		if (!isLiveElapsed) return;
		setNowMs(Date.now());
		const timer = setInterval(() => {
			setNowMs(Date.now());
		}, 1_000);
		return () => clearInterval(timer);
	}, [isLiveElapsed]);

	useEffect(() => {
		if (!retryItemParam || !data) return;
		setRetryTargetKeys([retryItemParam]);
		setRetryStageId("__failed__");
		setRetryModelOverride("");
		setForceDangerAck(false);
		retry.clearError();
		setRetryDrawerOpen(true);
		const next = new URLSearchParams(searchParams);
		next.delete("retryItem");
		setSearchParams(next, { replace: true });
	}, [retryItemParam, data, retry.clearError, searchParams, setSearchParams]);

	const filteredItems = useMemo(() => {
		if (!data) return [];
		const q = searchQuery.trim().toLowerCase();
		return data.items.filter((item) => {
			if (statusFilter && resolveRunBadgeTarget(item).value !== statusFilter) {
				return false;
			}
			if (selectedStageId && item.currentStageId !== selectedStageId) {
				if (!(selectedStageId in item.stageHeadlines)) return false;
			}
			if (
				q &&
				!item.itemKey.toLowerCase().includes(q) &&
				!item.itemLabel.toLowerCase().includes(q) &&
				!item.runId.toLowerCase().includes(q)
			) {
				return false;
			}
			return true;
		});
	}, [data, statusFilter, selectedStageId, searchQuery]);

	if (run.loading) return <ScreenSkeleton />;
	if (run.error) return <ScreenError error={run.error} reload={run.reload} />;
	if (!data) {
		return (
			<NotFound
				what="Pipeline Run"
				to="/pipelines"
				toLabel="Back to Pipelines"
			/>
		);
	}

	const displayedStages = selectedStageId
		? data.stages.filter((s) => s.stageId === selectedStageId)
		: data.stages;

	const pagedItems = slicePage(filteredItems, itemsPage, itemsPageSize);

	const observedBadgeValues = new Set(
		data.items.map((item) => resolveRunBadgeTarget(item).value),
	);
	const canonicalOrder = [
		...new Set<string>([...RUN_STATUSES, ...PIPELINE_STAGE_STATUSES]),
	];
	const observedItemStatuses = [
		...canonicalOrder.filter((st) => observedBadgeValues.has(st)),
		...[...observedBadgeValues].filter((st) => !canonicalOrder.includes(st)),
	];

	const retryableItems = data.items.filter(
		(item) => statusMeta("run", item.status).tone === "error",
	);
	const unstartedItemsCount = Math.max(0, data.itemsTotal - data.items.length);
	const hasUnstartedStoppedItems =
		unstartedItemsCount > 0 &&
		statusMeta("pipelineRun", data.status).tone === "error";
	const canRetryCampaign =
		retryableItems.length > 0 ||
		hasUnstartedStoppedItems ||
		data.counts.error > 0 ||
		data.counts.blocked > 0 ||
		data.counts.aborted > 0;

	const batches = data.batches ?? [];
	const batchRollup = summarizeRunBatches(batches);
	const activeAlerts = activeAlertsOf(data.alerts);
	const batchRecoveryDiag = detectRecoverableBatchState({
		status: data.status,
		batches,
		alerts: activeAlerts,
		nowMs,
	});
	const retryableFailedBatches = batchRecoveryDiag.failedBatches;
	const orchestratorJob = data.orchestratorJob ?? null;
	const orchestratorHold = resolveCampaignOrchestratorHold(orchestratorJob);
	const isCampaignPaused = Boolean(orchestratorHold?.isPaused);
	const isCampaignControllable =
		statusMeta("pipelineRun", data.status).live === true ||
		data.status === "waiting_batch" ||
		Boolean(
			orchestratorJob &&
				isNonTerminalOrchestratorJobPhase(orchestratorJob.phase),
		);

	const defaultRetryProviderFor = (b: BatchJobSummary): string => {
		const candidates = b.candidateProviders ?? [];
		const currentPin = (b.providerPin ?? "").toLowerCase();
		return (
			candidates.find((c) => c.toLowerCase() !== currentPin) ??
			candidates[0] ??
			""
		);
	};

	const openBatchRetryDrawer = (b: BatchJobSummary) => {
		batchRetry.clearError?.();
		setBatchRetryTarget(b);
		setBatchRetryProviderPin(defaultRetryProviderFor(b));
	};

	const submitBatchRetry = async (fallbackToSync: boolean) => {
		if (!batchRetryTarget) return;
		const chosenPin = batchRetryProviderPin.trim();
		const res = await batchRetry.retryBatch(batchRetryTarget.batchJobId, {
			...(fallbackToSync
				? { fallbackToSync: true, resumeWaitingPipelines: true }
				: { providerPin: chosenPin.length > 0 ? chosenPin : null }),
		});
		if (res) {
			setBatchRetryTarget(null);
			run.reload();
		}
	};
	const showBatchesTab =
		data.status === "waiting_batch" || batches.length > 0 || tab === "batches";
	const observedBatchStatuses = BATCH_JOB_STATUSES.filter((st) =>
		batches.some((b) => b.status === st),
	);
	const filteredBatches = batchStatusFilter
		? batches.filter((b) => b.status === batchStatusFilter)
		: batches;
	const pagedBatches = slicePage(filteredBatches, batchesPage, batchesPageSize);
	const requiresForceDanger = Boolean(
		(data.livePipelineHash && data.livePipelineHash !== data.pipelineHash) ||
			data.hashMismatch ||
			retry.isHashMismatchError,
	);

	const openRetryDrawer = (targetKeys: string[] | null) => {
		setRetryTargetKeys(targetKeys);
		setRetryStageId("__failed__");
		setRetryModelOverride("");
		setForceDangerAck(false);
		retry.clearError();
		setRetryDrawerOpen(true);
	};

	const submitRetry = async () => {
		if (requiresForceDanger && !forceDangerAck) return;
		const res = await retry.retryCampaign(data.id, {
			...(retryStageId !== "__failed__" ? { stageId: retryStageId } : {}),
			...(retryTargetKeys && retryTargetKeys.length > 0
				? { itemKeys: retryTargetKeys }
				: {}),
			...(retryModelOverride.trim()
				? { modelOverride: retryModelOverride.trim() }
				: {}),
			...(requiresForceDanger ? { forceDanger: true } : {}),
		});
		if (res) {
			setRetryDrawerOpen(false);
			run.reload();
		}
	};

	const hitlStages = [...new Set(data.hitlGroups.map((g) => g.stageId))];
	const activeBatchTransientErrors = [
		...new Set(
			batchRollup.activeBatches
				.map((b) =>
					b.error && b.error.trim().length > 0
						? `w#${b.waveIndex} (${b.stageId}): ${b.error.trim()}`
						: null,
				)
				.filter((msg): msg is string => msg !== null),
		),
	];

	const batchRecoveryActionButtons = (
		<>
			<Button
				size="xs"
				disabled={recoverBatches.pending || mode === "mocks"}
				onClick={() => {
					void recoverBatches
						.recoverBatches(data.id, {
							mode: "retry_batch",
							includeStuckSubmitting: true,
						})
						.then((res) => {
							if (res) run.reload();
						});
				}}
			>
				{recoverBatches.activeMode === "retry_batch" ? (
					<LoaderCircle aria-hidden className="size-3 animate-spin" />
				) : (
					<Wrench aria-hidden className="size-3" />
				)}
				{recoverBatches.activeMode === "retry_batch"
					? "Recovering batches…"
					: "Recover failed & stuck batches"}
			</Button>
			<Button
				size="xs"
				variant="outline"
				disabled={recoverBatches.pending || mode === "mocks"}
				onClick={() => {
					void recoverBatches
						.recoverBatches(data.id, {
							mode: "fallback_sync",
							includeStuckSubmitting: true,
						})
						.then((res) => {
							if (res) run.reload();
						});
				}}
			>
				{recoverBatches.activeMode === "fallback_sync" ? (
					<LoaderCircle aria-hidden className="size-3 animate-spin" />
				) : (
					<RotateCw aria-hidden className="size-3" />
				)}
				{recoverBatches.activeMode === "fallback_sync"
					? "Falling back to sync…"
					: "Fallback failed to sync"}
			</Button>
			<Button
				size="xs"
				variant="outline"
				disabled={sync.pending || mode === "mocks"}
				onClick={() => {
					void sync
						.syncBatches({
							pipelineRunId: data.id,
							resumeWaitingPipelines: true,
						})
						.then(() => run.reload());
				}}
			>
				{sync.pending ? (
					<LoaderCircle aria-hidden className="size-3 animate-spin" />
				) : (
					<RefreshCw aria-hidden className="size-3" />
				)}
				{sync.pending ? "Polling & syncing…" : "Poll & Sync Now"}
			</Button>
			{tab !== "batches" && (
				<Button size="xs" variant="outline" onClick={() => setTab("batches")}>
					Review in Batches ({batches.length})
				</Button>
			)}
		</>
	);

	const primaryStatusBlock = batchRecoveryDiag.needsBatchRecovery ? (
		<BatchRecoveryAlertView
			failedBatches={retryableFailedBatches}
			stuckBatches={batchRecoveryDiag.stuckBatches}
			actions={batchRecoveryActionButtons}
			recoveryErrorMessage={recoverBatches.error?.message ?? null}
		/>
	) : data.counts.suspended > 0 ? (
		<ToneAlert
			tone="warning"
			icon={TriangleAlert}
			title={`Human-in-the-loop required — ${data.counts.suspended} ${data.counts.suspended === 1 ? "item" : "items"} paused`}
			actions={
				tab !== "hitl" ? (
					<Button size="xs" variant="outline" onClick={() => setTab("hitl")}>
						Review HITL ({data.counts.suspended})
					</Button>
				) : undefined
			}
		>
			{hitlStages.length > 0
				? `Stage ${hitlStages.join(", ")} awaiting operator decision.`
				: "Paused items awaiting operator decision."}
		</ToneAlert>
	) : data.status === "running" ? (
		<StateBlock
			kind="running"
			pct={
				data.itemsTotal > 0
					? Math.round((data.counts.done / data.itemsTotal) * 100)
					: null
			}
			partial={`${data.counts.done}/${data.itemsTotal} item(s) completed — stage rollups refresh live`}
		/>
	) : data.status === "waiting_batch" ? (
		<StateBlock
			kind="running"
			title="Waiting on Provider Batch"
			pct={batchRollup.totalRequests > 0 ? batchRollup.settledPct : null}
			partial={[
				batchRollup.inFlightWaves.length > 0
					? `Wave #${batchRollup.inFlightWaves.join(", #")} in progress`
					: batchRollup.activeWaves.length > 0
						? `Wave #${batchRollup.activeWaves.join(", #")}`
						: null,
				batchRollup.queuedWaves.length > 0
					? `${batchRollup.queuedWaves.length} queued (#${batchRollup.queuedWaves.join(", #")})`
					: null,
				batchRollup.activeStages.length > 0
					? `Stage ${batchRollup.activeStages.join(", ")}`
					: null,
				`${batchRollup.completedRequests}/${batchRollup.totalRequests} requests completed (${batchRollup.pct}%)`,
				batchRollup.failedRequests > 0
					? `${batchRollup.failedRequests} failed`
					: null,
			]
				.filter(Boolean)
				.join(" · ")}
			reason={
				sync.error?.message ??
				(activeBatchTransientErrors.length > 0
					? `Last transient submit error: ${activeBatchTransientErrors.join(" · ")}`
					: undefined)
			}
			actions={
				<>
					<Button
						size="xs"
						disabled={sync.pending || mode === "mocks"}
						onClick={() => {
							void sync
								.syncBatches({
									pipelineRunId: data.id,
									resumeWaitingPipelines: true,
								})
								.then(() => run.reload());
						}}
					>
						{sync.pending ? (
							<LoaderCircle aria-hidden className="size-3 animate-spin" />
						) : (
							<RefreshCw aria-hidden className="size-3" />
						)}
						{sync.pending ? "Polling & syncing…" : "Poll & Sync Now"}
					</Button>
					{tab !== "batches" && (
						<Button
							size="xs"
							variant="outline"
							onClick={() => setTab("batches")}
						>
							Open Batches ({batches.length})
						</Button>
					)}
				</>
			}
		/>
	) : null;

	const stateBlock =
		orchestratorHold ||
		activeAlerts.length > 0 ||
		primaryStatusBlock ||
		pauseResume.error ? (
			<div className="space-y-2.5">
				{pauseResume.error && (
					<ToneAlert tone="error" title="Campaign pause / resume failed">
						{pauseResume.error.message}
					</ToneAlert>
				)}
				<CampaignOrchestratorHoldBanner
					job={orchestratorJob}
					nowMs={nowMs}
					pauseResumePending={pauseResume.pending}
					retryJobPending={jobRetry.pending}
					disabled={mode === "mocks"}
					onResume={() => {
						void pauseResume.resumeCampaign(data.id).then((res) => {
							if (res) run.reload();
						});
					}}
					onRetryJobNow={(jobId) => {
						void jobRetry.retryJob(jobId).then((res) => {
							if (res) run.reload();
						});
					}}
				/>
				<CampaignIncidentsBanner
					alerts={activeAlerts}
					actingIncidentKey={alertExecutor.actingIncidentKey}
					disabled={alertExecutor.pending || mode === "mocks"}
					errorMessage={alertExecutor.error?.message ?? null}
					onExecuteAction={(alert) => {
						void alertExecutor.executeAlertAction(alert).then((ok) => {
							if (ok) run.reload();
						});
					}}
				/>
				{primaryStatusBlock}
			</div>
		) : null;

	const batchColumns: Column<BatchJobSummary>[] = [
		{
			key: "waveStage",
			label: "Wave & Stage",
			render: (b) => (
				<div className="min-w-36 max-w-xs space-y-0.5">
					<div className="flex flex-wrap items-center gap-1.5">
						<Badge
							variant="outline"
							className={cn(
								"h-4 px-1.5 font-mono text-[10px] tabular-nums",
								TONE_BADGE_SOFT.info,
							)}
						>
							Wave #{b.waveIndex}
						</Badge>
						<span className="font-mono text-xs font-semibold">{b.stageId}</span>
					</div>
					<Tip content={`Batch ID: ${b.batchJobId}`}>
						<div className="truncate font-mono text-[10px] text-muted-foreground">
							{b.shortBatchJobId}
						</div>
					</Tip>
					{b.error && (
						<div
							className={cn(
								"whitespace-normal break-words text-[11px] leading-snug",
								b.canRetry === false
									? "text-muted-foreground"
									: TONE_TEXT.error,
							)}
						>
							{b.error}
						</div>
					)}
				</div>
			),
		},
		{
			key: "status",
			label: "Status",
			render: (b) => {
				const isSupersededFailure =
					(b.status === "failed" ||
						b.status === "expired" ||
						b.status === "cancelled") &&
					b.canRetry === false;
				return (
					<div className="space-y-0.5 whitespace-nowrap">
						<StatusBadge domain="batchJob" value={b.status} size="xs" />
						{b.canRetry === true && (
							<div className={cn("font-mono text-[10px]", TONE_TEXT.error)}>
								action required
							</div>
						)}
						{isSupersededFailure && (
							<Tip content="Stage already advanced via replacement batch job or sync fallback — no action needed.">
								<div className="font-mono text-[10px] text-muted-foreground">
									superseded
								</div>
							</Tip>
						)}
					</div>
				);
			},
		},
		{
			key: "model",
			label: "Model & Transport",
			render: (b) => {
				const primaryModel = b.batchModelId || b.modelRequested || "—";
				const isSuffixOnlyAlias =
					Boolean(b.modelRequested) &&
					b.batchModelId === `${b.modelRequested}:batch`;
				const modelLabel =
					b.modelRequested &&
					b.batchModelId &&
					b.modelRequested !== b.batchModelId &&
					!isSuffixOnlyAlias
						? `${b.modelRequested} → ${b.batchModelId}`
						: primaryModel;
				const compactExt = compactExternalBatchId(b.externalBatchId);
				return (
					<div className="min-w-40 max-w-[272px] space-y-0.5">
						<Tip
							content={`Requested: ${b.modelRequested || "—"} · Batch: ${b.batchModelId || "—"} (${b.endpoint || "/v1/batches"})`}
						>
							<div className="truncate font-mono text-xs">{modelLabel}</div>
						</Tip>
						<div className="flex flex-wrap items-center gap-1">
							<Badge
								variant="outline"
								className={cn(
									"h-4 px-1.5 font-mono text-[10px]",
									TONE_BADGE_SOFT.neutral,
								)}
							>
								{b.transportId}
							</Badge>
							{b.providerPin && b.providerPin !== b.transportId && (
								<Badge
									variant="outline"
									className={cn(
										"h-4 px-1.5 font-mono text-[10px]",
										TONE_BADGE_SOFT.neutral,
									)}
								>
									pin:{b.providerPin}
								</Badge>
							)}
							{compactExt && b.externalBatchId && (
								<Tip content={`External ID: ${b.externalBatchId}`}>
									<span className="max-w-40 truncate font-mono text-[10px] text-muted-foreground">
										{compactExt}
									</span>
								</Tip>
							)}
						</div>
					</div>
				);
			},
		},
		{
			key: "progress",
			label: "Progress",
			render: (b) => {
				const p = computeBatchProgress(b);
				const tone = statusMeta("batchJob", b.status).tone;
				return (
					<div className="min-w-28 max-w-44">
						<div className="flex items-center justify-between gap-2 text-xs tabular-nums">
							<span className="font-mono font-semibold">
								{p.completed}/{p.total}
							</span>
							<span className="font-mono text-[11px] text-secondary-foreground">
								{p.pct}%
							</span>
						</div>
						<Meter
							value={p.total > 0 ? p.settled : null}
							max={Math.max(1, p.total)}
							tone={tone}
							className="mt-1 h-1.5"
							label={`${p.completed} completed of ${p.total} requests`}
						/>
						{p.failed > 0 && (
							<div
								className={cn("mt-0.5 font-mono text-[10px]", TONE_TEXT.error)}
							>
								{p.failed} failed
							</div>
						)}
					</div>
				);
			},
		},
		{
			key: "payload",
			label: "Payload",
			num: true,
			render: (b) => (
				<div className="space-y-0.5 whitespace-nowrap text-right tabular-nums">
					<div className="font-mono text-xs">
						{formatBytesCompact(b.payloadBytes)}
					</div>
					{b.mediaItemsCount > 0 && (
						<div className="text-[10px] text-muted-foreground">
							{b.mediaItemsCount} {b.mediaItemsCount === 1 ? "media" : "media"}
						</div>
					)}
				</div>
			),
		},
		{
			key: "cost",
			label: "Cost",
			num: true,
			render: (b) => {
				const hasActual = b.actualCostUsd != null;
				const hasEst = b.estimatedCostUsd != null;
				const box = (
					<div className="space-y-0.5 whitespace-nowrap text-right tabular-nums">
						<div className="text-xs font-medium">
							{hasActual
								? fmtUsd(b.actualCostUsd, 4)
								: hasEst
									? `~${fmtUsd(b.estimatedCostUsd, 4)}`
									: "—"}
						</div>
						{!hasActual && hasEst && (
							<div className="text-[10px] text-muted-foreground">est.</div>
						)}
					</div>
				);
				return hasActual && hasEst ? (
					<Tip
						content={`Actual: ${fmtUsd(b.actualCostUsd, 4)} · Estimated: ${fmtUsd(b.estimatedCostUsd, 4)}`}
					>
						{box}
					</Tip>
				) : (
					box
				);
			},
		},
		{
			key: "timestamps",
			label: "Timing",
			render: (b) => {
				const anchorIso = b.completedAt ?? b.submittedAt ?? b.createdAt;
				const elapsed = formatBatchElapsed(
					b.submittedAt ?? b.createdAt,
					b.completedAt,
					nowMs,
				);
				const tipLines = [
					`Created: ${fmtDateTime(b.createdAt)}`,
					b.submittedAt ? `Submitted: ${fmtDateTime(b.submittedAt)}` : null,
					b.lastPolledAt ? `Last polled: ${fmtDateTime(b.lastPolledAt)}` : null,
					b.completedAt ? `Completed: ${fmtDateTime(b.completedAt)}` : null,
					b.expiresAt ? `Expires: ${fmtDateTime(b.expiresAt)}` : null,
				]
					.filter(Boolean)
					.join(" · ");
				return (
					<Tip content={tipLines}>
						<div className="space-y-0.5 whitespace-nowrap text-[11px] text-secondary-foreground tabular-nums">
							<div>{fmtRelativeTime(anchorIso, nowMs)}</div>
							<div className="text-[10px] text-muted-foreground">
								{b.completedAt && elapsed
									? `took ${elapsed}`
									: elapsed
										? `elapsed ${elapsed}`
										: "queued"}
							</div>
						</div>
					</Tip>
				);
			},
		},
		{
			key: "actions",
			label: "Action",
			num: true,
			render: (b) =>
				isActiveBatchStatus(b.status) ? (
					<ConfirmActionPopover
						title={`Cancel Wave #${b.waveIndex} batch?`}
						description={`Cancels remote provider batch ${b.shortBatchJobId} on stage "${b.stageId}" (${Math.max(0, b.totalRequests - b.completedRequests)} pending requests).`}
						confirmLabel="Cancel batch"
						pending={cancel.cancellingId === b.batchJobId}
						disabled={cancel.pending || mode === "mocks"}
						disabledReason={
							mode === "mocks"
								? "Mock mode — batch cancellation requires the live API."
								: undefined
						}
						error={cancel.error?.message ?? null}
						onConfirm={async () => {
							const ok = await cancel.cancelBatch(b.batchJobId);
							if (ok) run.reload();
							return ok;
						}}
					>
						<Button size="xs" variant="outline">
							{cancel.cancellingId === b.batchJobId ? (
								<LoaderCircle aria-hidden className="size-3 animate-spin" />
							) : (
								<Ban aria-hidden className="size-3" />
							)}
							Cancel
						</Button>
					</ConfirmActionPopover>
				) : b.canRetry ? (
					<Button
						size="xs"
						variant="outline"
						disabled={batchRetry.pending || mode === "mocks"}
						onClick={() => openBatchRetryDrawer(b)}
					>
						{batchRetry.retryingId === b.batchJobId ? (
							<LoaderCircle aria-hidden className="size-3 animate-spin" />
						) : (
							<RotateCw aria-hidden className="size-3" />
						)}
						Retry…
					</Button>
				) : (
					<span className="text-xs text-muted-foreground">—</span>
				),
		},
	];

	const itemColumns: Column<PipelineItemRow>[] = [
		{
			key: "item",
			label: "Item",
			render: (item) => (
				<div className="min-w-44 max-w-xs">
					<Tip content={item.itemLabel}>
						<div className="truncate text-xs font-medium">{item.itemLabel}</div>
					</Tip>
					{item.itemKey !== item.itemLabel && (
						<Tip content={item.itemKey}>
							<div className="truncate font-mono text-[10px] text-muted-foreground">
								{item.itemKey}
							</div>
						</Tip>
					)}
				</div>
			),
		},
		{
			key: "status",
			label: "Status",
			render: (item) => {
				const badge = resolveRunBadgeTarget(item);
				return (
					<StatusBadge domain={badge.domain} value={badge.value} size="xs" />
				);
			},
		},
		{
			key: "progress",
			label: "Stage progress",
			render: (item) => (
				<div className="min-w-44 max-w-sm">
					<div className="flex flex-wrap items-center gap-1.5">
						<span className="text-xs font-semibold tabular-nums">
							{item.stagesCompleted}/{item.stagesTotal}
						</span>
						{item.currentStageId && (
							<span className="truncate font-mono text-[11px] text-secondary-foreground">
								{item.currentStageId}
							</span>
						)}
						{item.currentStageStatus && item.currentStageStatus !== "done" && (
							<StatusBadge
								domain="pipelineStage"
								value={item.currentStageStatus}
								size="xs"
								soft
							/>
						)}
					</div>
					{item.suspension?.reason &&
						!isRunWaitingOnBatch(item) &&
						!isRunWaitingOnBarrier(item) && (
							<Tip content={item.suspension.reason}>
								<div
									className={cn(
										"mt-0.5 line-clamp-2 text-[11px] leading-snug break-words",
										TONE_TEXT.warning,
									)}
								>
									{item.suspension.reason}
								</div>
							</Tip>
						)}
					{item.error && (
						<Tip content={item.error}>
							<div
								className={cn(
									"mt-0.5 line-clamp-2 font-mono text-[11px] leading-snug break-words",
									TONE_TEXT.error,
								)}
							>
								{item.error}
							</div>
						</Tip>
					)}
				</div>
			),
		},
		{
			key: "headlines",
			label: "Stage headlines",
			render: (item) => {
				const entries = Object.entries(item.stageHeadlines);
				if (entries.length === 0) {
					return <span className="text-xs text-muted-foreground">—</span>;
				}
				const shown = entries.slice(0, 4);
				const extra = entries.length - shown.length;
				return (
					<div className="flex max-w-md flex-wrap gap-1">
						{shown.map(([sid, h]) => (
							<Tip key={sid} content={`${sid} (${h.label}): ${h.value ?? "—"}`}>
								<Badge
									variant="outline"
									className={cn(
										"h-5 max-w-44 truncate px-1.5 font-mono text-[10px] tabular-nums",
										TONE_BADGE_SOFT.neutral,
									)}
								>
									{sid}: {h.value ?? "—"}
								</Badge>
							</Tip>
						))}
						{extra > 0 && (
							<Tip
								content={entries
									.slice(4)
									.map(([sid, h]) => `${sid}: ${h.value ?? "—"}`)
									.join(" · ")}
							>
								<Badge
									variant="outline"
									className={cn(
										"h-5 px-1.5 font-mono text-[10px]",
										TONE_BADGE_SOFT.neutral,
									)}
								>
									+{extra}
								</Badge>
							</Tip>
						)}
					</div>
				);
			},
		},
		{
			key: "cost",
			label: "Cost",
			num: true,
			render: (item) => (
				<span className="text-xs tabular-nums">{fmtUsd(item.costUsd, 4)}</span>
			),
		},
		{
			key: "duration",
			label: "Duration",
			num: true,
			render: (item) => (
				<span className="text-xs text-secondary-foreground tabular-nums">
					{fmtDuration(item.durationMs)}
				</span>
			),
		},
		{
			key: "trace",
			label: "Trace",
			num: true,
			render: (item) => (
				<div className="inline-flex flex-wrap items-center justify-end gap-1.5">
					{item.status === "suspended" &&
						!isRunWaitingOnBatch(item) &&
						!isRunWaitingOnBarrier(item) &&
						(item.suspension?.availableActions ?? []).map((act) => (
							<Button
								key={act}
								size="xs"
								variant="outline"
								disabled={hitl.pending || mode === "mocks"}
								onClick={() => {
									if (act === RETRY_WITH_NOTE_ACTION) {
										const next = new URLSearchParams(searchParams);
										next.set("tab", "hitl");
										next.set("item", item.itemKey);
										setSearchParams(next);
										return;
									}
									void hitl
										.resumeCampaign(data.id, {
											itemKeys: [item.itemKey],
											action: act,
											resumeData: { action: act },
										})
										.then(() => run.reload());
								}}
							>
								{humanizeHitlAction(act)}
							</Button>
						))}
					{statusMeta("run", item.status).tone === "error" && (
						<Button
							size="xs"
							variant="outline"
							disabled={retry.pending || mode === "mocks"}
							onClick={() => openRetryDrawer([item.itemKey])}
						>
							<RotateCw aria-hidden className="size-3" /> Retry
						</Button>
					)}
					<Button size="xs" variant="outline" asChild>
						<Link to={`/runs/${encodeURIComponent(item.runId)}`}>
							{item.shortRunId} <ArrowRight aria-hidden />
						</Link>
					</Button>
				</div>
			),
		},
	];

	return (
		<div className="space-y-[var(--sp-5)]">
			<EntityHeader
				breadcrumb={[
					{ label: "Overview", to: "/" },
					{ label: "Pipelines", to: "/pipelines" },
					{
						label: data.pipelineId,
						to: `/pipelines/${encodeURIComponent(data.pipelineId)}`,
					},
					{ label: data.shortId },
				]}
				title={`${data.pipelineId} · ${data.shortId}`}
				uuid={data.id}
				status={data.status}
				statusDomain="pipelineRun"
				kind={data.kind}
				compactMeta
				meta={[
					{
						label: "Pipeline",
						value: (
							<Link
								to={`/pipelines/${encodeURIComponent(data.pipelineId)}`}
								className="font-mono text-accent underline-offset-3 hover:underline"
							>
								{data.pipelineId}
							</Link>
						),
					},
					{ label: "Mode", value: data.mode, mono: true },
					{ label: "Check fail", value: data.onCheckFail, mono: true },
					...(orchestratorJob
						? [
								{
									label: "Orchestrator",
									value: (
										<StatusBadge
											domain="orchestratorJobPhase"
											value={
												orchestratorHold
													? orchestratorHold.effectivePhase
													: orchestratorJob.phase
											}
											size="xs"
										/>
									),
									tip: `Job ${orchestratorJob.jobId.slice(0, 8)} · phase=${orchestratorJob.phase} · desired=${orchestratorJob.desiredState}${orchestratorJob.crashCount > 0 ? ` · restarts ${orchestratorJob.crashCount}/${orchestratorJob.maxCrashes}` : ""}${orchestratorJob.nextRetryAt ? ` · next retry ${fmtDateTime(orchestratorJob.nextRetryAt)}` : ""}${orchestratorJob.error ? ` · ${orchestratorJob.error}` : ""}`,
								},
							]
						: []),
					{ label: "Started", value: fmtDateTime(data.startedAt) },
				]}
				dataset={datasetCardOf({
					ref: data.datasetRef,
					label: data.datasetLabel,
				})}
				kpis={[
					{
						label: "Items done",
						value: `${data.counts.done}/${data.itemsTotal}`,
						secondary:
							(data.counts.waitingBatch ?? 0) > 0
								? `${data.counts.waitingBatch} waiting on batch`
								: (data.counts.waitingBarrier ?? 0) > 0 &&
										data.counts.running > 0
									? `${data.counts.running} running · ${data.counts.waitingBarrier} at barrier`
									: (data.counts.waitingBarrier ?? 0) > 0
										? `${data.counts.waitingBarrier} waiting at barrier`
										: data.counts.running > 0
											? `${data.counts.running} currently running`
											: "completed items",
					},
					{
						label: "Suspended (HITL)",
						value: data.counts.suspended,
						secondary:
							data.hitlGroups.length > 0
								? `${data.hitlGroups.length} review group(s) awaiting decision`
								: "no items awaiting human review",
					},
					{
						label: "Blocked / Error",
						value: `${data.counts.blocked} / ${data.counts.error}`,
						secondary: "halted by check gate or runtime error",
					},
					{
						label: "Total cost",
						termKey: "cost",
						value: fmtUsd(data.costUsd, 4),
						secondary: (() => {
							const startedMs = Date.parse(data.startedAt);
							const effectiveDurationMs =
								isLiveElapsed && Number.isFinite(startedMs)
									? Math.max(data.durationMs, nowMs - startedMs)
									: data.durationMs;
							return `duration ${fmtDuration(effectiveDurationMs)}`;
						})(),
					},
				]}
				stateBlock={stateBlock}
				live={run}
				primaryAction={
					<>
						{isCampaignControllable &&
							(isCampaignPaused ? (
								<Button
									size="sm"
									disabled={pauseResume.pending || mode === "mocks"}
									onClick={() => {
										void pauseResume.resumeCampaign(data.id).then((res) => {
											if (res) run.reload();
										});
									}}
								>
									{pauseResume.activeAction === "resume" ? (
										<LoaderCircle aria-hidden className="animate-spin" />
									) : (
										<Play aria-hidden />
									)}
									{pauseResume.activeAction === "resume"
										? "Resuming…"
										: "Resume campaign"}
								</Button>
							) : (
								<Button
									size="sm"
									variant="outline"
									disabled={pauseResume.pending || mode === "mocks"}
									onClick={() => {
										void pauseResume.pauseCampaign(data.id).then((res) => {
											if (res) run.reload();
										});
									}}
								>
									{pauseResume.activeAction === "pause" ? (
										<LoaderCircle aria-hidden className="animate-spin" />
									) : (
										<Pause aria-hidden />
									)}
									{pauseResume.activeAction === "pause"
										? "Pausing…"
										: "Pause campaign"}
								</Button>
							))}
						{isCampaignControllable && (
							<ConfirmActionPopover
								title={`Stop campaign ${data.shortId}?`}
								description={`Stops orchestrator jobs and aborts ${data.counts.running + (cancelBatchesOnStop ? (data.counts.waitingBatch ?? 0) : 0)} in-flight item(s). Completed stage checkpoints are preserved for later retry.`}
								confirmLabel="Stop campaign"
								pending={stopPipeline.pending}
								disabled={stopPipeline.pending || mode === "mocks"}
								disabledReason={
									mode === "mocks"
										? "Mock mode — stopping a pipeline campaign requires the live API."
										: undefined
								}
								error={stopPipeline.error?.message ?? null}
								extraContent={
									batchRollup.activeBatches.length > 0 ? (
										<CfgCheck
											id="stop-campaign-cancel-batches"
											checked={cancelBatchesOnStop}
											onChange={setCancelBatchesOnStop}
											label={`Also cancel active provider batch jobs (${batchRollup.activeBatches.length})`}
										/>
									) : undefined
								}
								onConfirm={async () => {
									const res = await stopPipeline.stopCampaign(data.id, {
										cancelActiveBatches:
											batchRollup.activeBatches.length > 0
												? cancelBatchesOnStop
												: true,
									});
									if (res) run.reload();
									return Boolean(res);
								}}
							>
								<Button size="sm" variant="destructive">
									<Square aria-hidden /> Stop campaign
								</Button>
							</ConfirmActionPopover>
						)}
						{canRetryCampaign && (
							<Button
								size="sm"
								disabled={retry.pending || mode === "mocks"}
								onClick={() => openRetryDrawer(null)}
							>
								{retry.pending ? (
									<LoaderCircle aria-hidden className="animate-spin" />
								) : (
									<RotateCw aria-hidden />
								)}
								{retry.pending
									? "Retrying…"
									: `Retry failed (${retryableItems.length || data.counts.error + data.counts.aborted + unstartedItemsCount || data.counts.blocked})`}
							</Button>
						)}
						{statusMeta("pipelineRun", data.status).live !== true &&
							data.status !== "waiting_batch" &&
							data.status !== "suspended" &&
							data.items.length > 0 && (
								<Tip content="Re-evaluate stage and item checks & metrics from persisted outputs ($0, zero LLM calls).">
									<Button
										size="sm"
										variant="outline"
										disabled={evalRecompute.pending || mode === "mocks"}
										onClick={() => {
											void evalRecompute
												.recomputeEvaluation("pipeline_run", data.id)
												.then((res) => {
													if (res) run.reload();
												});
										}}
									>
										{evalRecompute.pending ? (
											<LoaderCircle aria-hidden className="animate-spin" />
										) : (
											<RefreshCw aria-hidden />
										)}
										{evalRecompute.pending ? "Recomputing…" : "Recompute"}
									</Button>
								</Tip>
							)}
						{data.items.length === 1 && data.items[0] && (
							<Button size="sm" variant="outline" asChild>
								<Link to={`/runs/${encodeURIComponent(data.items[0].runId)}`}>
									Open run ({data.items[0].shortRunId}){" "}
									<ArrowRight aria-hidden />
								</Link>
							</Button>
						)}
						<Button size="sm" variant="outline" asChild>
							<Link
								to={`/pipelines/${encodeURIComponent(data.pipelineId)}?tab=definition`}
							>
								<FileCode2 aria-hidden /> View definition
							</Link>
						</Button>
					</>
				}
			/>

			<Tabs
				value={tab}
				onChange={setTab}
				items={[
					{
						id: "hitl",
						label: "Human-in-the-loop",
						count: data.counts.suspended,
						content: (
							<HitlReviewWorkbench
								pipelineRunId={data.id}
								items={data.items}
								hitlGroups={data.hitlGroups}
								highlightedItemKey={highlightedItemKey}
								disabled={hitl.pending || mode === "mocks"}
								error={hitl.error}
								onResumeCampaign={hitl.resumeCampaign}
								onResumeSingleRun={hitl.resumeSingleRun}
								onReload={() => run.reload()}
							/>
						),
					},
					{
						id: "stages",
						label: "Stage metrics & checks",
						count: displayedStages.length,
						content: (
							<div className="space-y-[var(--sp-4)]">
								<Toolbar>
									<FilterChips
										groups={[
											{
												id: "stage",
												label: "Stage",
												single: true,
												items: data.stages.map((st) => ({
													id: st.stageId,
													label: st.stageId,
													count: st.counts.done,
												})),
											},
										]}
										value={{
											stage: selectedStageId ? [selectedStageId] : [],
										}}
										onChange={(next) => {
											setSelectedStageId(next.stage?.[0] ?? null);
											setItemsPage(1);
										}}
									/>
								</Toolbar>
								<div className="space-y-3">
									{displayedStages.map((st) => (
										<StageRollupCard
											key={st.stageId}
											st={st}
											nodeContract={data.graph.nodes.find(
												(n) => n.id === st.stageId,
											)}
											singleRun={
												data.items.length === 1 ? data.items[0] : undefined
											}
										/>
									))}
								</div>
							</div>
						),
					},
					...(showBatchesTab
						? [
								{
									id: "batches" as const,
									label: "Batches",
									count: batches.length,
									content: (
										<div className="space-y-[var(--sp-4)]">
											<Toolbar>
												{observedBatchStatuses.length > 0 && (
													<FilterChips
														groups={[
															{
																id: "batchStatus",
																label: "Status",
																single: true,
																items: observedBatchStatuses.map((st) => ({
																	id: st,
																	label: statusMeta("batchJob", st).label,
																	count: batches.filter((b) => b.status === st)
																		.length,
																})),
															},
														]}
														value={{
															batchStatus: batchStatusFilter
																? [batchStatusFilter]
																: [],
														}}
														onChange={(next) => {
															setBatchStatusFilter(
																next.batchStatus?.[0] ?? null,
															);
															setBatchesPage(1);
														}}
													/>
												)}
												<ToolbarSpacer />
												{batchRecoveryDiag.needsBatchRecovery && (
													<>
														<Button
															size="xs"
															variant="outline"
															disabled={
																recoverBatches.pending || mode === "mocks"
															}
															onClick={() => {
																void recoverBatches
																	.recoverBatches(data.id, {
																		mode: "retry_batch",
																		includeStuckSubmitting: true,
																	})
																	.then((res) => {
																		if (res) run.reload();
																	});
															}}
														>
															{recoverBatches.activeMode === "retry_batch" ? (
																<LoaderCircle
																	aria-hidden
																	className="size-3 animate-spin"
																/>
															) : (
																<Wrench aria-hidden className="size-3" />
															)}
															Recover failed & stuck batches
														</Button>
														<Button
															size="xs"
															variant="outline"
															disabled={
																recoverBatches.pending || mode === "mocks"
															}
															onClick={() => {
																void recoverBatches
																	.recoverBatches(data.id, {
																		mode: "fallback_sync",
																		includeStuckSubmitting: true,
																	})
																	.then((res) => {
																		if (res) run.reload();
																	});
															}}
														>
															{recoverBatches.activeMode === "fallback_sync" ? (
																<LoaderCircle
																	aria-hidden
																	className="size-3 animate-spin"
																/>
															) : (
																<RotateCw aria-hidden className="size-3" />
															)}
															Fallback failed to sync
														</Button>
													</>
												)}
												<Button
													size="xs"
													variant="outline"
													disabled={sync.pending || mode === "mocks"}
													onClick={() => {
														void sync
															.syncBatches({
																pipelineRunId: data.id,
																resumeWaitingPipelines: true,
															})
															.then(() => run.reload());
													}}
												>
													{sync.pending ? (
														<LoaderCircle
															aria-hidden
															className="size-3 animate-spin"
														/>
													) : (
														<RefreshCw aria-hidden className="size-3" />
													)}
													Poll & Sync Now
												</Button>
											</Toolbar>

											{(sync.error || cancel.error || recoverBatches.error) && (
												<ToneAlert tone="error" title="Batch action error">
													{
														(sync.error ?? cancel.error ?? recoverBatches.error)
															?.message
													}
												</ToneAlert>
											)}

											{filteredBatches.length === 0 ? (
												<StateBlock
													kind="empty"
													title="No provider batch jobs recorded yet"
													hint="Batch jobs appear here as waves of eligible pipeline stage requests are submitted to asynchronous batch transports."
												/>
											) : (
												<Section
													title={`Provider batch jobs (${filteredBatches.length})`}
													subtitle="wave submissions, transport routing, request progress, media payload telemetry, and remote cost"
												>
													<div className="space-y-[var(--sp-3)]">
														<DataTable
															columns={batchColumns}
															rows={pagedBatches}
															rowKey={(b) => b.batchJobId}
															total={batches.length}
														/>
														<Pagination
															page={batchesPage}
															perPage={
																batchesPageSize === "all"
																	? Math.max(1, filteredBatches.length)
																	: batchesPageSize
															}
															pageSize={batchesPageSize}
															pageSizeOptions={[10, 20, 50, 100, "all"]}
															onPageSizeChange={setBatchesPageSize}
															total={filteredBatches.length}
															onPage={setBatchesPage}
														/>
													</div>
												</Section>
											)}
										</div>
									),
								},
							]
						: []),
					{
						id: "items",
						label: "Items",
						count: filteredItems.length,
						content: (
							<div className="space-y-[var(--sp-4)]">
								<Toolbar>
									<FilterChips
										groups={[
											{
												id: "status",
												label: "Status",
												single: true,
												items: observedItemStatuses.map((st) => ({
													id: st,
													label: st,
													count: data.items.filter(
														(i) => resolveRunBadgeTarget(i).value === st,
													).length,
												})),
											},
										]}
										value={{ status: statusFilter ? [statusFilter] : [] }}
										onChange={(next) => {
											setStatusFilter(next.status?.[0] ?? null);
											setItemsPage(1);
										}}
									/>
									<ToolbarSpacer />
									<SearchInput
										value={searchQuery}
										onChange={(v) => {
											setSearchQuery(v);
											setItemsPage(1);
										}}
										placeholder="Filter item key, name, or run id…"
									/>
								</Toolbar>

								<DataTable
									columns={itemColumns}
									rows={pagedItems}
									rowKey={(item) => item.runId}
									total={data.items.length}
								/>

								<Pagination
									page={itemsPage}
									perPage={
										itemsPageSize === "all"
											? Math.max(1, filteredItems.length)
											: itemsPageSize
									}
									pageSize={itemsPageSize}
									onPageSizeChange={setItemsPageSize}
									total={filteredItems.length}
									onPage={setItemsPage}
								/>
							</div>
						),
					},
				]}
			/>

			<Drawer
				open={retryDrawerOpen}
				onOpenChange={setRetryDrawerOpen}
				title="Retry pipeline items in place"
				description="Replays failed or blocked stages from durable checkpoints without re-paying completed upstream or parallel sibling stages."
				className="sm:max-w-lg"
				footer={
					<div className="flex items-center justify-end gap-2">
						<Button
							size="sm"
							variant="outline"
							disabled={retry.pending}
							onClick={() => setRetryDrawerOpen(false)}
						>
							Cancel
						</Button>
						<Button
							size="sm"
							disabled={
								retry.pending ||
								mode === "mocks" ||
								(requiresForceDanger && !forceDangerAck)
							}
							onClick={() => void submitRetry()}
						>
							{retry.pending ? (
								<LoaderCircle aria-hidden className="size-3.5 animate-spin" />
							) : (
								<RotateCw aria-hidden className="size-3.5" />
							)}
							{retry.pending
								? "Retrying…"
								: requiresForceDanger
									? "Retry with --force-danger"
									: "Retry in place"}
						</Button>
					</div>
				}
			>
				<div className="space-y-4 p-4.5">
					<CfgRow
						label="Target items"
						hint="Completed stages stay cached at $0; only failed/evicted stages and their downstream dependents execute."
					>
						<div className="rounded-md border border-border bg-secondary/30 px-3 py-2 text-xs">
							{retryTargetKeys && retryTargetKeys.length > 0 ? (
								<span className="font-mono font-medium">
									{retryTargetKeys.join(", ")}
								</span>
							) : (
								<span>
									All failed / aborted items ({retryableItems.length})
								</span>
							)}
						</div>
					</CfgRow>

					<CfgRow
						label="Replay stage"
						hint="Default retries each item from its failed/blocked checkpoint(s). Selecting a stage evicts that stage and all downstream stages."
					>
						<CfgSelect
							value={retryStageId}
							onChange={setRetryStageId}
							ariaLabel="Replay stage"
							options={[
								{
									value: "__failed__",
									label: "Failed / blocked checkpoints only (default)",
								},
								...data.stages.map((st) => ({
									value: st.stageId,
									label:
										st.label !== st.stageId
											? `${st.stageId} (${st.label})`
											: st.stageId,
								})),
							]}
						/>
					</CfgRow>

					<CfgRow
						label="Model override"
						hint="Optional --model override applied only to retried/evicted stages."
					>
						<CfgInput
							value={retryModelOverride}
							onChange={(e) => setRetryModelOverride(e.target.value)}
							placeholder="(stage defaults)"
							aria-label="Retry model override"
						/>
					</CfgRow>

					{requiresForceDanger && (
						<ToneAlert
							tone="warning"
							title="Pipeline or child probe code changed (--force-danger required)"
						>
							<div className="space-y-2.5 text-xs">
								<p>
									The live pipeline definition hash differs from the hash
									recorded when this campaign started. Replaying across a code
									change is safe only when upstream checkpoint output schemas
									remain compatible.
								</p>
								<div className="rounded border border-border/70 bg-background/60 px-2.5 py-1.5 font-mono text-[11px]">
									<div>stored: {data.pipelineHash.slice(0, 16)}</div>
									{data.livePipelineHash && (
										<div>live: {data.livePipelineHash.slice(0, 16)}</div>
									)}
								</div>
								<CfgCheck
									id="pipeline-retry-force-danger"
									checked={forceDangerAck}
									onChange={setForceDangerAck}
									label="I confirm upstream checkpoint schemas are compatible (--force-danger)"
								/>
							</div>
						</ToneAlert>
					)}

					{retry.error && !retry.isHashMismatchError && (
						<ToneAlert tone="error" title="Pipeline retry failed">
							{retry.error.message}
						</ToneAlert>
					)}
				</div>
			</Drawer>

			<Drawer
				open={batchRetryTarget !== null}
				onOpenChange={(open) => {
					if (!open) setBatchRetryTarget(null);
				}}
				title="Retry provider batch"
				description="Resubmits saved requests of this parked batch job to another batch provider (keeping 100% batch mode), or optionally falls back this wave to the real-time sync queue."
				className="sm:max-w-lg"
				footer={
					<div className="flex flex-wrap items-center justify-between gap-2">
						<Button
							size="sm"
							variant="outline"
							disabled={batchRetry.pending || mode === "mocks"}
							onClick={() => void submitBatchRetry(true)}
						>
							Fallback wave to sync
						</Button>
						<div className="flex items-center gap-2">
							<Button
								size="sm"
								variant="outline"
								disabled={batchRetry.pending}
								onClick={() => setBatchRetryTarget(null)}
							>
								Cancel
							</Button>
							<Button
								size="sm"
								disabled={batchRetry.pending || mode === "mocks"}
								onClick={() => void submitBatchRetry(false)}
							>
								{batchRetry.pending ? (
									<LoaderCircle aria-hidden className="size-3.5 animate-spin" />
								) : (
									<RotateCw aria-hidden className="size-3.5" />
								)}
								{batchRetry.pending
									? "Submitting batch…"
									: batchRetryProviderPin.trim()
										? `Retry on ${batchRetryProviderPin.trim()}`
										: "Retry batch (auto)"}
							</Button>
						</div>
					</div>
				}
			>
				{batchRetryTarget && (
					<div className="space-y-4 p-4.5">
						<CfgRow label="Parked batch">
							<div className="space-y-1.5 rounded-md border border-border bg-secondary/30 px-3 py-2 text-xs">
								<div className="flex flex-wrap items-center gap-1.5">
									<Badge
										variant="outline"
										className={cn(
											"h-4 px-1.5 font-mono text-[10px]",
											TONE_BADGE_SOFT.info,
										)}
									>
										Wave #{batchRetryTarget.waveIndex}
									</Badge>
									<span className="font-mono font-semibold">
										{batchRetryTarget.stageId}
									</span>
									<span className="font-mono text-[11px] text-muted-foreground">
										({batchRetryTarget.totalRequests} requests ·{" "}
										{batchRetryTarget.shortBatchJobId})
									</span>
								</div>
								<div className="font-mono text-[11px] text-secondary-foreground">
									{batchRetryTarget.modelRequested}
									{batchRetryTarget.providerPin
										? ` · failed pin:${batchRetryTarget.providerPin}`
										: ""}
								</div>
								{batchRetryTarget.error && (
									<div
										className={cn(
											"pt-0.5 text-xs break-words",
											TONE_TEXT.error,
										)}
									>
										{batchRetryTarget.error}
									</div>
								)}
							</div>
						</CfgRow>

						<CfgRow
							label="Target batch provider"
							hint="Select a healthy batch provider from aqven.config.ts or enter any provider slug (leave empty for unpinned auto-routing)."
						>
							<div className="space-y-2">
								{(batchRetryTarget.candidateProviders ?? []).length > 0 && (
									<div className="flex flex-wrap items-center gap-1.5">
										{(batchRetryTarget.candidateProviders ?? []).map((cand) => {
											const active = batchRetryProviderPin.trim() === cand;
											const isFailedPin =
												(batchRetryTarget.providerPin ?? "").toLowerCase() ===
												cand.toLowerCase();
											return (
												<button
													key={cand}
													type="button"
													onClick={() => setBatchRetryProviderPin(cand)}
													className={cn(
														"inline-flex cursor-pointer items-center gap-1 rounded border px-2 py-1 font-mono text-[11px] transition-colors",
														active
															? "border-accent bg-accent/15 text-foreground"
															: "border-border bg-secondary/40 text-secondary-foreground hover:text-foreground",
													)}
												>
													<span>{cand}</span>
													{isFailedPin && (
														<span className="text-[10px] text-muted-foreground">
															(failed)
														</span>
													)}
												</button>
											);
										})}
										<button
											type="button"
											onClick={() => setBatchRetryProviderPin("")}
											className={cn(
												"inline-flex cursor-pointer items-center rounded border px-2 py-1 font-mono text-[11px] transition-colors",
												batchRetryProviderPin.trim() === ""
													? "border-accent bg-accent/15 text-foreground"
													: "border-border bg-secondary/40 text-secondary-foreground hover:text-foreground",
											)}
										>
											auto (unpinned)
										</button>
									</div>
								)}
								<Input
									value={batchRetryProviderPin}
									onChange={(e) => setBatchRetryProviderPin(e.target.value)}
									placeholder="Provider slug (e.g. morph/fp8, sail-research/fp4, openai)"
									className="font-mono text-xs"
								/>
							</div>
						</CfgRow>

						{batchRetry.error && (
							<ToneAlert tone="error" title="Batch retry failed">
								{batchRetry.error.message}
							</ToneAlert>
						)}
					</div>
				)}
			</Drawer>
		</div>
	);
}
