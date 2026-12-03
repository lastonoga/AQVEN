import { Tip } from "@/components/core/tip";
import { cn } from "@/lib/utils";
import type { PresenceState } from "@aqven/shared";
/**
 * RepSquares / RunChip — numbered repeat squares (R21: digit centered, NO
 * «Rep» prefix; R28). green = present, red = absent; R52: explicit states
 * (present/absent/no-result/error/running) — no-value/error render GRAY and
 * disabled, so a full presence strip covers ALL runs, not only absent ones.
 * The state word lives in the tooltip. R8: group name on the top row,
 * squares below; flex-wrap.
 * Visual reference: mockup runChip() + v3-matrix-partition «Group by run».
 */
import type * as React from "react";

export type RepSquare = {
	n: number;
	present: boolean;
	group?: string | null;
	state?: PresenceState | (string & {});
};

const PRESENT_STYLE: React.CSSProperties = {
	background: "color-mix(in srgb, var(--success) 18%, var(--card))",
	color: "var(--success)",
	borderColor: "color-mix(in srgb, var(--success) 45%, var(--border))",
};
const ABSENT_STYLE: React.CSSProperties = {
	background: "color-mix(in srgb, var(--error) 15%, var(--card))",
	color: "var(--error)",
	borderColor: "color-mix(in srgb, var(--error) 45%, var(--border))",
};
/* R52: no value yet / errored run — gray, disabled-looking. */
const NO_VALUE_STYLE: React.CSSProperties = {
	background: "var(--secondary)",
	color: "var(--muted-foreground)",
	borderColor: "var(--input)",
};

const STATE_WORD: Record<PresenceState, string> = {
	present: "present",
	absent: "absent",
	running: "running",
	"no-result": "no result",
	error: "error",
};

/** Legend items for LegendRow (words + swatch) — group semantics. */
export const REP_SQUARES_LEGEND: { color: string; label: string }[] = [
	{ color: PRESENT_STYLE.background as string, label: "present in this group" },
	{
		color: ABSENT_STYLE.background as string,
		label: "absent / not in this group",
	},
	{
		color: NO_VALUE_STYLE.background as string,
		label: "no result / error — no value yet",
	},
];

/** R52: presence semantics (yes / no / gray) for the all-runs strip. */
export const PRESENCE_SQUARES_LEGEND: { color: string; label: string }[] = [
	{ color: PRESENT_STYLE.background as string, label: "present (yes)" },
	{ color: ABSENT_STYLE.background as string, label: "absent (no)" },
	{
		color: NO_VALUE_STYLE.background as string,
		label: "no value / error (disabled)",
	},
];

export function RunChip({
	n,
	present,
	group = null,
	state,
	className,
}: {
	n: number;
	present: boolean;
	group?: string | null;
	/** R52: explicit presence state; overrides the present/absent binary. */
	state?: PresenceState | (string & {});
	className?: string;
}) {
	const effective = state ?? (present ? "present" : "absent");
	const word =
		(STATE_WORD as Record<string, string>)[effective] ?? String(effective);
	const tip = group
		? `Rep ${n}: ${word} in group ${group}`
		: `Rep ${n}: ${word}`;
	const noValue = effective !== "present" && effective !== "absent";
	return (
		<Tip content={tip}>
			<span
				// biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor — the square is non-interactive content
				tabIndex={0}
				aria-label={tip}
				aria-disabled={noValue || undefined}
				style={
					effective === "present"
						? PRESENT_STYLE
						: effective === "absent"
							? ABSENT_STYLE
							: NO_VALUE_STYLE
				}
				className={cn(
					"inline-flex size-[22px] items-center justify-center rounded-[5px] border text-[11px] font-semibold tabular-nums",
					noValue ? "cursor-not-allowed opacity-80" : "cursor-help",
					className,
				)}
			>
				{n}
			</span>
		</Tip>
	);
}

export function RepSquares({
	reps,
	group,
	className,
}: {
	reps: RepSquare[];
	/** explicit group headline; otherwise derived from each rep's group. */
	group?: string | null;
	className?: string;
}) {
	if (reps.length === 0) {
		return (
			<span className={cn("text-xs text-muted-foreground", className)}>—</span>
		);
	}
	/* One block per group (first-seen order); null group → squares only. */
	const blocks: { name: string | null; reps: RepSquare[] }[] = [];
	if (group != null) {
		blocks.push({ name: group, reps });
	} else {
		for (const rep of reps) {
			const name = rep.group ?? null;
			const last = blocks[blocks.length - 1];
			if (last && last.name === name) last.reps.push(rep);
			else blocks.push({ name, reps: [rep] });
		}
	}
	return (
		<span className={cn("flex flex-col gap-1.5", className)}>
			{blocks.map((block, bi) => (
				<span key={block.name ?? `block-${bi}`} className="flex flex-col gap-1">
					{block.name != null && (
						<span className="text-xs font-medium">{block.name}</span>
					)}
					<span className="flex flex-wrap gap-1">
						{block.reps.map((rep) => (
							<RunChip
								key={rep.n}
								n={rep.n}
								present={rep.present}
								group={block.name ?? rep.group}
								state={rep.state}
							/>
						))}
					</span>
				</span>
			))}
		</span>
	);
}
