import { TONE_BADGE_SOFT, TONE_TEXT } from "@/components/core/tone-classes";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import type { Tone } from "@aqven/shared";
import { ArrowLeftRight, Minus, Pencil, Plus } from "lucide-react";
/**
 * DiffSummary — «Removed N · added M · moved K · unchanged L» (CP Items,
 * RU Golden breakdown). DiffChip — added/removed/moved/changed chip with
 * tone + icon + word (never color alone). Counts are numbers from the DTO;
 * formatting lives here (display layer).
 * Visual reference: mockup diffSummary()/chip-* + aqven-compare-diff.
 */
import type * as React from "react";

export function DiffSummary({
	removed,
	added,
	moved,
	unchanged = null,
	className,
}: {
	removed: number;
	added: number;
	moved: number;
	unchanged?: number | null;
	className?: string;
}) {
	return (
		<div
			className={cn(
				"flex flex-wrap items-baseline gap-x-4 gap-y-1 text-[13px] text-secondary-foreground",
				className,
			)}
		>
			<span className="inline-flex items-baseline gap-1.5">
				Removed <b className={cn("tabular-nums", TONE_TEXT.error)}>{removed}</b>
			</span>
			<span className="inline-flex items-baseline gap-1.5">
				added <b className={cn("tabular-nums", TONE_TEXT.success)}>{added}</b>
			</span>
			<span className="inline-flex items-baseline gap-1.5">
				moved <b className={cn("tabular-nums", TONE_TEXT.warning)}>{moved}</b>
			</span>
			{unchanged != null && (
				<span className="inline-flex items-baseline gap-1.5">
					unchanged <b className="tabular-nums text-foreground">{unchanged}</b>
				</span>
			)}
		</div>
	);
}

export type DiffKind = "added" | "removed" | "moved" | "changed";

const DIFF_META: Record<
	DiffKind,
	{ tone: Tone; icon: typeof Plus; label: string }
> = {
	added: { tone: "success", icon: Plus, label: "added" },
	removed: { tone: "error", icon: Minus, label: "removed" },
	moved: { tone: "warning", icon: ArrowLeftRight, label: "moved" },
	changed: { tone: "info", icon: Pencil, label: "changed" },
};

export function DiffChip({
	kind,
	children,
	className,
}: {
	kind: DiffKind;
	children?: React.ReactNode;
	className?: string;
}) {
	const meta = DIFF_META[kind] ?? {
		tone: "neutral" as Tone,
		icon: Pencil,
		label: String(kind),
	};
	const Icon = meta.icon;
	return (
		<Badge
			variant="outline"
			className={cn(
				"h-5 rounded-md px-1.5 text-[11px] font-medium",
				TONE_BADGE_SOFT[meta.tone],
				className,
			)}
		>
			<Icon aria-hidden className="size-3" strokeWidth={2} />
			{children ?? meta.label}
		</Badge>
	);
}
