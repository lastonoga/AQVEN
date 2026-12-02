/**
 * Sparkline — inline trend of the last N runs (component-architecture §1.3).
 * shared=[min,max] → one honest axis across rows (stated by the caller in the
 * column header); shared=null → LOCAL scale from this row's data + headroom
 * (R37), stated in the tip. Endpoint dot + readable latest value at right,
 * subtle high/low marks, target line, gaps NOT interpolated. No axes/grid.
 * Visual reference: mockup sparkline() + v3-overview-shared-sparklines.
 */
import { Tip } from "@/components/core/tip";
import { cn } from "@/lib/utils";
import {
	lastPresentIndex,
	lineSegments,
	localScale,
	pointsAttr,
} from "./chart-utils";

export function Sparkline({
	values,
	shared = null,
	target = null,
	w = 110,
	h = 24,
	fmt = (x) => x.toFixed(2),
	className,
}: {
	values: (number | null)[];
	shared?: [number, number] | null;
	target?: number | null;
	w?: number;
	h?: number;
	fmt?: (v: number) => string;
	className?: string;
}) {
	const present = values.filter((v): v is number => v != null);
	if (present.length === 0) {
		return (
			<Tip content="No values in this series yet.">
				<span
					// biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor / chart — keyboard access to the tooltip
					tabIndex={0}
					className={cn(
						"inline-flex cursor-help items-center text-xs text-muted-foreground",
						className,
					)}
				>
					—
				</span>
			</Tip>
		);
	}
	const [lo, hi] = shared ?? localScale(present);
	const px = 3;
	const py = 4;
	const iw = w - px * 2;
	const ih = h - py * 2;
	const n = values.length;
	const X = (i: number) => px + (n > 1 ? (i / (n - 1)) * iw : iw / 2);
	const Y = (v: number) =>
		py + ih - ((Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo)) * ih;
	const segs = lineSegments(values, X, Y);
	const hiV = Math.max(...present);
	const loV = Math.min(...present);
	const hiI = values.indexOf(hiV);
	const loI = values.indexOf(loV);
	const lastI = lastPresentIndex(values);
	const last = lastI >= 0 ? values[lastI] : null;
	const scaleTip = `Scale ${lo.toFixed(2)}–${hi.toFixed(2)} (${
		shared ? "shared across rows" : "local, from this row data"
	}). Dot = latest run; grey dots = high/low. Gaps not joined.`;
	return (
		<span className={cn("inline-flex items-center gap-1.5", className)}>
			<Tip content={scaleTip}>
				<svg
					width={w}
					height={h}
					viewBox={`0 0 ${w} ${h}`}
					// biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor / chart — keyboard access to the tooltip
					tabIndex={0}
					role="img"
					aria-label={`Trend of ${present.length} values, latest ${
						last != null ? fmt(last) : "missing"
					}. ${scaleTip}`}
					className="block shrink-0 cursor-help overflow-visible"
				>
					{target != null && (
						<line
							x1={px}
							y1={Y(target)}
							x2={w - px}
							y2={Y(target)}
							stroke="var(--muted-foreground)"
							strokeWidth="1"
							strokeDasharray="3 3"
						/>
					)}
					{segs.map((s, i) => (
						<polyline
							// biome-ignore lint/suspicious/noArrayIndexKey: static ordered series — recomputed wholesale, never reordered; index is the stable identity
							key={i}
							fill="none"
							stroke="var(--accent)"
							strokeWidth="1.5"
							points={pointsAttr(s)}
						/>
					))}
					{/* high/low marks — grey, secondary to the endpoint dot */}
					<circle
						cx={X(hiI)}
						cy={Y(hiV)}
						r="1.6"
						fill="var(--muted-foreground)"
					/>
					<circle
						cx={X(loI)}
						cy={Y(loV)}
						r="1.6"
						fill="var(--muted-foreground)"
					/>
					{last != null && (
						<circle cx={X(lastI)} cy={Y(last)} r="2.2" fill="var(--accent)" />
					)}
				</svg>
			</Tip>
			<span className="text-xs font-semibold tabular-nums">
				{last != null ? fmt(last) : ""}
			</span>
		</span>
	);
}
