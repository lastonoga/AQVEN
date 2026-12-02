import {
	Sheet,
	SheetClose,
	SheetContent,
	SheetDescription,
	SheetTitle,
	SheetTrigger,
} from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { X } from "lucide-react";
/**
 * Drawer — right-side panel over shadcn Sheet (§1.5, drawer contract).
 * Radix Dialog gives: Escape close, overlay-click close, focus trap + focus
 * restore to the trigger, body scroll lock, portal (no layout shift).
 * Trigger re-click toggles (Radix trigger toggles; overlay covers it while
 * open, so outside click closes). Max 2 nesting levels (level prop).
 * Only the drawer BODY scrolls (R27); head/foot stay fixed.
 */
import type * as React from "react";

export function Drawer({
	open,
	onOpenChange,
	title,
	description,
	children,
	footer,
	level = 1,
	trigger,
	className,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: React.ReactNode;
	description?: React.ReactNode;
	children: React.ReactNode;
	footer?: React.ReactNode;
	/** 1 = primary drawer, 2 = nested (≤2 levels total). */
	level?: 1 | 2;
	/** Optional trigger element; re-click while open closes the drawer. */
	trigger?: React.ReactElement;
	className?: string;
}) {
	return (
		<Sheet open={open} onOpenChange={onOpenChange}>
			{trigger && <SheetTrigger asChild>{trigger}</SheetTrigger>}
			<SheetContent
				side="right"
				showCloseButton={false}
				{...(description ? {} : { "aria-describedby": undefined })}
				className={cn(
					"flex w-full flex-col gap-0 overflow-hidden p-0",
					level === 1
						? "sm:max-w-[min(920px,92vw)]"
						: "sm:max-w-[min(820px,88vw)]",
					className,
				)}
			>
				<div className="flex items-center justify-between gap-3 border-b border-border px-4.5 py-3.5">
					<SheetTitle className="min-w-0 text-base">{title}</SheetTitle>
					<SheetClose className="flex size-7.5 shrink-0 cursor-pointer items-center justify-center rounded-md border border-border bg-muted text-foreground hover:bg-secondary">
						<X aria-hidden className="size-4" />
						<span className="sr-only">Close</span>
					</SheetClose>
				</div>
				{description && (
					<SheetDescription className="sr-only">{description}</SheetDescription>
				)}
				<div className="min-h-0 flex-1 space-y-[var(--sp-4)] overflow-y-auto px-5.5 py-5">
					{children}
				</div>
				{footer && (
					<div className="border-t border-border px-4.5 py-3">{footer}</div>
				)}
			</SheetContent>
		</Sheet>
	);
}
