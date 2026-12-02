import { Button } from "@/components/ui/button";
import { SILENCE_LIMIT_MS } from "@/lib/live";
import { cn } from "@/lib/utils";
import { LoaderCircle, RefreshCw, TriangleAlert } from "lucide-react";
/**
 * Live-data indicator (Phase D, research-states-density §A.4):
 * - inline: subtle, non-blocking «Live · time» / «Updating…» / update-failed;
 *   settled data renders NOTHING (static pages stay quiet);
 * - notice: after the silence window with no changes while in progress —
 *   «Status might be out of date» + explicit Refresh (GitLab sync-panel
 *   reference). Never a skeleton flash: data stays shown during refetch.
 */
import { ToneAlert } from "./states";
import { Tip } from "./tip";

/** Structural subset of AsyncState — core stays data-layer independent. */
export type LiveState = {
	refreshing: boolean;
	live: boolean;
	outOfDate: boolean;
	lastUpdated: number | null;
	refreshError: Error | null;
	reload: () => void;
};

const fmtClock = (ts: number): string =>
	new Date(ts).toLocaleTimeString("en-GB", { hour12: false });

export function LiveIndicator({
	state,
	variant = "inline",
	className,
}: {
	state: LiveState;
	variant?: "inline" | "notice";
	className?: string;
}) {
	if (variant === "notice") {
		if (!state.outOfDate) return null;
		const minutes = Math.round(SILENCE_LIMIT_MS / 60_000);
		return (
			<ToneAlert
				tone="info"
				title="Status might be out of date"
				className={className}
				actions={
					<Button size="xs" variant="outline" onClick={state.reload}>
						<RefreshCw aria-hidden /> Refresh now
					</Button>
				}
			>
				No changes for {minutes} minutes while work is in progress — automatic
				updates paused. Refresh to check again.
			</ToneAlert>
		);
	}
	if (state.outOfDate) return null;
	if (state.refreshError) {
		return (
			<Tip content={state.refreshError.message}>
				<span
					className={cn(
						"inline-flex cursor-help items-center gap-1.5 text-[11px] text-warning",
						className,
					)}
				>
					<TriangleAlert aria-hidden className="size-3" /> Update failed —
					retrying
				</span>
			</Tip>
		);
	}
	if (state.refreshing) {
		return (
			<span
				className={cn(
					"inline-flex items-center gap-1.5 text-[11px] text-muted-foreground",
					className,
				)}
				aria-live="polite"
				aria-label="Updating data"
			>
				<LoaderCircle aria-hidden className="size-3 animate-spin" /> Updating…
			</span>
		);
	}
	if (state.live) {
		return (
			<span
				className={cn(
					"inline-flex items-center gap-1.5 text-[11px] text-secondary-foreground",
					className,
				)}
				aria-live="polite"
				aria-label="Live data, updating automatically"
			>
				<span
					aria-hidden
					className="size-1.5 animate-pulse rounded-full bg-info"
				/>
				Live
				{state.lastUpdated != null && (
					<Tip
						content={`Last updated ${new Date(state.lastUpdated).toLocaleString("en-GB")}`}
					>
						<span className="cursor-help tabular-nums text-muted-foreground">
							{fmtClock(state.lastUpdated)}
						</span>
					</Tip>
				)}
			</span>
		);
	}
	return null;
}
