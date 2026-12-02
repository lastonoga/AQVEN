import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { Tip } from "./tip";
import { TONE_BADGE_SOFT } from "./tone-classes";

/**
 * NaBadge — an honest «not applicable» marker (no-golden honesty, owner @106).
 * A reference-side metric with no golden reference bound is n/a, NEVER a fake
 * 0%/0-of-0 that reads as «measured zero». Neutral badge + a tooltip carrying
 * the concrete reason. The display token «n/a» matches the app-wide convention
 * (tones.ts not_applicable, run-screen errorRate, glossary).
 */
export function NaBadge({
	reason = "not applicable",
	className,
}: {
	reason?: string;
	className?: string;
}) {
	return (
		<Tip content={reason}>
			<Badge
				variant="outline"
				aria-label={`n/a — ${reason}`}
				className={cn(
					"h-5 cursor-help px-2 text-[11px] font-medium",
					TONE_BADGE_SOFT.neutral,
					className,
				)}
			>
				n/a
			</Badge>
		</Tip>
	);
}
