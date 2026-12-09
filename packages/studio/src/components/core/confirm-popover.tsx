import { Button } from "@/components/ui/button";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { LoaderCircle } from "lucide-react";
import * as React from "react";
import { Tip } from "./tip";

export interface ConfirmActionPopoverProps {
	title: React.ReactNode;
	description: React.ReactNode;
	confirmLabel?: string;
	cancelLabel?: string;
	tone?: "destructive" | "warning" | "default";
	pending?: boolean;
	disabled?: boolean;
	disabledReason?: React.ReactNode;
	tip?: React.ReactNode;
	extraContent?: React.ReactNode;
	align?: "start" | "center" | "end";
	side?: "top" | "right" | "bottom" | "left";
	defaultOpen?: boolean;
	error?: string | null;
	onConfirm: () => unknown;
	children?: React.ReactNode;
}

export function ConfirmActionPopover({
	title,
	description,
	confirmLabel = "Confirm",
	cancelLabel = "Cancel",
	tone = "destructive",
	pending = false,
	disabled = false,
	disabledReason,
	tip,
	extraContent,
	align = "end",
	side = "bottom",
	defaultOpen = false,
	error,
	onConfirm,
	children,
}: ConfirmActionPopoverProps) {
	const [open, setOpen] = React.useState(defaultOpen);

	const handleOpenChange = (next: boolean) => {
		if (disabled && next) return;
		if (pending && !next) return;
		setOpen(next);
	};

	const handleConfirm = async () => {
		if (pending || disabled) return;
		const res = await onConfirm();
		if (res !== false) {
			setOpen(false);
		}
	};

	if (disabled) {
		const disabledChild = React.isValidElement(children)
			? React.cloneElement(
					children as React.ReactElement<Record<string, unknown>>,
					{
						...((children.props ?? {}) as Record<string, unknown>),
						disabled: true,
					},
				)
			: children;
		const tooltipContent = disabledReason ?? tip;
		if (!tooltipContent || !React.isValidElement(disabledChild)) {
			return <>{disabledChild}</>;
		}
		return (
			<Tip content={tooltipContent}>
				<span className="inline-flex cursor-not-allowed">{disabledChild}</span>
			</Tip>
		);
	}

	const triggerNode = tip ? (
		<Tip content={tip}>
			<PopoverTrigger asChild>{children}</PopoverTrigger>
		</Tip>
	) : (
		<PopoverTrigger asChild>{children}</PopoverTrigger>
	);

	return (
		<Popover open={open} onOpenChange={handleOpenChange}>
			{triggerNode}
			<PopoverContent
				align={align}
				side={side}
				className="w-[320px] space-y-3"
				onEscapeKeyDown={(e) => {
					if (pending) {
						e.preventDefault();
					}
				}}
			>
				<div className="space-y-1">
					<div className="text-xs font-semibold text-foreground">{title}</div>
					<div className="text-xs leading-relaxed text-muted-foreground">
						{description}
					</div>
				</div>
				{extraContent && (
					<div className="rounded-md border bg-muted/30 px-2.5 py-2 text-xs">
						{extraContent}
					</div>
				)}
				{error && (
					<div className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive">
						{error}
					</div>
				)}
				<div className="flex items-center justify-end gap-2 pt-0.5">
					<Button
						type="button"
						variant="outline"
						size="xs"
						disabled={pending}
						onClick={() => setOpen(false)}
					>
						{cancelLabel}
					</Button>
					<Button
						type="button"
						variant={tone === "destructive" ? "destructive" : "default"}
						size="xs"
						disabled={pending}
						className={cn(
							tone === "warning" &&
								"bg-tone-warning text-white hover:bg-tone-warning/90",
						)}
						onClick={() => void handleConfirm()}
					>
						{pending && <LoaderCircle className="size-3 animate-spin" />}
						{confirmLabel}
					</Button>
				</div>
			</PopoverContent>
		</Popover>
	);
}
