import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { NOTE_KINDS, type NoteKind, isOneOf } from "@aqven/db/enums";
import { Bot, CircleHelp, type LucideIcon, MessageSquare } from "lucide-react";
/**
 * NoteCard — human/auto run notes (§1.4). Kind vocabulary from
 * @aqven/db/enums (NOTE_KINDS); unknown values degrade gracefully to a neutral
 * badge showing the raw kind string (never silently mapped to Auto note).
 */
import type * as React from "react";
import { TONE_BADGE_SOFT } from "./tone-classes";

const NOTE_STYLE: Record<
	NoteKind,
	{ icon: LucideIcon; label: string; className: string }
> = {
	human: {
		icon: MessageSquare,
		label: "Human note",
		className: "border-primary text-foreground",
	},
	auto: {
		icon: Bot,
		label: "Auto note",
		className: "border-input text-secondary-foreground",
	},
};

export function NoteCard({
	kind,
	text,
	meta,
	className,
}: {
	kind: NoteKind | (string & {});
	text: string;
	meta?: React.ReactNode;
	className?: string;
}) {
	const rawKind = String(kind);
	const known = isOneOf(NOTE_KINDS, rawKind);
	const style = known ? NOTE_STYLE[rawKind] : null;
	const Icon = style?.icon ?? CircleHelp;
	return (
		<div
			className={cn(
				"border-l-[3px] px-3 py-2 text-[13px]",
				style ? style.className : "border-border text-secondary-foreground",
				className,
			)}
		>
			<div className="mb-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
				<Icon aria-hidden className="size-3.5" />
				{style ? (
					style.label
				) : (
					<Badge
						variant="outline"
						className={cn(
							"h-4 px-1.5 font-mono text-[10px]",
							TONE_BADGE_SOFT.neutral,
						)}
					>
						{rawKind}
					</Badge>
				)}
				{meta && <span className="ml-auto">{meta}</span>}
			</div>
			{text}
		</div>
	);
}
