import { fmtScore } from "@/lib/format";
import { ARI_METER_RANGE, ariTone, ariWord } from "@/lib/tones";
import { cn } from "@/lib/utils";
import type { Tone } from "@aqven/shared";
/**
 * Metric carriers — inline SVG, honest scales (component-architecture §1.3).
 * Meter: 0…max linear bar with threshold; null → empty track (never a fake 0).
 * AriMeter: ARI axis [−0.2…1], fill from the zero (chance) line, left when <0;
 *           tone from platform buckets (lib/tones ariTone).
 * ScoreBar: score vs threshold, «pass ≥ t» with glossary mechanism tip.
 * Delta: signed ▲▼→ with invert logic for cost/duration.
 */
import { MoveRight, TrendingDown, TrendingUp } from "lucide-react";
import { GlossaryTerm } from "./glossary-term";
import { Tip } from "./tip";

const TONE_FILL: Record<Tone, string> = {
	success: "var(--success)",
	warning: "var(--warning)",
	error: "var(--error)",
	info: "var(--info)",
	neutral: "var(--secondary-foreground)",
};

function clamp01(v: number): number {
	return Math.min(1, Math.max(0, v));
}

/* ---------- Meter ---------- */

export function Meter({
	value,
	max = 1,
	threshold,
	tone = "neutral",
	className,
	label,
}: {
	value: number | null;
	max?: number;
	threshold?: number;
	tone?: Tone;
	className?: string;
	label?: string;
}) {
	const frac = value == null || max <= 0 ? null : clamp01(value / max);
	const thPct =
		threshold != null && max > 0 ? clamp01(threshold / max) * 100 : null;
	/* R40: rounded-full track + fill (pill), threshold marker stays crisp. */
	return (
		<div
			role="img"
			aria-label={
				label ??
				(value == null
					? "not measured"
					: `${fmtScore(value)} of ${fmtScore(max)}${threshold != null ? `, threshold ${fmtScore(threshold)}` : ""}`)
			}
			className={cn("relative mt-2 h-2 w-full rounded-full", className)}
			style={{
				background: "var(--chart-track)",
				boxShadow: "inset 0 0 0 1px var(--chart-track-border)",
			}}
		>
			{frac != null && frac > 0 && (
				<div
					className="absolute inset-y-0 left-0 rounded-full"
					style={{ width: `${frac * 100}%`, background: TONE_FILL[tone] }}
				/>
			)}
			{thPct != null && (
				<div
					aria-hidden
					className="absolute -top-0.5 -bottom-0.5 w-[1.5px] rounded-full bg-foreground"
					style={{ left: `${thPct}%` }}
				/>
			)}
		</div>
	);
}

/* ---------- AriMeter ---------- */

export function AriMeter({
	value,
	tone,
	className,
}: {
	value: number | null;
	tone?: Tone;
	className?: string;
}) {
	const { lo, hi } = ARI_METER_RANGE;
	const span = hi - lo;
	const pct = (v: number) =>
		((Math.min(hi, Math.max(lo, v)) - lo) / span) * 100;
	const zeroPct = pct(0);
	const fillTone = tone ?? (value == null ? "neutral" : ariTone(value));
	const valuePct = value == null ? null : pct(value);
	/* R40: rounded-full track + fill; fill grows from the zero (chance) line. */
	return (
		<div
			role="img"
			aria-label={
				value == null
					? "ARI not measured"
					: `ARI ${fmtScore(value)} — ${ariWord(value)}`
			}
			className={cn("relative mt-2 h-3 w-full rounded-full", className)}
			style={{
				background: "var(--chart-track)",
				boxShadow: "inset 0 0 0 1px var(--chart-track-border)",
			}}
		>
			{valuePct != null && Math.abs(valuePct - zeroPct) > 0.01 && (
				<div
					className="absolute inset-y-0 rounded-full"
					style={{
						left: `${Math.min(zeroPct, valuePct)}%`,
						width: `${Math.abs(valuePct - zeroPct)}%`,
						background: TONE_FILL[fillTone],
					}}
				/>
			)}
			{/* zero (chance) line */}
			<div
				aria-hidden
				className="absolute -top-0.5 -bottom-0.5 w-[1.5px] rounded-full bg-foreground"
				style={{ left: `${zeroPct}%` }}
			/>
		</div>
	);
}

/* ---------- ScoreBar ---------- */

export function ScoreBar({
	score,
	threshold,
	termKey = "match",
	max = 1,
	showThreshold = true,
	className,
}: {
	score: number | null;
	threshold: number;
	termKey?: string;
	max?: number;
	/** Hide redundant "pass ≥ X" caption when column header already states the gate. */
	showThreshold?: boolean;
	className?: string;
}) {
	const below = score == null || score < threshold;
	const frac = score == null || max <= 0 ? null : clamp01(score / max);
	const thPct = max > 0 ? clamp01(threshold / max) * 100 : null;
	const summaryLabel =
		score == null
			? `score not measured, pass ≥ ${fmtScore(threshold, 2)}`
			: `score ${fmtScore(score)} · gate ≥ ${fmtScore(threshold, 2)} (${below ? "below gate" : "passed"})`;
	const inner = (
		<span
			className={cn(
				"inline-flex items-center gap-1.5 whitespace-nowrap",
				!showThreshold && "cursor-help",
				className,
			)}
		>
			{/* R40: rounded-full track + fill, same 64×8 footprint as before. */}
			<span
				role="img"
				aria-label={summaryLabel}
				className="relative block h-2 w-16 shrink-0 rounded-full"
				style={{
					background: "var(--chart-track)",
					boxShadow: "inset 0 0 0 1px var(--chart-track-border)",
				}}
			>
				{frac != null && frac > 0 && (
					<span
						className="absolute inset-y-0 left-0 rounded-full"
						style={{
							width: `${frac * 100}%`,
							background: below ? "var(--error)" : "var(--success)",
						}}
					/>
				)}
				{thPct != null && (
					<span
						aria-hidden
						className="absolute -top-0.5 -bottom-0.5 w-[2px] rounded-full bg-foreground"
						style={{ left: `${thPct}%` }}
					/>
				)}
			</span>
			<span className="tabular-nums text-xs">{fmtScore(score)}</span>
			{showThreshold && (
				<GlossaryTerm
					termKey={termKey}
					className="text-[11px] text-secondary-foreground"
				>
					pass ≥ {fmtScore(threshold, 2)}
				</GlossaryTerm>
			)}
		</span>
	);
	if (!showThreshold) {
		return <Tip content={summaryLabel}>{inner}</Tip>;
	}
	return inner;
}

/* ---------- Delta ---------- */

export function Delta({
	value,
	invert = false,
	suffix = "",
	flatEps = 1e-9,
	tip = "vs base run",
	fmt,
	className,
}: {
	value: number;
	invert?: boolean;
	suffix?: string;
	flatEps?: number;
	tip?: string;
	fmt?: (v: number) => string;
	className?: string;
}) {
	const flat = Math.abs(value) <= flatEps;
	const positive = value > 0;
	// invert: for cost/duration lower is better
	const tone: Tone = flat
		? "neutral"
		: positive === !invert
			? "success"
			: "error";
	const Icon = flat ? MoveRight : positive ? TrendingUp : TrendingDown;
	const text = fmt
		? fmt(value)
		: Number.isInteger(value)
			? String(value)
			: value.toFixed(3);
	const toneClass =
		tone === "success"
			? "text-success"
			: tone === "error"
				? "text-error"
				: "text-secondary-foreground";
	return (
		<Tip content={tip}>
			<span
				className={cn(
					"tabular-nums inline-flex cursor-help items-center gap-0.5 text-xs font-semibold whitespace-nowrap",
					toneClass,
					className,
				)}
				aria-label={`${positive && !flat ? "+" : ""}${text}${suffix} ${tip}`}
			>
				<Icon aria-hidden className="size-3.5" strokeWidth={1.75} />
				{!flat && positive ? "+" : ""}
				{text}
				{suffix}
			</span>
		</Tip>
	);
}
