import {
	StatusBadge,
	TONE_BADGE_SOFT,
	TONE_SURFACE,
	TONE_TEXT,
	Tip,
} from "@/components/core";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
	activeAlertsOf,
	refreshAll,
	resolveAlertActionDescriptor,
	resolveAlertTargetHref,
	useApiMode,
	useControllerStatus,
	useExecuteControllerAlertAction,
} from "@/lib/api";
import {
	type UsePulseStatusResult,
	formatPulseActivitySummary,
	hasActivePulseWork,
	resolvePulseHealthTone,
	usePulseStatus,
} from "@/lib/pulse";
import {
	controllerAlertCodeMeta,
	controllerAlertSeverityTone,
	controllerHealthMeta,
} from "@/lib/tones";
import { cn } from "@/lib/utils";
import type { ControllerAlertItem, Tone } from "@aqven/shared";
import { ArrowRight, LoaderCircle, ShieldAlert, Wrench } from "lucide-react";
/**
 * AppShell — real application navigation (NOT the mockup screen tabs).
 * Top nav by entity: Overview / Probes / Datasets; entity screens carry
 * their own breadcrumb + content tabs. Lazy screens render inside
 * <Suspense>; the container matches the approved mockup width/density.
 * Phase D: a subtle adapter-mode badge (live API vs fixtures) sits right.
 */
import { Suspense } from "react";
import { Link, NavLink, Outlet, useLocation } from "react-router-dom";
import { HitlNotificationsDropdown } from "./hitl-notifications-dropdown";
import { ProbeValidationDropdown } from "./probe-validation-dropdown";

const NAV = [
	{ to: "/", label: "Overview", end: true },
	{ to: "/probes", label: "Probes", end: false },
	{ to: "/pipelines", label: "Pipelines", end: false },
	{ to: "/datasets", label: "Datasets", end: false },
	{ to: "/system", label: "System", end: false },
];

const DOT_TONE_BG: Record<Tone, string> = {
	success: "bg-success",
	warning: "bg-warning",
	error: "bg-error",
	info: "bg-info",
	neutral: "bg-muted-foreground",
};

export function ScreenSkeleton() {
	return (
		<div className="space-y-4" aria-busy="true" aria-label="Loading">
			<Skeleton className="h-4 w-48" />
			<Skeleton className="h-8 w-1/3" />
			<Skeleton className="h-10 w-full" />
			<Skeleton className="h-28 w-full" />
			<Skeleton className="h-64 w-full" />
		</div>
	);
}

export function AppShell() {
	const pulse = usePulseStatus();
	const criticalCount = Math.max(0, pulse.active?.criticalAlerts ?? 0);
	const showCriticalStrip =
		pulse.connection === "live" &&
		(criticalCount > 0 || resolvePulseHealthTone(pulse.active) === "error");

	return (
		<div className="min-h-screen bg-background text-foreground">
			<header className="sticky top-0 z-40 border-b border-border bg-background/95 backdrop-blur">
				<div className="mx-auto flex w-full max-w-[1360px] flex-wrap items-center gap-x-6 gap-y-1 px-4 py-3">
					<NavLink to="/" className="text-[15px] font-bold tracking-tight">
						aqven
					</NavLink>
					<nav
						aria-label="Main"
						className="flex flex-wrap items-center gap-x-5 gap-y-1"
					>
						{NAV.map((item) => (
							<NavLink
								key={item.to}
								to={item.to}
								end={item.end}
								className={({ isActive }) =>
									cn(
										"text-[13px] font-medium underline-offset-4 hover:underline",
										isActive
											? "text-foreground underline decoration-primary decoration-2"
											: "text-secondary-foreground hover:text-foreground",
									)
								}
							>
								{item.label}
							</NavLink>
						))}
					</nav>
					<fieldset className="m-0 ml-auto flex min-w-0 items-center gap-2 rounded-md border border-border bg-card/40 px-2 py-1">
						<legend className="sr-only">
							Connection, definition validation, and human-in-the-loop and
							provider batch notifications
						</legend>
						<ApiModeBadge />
						<span aria-hidden className="h-3 w-px bg-border" />
						<ProbeValidationDropdown />
						<span aria-hidden className="h-3 w-px bg-border" />
						<HitlNotificationsDropdown />
					</fieldset>
				</div>
			</header>
			{showCriticalStrip && (
				<GlobalCriticalIncidentStrip criticalCount={criticalCount} />
			)}
			<main className="mx-auto w-full max-w-[1360px] px-4 py-6 text-[13px]">
				<Suspense fallback={<ScreenSkeleton />}>
					<Outlet />
				</Suspense>
			</main>
		</div>
	);
}

export function CriticalIncidentBannerView({
	topAlert,
	totalCriticalCount,
	pending,
	disabled,
	errorMessage,
	onExecuteAction,
}: {
	topAlert: ControllerAlertItem | null;
	totalCriticalCount: number;
	pending: boolean;
	disabled: boolean;
	errorMessage?: string | null;
	onExecuteAction: (alert: ControllerAlertItem) => void;
}) {
	const actionDesc = topAlert ? resolveAlertActionDescriptor(topAlert) : null;
	const target = topAlert
		? resolveAlertTargetHref(topAlert)
		: { to: "/system", label: "Open System & Controller" };
	const codeMeta = topAlert ? controllerAlertCodeMeta(topAlert.code) : null;
	const extraCount = Math.max(0, totalCriticalCount - 1);

	return (
		<div role="alert" className={cn("border-b px-4 py-2", TONE_SURFACE.error)}>
			<div className="mx-auto flex w-full max-w-[1360px] flex-wrap items-center justify-between gap-x-4 gap-y-2 text-xs">
				<div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
					<ShieldAlert
						aria-hidden
						className={cn("size-4 shrink-0", TONE_TEXT.error)}
					/>
					{topAlert ? (
						<StatusBadge
							domain="controllerAlertSeverity"
							value={topAlert.severity}
							size="xs"
						/>
					) : (
						<Badge
							variant="outline"
							className={cn("h-4 px-1.5 text-[10px]", TONE_BADGE_SOFT.error)}
						>
							Critical
						</Badge>
					)}
					{codeMeta && (
						<Badge
							variant="outline"
							className={cn(
								"h-4 px-1.5 font-mono text-[10px]",
								TONE_BADGE_SOFT[codeMeta.tone],
							)}
						>
							{codeMeta.label}
						</Badge>
					)}
					<span className="min-w-[220px] flex-1 leading-snug font-medium break-words text-foreground">
						{topAlert
							? topAlert.summary
							: `${Math.max(1, totalCriticalCount)} critical controller incident(s) require operator attention.`}
					</span>
					{extraCount > 0 && (
						<Link
							to="/system"
							className={cn(
								"shrink-0 font-mono text-[11px] font-semibold underline-offset-3 hover:underline",
								TONE_TEXT.error,
							)}
						>
							+{extraCount} more
						</Link>
					)}
					{errorMessage && (
						<span className={cn("text-[11px]", TONE_TEXT.error)}>
							({errorMessage})
						</span>
					)}
				</div>

				<div className="flex shrink-0 flex-wrap items-center gap-2">
					{topAlert && actionDesc && (
						<Button
							size="xs"
							variant="destructive"
							disabled={pending || disabled}
							onClick={() => onExecuteAction(topAlert)}
						>
							{pending ? (
								<LoaderCircle aria-hidden className="size-3 animate-spin" />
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
					{target.to !== "/system" && (
						<Button size="xs" variant="outline" asChild>
							<Link to="/system">System</Link>
						</Button>
					)}
				</div>
			</div>
		</div>
	);
}

export function filterGlobalBannerAlertsForPath(
	alerts: readonly ControllerAlertItem[],
	pathname: string,
): ControllerAlertItem[] {
	// `/system` already renders the full `SystemActiveIncidentsPanel` inline at the top.
	if (pathname === "/system" || pathname.startsWith("/system/")) {
		return [];
	}
	const runMatch = /^\/pipeline-runs\/([^/?#]+)/.exec(pathname);
	const currentPipelineRunId = runMatch
		? decodeURIComponent(runMatch[1] ?? "")
		: null;
	if (!currentPipelineRunId) {
		return [...alerts];
	}
	// When viewing `/pipeline-runs/:id`, suppress global alerts that belong to this
	// exact campaign so the user never sees duplicate banners pointing to the current page.
	return alerts.filter((a) => a.pipelineRunId !== currentPipelineRunId);
}

function GlobalCriticalIncidentStrip({
	criticalCount,
}: {
	criticalCount: number;
}) {
	const location = useLocation();
	const controllerStatus = useControllerStatus({
		silenceMs: Number.POSITIVE_INFINITY,
	});
	const alertExecutor = useExecuteControllerAlertAction();
	const mode = useApiMode();

	const allCriticalAlerts = activeAlertsOf(
		controllerStatus.data?.alerts,
	).filter((a) => controllerAlertSeverityTone(a.severity) === "error");
	const visibleCriticalAlerts = filterGlobalBannerAlertsForPath(
		allCriticalAlerts,
		location.pathname,
	);
	const topAlert = visibleCriticalAlerts[0] ?? null;

	// Suppress on `/system` immediately even while `controllerStatus` is loading.
	if (
		location.pathname === "/system" ||
		location.pathname.startsWith("/system/")
	) {
		return null;
	}

	if (controllerStatus.data && !controllerStatus.loading) {
		if (visibleCriticalAlerts.length === 0) {
			return null;
		}
	} else if (
		criticalCount === 0 ||
		location.pathname.startsWith("/pipeline-runs/")
	) {
		return null;
	}

	const effectiveCount = controllerStatus.data
		? visibleCriticalAlerts.length
		: criticalCount;

	return (
		<CriticalIncidentBannerView
			topAlert={topAlert}
			totalCriticalCount={effectiveCount}
			pending={
				topAlert != null &&
				alertExecutor.actingIncidentKey === topAlert.incidentKey
			}
			disabled={alertExecutor.pending || mode === "mocks"}
			errorMessage={alertExecutor.error?.message ?? null}
			onExecuteAction={(alert) => {
				void alertExecutor.executeAlertAction(alert);
			}}
		/>
	);
}

function describePulseTip(pulse: UsePulseStatusResult): string {
	if (pulse.connection === "mocks") {
		return "Fixtures mode — the runtime API is unavailable or VITE_STUDIO_MOCKS=1.";
	}
	if (pulse.connection === "connecting") {
		return "Detecting the runtime API…";
	}
	if (pulse.connection === "reconnecting") {
		const detail = pulse.error ? ` (${pulse.error})` : "";
		return `Runtime API is temporarily unreachable${detail}. Studio will auto-sync on reconnect — click to retry now.`;
	}
	const active = pulse.active;
	if (active && hasActivePulseWork(active)) {
		const details: string[] = [];
		if ((active.criticalAlerts ?? 0) > 0) {
			details.push(
				`${active.criticalAlerts} critical ${active.criticalAlerts === 1 ? "alert" : "alerts"}`,
			);
		}
		if ((active.warningAlerts ?? 0) > 0) {
			details.push(
				`${active.warningAlerts} warning ${active.warningAlerts === 1 ? "alert" : "alerts"}`,
			);
		}
		if (active.controllerHealth) {
			details.push(
				`controller ${controllerHealthMeta(active.controllerHealth).label.toLowerCase()}`,
			);
		}
		if (active.runningPipelines > 0) {
			details.push(
				`${active.runningPipelines} running ${active.runningPipelines === 1 ? "pipeline" : "pipelines"}`,
			);
		}
		if (active.waitingBatchPipelines > 0) {
			details.push(
				`${active.waitingBatchPipelines} waiting-batch ${active.waitingBatchPipelines === 1 ? "pipeline" : "pipelines"}`,
			);
		}
		if (active.runningRuns > 0) {
			details.push(
				`${active.runningRuns} active ${active.runningRuns === 1 ? "run" : "runs"}`,
			);
		}
		if (active.activeBatches > 0) {
			details.push(
				`${active.activeBatches} active provider ${active.activeBatches === 1 ? "batch" : "batches"}`,
			);
		}
		return `Connected to the runtime JSON API (${details.join(", ")}) — data refreshes live without a page reload.`;
	}
	if (active?.controllerHealth) {
		return `Connected to the runtime JSON API (controller ${controllerHealthMeta(active.controllerHealth).label.toLowerCase()}) — data refreshes live without a page reload.`;
	}
	return "Connected to the runtime JSON API — data refreshes live without a page reload.";
}

/** Honest runtime connection + global live activity badge (backed by PulseMonitor). */
export function ApiModeBadge() {
	const pulse = usePulseStatus();
	const tip = describePulseTip(pulse);

	if (pulse.connection === "reconnecting") {
		return (
			<Tip content={tip}>
				<button
					type="button"
					onClick={() => {
						pulse.checkNow();
						refreshAll();
					}}
					aria-live="polite"
					aria-label="Runtime API temporarily unreachable — click to retry"
					className={cn(
						"inline-flex cursor-pointer items-center gap-1.5 rounded-sm px-1 py-0.5 text-[11px] whitespace-nowrap outline-none transition-colors hover:underline focus-visible:ring-2 focus-visible:ring-ring",
						TONE_TEXT.warning,
					)}
				>
					<span
						aria-hidden
						className="size-1.5 animate-pulse rounded-full bg-warning"
					/>
					reconnecting…
				</button>
			</Tip>
		);
	}

	const healthTone: Tone =
		pulse.connection === "live"
			? resolvePulseHealthTone(pulse.active)
			: "neutral";
	const activityLabel =
		pulse.connection === "live"
			? formatPulseActivitySummary(pulse.active)
			: null;
	const label =
		pulse.connection === "live"
			? (activityLabel ?? "live API")
			: pulse.connection === "mocks"
				? "mock data"
				: "connecting…";
	const isDegradedOrCritical =
		pulse.connection === "live" &&
		(healthTone === "error" || healthTone === "warning");

	return (
		<Tip content={tip}>
			<span
				aria-live="polite"
				data-health-tone={pulse.connection === "live" ? healthTone : undefined}
				className={cn(
					"inline-flex cursor-help items-center gap-1.5 text-[11px] whitespace-nowrap",
					isDegradedOrCritical
						? cn("font-semibold", TONE_TEXT[healthTone])
						: activityLabel != null
							? "font-medium text-foreground"
							: "text-secondary-foreground",
				)}
			>
				<span
					aria-hidden
					className={cn(
						"size-1.5 rounded-full",
						pulse.connection === "live"
							? cn(
									DOT_TONE_BG[healthTone],
									(activityLabel != null || isDegradedOrCritical) &&
										"animate-pulse",
								)
							: pulse.connection === "mocks"
								? "bg-muted-foreground"
								: "animate-pulse bg-info",
					)}
				/>
				{label}
			</span>
		</Tip>
	);
}
