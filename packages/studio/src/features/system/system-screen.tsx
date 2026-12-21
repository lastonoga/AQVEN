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
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/ui/collapsible";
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
	fmtCountNoun,
	fmtDateTime,
	fmtDuration,
	fmtNumber,
	fmtRelativeTime,
	fmtUsd,
} from "@/lib/format";
import { humanizeTechnicalError } from "@/lib/humanize-error";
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
	ControllerLogsResponse,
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
	ChevronRight,
	Download,
	Eye,
	EyeOff,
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
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";

const WORKER_PROGRESS_STALE_WARN_MS = 10 * 60_000;
const BATCH_POLL_STALE_WARN_MS = 5 * 60_000;
const BATCH_SUBMITTING_STUCK_MS = 3 * 60_000;
const UUID_LIKE_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
	return fmtDuration(ms);
}

function downloadLogsJson(entries: ControllerLogEntry[]): void {
	const json = JSON.stringify(entries, null, 2);
	const blob = new Blob([json], { type: "application/json" });
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = `aqven-activity-logs-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.json`;
	document.body.appendChild(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Identifies worker subprocess stdout/stderr console lines so operators can
 * hide noisy stdio output while preserving lifecycle, batch, and error events.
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

function isLowLevelInternalLogEntry(entry: ControllerLogEntry): boolean {
	if (isWorkerStdioLogEntry(entry)) return true;
	if (entry.level === "error" || entry.level === "warn") return false;
	if (entry.component === "lease" || entry.component === "rpc") return true;
	const actionLower = entry.action.toLowerCase();
	if (
		actionLower.includes("batch_sync") ||
		entry.message.includes("workspace_batches") ||
		entry.details?.targetId === "workspace_batches" ||
		entry.details?.kind === "batch_sync"
	) {
		return true;
	}
	return false;
}

export function filterControllerLogEntries(
	entries: readonly ControllerLogEntry[],
	options: {
		hideWorkerStdio?: boolean;
		hideLowLevelInternal?: boolean;
	},
): ControllerLogEntry[] {
	if (!options.hideWorkerStdio && !options.hideLowLevelInternal) {
		return [...entries];
	}
	return entries.filter((entry) => {
		if (options.hideLowLevelInternal && isLowLevelInternalLogEntry(entry)) {
			return false;
		}
		if (options.hideWorkerStdio && isWorkerStdioLogEntry(entry)) {
			return false;
		}
		return true;
	});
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
			title: `Health check detected critical issue(s) (PID ${lastCheck.pid}, epoch #${lastCheck.epoch})`,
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
			title: `Health check reported warnings (PID ${lastCheck.pid}, epoch #${lastCheck.epoch})`,
		};
	}
	return {
		tone: "success",
		title: `Health check passed — all background tasks healthy (PID ${lastCheck.pid})`,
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

function humanizeAlertSummary(summary: string): {
	headline: string;
	context: string | null;
	hint: string | null;
	verbatim: string;
	hasTechnicalDetails: boolean;
} {
	const bracketColonIdx = summary.indexOf("]: ");
	const plainColonIdx = summary.indexOf(": ");
	const splitIdx =
		bracketColonIdx !== -1
			? bracketColonIdx + 1
			: plainColonIdx > 0
				? plainColonIdx
				: -1;

	if (splitIdx > 0) {
		const prefix = summary.slice(0, splitIdx).trim();
		const tail = summary.slice(splitIdx + 2).trim();
		if (tail) {
			const tailHuman = humanizeTechnicalError(tail);
			if (tailHuman.showTechnicalDetails || tailHuman.headline !== tail) {
				return {
					headline: tailHuman.headline,
					context: /^error$/i.test(prefix) ? null : prefix,
					hint: tailHuman.hint,
					verbatim: summary,
					hasTechnicalDetails: true,
				};
			}
		}
	}

	const fullHuman = humanizeTechnicalError(summary);
	if (fullHuman.showTechnicalDetails || fullHuman.headline !== summary.trim()) {
		return {
			headline: fullHuman.headline,
			context: null,
			hint: fullHuman.hint,
			verbatim: summary,
			hasTechnicalDetails: true,
		};
	}

	return {
		headline: summary,
		context: null,
		hint: null,
		verbatim: summary,
		hasTechnicalDetails: false,
	};
}

function InlineHumanizedError({
	rawError,
	muted = false,
}: {
	rawError: string;
	muted?: boolean;
}) {
	const humanized = humanizeTechnicalError(rawError);
	return (
		<div className="space-y-1">
			<div
				className={cn(
					"text-[11px] leading-snug font-medium break-words",
					muted ? "text-muted-foreground" : TONE_TEXT.error,
				)}
			>
				{humanized.headline}
			</div>
			{humanized.hint && !muted && (
				<div className="text-[11px] leading-snug break-words text-secondary-foreground">
					{humanized.hint}
				</div>
			)}
			{humanized.showTechnicalDetails && (
				<details className="group">
					<summary className="cursor-pointer select-none text-[10px] font-medium text-muted-foreground hover:text-foreground">
						Technical details
					</summary>
					<pre className="mt-1 max-h-40 overflow-auto rounded border border-border bg-muted/50 px-2 py-1.5 font-mono text-[10px] leading-relaxed whitespace-pre-wrap break-words text-secondary-foreground">
						{rawError}
					</pre>
				</details>
			)}
		</div>
	);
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
					Live health checks · clears automatically once resolved
				</span>
			</div>

			{errorMessage && (
				<ToneAlert tone="error" title="Incident recovery action failed">
					<InlineHumanizedError rawError={errorMessage} />
				</ToneAlert>
			)}

			<div className="space-y-2">
				{alerts.map((alert) => {
					const sevTone = controllerAlertSeverityTone(alert.severity);
					const codeMeta = controllerAlertCodeMeta(alert.code);
					const target = resolveAlertTargetHref(alert);
					const actionDesc = resolveAlertActionDescriptor(alert);
					const isActing = actingIncidentKey === alert.incidentKey;
					const summaryInfo = humanizeAlertSummary(alert.summary);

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
									{summaryInfo.headline}
								</div>

								{summaryInfo.context && (
									<div className="text-[11px] break-words text-secondary-foreground">
										{summaryInfo.context}
									</div>
								)}

								{summaryInfo.hint && (
									<div className="text-[11px] break-words text-secondary-foreground">
										{summaryInfo.hint}
									</div>
								)}

								{summaryInfo.hasTechnicalDetails && (
									<details className="group pt-0.5">
										<summary className="cursor-pointer select-none text-[11px] font-medium text-muted-foreground hover:text-foreground">
											Technical details
										</summary>
										<pre className="mt-1 max-h-40 overflow-auto rounded border border-border bg-muted/50 px-2.5 py-1.5 font-mono text-[10px] leading-relaxed whitespace-pre-wrap break-words text-secondary-foreground">
											{summaryInfo.verbatim}
										</pre>
									</details>
								)}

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

export type GroupedRunControlRow = RunControlStatus & {
	rowKey: string;
	activeItemCount: number;
};

export function groupRunControlRows(
	runCtrlList: readonly RunControlStatus[],
): GroupedRunControlRow[] {
	const out: GroupedRunControlRow[] = [];
	const byPipelineRun = new Map<string, GroupedRunControlRow>();
	for (const r of runCtrlList) {
		if (r.pipelineRunId) {
			const existing = byPipelineRun.get(r.pipelineRunId);
			if (existing) {
				existing.activeItemCount += 1;
				if (r.alive) existing.alive = true;
				if (!r.orphan) existing.orphan = false;
				if (existing.pid == null && r.pid != null) existing.pid = r.pid;
				continue;
			}
			const grouped: GroupedRunControlRow = {
				...r,
				rowKey: `pipeline:${r.pipelineRunId}`,
				activeItemCount: 1,
			};
			byPipelineRun.set(r.pipelineRunId, grouped);
			out.push(grouped);
		} else {
			out.push({
				...r,
				rowKey: `run:${r.runId}`,
				activeItemCount: 1,
			});
		}
	}
	return out;
}

const VALID_TABS = ["logs", "batches", "jobs", "broker", "raw"] as const;
type SystemTab = (typeof VALID_TABS)[number];

export default function SystemScreen() {
	const [params, setParams] = useSearchParams();
	const rawTab = params.get("tab") ?? "logs";
	const tab: SystemTab = (VALID_TABS as readonly string[]).includes(rawTab)
		? (rawTab as SystemTab)
		: "logs";

	const [techDiagOpen, setTechDiagOpen] = useState(false);

	const [selectedLevels, setSelectedLevels] = useState<string[]>([]);
	const [selectedComponents, setSelectedComponents] = useState<string[]>([]);
	const [selectedEpoch, setSelectedEpoch] = useState<string>("all");
	const [logSearch, setLogSearch] = useState("");
	const [jobFilterId, setJobFilterId] = useState<string>("");
	const [showLowLevelEvents, setShowLowLevelEvents] = useState<boolean>(false);
	const [pausedLogsSnapshot, setPausedLogsSnapshot] =
		useState<ControllerLogsResponse | null>(null);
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
	const liveLogsData = controllerLogs.data;
	const runCtrlList = runControl.data ?? [];
	const allBatchesList = workspaceBatches.data ?? [];

	// Preserve last known log total & payload across tab switches (`includeFileTail` reload) so badge counts never flicker `1800 -> 0 -> 1800`
	const lastKnownTotalRef = useRef<number>(0);
	const lastKnownLogsDataRef = useRef<ControllerLogsResponse | undefined>(
		undefined,
	);
	if (liveLogsData != null) {
		lastKnownTotalRef.current = liveLogsData.total;
		lastKnownLogsDataRef.current = liveLogsData;
	}
	const logsData =
		pausedLogsSnapshot ?? liveLogsData ?? lastKnownLogsDataRef.current;
	const isLogsPaused = pausedLogsSnapshot !== null;
	const pendingLiveLogDelta =
		isLogsPaused && liveLogsData != null
			? Math.max(0, liveLogsData.total - pausedLogsSnapshot.total)
			: 0;

	// Raw process output auto-scroll to bottom on load while respecting manual upward scrolling
	const rawPreRef = useRef<HTMLPreElement | null>(null);
	const rawStickToBottomRef = useRef<boolean>(true);
	const rawTailText = useMemo(
		() => (liveLogsData?.logFileTail ?? logsData?.logFileTail ?? []).join("\n"),
		[liveLogsData?.logFileTail, logsData?.logFileTail],
	);
	useEffect(() => {
		if (tab !== "raw") {
			rawStickToBottomRef.current = true;
			return;
		}
		const el = rawPreRef.current;
		if (el && rawStickToBottomRef.current && rawTailText.length > 0) {
			el.scrollTop = el.scrollHeight;
		}
	}, [tab, rawTailText]);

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

	const groupedRunCtrlList = useMemo(
		() => groupRunControlRows(runCtrlList),
		[runCtrlList],
	);

	const pipelineIdByRunId = useMemo(() => {
		const map = new Map<string, string>();
		for (const b of allBatchesList) {
			if (b.pipelineRunId && b.pipelineId && !map.has(b.pipelineRunId)) {
				map.set(b.pipelineRunId, b.pipelineId);
			}
		}
		for (const j of jobsList) {
			if (
				j.pipelineRunId &&
				j.targetId &&
				j.targetId !== "workspace_batches" &&
				j.targetId !== j.pipelineRunId &&
				!UUID_LIKE_RE.test(j.targetId) &&
				!map.has(j.pipelineRunId)
			) {
				map.set(j.pipelineRunId, j.targetId);
			}
		}
		return map;
	}, [allBatchesList, jobsList]);

	const probeIdByRunId = useMemo(() => {
		const map = new Map<string, string>();
		for (const r of runCtrlList) {
			if (r.runId && r.probeId) {
				map.set(r.runId, r.probeId);
			}
		}
		for (const j of jobsList) {
			if (
				j.runId &&
				j.targetId &&
				j.targetId !== j.runId &&
				!UUID_LIKE_RE.test(j.targetId) &&
				!map.has(j.runId)
			) {
				map.set(j.runId, j.targetId);
			}
		}
		return map;
	}, [runCtrlList, jobsList]);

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
		const failedBatchesCount = allBatchesList.filter(
			(b) => b.canRetry === true,
		).length;

		const activeCampaignIds = new Set<string>();
		for (const j of jobsList) {
			if (isNonTerminalOrchestratorJobPhase(j.phase) && j.pipelineRunId) {
				activeCampaignIds.add(j.pipelineRunId);
			}
		}
		for (const b of activeBatchesList) {
			if (b.pipelineRunId) {
				activeCampaignIds.add(b.pipelineRunId);
			}
		}
		const activeCampaignsCount = activeCampaignIds.size;

		return [
			{
				label: "Background runner",
				value: isOnline
					? healthMeta
						? healthMeta.label
						: "Healthy"
					: "Stopped (auto-starts)",
				text: true,
				secondary: statusData?.ok
					? `Running for ${fmtUptime(statusData.uptimeMs)}`
					: "Starts automatically when you launch a run or batch",
			},
			{
				label: "Background tasks",
				value:
					liveJobsCount > 0
						? fmtCountNoun(liveJobsCount, "active task")
						: "No active tasks",
				text: true,
				secondary: `${waitingBatchJobs > 0 ? `${waitingBatchJobs} waiting on batch · ` : ""}${crashBackoffJobs > 0 ? `${crashBackoffJobs} retrying · ` : ""}${statusData?.ok ? fmtCountNoun(statusData.activeWorkers, "worker") : "0 workers"} running`,
			},
			{
				label: "Model rate limits",
				value:
					llmRoutes.length > 0
						? `${totalInFlight} / ${totalCapacity} active requests`
						: "Idle",
				text: true,
				secondary:
					llmRoutes.length > 0
						? `${fmtCountNoun(llmRoutes.length, "model route")} · ${totalQueued} queued${throttledRoutes > 0 ? ` · ${throttledRoutes} cooling down` : ""}`
						: "Concurrency limits activate automatically during runs",
			},
			{
				label: "Active runs & batches",
				value: `${activeCampaignsCount > 0 ? `${fmtCountNoun(activeCampaignsCount, "campaign")} · ` : `${fmtCountNoun(groupedRunCtrlList.length, "run")} · `}${fmtCountNoun(activeBatchesList.length, "batch", "batches")}`,
				text: true,
				secondary:
					failedBatchesCount > 0
						? `${fmtCountNoun(failedBatchesCount, "failed batch", "failed batches")} ${failedBatchesCount === 1 ? "needs" : "need"} attention`
						: orphanCount > 0
							? fmtCountNoun(orphanCount, "unmanaged run")
							: "All tasks managed automatically",
			},
		];
	}, [
		statusData,
		jobsList,
		llmRoutes,
		runCtrlList,
		groupedRunCtrlList,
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
			out = out.filter((j) => {
				const resolvedPipeline = j.pipelineRunId
					? pipelineIdByRunId.get(j.pipelineRunId)
					: undefined;
				const resolvedProbe = j.runId ? probeIdByRunId.get(j.runId) : undefined;
				const friendlyTarget =
					j.targetId === "workspace_batches"
						? "automatic batch status check"
						: "";
				return (
					j.jobId.toLowerCase().includes(q) ||
					j.targetId.toLowerCase().includes(q) ||
					friendlyTarget.includes(q) ||
					(resolvedPipeline?.toLowerCase().includes(q) ?? false) ||
					(resolvedProbe?.toLowerCase().includes(q) ?? false) ||
					(j.runId?.toLowerCase().includes(q) ?? false) ||
					(j.pipelineRunId?.toLowerCase().includes(q) ?? false) ||
					(j.itemKey?.toLowerCase().includes(q) ?? false) ||
					(j.error?.toLowerCase().includes(q) ?? false)
				);
			});
		}
		return out;
	}, [
		jobsList,
		jobScope,
		selectedJobPhases,
		jobSearch,
		pipelineIdByRunId,
		probeIdByRunId,
	]);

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
	const lowLevelEventsOnPageCount = useMemo(
		() =>
			rawLogItems.filter((entry) => isLowLevelInternalLogEntry(entry)).length,
		[rawLogItems],
	);
	const logItems = useMemo(
		() =>
			filterControllerLogEntries(rawLogItems, {
				hideLowLevelInternal: !showLowLevelEvents,
			}),
		[rawLogItems, showLowLevelEvents],
	);
	const hiddenLowLevelCount = rawLogItems.length - logItems.length;

	if (controllerStatus.loading && controllerLogs.loading && !logsData) {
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
								? `First: ${fmtDateTime(e.createdAt)} · Last seen: ${fmtDateTime(e.lastSeenAt)} · Epoch #${e.epoch} (${e.controllerId})`
								: `${fmtDateTime(e.createdAt)} (${e.createdAt}) · Epoch #${e.epoch} (${e.controllerId})`
						}
					>
						<span className="cursor-help font-mono text-xs tabular-nums">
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
			label: "Event & linked tasks",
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
									campaign:{e.pipelineRunId.slice(0, 8)}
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
										setPausedLogsSnapshot(null);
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
									task:{e.jobId.slice(0, 8)}
								</button>
							)}
							{e.workerPid != null && (
								<span className="inline-flex items-center rounded border border-border bg-card px-1.5 py-px font-mono text-[10px] text-secondary-foreground tabular-nums">
									PID {e.workerPid}
								</span>
							)}
						</div>
					)}
				</div>
			),
		},
		{
			key: "details",
			label: "Details",
			render: (e) => (
				<Button
					size="xs"
					variant={e.details ? "outline" : "ghost"}
					onClick={() => setInspectedEvent(e)}
				>
					Inspect
				</Button>
			),
		},
	];

	const batchColumns: Column<BatchJobSummary>[] = [
		{
			key: "batch",
			label: "Batch",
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
								Batch #{b.waveIndex}
							</Badge>
						</div>
						{compactExt && b.externalBatchId ? (
							<Tip content={`External ID: ${b.externalBatchId}`}>
								<div className="truncate font-mono text-[10px] text-muted-foreground">
									{compactExt}
								</div>
							</Tip>
						) : (
							<div className="text-[11px] text-muted-foreground">
								Queued locally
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
							<div className={cn("text-[10px] font-medium", TONE_TEXT.error)}>
								Stuck submitting
							</div>
						)}
						{!stuckSubmitting && pollStale && (
							<div className={cn("text-[10px] font-medium", TONE_TEXT.warning)}>
								Status check overdue
							</div>
						)}
						{b.canRetry === true && (
							<div className={cn("text-[10px] font-medium", TONE_TEXT.error)}>
								Needs attention
							</div>
						)}
						{isSuperseded && (
							<div className="text-[10px] text-muted-foreground">
								Replaced by retry
							</div>
						)}
					</div>
				);
			},
		},
		{
			key: "model",
			label: "Model & Transport",
			render: (b) => {
				const displayModel = b.batchModelId || b.modelRequested;
				return (
					<div className="min-w-44 max-w-sm space-y-0.5">
						<Tip
							content={`Requested: ${b.modelRequested} · Batch: ${b.batchModelId} (${b.endpoint})`}
						>
							<div title={displayModel} className="truncate font-mono text-xs">
								{displayModel}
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
				);
			},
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
			label: "Last Checked / Issue",
			render: (b) => {
				const elapsed = formatBatchElapsed(
					b.submittedAt ?? b.createdAt,
					b.completedAt,
				);
				return (
					<div className="min-w-48 max-w-md space-y-1 text-[11px]">
						<Tip
							content={[
								`Created: ${fmtDateTime(b.createdAt)}`,
								b.submittedAt
									? `Submitted: ${fmtDateTime(b.submittedAt)}`
									: null,
								b.lastPolledAt
									? `Last checked: ${fmtDateTime(b.lastPolledAt)}`
									: null,
								b.expiresAt ? `Expires: ${fmtDateTime(b.expiresAt)}` : null,
							]
								.filter(Boolean)
								.join(" · ")}
						>
							<div className="text-secondary-foreground tabular-nums">
								{b.lastPolledAt
									? `checked ${fmtRelativeTime(b.lastPolledAt)}`
									: `created ${fmtRelativeTime(b.createdAt)}`}
								{elapsed ? ` · ${elapsed}` : ""}
							</div>
						</Tip>
						{b.error && (
							<InlineHumanizedError
								rawError={b.error}
								muted={b.canRetry === false}
							/>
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
								Retry as batch
							</Button>
						)}
						{active && (
							<ConfirmActionPopover
								title={`Cancel Batch #${b.waveIndex}?`}
								description={`Stops waiting on provider batch ${b.shortBatchJobId} on ${b.pipelineId} (${b.stageId}) and moves pending requests to the live API queue.`}
								confirmLabel="Cancel & run live"
								pending={cancelBatch.cancellingId === b.batchJobId}
								disabled={cancelBatch.pending || mode === "mocks"}
								disabledReason={
									mode === "mocks"
										? "Mock mode — batch cancellation requires the live API."
										: undefined
								}
								error={cancelBatch.error?.message ?? null}
								onConfirm={() =>
									cancelBatch.cancelBatch(b.batchJobId, {
										fallbackToSync: true,
									})
								}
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
			label: "Task",
			render: (j) => (
				<div>
					<div className="flex items-center gap-1.5">
						<button
							type="button"
							onClick={() => {
								setPausedLogsSnapshot(null);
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
			render: (j) => {
				const isWorkspaceBatchSync = j.targetId === "workspace_batches";
				const targetIsUuid =
					UUID_LIKE_RE.test(j.targetId) ||
					j.targetId === j.pipelineRunId ||
					j.targetId === j.runId;
				const resolvedPipelineId = j.pipelineRunId
					? pipelineIdByRunId.get(j.pipelineRunId)
					: undefined;
				const resolvedProbeId = j.runId
					? probeIdByRunId.get(j.runId)
					: undefined;

				const primaryLabel = isWorkspaceBatchSync
					? "Automatic batch status check"
					: targetIsUuid
						? (resolvedPipelineId ?? resolvedProbeId ?? null)
						: j.targetId;

				return (
					<div className="min-w-44 space-y-0.5">
						{primaryLabel ? (
							<div className="flex flex-wrap items-center gap-1.5">
								<span
									className={cn(
										"text-xs font-medium",
										!isWorkspaceBatchSync && "font-mono",
									)}
								>
									{primaryLabel}
								</span>
								{targetIsUuid && (
									<CopyButton value={j.targetId} label="target ID" />
								)}
							</div>
						) : j.targetId === j.pipelineRunId && j.pipelineRunId ? (
							<div className="flex flex-wrap items-center gap-1.5">
								<Tip content={j.pipelineRunId}>
									<Link
										to={`/pipeline-runs/${encodeURIComponent(j.pipelineRunId)}`}
										className="font-mono text-xs font-semibold text-accent hover:underline"
									>
										campaign {j.pipelineRunId.slice(0, 8)}
									</Link>
								</Tip>
								<CopyButton value={j.pipelineRunId} label="ID" />
							</div>
						) : j.targetId === j.runId && j.runId ? (
							<div className="flex flex-wrap items-center gap-1.5">
								<Tip content={j.runId}>
									<Link
										to={`/runs/${encodeURIComponent(j.runId)}`}
										className="font-mono text-xs font-semibold text-accent hover:underline"
									>
										run {j.runId.slice(0, 8)}
									</Link>
								</Tip>
								<CopyButton value={j.runId} label="ID" />
							</div>
						) : (
							<div className="flex flex-wrap items-center gap-1.5">
								<Tip content={j.targetId}>
									<span className="font-mono text-xs font-medium">
										{j.targetId.slice(0, 8)}
									</span>
								</Tip>
								<CopyButton value={j.targetId} label="ID" />
							</div>
						)}

						<div className="flex flex-wrap items-center gap-1.5">
							{j.pipelineRunId &&
								(primaryLabel != null || j.targetId !== j.pipelineRunId) && (
									<span className="inline-flex items-center gap-1">
										<Tip content={j.pipelineRunId}>
											<Link
												to={`/pipeline-runs/${encodeURIComponent(j.pipelineRunId)}`}
												className="font-mono text-[11px] text-accent hover:underline"
											>
												campaign {j.pipelineRunId.slice(0, 8)}
											</Link>
										</Tip>
										<CopyButton value={j.pipelineRunId} label="ID" />
									</span>
								)}
							{j.runId && (primaryLabel != null || j.targetId !== j.runId) && (
								<span className="inline-flex items-center gap-1">
									<Tip content={j.runId}>
										<Link
											to={`/runs/${encodeURIComponent(j.runId)}`}
											className="font-mono text-[11px] text-accent hover:underline"
										>
											run {j.runId.slice(0, 8)}
										</Link>
									</Tip>
									<CopyButton value={j.runId} label="ID" />
								</span>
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
							{j.itemKey && (
								<span className="font-mono text-[10px] text-muted-foreground">
									item:{j.itemKey}
								</span>
							)}
						</div>
					</div>
				);
			},
		},
		{
			key: "phase",
			label: "Phase / Desired",
			render: (j) => (
				<div className="max-w-md space-y-1">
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
					{j.error && <InlineHumanizedError rawError={j.error} />}
				</div>
			),
		},
		{
			key: "worker",
			label: "Process",
			render: (j) =>
				j.workerPid != null ? (
					<Tip content={`Code generation v${j.workerGeneration}`}>
						<div className="cursor-help font-mono text-xs tabular-nums">
							<div>PID {j.workerPid}</div>
							{j.attemptSeq != null && (
								<div className="text-[10px] text-secondary-foreground">
									attempt #{j.attemptSeq}
								</div>
							)}
						</div>
					</Tip>
				) : (
					<span className="text-xs text-muted-foreground">—</span>
				),
		},
		{
			key: "crashes",
			label: "Restarts",
			num: true,
			render: (j) => {
				const overLimit = j.crashCount > j.maxCrashes;
				return (
					<div className="tabular-nums">
						{overLimit ? (
							<Tip
								content={`${fmtCountNoun(j.crashCount, "total crash", "total crashes")} (automatic restart limit: ${j.maxCrashes})`}
							>
								<span className="cursor-help font-mono text-xs font-semibold whitespace-nowrap text-error">
									{j.maxCrashes}/{j.maxCrashes} (limit reached)
								</span>
							</Tip>
						) : (
							<span
								className={cn(
									"font-mono text-xs",
									j.crashCount > 0 ? "font-semibold text-warning" : "",
								)}
							>
								{j.crashCount}/{j.maxCrashes}
							</span>
						)}
						{j.nextRetryAt && (
							<div className="text-[10px] text-warning">
								retry {fmtRelativeTime(j.nextRetryAt)}
							</div>
						)}
					</div>
				);
			},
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
									title={`Cancel task ${j.jobId.slice(0, 8)}?`}
									description={`Stops background task ${j.jobId.slice(0, 8)} and any child worker processes.`}
									confirmLabel="Cancel task"
									pending={isActingOnThis}
									disabled={disabled}
									disabledReason={
										mode === "mocks"
											? "Mock mode — background task controls require the live API."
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
			label: "Model & Provider",
			render: (r) => {
				const pipeIdx = r.key.indexOf("|");
				const provider = pipeIdx > 0 ? r.key.slice(0, pipeIdx).trim() : null;
				const model =
					pipeIdx > 0 ? r.key.slice(pipeIdx + 1).trim() || r.key : r.key;
				return (
					<div className="flex flex-wrap items-center gap-1.5">
						<Tip content={`Full route key: ${r.key}`}>
							<span className="cursor-help font-mono text-xs font-medium text-foreground">
								{model}
							</span>
						</Tip>
						{provider && (
							<Badge
								variant="outline"
								className={cn(
									"h-4 px-1.5 font-mono text-[10px]",
									TONE_BADGE_SOFT.neutral,
								)}
							>
								{provider}
							</Badge>
						)}
						<CopyButton value={r.key} label="route" />
					</div>
				);
			},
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
			label: "Scaling mode",
			render: (r) => (
				<Badge
					variant="outline"
					className={cn(
						"h-5 px-1.5 font-mono text-[10px]",
						TONE_BADGE_SOFT.neutral,
					)}
				>
					{r.strategy === "auto"
						? "Adaptive (auto)"
						: r.strategy === "fixed"
							? "Fixed limit"
							: r.strategy === "max"
								? "Max capacity"
								: r.strategy}
				</Badge>
			),
		},
		{
			key: "slots",
			label: "Active / Current limit",
			num: true,
			render: (r) => (
				<span className="font-mono text-xs whitespace-nowrap tabular-nums">
					<span
						className={cn(r.inFlight > 0 && "font-semibold text-foreground")}
					>
						{r.inFlight} active
					</span>{" "}
					/ {r.capacity} limit{" "}
					<span className="ml-1.5 text-[11px] text-muted-foreground">
						ceiling {r.maxCapacity}
					</span>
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
							? `${fmtNumber(r.windowRemaining)} remaining`
							: "—"}
				</span>
			),
		},
	];

	const runCtrlColumns: Column<GroupedRunControlRow>[] = [
		{
			key: "runId",
			label: "Run / Campaign",
			render: (r) =>
				r.pipelineRunId ? (
					<div className="flex flex-wrap items-center gap-1.5">
						<Link
							to={`/pipeline-runs/${encodeURIComponent(r.pipelineRunId)}`}
							className="font-mono text-xs font-semibold text-accent underline-offset-3 hover:underline"
						>
							{r.pipelineRunId.slice(0, 8)}
						</Link>
						<Badge
							variant="outline"
							className={cn(
								"h-4 px-1.5 font-mono text-[10px]",
								TONE_BADGE_SOFT.info,
							)}
						>
							{fmtCountNoun(r.activeItemCount, "active item")}
						</Badge>
						<CopyButton value={r.pipelineRunId} label="ID" />
					</div>
				) : (
					<div className="flex items-center gap-1.5">
						<Link
							to={`/runs/${encodeURIComponent(r.runId)}`}
							className="font-mono text-xs font-semibold text-accent underline-offset-3 hover:underline"
						>
							{r.runId.slice(0, 8)}
						</Link>
						<CopyButton value={r.runId} label="ID" />
					</div>
				),
		},
		{
			key: "probeId",
			label: "Probe / Pipeline",
			render: (r) => (
				<Link
					to={
						r.pipelineRunId
							? `/pipelines/${encodeURIComponent(r.probeId)}`
							: `/probes/${encodeURIComponent(r.probeId)}`
					}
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
			label: "Managed by",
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
					{r.ownership === "ui" ? "Background runner" : "External CLI"}
				</Badge>
			),
		},
		{
			key: "pid",
			label: "Process",
			render: (r) => (
				<span className="font-mono text-xs tabular-nums">
					{r.pid != null ? `PID ${r.pid}` : "—"} ·{" "}
					<span className={r.alive ? "text-success" : "text-error"}>
						{r.alive ? "running" : "stopped"}
					</span>
				</span>
			),
		},
		{
			key: "phase",
			label: "Task phase",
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
					{r.orphan ? "unmanaged" : "healthy"}
				</Badge>
			),
		},
		{
			key: "action",
			label: "Action",
			num: true,
			render: (r) => {
				if (r.pipelineRunId) {
					return (
						<Button size="xs" variant="outline" asChild>
							<Link
								to={`/pipeline-runs/${encodeURIComponent(r.pipelineRunId)}`}
							>
								Open campaign
							</Link>
						</Button>
					);
				}
				const canStop = r.ownership === "ui" && r.alive && !r.orphan;
				const disabledReason =
					mode === "mocks"
						? "Mock mode — live run control requires the live API."
						: r.orphan
							? "Unmanaged run — owner process is already stopped."
							: r.ownership !== "ui"
								? "External run — started outside Studio."
								: !r.alive
									? "Owner process is no longer running."
									: undefined;
				return (
					<ConfirmActionPopover
						title={`Stop live run ${r.runId.slice(0, 8)}?`}
						description={`Signals worker process ${r.pid != null ? `PID ${r.pid}` : ""} on probe "${r.probeId}" to abort immediately.`}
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
	const logTotal = logsData?.total ?? lastKnownTotalRef.current;
	const diagnosticPresentation = reconciler.lastCheck
		? resolveDiagnosticCheckPresentation(reconciler.lastCheck, activeAlerts)
		: null;
	const logFileTailLines =
		liveLogsData?.logFileTail ?? logsData?.logFileTail ?? [];

	return (
		<div className="space-y-[var(--sp-5)]">
			<LiveIndicator state={controllerStatus} variant="notice" />
			<PanelHeading
				title={
					<span className="inline-flex flex-wrap items-center gap-2.5">
						<span>System & Background Runner</span>
						<LiveIndicator
							state={controllerStatus}
							className="font-normal tracking-normal"
						/>
					</span>
				}
				subtitle="Background execution service, active tasks, provider batches, model rate limits, and activity logs."
				actions={
					<div className="flex flex-wrap items-center gap-2">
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
							{reconciler.pending ? "Checking…" : "Run health check"}
						</Button>
						{!controllerStatus.live && (
							<Button
								size="sm"
								variant="outline"
								onClick={() => refreshAll()}
								aria-label="Refresh system status and logs"
							>
								<RefreshCw aria-hidden />
								Refresh
							</Button>
						)}
						<span aria-hidden className="mx-0.5 h-4 w-px bg-border" />
						{statusData?.ok ? (
							<>
								<ConfirmActionPopover
									title="Restart background runner?"
									description={`Gracefully stops process PID ${statusData.pid} (${fmtCountNoun(statusData.activeWorkers, "active worker")}, ${fmtCountNoun(statusData.activeJobs, "active task")}) and starts a fresh runner instance.`}
									confirmLabel="Restart runner"
									tone="warning"
									pending={controllerLifecycle.activeAction === "restart"}
									disabled={controllerLifecycle.pending || mode === "mocks"}
									disabledReason={
										mode === "mocks"
											? "Mock mode — runner lifecycle controls require the live API."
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
										Restart runner
									</Button>
								</ConfirmActionPopover>
								<ConfirmActionPopover
									title="Stop background runner?"
									description={`Shuts down background runner PID ${statusData.pid} (${fmtCountNoun(statusData.activeWorkers, "active worker")}, ${fmtCountNoun(statusData.activeJobs, "active task")}). Passive Studio polling will not restart it until you launch a new run or health check.`}
									confirmLabel="Stop runner"
									pending={controllerLifecycle.activeAction === "stop"}
									disabled={controllerLifecycle.pending || mode === "mocks"}
									disabledReason={
										mode === "mocks"
											? "Mock mode — runner lifecycle controls require the live API."
											: undefined
									}
									error={controllerLifecycle.error?.message ?? null}
									onConfirm={async () => {
										const res = await controllerLifecycle.runLifecycle("stop");
										return Boolean(res);
									}}
								>
									<Button
										size="sm"
										variant="outline"
										className="border-error/40 text-error hover:bg-error/10 hover:text-error"
									>
										<Power aria-hidden />
										Stop runner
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
									: "Start runner"}
							</Button>
						)}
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
				<ToneAlert tone="error" title="Background runner action failed">
					<InlineHumanizedError rawError={controllerLifecycle.error.message} />
				</ToneAlert>
			)}
			{(jobControl.error || jobRetry.error) && (
				<ToneAlert tone="error" title="Task control failed">
					<InlineHumanizedError
						rawError={(jobControl.error ?? jobRetry.error)?.message ?? ""}
					/>
				</ToneAlert>
			)}
			{runAction.error && (
				<ToneAlert tone="error" title="Run control failed">
					<InlineHumanizedError rawError={runAction.error.message} />
				</ToneAlert>
			)}
			{reconciler.error && (
				<ToneAlert tone="error" title="Health check failed">
					<InlineHumanizedError rawError={reconciler.error.message} />
				</ToneAlert>
			)}
			{(batchSync.error ||
				cancelBatch.error ||
				retryBatch.error ||
				recoverBatches.error) && (
				<ToneAlert tone="error" title="Batch operation failed">
					<InlineHumanizedError
						rawError={
							(
								batchSync.error ??
								cancelBatch.error ??
								retryBatch.error ??
								recoverBatches.error
							)?.message ?? ""
						}
					/>
				</ToneAlert>
			)}
			{reconciler.lastCheck && diagnosticPresentation && (
				<ToneAlert
					tone={diagnosticPresentation.tone}
					title={diagnosticPresentation.title}
				>
					Checked{" "}
					{fmtCountNoun(reconciler.lastCheck.activeJobsChecked, "active task")},{" "}
					{fmtCountNoun(
						reconciler.lastCheck.activeWorkersAlive,
						"running worker",
					)}
					, {fmtCountNoun(reconciler.lastCheck.activeRunsCount, "active run")} (
					{fmtCountNoun(reconciler.lastCheck.orphanedRunsCount, "unmanaged")}),{" "}
					{reconciler.lastCheck.pendingBatchWork
						? "provider batches pending"
						: "no pending batch work"}
					, and{" "}
					{fmtCountNoun(reconciler.lastCheck.llmRoutesCount, "model route")}
					{(reconciler.lastCheck.alerts?.length ?? 0) > 0
						? `, ${fmtCountNoun(reconciler.lastCheck.alerts?.length ?? 0, "active alert")}`
						: ""}
					.
				</ToneAlert>
			)}

			<KpiStrip kpis={kpis} />

			{statusData && (
				<Collapsible open={techDiagOpen} onOpenChange={setTechDiagOpen}>
					<Card className="gap-0 px-3.5 py-2">
						<CollapsibleTrigger asChild>
							<button
								type="button"
								className="flex w-full cursor-pointer items-center justify-between gap-2 text-left text-xs text-secondary-foreground hover:text-foreground"
							>
								<span className="inline-flex items-center gap-1.5 font-medium">
									<ChevronRight
										aria-hidden
										className={cn(
											"size-3.5 shrink-0 transition-transform",
											techDiagOpen && "rotate-90",
										)}
									/>
									Technical diagnostics (PID, socket, database path)
								</span>
								<span className="font-mono text-[11px] text-muted-foreground tabular-nums">
									{statusData.ok
										? `PID ${statusData.pid} · epoch #${statusData.epoch}`
										: statusData.lastKnownEpoch != null
											? `last epoch #${statusData.lastKnownEpoch}`
											: "stopped"}
								</span>
							</button>
						</CollapsibleTrigger>
						<CollapsibleContent>
							<div className="mt-2.5 border-t border-border pt-2.5 text-xs text-secondary-foreground">
								{statusData.ok ? (
									<div className="flex flex-wrap items-center gap-x-5 gap-y-2">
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
										<span className="inline-flex items-center gap-1.5">
											PID:{" "}
											<code className="font-mono text-foreground">
												{statusData.pid}
											</code>
											<CopyButton value={String(statusData.pid)} label="PID" />
										</span>
										<span>
											Epoch:{" "}
											<code className="font-mono text-foreground">
												#{statusData.epoch}
											</code>{" "}
											· Code gen{" "}
											<code className="font-mono text-foreground">
												v{statusData.codeGeneration}
											</code>
										</span>
										<span className="inline-flex items-center gap-1.5">
											Runner ID:{" "}
											<code className="font-mono text-foreground">
												{statusData.controllerId}
											</code>
											<CopyButton
												value={statusData.controllerId}
												label="runner ID"
											/>
										</span>
										{statusData.transport && statusData.endpoint && (
											<span className="inline-flex items-center gap-1.5">
												Socket:{" "}
												<code className="font-mono break-all text-foreground">
													{statusData.transport}:{statusData.endpoint}
												</code>
												<CopyButton
													value={`${statusData.transport}:${statusData.endpoint}`}
													label="socket"
												/>
											</span>
										)}
										<span className="inline-flex items-center gap-1.5">
											Database:{" "}
											<code className="font-mono break-all text-foreground">
												{statusData.dbUrl}
											</code>
											<CopyButton value={statusData.dbUrl} label="DB path" />
										</span>
										{statusData.workspaceRoot && (
											<span className="inline-flex items-center gap-1.5">
												Workspace:{" "}
												<code className="font-mono break-all text-foreground">
													{statusData.workspaceRoot}
												</code>
												<CopyButton
													value={statusData.workspaceRoot}
													label="workspace"
												/>
											</span>
										)}
										<span>
											Started:{" "}
											<span className="text-foreground">
												{fmtDateTime(statusData.startedAt)}
											</span>
										</span>
									</div>
								) : (
									<div className="flex flex-wrap items-center gap-x-5 gap-y-1.5">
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
										{statusData.lastKnownEpoch != null && (
											<span>
												Last known epoch:{" "}
												<code className="font-mono text-foreground">
													#{statusData.lastKnownEpoch}
												</code>
											</span>
										)}
										{statusData.lastKnownControllerId && (
											<span className="inline-flex items-center gap-1.5">
												Last runner ID:{" "}
												<code className="font-mono text-foreground">
													{statusData.lastKnownControllerId}
												</code>
												<CopyButton
													value={statusData.lastKnownControllerId}
													label="runner ID"
												/>
											</span>
										)}
										{statusData.staleInfoFile && (
											<span>
												Stale runtime lockfile detected (clears on next start)
											</span>
										)}
									</div>
								)}
							</div>
						</CollapsibleContent>
					</Card>
				</Collapsible>
			)}

			<Tabs
				value={tab}
				onChange={(next) => {
					setParams(next === "logs" ? {} : { tab: next }, { replace: true });
				}}
				items={[
					{
						id: "logs",
						label: "Activity Log",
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
											setPausedLogsSnapshot(null);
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
											setPausedLogsSnapshot(null);
											setLogSearch(v);
											setLogPage(1);
										}}
										placeholder="Search message, action, run, task, details…"
										ariaLabel="Search activity logs"
									/>
									{jobFilterId && (
										<Badge
											variant="outline"
											className={cn(
												"h-7 gap-1.5 px-2 font-mono text-xs",
												TONE_BADGE_SOFT.info,
											)}
										>
											task:{jobFilterId.slice(0, 8)}
											<button
												type="button"
												onClick={() => {
													setPausedLogsSnapshot(null);
													setJobFilterId("");
													setLogPage(1);
												}}
												className="cursor-pointer font-sans font-bold hover:text-foreground"
												aria-label="Clear task filter"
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
										showLowLevelEvents) && (
										<Button
											size="xs"
											variant="ghost"
											onClick={() => {
												setPausedLogsSnapshot(null);
												setSelectedLevels([]);
												setSelectedComponents([]);
												setSelectedEpoch("all");
												setLogSearch("");
												setJobFilterId("");
												setShowLowLevelEvents(false);
												setLogPage(1);
											}}
										>
											Reset filters
										</Button>
									)}
									<ToolbarSpacer />
									<Button
										size="xs"
										variant={isLogsPaused ? "default" : "outline"}
										aria-pressed={isLogsPaused}
										onClick={() => {
											setPausedLogsSnapshot((cur) =>
												cur ? null : (logsData ?? null),
											);
										}}
									>
										{isLogsPaused ? (
											<Play aria-hidden className="size-3" />
										) : (
											<Pause aria-hidden className="size-3" />
										)}
										{isLogsPaused
											? pendingLiveLogDelta > 0
												? `Resume live updates (+${fmtNumber(pendingLiveLogDelta)})`
												: "Resume live updates"
											: "Pause live updates"}
									</Button>
									<Button
										size="xs"
										variant={showLowLevelEvents ? "default" : "outline"}
										aria-pressed={showLowLevelEvents}
										onClick={() => setShowLowLevelEvents((cur) => !cur)}
									>
										{showLowLevelEvents ? (
											<EyeOff aria-hidden className="size-3" />
										) : (
											<Eye aria-hidden className="size-3" />
										)}
										{showLowLevelEvents
											? lowLevelEventsOnPageCount > 0
												? `Hide low-level events (${fmtNumber(lowLevelEventsOnPageCount)})`
												: "Hide low-level internal events"
											: hiddenLowLevelCount > 0
												? `Show low-level events (${fmtNumber(hiddenLowLevelCount)})`
												: "Show low-level internal events"}
									</Button>
									{epochs.length > 1 &&
										(epochs.length <= 6 ? (
											<Segmented
												ariaLabel="Filter by runner epoch"
												value={selectedEpoch}
												onChange={(v) => {
													setPausedLogsSnapshot(null);
													setSelectedEpoch(v);
													setLogPage(1);
												}}
												items={[
													{ id: "all", label: "All epochs" },
													...epochs.map((ep) => ({
														id: String(ep),
														label: `#${ep}`,
													})),
												]}
											/>
										) : (
											<select
												aria-label="Filter by runner epoch"
												value={selectedEpoch}
												onChange={(ev) => {
													setPausedLogsSnapshot(null);
													setSelectedEpoch(ev.target.value);
													setLogPage(1);
												}}
												className="h-7 rounded-md border border-border bg-card px-2 font-mono text-xs text-foreground"
											>
												<option value="all">
													All epochs ({epochs.length})
												</option>
												{epochs.map((ep) => (
													<option key={ep} value={String(ep)}>
														Epoch #{ep}
													</option>
												))}
											</select>
										))}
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
												? "No activity events recorded yet"
												: !showLowLevelEvents && hiddenLowLevelCount > 0
													? "Only low-level internal events on this page"
													: "No log entries match the active filters"
										}
										hint={
											logTotal === 0
												? "Click “Run health check” above to verify the background runner and record an inspection."
												: !showLowLevelEvents && hiddenLowLevelCount > 0
													? `${fmtCountNoun(hiddenLowLevelCount, "routine internal event")} (heartbeats, RPC pings, subprocess stdio, or routine batch checks) hidden on this page.`
													: "Adjust or reset the level, component, epoch, or search filters."
										}
										actions={
											!showLowLevelEvents && hiddenLowLevelCount > 0 ? (
												<Button
													size="xs"
													variant="outline"
													onClick={() => setShowLowLevelEvents(true)}
												>
													Show low-level events (
													{fmtNumber(hiddenLowLevelCount)})
												</Button>
											) : undefined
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
											onPageSizeChange={(next) => {
												setPausedLogsSnapshot(null);
												setLogPageSize(next);
											}}
											total={logFilteredTotal}
											onPage={(next) => {
												setPausedLogsSnapshot(null);
												setLogPage(next);
											}}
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
										Check status now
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
										hint="Asynchronous provider batches across all pipeline campaigns appear here with live request progress, status checks, and recovery actions."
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
						label: "Background Tasks",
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
										placeholder="Search task ID, pipeline, probe, run, campaign…"
										ariaLabel="Search background tasks"
									/>
									{(selectedJobPhases.length > 0 ||
										jobScope !== "all" ||
										jobSearch) && (
										<Button
											size="xs"
											variant="ghost"
											onClick={() => {
												setSelectedJobPhases([]);
												setJobScope("all");
												setJobSearch("");
												setJobPage(1);
											}}
										>
											Reset filters
										</Button>
									)}
									<ToolbarSpacer />
									<Segmented
										ariaLabel="Task scope"
										value={jobScope}
										onChange={(v) => {
											setJobScope(v as "all" | "active");
											setJobPage(1);
										}}
										items={[
											{ id: "all", label: "All tasks" },
											{ id: "active", label: "Active only" },
										]}
									/>
								</Toolbar>
								{filteredJobs.length === 0 ? (
									<StateBlock
										kind={jobsList.length === 0 ? "empty" : "no-results"}
										title={
											jobsList.length === 0
												? "No background tasks recorded"
												: "No tasks match the active filters"
										}
										hint="Every probe run, stability matrix, pipeline campaign, HITL resume, automatic batch check, and checkpoint retry managed by the background runner appears here."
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
						label: "Model Concurrency",
						count: llmRoutes.length,
						content: (
							<div className="space-y-[var(--sp-5)]">
								<Section
									title="Model Rate Limits & Active Requests"
									subtitle="Adaptive concurrency limits — automatically scales parallel requests up when healthy and slows down on provider rate limits (HTTP 429)."
								>
									{llmRoutes.length === 0 ? (
										<StateBlock
											kind="empty"
											title="No active model routes right now"
											hint="Model concurrency routes register automatically as soon as a running task sends requests to an LLM provider."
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
									title="Active Runs & Process Ownership"
									subtitle="Live worker process verification for currently executing campaigns and standalone probe runs."
								>
									{groupedRunCtrlList.length === 0 ? (
										<StateBlock
											kind="empty"
											title="No runs currently executing in a live worker process"
											hint="Active campaigns and standalone probe runs appear here while a worker process is executing live steps (runs waiting on remote provider batches consume 0 local worker processes)."
										/>
									) : (
										<DataTable
											columns={runCtrlColumns}
											rows={groupedRunCtrlList}
											rowKey={(r) => r.rowKey}
											total={groupedRunCtrlList.length}
										/>
									)}
								</Section>
							</div>
						),
					},
					{
						id: "raw",
						label: "Raw Process Output",
						content: (
							<div className="space-y-[var(--sp-3)]">
								<div className="flex items-center justify-between gap-2">
									<span className="text-xs text-secondary-foreground">
										Latest 200 stdout/stderr lines from{" "}
										<code className="font-mono text-foreground">
											.aqven/controller.log
										</code>
									</span>
									{logFileTailLines.length > 0 && (
										<CopyButton value={rawTailText} label="tail" />
									)}
								</div>
								{logFileTailLines.length === 0 ? (
									<StateBlock
										kind="empty"
										title="Process output log is empty"
										hint="Background runner console output streams to .aqven/controller.log alongside the structured SQLite activity log."
									/>
								) : (
									<pre
										ref={rawPreRef}
										onScroll={(ev) => {
											const el = ev.currentTarget;
											rawStickToBottomRef.current =
												el.scrollHeight - el.scrollTop - el.clientHeight < 48;
										}}
										className="max-h-[540px] overflow-auto rounded-lg border border-border bg-muted/40 p-3.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words"
									>
										{rawTailText}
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
						: "Activity event"
				}
				description="Structured diagnostic metadata recorded by the background runner"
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
								Runner ID: <UuidCopy uuid={inspectedEvent.controllerId} />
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
									Task: <UuidCopy uuid={inspectedEvent.jobId} />
								</div>
							)}
							{inspectedEvent.pipelineRunId && (
								<div>
									Pipeline campaign:{" "}
									<UuidCopy uuid={inspectedEvent.pipelineRunId} />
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
