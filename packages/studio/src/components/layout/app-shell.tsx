import { TONE_TEXT, Tip } from "@/components/core";
import { Skeleton } from "@/components/ui/skeleton";
import { refreshAll } from "@/lib/api";
import {
	type UsePulseStatusResult,
	formatPulseActivitySummary,
	hasActivePulseWork,
	usePulseStatus,
} from "@/lib/pulse";
import { cn } from "@/lib/utils";
/**
 * AppShell — real application navigation (NOT the mockup screen tabs).
 * Top nav by entity: Overview / Probes / Datasets; entity screens carry
 * their own breadcrumb + content tabs. Lazy screens render inside
 * <Suspense>; the container matches the approved mockup width/density.
 * Phase D: a subtle adapter-mode badge (live API vs fixtures) sits right.
 */
import { Suspense } from "react";
import { NavLink, Outlet } from "react-router-dom";
import { HitlNotificationsDropdown } from "./hitl-notifications-dropdown";
import { ProbeValidationDropdown } from "./probe-validation-dropdown";

const NAV = [
	{ to: "/", label: "Overview", end: true },
	{ to: "/probes", label: "Probes", end: false },
	{ to: "/pipelines", label: "Pipelines", end: false },
	{ to: "/datasets", label: "Datasets", end: false },
	{ to: "/system", label: "System", end: false },
];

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
	return (
		<div className="min-h-screen bg-background text-foreground">
			<header className="sticky top-0 z-40 border-b border-border bg-background/95 backdrop-blur">
				<div className="mx-auto flex w-full max-w-[1160px] flex-wrap items-center gap-x-6 gap-y-1 px-4 py-3">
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
			<main className="mx-auto w-full max-w-[1160px] px-4 py-6 text-[13px]">
				<Suspense fallback={<ScreenSkeleton />}>
					<Outlet />
				</Suspense>
			</main>
		</div>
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
	return "Connected to the runtime JSON API — data refreshes live without a page reload.";
}

/** Honest runtime connection + global live activity badge (backed by PulseMonitor). */
function ApiModeBadge() {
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

	return (
		<Tip content={tip}>
			<span
				aria-live="polite"
				className={cn(
					"inline-flex cursor-help items-center gap-1.5 text-[11px] whitespace-nowrap",
					activityLabel != null
						? "font-medium text-foreground"
						: "text-secondary-foreground",
				)}
			>
				<span
					aria-hidden
					className={cn(
						"size-1.5 rounded-full",
						pulse.connection === "live"
							? cn("bg-success", activityLabel != null && "animate-pulse")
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
