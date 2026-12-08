import {
	TONE_BADGE_SOFT,
	TONE_BADGE_SOLID,
	TONE_TEXT,
	ToneAlert,
} from "@/components/core";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cleanHitlReason } from "@/features/shared/hitl-workbench";
import {
	useApiMode,
	useBatchNotifications,
	useHitlNotifications,
	useSyncBatches,
} from "@/lib/api";
import { fmtDateTime } from "@/lib/format";
import { statusMeta } from "@/lib/tones";
import { cn } from "@/lib/utils";
import type { BatchJobSummary, HitlNotificationItem } from "@aqven/shared";
import {
	ArrowRight,
	Bell,
	Check,
	ChevronDown,
	LoaderCircle,
	RefreshCw,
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

/**
 * Unified Global Notifications center mounted in AppShell's sticky header:
 * combines Human-in-the-Loop (Action Required) checkpoints and Asynchronous
 * Provider Batch Jobs (In Progress & Completed) under a single header bell.
 */
export function HitlNotificationsDropdown() {
	const hitlNotifications = useHitlNotifications({
		silenceMs: Number.POSITIVE_INFINITY,
	});
	const batchNotifications = useBatchNotifications({
		silenceMs: Number.POSITIVE_INFINITY,
	});
	const sync = useSyncBatches();
	const mode = useApiMode();
	const navigate = useNavigate();
	const [open, setOpen] = useState(false);
	const [seenTokens, setSeenTokens] = useState<Set<string>>(() =>
		readSeenTerminalBatchTokens(),
	);
	const triggerRef = useRef<HTMLButtonElement>(null);

	const hitlItems = hitlNotifications.data?.items ?? [];
	const hitlCount = hitlNotifications.data?.totalPending ?? 0;

	const batchItems = batchNotifications.data?.items ?? [];
	const { activeBatches, unreadTerminalBatches, readTerminalBatches } = useMemo(
		() => partitionBatchNotifications(batchItems, seenTokens),
		[batchItems, seenTokens],
	);

	const totalBadgeCount = computeUnifiedNotificationBadgeCount({
		pendingHitl: hitlCount,
		activeBatches: activeBatches.length,
		unreadTerminalBatches: unreadTerminalBatches.length,
	});

	const hasUrgentAttention =
		hitlCount > 0 ||
		unreadTerminalBatches.some((b) => {
			if (b.canRetry === false) return false;
			const tone = statusMeta("batchJob", b.status).tone;
			return tone === "error" || tone === "warning";
		});
	const hasAnyBadge = totalBadgeCount > 0;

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
		hitlNotifications.reload();
		batchNotifications.reload();
	}, [hitlNotifications, batchNotifications]);

	const isRefreshing =
		hitlNotifications.loading ||
		hitlNotifications.refreshing ||
		batchNotifications.loading ||
		batchNotifications.refreshing;

	const combinedError = hitlNotifications.error ?? batchNotifications.error;
	const isEmpty =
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
							? `Notifications: ${hitlCount} human decisions, ${activeBatches.length} active batches, ${unreadTerminalBatches.length} completed batch updates`
							: "Notifications: no pending decisions or active batches"
					}
					className={cn(
						"inline-flex cursor-pointer items-center gap-1.5 rounded-sm px-1 py-0.5 text-[11px] whitespace-nowrap outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
						hasUrgentAttention
							? TONE_TEXT.warning
							: hasAnyBadge
								? TONE_TEXT.info
								: "text-secondary-foreground hover:text-foreground",
					)}
				>
					<Bell
						aria-hidden
						className={cn(
							"size-3.5 flex-none",
							hasUrgentAttention
								? TONE_TEXT.warning
								: hasAnyBadge
									? TONE_TEXT.info
									: "text-muted-foreground",
						)}
					/>
					{hasAnyBadge ? (
						<span
							className={cn(
								"inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 font-mono text-[10px] font-semibold tabular-nums",
								hasUrgentAttention
									? TONE_BADGE_SOLID.warning
									: TONE_BADGE_SOLID.info,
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
								Human-in-the-loop checkpoints & asynchronous provider batches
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
										className="h-6 px-2 text-[11px]"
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
								className="h-6 px-1.5"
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
											? "Mock mode — connect the live runtime API to receive HITL and provider batch alerts."
											: "No workflows are suspended for human review and no active or recent provider batches."}
									</p>
								</div>
							</div>
						) : (
							<>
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
					)}
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}
