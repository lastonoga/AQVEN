/**
 * BarChart — bars FROM ZERO (no truncated axis, R10). Value labels only on
 * latest + max + outlier (>1.5×avg, warning fill); minimal data-ink.
 * Responsive: re-rendered to container width (scale 1, no internal scroll).
 * Visual reference: mockup barChart() + v3-matrix-runs-bars.
 */
import { Tip } from "@/components/core/tip";
import { cn } from "@/lib/utils";
import { CHART_FMT, type FmtKind, useContainerWidth } from "./chart-utils";

export function BarChart({
	values,
	fmtKind = "int",
	labels = null,
	outlier = true,
	height = 130,
	className,
}: {
	values: number[];
	fmtKind?: FmtKind;
	labels?: string[] | null;
	outlier?: boolean;
	height?: number;
	className?: string;
}) {
	const [ref, width] = useContainerWidth<HTMLDivElement>();
	if (values.length === 0) {
		return (
			<div ref={ref} className={cn("text-xs text-muted-foreground", className)}>
				No data in this series yet.
			</div>
		);
	}
	const fmt = CHART_FMT[fmtKind];
	const w = Math.max(140, width);
	const h = height;
	const px = 6;
	const pt = 14;
	const pb = labels ? 16 : 6;
	const iw = w - px * 2;
	const ih = h - pt - pb;
	const n = values.length;
	const maxV = Math.max(...values);
	const minV = Math.min(...values);
	const domainMax = maxV > 0 ? maxV * 1.12 : minV === 0 && maxV === 0 ? 1 : 0;
	const domainMin = minV < 0 ? minV * 1.12 : 0;
	const domainSpan = domainMax - domainMin || 1;
	const zeroY = pt + (domainMax / domainSpan) * ih;
	const valueY = (value: number): number =>
		pt + ((domainMax - value) / domainSpan) * ih;
	const avg = values.reduce((a, b) => a + b, 0) / n;
	const gap = iw / n;
	const bw = gap * 0.62;
	const tip = "Bars from zero. Outlier >1.5×avg highlighted.";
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
					aria-label={`${n} bars from zero, max ${fmt(maxV)}. ${tip}`}
					className="block max-w-full cursor-help overflow-visible"
				>
					<line
						x1={px}
						y1={zeroY}
						x2={w - px}
						y2={zeroY}
						stroke="var(--chart-track-border)"
						strokeWidth="1"
					/>
					{values.map((v, i) => {
						const barValueY = valueY(v);
						const bh = Math.abs(barValueY - zeroY);
						const x = px + i * gap + (gap - bw) / 2;
						const y = Math.min(barValueY, zeroY);
						const isOut = outlier && v > 1.5 * avg;
						const showVal = i === n - 1 || v === maxV || isOut;
						const barLabel = labels?.[i] ?? `Run ${i + 1}`;
						return (
							<g
								// biome-ignore lint/suspicious/noArrayIndexKey: static ordered series — recomputed wholesale, never reordered; index is the stable identity
								key={i}
							>
								<rect
									x={x}
									y={y}
									width={bw}
									height={bh}
									rx={Math.min(3, bw / 2)}
									fill={isOut ? "var(--warning)" : "var(--accent)"}
								>
									<title>{`${barLabel}: ${fmt(v)}${isOut ? " (outlier >1.5×avg)" : ""}`}</title>
								</rect>
								{showVal && (
									<text
										x={i === n - 1 ? w - px : x + bw / 2}
										y={v < 0 ? Math.min(y + bh + 12, pt + ih - 2) : y - 3}
										textAnchor={i === n - 1 ? "end" : "middle"}
										className="fill-foreground text-[11px] tabular-nums"
									>
										{fmt(v)}
									</text>
								)}
								{labels && (
									<text
										x={x + bw / 2}
										y={h - 4}
										textAnchor="middle"
										className="fill-muted-foreground text-[10px]"
									>
										{labels[i]}
									</text>
								)}
							</g>
						);
					})}
				</svg>
			</Tip>
		</div>
	);
}
