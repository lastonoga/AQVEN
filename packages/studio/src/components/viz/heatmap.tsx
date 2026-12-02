/**
 * AriHeatmap — run×run ARI matrix (component-architecture §1.3, MX Partition).
 * Platform buckets b0…b6 via lib/tones ariBucket; degenerate pair = hatched
 * neutral + «—» (never a fake bucket); self = «—». Numbers at ≤12 runs.
 * Legend in words (derived from ARI_BUCKET_LEGEND, never color alone).
 * Cell click → pair drawer. Horizontal scroll lives in THIS wrapper only
 * (R27 exception for the matrix table).
 * Visual reference: mockup heatmap() + v3-heatmap-final.
 */
import { Tip } from "@/components/core/tip";
import { fmtScore } from "@/lib/format";
import { ARI_BUCKET_LEGEND, ariBucket, ariWord } from "@/lib/tones";
import { cn } from "@/lib/utils";

/** Bucket palette from the approved mockup (data-viz colors, not tones). */
export const ARI_BUCKET_COLORS: { bg: string; fg: string }[] = [
	{ bg: "#8a3434", fg: "#ffffff" }, // b0 worse than random
	{ bg: "#4b3a3a", fg: "#fca5a5" }, // b1 as random
	{ bg: "#4a4030", fg: "#fcd34d" }, // b2 weak
	{ bg: "#454c59", fg: "#d7dae0" }, // b3 moderate
	{ bg: "#244434", fg: "#bbf7d0" }, // b4 moderate (high)
	{ bg: "#226338", fg: "#dcfce7" }, // b5 near-identical
	{ bg: "#4ade80", fg: "#0f1115" }, // b6 identical
];

const HATCH =
	"repeating-linear-gradient(135deg, transparent 0 3px, rgb(255 255 255 / 24%) 3px 5px)";

/** Legend words + swatches, deduped by word (b3/b4 share «moderate»). */
export function ariLegendItems(): {
	color: string;
	label: string;
	hatched?: boolean;
}[] {
	const seen = new Set<string>();
	const items: { color: string; label: string; hatched?: boolean }[] = [];
	for (const entry of ARI_BUCKET_LEGEND) {
		if (seen.has(entry.word)) continue;
		seen.add(entry.word);
		items.push({
			color: ARI_BUCKET_COLORS[entry.bucket].bg,
			label: entry.word,
		});
	}
	items.push({
		color: "var(--chart-track)",
		label: "degenerate pair",
		hatched: true,
	});
	return items;
}

export function AriHeatmap({
	labels,
	values,
	showNumbers,
	onCellClick,
	className,
}: {
	labels: string[];
	values: (number | null)[][];
	/** default: auto — numbers when ≤12 runs (readable cells). */
	showNumbers?: boolean;
	onCellClick?: (row: number, col: number) => void;
	className?: string;
}) {
	const n = labels.length;
	const numbers = showNumbers ?? n <= 12;
	return (
		<div className={cn("min-w-0", className)}>
			{/* horizontal scroll only here (R27) */}
			<div className="overflow-x-auto rounded-lg border border-border bg-card p-3">
				<table className="border-separate border-spacing-[2px]">
					<thead>
						<tr>
							<th />
							{labels.map((l) => (
								<th
									key={l}
									className="pb-0.5 text-center text-[10px] font-normal text-muted-foreground"
								>
									{l}
								</th>
							))}
						</tr>
					</thead>
					<tbody>
						{labels.map((rowLabel, i) => (
							<tr key={rowLabel}>
								<th className="pr-1.5 text-right text-[11px] font-normal whitespace-nowrap text-secondary-foreground">
									{rowLabel}
								</th>
								{labels.map((colLabel, j) => {
									if (i === j) {
										return (
											<td key={colLabel}>
												<span
													aria-label={`${rowLabel} × ${colLabel}: same run`}
													className="flex size-[26px] cursor-default items-center justify-center rounded border border-border bg-secondary text-[10px] text-muted-foreground"
												>
													—
												</span>
											</td>
										);
									}
									const v = values[i]?.[j] ?? null;
									const deg = v == null;
									const bucket = deg ? null : ARI_BUCKET_COLORS[ariBucket(v)];
									const tip = `${rowLabel} × ${colLabel}: ARI ${
										deg ? "degenerate pair" : fmtScore(v)
									}${deg ? "" : `, ${ariWord(v)}`}`;
									const cell = (
										<span
											style={
												deg
													? {
															background: "var(--chart-track)",
															backgroundImage: HATCH,
														}
													: { background: bucket?.bg, color: bucket?.fg }
											}
											className={cn(
												"flex size-[26px] items-center justify-center rounded border border-border text-[10px] tabular-nums",
												deg && "text-muted-foreground",
												onCellClick && "cursor-pointer hover:brightness-125",
											)}
										>
											{numbers && !deg ? v.toFixed(2) : "—"}
										</span>
									);
									return (
										<td key={colLabel}>
											<Tip content={tip}>
												{onCellClick ? (
													<button
														type="button"
														onClick={() => onCellClick(i, j)}
														aria-label={tip}
														className="block rounded p-0 focus-visible:ring-2 focus-visible:ring-ring"
													>
														{cell}
													</button>
												) : (
													<span
														// biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor — the non-interactive cell needs keyboard tooltip access
														tabIndex={0}
														aria-label={tip}
														className="block cursor-help"
													>
														{cell}
													</span>
												)}
											</Tip>
										</td>
									);
								})}
							</tr>
						))}
					</tbody>
				</table>
			</div>
			{/* legend in words + swatch (never color alone) */}
			<div className="mt-2 flex flex-wrap items-center gap-x-3.5 gap-y-1 text-[11px] text-secondary-foreground">
				{ariLegendItems().map((item) => (
					<span key={item.label} className="inline-flex items-center gap-1.5">
						<span
							aria-hidden
							className="inline-block size-[11px] rounded-[3px] border border-chart-track-border"
							style={{
								background: item.color,
								...(item.hatched ? { backgroundImage: HATCH } : {}),
							}}
						/>
						{item.label}
					</span>
				))}
			</div>
		</div>
	);
}
