import { cn } from "@/lib/utils";
import type { NoteKind } from "@aqven/db/enums";
import { Bot, type LucideIcon, MessageSquare } from "lucide-react";
/**
 * NoteCard — human/auto run notes (§1.4). Kind vocabulary from
 * @aqven/db/enums (NOTE_KINDS); presentation keyed by the enum with
 * TS exhaustiveness (same pattern as lib/tones), icon + text, not color alone.
 */
import type * as React from "react";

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
	kind: NoteKind;
	text: string;
	meta?: React.ReactNode;
	className?: string;
}) {
	const style = NOTE_STYLE[kind] ?? NOTE_STYLE.auto;
	const Icon = style.icon;
	return (
		<div
			className={cn(
				"border-l-[3px] px-3 py-2 text-[13px]",
				style.className,
				className,
			)}
		>
			<div className="mb-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
				<Icon aria-hidden className="size-3.5" />
				{style.label}
				{meta && <span className="ml-auto">{meta}</span>}
			</div>
			{text}
		</div>
	);
}
