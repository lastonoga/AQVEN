import {
	Meter,
	StatusBadge,
	TONE_BADGE_SOFT,
	TONE_SURFACE,
	TONE_TEXT,
} from "@/components/core";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { fmtRelativeTime, fmtUsd } from "@/lib/format";
import { humanizeTechnicalError } from "@/lib/humanize-error";
import { isActiveBatchStatus, statusMeta } from "@/lib/tones";
import { cn } from "@/lib/utils";
import type { BatchJobStatus } from "@aqven/db/enums";
import type { BatchJobSummary, Tone } from "@aqven/shared";
import { ArrowRight, CheckCheck, Layers, X } from "lucide-react";

export const SEEN_TERMINAL_BATCHES_STORAGE_KEY = "aqven:seen-terminal-batches";
const MAX_STORED_SEEN_TOKENS = 200;

export function terminalBatchSeenToken(
	batch: Pick<BatchJobSummary, "batchJobId" | "status">,
): string {
	return `${batch.batchJobId}:${batch.status}`;
}

function defaultBrowserStorage(): Storage | null {
	try {
		if (typeof window !== "undefined" && window.localStorage) {
			return window.localStorage;
		}
	} catch {
		// Restricted iframe or SSR environment
	}
	return null;
}

export function readSeenTerminalBatchTokens(
	storage: Pick<Storage, "getItem"> | null = defaultBrowserStorage(),
): Set<string> {
	if (!storage) return new Set();
	try {
		const raw = storage.getItem(SEEN_TERMINAL_BATCHES_STORAGE_KEY);
		if (!raw) return new Set();
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed)) return new Set();
		return new Set(
			parsed
				.filter(
					(item): item is string => typeof item === "string" && item.length > 0,
				)
				.slice(-MAX_STORED_SEEN_TOKENS),
		);
	} catch {
		return new Set();
	}
}

export function writeSeenTerminalBatchTokens(
	tokens: Iterable<string>,
	storage: Pick<Storage, "setItem"> | null = defaultBrowserStorage(),
): Set<string> {
	const deduped = [...new Set(tokens)].slice(-MAX_STORED_SEEN_TOKENS);
	if (storage) {
		try {
			storage.setItem(
				SEEN_TERMINAL_BATCHES_STORAGE_KEY,
				JSON.stringify(deduped),
			);
		} catch {
			// Ignore quota errors
		}
	}
	return new Set(deduped);
}

export function computeBatchProgress(
	batch: Pick<
		BatchJobSummary,
		"totalRequests" | "completedRequests" | "failedRequests"
	>,
): {
	completed: number;
	failed: number;
	settled: number;
	total: number;
	pct: number;
	settledPct: number;
} {
	const total = Math.max(0, batch.totalRequests);
	const completed = Math.max(0, batch.completedRequests);
	const failed = Math.max(0, batch.failedRequests);
	const settled =
		total > 0 ? Math.min(total, completed + failed) : completed + failed;
	const pct =
		total > 0
			? Math.min(100, Math.max(0, Math.round((completed / total) * 100)))
			: 0;
	const settledPct =
		total > 0
			? Math.min(100, Math.max(0, Math.round((settled / total) * 100)))
			: 0;
	return { completed, failed, settled, total, pct, settledPct };
}

export function formatBytesCompact(bytes: number | null | undefined): string {
	if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return "—";
	if (bytes < 1024) return `${Math.round(bytes)} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	if (bytes < 1024 * 1024 * 1024) {
		return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
	}
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/**
 * Human-readable elapsed duration for asynchronous batch jobs (seconds → minutes → hours),
 * avoiding "7200.0s" when remote batches run over a multi-hour window.
 */
export function formatBatchElapsed(
	startIso: string | null | undefined,
	endIso?: string | null,
	nowMs: number = Date.now(),
): string | null {
	if (!startIso) return null;
	const start = Date.parse(startIso);
	if (!Number.isFinite(start)) return null;
	const end = endIso ? Date.parse(endIso) : nowMs;
	if (!Number.isFinite(end)) return null;
	const sec = Math.max(0, Math.round((end - start) / 1000));
	if (sec < 60) return `${sec}s`;
	const min = Math.floor(sec / 60);
	const remSec = sec % 60;
	if (min < 60) return remSec > 0 ? `${min}m ${remSec}s` : `${min}m`;
	const hr = Math.floor(min / 60);
	const remMin = min % 60;
	return remMin > 0 ? `${hr}h ${remMin}m` : `${hr}h`;
}

/**
 * Compact display for provider external batch IDs — handles short IDs ("batch_abc123")
 * and full cloud resource URIs ("projects/.../locations/.../batchPredictionJobs/987654")
 * without overflowing table cells.
 */
export function compactExternalBatchId(
	externalId: string | null | undefined,
): string | null {
	if (!externalId) return null;
	const trimmed = externalId.trim();
	if (!trimmed) return null;
	if (trimmed.includes("/")) {
		const segments = trimmed.split("/").filter(Boolean);
		const tail = segments[segments.length - 1];
		if (tail && tail.length >= 4) return tail;
	}
	if (trimmed.length > 28) {
		return `${trimmed.slice(0, 14)}…${trimmed.slice(-8)}`;
	}
	return trimmed;
}

export function partitionBatchNotifications(
	items: readonly BatchJobSummary[],
	seenTokens: ReadonlySet<string>,
): {
	activeBatches: BatchJobSummary[];
	unreadTerminalBatches: BatchJobSummary[];
	readTerminalBatches: BatchJobSummary[];
} {
	const activeBatches: BatchJobSummary[] = [];
	const unreadTerminalBatches: BatchJobSummary[] = [];
	const readTerminalBatches: BatchJobSummary[] = [];

	for (const batch of items) {
		if (isActiveBatchStatus(batch.status)) {
			activeBatches.push(batch);
		} else if (seenTokens.has(terminalBatchSeenToken(batch))) {
			readTerminalBatches.push(batch);
		} else {
			unreadTerminalBatches.push(batch);
		}
	}

	return { activeBatches, unreadTerminalBatches, readTerminalBatches };
}

export function computeUnifiedNotificationBadgeCount(input: {
	pendingHitl: number;
	activeBatches: number;
	unreadTerminalBatches: number;
	activeAlerts?: number;
}): number {
	return (
		Math.max(0, input.activeAlerts ?? 0) +
		Math.max(0, input.pendingHitl) +
		Math.max(0, input.activeBatches) +
		Math.max(0, input.unreadTerminalBatches)
	);
}

export function terminalBatchHeadline(
	status: BatchJobStatus,
	canRetry?: boolean,
): {
	title: string;
	tone: Tone;
} {
	const meta = statusMeta("batchJob", status);
	if (status === "completed") {
		return { title: "Batch completed · Pipeline updated", tone: "success" };
	}
	if (status === "failed") {
		if (canRetry === false) {
			return {
				title: "Batch failed · Replaced by retry",
				tone: "neutral",
			};
		}
		return {
			title: "Batch failed · Action required",
			tone: "error",
		};
	}
	if (status === "expired") {
		if (canRetry === false) {
			return {
				title: "Batch expired · Replaced by retry",
				tone: "neutral",
			};
		}
		return {
			title: "Batch expired · Check remaining requests",
			tone: "warning",
		};
	}
	return { title: `Batch ${meta.label.toLowerCase()}`, tone: meta.tone };
}

export function batchTargetHref(
	batch: Pick<BatchJobSummary, "pipelineRunId">,
): string {
	return `/pipeline-runs/${encodeURIComponent(batch.pipelineRunId)}?tab=batches`;
}

export function BatchNotificationsSection({
	activeBatches,
	unreadTerminalBatches,
	readTerminalBatches,
	onOpenBatch,
	onDismissTerminal,
	onMarkAllTerminalRead,
}: {
	activeBatches: readonly BatchJobSummary[];
	unreadTerminalBatches: readonly BatchJobSummary[];
	readTerminalBatches: readonly BatchJobSummary[];
	onOpenBatch: (batch: BatchJobSummary) => void;
	onDismissTerminal: (batch: BatchJobSummary) => void;
	onMarkAllTerminalRead: () => void;
}) {
	const terminalBatches = [
		...unreadTerminalBatches.map((batch) => ({ batch, unread: true })),
		...readTerminalBatches.map((batch) => ({ batch, unread: false })),
	];

	if (activeBatches.length === 0 && terminalBatches.length === 0) {
		return null;
	}

	return (
		<div className="space-y-2.5">
			{activeBatches.length > 0 && (
				<div className="space-y-1.5">
					<div className="flex items-center justify-between px-0.5">
						<span className="inline-flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-secondary-foreground uppercase">
							<Layers className={cn("size-3", TONE_TEXT.info)} aria-hidden />
							Batch Jobs In Progress ({activeBatches.length})
						</span>
					</div>
					<ul className="m-0 list-none space-y-2 p-0">
						{activeBatches.map((batch) => {
							const progress = computeBatchProgress(batch);
							const humanizedError = batch.error
								? humanizeTechnicalError(batch.error)
								: null;
							return (
								<li
									key={batch.batchJobId}
									className="flex flex-col gap-1 rounded-md border border-border bg-card p-2.5 transition-colors hover:border-info/60 hover:bg-secondary/35"
								>
									<button
										type="button"
										onClick={() => onOpenBatch(batch)}
										className="group flex w-full cursor-pointer flex-col gap-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
									>
										<div className="flex items-center justify-between gap-2">
											<span className="line-clamp-1 font-mono text-xs font-semibold text-foreground group-hover:text-accent">
												{batch.pipelineId} · {batch.stageId}
											</span>
											<StatusBadge
												domain="batchJob"
												value={batch.status}
												size="xs"
												soft
											/>
										</div>

										<div className="flex flex-wrap items-center gap-1">
											<Badge
												variant="outline"
												className={cn(
													"h-4 px-1.5 font-mono text-[10px]",
													TONE_BADGE_SOFT.info,
												)}
											>
												Batch #{batch.waveIndex}
											</Badge>
											<Badge
												variant="outline"
												className={cn(
													"h-4 px-1.5 font-mono text-[10px]",
													TONE_BADGE_SOFT.neutral,
												)}
											>
												{batch.transportId}
											</Badge>
											<span className="truncate font-mono text-[10px] text-muted-foreground">
												{batch.batchModelId || batch.modelRequested}
											</span>
										</div>

										<div className="pt-0.5">
											<div className="flex items-center justify-between text-[10px] tabular-nums">
												<span className="font-mono text-secondary-foreground">
													{progress.completed}/{progress.total} requests
													{progress.failed > 0 && (
														<span className={cn("ml-1", TONE_TEXT.error)}>
															({progress.failed} failed)
														</span>
													)}
												</span>
												<span className="font-mono font-medium text-foreground">
													{progress.pct}%
												</span>
											</div>
											<Meter
												value={progress.total > 0 ? progress.settled : null}
												max={Math.max(1, progress.total)}
												tone="info"
												className="mt-1 h-1.5"
												label={`${progress.completed} of ${progress.total} requests`}
											/>
										</div>

										{humanizedError && (
											<div
												title={batch.error ?? undefined}
												className={cn(
													"rounded border border-warning/30 bg-warning/5 px-2 py-1 text-[11px] font-medium leading-snug break-words",
													TONE_TEXT.warning,
												)}
											>
												{humanizedError.headline}
											</div>
										)}

										<div className="flex items-center justify-between pt-0.5 text-[11px] font-medium text-accent">
											<span>Open batch monitor</span>
											<ArrowRight className="size-3" aria-hidden />
										</div>
									</button>
									{humanizedError?.showTechnicalDetails &&
										humanizedError.raw && (
											<details className="px-0.5">
												<summary className="cursor-pointer select-none text-[10px] font-medium text-secondary-foreground hover:text-foreground">
													Technical details
												</summary>
												<div className="mt-1 rounded border border-border/70 bg-background/80 px-2 py-1 font-mono text-[10px] leading-relaxed break-words text-secondary-foreground">
													{humanizedError.raw}
												</div>
											</details>
										)}
								</li>
							);
						})}
					</ul>
				</div>
			)}

			{terminalBatches.length > 0 && (
				<div className="space-y-1.5">
					<div className="flex items-center justify-between px-0.5">
						<span className="inline-flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-secondary-foreground uppercase">
							Recent Batch Updates ({terminalBatches.length})
						</span>
						{unreadTerminalBatches.length > 0 && (
							<Button
								size="xs"
								variant="ghost"
								onClick={onMarkAllTerminalRead}
								className="h-5 gap-1 px-1.5 text-[10px] text-muted-foreground hover:text-foreground"
							>
								<CheckCheck className="size-3" aria-hidden />
								Mark all read
							</Button>
						)}
					</div>
					<ul className="m-0 list-none space-y-1.5 p-0">
						{terminalBatches.map(({ batch, unread }) => {
							const headline = terminalBatchHeadline(
								batch.status,
								batch.canRetry,
							);
							const progress = computeBatchProgress(batch);
							const cost = batch.actualCostUsd ?? batch.estimatedCostUsd;
							const humanizedError = batch.error
								? humanizeTechnicalError(batch.error)
								: null;
							return (
								<li
									key={`${batch.batchJobId}:${batch.status}`}
									className={cn(
										"flex flex-col gap-1 rounded-md border p-2 transition-colors",
										unread
											? TONE_SURFACE[headline.tone]
											: "border-border bg-card/60 opacity-80",
									)}
								>
									<div className="flex items-start gap-1.5">
										<button
											type="button"
											onClick={() => onOpenBatch(batch)}
											className="group flex min-w-0 flex-1 cursor-pointer flex-col gap-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
										>
											<div className="flex items-center justify-between gap-2">
												<span className="inline-flex min-w-0 items-center gap-1.5 text-xs font-semibold text-foreground group-hover:text-accent">
													{unread && (
														<span
															aria-label="Unread"
															className="size-1.5 shrink-0 rounded-full bg-info"
														/>
													)}
													<span className="truncate">{headline.title}</span>
												</span>
												<span className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">
													{fmtRelativeTime(
														batch.completedAt ?? batch.createdAt,
													)}
												</span>
											</div>

											<div className="flex flex-wrap items-center gap-1">
												<StatusBadge
													domain="batchJob"
													value={batch.status}
													size="xs"
													soft
												/>
												<span className="truncate font-mono text-[11px] text-foreground">
													{batch.pipelineId} · {batch.stageId}
												</span>
												<Badge
													variant="outline"
													className={cn(
														"h-4 px-1.5 font-mono text-[10px]",
														TONE_BADGE_SOFT.neutral,
													)}
												>
													Batch #{batch.waveIndex}
												</Badge>
												{batch.providerPin && (
													<Badge
														variant="outline"
														className={cn(
															"h-4 px-1.5 font-mono text-[10px]",
															TONE_BADGE_SOFT.neutral,
														)}
													>
														pin:{batch.providerPin}
													</Badge>
												)}
											</div>

											{humanizedError && (
												<div
													title={batch.error ?? undefined}
													className={cn(
														"space-y-0.5 rounded border px-2 py-1 text-[11px] leading-snug break-words",
														batch.canRetry === false
															? "border-border bg-muted/50 text-muted-foreground"
															: cn(
																	"border-error/25 bg-error/5",
																	TONE_TEXT.error,
																),
													)}
												>
													<div className="font-medium">
														{humanizedError.headline}
													</div>
													{batch.canRetry !== false && humanizedError.hint && (
														<div className="text-[10px] leading-relaxed text-secondary-foreground">
															{humanizedError.hint}
														</div>
													)}
												</div>
											)}

											<div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-secondary-foreground tabular-nums">
												<span className="font-mono">
													{progress.completed}/{progress.total} ok
													{progress.failed > 0
														? ` · ${progress.failed} failed`
														: ""}
													{" · "}
													{batch.transportId}
													{cost != null ? ` · ${fmtUsd(cost, 4)}` : ""}
												</span>
												<span className="inline-flex items-center gap-1 font-medium text-accent">
													View run <ArrowRight className="size-3" aria-hidden />
												</span>
											</div>
										</button>

										{unread && (
											<Button
												size="xs"
												variant="ghost"
												aria-label={`Dismiss notification for batch ${batch.shortBatchJobId}`}
												onClick={() => onDismissTerminal(batch)}
												className="h-5 w-5 shrink-0 p-0 text-muted-foreground hover:text-foreground"
											>
												<X className="size-3" aria-hidden />
											</Button>
										)}
									</div>
									{humanizedError?.showTechnicalDetails &&
										humanizedError.raw && (
											<details className="px-0.5">
												<summary className="cursor-pointer select-none text-[10px] font-medium text-secondary-foreground hover:text-foreground">
													Technical details
												</summary>
												<div className="mt-1 rounded border border-border/70 bg-background/80 px-2 py-1 font-mono text-[10px] leading-relaxed break-words text-secondary-foreground">
													{humanizedError.raw}
												</div>
											</details>
										)}
								</li>
							);
						})}
					</ul>
				</div>
			)}
		</div>
	);
}
