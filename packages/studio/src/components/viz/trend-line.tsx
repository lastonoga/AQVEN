/**
 * TrendLine — series on a FIXED axis (min…max, comparable magnitudes).
 * Target line + label, latest dot + value, min/max ticks, optional x labels,
 * gaps break the line. Responsive: re-rendered to the container width via
 * ResizeObserver (scale 1, readable type, no internal scroll — R27).
 * Visual reference: mockup trendLine() + v3-probe-trendline2.
 */
import { Tip } from "@/components/core/tip";
import { cn } from "@/lib/utils";
import {
	lastPresentIndex,
	lineSegments,
	pointsAttr,
	useContainerWidth,
} from "./chart-utils";

export function TrendLine({
	values,
	min = 0,
	max = 1,
	target = null,
	labels = null,
	height = 160,
	fmt = (x) => x.toFixed(3),
	className,
}: {
	values: (number | null)[];
	min?: number;
	max?: number;
	target?: number | null;
	labels?: string[] | null;
	height?: number;
	fmt?: (v: number) => string;
	className?: string;
}) {
	const [ref, width] = useContainerWidth<HTMLDivElement>();
	const present = values.filter((v): v is number => v != null);
	if (present.length === 0) {
		return (
			<div ref={ref} className={cn("text-xs text-muted-foreground", className)}>
				No data in this series yet.
			</div>
		);
	}
	const w = Math.max(140, width);
	const h = height;
	const px = 30;
	const py = 12;
	const pr = 12;
	const pb = labels ? 18 : 8;
	const iw = w - px - pr;
	const ih = h - py - pb;
	const n = values.length;
	const X = (i: number) => px + (n > 1 ? (i / (n - 1)) * iw : iw / 2);
	const Y = (v: number) =>
		py + ih - Math.max(0, Math.min(1, (v - min) / (max - min))) * ih;
	const segs = lineSegments(values, X, Y);
	const lastI = lastPresentIndex(values);
	const last = lastI >= 0 ? values[lastI] : null;
	const tip = `Fixed axis ${min}–${max}. Gaps not joined.`;
	return (
		<div ref={ref} className={cn("w-full", className)}>
			<Tip content={tip}>
				<svg
					width={w}
					height={h}
					viewBox={`0 0 ${w} ${h}`}
					// biome-ignore lint/a11y/noNoninteractiveTabindex: focusable chart (role=img) — keyboard access to the tooltip
					tabIndex={0}
					role="img"
					aria-label={`Trend on fixed axis ${min} to ${max}, latest ${
						last != null ? fmt(last) : "missing"
					}. ${tip}`}
					className="block max-w-full cursor-help overflow-visible"
				>
					{/* min/max ticks + gridlines */}
					{[min, max].map((t) => (
						<g key={t}>
							<text
								x={px - 5}
								y={Y(t) + 3}
								textAnchor="end"
								className="fill-muted-foreground text-[10px] tabular-nums"
							>
								{t}
							</text>
							<line
								x1={px}
								y1={Y(t)}
								x2={w - pr}
								y2={Y(t)}
								stroke="var(--border)"
								strokeWidth="0.5"
							/>
						</g>
					))}
					{target != null && (
						<g>
							<line
								x1={px}
								y1={Y(target)}
								x2={w - pr}
								y2={Y(target)}
								stroke="var(--warning)"
								strokeWidth="1"
								strokeDasharray="4 3"
							/>
							<text
								x={px + 4}
								y={Y(target) - 4}
								textAnchor="start"
								className="fill-warning text-[10px] tabular-nums"
							>
								target {target}
							</text>
						</g>
					)}
					{segs.map((s, i) => (
						<polyline
							// biome-ignore lint/suspicious/noArrayIndexKey: static ordered series — recomputed wholesale, never reordered; index is the stable identity
							key={i}
							fill="none"
							stroke="var(--accent)"
							strokeWidth="1.6"
							points={pointsAttr(s)}
						/>
					))}
					{last != null && (
						<g>
							<circle cx={X(lastI)} cy={Y(last)} r="2.5" fill="var(--accent)" />
							<text
								x={X(lastI)}
								y={Y(last) - 6}
								textAnchor="end"
								className="fill-foreground text-[13px] font-semibold tabular-nums"
							>
								{fmt(last)}
							</text>
						</g>
					)}
					{labels?.map((l, i) => (
						<text
							// biome-ignore lint/suspicious/noArrayIndexKey: static ordered series — recomputed wholesale, never reordered; index is the stable identity
							key={i}
							x={X(i)}
							y={h - 4}
							textAnchor="middle"
							className="fill-muted-foreground text-[10px]"
						>
							{l}
						</text>
					))}
				</svg>
			</Tip>
		</div>
	);
}
