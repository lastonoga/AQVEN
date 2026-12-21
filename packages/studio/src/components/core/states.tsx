import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Progress } from "@/components/ui/progress";
import { fmtDateTime } from "@/lib/format";
import { humanizeTechnicalError } from "@/lib/humanize-error";
import { cn } from "@/lib/utils";
import type { Tone } from "@aqven/shared";
import {
	CircleCheck,
	CircleDashed,
	CircleHelp,
	CirclePlay,
	CircleX,
	Inbox,
	Info,
	Link2Off,
	LoaderCircle,
	type LucideIcon,
	SearchX,
	TriangleAlert,
} from "lucide-react";
/**
 * Unified state layer (component-architecture §1.2, P8/P13).
 * ToneAlert — 5-tone notification over shadcn Alert.
 * StateBlock — ONE component for all 9 entity states: alert form
 * (running/error/stale/not_computed) vs empty form (no-reference/empty/
 * no-results/no-data/no-runs). Every state = concrete reason + primary action.
 * running ≠ empty: progress + live indicator, never an empty-state box.
 * RunProgress — shadcn Progress, indeterminate when pct is unknown.
 * PhaseSteps — extract → evaluate → checks phase indicator.
 */
import type * as React from "react";
import { TONE_SURFACE, TONE_TEXT } from "./tone-classes";

/* ---------- ToneAlert ---------- */

const ALERT_ACTIONS_UNIFORM =
	"[&_[data-button]]:h-6 [&_[data-button]]:gap-1 [&_[data-button]]:px-2.5 [&_[data-button]]:text-xs [&_[data-button]_svg]:size-3";

const TONE_ALERT_ICON: Record<Tone, LucideIcon> = {
	success: CircleCheck,
	warning: TriangleAlert,
	error: CircleX,
	info: Info,
	neutral: CircleHelp,
};

export function ToneAlert({
	tone = "neutral",
	title,
	children,
	actions,
	icon: IconOverride,
	className,
}: {
	tone?: Tone;
	title?: React.ReactNode;
	children?: React.ReactNode;
	actions?: React.ReactNode;
	icon?: LucideIcon;
	className?: string;
}) {
	const Icon = IconOverride ?? TONE_ALERT_ICON[tone];
	return (
		<Alert
			className={cn(
				"text-[13px] [&>svg]:size-[18px]",
				TONE_SURFACE[tone],
				className,
			)}
		>
			<Icon aria-hidden className={TONE_TEXT[tone]} strokeWidth={1.75} />
			{title && <AlertTitle className="text-[13px]">{title}</AlertTitle>}
			{children && (
				<AlertDescription className="text-xs text-secondary-foreground">
					{children}
					{actions && (
						<div
							className={cn(
								"mt-2 flex flex-wrap items-center gap-2",
								ALERT_ACTIONS_UNIFORM,
							)}
						>
							{actions}
						</div>
					)}
				</AlertDescription>
			)}
			{!children && actions && (
				<AlertDescription>
					<div
						className={cn(
							"flex flex-wrap items-center gap-2",
							ALERT_ACTIONS_UNIFORM,
						)}
					>
						{actions}
					</div>
				</AlertDescription>
			)}
		</Alert>
	);
}

/* ---------- EmptyState ---------- */

export function EmptyState({
	tone = "neutral",
	icon: Icon = Inbox,
	title,
	hint,
	actions,
	className,
}: {
	tone?: Tone;
	icon?: LucideIcon;
	title: React.ReactNode;
	hint?: React.ReactNode;
	actions?: React.ReactNode;
	className?: string;
}) {
	return (
		<div
			className={cn(
				"flex items-start gap-3.5 rounded-lg border border-dashed border-input px-4.5 py-5.5 text-[13px] text-secondary-foreground",
				className,
			)}
		>
			<span
				className={cn(
					"flex size-[34px] shrink-0 items-center justify-center rounded-full border border-input bg-card",
					TONE_TEXT[tone],
				)}
			>
				<Icon aria-hidden className="size-[18px]" strokeWidth={1.75} />
			</span>
			<div className="min-w-0 flex-1">
				<div className="text-sm font-semibold text-foreground">{title}</div>
				{hint && (
					<div className="mt-1 text-xs text-muted-foreground">{hint}</div>
				)}
				{actions && (
					<div
						className={cn(
							"mt-3 flex flex-wrap items-center gap-2",
							ALERT_ACTIONS_UNIFORM,
						)}
					>
						{actions}
					</div>
				)}
			</div>
		</div>
	);
}

/* ---------- StateBlock ---------- */

export type StateKind =
	| "running"
	| "error"
	| "stale"
	| "not_computed"
	| "no-reference"
	| "empty"
	| "no-results"
	| "no-data"
	| "no-runs";

type StateDefaults = {
	form: "alert" | "empty";
	tone: Tone;
	icon: LucideIcon;
	title: string;
	hint: string;
};

const STATE_DEFAULTS: Record<StateKind, StateDefaults> = {
	running: {
		form: "alert",
		tone: "info",
		icon: LoaderCircle,
		title: "Running…",
		hint: "Results appear as steps complete. This page refreshes automatically.",
	},
	error: {
		form: "alert",
		tone: "error",
		icon: CircleX,
		title: "Error",
		hint: "The entity failed. See the reason below.",
	},
	stale: {
		form: "alert",
		tone: "warning",
		icon: TriangleAlert,
		title: "Stale report",
		hint: "Rules or runs changed since this report was computed. The saved snapshot is shown, honestly marked.",
	},
	not_computed: {
		form: "alert",
		tone: "neutral",
		icon: CircleDashed,
		title: "Not computed",
		hint: "No saved report yet. Recompute is explicit — opening this page never starts embedding work.",
	},
	"no-reference": {
		form: "empty",
		tone: "neutral",
		icon: Link2Off,
		title: "No reference bound",
		hint: "Bind a golden reference to measure coverage and grouping agreement.",
	},
	empty: {
		form: "empty",
		tone: "neutral",
		icon: Inbox,
		title: "Nothing here yet",
		hint: "Items will appear once data exists.",
	},
	"no-results": {
		form: "empty",
		tone: "neutral",
		icon: SearchX,
		title: "No results",
		hint: "Nothing matches the current search or filters.",
	},
	"no-data": {
		form: "empty",
		tone: "warning",
		icon: TriangleAlert,
		title: "No data for this breakdown",
		hint: "The saved report predates per-run persistence. Recompute to fill it.",
	},
	"no-runs": {
		form: "empty",
		tone: "neutral",
		icon: CirclePlay,
		title: "No runs yet",
		hint: "Launch a smoke run first, then a full run after acceptance.",
	},
};

export function StateBlock({
	kind,
	title,
	hint,
	reason,
	pct,
	partial,
	actions,
	computedAt,
	children,
	className,
}: {
	kind: StateKind;
	title?: React.ReactNode;
	hint?: React.ReactNode;
	reason?: React.ReactNode;
	pct?: number | null;
	partial?: React.ReactNode;
	actions?: React.ReactNode;
	computedAt?: string;
	children?: React.ReactNode;
	className?: string;
}) {
	const d = STATE_DEFAULTS[kind];
	const humanizedErr =
		kind === "error" && typeof reason === "string" && reason.trim().length > 0
			? humanizeTechnicalError(reason)
			: null;
	const effectiveTitle =
		title ?? (humanizedErr ? humanizedErr.headline : d.title);
	const effectiveHint =
		hint ??
		(humanizedErr
			? (humanizedErr.hint ??
				"Inspect technical details below or retry from saved checkpoints.")
			: d.hint);
	const body = (
		<>
			{effectiveHint}
			{humanizedErr
				? humanizedErr.showTechnicalDetails &&
					humanizedErr.raw && (
						<details className="mt-1.5 block">
							<summary className="cursor-pointer select-none text-[11px] font-medium text-secondary-foreground hover:text-foreground">
								Technical details
							</summary>
							<span className="mt-1 block rounded border border-border/70 bg-background/80 px-2 py-1 font-mono text-[11px] leading-relaxed break-words text-foreground/90">
								{humanizedErr.raw}
							</span>
						</details>
					)
				: reason && (
						<span className="mt-1 block text-xs text-foreground/90">
							Reason: {reason}
						</span>
					)}
			{computedAt && (
				<span className="mt-1 block text-[11px] text-muted-foreground">
					Computed {fmtDateTime(computedAt)}
				</span>
			)}
			{kind === "running" && (
				<span className="mt-2 block">
					<RunProgress pct={pct} />
					{partial && (
						<span className="mt-1.5 block text-[11px] text-secondary-foreground">
							{partial}
						</span>
					)}
				</span>
			)}
			{children}
		</>
	);
	if (d.form === "alert") {
		return (
			<ToneAlert
				tone={d.tone}
				icon={d.icon}
				title={effectiveTitle}
				actions={actions}
				className={cn(kind === "running" && "[&>svg]:animate-spin", className)}
			>
				{body}
			</ToneAlert>
		);
	}
	return (
		<EmptyState
			tone={d.tone}
			icon={d.icon}
			title={effectiveTitle}
			hint={body}
			actions={actions}
			className={className}
		/>
	);
}

/* ---------- RunProgress ---------- */

export function RunProgress({
	pct,
	className,
}: {
	pct?: number | null;
	className?: string;
}) {
	const known = pct != null && Number.isFinite(pct);
	return (
		<Progress
			value={known ? Math.min(100, Math.max(0, pct)) : null}
			aria-label={known ? `Progress ${Math.round(pct)}%` : "Progress unknown"}
			className={cn(
				"h-2 bg-chart-track",
				"[&>[data-slot=progress-indicator]]:bg-info",
				"[&>[data-slot=progress-indicator]]:data-[state=indeterminate]:[animation:studio-indeterminate_1.4s_ease-in-out_infinite]",
				className,
			)}
		/>
	);
}

/* ---------- PhaseSteps ---------- */

export function PhaseSteps({
	phases,
	className,
}: {
	phases: {
		label: string;
		done?: boolean;
		active?: boolean;
		error?: boolean;
	}[];
	className?: string;
}) {
	return (
		<ol className={cn("flex", className)}>
			{phases.map((phase, i) => (
				<li
					key={phase.label}
					className="relative min-w-0 flex-1 pt-[26px] text-center text-[11px] text-secondary-foreground"
				>
					{i > 0 && (
						<span
							aria-hidden
							className={cn(
								"absolute top-[10px] right-[calc(50%+10px)] left-[calc(-50%+10px)] h-0.5",
								phase.done || phase.active ? "bg-success" : "bg-input",
							)}
						/>
					)}
					<span
						aria-hidden
						className={cn(
							"absolute top-0 left-1/2 flex size-5 -translate-x-1/2 items-center justify-center rounded-full border text-[10px] font-bold",
							phase.error
								? "border-error bg-error text-error-foreground"
								: phase.done
									? "border-success bg-success/20 text-success"
									: phase.active
										? "border-info bg-info text-info-foreground"
										: "border-input bg-secondary text-secondary-foreground",
						)}
					>
						{phase.error ? (
							<CircleX className="size-3" />
						) : phase.done ? (
							<CircleCheck className="size-3" />
						) : (
							i + 1
						)}
					</span>
					<span className={cn(phase.active && "font-semibold text-foreground")}>
						{phase.label}
					</span>
				</li>
			))}
		</ol>
	);
}
