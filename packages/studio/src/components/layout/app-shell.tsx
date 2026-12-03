import { Tip } from "@/components/core";
import { Skeleton } from "@/components/ui/skeleton";
import { useApiMode } from "@/lib/api";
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
import { ProbeValidationDropdown } from "./probe-validation-dropdown";

const NAV = [
	{ to: "/", label: "Overview", end: true },
	{ to: "/probes", label: "Probes", end: false },
	{ to: "/datasets", label: "Datasets", end: false },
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
							Connection and definition validation
						</legend>
						<ApiModeBadge />
						<span aria-hidden className="h-3 w-px bg-border" />
						<ProbeValidationDropdown />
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

/** Subtle adapter-mode badge: live API (auto-refresh) vs fixtures fallback. */
function ApiModeBadge() {
	const mode = useApiMode();
	const label =
		mode === "live"
			? "live API"
			: mode === "mocks"
				? "mock data"
				: "connecting…";
	const tip =
		mode === "live"
			? "Connected to the runtime JSON API — data refreshes live without a page reload."
			: mode === "mocks"
				? "Fixtures mode — the runtime API is unavailable or VITE_STUDIO_MOCKS=1."
				: "Detecting the runtime API…";
	return (
		<Tip content={tip}>
			<span
				aria-live="polite"
				className="inline-flex cursor-help items-center gap-1.5 text-[11px] whitespace-nowrap text-secondary-foreground"
			>
				<span
					aria-hidden
					className={cn(
						"size-1.5 rounded-full",
						mode === "live"
							? "bg-success"
							: mode === "mocks"
								? "bg-muted-foreground"
								: "animate-pulse bg-info",
					)}
				/>
				{label}
			</span>
		</Tip>
	);
}
