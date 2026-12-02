import { Card } from "@/components/core/layout";
import { cn } from "@/lib/utils";
/**
 * ChartBox — chart container: title + hint row above an adaptive SVG.
 * NO internal scroll (R27): the chart itself re-renders to this box's width.
 * shadcn-first: dense Card surface from the core layer.
 */
import type * as React from "react";

export function ChartBox({
	title,
	hint,
	children,
	className,
}: {
	title: React.ReactNode;
	hint?: React.ReactNode;
	children: React.ReactNode;
	className?: string;
}) {
	return (
		<Card className={cn("min-w-0", className)}>
			<div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
				<span className="text-[13px] font-medium">{title}</span>
				{hint != null && (
					<span className="text-[11px] text-secondary-foreground">{hint}</span>
				)}
			</div>
			{children}
		</Card>
	);
}
