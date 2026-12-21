import {
	Breadcrumb,
	BreadcrumbItem,
	BreadcrumbLink,
	BreadcrumbList,
	BreadcrumbPage,
	BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import type { StatusDomain } from "@/lib/tones";
import { cn } from "@/lib/utils";
import type {
	Freshness,
	GoldenBinding,
	HeadlineVerdict,
	KpiDescriptor,
} from "@aqven/shared";
import { Database } from "lucide-react";
/**
 * EntityHeader — the ONE header for all entity screens (P13, §1.2).
 * Order: breadcrumb → title (+uuid copy) → status → freshness strip (+golden)
 * → verdict → KPI strip → secondary KPIs → actions → state block.
 * R33: all header action buttons render at one size (sm); primary differs by
 * color only. R38: dataset appears as a LABEL, never a selector.
 * R46: dataset is a STRUCTURED CARD (label + name + source), never a
 * «dataset: name · source · source» text line; R43: the name links to the
 * dataset page. R41: subtitle is a single product line UNDER the title;
 * multiple meta fragments render as labeled fields, not «text · text».
 * R24: 16px between header blocks.
 * R62 (@572): compactMeta — the probe header renders meta + dataset as ONE
 * row of compact inline label+value cells (matrix infra R58 pattern:
 * truncate + tooltip, secondary in tip), so Model + counts + Dataset never
 * wrap 6+1 on desktop.
 */
import type * as React from "react";
import { Link } from "react-router-dom";
import { UuidCopy } from "./copy";
import { FreshnessStrip, GoldenIndicator, VerdictBanner } from "./freshness";
import { KpiStrip } from "./kpi";
import { LiveIndicator, type LiveState } from "./live-indicator";
import { StatusBadge } from "./status-badge";
import { Tip } from "./tip";

/** Uniform header-button sizing (R33) — applies equally across direct Buttons and Tip/Popover-wrapped Buttons. */
const HEADER_ACTIONS =
	"[&_[data-button]:not([data-inline-action])]:h-8 [&_[data-button]:not([data-inline-action])]:gap-1.5 [&_[data-button]:not([data-inline-action])]:px-3 [&_[data-button]:not([data-inline-action])]:text-xs [&_[data-button]:not([data-inline-action])_svg]:size-3.5";

export function EntityHeader({
	breadcrumb,
	title,
	uuid,
	subtitle,
	meta,
	compactMeta,
	dataset,
	status,
	statusDomain = "run",
	kind,
	freshness,
	onRecompute,
	recomputePending,
	stateBlockAfterFreshness,
	golden,
	onBindGolden,
	headline,
	kpis,
	secondary,
	primaryAction,
	actions,
	stateBlock,
	onDrawer,
	live,
	className,
}: {
	breadcrumb?: { label: string; to?: string }[];
	title: React.ReactNode;
	uuid?: string;
	/** ONE product subtitle line under the title (R41) — not a fragment row. */
	subtitle?: React.ReactNode;
	/** Labeled meta fields (probe, hash, started, rep…) — structured, not «·». */
	meta?: {
		label: string;
		value: React.ReactNode;
		tip?: string;
		mono?: boolean;
	}[];
	/** R62 (@572): one row of compact inline cells (R58) instead of cards. */
	compactMeta?: boolean;
	/** Dataset card (R46): label + name + source; name links to /datasets (R43). */
	dataset?: { name: string; source?: string; ref?: string };
	status?: string;
	statusDomain?: StatusDomain;
	/** Run kind from the DTO, rendered beside status via the same enum badge system. */
	kind?: string;
	freshness?: Freshness | null;
	onRecompute?: () => void;
	/** R49: recompute runs immediately — strip button shows progress. */
	recomputePending?: boolean;
	/** R51: status bar directly under the freshness/stale strip (matrix). */
	stateBlockAfterFreshness?: boolean;
	golden?: GoldenBinding;
	onBindGolden?: () => void;
	headline?: HeadlineVerdict | null;
	kpis?: KpiDescriptor[];
	secondary?: KpiDescriptor[];
	primaryAction?: React.ReactNode;
	actions?: React.ReactNode;
	stateBlock?: React.ReactNode;
	onDrawer?: (id: string) => void;
	/** Phase D: live-data state — subtle inline indicator + out-of-date notice. */
	live?: LiveState;
	className?: string;
}) {
	return (
		<header className={cn("space-y-[var(--sp-4)]", className)}>
			{breadcrumb && breadcrumb.length > 0 && (
				<Breadcrumb>
					<BreadcrumbList className="text-xs">
						{breadcrumb.flatMap((item, i) => {
							const last = i === breadcrumb.length - 1;
							return [
								<BreadcrumbItem key={`${item.label}-${i}`}>
									{last || !item.to ? (
										<BreadcrumbPage className="text-xs">
											{item.label}
										</BreadcrumbPage>
									) : (
										<BreadcrumbLink asChild>
											<Link to={item.to} className="text-xs text-accent">
												{item.label}
											</Link>
										</BreadcrumbLink>
									)}
								</BreadcrumbItem>,
								!last ? (
									<BreadcrumbSeparator key={`sep-${item.label}`} />
								) : null,
							];
						})}
					</BreadcrumbList>
				</Breadcrumb>
			)}

			<div className="flex flex-wrap items-start justify-between gap-x-5 gap-y-3">
				<div className="min-w-0 flex-1 basis-80">
					<div
						data-slot="entity-title-status"
						className="flex flex-wrap items-center gap-2.5"
					>
						<h1 className="text-[22px] leading-tight font-semibold tracking-tight">
							{title}
						</h1>
						{status && <StatusBadge domain={statusDomain} value={status} />}
						{kind && <StatusBadge domain="runKind" value={kind} />}
						{live && <LiveIndicator state={live} />}
					</div>
					{uuid && (
						<div className="mt-1.5">
							<UuidCopy uuid={uuid} />
						</div>
					)}
					{subtitle && (
						<p className="mt-1.5 text-[13px] text-secondary-foreground">
							{subtitle}
						</p>
					)}
				</div>
				{primaryAction && (
					<div
						className={cn("flex flex-wrap items-center gap-2", HEADER_ACTIONS)}
					>
						{primaryAction}
					</div>
				)}
			</div>

			{/* R50: meta + dataset as a FULL-WIDTH structured grid — the header
			    uses the horizontal space instead of a small card + empty half.
			    R62 (@572): compactMeta = ONE row of inline label+value cells (R58
			    matrix-infra pattern): auto-fit with a small min so every cell
			    (Model + counts + Dataset) shares a single row on desktop; long
			    values truncate with the full text in the tooltip. */}
			{((meta && meta.length > 0) || dataset) && (
				<div
					className={
						compactMeta
							? "flex flex-wrap items-center gap-2"
							: "grid grid-cols-[repeat(auto-fit,minmax(170px,1fr))] gap-3"
					}
				>
					{meta?.map((m) => {
						const isPrimitiveVal =
							typeof m.value === "string" || typeof m.value === "number";
						return compactMeta ? (
							<Tip
								key={m.label}
								content={
									m.tip ?? (isPrimitiveVal ? `${m.label}: ${m.value}` : m.label)
								}
							>
								<div className="inline-flex min-w-0 max-w-full cursor-help items-center gap-1.5 rounded-md border border-border bg-card px-2.5 py-1.5">
									<span className="shrink-0 text-[10px] font-medium tracking-wide text-muted-foreground uppercase">
										{m.label}
									</span>
									{isPrimitiveVal ? (
										<span
											title={String(m.value)}
											className={cn(
												"min-w-0 max-w-[280px] truncate text-xs font-semibold text-foreground tabular-nums",
												m.mono && "font-mono text-[11px] font-normal",
											)}
										>
											{m.value}
										</span>
									) : (
										<span
											className={cn(
												"inline-flex min-w-0 items-center text-xs font-semibold text-foreground",
												m.mono && "font-mono text-[11px] font-normal",
											)}
										>
											{m.value}
										</span>
									)}
								</div>
							</Tip>
						) : (
							<div
								key={m.label}
								className="min-w-0 rounded-lg border border-border bg-card px-3 py-2"
							>
								<div className="text-[10px] font-medium tracking-wide text-muted-foreground uppercase">
									{m.label}
								</div>
								<div className="mt-0.5 text-xs text-foreground">{m.value}</div>
							</div>
						);
					})}
					{dataset &&
						(compactMeta ? (
							<Tip
								content={`${dataset.name}${dataset.source ? ` — ${dataset.source}` : ""}`}
							>
								<div className="inline-flex min-w-0 max-w-full cursor-help items-center gap-1.5 rounded-md border border-border bg-card px-2.5 py-1.5">
									<span className="shrink-0 text-[10px] font-medium tracking-wide text-muted-foreground uppercase">
										Dataset
									</span>
									{dataset.ref ? (
										<Link
											to={`/datasets/${encodeURIComponent(dataset.ref)}`}
											title={dataset.name}
											className="min-w-0 max-w-[320px] truncate text-xs font-medium text-accent underline-offset-3 hover:underline"
										>
											{dataset.name}
										</Link>
									) : (
										<span
											title={dataset.name}
											className="min-w-0 max-w-[320px] truncate text-xs font-medium"
										>
											{dataset.name}
										</span>
									)}
								</div>
							</Tip>
						) : (
							<div className="min-w-0 rounded-lg border border-border bg-card px-3 py-2">
								<span className="flex items-center gap-1.5 text-[10px] font-medium tracking-wide text-muted-foreground uppercase">
									<Database aria-hidden className="size-3" /> Dataset
								</span>
								{dataset.ref ? (
									<Link
										to={`/datasets/${encodeURIComponent(dataset.ref)}`}
										className="mt-0.5 block text-[13px] font-medium text-accent underline-offset-3 hover:underline"
									>
										{dataset.name}
									</Link>
								) : (
									<span className="mt-0.5 block text-[13px] font-medium">
										{dataset.name}
									</span>
								)}
								{dataset.source &&
									dataset.source !== dataset.name &&
									!dataset.name.endsWith(` · ${dataset.source}`) && (
										<span className="block text-[11px] text-secondary-foreground">
											{dataset.source}
										</span>
									)}
							</div>
						))}
				</div>
			)}

			{freshness && (
				<FreshnessStrip
					state={freshness.state}
					computedAt={freshness.computedAt}
					staleReasons={freshness.staleReasons}
					recompute={
						freshness.recompute || onRecompute
							? {
									onAction:
										freshness.recompute?.available === false
											? undefined
											: onRecompute,
									disabledReason:
										freshness.recompute?.available === false
											? (freshness.recompute.disabledReason ??
												"Recompute unavailable")
											: undefined,
									pending: recomputePending,
								}
							: undefined
					}
					suppressStaleReasons={false}
				/>
			)}
			{!freshness && golden && (
				<div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs">
					{/* golden without a report (e.g. probe with no stability spec) */}
					<GoldenIndicator binding={golden} onBind={onBindGolden} />
				</div>
			)}

			{/* R51: status bar immediately under the stale/freshness report. */}
			{stateBlockAfterFreshness && stateBlock}

			{headline && (
				<VerdictBanner
					tone={headline.tone}
					sentence={headline.sentence}
					links={headline.links}
					onDrawer={onDrawer}
				/>
			)}

			{kpis && kpis.length > 0 && <KpiStrip kpis={kpis} onDrawer={onDrawer} />}

			{secondary && secondary.length > 0 && (
				<div className="flex flex-wrap gap-x-4.5 gap-y-1.5 text-xs text-secondary-foreground">
					{secondary.map((kpi) => (
						<span
							key={kpi.label}
							className="inline-flex items-baseline gap-1.5"
						>
							{kpi.label}
							<b className="font-semibold text-foreground tabular-nums">
								{kpi.value}
								{kpi.unit ? ` ${kpi.unit}` : ""}
							</b>
						</span>
					))}
				</div>
			)}

			{actions && (
				<div
					className={cn("flex flex-wrap items-center gap-2", HEADER_ACTIONS)}
				>
					{actions}
				</div>
			)}

			{!stateBlockAfterFreshness && stateBlock}

			{/* Phase D: silence notice — only after the out-of-date window. */}
			{live && <LiveIndicator state={live} variant="notice" />}
		</header>
	);
}
