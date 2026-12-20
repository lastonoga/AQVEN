import {
	Card,
	type Column,
	ConfirmActionPopover,
	CopyButton,
	DataTable,
	Drawer,
	FilterChips,
	JsonViewer,
	KpiStrip,
	LiveIndicator,
	Meter,
	type PageSizeOption,
	Pagination,
	PanelHeading,
	SearchInput,
	Section,
	Segmented,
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
	UuidCopy,
	resolveQueryPerPage,
	slicePage,
} from "@/components/core";
import type { RichKpiDescriptor } from "@/components/core/kpi";
import { ScreenSkeleton } from "@/components/layout/app-shell";
import {
	compactExternalBatchId,
	computeBatchProgress,
	formatBatchElapsed,
	formatBytesCompact,
} from "@/components/layout/batch-notifications-dropdown";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ScreenError } from "@/features/shared/screen";
import {
	activeAlertsOf,
	refreshAll,
	resolveAlertActionDescriptor,
	resolveAlertTargetHref,
	useApiMode,
	useBatches,
	useCancelBatch,
	useControllerJobDesiredState,
	useControllerJobs,
	useControllerLifecycle,
	useControllerLogs,
	useControllerReconcile,
	useControllerStatus,
	useExecuteControllerAlertAction,
	useRecoverPipelineBatches,
	useRetryBatch,
	useRetryControllerJob,
	useRunAction,
	useRunControl,
	useSyncBatches,
} from "@/lib/api";
import {
	fmtDateTime,
	fmtDuration,
	fmtNumber,
	fmtRelativeTime,
	fmtUsd,
} from "@/lib/format";
import {
	controllerAlertCodeMeta,
	controllerAlertSeverityTone,
	controllerHealthMeta,
	controllerHealthTone,
	isActiveBatchStatus,
	isNonTerminalOrchestratorJobPhase,
	isRetryableOrchestratorJobPhase,
	statusMeta,
} from "@/lib/tones";
import { cn } from "@/lib/utils";
import {
	BATCH_JOB_STATUSES,
	CONTROLLER_LOG_COMPONENTS,
	CONTROLLER_LOG_LEVELS,
	type ControllerLogComponent,
	type ControllerLogLevel,
	ORCHESTRATOR_DESIRED_STATES,
	ORCHESTRATOR_JOB_PHASES,
	isOneOf,
} from "@aqven/db/enums";
import type {
	BatchJobSummary,
	ControllerAlertItem,
	ControllerLogEntry,
	ControllerReconcileCheckResult,
	LlmRouteLiveStats,
	OrchestratorJobSummary,
	RunControlStatus,
	Tone,
} from "@aqven/shared";
import {
	Activity,
	ArrowRight,
	Ban,
	Download,
	EyeOff,
	Layers,
	LoaderCircle,
	Pause,
	Play,
	Power,
	RefreshCw,
	RotateCw,
	ShieldAlert,
	Square,
	Wrench,
} from "lucide-react";
import { useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";

const WORKER_PROGRESS_STALE_WARN_MS = 10 * 60_000;
const BATCH_POLL_STALE_WARN_MS = 5 * 60_000;
const BATCH_SUBMITTING_STUCK_MS = 3 * 60_000;

function fmtLogClock(iso: string): string {
	const t = Date.parse(iso);
	if (!Number.isFinite(t)) return iso;
	const d = new Date(t);
	const hh = String(d.getHours()).padStart(2, "0");
	const mm = String(d.getMinutes()).padStart(2, "0");
	const ss = String(d.getSeconds()).padStart(2, "0");
	const ms = String(d.getMilliseconds()).padStart(3, "0");
	return `${hh}:${mm}:${ss}.${ms}`;
}

function fmtUptime(ms: number | undefined): string {
	if (ms == null || !Number.isFinite(ms)) return "—";
	if (ms < 60_000) return fmtDuration(ms);
	const mins = Math.floor(ms / 60_000);
	const secs = Math.floor((ms % 60_000) / 1_000);
	if (mins < 60) return `${mins}m ${secs}s`;
	const hrs = Math.floor(mins / 60);
	return `${hrs}h ${mins % 60}m`;
}

function downloadLogsJson(entries: ControllerLogEntry[]): void {
	const json = JSON.stringify(entries, null, 2);
	const blob = new Blob([json], { type: "application/json" });
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = `aqven-controller-logs-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.json`;
	document.body.appendChild(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Identifies worker pod stdout/stderr stdio lines so operators can hide noisy
 * subprocess console lines while preserving control-plane `worker:completed`
 * and reconciler/batch/error lifecycle events.
 */
export function isWorkerStdioLogEntry(
	entry: Pick<ControllerLogEntry, "component" | "action" | "details">,
): boolean {
	if (entry.component !== "worker") return false;
	const action = entry.action.toLowerCase();
	if (
		action === "stdout" ||
		action === "stderr" ||
		action === "worker:stdout" ||
		action === "worker:stderr"
	) {
		return true;
	}
	const stream = entry.details?.stream;
	return stream === "stdout" || stream === "stderr";
}

export function filterControllerLogEntries(
	entries: readonly ControllerLogEntry[],
	options: { hideWorkerStdio: boolean },
): ControllerLogEntry[] {
	if (!options.hideWorkerStdio) return [...entries];
	return entries.filter((entry) => !isWorkerStdioLogEntry(entry));
}

export function resolveDiagnosticCheckPresentation(
	lastCheck: ControllerReconcileCheckResult,
	fallbackAlerts: readonly ControllerAlertItem[] = [],
): { tone: Tone; title: string } {
	const checkAlerts = activeAlertsOf(lastCheck.alerts ?? fallbackAlerts);
	const healthTone = lastCheck.healthState
		? controllerHealthTone(lastCheck.healthState)
		: "success";
	const hasCritical =
		lastCheck.ok === false ||
		healthTone === "error" ||
		checkAlerts.some(
			(a) => controllerAlertSeverityTone(a.severity) === "error",
		);
	if (hasCritical) {
		return {
			tone: "error",
			title: `Diagnostic check detected critical incident(s) (epoch #${lastCheck.epoch}, pid ${lastCheck.pid})`,
		};
	}
	const hasWarning =
		healthTone === "warning" ||
		lastCheck.orphanedRunsCount > 0 ||
		checkAlerts.some(
			(a) => controllerAlertSeverityTone(a.severity) === "warning",
		);
	if (hasWarning) {
		return {
			tone: "warning",
			title: `Diagnostic check reported warnings (epoch #${lastCheck.epoch}, pid ${lastCheck.pid})`,
		};
	}
	return {
		tone: "success",
		title: `Diagnostic check healthy (epoch #${lastCheck.epoch}, pid ${lastCheck.pid})`,
	};
}

export function isBatchSubmittingStuck(
	batch: Pick<
		BatchJobSummary,
		"status" | "externalBatchId" | "createdAt" | "submittedAt"
	>,
	nowMs: number = Date.now(),
): boolean {
	if (batch.status !== "submitting") return false;
	const anchor = Date.parse(batch.submittedAt ?? batch.createdAt);
	if (!Number.isFinite(anchor)) return batch.externalBatchId === null;
	return nowMs - anchor >= BATCH_SUBMITTING_STUCK_MS;
}

export function isBatchPollStale(
	batch: Pick<
		BatchJobSummary,
		"status" | "lastPolledAt" | "submittedAt" | "createdAt"
	>,
	nowMs: number = Date.now(),
): boolean {
	if (
		batch.status !== "validating" &&
		batch.status !== "in_progress" &&
		batch.status !== "finalizing"
	) {
		return false;
	}
	const anchor = Date.parse(
		batch.lastPolledAt ?? batch.submittedAt ?? batch.createdAt,
	);
	if (!Number.isFinite(anchor)) return false;
	return nowMs - anchor >= BATCH_POLL_STALE_WARN_MS;
}

export function ControllerLogRepeatBadge({
	repeatCount,
	lastSeenAt,
}: {
	repeatCount?: number;
	lastSeenAt?: string | null;
}) {
	const count = repeatCount ?? 1;
	if (count <= 1) return null;
	const tipText = lastSeenAt
		? `Coalesced ${fmtNumber(count)} duplicate occurrences · Last seen ${fmtDateTime(lastSeenAt)} (${fmtRelativeTime(lastSeenAt)})`
		: `Coalesced ${fmtNumber(count)} duplicate occurrences`;
	return (
		<Tip content={tipText}>
			{/* biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor for repeat count metadata */}
			<span tabIndex={0} className="inline-flex cursor-help">
				<Badge
					variant="outline"
					data-repeat-badge="true"
					className={cn(
						"h-4 px-1.5 font-mono text-[10px] font-semibold tabular-nums",
						TONE_BADGE_SOFT.warning,
					)}
				>
					×{fmtNumber(count)}
				</Badge>
			</span>
		</Tip>
	);
}

export function SystemActiveIncidentsPanel({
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

	const criticalCount = alerts.filter(
		(a) => controllerAlertSeverityTone(a.severity) === "error",
	).length;
	const warningCount = alerts.filter(
		(a) => controllerAlertSeverityTone(a.severity) === "warning",
	).length;

	return (
		<Card
			className={cn(
				"gap-3 p-4",
				criticalCount > 0 ? TONE_SURFACE.error : TONE_SURFACE.warning,
			)}
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex flex-wrap items-center gap-2">
					<ShieldAlert
						aria-hidden
						className={cn(
							"size-4 shrink-0",
							criticalCount > 0 ? TONE_TEXT.error : TONE_TEXT.warning,
						)}
					/>
					<span className="text-sm font-semibold">
						Active Incidents & Watchdog ({alerts.length})
					</span>
					{criticalCount > 0 && (
						<Badge
							variant="outline"
							className={cn(
								"h-5 px-1.5 font-mono text-[10px] tabular-nums",
								TONE_BADGE_SOFT.error,
							)}
						>
							{criticalCount} critical
						</Badge>
					)}
					{warningCount > 0 && (
						<Badge
							variant="outline"
							className={cn(
								"h-5 px-1.5 font-mono text-[10px] tabular-nums",
								TONE_BADGE_SOFT.warning,
							)}
						>
							{warningCount} warning
						</Badge>
					)}
				</div>
				<span className="text-xs text-secondary-foreground">
					Level-triggered controller invariants · self-resolves when healthy
				</span>
			</div>

			{errorMessage && (
				<ToneAlert tone="error" title="Incident recovery action failed">
					{errorMessage}
				</ToneAlert>
			)}

			<div className="space-y-2">
				{alerts.map((alert) => {
					const sevTone = controllerAlertSeverityTone(alert.severity);
					const codeMeta = controllerAlertCodeMeta(alert.code);
					const target = resolveAlertTargetHref(alert);
					const actionDesc = resolveAlertActionDescriptor(alert);
					const isActing = actingIncidentKey === alert.incidentKey;

					return (
						<div
							key={alert.incidentKey}
							className="flex flex-wrap items-start justify-between gap-3 rounded-md border border-border bg-card/90 px-3 py-2.5 text-xs"
						>
							<div className="min-w-0 flex-1 basis-72 space-y-1">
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
									<span className="font-mono text-[10px] text-muted-foreground tabular-nums">
										detected {fmtRelativeTime(alert.detectedAt)}
									</span>
								</div>

								<div className="font-medium break-words text-foreground">
									{alert.summary}
								</div>

								{(alert.autoHealingAction || alert.suggestedAction) && (
									<div className="flex flex-wrap gap-x-4 gap-y-0.5 text-[11px] text-secondary-foreground">
										{alert.autoHealingAction && (
											<span>
												<strong className="font-medium text-foreground">
													Auto-healing:
												</strong>{" "}
												{alert.autoHealingAction}
											</span>
										)}
										{alert.suggestedAction && (
											<span>
												<strong className="font-medium text-foreground">
													Suggested:
												</strong>{" "}
												{alert.suggestedAction}
											</span>
										)}
									</div>
								)}
							</div>

							<div className="flex shrink-0 flex-wrap items-center gap-1.5">
								{actionDesc && (
									<Button
										size="xs"
										variant={sevTone === "error" ? "destructive" : "outline"}
										disabled={disabled || isActing}
										onClick={() => onExecuteAction(alert)}
									>
										{isActing ? (
											<LoaderCircle
												aria-hidden
												className="size-3 animate-spin"
											/>
										) : (
											<Wrench aria-hidden className="size-3" />
										)}
										{actionDesc.label}
									</Button>
								)}
								<Button size="xs" variant="outline" asChild>
									<Link to={target.to}>
										{target.label}
										<ArrowRight aria-hidden className="size-3" />
									</Link>
								</Button>
							</div>
						</div>
					);
				})}
			</div>
		</Card>
	);
}

const VALID_TABS = ["logs", "batches", "jobs", "broker", "raw"] as const;
type SystemTab = (typeof VALID_TABS)[number];

export default function SystemScreen() {
	const [params, setParams] = useSearchParams();
	const rawTab = params.get("tab") ?? "logs";
	const tab: SystemTab = (VALID_TABS as readonly string[]).includes(rawTab)
		? (rawTab as SystemTab)
		: "logs";

	const [selectedLevels, setSelectedLevels] = useState<string[]>([]);
	const [selectedComponents, setSelectedComponents] = useState<string[]>([]);
	const [selectedEpoch, setSelectedEpoch] = useState<string>("all");
	const [logSearch, setLogSearch] = useState("");
	const [jobFilterId, setJobFilterId] = useState<string>("");
	const [hideWorkerStdio, setHideWorkerStdio] = useState<boolean>(false);
	const [logPage, setLogPage] = useState(1);
	const [logPageSize, setLogPageSize] = useState<PageSizeOption>(100);
	const logPerPage = resolveQueryPerPage(logPageSize);
	const [inspectedEvent, setInspectedEvent] =
		useState<ControllerLogEntry | null>(null);

	const [jobScope, setJobScope] = useState<"all" | "active">("all");
	const [selectedJobPhases, setSelectedJobPhases] = useState<string[]>([]);
	const [jobSearch, setJobSearch] = useState("");
	const [jobPage, setJobPage] = useState(1);
	const [jobPageSize, setJobPageSize] = useState<PageSizeOption>(50);

	const [batchScope, setBatchScope] = useState<"all" | "active" | "attention">(
		"all",
	);
	const [selectedBatchStatuses, setSelectedBatchStatuses] = useState<string[]>(
		[],
	);
	const [batchSearch, setBatchSearch] = useState("");
	const [batchPage, setBatchPage] = useState(1);
	const [batchPageSize, setBatchPageSize] = useState<PageSizeOption>(20);

	const controllerStatus = useControllerStatus();
	const controllerJobs = useControllerJobs();
	const runControl = useRunControl();
	const workspaceBatches = useBatches();

	const parsedEpoch =
		selectedEpoch !== "all" && Number.isInteger(Number(selectedEpoch))
			? Number(selectedEpoch)
			: undefined;

	const validLevelFilter = useMemo(
		() =>
			selectedLevels.filter((l): l is ControllerLogLevel =>
				isOneOf(CONTROLLER_LOG_LEVELS, l),
			),
		[selectedLevels],
	);
	const validCompFilter = useMemo(
		() =>
			selectedComponents.filter((c): c is ControllerLogComponent =>
				isOneOf(CONTROLLER_LOG_COMPONENTS, c),
			),
		[selectedComponents],
	);

	const controllerLogs = useControllerLogs({
		level: validLevelFilter.length > 0 ? validLevelFilter : undefined,
		component: validCompFilter.length > 0 ? validCompFilter : undefined,
		epoch: parsedEpoch,
		jobId: jobFilterId || undefined,
		q: logSearch.trim() || undefined,
		limit: logPerPage,
		offset: (logPage - 1) * logPerPage,
		includeFileTail: tab === "raw",
	});

	const reconciler = useControllerReconcile();
	const batchSync = useSyncBatches();
	const cancelBatch = useCancelBatch();
	const retryBatch = useRetryBatch();
	const recoverBatches = useRecoverPipelineBatches();
	const controllerLifecycle = useControllerLifecycle();
	const jobControl = useControllerJobDesiredState();
	const jobRetry = useRetryControllerJob();
	const alertExecutor = useExecuteControllerAlertAction();
	const runAction = useRunAction();
	const mode = useApiMode();

	const statusData = controllerStatus.data;
	const jobsList = controllerJobs.data ?? [];
	const logsData = controllerLogs.data;
	const runCtrlList = runControl.data ?? [];
	const allBatchesList = workspaceBatches.data ?? [];
	const activeBatchesList = useMemo(
		() => allBatchesList.filter((b) => isActiveBatchStatus(b.status)),
		[allBatchesList],
	);

	const activeAlerts = useMemo(
		() => activeAlertsOf(statusData?.alerts, reconciler.lastCheck?.alerts),
		[statusData?.alerts, reconciler.lastCheck?.alerts],
	);

	const llmRoutes: LlmRouteLiveStats[] = statusData?.ok
		? (statusData.llmRoutes ?? [])
		: [];

	const kpis = useMemo<RichKpiDescriptor[]>(() => {
		const isOnline = Boolean(statusData?.ok);
		const healthMeta = statusData?.healthState
			? controllerHealthMeta(statusData.healthState)
			: null;
		const crashBackoffJobs = jobsList.filter(
			(j) => j.phase === "crash_loop_backoff" || j.phase === "network_wait",
		).length;
		const waitingBatchJobs = jobsList.filter(
			(j) => j.phase === "waiting_batch",
		).length;
		const liveJobsCount = jobsList.filter(
			(j) => statusMeta("orchestratorJobPhase", j.phase).live === true,
		).length;

		let totalInFlight = 0;
		let totalCapacity = 0;
		let totalQueued = 0;
		let throttledRoutes = 0;
		for (const r of llmRoutes) {
			totalInFlight += r.inFlight;
			totalCapacity += r.capacity;
			totalQueued += r.queued;
			if (statusMeta("llmRouteState", r.state).tone !== "success") {
				throttledRoutes += 1;
			}
		}

		const orphanCount = runCtrlList.filter((r) => r.orphan).length;
		const uiOwnedCount = runCtrlList.filter((r) => r.ownership === "ui").length;
		const failedBatchesCount = allBatchesList.filter(
			(b) => b.canRetry === true,
		).length;

		const controlPlaneHeadline = isOnline
			? `${healthMeta ? healthMeta.label : "Online"} · epoch #${statusData?.ok ? statusData.epoch : 1}`
			: healthMeta && healthMeta.tone !== "neutral"
				? `${healthMeta.label} · daemon stopped`
				: "Idle (on-demand)";

		return [
			{
				label: "Control plane",
				value: controlPlaneHeadline,
				text: true,
				secondary: statusData?.ok
					? `pid ${statusData.pid} · code gen v${statusData.codeGeneration} · up ${fmtUptime(statusData.uptimeMs)}`
					: statusData && !statusData.ok && statusData.lastKnownEpoch != null
						? `last epoch #${statusData.lastKnownEpoch} · wakes automatically on job/check`
						: "spawns automatically on first run, check, or batch sync",
			},
			{
				label: "Worker pods & jobs",
				value: statusData?.ok
					? `${statusData.activeWorkers} pods / ${liveJobsCount} active`
					: `0 pods / ${liveJobsCount} active`,
				text: true,
				secondary: `${fmtNumber(jobsList.length)} total jobs · ${waitingBatchJobs} waiting batch · ${crashBackoffJobs} hold/backoff`,
			},
			{
				label: "Central LLM broker",
				value:
					llmRoutes.length > 0
						? `${totalInFlight}/${totalCapacity} slots`
						: "0 active routes",
				text: true,
				secondary:
					llmRoutes.length > 0
						? `${llmRoutes.length} route(s) · ${totalQueued} queued · ${throttledRoutes} throttled`
						: "routes register dynamically on first LLM request",
			},
			{
				label: "Active runs & batches",
				value: `${runCtrlList.length} runs · ${activeBatchesList.length} batches`,
				text: true,
				secondary:
					failedBatchesCount > 0
						? `${failedBatchesCount} unrecovered failed batch(es) · ${orphanCount} unowned`
						: `${uiOwnedCount} controller-owned · ${orphanCount} unowned`,
			},
		];
	}, [
		statusData,
		jobsList,
		llmRoutes,
		runCtrlList,
		activeBatchesList,
		allBatchesList,
	]);

	// Build filter groups dynamically from @aqven/db/enums + preserve any unknown runtime keys
	const logFilterGroups = useMemo(() => {
		const countsByLevel = logsData?.countsByLevel ?? {};
		const levelKeys = [
			...CONTROLLER_LOG_LEVELS,
			...Object.keys(countsByLevel).filter(
				(k) => !isOneOf(CONTROLLER_LOG_LEVELS, k),
			),
		];
		const countsByComp = logsData?.countsByComponent ?? {};
		const compKeys = [
			...CONTROLLER_LOG_COMPONENTS,
			...Object.keys(countsByComp).filter(
				(k) => !isOneOf(CONTROLLER_LOG_COMPONENTS, k),
			),
		];
		return [
			{
				id: "level",
				label: "Level",
				items: levelKeys.map((lvl) => ({
					id: lvl,
					label: statusMeta("controllerLogLevel", lvl).label,
					count: countsByLevel[lvl] ?? 0,
				})),
			},
			{
				id: "component",
				label: "Component",
				items: compKeys.map((comp) => ({
					id: comp,
					label: statusMeta("controllerLogComponent", comp).label,
					count: countsByComp[comp] ?? 0,
				})),
			},
		];
	}, [logsData]);

	const jobPhaseCounts = useMemo(() => {
		const counts: Record<string, number> = {};
		for (const ph of ORCHESTRATOR_JOB_PHASES) counts[ph] = 0;
		for (const j of jobsList) {
			counts[j.phase] = (counts[j.phase] ?? 0) + 1;
		}
		return counts;
	}, [jobsList]);

	const jobPhaseFilterGroups = useMemo(() => {
		const keys = [
			...ORCHESTRATOR_JOB_PHASES,
			...Object.keys(jobPhaseCounts).filter(
				(k) => !isOneOf(ORCHESTRATOR_JOB_PHASES, k),
			),
		].filter(
			(k) => (jobPhaseCounts[k] ?? 0) > 0 || selectedJobPhases.includes(k),
		);
		if (keys.length === 0) return [];
		return [
			{
				id: "phase",
				label: "Phase",
				items: keys.map((ph) => ({
					id: ph,
					label: statusMeta("orchestratorJobPhase", ph).label,
					count: jobPhaseCounts[ph] ?? 0,
				})),
			},
		];
	}, [jobPhaseCounts, selectedJobPhases]);

	const filteredJobs = useMemo(() => {
		let out = jobsList;
		if (jobScope === "active") {
			out = out.filter((j) => isNonTerminalOrchestratorJobPhase(j.phase));
		}
		if (selectedJobPhases.length > 0) {
			out = out.filter((j) => selectedJobPhases.includes(j.phase));
		}
		if (jobSearch.trim()) {
			const q = jobSearch.trim().toLowerCase();
			out = out.filter(
				(j) =>
					j.jobId.toLowerCase().includes(q) ||
					j.targetId.toLowerCase().includes(q) ||
					(j.runId?.toLowerCase().includes(q) ?? false) ||
					(j.pipelineRunId?.toLowerCase().includes(q) ?? false) ||
					(j.itemKey?.toLowerCase().includes(q) ?? false) ||
					(j.error?.toLowerCase().includes(q) ?? false),
			);
		}
		return out;
	}, [jobsList, jobScope, selectedJobPhases, jobSearch]);

	const pagedJobs = useMemo(
		() => slicePage(filteredJobs, jobPage, jobPageSize),
		[filteredJobs, jobPage, jobPageSize],
	);

	const batchStatusCounts = useMemo(() => {
		const counts: Record<string, number> = {};
		for (const st of BATCH_JOB_STATUSES) counts[st] = 0;
		for (const b of allBatchesList) {
			counts[b.status] = (counts[b.status] ?? 0) + 1;
		}
		return counts;
	}, [allBatchesList]);

	const batchStatusFilterGroups = useMemo(() => {
		const keys = [
			...BATCH_JOB_STATUSES,
			...Object.keys(batchStatusCounts).filter(
				(k) => !isOneOf(BATCH_JOB_STATUSES, k),
			),
		];
		return [
			{
				id: "batchStatus",
				label: "Status",
				items: keys.map((st) => ({
					id: st,
					label: statusMeta("batchJob", st).label,
					count: batchStatusCounts[st] ?? 0,
				})),
			},
		];
	}, [batchStatusCounts]);

	const filteredBatches = useMemo(() => {
		let out = allBatchesList;
		if (batchScope === "active") {
			out = out.filter((b) => isActiveBatchStatus(b.status));
		} else if (batchScope === "attention") {
			out = out.filter(
				(b) =>
					b.canRetry === true ||
					isBatchSubmittingStuck(b) ||
					isBatchPollStale(b) ||
					(statusMeta("batchJob", b.status).tone === "error" &&
						b.canRetry !== false),
			);
		}
		if (selectedBatchStatuses.length > 0) {
			out = out.filter((b) => selectedBatchStatuses.includes(b.status));
		}
		if (batchSearch.trim()) {
			const q = batchSearch.trim().toLowerCase();
			out = out.filter(
				(b) =>
					b.batchJobId.toLowerCase().includes(q) ||
					b.shortBatchJobId.toLowerCase().includes(q) ||
					(b.externalBatchId?.toLowerCase().includes(q) ?? false) ||
					b.pipelineId.toLowerCase().includes(q) ||
					b.pipelineRunId.toLowerCase().includes(q) ||
					b.stageId.toLowerCase().includes(q) ||
					b.transportId.toLowerCase().includes(q) ||
					b.modelRequested.toLowerCase().includes(q) ||
					b.batchModelId.toLowerCase().includes(q) ||
					(b.error?.toLowerCase().includes(q) ?? false),
			);
		}
		return out;
	}, [allBatchesList, batchScope, selectedBatchStatuses, batchSearch]);

	const pagedBatches = useMemo(
		() => slicePage(filteredBatches, batchPage, batchPageSize),
		[filteredBatches, batchPage, batchPageSize],
	);

	const rawLogItems = logsData?.items ?? [];
	const logItems = useMemo(
		() => filterControllerLogEntries(rawLogItems, { hideWorkerStdio }),
		[rawLogItems, hideWorkerStdio],
	);
	const hiddenWorkerStdioCount = rawLogItems.length - logItems.length;

	if (controllerStatus.loading && controllerLogs.loading) {
		return <ScreenSkeleton />;
	}
	if (controllerStatus.error && !statusData) {
		return (
			<ScreenError
				error={controllerStatus.error}
				reload={controllerStatus.reload}
			/>
		);
	}

	const logColumns: Column<ControllerLogEntry>[] = [
		{
			key: "time",
			label: "Time",
			render: (e) => (
				<div className="whitespace-nowrap">
					<Tip
						content={
							e.lastSeenAt && (e.repeatCount ?? 1) > 1
								? `First: ${fmtDateTime(e.createdAt)} · Last seen: ${fmtDateTime(e.lastSeenAt)}`
								: `${fmtDateTime(e.createdAt)} (${e.createdAt})`
						}
					>
						<span className="font-mono text-xs tabular-nums">
							{fmtLogClock(e.lastSeenAt ?? e.createdAt)}
						</span>
					</Tip>
					<div className="text-[10px] text-muted-foreground tabular-nums">
						#{e.eventId} · {fmtRelativeTime(e.lastSeenAt ?? e.createdAt)}
					</div>
				</div>
			),
		},
		{
			key: "epoch",
			label: "Epoch",
			render: (e) => (
				<Tip content={`Controller ${e.controllerId}`}>
					<Badge
						variant="outline"
						className={cn(
							"h-5 px-1.5 font-mono text-[10px] tabular-nums",
							TONE_BADGE_SOFT.neutral,
						)}
					>
						#{e.epoch}
					</Badge>
				</Tip>
			),
		},
		{
			key: "level",
			label: "Level",
			render: (e) => (
				<StatusBadge domain="controllerLogLevel" value={e.level} size="xs" />
			),
		},
		{
			key: "component",
			label: "Component",
			render: (e) => (
				<div className="space-y-0.5">
					<StatusBadge
						domain="controllerLogComponent"
						value={e.component}
						size="xs"
					/>
					<div className="font-mono text-[10px] text-secondary-foreground">
						{e.action}
					</div>
				</div>
			),
		},
		{
			key: "message",
			label: "What controller did / checked",
			render: (e) => (
				<div className="min-w-64 max-w-2xl space-y-1">
					<div className="flex flex-wrap items-start gap-1.5">
						<span className="min-w-0 flex-1 text-xs leading-relaxed break-words">
							{e.message}
						</span>
						<ControllerLogRepeatBadge
							repeatCount={e.repeatCount}
							lastSeenAt={e.lastSeenAt}
						/>
					</div>
					{(e.pipelineRunId || e.runId || e.jobId || e.workerPid != null) && (
						<div className="flex flex-wrap items-center gap-1.5">
							{e.pipelineRunId && (
								<Link
									to={`/pipeline-runs/${encodeURIComponent(e.pipelineRunId)}`}
									className="inline-flex items-center rounded border border-border bg-muted px-1.5 py-px font-mono text-[10px] text-accent hover:underline"
								>
									pipeline:{e.pipelineRunId.slice(0, 8)}
								</Link>
							)}
							{e.runId && (
								<Link
									to={`/runs/${encodeURIComponent(e.runId)}`}
									className="inline-flex items-center rounded border border-border bg-muted px-1.5 py-px font-mono text-[10px] text-accent hover:underline"
								>
									run:{e.runId.slice(0, 8)}
								</Link>
							)}
							{e.jobId && (
								<button
									type="button"
									onClick={() => {
										setJobFilterId((cur) =>
											cur === e.jobId ? "" : (e.jobId ?? ""),
										);
										setLogPage(1);
									}}
									className={cn(
										"inline-flex cursor-pointer items-center rounded border px-1.5 py-px font-mono text-[10px]",
										jobFilterId === e.jobId
											? "border-primary bg-primary text-primary-foreground"
											: "border-border bg-muted text-secondary-foreground hover:text-foreground",
									)}
								>
									job:{e.jobId.slice(0, 8)}
								</button>
							)}
							{e.workerPid != null && (
								<span className="inline-flex items-center rounded border border-border bg-card px-1.5 py-px font-mono text-[10px] text-secondary-foreground tabular-nums">
									pid:{e.workerPid}
								</span>
							)}
						</div>
					)}
				</div>
			),
		},
		{
			key: "details",
			label: "Payload",
			render: (e) =>
				e.details ? (
					<Button
						size="xs"
						variant="outline"
						onClick={() => setInspectedEvent(e)}
					>
						Inspect
					</Button>
				) : (
					<span className="text-xs text-muted-foreground">—</span>
				),
		},
	];

	const batchColumns: Column<BatchJobSummary>[] = [
		{
			key: "batch",
			label: "Batch & Wave",
			render: (b) => {
				const compactExt = compactExternalBatchId(b.externalBatchId);
				return (
					<div className="min-w-36 max-w-xs space-y-0.5">
						<div className="flex flex-wrap items-center gap-1.5">
							<span className="font-mono text-xs font-semibold">
								{b.shortBatchJobId}
							</span>
							<CopyButton value={b.batchJobId} label="ID" />
							<Badge
								variant="outline"
								className={cn(
									"h-4 px-1.5 font-mono text-[10px] tabular-nums",
									TONE_BADGE_SOFT.info,
								)}
							>
								w#{b.waveIndex}
							</Badge>
						</div>
						{compactExt && b.externalBatchId ? (
							<Tip content={`External ID: ${b.externalBatchId}`}>
								<div className="truncate font-mono text-[10px] text-muted-foreground">
									{compactExt}
								</div>
							</Tip>
						) : (
							<div className="font-mono text-[10px] text-muted-foreground">
								local outbox
							</div>
						)}
					</div>
				);
			},
		},
		{
			key: "campaign",
			label: "Campaign & Stage",
			render: (b) => (
				<div className="min-w-40 space-y-0.5">
					<Link
						to={`/pipeline-runs/${encodeURIComponent(b.pipelineRunId)}?tab=batches`}
						className="font-mono text-xs font-semibold text-accent underline-offset-3 hover:underline"
					>
						{b.pipelineId} · {b.shortPipelineRunId}
					</Link>
					<div className="font-mono text-[11px] text-secondary-foreground">
						{b.stageId}
					</div>
				</div>
			),
		},
		{
			key: "status",
			label: "Status",
			render: (b) => {
				const stuckSubmitting = isBatchSubmittingStuck(b);
				const pollStale = isBatchPollStale(b);
				const isSuperseded =
					!isActiveBatchStatus(b.status) &&
					statusMeta("batchJob", b.status).tone !== "success" &&
					b.canRetry === false;
				return (
					<div className="space-y-0.5 whitespace-nowrap">
						<StatusBadge domain="batchJob" value={b.status} size="xs" />
						{stuckSubmitting && (
							<div className={cn("font-mono text-[10px]", TONE_TEXT.error)}>
								stuck submitting
							</div>
						)}
						{!stuckSubmitting && pollStale && (
							<div className={cn("font-mono text-[10px]", TONE_TEXT.warning)}>
								poll stale
							</div>
						)}
						{b.canRetry === true && (
							<div className={cn("font-mono text-[10px]", TONE_TEXT.error)}>
								action required
							</div>
						)}
						{isSuperseded && (
							<div className="font-mono text-[10px] text-muted-foreground">
								superseded
							</div>
						)}
					</div>
				);
			},
		},
		{
			key: "model",
			label: "Model & Transport",
			render: (b) => (
				<div className="min-w-36 max-w-56 space-y-0.5">
					<Tip
						content={`Requested: ${b.modelRequested} · Batch: ${b.batchModelId} (${b.endpoint})`}
					>
						<div className="truncate font-mono text-xs">
							{b.batchModelId || b.modelRequested}
						</div>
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
						{b.providerPin && (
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
						{b.payloadBytes > 0 && (
							<span className="font-mono text-[10px] text-muted-foreground">
								{formatBytesCompact(b.payloadBytes)}
							</span>
						)}
					</div>
				</div>
			),
		},
		{
			key: "progress",
			label: "Progress",
			render: (b) => {
				const p = computeBatchProgress(b);
				const tone = statusMeta("batchJob", b.status).tone;
				const cost = b.actualCostUsd ?? b.estimatedCostUsd;
				return (
					<div className="min-w-28 max-w-44">
						<div className="flex items-center justify-between gap-2 text-xs tabular-nums">
							<span className="font-mono font-semibold">
								{p.completed}/{p.total}
							</span>
							<span className="font-mono text-[11px] text-secondary-foreground">
								{cost != null ? fmtUsd(cost, 4) : `${p.pct}%`}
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
			key: "staleness",
			label: "Staleness / Error",
			render: (b) => {
				const elapsed = formatBatchElapsed(
					b.submittedAt ?? b.createdAt,
					b.completedAt,
				);
				return (
					<div className="min-w-44 max-w-md space-y-0.5 text-[11px]">
						<Tip
							content={[
								`Created: ${fmtDateTime(b.createdAt)}`,
								b.submittedAt
									? `Submitted: ${fmtDateTime(b.submittedAt)}`
									: null,
								b.lastPolledAt
									? `Last polled: ${fmtDateTime(b.lastPolledAt)}`
									: null,
								b.expiresAt ? `Expires: ${fmtDateTime(b.expiresAt)}` : null,
							]
								.filter(Boolean)
								.join(" · ")}
						>
							<div className="text-secondary-foreground tabular-nums">
								{b.lastPolledAt
									? `polled ${fmtRelativeTime(b.lastPolledAt)}`
									: `created ${fmtRelativeTime(b.createdAt)}`}
								{elapsed ? ` · ${elapsed}` : ""}
							</div>
						</Tip>
						{b.error && (
							<Tip content={b.error}>
								<div
									className={cn(
										"font-mono text-[11px] leading-snug break-words",
										b.canRetry === false
											? "line-clamp-2 text-muted-foreground"
											: TONE_TEXT.error,
									)}
								>
									{b.error}
								</div>
							</Tip>
						)}
					</div>
				);
			},
		},
		{
			key: "actions",
			label: "Actions",
			num: true,
			render: (b) => {
				const active = isActiveBatchStatus(b.status);
				const stuckSubmitting = isBatchSubmittingStuck(b);
				const canRetryThis =
					b.canRetry === true ||
					(!active &&
						statusMeta("batchJob", b.status).tone !== "success" &&
						b.canRetry !== false);
				const canRecoverCampaign = canRetryThis || stuckSubmitting;

				if (!active && !canRetryThis && !canRecoverCampaign) {
					return <span className="text-xs text-muted-foreground">—</span>;
				}

				return (
					<div className="inline-flex flex-wrap items-center justify-end gap-1.5">
						{canRetryThis && (
							<Button
								size="xs"
								variant="outline"
								disabled={retryBatch.pending || mode === "mocks"}
								onClick={() => {
									void retryBatch.retryBatch(b.batchJobId);
								}}
							>
								{retryBatch.retryingId === b.batchJobId ? (
									<LoaderCircle aria-hidden className="size-3 animate-spin" />
								) : (
									<RotateCw aria-hidden className="size-3" />
								)}
								Retry
							</Button>
						)}
						{canRecoverCampaign && (
							<Button
								size="xs"
								variant="outline"
								disabled={recoverBatches.pending || mode === "mocks"}
								onClick={() => {
									void recoverBatches.recoverBatches(b.pipelineRunId, {
										mode: "retry_batch",
										includeStuckSubmitting: true,
									});
								}}
							>
								{recoverBatches.pending ? (
									<LoaderCircle aria-hidden className="size-3 animate-spin" />
								) : (
									<Wrench aria-hidden className="size-3" />
								)}
								Recover Campaign
							</Button>
						)}
						{active && (
							<ConfirmActionPopover
								title={`Cancel Wave #${b.waveIndex} batch?`}
								description={`Cancels provider batch ${b.shortBatchJobId} on ${b.pipelineId} (${b.stageId}).`}
								confirmLabel="Cancel batch"
								pending={cancelBatch.cancellingId === b.batchJobId}
								disabled={cancelBatch.pending || mode === "mocks"}
								disabledReason={
									mode === "mocks"
										? "Mock mode — batch cancellation requires the live API."
										: undefined
								}
								error={cancelBatch.error?.message ?? null}
								onConfirm={() => cancelBatch.cancelBatch(b.batchJobId)}
							>
								<Button size="xs" variant="outline">
									<Ban aria-hidden className="size-3" /> Cancel
								</Button>
							</ConfirmActionPopover>
						)}
					</div>
				);
			},
		},
	];

	const jobColumns: Column<OrchestratorJobSummary>[] = [
		{
			key: "jobId",
			label: "Job",
			render: (j) => (
				<div>
					<div className="flex items-center gap-1.5">
						<button
							type="button"
							onClick={() => {
								setJobFilterId(j.jobId);
								setLogPage(1);
								setParams({ tab: "logs" }, { replace: true });
							}}
							className="cursor-pointer font-mono text-xs font-semibold text-accent underline-offset-3 hover:underline"
						>
							{j.jobId.slice(0, 8)}
						</button>
						<CopyButton value={j.jobId} label="ID" />
					</div>
					<div className="mt-0.5 text-[10px] text-muted-foreground">
						created {fmtRelativeTime(j.createdAt)}
					</div>
				</div>
			),
		},
		{
			key: "kind",
			label: "Kind",
			render: (j) => (
				<StatusBadge domain="orchestratorJobKind" value={j.kind} size="xs" />
			),
		},
		{
			key: "target",
			label: "Target & binding",
			render: (j) => (
				<div className="space-y-0.5">
					<div className="font-mono text-xs font-medium">{j.targetId}</div>
					<div className="flex flex-wrap items-center gap-1.5">
						{j.pipelineRunId && (
							<Link
								to={`/pipeline-runs/${encodeURIComponent(j.pipelineRunId)}`}
								className="font-mono text-[11px] text-accent hover:underline"
							>
								campaign {j.pipelineRunId.slice(0, 8)}
							</Link>
						)}
						{j.runId && (
							<Link
								to={`/runs/${encodeURIComponent(j.runId)}`}
								className="font-mono text-[11px] text-accent hover:underline"
							>
								run {j.runId.slice(0, 8)}
							</Link>
						)}
						{j.matrixId && (
							<Link
								to={`/matrix/${encodeURIComponent(j.matrixId)}`}
								className="font-mono text-[11px] text-accent hover:underline"
							>
								{j.matrixId}
							</Link>
						)}
						{j.stageId && (
							<span className="font-mono text-[10px] text-secondary-foreground">
								stage:{j.stageId}
							</span>
						)}
					</div>
				</div>
			),
		},
		{
			key: "phase",
			label: "Phase / Desired",
			render: (j) => (
				<div className="space-y-1">
					<div className="flex flex-wrap items-center gap-1">
						<StatusBadge
							domain="orchestratorJobPhase"
							value={j.phase}
							size="xs"
						/>
						{j.desiredState !== "running" && (
							<StatusBadge
								domain="orchestratorDesiredState"
								value={j.desiredState}
								size="xs"
							/>
						)}
					</div>
					{j.error && (
						<Tip content={j.error}>
							<div className="max-w-md font-mono text-[11px] leading-snug break-words text-error">
								{j.error}
							</div>
						</Tip>
					)}
				</div>
			),
		},
		{
			key: "worker",
			label: "Worker Pod",
			render: (j) =>
				j.workerPid != null ? (
					<div className="font-mono text-xs tabular-nums">
						<div>pid {j.workerPid}</div>
						<div className="text-[10px] text-secondary-foreground">
							gen v{j.workerGeneration}
							{j.attemptSeq != null ? ` · att #${j.attemptSeq}` : ""}
						</div>
					</div>
				) : (
					<span className="text-xs text-muted-foreground">—</span>
				),
		},
		{
			key: "crashes",
			label: "Restarts",
			num: true,
			render: (j) => (
				<div className="tabular-nums">
					<span
						className={cn(
							"font-mono text-xs",
							j.crashCount > 0 ? "font-semibold text-warning" : "",
						)}
					>
						{j.crashCount}/{j.maxCrashes}
					</span>
					{j.nextRetryAt && (
						<div className="text-[10px] text-warning">
							retry {fmtRelativeTime(j.nextRetryAt)}
						</div>
					)}
				</div>
			),
		},
		{
			key: "progress",
			label: "Progress / Updated",
			render: (j) => {
				const progressIso = j.lastProgressAt ?? j.startedAt ?? null;
				const progressMs = progressIso ? Date.parse(progressIso) : Number.NaN;
				const isProgressStale =
					j.workerPid != null &&
					statusMeta("orchestratorJobPhase", j.phase).live === true &&
					j.desiredState === "running" &&
					Number.isFinite(progressMs) &&
					Date.now() - progressMs >= WORKER_PROGRESS_STALE_WARN_MS;
				const tipParts = [
					`Updated: ${fmtDateTime(j.updatedAt)}`,
					j.lastProgressAt
						? `Last progress: ${fmtDateTime(j.lastProgressAt)}`
						: null,
					j.heartbeatAt
						? `Last heartbeat: ${fmtDateTime(j.heartbeatAt)}`
						: null,
				]
					.filter(Boolean)
					.join(" · ");
				return (
					<Tip content={tipParts}>
						<div className="space-y-0.5 whitespace-nowrap tabular-nums">
							<div
								className={cn(
									"text-xs",
									isProgressStale
										? cn("font-semibold", TONE_TEXT.warning)
										: "text-secondary-foreground",
								)}
							>
								{j.lastProgressAt
									? `progress ${fmtRelativeTime(j.lastProgressAt)}`
									: fmtRelativeTime(j.updatedAt)}
							</div>
							{j.lastProgressAt && (
								<div className="text-[10px] text-muted-foreground">
									updated {fmtRelativeTime(j.updatedAt)}
								</div>
							)}
						</div>
					</Tip>
				);
			},
		},
		{
			key: "actions",
			label: "Actions",
			num: true,
			render: (j) => {
				const nonTerminal = isNonTerminalOrchestratorJobPhase(j.phase);
				const retryable = isRetryableOrchestratorJobPhase(j.phase);
				if (!nonTerminal && !retryable) {
					return <span className="text-xs text-muted-foreground">—</span>;
				}
				const [DESIRED_RUNNING, DESIRED_PAUSED, DESIRED_CANCELLED] =
					ORCHESTRATOR_DESIRED_STATES;
				const isPaused =
					j.desiredState === DESIRED_PAUSED ||
					statusMeta("orchestratorJobPhase", j.phase).icon === "PauseCircle";
				const isActingOnThis = jobControl.actingJobId === j.jobId;
				const isRetryingThis = jobRetry.retryingJobId === j.jobId;
				const disabled =
					jobControl.pending || jobRetry.pending || mode === "mocks";

				return (
					<div className="inline-flex flex-wrap items-center justify-end gap-1.5">
						{retryable && (
							<Button
								size="xs"
								variant="outline"
								disabled={disabled}
								onClick={() => {
									void jobRetry.retryJob(j.jobId);
								}}
							>
								{isRetryingThis ? (
									<LoaderCircle aria-hidden className="size-3 animate-spin" />
								) : (
									<RotateCw aria-hidden className="size-3" />
								)}
								Retry
							</Button>
						)}
						{nonTerminal && (
							<>
								<Button
									size="xs"
									variant="outline"
									disabled={disabled}
									onClick={() => {
										void jobControl.setDesiredState(
											j.jobId,
											isPaused ? DESIRED_RUNNING : DESIRED_PAUSED,
										);
									}}
								>
									{isActingOnThis ? (
										<LoaderCircle aria-hidden className="size-3 animate-spin" />
									) : isPaused ? (
										<Play aria-hidden className="size-3" />
									) : (
										<Pause aria-hidden className="size-3" />
									)}
									{isPaused ? "Resume" : "Pause"}
								</Button>
								<ConfirmActionPopover
									title={`Cancel job ${j.jobId.slice(0, 8)}?`}
									description={`Sets desiredState to "${DESIRED_CANCELLED}" for ${j.targetId} (cascades across child worker jobs).`}
									confirmLabel="Cancel job"
									pending={isActingOnThis}
									disabled={disabled}
									disabledReason={
										mode === "mocks"
											? "Mock mode — controller job controls require the live API."
											: undefined
									}
									error={jobControl.error?.message ?? null}
									onConfirm={() =>
										jobControl.setDesiredState(j.jobId, DESIRED_CANCELLED)
									}
								>
									<Button size="xs" variant="outline">
										<Ban aria-hidden className="size-3" /> Cancel
									</Button>
								</ConfirmActionPopover>
							</>
						)}
					</div>
				);
			},
		},
	];

	const routeColumns: Column<LlmRouteLiveStats>[] = [
		{
			key: "key",
			label: "Route key",
			render: (r) => (
				<span className="font-mono text-xs font-medium">{r.key}</span>
			),
		},
		{
			key: "state",
			label: "State",
			render: (r) => (
				<StatusBadge domain="llmRouteState" value={r.state} size="xs" />
			),
		},
		{
			key: "strategy",
			label: "AIMD strategy",
			render: (r) => (
				<Badge
					variant="outline"
					className={cn(
						"h-5 px-1.5 font-mono text-[10px]",
						TONE_BADGE_SOFT.neutral,
					)}
				>
					{r.strategy}
				</Badge>
			),
		},
		{
			key: "slots",
			label: "In-flight / Capacity",
			num: true,
			render: (r) => (
				<span className="font-mono text-xs tabular-nums">
					{r.inFlight} / {r.capacity}{" "}
					<span className="text-muted-foreground">(max {r.maxCapacity})</span>
				</span>
			),
		},
		{
			key: "queued",
			label: "Queued",
			num: true,
			render: (r) => (
				<span
					className={cn(
						"font-mono text-xs tabular-nums",
						r.queued > 0 && "font-semibold text-warning",
					)}
				>
					{r.queued}
				</span>
			),
		},
		{
			key: "cooldown",
			label: "Cooldown / Quota",
			num: true,
			render: (r) => (
				<span className="font-mono text-xs text-secondary-foreground tabular-nums">
					{r.cooldownRemainingMs > 0
						? `${fmtDuration(r.cooldownRemainingMs)} cooldown`
						: r.windowRemaining != null
							? `${fmtNumber(r.windowRemaining)} rem`
							: "—"}
				</span>
			),
		},
	];

	const runCtrlColumns: Column<RunControlStatus>[] = [
		{
			key: "runId",
			label: "Run",
			render: (r) => (
				<Link
					to={`/runs/${encodeURIComponent(r.runId)}`}
					className="font-mono text-xs font-semibold text-accent underline-offset-3 hover:underline"
				>
					{r.runId.slice(0, 8)}
				</Link>
			),
		},
		{
			key: "probeId",
			label: "Probe",
			render: (r) => (
				<Link
					to={`/probes/${encodeURIComponent(r.probeId)}`}
					className="font-mono text-xs text-accent underline-offset-3 hover:underline"
				>
					{r.probeId}
				</Link>
			),
		},
		{
			key: "status",
			label: "Run status",
			render: (r) => <StatusBadge domain="run" value={r.status} size="xs" />,
		},
		{
			key: "ownership",
			label: "Owner",
			render: (r) => (
				<Badge
					variant="outline"
					className={cn(
						"h-5 px-1.5 font-mono text-[10px]",
						r.ownership === "ui"
							? TONE_BADGE_SOFT.info
							: TONE_BADGE_SOFT.neutral,
					)}
				>
					{r.ownership === "ui" ? "controller (ui)" : "external"}
				</Badge>
			),
		},
		{
			key: "pid",
			label: "Process lease",
			render: (r) => (
				<span className="font-mono text-xs tabular-nums">
					{r.pid != null ? `pid ${r.pid}` : "—"} ·{" "}
					<span className={r.alive ? "text-success" : "text-error"}>
						{r.alive ? "alive" : "dead"}
					</span>
				</span>
			),
		},
		{
			key: "phase",
			label: "Orchestrator phase",
			render: (r) =>
				r.phase ? (
					<StatusBadge
						domain="orchestratorJobPhase"
						value={r.phase}
						size="xs"
					/>
				) : (
					<span className="text-xs text-muted-foreground">—</span>
				),
		},
		{
			key: "orphan",
			label: "Health",
			render: (r) => (
				<Badge
					variant="outline"
					className={cn(
						"h-5 px-1.5 font-mono text-[10px]",
						r.orphan ? TONE_BADGE_SOFT.error : TONE_BADGE_SOFT.success,
					)}
				>
					{r.orphan ? "orphaned" : "healthy"}
				</Badge>
			),
		},
		{
			key: "action",
			label: "Action",
			num: true,
			render: (r) => {
				const canStop = r.ownership === "ui" && r.alive && !r.orphan;
				const disabledReason =
					mode === "mocks"
						? "Mock mode — live run control requires the live API."
						: r.orphan
							? "Orphaned run — owner process is already dead."
							: r.ownership !== "ui"
								? "External run — started outside Studio/Controller."
								: !r.alive
									? "Owner process is not alive."
									: undefined;
				return (
					<ConfirmActionPopover
						title={`Stop live run ${r.runId.slice(0, 8)}?`}
						description={`Signals worker/process ${r.pid != null ? `pid ${r.pid}` : ""} on probe "${r.probeId}" to abort immediately.`}
						confirmLabel="Stop run"
						pending={runAction.pending}
						disabled={!canStop || runAction.pending || mode === "mocks"}
						disabledReason={disabledReason}
						error={runAction.error?.message ?? null}
						onConfirm={async () => {
							const ok = await runAction.act(r.runId, "stop");
							if (ok) runControl.reload();
							return ok;
						}}
					>
						<Button size="xs" variant="outline">
							<Square aria-hidden className="size-3" /> Stop
						</Button>
					</ConfirmActionPopover>
				);
			},
		},
	];

	const epochs = logsData?.epochs ?? [];
	const logFilteredTotal = logsData?.filteredTotal ?? 0;
	const logTotal = logsData?.total ?? 0;
	const diagnosticPresentation = reconciler.lastCheck
		? resolveDiagnosticCheckPresentation(reconciler.lastCheck, activeAlerts)
		: null;

	return (
		<div className="space-y-[var(--sp-5)]">
			<LiveIndicator state={controllerStatus} variant="notice" />
			<PanelHeading
				title="System & Controller"
				subtitle="unified control plane lease, watchdog incidents, provider batches, worker pods, central LLM broker, and durable event log"
				actions={
					<div className="flex flex-wrap items-center gap-2">
						<LiveIndicator state={controllerStatus} />
						{statusData?.ok ? (
							<>
								<ConfirmActionPopover
									title="Restart controller daemon?"
									description={`Gracefully stops pid ${statusData.pid} (${statusData.activeWorkers} active worker pod(s), ${statusData.activeJobs} active job(s)) and boots a fresh epoch.`}
									confirmLabel="Restart controller"
									tone="warning"
									pending={controllerLifecycle.activeAction === "restart"}
									disabled={controllerLifecycle.pending || mode === "mocks"}
									disabledReason={
										mode === "mocks"
											? "Mock mode — controller lifecycle controls require the live API."
											: undefined
									}
									error={controllerLifecycle.error?.message ?? null}
									onConfirm={async () => {
										const res =
											await controllerLifecycle.runLifecycle("restart");
										return Boolean(res);
									}}
								>
									<Button size="sm" variant="outline">
										<RotateCw
											aria-hidden
											className={cn(
												controllerLifecycle.activeAction === "restart" &&
													"animate-spin",
											)}
										/>
										Restart
									</Button>
								</ConfirmActionPopover>
								<ConfirmActionPopover
									title="Stop controller daemon?"
									description={`Shuts down aqven controller pid ${statusData.pid} (${statusData.activeWorkers} active worker pod(s), ${statusData.activeJobs} active job(s)). Passive Studio polling will not auto-respawn it.`}
									confirmLabel="Stop controller"
									pending={controllerLifecycle.activeAction === "stop"}
									disabled={controllerLifecycle.pending || mode === "mocks"}
									disabledReason={
										mode === "mocks"
											? "Mock mode — controller lifecycle controls require the live API."
											: undefined
									}
									error={controllerLifecycle.error?.message ?? null}
									onConfirm={async () => {
										const res = await controllerLifecycle.runLifecycle("stop");
										return Boolean(res);
									}}
								>
									<Button size="sm" variant="outline">
										<Power aria-hidden />
										Stop
									</Button>
								</ConfirmActionPopover>
							</>
						) : (
							<Button
								size="sm"
								disabled={controllerLifecycle.pending || mode === "mocks"}
								onClick={() => void controllerLifecycle.runLifecycle("start")}
							>
								{controllerLifecycle.activeAction === "start" ? (
									<LoaderCircle aria-hidden className="animate-spin" />
								) : (
									<Play aria-hidden />
								)}
								{controllerLifecycle.activeAction === "start"
									? "Starting…"
									: "Start controller"}
							</Button>
						)}
						<Button
							size="sm"
							variant="outline"
							disabled={reconciler.pending || mode === "mocks"}
							onClick={() => void reconciler.reconcileNow()}
						>
							<Activity
								aria-hidden
								className={cn(reconciler.pending && "animate-spin")}
							/>
							{reconciler.pending ? "Checking…" : "Run check"}
						</Button>
						<Button
							size="sm"
							variant="outline"
							disabled={batchSync.pending || mode === "mocks"}
							onClick={() => void batchSync.syncBatches({})}
						>
							<Layers
								aria-hidden
								className={cn(batchSync.pending && "animate-spin")}
							/>
							{batchSync.pending ? "Syncing…" : "Sync batches"}
						</Button>
						<Button
							size="sm"
							variant="outline"
							disabled={
								controllerStatus.refreshing || controllerLogs.refreshing
							}
							onClick={() => refreshAll()}
							aria-label="Refresh system status and logs"
						>
							<RefreshCw
								aria-hidden
								className={cn(
									(controllerStatus.refreshing || controllerLogs.refreshing) &&
										"animate-spin",
								)}
							/>
							Refresh
						</Button>
					</div>
				}
			/>

			<SystemActiveIncidentsPanel
				alerts={activeAlerts}
				actingIncidentKey={alertExecutor.actingIncidentKey}
				disabled={alertExecutor.pending || mode === "mocks"}
				errorMessage={alertExecutor.error?.message ?? null}
				onExecuteAction={(alert) => {
					void alertExecutor.executeAlertAction(alert);
				}}
			/>

			{controllerLifecycle.error && (
				<ToneAlert tone="error" title="Controller lifecycle action failed">
					{controllerLifecycle.error.message}
				</ToneAlert>
			)}
			{(jobControl.error || jobRetry.error) && (
				<ToneAlert tone="error" title="Job control failed">
					{(jobControl.error ?? jobRetry.error)?.message}
				</ToneAlert>
			)}
			{runAction.error && (
				<ToneAlert tone="error" title="Run control failed">
					{runAction.error.message}
				</ToneAlert>
			)}
			{reconciler.error && (
				<ToneAlert tone="error" title="Controller check failed">
					{reconciler.error.message}
				</ToneAlert>
			)}
			{(batchSync.error ||
				cancelBatch.error ||
				retryBatch.error ||
				recoverBatches.error) && (
				<ToneAlert tone="error" title="Batch operation failed">
					{
						(
							batchSync.error ??
							cancelBatch.error ??
							retryBatch.error ??
							recoverBatches.error
						)?.message
					}
				</ToneAlert>
			)}
			{reconciler.lastCheck && diagnosticPresentation && (
				<ToneAlert
					tone={diagnosticPresentation.tone}
					title={diagnosticPresentation.title}
				>
					Checked {reconciler.lastCheck.activeJobsChecked} active job(s),{" "}
					{reconciler.lastCheck.activeWorkersAlive} live worker pod(s),{" "}
					{reconciler.lastCheck.activeRunsCount} running run(s) (
					{reconciler.lastCheck.orphanedRunsCount} unowned), pendingBatchWork=
					{String(reconciler.lastCheck.pendingBatchWork)},{" "}
					{reconciler.lastCheck.llmRoutesCount} LLM route(s)
					{(reconciler.lastCheck.alerts?.length ?? 0) > 0
						? `, ${reconciler.lastCheck.alerts?.length} active alert(s)`
						: ""}
					.
				</ToneAlert>
			)}

			<KpiStrip kpis={kpis} />

			{statusData?.ok && (
				<Card className="py-2.5">
					<div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-secondary-foreground">
						{statusData.healthState && (
							<span className="inline-flex items-center gap-1.5">
								Health:{" "}
								<StatusBadge
									domain="controllerHealth"
									value={statusData.healthState}
									size="xs"
								/>
							</span>
						)}
						<span>
							Controller ID:{" "}
							<code className="font-mono text-foreground">
								{statusData.controllerId}
							</code>
						</span>
						{statusData.transport && statusData.endpoint && (
							<span>
								Endpoint:{" "}
								<code className="font-mono text-foreground">
									{statusData.transport}:{statusData.endpoint}
								</code>
							</span>
						)}
						<span>
							DB:{" "}
							<code className="font-mono text-foreground">
								{statusData.dbUrl}
							</code>
						</span>
						<span>
							Started:{" "}
							<span className="text-foreground">
								{fmtDateTime(statusData.startedAt)}
							</span>
						</span>
					</div>
				</Card>
			)}

			<Tabs
				value={tab}
				onChange={(next) => {
					setParams(next === "logs" ? {} : { tab: next }, { replace: true });
				}}
				items={[
					{
						id: "logs",
						label: "Controller Logs",
						count: logTotal,
						content: (
							<div className="space-y-[var(--sp-4)]">
								<Toolbar>
									<FilterChips
										groups={logFilterGroups}
										value={{
											level: selectedLevels,
											component: selectedComponents,
										}}
										onChange={(next) => {
											setSelectedLevels(next.level ?? []);
											setSelectedComponents(next.component ?? []);
											setLogPage(1);
										}}
									/>
								</Toolbar>
								<Toolbar>
									<SearchInput
										value={logSearch}
										onChange={(v) => {
											setLogSearch(v);
											setLogPage(1);
										}}
										placeholder="Search message, action, run, job, details…"
										ariaLabel="Search controller logs"
									/>
									{jobFilterId && (
										<Badge
											variant="outline"
											className={cn(
												"h-7 gap-1.5 px-2 font-mono text-xs",
												TONE_BADGE_SOFT.info,
											)}
										>
											job:{jobFilterId.slice(0, 8)}
											<button
												type="button"
												onClick={() => {
													setJobFilterId("");
													setLogPage(1);
												}}
												className="cursor-pointer font-sans font-bold hover:text-foreground"
												aria-label="Clear job filter"
											>
												×
											</button>
										</Badge>
									)}
									{(selectedLevels.length > 0 ||
										selectedComponents.length > 0 ||
										selectedEpoch !== "all" ||
										logSearch ||
										jobFilterId ||
										hideWorkerStdio) && (
										<Button
											size="xs"
											variant="ghost"
											onClick={() => {
												setSelectedLevels([]);
												setSelectedComponents([]);
												setSelectedEpoch("all");
												setLogSearch("");
												setJobFilterId("");
												setHideWorkerStdio(false);
												setLogPage(1);
											}}
										>
											Reset filters
										</Button>
									)}
									<ToolbarSpacer />
									<Button
										size="xs"
										variant={hideWorkerStdio ? "default" : "outline"}
										aria-pressed={hideWorkerStdio}
										onClick={() => setHideWorkerStdio((cur) => !cur)}
									>
										<EyeOff aria-hidden className="size-3" />
										Hide worker stdio
										{hideWorkerStdio && hiddenWorkerStdioCount > 0
											? ` (${hiddenWorkerStdioCount})`
											: ""}
									</Button>
									{epochs.length > 1 && (
										<Segmented
											ariaLabel="Filter by controller epoch"
											value={selectedEpoch}
											onChange={(v) => {
												setSelectedEpoch(v);
												setLogPage(1);
											}}
											items={[
												{ id: "all", label: "All epochs" },
												...epochs.slice(0, 5).map((ep) => ({
													id: String(ep),
													label: `#${ep}`,
												})),
											]}
										/>
									)}
									{logItems.length > 0 && (
										<Button
											size="xs"
											variant="outline"
											onClick={() => downloadLogsJson(logItems)}
										>
											<Download aria-hidden className="size-3" />
											JSON
										</Button>
									)}
								</Toolbar>

								{logItems.length === 0 ? (
									<StateBlock
										kind={logTotal === 0 ? "empty" : "no-results"}
										title={
											logTotal === 0
												? "No controller events recorded yet"
												: "No log entries match the active filters"
										}
										hint={
											logTotal === 0
												? "Click “Run check” above to wake the controller and record an immediate diagnostic inspection."
												: hideWorkerStdio && hiddenWorkerStdioCount > 0
													? `All ${hiddenWorkerStdioCount} entry(ies) on this page were worker stdout/stderr lines. Toggle “Hide worker stdio” off to inspect them.`
													: "Adjust or reset the level, component, epoch, or search filters."
										}
									/>
								) : (
									<div className="space-y-[var(--sp-3)]">
										<DataTable
											columns={logColumns}
											rows={logItems}
											rowKey={(e) => String(e.eventId)}
											total={logFilteredTotal}
										/>
										<Pagination
											page={logPage}
											perPage={
												logPageSize === "all"
													? Math.max(1, logFilteredTotal)
													: logPageSize
											}
											pageSize={logPageSize}
											pageSizeOptions={[20, 50, 100, 250, "all"]}
											onPageSizeChange={setLogPageSize}
											total={logFilteredTotal}
											onPage={setLogPage}
										/>
									</div>
								)}
							</div>
						),
					},
					{
						id: "batches",
						label: "Provider Batches",
						count: allBatchesList.length,
						content: (
							<div className="space-y-[var(--sp-4)]">
								<Toolbar>
									<FilterChips
										groups={batchStatusFilterGroups}
										value={{ batchStatus: selectedBatchStatuses }}
										onChange={(next) => {
											setSelectedBatchStatuses(next.batchStatus ?? []);
											setBatchPage(1);
										}}
									/>
								</Toolbar>
								<Toolbar>
									<SearchInput
										value={batchSearch}
										onChange={(v) => {
											setBatchSearch(v);
											setBatchPage(1);
										}}
										placeholder="Search batch ID, campaign, stage, model, transport, error…"
										ariaLabel="Search provider batches"
									/>
									{(selectedBatchStatuses.length > 0 ||
										batchScope !== "all" ||
										batchSearch) && (
										<Button
											size="xs"
											variant="ghost"
											onClick={() => {
												setSelectedBatchStatuses([]);
												setBatchScope("all");
												setBatchSearch("");
												setBatchPage(1);
											}}
										>
											Reset filters
										</Button>
									)}
									<ToolbarSpacer />
									<Segmented
										ariaLabel="Batch scope"
										value={batchScope}
										onChange={(v) => {
											setBatchScope(v as "all" | "active" | "attention");
											setBatchPage(1);
										}}
										items={[
											{ id: "all", label: "All batches" },
											{ id: "active", label: "Active" },
											{ id: "attention", label: "Needs attention" },
										]}
									/>
									<Button
										size="xs"
										variant="outline"
										disabled={batchSync.pending || mode === "mocks"}
										onClick={() =>
											void batchSync.syncBatches({
												resumeWaitingPipelines: true,
											})
										}
									>
										{batchSync.pending ? (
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

								{filteredBatches.length === 0 ? (
									<StateBlock
										kind={allBatchesList.length === 0 ? "empty" : "no-results"}
										title={
											allBatchesList.length === 0
												? "No provider batch jobs recorded"
												: "No provider batches match the active filters"
										}
										hint="Asynchronous provider batch waves across all pipeline campaigns appear here with live request progress, staleness tracking, and recovery actions."
									/>
								) : (
									<div className="space-y-[var(--sp-3)]">
										<DataTable
											columns={batchColumns}
											rows={pagedBatches}
											rowKey={(b) => b.batchJobId}
											stickyFirst
											total={allBatchesList.length}
										/>
										<Pagination
											page={batchPage}
											perPage={
												batchPageSize === "all"
													? Math.max(1, filteredBatches.length)
													: batchPageSize
											}
											pageSize={batchPageSize}
											pageSizeOptions={[10, 20, 50, 100, "all"]}
											onPageSizeChange={setBatchPageSize}
											total={filteredBatches.length}
											onPage={setBatchPage}
										/>
									</div>
								)}
							</div>
						),
					},
					{
						id: "jobs",
						label: "Jobs & Worker Pods",
						count: jobsList.length,
						content: (
							<div className="space-y-[var(--sp-4)]">
								{jobPhaseFilterGroups.length > 0 && (
									<Toolbar>
										<FilterChips
											groups={jobPhaseFilterGroups}
											value={{ phase: selectedJobPhases }}
											onChange={(next) => {
												setSelectedJobPhases(next.phase ?? []);
												setJobPage(1);
											}}
										/>
									</Toolbar>
								)}
								<Toolbar>
									<SearchInput
										value={jobSearch}
										onChange={(v) => {
											setJobSearch(v);
											setJobPage(1);
										}}
										placeholder="Search job ID, target, run, campaign…"
										ariaLabel="Search orchestrator jobs"
									/>
									<ToolbarSpacer />
									<Segmented
										ariaLabel="Job scope"
										value={jobScope}
										onChange={(v) => {
											setJobScope(v as "all" | "active");
											setJobPage(1);
										}}
										items={[
											{ id: "all", label: "All jobs" },
											{ id: "active", label: "Active only" },
										]}
									/>
								</Toolbar>
								{filteredJobs.length === 0 ? (
									<StateBlock
										kind={jobsList.length === 0 ? "empty" : "no-results"}
										title={
											jobsList.length === 0
												? "No orchestrator jobs recorded"
												: "No jobs match the active filters"
										}
										hint="Every probe run, stability matrix, pipeline campaign, HITL resume, batch sync, and checkpoint retry submitted through the controller appears here."
									/>
								) : (
									<div className="space-y-[var(--sp-3)]">
										<DataTable
											columns={jobColumns}
											rows={pagedJobs}
											rowKey={(j) => j.jobId}
											stickyFirst
											total={jobsList.length}
										/>
										<Pagination
											page={jobPage}
											perPage={
												jobPageSize === "all"
													? Math.max(1, filteredJobs.length)
													: jobPageSize
											}
											pageSize={jobPageSize}
											pageSizeOptions={[20, 50, 100, 250, "all"]}
											onPageSizeChange={setJobPageSize}
											total={filteredJobs.length}
											onPage={setJobPage}
										/>
									</div>
								)}
							</div>
						),
					},
					{
						id: "broker",
						label: "LLM Broker & Processes",
						count: llmRoutes.length + runCtrlList.length,
						content: (
							<div className="space-y-[var(--sp-5)]">
								<Section
									title="Central LLM Broker Routes"
									subtitle="AIMD concurrency slots, active leases, queue depth, and rate-limit cooldown state across all worker pods"
								>
									{llmRoutes.length === 0 ? (
										<StateBlock
											kind="empty"
											title="No active LLM routes registered in current epoch"
											hint="Routes appear automatically as soon as any worker pod acquires an LLM slot through the central broker."
										/>
									) : (
										<DataTable
											columns={routeColumns}
											rows={llmRoutes}
											rowKey={(r) => r.key}
											total={llmRoutes.length}
										/>
									)}
								</Section>

								<Section
									title="Active Run Leases & Process Ownership"
									subtitle="live verification of every running/evaluating run against controller jobs and OS PID execution leases"
								>
									{runCtrlList.length === 0 ? (
										<StateBlock
											kind="empty"
											title="No runs currently executing"
											hint="Active runs and their owning controller or worker PID leases appear here while running."
										/>
									) : (
										<DataTable
											columns={runCtrlColumns}
											rows={runCtrlList}
											rowKey={(r) => r.runId}
											total={runCtrlList.length}
										/>
									)}
								</Section>
							</div>
						),
					},
					{
						id: "raw",
						label: "Daemon Raw File",
						content: (
							<div className="space-y-[var(--sp-3)]">
								<div className="flex items-center justify-between gap-2">
									<span className="text-xs text-secondary-foreground">
										Latest 200 stdout/stderr lines from{" "}
										<code className="font-mono text-foreground">
											.aqven/controller.log
										</code>
									</span>
									{(logsData?.logFileTail?.length ?? 0) > 0 && (
										<CopyButton
											value={(logsData?.logFileTail ?? []).join("\n")}
											label="Copy tail"
										/>
									)}
								</div>
								{(logsData?.logFileTail?.length ?? 0) === 0 ? (
									<StateBlock
										kind="empty"
										title="Daemon log file is empty"
										hint="Detached daemon console output streams to .aqven/controller.log alongside the structured SQLite event log."
									/>
								) : (
									<pre className="max-h-[540px] overflow-auto rounded-lg border border-border bg-muted/40 p-3.5 font-mono text-[11px] leading-relaxed">
										{(logsData?.logFileTail ?? []).join("\n")}
									</pre>
								)}
							</div>
						),
					},
				]}
			/>

			<Drawer
				open={inspectedEvent != null}
				onOpenChange={(open) => {
					if (!open) setInspectedEvent(null);
				}}
				title={
					inspectedEvent
						? `Event #${inspectedEvent.eventId} · ${inspectedEvent.component}:${inspectedEvent.action}`
						: "Controller event"
				}
				description="Structured diagnostic metadata emitted by aqven controller"
			>
				{inspectedEvent && (
					<div className="space-y-[var(--sp-4)]">
						<div className="flex flex-wrap items-center gap-2">
							<StatusBadge
								domain="controllerLogLevel"
								value={inspectedEvent.level}
								size="xs"
							/>
							<StatusBadge
								domain="controllerLogComponent"
								value={inspectedEvent.component}
								size="xs"
							/>
							<Badge
								variant="outline"
								className={cn("font-mono text-[10px]", TONE_BADGE_SOFT.neutral)}
							>
								epoch #{inspectedEvent.epoch}
							</Badge>
							<ControllerLogRepeatBadge
								repeatCount={inspectedEvent.repeatCount}
								lastSeenAt={inspectedEvent.lastSeenAt}
							/>
							<span className="font-mono text-xs text-secondary-foreground">
								{inspectedEvent.createdAt}
							</span>
						</div>
						<p className="text-xs leading-relaxed">{inspectedEvent.message}</p>
						<div className="space-y-1 text-xs text-secondary-foreground">
							<div>
								Controller: <UuidCopy uuid={inspectedEvent.controllerId} />
							</div>
							{inspectedEvent.lastSeenAt && (
								<div>
									Last seen:{" "}
									<code className="font-mono text-foreground">
										{inspectedEvent.lastSeenAt}
									</code>
								</div>
							)}
							{inspectedEvent.jobId && (
								<div>
									Job: <UuidCopy uuid={inspectedEvent.jobId} />
								</div>
							)}
							{inspectedEvent.pipelineRunId && (
								<div>
									Pipeline run: <UuidCopy uuid={inspectedEvent.pipelineRunId} />
								</div>
							)}
							{inspectedEvent.runId && (
								<div>
									Run: <UuidCopy uuid={inspectedEvent.runId} />
								</div>
							)}
							{inspectedEvent.workerPid != null && (
								<div>
									Worker PID:{" "}
									<code className="font-mono text-foreground">
										{inspectedEvent.workerPid}
									</code>
								</div>
							)}
						</div>
						<JsonViewer
							title={`${inspectedEvent.component}:${inspectedEvent.action} details`}
							data={inspectedEvent.details ?? {}}
							defaultOpen
						/>
					</div>
				)}
			</Drawer>
		</div>
	);
}
