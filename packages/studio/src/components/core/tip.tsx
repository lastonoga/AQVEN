import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
/**
 * Tip — self-contained tooltip (hover + focus, Radix flips at viewport edges).
 * Every tooltip user wraps its own provider so components work without an
 * app-level TooltipProvider. Content is a dark popover card (mockup #tooltip);
 * the generated light arrow is hidden to match the card surface.
 */
import type * as React from "react";

export function Tip({
	content,
	children,
	side = "top",
	contentClassName,
}: {
	content: React.ReactNode;
	children: React.ReactElement;
	side?: "top" | "right" | "bottom" | "left";
	contentClassName?: string;
}) {
	if (content == null || content === false) return children;
	return (
		<TooltipProvider delayDuration={150}>
			<Tooltip>
				<TooltipTrigger asChild>{children}</TooltipTrigger>
				<TooltipContent
					side={side}
					sideOffset={6}
					className={cn(
						"max-w-[320px] border border-input bg-popover px-2.5 py-1.5 text-left text-xs leading-relaxed text-popover-foreground shadow-lg [&>svg]:hidden",
						contentClassName,
					)}
				>
					{content}
				</TooltipContent>
			</Tooltip>
		</TooltipProvider>
	);
}
