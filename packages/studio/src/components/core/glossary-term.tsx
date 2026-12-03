import { glossaryEntry } from "@/lib/glossary";
import { cn } from "@/lib/utils";
/**
 * GlossaryTerm — metric term with EN label + algorithm tooltip (R14/P3).
 * Single source: lib/glossary (32 terms). Unknown key → raw key + explanatory
 * tip (never dropped). Hover AND focus open the tip (Radix).
 * LegendRow — legend in words + swatch (heat/presence legends).
 */
import type * as React from "react";
import { Tip } from "./tip";

export function GlossaryTerm({
	termKey,
	override,
	formula,
	children,
	className,
}: {
	termKey: string;
	override?: { label?: string; tip?: React.ReactNode };
	/** Optional live plugged-in formula shown above the glossary definition. */
	formula?: React.ReactNode;
	children?: React.ReactNode;
	className?: string;
}) {
	const entry = glossaryEntry(termKey);
	const label = override?.label ?? entry.label;
	const tip = override?.tip ?? entry.tip;
	return (
		<Tip
			content={
				<span className="block">
					<strong className="mb-0.5 block font-semibold text-accent">
						{label}
					</strong>
					{formula && (
						<code className="my-1 block rounded border border-border/60 bg-muted/60 px-1.5 py-0.5 font-mono text-[11px] text-foreground tabular-nums">
							{formula}
						</code>
					)}
					<span className="block">{tip}</span>
				</span>
			}
		>
			<span
				// biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor — the glossary term is non-interactive text
				tabIndex={0}
				className={cn(
					"cursor-help underline decoration-dotted decoration-current/55 underline-offset-3",
					className,
				)}
			>
				{children ?? label}
			</span>
		</Tip>
	);
}

export function LegendRow({
	items,
	className,
}: {
	/* `wide` renders the swatch as a bar — for a gradient scale (e.g. the
	   Between-runs red→green presence heat). `color` may then be a CSS
	   gradient. Optional, so existing square-swatch legends are unchanged. */
	items: { color: string; label: string; wide?: boolean }[];
	className?: string;
}) {
	return (
		<div
			className={cn(
				"flex flex-wrap items-center gap-x-3.5 gap-y-1 text-[11px] text-secondary-foreground",
				className,
			)}
		>
			{items.map((item) => (
				<span key={item.label} className="inline-flex items-center gap-1.5">
					<span
						aria-hidden
						className={cn(
							"inline-block rounded-[3px] border border-chart-track-border",
							item.wide ? "h-[11px] w-16" : "size-[11px]",
						)}
						style={{ background: item.color }}
					/>
					{item.label}
				</span>
			))}
		</div>
	);
}
