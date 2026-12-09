import { Card as UiCard } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { TriangleAlert } from "lucide-react";
/**
 * Layout primitives (§1.1).
 * PanelHeading — title with subtitle UNDER it; actions live in the toolbar
 * row on the right (R29: never button-left + text-right).
 * Section — heading + content with the R24 spacing scale.
 * Card — dense container over shadcn Card. Grid2/Grid3 — mobile stack.
 * AttentionStrip — Overview attention summary (counts from data).
 * KeyValue — secondary label text.
 */
import type * as React from "react";
import { Link } from "react-router-dom";

const ACTIONS_UNIFORM =
	"[&_[data-button]:not([data-inline-action])]:h-8 [&_[data-button]:not([data-inline-action])]:gap-1.5 [&_[data-button]:not([data-inline-action])]:px-3 [&_[data-button]:not([data-inline-action])]:text-xs [&_[data-button]:not([data-inline-action])_svg]:size-3.5";

export function PanelHeading({
	title,
	subtitle,
	actions,
	className,
}: {
	title: React.ReactNode;
	subtitle?: React.ReactNode;
	actions?: React.ReactNode;
	className?: string;
}) {
	return (
		<div
			className={cn(
				"mb-[var(--sp-4)] flex flex-wrap items-start justify-between gap-x-4 gap-y-2",
				className,
			)}
		>
			<div className="min-w-0">
				<h2 className="text-base leading-snug font-semibold tracking-tight">
					{title}
				</h2>
				{subtitle && (
					<p className="mt-0.5 text-[11px] text-secondary-foreground">
						{subtitle}
					</p>
				)}
			</div>
			{actions && (
				<div
					className={cn("flex flex-wrap items-center gap-2", ACTIONS_UNIFORM)}
				>
					{actions}
				</div>
			)}
		</div>
	);
}

export function Section({
	title,
	subtitle,
	actions,
	children,
	className,
}: {
	title?: React.ReactNode;
	subtitle?: React.ReactNode;
	actions?: React.ReactNode;
	children: React.ReactNode;
	className?: string;
}) {
	return (
		<section className={cn("space-y-[var(--sp-3)]", className)}>
			{title != null && (
				<PanelHeading title={title} subtitle={subtitle} actions={actions} />
			)}
			{children}
		</section>
	);
}

export function Card({
	children,
	className,
}: {
	children: React.ReactNode;
	className?: string;
}) {
	return (
		<UiCard
			className={cn("gap-3 rounded-lg px-4 py-3.5 shadow-none", className)}
		>
			{children}
		</UiCard>
	);
}

export function Grid2({
	children,
	className,
}: {
	children: React.ReactNode;
	className?: string;
}) {
	return (
		<div
			className={cn(
				"grid grid-cols-1 gap-x-[var(--sp-5)] gap-y-[var(--sp-4)] md:grid-cols-2",
				className,
			)}
		>
			{children}
		</div>
	);
}

export function Grid3({
	children,
	className,
}: {
	children: React.ReactNode;
	className?: string;
}) {
	return (
		<div
			className={cn(
				"grid grid-cols-1 gap-[var(--sp-4)] md:grid-cols-3",
				className,
			)}
		>
			{children}
		</div>
	);
}

export function AttentionStrip({
	items,
	className,
}: {
	items: { label: string; count: number; to?: string }[];
	className?: string;
}) {
	if (items.length === 0) return null;
	return (
		<div
			className={cn(
				"flex flex-wrap items-center gap-x-4.5 gap-y-1.5 rounded-lg border border-border bg-card px-3.5 py-2.5 text-[13px]",
				className,
			)}
		>
			<TriangleAlert aria-hidden className="size-4 text-warning" />
			{items.map((item) => {
				const body = (
					<>
						<span
							key="count"
							className={cn(
								"font-semibold tabular-nums",
								item.count > 0 ? "text-warning" : "text-muted-foreground",
							)}
						>
							{item.count}
						</span>{" "}
						{item.label}
					</>
				);
				return item.to && item.count > 0 ? (
					<Link
						key={item.label}
						to={item.to}
						className="font-medium text-accent underline-offset-3 hover:underline"
					>
						{body}
					</Link>
				) : (
					<span key={item.label} className="text-secondary-foreground">
						{body}
					</span>
				);
			})}
		</div>
	);
}

export function KeyValue({
	children,
	className,
}: {
	children: React.ReactNode;
	className?: string;
}) {
	return (
		<span className={cn("text-xs text-secondary-foreground", className)}>
			{children}
		</span>
	);
}
