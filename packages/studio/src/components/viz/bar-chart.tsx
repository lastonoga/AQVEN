/**
 * BarChart — bars FROM ZERO (no truncated axis, R10).
 * Anti-collision permanent labels:
 * - Uniform series: first & last bar only (never 10 colliding "$0.003" labels).
 * - Dense series (n > 6): min, max, and outlier (>1.5×avg) bars only, filtered
 *   by horizontal/vertical separation so adjacent labels never overlap.
 * - Every bar carries a crisp <Tip> with exact formatted value on hover/focus.
 */
import { Tip } from "@/components/core/tip";
import { cn } from "@/lib/utils";
import {
	CHART_EXACT_FMT,
	CHART_FMT,
	type FmtKind,
	useContainerWidth,
} from "./chart-utils";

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
	const exactFmt = CHART_EXACT_FMT[fmtKind];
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
	const allEqual = Math.abs(maxV - minV) < 1e-9;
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

	/* Select non-colliding permanent value label indices. */
	const firstMaxIdx = values.indexOf(maxV);
	const firstMinIdx = values.indexOf(minV);
	const candidateIndices: number[] = [];
	if (allEqual) {
		candidateIndices.push(0);
		if (n > 1) candidateIndices.push(n - 1);
	} else if (n > 6) {
		candidateIndices.push(firstMaxIdx, firstMinIdx);
		const outlierIdxs = values
			.map((v, idx) => ({ v, idx }))
			.filter(({ v }) => outlier && v > 1.5 * avg)
			.sort((a, b) => b.v - a.v)
			.map(({ idx }) => idx);
		candidateIndices.push(...outlierIdxs);
	} else {
		candidateIndices.push(firstMaxIdx, n - 1, firstMinIdx);
		values.forEach((v, idx) => {
			if (outlier && v > 1.5 * avg) candidateIndices.push(idx);
		});
	}

	const shownIndices = new Set<number>();
	const placedBoxes: { x: number; y: number; halfW: number }[] = [];
	for (const idx of candidateIndices) {
		if (idx < 0 || idx >= n || shownIndices.has(idx)) continue;
		const v = values[idx] ?? 0;
		const barValY = valueY(v);
		const yTop = Math.min(barValY, zeroY);
		const bh = Math.abs(barValY - zeroY);
		const xBar = px + idx * gap + (gap - bw) / 2;
		const labelText = fmt(v);
		const halfW = Math.max(16, labelText.length * 3.5);
		const labelCenterX =
			idx === n - 1
				? w - px - halfW
				: idx === 0
					? Math.max(px + halfW, xBar + bw / 2)
					: xBar + bw / 2;
		const labelY = v < 0 ? Math.min(yTop + bh + 12, pt + ih - 2) : yTop - 3;
		const collides = placedBoxes.some(
			(prev) =>
				Math.abs(labelCenterX - prev.x) < halfW + prev.halfW + 6 &&
				Math.abs(labelY - prev.y) < 14,
		);
		if (!collides) {
			shownIndices.add(idx);
			placedBoxes.push({ x: labelCenterX, y: labelY, halfW });
		}
	}

	return (
		<div ref={ref} className={cn("w-full", className)}>
			<svg
				width={w}
				height={h}
				viewBox={`0 0 ${w} ${h}`}
				role="img"
				aria-label={`${n} bars from zero, max ${fmt(maxV)}. ${tip}`}
				className="block max-w-full overflow-visible"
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
					const showVal = shownIndices.has(i);
					const rawLabel = labels?.[i];
					const barPrefix =
						rawLabel != null
							? /^\d+$/.test(rawLabel)
								? `Rep ${rawLabel}`
								: rawLabel
							: `Run ${i + 1}`;
					const barTipText = `${barPrefix}: ${exactFmt(v)}${isOut ? " (outlier >1.5×avg)" : ""}`;
					const textAnchor =
						i === n - 1 ? "end" : i === 0 && n > 6 ? "start" : "middle";
					const textX =
						i === n - 1 ? w - px : i === 0 && n > 6 ? px : x + bw / 2;
					return (
						<Tip
							// biome-ignore lint/suspicious/noArrayIndexKey: static ordered series — recomputed wholesale, never reordered; index is the stable identity
							key={i}
							content={barTipText}
						>
							<g tabIndex={0} className="cursor-help outline-none">
								<rect
									x={x}
									y={y}
									width={bw}
									height={bh}
									rx={Math.min(3, bw / 2)}
									fill={isOut ? "var(--warning)" : "var(--accent)"}
								>
									<title>{barTipText}</title>
								</rect>
								{showVal && (
									<text
										x={textX}
										y={v < 0 ? Math.min(y + bh + 12, pt + ih - 2) : y - 3}
										textAnchor={textAnchor}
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
						</Tip>
					);
				})}
			</svg>
		</div>
	);
}
