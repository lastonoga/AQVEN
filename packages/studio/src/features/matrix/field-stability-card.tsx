import { Card, Meter } from "@/components/core";
import { TONE_BADGE_SOFT } from "@/components/core";
import { Badge } from "@/components/ui/badge";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { ratioTone } from "@/lib/tones";
import { cn } from "@/lib/utils";
import type { FieldStability, Tone } from "@aqven/shared";
import { Info, Repeat, Target } from "lucide-react";
/**
 * Per-field stability card (owner @304 redesign). Two READABLY SEPARATE axes,
 * each its own block: big number + mini-bar + one secondary line.
 *   Between runs — mean pairwise similarity across reps (+ majority agreement).
 *   Vs golden    — gate pass rate against the reference (+ mean gate score).
 * null → honest n/a with a VISIBLE reason + tooltip detail, never a fake 0.
 * R88 (@473/@474): every number names its measurement base — present pairs,
 * runs with the majority value, or present runs against the reference.
 * The matching algorithm (rule/method/embedding model) lives ONLY in the
 * header info tooltip — no inline text wall. Presence is one footer line.
 */
import { useRef, useState } from "react";
import type * as React from "react";
import { FIELD_AXIS_COPY, fieldStabilityCopy } from "./field-stability-copy";

/** Derive tone from the field's declared gate threshold (fallback 0.85 when undeclared). */
export function axisTone(v: number, threshold?: number): Tone {
	return ratioTone(v, threshold ?? 0.85);
}

function lookupGateThreshold(
	field: string,
	threshold?: number,
	gateThresholds?: ReadonlyMap<string, number> | Record<string, number>,
): number | undefined {
	if (threshold !== undefined) return threshold;
	if (!gateThresholds) return undefined;
	if ("get" in gateThresholds && typeof gateThresholds.get === "function") {
		return gateThresholds.get(field);
	}
	return (gateThresholds as Record<string, number>)[field];
}

/**
 * CardTip — the card's tooltip, touch-friendly. The shared core Tip wraps an
 * UNCONTROLLED Radix tooltip whose trigger closes on click and suppresses
 * focus-open while a pointer is down — so a tap never opens it (verified
 * 25.11). Here the state is controlled and a tap/click TOGGLES it: we snapshot
 * the open value at pointerdown (before Radix's own down-close), then our
 * onClick preventDefault skips Radix's click-close and flips that snapshot.
 * delayDuration 0 keeps hover open/close immediate (no grace timer racing a
 * tap). Hover, keyboard focus/blur, Escape and outside-click all still work
 * through Radix; the portaled content never shifts layout. Same dark popover
 * skin as core Tip.
 */
function CardTip({
	content,
	children,
}: {
	content: React.ReactNode;
	children: React.ReactElement;
}) {
	const [open, setOpen] = useState(false);
	const wasOpen = useRef(false);
	return (
		<TooltipProvider delayDuration={0}>
			<Tooltip open={open} onOpenChange={setOpen}>
				<TooltipTrigger
					asChild
					onPointerDown={() => {
						wasOpen.current = open;
					}}
					onClick={(e) => {
						e.preventDefault();
						setOpen(!wasOpen.current);
					}}
				>
					{children}
				</TooltipTrigger>
				<TooltipContent
					side="top"
					sideOffset={6}
					className="max-w-[320px] border border-input bg-popover px-2.5 py-1.5 text-left text-xs leading-relaxed text-popover-foreground shadow-lg [&>svg]:hidden"
				>
					{content}
				</TooltipContent>
			</Tooltip>
		</TooltipProvider>
	);
}

function AxisLabel({
	icon: Icon,
	tip,
	children,
}: {
	icon: typeof Repeat;
	tip: string;
	children: string;
}) {
	return (
		<CardTip content={tip}>
			<span
				// biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor — tap/keyboard opens the tip on touch too
				tabIndex={0}
				className="inline-flex cursor-help items-center gap-1 text-[10px] font-medium tracking-wider text-secondary-foreground uppercase underline decoration-dotted underline-offset-2"
			>
				<Icon aria-hidden className="size-3 shrink-0" strokeWidth={1.75} />
				{children}
			</span>
		</CardTip>
	);
}

export function FieldStabilityCard({
	f,
	goldenBound,
	isWeakest,
	threshold,
	gateThresholds,
}: {
	f: FieldStability;
	goldenBound: boolean;
	isWeakest: boolean;
	threshold?: number;
	gateThresholds?: ReadonlyMap<string, number> | Record<string, number>;
}) {
	const resolvedThreshold = lookupGateThreshold(
		f.field,
		threshold,
		gateThresholds,
	);
	const copy = fieldStabilityCopy(f, goldenBound);
	const { goldenNa, goldenReason } = copy;
	return (
		<Card
			className={cn("h-full min-w-0 gap-2.5", isWeakest && "border-warning/60")}
		>
			{/* Header: field identity + the algorithm, tucked into one tip. */}
			<div className="flex min-w-0 items-center gap-2">
				<span className="min-w-0 break-words font-mono text-xs font-semibold">
					{f.field}
				</span>
				{isWeakest && (
					<Badge
						variant="outline"
						className={cn(
							"h-4 shrink-0 px-1.5 text-[10px]",
							TONE_BADGE_SOFT.warning,
						)}
					>
						weakest
					</Badge>
				)}
				<CardTip
					content={
						<span className="block space-y-1">
							<span className="block">
								<b className="font-medium">Rule.</b> {f.rule}
							</span>
							<span className="block">
								<b className="font-medium">Method.</b> {f.method}
							</span>
						</span>
					}
				>
					<span
						// biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor — the icon itself is not interactive
						tabIndex={0}
						aria-label={`Matching algorithm for ${f.field}`}
						className="ml-auto inline-flex shrink-0 cursor-help text-secondary-foreground transition-colors hover:text-foreground"
					>
						<Info aria-hidden className="size-3.5" strokeWidth={1.75} />
					</span>
				</CardTip>
			</div>

			{/* Two axes, two blocks — each with its own headline number. */}
			<div className="grid grid-cols-2 gap-2">
				<div className="min-w-0 rounded-md border border-border/60 bg-secondary/25 px-2.5 py-2">
					<AxisLabel icon={Repeat} tip={FIELD_AXIS_COPY.betweenTip}>
						{FIELD_AXIS_COPY.betweenLabel}
					</AxisLabel>
					<div className="mt-1 text-[10px] leading-snug break-words text-secondary-foreground">
						{FIELD_AXIS_COPY.betweenCaption}
					</div>
					<div className="mt-1 text-2xl leading-none font-semibold break-words tabular-nums">
						{copy.betweenMean}
					</div>
					<Meter
						value={f.mean}
						tone={axisTone(f.mean, resolvedThreshold)}
						className="mt-2 h-1.5"
						label={`Between-run match among present pairs ${copy.betweenMean}`}
					/>
					<div className="mt-1.5 text-[11px] leading-snug break-words text-secondary-foreground tabular-nums">
						{copy.majority}
					</div>
				</div>

				<div className="min-w-0 rounded-md border border-border/60 bg-secondary/25 px-2.5 py-2">
					<AxisLabel icon={Target} tip={FIELD_AXIS_COPY.goldenTip}>
						{FIELD_AXIS_COPY.goldenLabel}
					</AxisLabel>
					<div className="mt-1 text-[10px] leading-snug break-words text-secondary-foreground">
						{FIELD_AXIS_COPY.goldenCaption}
					</div>
					{goldenNa ? (
						<CardTip content={goldenReason}>
							<div
								// biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor — tap/keyboard opens the reason on touch too
								tabIndex={0}
								aria-label={`Vs golden n/a — ${goldenReason}`}
								className="mt-1 cursor-help text-2xl leading-none font-semibold break-words text-secondary-foreground"
							>
								{copy.goldenPass}
							</div>
						</CardTip>
					) : (
						<div className="mt-1 text-2xl leading-none font-semibold break-words tabular-nums">
							{copy.goldenPass}
						</div>
					)}
					<Meter
						value={f.goldenPassRate ?? null}
						tone={
							f.goldenPassRate == null
								? "neutral"
								: axisTone(f.goldenPassRate, resolvedThreshold)
						}
						className="mt-2 h-1.5"
						label={
							goldenNa
								? `Vs golden not measured — ${goldenReason}`
								: `Reference pass rate in present runs ${copy.goldenPass}`
						}
					/>
					<div className="mt-1.5 text-[11px] leading-snug break-words text-secondary-foreground tabular-nums">
						{copy.goldenDetail}
					</div>
				</div>
			</div>

			{/* Presence: one quiet footer line, not a text wall. */}
			<div className="text-[11px] leading-snug break-words text-secondary-foreground tabular-nums">
				{copy.presence}
			</div>
		</Card>
	);
}
