import { Badge } from "@/components/ui/badge";
import { DOMAIN_ENUMS, type StatusDomain, statusMeta } from "@/lib/tones";
import { cn } from "@/lib/utils";
/**
 * StatusBadge — enum-domain badge: tone + icon + text (never color alone).
 * Domains/vocabularies come from lib/tones over @aqven/db/enums;
 * unknown value → neutral badge with the RAW value + explanatory tip.
 * live-dot for running/evaluating; outline for fresh reports.
 */
import { isOneOf } from "@aqven/db/enums";
import { statusIcon } from "./icons";
import { Tip } from "./tip";
import {
	TONE_BADGE_OUTLINE,
	TONE_BADGE_SOFT,
	TONE_BADGE_SOLID,
} from "./tone-classes";

export type StatusBadgeProps = {
	value: string;
	domain: StatusDomain;
	size?: "xs" | "sm";
	soft?: boolean;
	outline?: boolean;
	className?: string;
};

export function StatusBadge({
	value,
	domain,
	size = "sm",
	soft = false,
	outline = false,
	className,
}: StatusBadgeProps) {
	const meta = statusMeta(domain, value);
	const variant = outline || meta.outline ? "outline" : soft ? "soft" : "solid";
	const toneClass =
		variant === "outline"
			? TONE_BADGE_OUTLINE[meta.tone]
			: variant === "soft"
				? TONE_BADGE_SOFT[meta.tone]
				: TONE_BADGE_SOLID[meta.tone];
	const Icon = statusIcon(meta.icon);
	const known = isOneOf(DOMAIN_ENUMS[domain], value);
	const badge = (
		<Badge
			data-domain={domain}
			data-tone={meta.tone}
			data-unknown={known ? undefined : "true"}
			variant="outline"
			className={cn(
				"gap-1 rounded-[6px] leading-none font-medium",
				size === "xs"
					? "min-h-[18px] px-1.5 py-0.5 text-[11px]"
					: "min-h-[22px] px-2 py-0.5 text-xs",
				toneClass,
				className,
			)}
		>
			{meta.live ? (
				<span
					aria-hidden
					className="size-[7px] shrink-0 animate-pulse rounded-full bg-current"
				/>
			) : (
				<Icon
					aria-hidden
					className={cn("shrink-0", size === "xs" ? "size-3" : "size-3.5")}
					strokeWidth={1.75}
				/>
			)}
			{meta.label}
		</Badge>
	);
	if (!meta.tip) return badge;
	return (
		<Tip content={meta.tip}>
			{/* span wrapper: Badge is a span, tooltip trigger needs focusability */}
			{/* biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor — the badge is non-interactive content */}
			<span tabIndex={0} className="inline-flex cursor-help rounded-[6px]">
				{badge}
			</span>
		</Tip>
	);
}
