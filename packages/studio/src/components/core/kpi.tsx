import { Card } from "@/components/ui/card";
import { ratioTone } from "@/lib/tones";
import { cn } from "@/lib/utils";
import type { KpiDescriptor } from "@aqven/shared";
/**
 * KpiCard / KpiStrip / MetaStrip (component-architecture §1.2–1.3).
 * Data-first: everything comes from KpiDescriptor (@aqven/shared).
 * R34: text-valued KPIs (model/dataset/reference) — smaller font, wrap,
 * tooltip with the full value. P2: secondary context is ALWAYS visible.
 * MetaStrip = matrix infra as KPI cards in the header (R32), not a text row.
 */
import { Link } from "react-router-dom";
import { GlossaryTerm } from "./glossary-term";
import { AriMeter, Meter } from "./meters";
import { NaBadge } from "./na-badge";
import { Tip } from "./tip";

export type KpiLinkTarget = { label: string; to?: string; drawer?: string };

export type RichKpiDescriptor = KpiDescriptor & {
	/** Optional live plugged-in formula shown in the hover tooltip. */
	formula?: string;
};

function KpiLink({
	link,
	onDrawer,
}: {
	link: KpiLinkTarget;
	onDrawer?: (id: string) => void;
}) {
	const cls =
		"text-[11px] font-medium text-accent hover:underline underline-offset-3";
	if (link.to) {
		return (
			<Link to={link.to} className={cls}>
				{link.label}
			</Link>
		);
	}
	return (
		<button
			type="button"
			className={cn(cls, "cursor-pointer")}
			onClick={() => link.drawer && onDrawer?.(link.drawer)}
		>
			{link.label}
		</button>
	);
}

export function KpiCard({
	kpi,
	onDrawer,
	className,
}: {
	kpi: RichKpiDescriptor;
	onDrawer?: (id: string) => void;
	className?: string;
}) {
	const label = kpi.termKey ? (
		<GlossaryTerm termKey={kpi.termKey} formula={kpi.formula}>
			{kpi.label}
		</GlossaryTerm>
	) : kpi.formula ? (
		<Tip
			content={
				<code className="font-mono text-[11px] tabular-nums">
					{kpi.formula}
				</code>
			}
		>
			<span
				// biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor
				tabIndex={0}
				className="cursor-help underline decoration-dotted decoration-current/55 underline-offset-3"
			>
				{kpi.label}
			</span>
		</Tip>
	) : (
		kpi.label
	);
	const valueText = String(kpi.value);
	/* no-golden honesty: an «n/a» value renders as a neutral badge + reason
	   tooltip, never as a big fake number (owner @106). */
	const value =
		valueText === "n/a" ? (
			<div className="mt-1.5">
				<NaBadge reason={kpi.secondary ?? "not applicable"} />
			</div>
		) : kpi.text ? (
			<Tip content={valueText}>
				<div className="mt-1 cursor-help text-sm leading-snug font-medium break-words">
					{valueText}
				</div>
			</Tip>
		) : (
			<div className="mt-1 text-xl leading-tight font-semibold tracking-tight tabular-nums">
				{valueText}
				{kpi.unit && (
					<span className="ml-1 text-[13px] font-normal tracking-normal text-secondary-foreground">
						{kpi.unit}
					</span>
				)}
			</div>
		);
	return (
		<Card
			className={cn(
				"min-w-0 gap-0 rounded-lg px-4 py-3.5 shadow-none",
				className,
			)}
		>
			<div className="text-xs font-medium text-secondary-foreground">
				{label}
			</div>
			{value}
			{kpi.meter &&
				(kpi.meter.kind === "ari" ? (
					<AriMeter value={kpi.meter.value} />
				) : (
					<Meter
						value={kpi.meter.value}
						threshold={kpi.meter.threshold}
						tone={
							kpi.meter.value == null
								? "neutral"
								: ratioTone(kpi.meter.value, kpi.meter.threshold)
						}
					/>
				))}
			{/* P2: secondary context always visible (min-height keeps tiles aligned) */}
			<div className="mt-1.5 min-h-[30px] text-[11px] leading-normal text-secondary-foreground">
				{kpi.secondary}
			</div>
			{kpi.link && (
				<div className="mt-1">
					<KpiLink link={kpi.link} onDrawer={onDrawer} />
				</div>
			)}
		</Card>
	);
}

const STRIP_COLS: Record<number, string> = {
	1: "grid-cols-1",
	2: "grid-cols-1 sm:grid-cols-2",
	3: "grid-cols-1 sm:grid-cols-3",
	4: "grid-cols-2 xl:grid-cols-4",
	5: "grid-cols-2 xl:grid-cols-5",
};

export function KpiStrip({
	kpis,
	onDrawer,
	className,
}: {
	kpis: RichKpiDescriptor[];
	onDrawer?: (id: string) => void;
	className?: string;
}) {
	if (kpis.length === 0) return null;
	const cols =
		STRIP_COLS[Math.min(5, Math.max(1, kpis.length))] ?? STRIP_COLS[5];
	return (
		<div className={cn("grid gap-3", cols, className)}>
			{kpis.map((kpi) => (
				<KpiCard key={kpi.label} kpi={kpi} onDrawer={onDrawer} />
			))}
		</div>
	);
}

/** Matrix infra KPI cards in the header (R32/R34) — same anatomy as KpiStrip. */
export function MetaStrip({
	kpis,
	onDrawer,
	className,
}: {
	kpis: KpiDescriptor[];
	onDrawer?: (id: string) => void;
	className?: string;
}) {
	return <KpiStrip kpis={kpis} onDrawer={onDrawer} className={className} />;
}
