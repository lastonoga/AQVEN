import {
	StatusBadge,
	TONE_BADGE_SOFT,
	TONE_BADGE_SOLID,
	TONE_SURFACE,
	TONE_TEXT,
	ToneAlert,
} from "@/components/core";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cleanHitlReason } from "@/features/shared/hitl-workbench";
import {
	activeAlertsOf,
	resolveAlertActionDescriptor,
	resolveAlertTargetHref,
	useApiMode,
	useBatchNotifications,
	useControllerStatus,
	useExecuteControllerAlertAction,
	useHitlNotifications,
	useSyncBatches,
} from "@/lib/api";
import { fmtDateTime, fmtRelativeTime } from "@/lib/format";
import { usePulseStatus } from "@/lib/pulse";
import {
	controllerAlertCodeMeta,
	controllerAlertSeverityTone,
	statusMeta,
} from "@/lib/tones";
import { cn } from "@/lib/utils";
import type {
	BatchJobSummary,
	ControllerAlertItem,
	HitlNotificationItem,
} from "@aqven/shared";
import {
	ArrowRight,
	Bell,
	Check,
	ChevronDown,
	LoaderCircle,
	RefreshCw,
	ShieldAlert,
	Wrench,
} from "lucide-react";
import { Popover } from "radix-ui";
import { useCallback, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
	BatchNotificationsSection,
	batchTargetHref,
	computeUnifiedNotificationBadgeCount,
	partitionBatchNotifications,
	readSeenTerminalBatchTokens,
	terminalBatchSeenToken,
	writeSeenTerminalBatchTokens,
} from "./batch-notifications-dropdown";
import { restoreFocusToTrigger } from "./probe-validation";

function notificationTargetHref(item: HitlNotificationItem): string {
	if (item.pipelineRunId) {
		const params = new URLSearchParams({ tab: "hitl" });
		if (item.itemKey) params.set("item", item.itemKey);
		return `/pipeline-runs/${encodeURIComponent(item.pipelineRunId)}?${params.toString()}`;
	}
	return `/runs/${encodeURIComponent(item.runId)}?tab=hitl`;
}

export function ControllerAlertsNotificationSection({
	alerts,
	actingIncidentKey,
	disabled,
	onOpenTarget,
	onExecuteAction,
}: {
	alerts: readonly ControllerAlertItem[];
	actingIncidentKey: string | null;
	disabled: boolean;
	onOpenTarget: (to: string) => void;
	onExecuteAction: (alert: ControllerAlertItem) => void;
}) {
	if (alerts.length === 0) return null;

	return (
		<div className="space-y-1.5">
			<div className="flex items-center justify-between px-0.5">
				<span className="inline-flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-secondary-foreground uppercase">
					<ShieldAlert className={cn("size-3", TONE_TEXT.error)} aria-hidden />
					System & Campaign Alerts ({alerts.length})
				</span>
			</div>
			<ul className="m-0 list-none space-y-2 p-0">
				{alerts.map((alert) => {
					const sevTone = controllerAlertSeverityTone(alert.severity);
					const codeMeta = controllerAlertCodeMeta(alert.code);
					const target = resolveAlertTargetHref(alert);
					const actionDesc = resolveAlertActionDescriptor(alert);
					const isActing = actingIncidentKey === alert.incidentKey;
					return (
						<li
							key={alert.incidentKey}
							className={cn(
								"flex flex-col gap-1.5 rounded-md border p-2.5",
								TONE_SURFACE[sevTone],
							)}
						>
							<div className="flex items-center justify-between gap-2">
								<div className="flex min-w-0 flex-wrap items-center gap-1">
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
								<span className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">
									{fmtRelativeTime(alert.updatedAt || alert.detectedAt)}
								</span>
							</div>

							<p className="text-[11px] leading-relaxed font-medium text-foreground">
								{alert.summary}
							</p>

							{(alert.autoHealingAction || alert.suggestedAction) && (
								<div className="space-y-0.5 text-[10px] text-secondary-foreground">
									{alert.autoHealingAction && (
										<div>Auto-healing: {alert.autoHealingAction}</div>
									)}
									{alert.suggestedAction && (
										<div>Suggested: {alert.suggestedAction}</div>
									)}
								</div>
							)}

							<div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
								{actionDesc ? (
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
								) : (
									<span />
								)}
								<Button
									size="xs"
									variant="outline"
									onClick={() => onOpenTarget(target.to)}
								>
									{target.label}
									<ArrowRight className="size-3" aria-hidden />
								</Button>
							</div>
						</li>
					);
				})}
			</ul>
		</div>
	);
}

/**
 * Unified Global Notifications center mounted in AppShell's sticky header:
 * combines System & Campaign Alerts, Human-in-the-Loop (Action Required)
 * checkpoints, and Asynchronous Provider Batch Jobs under a single header bell.
 */
export function HitlNotificationsDropdown() {
	const pulse = usePulseStatus();
	const [open, setOpen] = useState(false);
	const pulseCriticalAlerts = Math.max(0, pulse.active?.criticalAlerts ?? 0);
	const pulseWarningAlerts = Math.max(0, pulse.active?.warningAlerts ?? 0);
	const pulseAlertCount = pulseCriticalAlerts + pulseWarningAlerts;

	const controllerStatus = useControllerStatus({
		silenceMs: Number.POSITIVE_INFINITY,
		enabled: open || pulseAlertCount > 0,
	});
	const hitlNotifications = useHitlNotifications({
		silenceMs: Number.POSITIVE_INFINITY,
	});
	const batchNotifications = useBatchNotifications({
		silenceMs: Number.POSITIVE_INFINITY,
	});
	const sync = useSyncBatches();
	const alertExecutor = useExecuteControllerAlertAction();
	const mode = useApiMode();
	const navigate = useNavigate();
	const [seenTokens, setSeenTokens] = useState<Set<string>>(() =>
		readSeenTerminalBatchTokens(),
	);
	const triggerRef = useRef<HTMLButtonElement>(null);

	const activeAlerts = useMemo(
		() => activeAlertsOf(controllerStatus.data?.alerts),
		[controllerStatus.data?.alerts],
	);
	const loadedCriticalWarningCount = useMemo(
		() =>
			activeAlerts.filter((a) => {
				const t = controllerAlertSeverityTone(a.severity);
				return t === "error" || t === "warning";
			}).length,
		[activeAlerts],
	);
	const alertBadgeCount =
		controllerStatus.data != null
			? loadedCriticalWarningCount
			: pulseAlertCount;

	const hitlItems = hitlNotifications.data?.items ?? [];
	const hitlCount = hitlNotifications.data?.totalPending ?? 0;

	const batchItems = batchNotifications.data?.items ?? [];
	const { activeBatches, unreadTerminalBatches, readTerminalBatches } = useMemo(
		() => partitionBatchNotifications(batchItems, seenTokens),
		[batchItems, seenTokens],
	);

	const totalBadgeCount = computeUnifiedNotificationBadgeCount({
		activeAlerts: alertBadgeCount,
		pendingHitl: hitlCount,
		activeBatches: activeBatches.length,
		unreadTerminalBatches: unreadTerminalBatches.length,
	});

	const hasCriticalAttention =
		pulseCriticalAlerts > 0 ||
		activeAlerts.some(
			(a) => controllerAlertSeverityTone(a.severity) === "error",
		);
	const hasUrgentAttention =
		hasCriticalAttention ||
		alertBadgeCount > 0 ||
		hitlCount > 0 ||
		unreadTerminalBatches.some((b) => {
			if (b.canRetry === false) return false;
			const tone = statusMeta("batchJob", b.status).tone;
			return tone === "error" || tone === "warning";
		});
	const hasAnyBadge = totalBadgeCount > 0;
	const bellTone = hasCriticalAttention
		? "error"
		: hasUrgentAttention
			? "warning"
			: "info";

	const markBatchRead = useCallback((batch: BatchJobSummary) => {
		setSeenTokens((prev) => {
			const token = terminalBatchSeenToken(batch);
			if (prev.has(token)) return prev;
			const next = new Set(prev);
			next.add(token);
			return writeSeenTerminalBatchTokens(next);
		});
	}, []);

	const markAllTerminalBatchesRead = useCallback(() => {
		setSeenTokens((prev) => {
			const next = new Set(prev);
			for (const b of unreadTerminalBatches) {
				next.add(terminalBatchSeenToken(b));
			}
			return writeSeenTerminalBatchTokens(next);
		});
	}, [unreadTerminalBatches]);

	const handleOpenBatch = useCallback(
		(batch: BatchJobSummary) => {
			if (!statusMeta("batchJob", batch.status).live) {
				markBatchRead(batch);
			}
			setOpen(false);
			navigate(batchTargetHref(batch));
		},
		[markBatchRead, navigate],
	);

	const handleRefreshAll = useCallback(() => {
		controllerStatus.reload();
		hitlNotifications.reload();
		batchNotifications.reload();
	}, [controllerStatus, hitlNotifications, batchNotifications]);

	const isRefreshing =
		controllerStatus.loading ||
		controllerStatus.refreshing ||
		hitlNotifications.loading ||
		hitlNotifications.refreshing ||
		batchNotifications.loading ||
		batchNotifications.refreshing;

	const combinedError =
		hitlNotifications.error ??
		batchNotifications.error ??
		controllerStatus.error;
	const isEmpty =
		activeAlerts.length === 0 &&
		hitlItems.length === 0 &&
		activeBatches.length === 0 &&
		unreadTerminalBatches.length === 0 &&
		readTerminalBatches.length === 0;

	return (
		<Popover.Root open={open} onOpenChange={setOpen}>
			<Popover.Trigger asChild>
				<button
					ref={triggerRef}
					type="button"
					aria-label={
						hasAnyBadge
							? `Notifications: ${alertBadgeCount} alerts, ${hitlCount} human decisions, ${activeBatches.length} active batches, ${unreadTerminalBatches.length} completed batch updates`
							: "Notifications: no active alerts, pending decisions, or active batches"
					}
					className={cn(
						"inline-flex cursor-pointer items-center gap-1.5 rounded-sm px-1 py-0.5 text-[11px] whitespace-nowrap outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
						hasAnyBadge
							? TONE_TEXT[bellTone]
							: "text-secondary-foreground hover:text-foreground",
					)}
				>
					<Bell
						aria-hidden
						className={cn(
							"size-3.5 flex-none",
							hasAnyBadge ? TONE_TEXT[bellTone] : "text-muted-foreground",
						)}
					/>
					{hasAnyBadge ? (
						<span
							className={cn(
								"inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 font-mono text-[10px] font-semibold tabular-nums",
								TONE_BADGE_SOLID[bellTone],
							)}
						>
							{totalBadgeCount}
						</span>
					) : (
						<span className="font-mono text-[10px] text-muted-foreground tabular-nums">
							0
						</span>
					)}
					<ChevronDown
						aria-hidden
						className={cn(
							"size-3 text-muted-foreground transition-transform",
							open && "rotate-180",
						)}
					/>
				</button>
			</Popover.Trigger>

			<Popover.Portal>
				<Popover.Content
					align="end"
					sideOffset={7}
					collisionPadding={12}
					onCloseAutoFocus={(event) => {
						event.preventDefault();
						restoreFocusToTrigger(triggerRef.current);
					}}
					className="z-50 flex max-h-[78vh] w-[calc(100vw-2rem)] max-w-[480px] flex-col overflow-hidden rounded-lg border border-input bg-popover text-popover-foreground shadow-xl outline-none data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0"
				>
					<div className="flex items-start justify-between gap-2 border-b border-border px-3.5 py-2.5">
						<div className="min-w-0">
							<Popover.Title className="flex flex-wrap items-center gap-1.5 text-[13px] font-semibold">
								<span>Notifications</span>
								{alertBadgeCount > 0 && (
									<Badge
										variant="outline"
										className={cn(
											"h-4 px-1.5 font-mono text-[10px] tabular-nums",
											hasCriticalAttention
												? TONE_BADGE_SOFT.error
												: TONE_BADGE_SOFT.warning,
										)}
									>
										{alertBadgeCount}{" "}
										{alertBadgeCount === 1 ? "alert" : "alerts"}
									</Badge>
								)}
								{hitlCount > 0 && (
									<Badge
										variant="outline"
										className={cn(
											"h-4 px-1.5 font-mono text-[10px] tabular-nums",
											TONE_BADGE_SOFT.warning,
										)}
									>
										{hitlCount} HITL
									</Badge>
								)}
								{activeBatches.length > 0 && (
									<Badge
										variant="outline"
										className={cn(
											"h-4 px-1.5 font-mono text-[10px] tabular-nums",
											TONE_BADGE_SOFT.info,
										)}
									>
										{activeBatches.length} active
									</Badge>
								)}
								{unreadTerminalBatches.length > 0 && (
									<Badge
										variant="outline"
										className={cn(
											"h-4 px-1.5 font-mono text-[10px] tabular-nums",
											TONE_BADGE_SOFT.success,
										)}
									>
										{unreadTerminalBatches.length} new
									</Badge>
								)}
							</Popover.Title>
							<Popover.Description className="mt-0.5 text-[11px] text-secondary-foreground">
								Watchdog alerts, HITL checkpoints & asynchronous provider
								batches
							</Popover.Description>
						</div>

						<div className="flex shrink-0 items-center gap-1">
							{mode === "live" &&
								(activeBatches.length > 0 || batchItems.length > 0) && (
									<Button
										size="xs"
										variant="outline"
										disabled={sync.pending}
										onClick={() => {
											void sync
												.syncBatches({ resumeWaitingPipelines: true })
												.then(() => handleRefreshAll());
										}}
									>
										{sync.pending ? (
											<LoaderCircle
												className="size-3 animate-spin"
												aria-hidden
											/>
										) : (
											<RefreshCw className="size-3" aria-hidden />
										)}
										Sync batches
									</Button>
								)}
							<Button
								size="xs"
								variant="ghost"
								onClick={handleRefreshAll}
								aria-label="Refresh notifications"
							>
								{isRefreshing ? (
									<LoaderCircle
										className="size-3.5 animate-spin text-info"
										aria-hidden
									/>
								) : (
									<RefreshCw className="size-3.5" aria-hidden />
								)}
							</Button>
						</div>
					</div>

					<div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-2.5">
						{sync.error && (
							<ToneAlert tone="error" title="Batch sync failed">
								{sync.error.message}
							</ToneAlert>
						)}
						{alertExecutor.error && (
							<ToneAlert tone="error" title="Alert recovery action failed">
								{alertExecutor.error.message}
							</ToneAlert>
						)}

						{combinedError ? (
							<ToneAlert tone="error" title="Could not load notifications">
								{combinedError.message}
							</ToneAlert>
						) : isEmpty ? (
							<div className="flex items-start gap-2.5 rounded-md border border-dashed border-border px-3 py-3 text-xs text-secondary-foreground">
								<Check
									className="mt-0.5 size-3.5 shrink-0 text-success"
									aria-hidden
								/>
								<div>
									<div className="font-medium text-foreground">
										All caught up
									</div>
									<p className="mt-0.5 text-[11px] text-muted-foreground">
										{mode === "mocks"
											? "Mock mode — connect the live runtime API to receive system alerts, HITL, and provider batch updates."
											: "No active system incidents, suspended HITL workflows, or active provider batches."}
									</p>
								</div>
							</div>
						) : (
							<>
								<ControllerAlertsNotificationSection
									alerts={activeAlerts}
									actingIncidentKey={alertExecutor.actingIncidentKey}
									disabled={alertExecutor.pending || mode === "mocks"}
									onOpenTarget={(to) => {
										setOpen(false);
										navigate(to);
									}}
									onExecuteAction={(alert) => {
										void alertExecutor
											.executeAlertAction(alert)
											.then(() => handleRefreshAll());
									}}
								/>

								{hitlItems.length > 0 && (
									<div className="space-y-1.5">
										<div className="px-0.5 text-[11px] font-semibold tracking-wide text-secondary-foreground uppercase">
											Human-in-the-loop · Action Required ({hitlItems.length})
										</div>
										<ul className="m-0 list-none space-y-2 p-0">
											{hitlItems.map((item) => {
												const targetHref = notificationTargetHref(item);
												const displayTitle =
													item.itemLabel ??
													item.itemKey ??
													`${item.probeId} · ${item.shortRunId}`;
												return (
													<li key={item.runId}>
														<button
															type="button"
															onClick={() => {
																setOpen(false);
																navigate(targetHref);
															}}
															className="group flex w-full cursor-pointer flex-col gap-1.5 rounded-md border border-border bg-card p-2.5 text-left transition-colors hover:border-warning/60 hover:bg-secondary/35 focus-visible:ring-2 focus-visible:ring-ring"
														>
															<div className="flex items-start justify-between gap-2">
																<span className="line-clamp-1 text-xs font-semibold text-foreground group-hover:text-accent">
																	{displayTitle}
																</span>
																<span className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">
																	{fmtDateTime(item.suspendedAt)}
																</span>
															</div>

															<div className="flex flex-wrap items-center gap-1">
																<Badge
																	variant="outline"
																	className={cn(
																		"h-4 px-1.5 font-mono text-[10px]",
																		TONE_BADGE_SOFT.info,
																	)}
																>
																	{item.pipelineId ?? item.probeId}
																</Badge>
																{item.stageId && (
																	<Badge
																		variant="outline"
																		className={cn(
																			"h-4 px-1.5 font-mono text-[10px]",
																			TONE_BADGE_SOFT.neutral,
																		)}
																	>
																		{item.stageId}
																	</Badge>
																)}
																{item.reasonCode && (
																	<Badge
																		variant="outline"
																		className={cn(
																			"h-4 px-1.5 font-mono text-[10px]",
																			TONE_BADGE_SOFT.warning,
																		)}
																	>
																		{item.reasonCode}
																	</Badge>
																)}
															</div>

															<p className="line-clamp-2 text-[11px] leading-relaxed text-secondary-foreground">
																{cleanHitlReason(item.reason)}
															</p>

															<div className="flex items-center justify-between pt-0.5 text-[11px] font-medium text-accent">
																<span>
																	Review & decide (
																	{item.availableActions.length}{" "}
																	{item.availableActions.length === 1
																		? "option"
																		: "options"}
																	)
																</span>
																<ArrowRight className="size-3" aria-hidden />
															</div>
														</button>
													</li>
												);
											})}
										</ul>
									</div>
								)}

								<BatchNotificationsSection
									activeBatches={activeBatches}
									unreadTerminalBatches={unreadTerminalBatches}
									readTerminalBatches={readTerminalBatches}
									onOpenBatch={handleOpenBatch}
									onDismissTerminal={markBatchRead}
									onMarkAllTerminalRead={markAllTerminalBatchesRead}
								/>
							</>
						)}
					</div>

					{!isEmpty && (
						<div className="flex items-center justify-between border-t border-border bg-card/50 px-3.5 py-2">
							<span className="text-[11px] text-muted-foreground">
								Auto-refreshes live
							</span>
							<div className="flex items-center gap-1.5">
								{activeAlerts.length > 0 && (
									<Popover.Close asChild>
										<Button
											size="xs"
											variant="outline"
											onClick={() => navigate("/system")}
										>
											System
										</Button>
									</Popover.Close>
								)}
								<Popover.Close asChild>
									<Button
										size="xs"
										variant="outline"
										onClick={() => navigate("/pipelines")}
									>
										All pipelines
										<ArrowRight className="size-3" aria-hidden />
									</Button>
								</Popover.Close>
							</div>
						</div>
					)}
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}
