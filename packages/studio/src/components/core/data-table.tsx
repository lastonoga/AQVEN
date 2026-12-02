import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import { cn } from "@/lib/utils";
/**
 * DataTable — data-first table over shadcn Table (§1.4).
 * Columns/rows come from DTOs, never literals. Features:
 * - whole-cell heat (R12): render may return { content, bg } → bg fills the
 *   ENTIRE cell (padding moves to an inner block);
 * - sticky first column (horizontal scroll stays readable);
 * - rowlink → drawer (click/Enter/Space);
 * - termKey headers → GlossaryTerm (EN label + algorithm);
 * - num columns right-aligned tabular figures;
 * - horizontal scroll ONLY in this wrapper (R27), with edge-fade affordance
 *   and a keyboard-focusable scroll region (R83/@360: up to 20 rep columns);
 * - «Showing N of M» outside the scroll area when a top-N slice is displayed
 *   (no hardcoded truncation — full access via footer action/pagination).
 */
import { useEffect, useRef, useState } from "react";
import type * as React from "react";
import { GlossaryTerm } from "./glossary-term";
import { Tip } from "./tip";

export type HeatCell = {
	content: React.ReactNode;
	/** CSS background for the WHOLE cell (heat 0→1, diff tints, …). */
	bg?: string;
	className?: string;
};

export type Column<T> = {
	key: string;
	label: React.ReactNode;
	termKey?: string;
	tip?: string;
	num?: boolean;
	className?: string;
	render?: (row: T) => React.ReactNode | HeatCell;
};

function isHeatCell(v: React.ReactNode | HeatCell): v is HeatCell {
	/* A {content} object is a heat cell even without bg/className keys —
	   React elements never carry a plain «content» key. */
	return typeof v === "object" && v !== null && "content" in v;
}

export function DataTable<T>({
	columns,
	rows,
	rowKey,
	stickyFirst = false,
	size = "md",
	onRowClick,
	rowTitle,
	total,
	footer,
	className,
}: {
	columns: Column<T>[];
	rows: T[];
	rowKey: (row: T, index: number) => string;
	stickyFirst?: boolean;
	size?: "sm" | "md";
	onRowClick?: (row: T) => void;
	/** Per-row tooltip + aria label (e.g. a cluster's canonical value when
	    the table has no anchor column — R82/@351). Optional. */
	rowTitle?: (row: T) => string | undefined;
	/** Full count when `rows` is a display slice → «Showing N of M». */
	total?: number;
	/** Full-access action next to the count (e.g. «Show all», drawer link). */
	footer?: React.ReactNode;
	className?: string;
}) {
	const compact = size === "sm";
	const cellPad = compact ? "px-2.5 py-1" : "px-2.5 py-1.5";
	const stickyCls =
		"sticky left-0 z-[1] bg-background group-hover/row:bg-muted";

	/* R83 (@360): wide tables (up to 20 reps) scroll horizontally INSIDE the
	   table container only. Edge fades signal hidden columns; the region is
	   keyboard-focusable so arrow keys scroll it without trapping page focus. */
	const wrapRef = useRef<HTMLDivElement>(null);
	const [edge, setEdge] = useState({ left: false, right: false });
	useEffect(() => {
		const scroller = wrapRef.current?.querySelector<HTMLElement>(
			'[data-slot="table-container"]',
		);
		if (!scroller) return;
		scroller.tabIndex = 0;
		scroller.setAttribute("role", "region");
		scroller.setAttribute("aria-label", "Scrollable table");
		const update = () => {
			const { scrollLeft, scrollWidth, clientWidth } = scroller;
			setEdge({
				left: scrollLeft > 1,
				right: scrollLeft < scrollWidth - clientWidth - 1,
			});
		};
		update();
		scroller.addEventListener("scroll", update, { passive: true });
		/* Watch the viewport (scroller) AND the content (table): column/row
		   changes resize the table, viewport changes resize the box. */
		const ro = new ResizeObserver(update);
		ro.observe(scroller);
		const table = scroller.querySelector("table");
		if (table) ro.observe(table);
		return () => {
			scroller.removeEventListener("scroll", update);
			ro.disconnect();
		};
	}, []);

	return (
		<div className={cn("min-w-0", className)}>
			<div
				ref={wrapRef}
				className="relative overflow-hidden rounded-lg border border-border bg-card"
			>
				<Table
					className={cn(
						"text-[13px]",
						compact && "[&_th]:h-8 [&_th]:text-[11px]",
					)}
				>
					<TableHeader>
						<TableRow className="hover:bg-transparent">
							{columns.map((col, i) => {
								const label = col.termKey ? (
									<GlossaryTerm key={col.key} termKey={col.termKey}>
										{col.label}
									</GlossaryTerm>
								) : (
									col.label
								);
								const head = (
									<TableHead
										key={col.key}
										className={cn(
											"text-xs font-medium text-secondary-foreground",
											col.num && "text-right",
											stickyFirst && i === 0 && stickyCls,
											col.className,
										)}
									>
										{col.tip ? (
											<Tip content={col.tip}>
												{/* biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor — the header text is non-interactive content */}
												<span tabIndex={0} className="cursor-help">
													{label}
												</span>
											</Tip>
										) : (
											label
										)}
									</TableHead>
								);
								return head;
							})}
						</TableRow>
					</TableHeader>
					<TableBody>
						{rows.map((row, ri) => (
							<TableRow
								key={rowKey(row, ri)}
								className={cn("group/row", onRowClick && "cursor-pointer")}
								onClick={onRowClick ? () => onRowClick(row) : undefined}
								onKeyDown={
									onRowClick
										? (e) => {
												if (e.key === "Enter" || e.key === " ") {
													e.preventDefault();
													onRowClick(row);
												}
											}
										: undefined
								}
								tabIndex={onRowClick ? 0 : undefined}
								title={rowTitle?.(row)}
								aria-label={onRowClick ? "Open details" : rowTitle?.(row)}
							>
								{columns.map((col, ci) => {
									const raw = col.render
										? col.render(row)
										: ((row as Record<string, unknown>)[col.key] as
												| React.ReactNode
												| undefined);
									const sticky = stickyFirst && ci === 0;
									if (isHeatCell(raw)) {
										return (
											<TableCell
												key={col.key}
												className={cn(
													"p-0 align-top",
													sticky && stickyCls,
													col.num && "text-right",
												)}
											>
												<div
													className={cn("min-h-8 px-2.5 py-1.5", raw.className)}
													style={raw.bg ? { background: raw.bg } : undefined}
												>
													{raw.content}
												</div>
											</TableCell>
										);
									}
									const empty = raw == null || raw === "";
									return (
										<TableCell
											key={col.key}
											className={cn(
												cellPad,
												"align-top whitespace-normal",
												col.num && "text-right tabular-nums",
												sticky && stickyCls,
												col.className,
											)}
										>
											{empty ? (
												<span className="text-muted-foreground">—</span>
											) : (
												raw
											)}
										</TableCell>
									);
								})}
							</TableRow>
						))}
					</TableBody>
				</Table>
				{edge.left && (
					<div
						aria-hidden
						className="pointer-events-none absolute inset-y-0 left-0 z-10 w-5"
						style={{
							backgroundImage:
								"linear-gradient(to right, var(--card), transparent)",
						}}
					/>
				)}
				{edge.right && (
					<div
						aria-hidden
						className="pointer-events-none absolute inset-y-0 right-0 z-10 w-5"
						style={{
							backgroundImage:
								"linear-gradient(to left, var(--card), transparent)",
						}}
					/>
				)}
			</div>
			{total != null && (
				<div className="mt-2 flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground">
					<span>
						Showing {rows.length} of {total}
					</span>
					{footer}
				</div>
			)}
		</div>
	);
}
