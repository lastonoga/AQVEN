import { Button } from "@/components/ui/button";
import { fmtDateTime, fmtRelativeTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { StabilityReportState } from "@aqven/db/enums";
import type { GoldenBinding, HeadlineVerdict, Tone } from "@aqven/shared";
import {
	BookMarked,
	CalendarClock,
	CircleCheck,
	CircleX,
	Info,
	Link2Off,
	LoaderCircle,
	type LucideIcon,
	RefreshCw,
	TriangleAlert,
} from "lucide-react";
/**
 * Report freshness + reference binding + headline verdict
 * (component-architecture §1.2).
 * FreshnessStrip: compact report card (R86):
 *   status + computed + Recompute; stale reason rendered as a separate block below.
 *   Reference binding lives in the owning screen's Reference card and is not duplicated.
 * GoldenIndicator: reference card (filename + status + asOf/items fields).
 * VerdictBanner: headline verdict in words, 5 tones, links.
 */
import type * as React from "react";
import { Link } from "react-router-dom";
import { StatusBadge } from "./status-badge";
import { Tip } from "./tip";
import { TONE_BORDER, TONE_TEXT } from "./tone-classes";

/* ---------- FreshnessStrip ---------- */

export function FreshnessStrip({
	state,
	computedAt,
	staleReasons,
	recompute,
	suppressStaleReasons,
	className,
}: {
	state: StabilityReportState;
	computedAt?: string;
	staleReasons?: string[];
	recompute?: {
		label?: string;
		onAction?: () => void;
		disabledReason?: string;
		/** R49: action runs immediately — button shows progress, no drawer. */
		pending?: boolean;
	};
	/** R86: legacy input accepted for compatibility; never duplicated in the strip. */
	golden?: GoldenBinding;
	/** R51/R48: the status bar below carries the stale reason — show it once. */
	suppressStaleReasons?: boolean;
	className?: string;
}) {
	const recomputeDisabled = !recompute?.onAction || !!recompute?.disabledReason;
	const recomputeButton =
		recompute && (recompute.onAction || recompute.disabledReason) ? (
			<Button
				variant="outline"
				size="sm"
				disabled={recomputeDisabled || recompute.pending}
				onClick={recompute.onAction}
			>
				{recompute.pending ? (
					<LoaderCircle aria-hidden className="size-3 animate-spin" />
				) : (
					<RefreshCw aria-hidden className="size-3" />
				)}
				{recompute.pending ? "Recomputing…" : (recompute.label ?? "Recompute")}
			</Button>
		) : null;
	const recomputeNode = recomputeButton ? (
		recomputeDisabled ? (
			<Tip content={recompute?.disabledReason ?? "Recompute unavailable"}>
				{/* biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor — a disabled button cannot receive focus itself */}
				<span tabIndex={0} className="inline-flex cursor-not-allowed">
					{recomputeButton}
				</span>
			</Tip>
		) : (
			recomputeButton
		)
	) : null;

	return (
		<div
			data-slot="freshness-strip"
			data-state={state}
			className={cn(
				"overflow-hidden rounded-lg border border-border bg-card",
				className,
			)}
		>
			{/* R86: only report state and its action; no duplicate reference card. */}
			<div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2.5 sm:px-4">
				<div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-2">
					<StatusBadge domain="report" value={state} />
					{computedAt && (
						<Tip content={fmtDateTime(computedAt)}>
							<span className="inline-flex cursor-help items-center gap-1.5 text-xs text-secondary-foreground">
								<CalendarClock aria-hidden className="size-3.5 shrink-0" />
								Computed {fmtRelativeTime(computedAt)}
							</span>
						</Tip>
					)}
				</div>
				{recomputeNode && (
					<div className="ml-auto flex shrink-0 items-center">
						{recomputeNode}
					</div>
				)}
			</div>

			{/* stale reason — separate block below, not inline */}
			{state === "stale" &&
				staleReasons &&
				staleReasons.length > 0 &&
				!suppressStaleReasons && (
					<div className="flex items-start gap-2 border-t border-border px-3 py-2 text-xs text-warning">
						<TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
						<div className="flex flex-col gap-0.5">
							{staleReasons.map((r) => (
								<span key={r}>{r}</span>
							))}
						</div>
					</div>
				)}
			{state === "not_computed" && (
				<div className="border-t border-border px-3 py-2 text-xs text-muted-foreground">
					No saved report yet — recompute is explicit.
				</div>
			)}
		</div>
	);
}

/* ---------- GoldenIndicator ---------- */

export function GoldenIndicator({
	binding,
	onBind,
	className,
}: {
	binding: GoldenBinding;
	onBind?: () => void;
	className?: string;
}) {
	if (!binding.bound) {
		return (
			<div className={cn("flex items-center gap-2 text-xs", className)}>
				<Link2Off aria-hidden className="size-4 text-muted-foreground" />
				<span className="text-secondary-foreground">No reference bound</span>
				{onBind && (
					<Button variant="outline" size="xs" onClick={onBind}>
						Bind golden
					</Button>
				)}
			</div>
		);
	}
	const missing = binding.fileAvailable === false;
	return (
		<div className={cn("flex flex-col gap-1.5", className)}>
			<div className="flex flex-wrap items-center gap-2">
				<BookMarked aria-hidden className="size-4 shrink-0 text-accent" />
				<span className="font-mono text-xs break-all text-foreground">
					{binding.target ?? "reference"}
				</span>
				{binding.status && (
					<StatusBadge domain="goldenSet" value={binding.status} size="xs" />
				)}
				{missing && (
					<span className="text-xs font-medium text-error">
						file missing (ENOENT)
					</span>
				)}
			</div>
			{(binding.asOf || binding.itemsCount != null) && (
				<div className="flex flex-wrap gap-x-5 gap-y-1 pl-6 text-xs text-muted-foreground">
					{binding.asOf && (
						<span className="inline-flex items-center gap-1.5">
							<CalendarClock aria-hidden className="size-3" />
							as of {fmtDateTime(binding.asOf)}
						</span>
					)}
					{binding.itemsCount != null && (
						<span className="tabular-nums">{binding.itemsCount} items</span>
					)}
				</div>
			)}
		</div>
	);
}

/* ---------- VerdictBanner ---------- */

const VERDICT_ICON: Record<Tone, LucideIcon> = {
	success: CircleCheck,
	warning: TriangleAlert,
	error: CircleX,
	info: Info,
	neutral: Info,
};

export function VerdictBanner({
	tone,
	sentence,
	links,
	onDrawer,
	className,
}: {
	tone: Tone;
	sentence: React.ReactNode;
	links?: HeadlineVerdict["links"];
	onDrawer?: (id: string) => void;
	className?: string;
}) {
	const Icon = VERDICT_ICON[tone];
	return (
		<div
			className={cn(
				"flex items-start gap-3 rounded-lg border px-4 py-3.5",
				TONE_BORDER[tone],
				className,
			)}
		>
			<span
				className={cn(
					"flex size-6 shrink-0 items-center justify-center rounded-full border border-current",
					TONE_TEXT[tone],
				)}
			>
				<Icon aria-hidden className="size-3.5" strokeWidth={2} />
			</span>
			<div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-5 gap-y-1.5 text-[13px] leading-normal">
				<div className="max-w-[90ch] font-semibold">{sentence}</div>
				{links && links.length > 0 && (
					<nav className="flex flex-wrap gap-x-4 gap-y-1 text-xs font-semibold">
						{links.map((link) =>
							link.to ? (
								<Link
									key={link.label}
									to={link.to}
									className="text-accent underline-offset-3 hover:underline"
								>
									{link.label}
								</Link>
							) : (
								<button
									key={link.label}
									type="button"
									onClick={() => link.drawer && onDrawer?.(link.drawer)}
									className="cursor-pointer text-accent underline-offset-3 hover:underline"
								>
									{link.label}
								</button>
							),
						)}
					</nav>
				)}
			</div>
		</div>
	);
}
