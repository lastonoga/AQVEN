import { Tip } from "@/components/core/tip";
import { cn } from "@/lib/utils";
import type { PresenceState } from "@aqven/shared";
/**
 * PresenceStrip — presence across runs as colored cells (MX Issues, item
 * drawer, step-status mini heatmap). 5 states from @aqven/shared
 * PresenceState; unknown value → neutral cell + raw value in the tip
 * (never dropped). The word lives in every cell tip (color is secondary).
 * Visual reference: mockup presenceStrip() + v3 presence cells in Issues.
 */
import type * as React from "react";

type PresenceMeta = { label: string; style: React.CSSProperties };

/** Cell styles per state (mockup presence-* classes, aqvendark tokens). */
export const PRESENCE_META: Record<PresenceState, PresenceMeta> = {
	present: {
		label: "present",
		style: { background: "var(--success)", borderColor: "var(--success)" },
	},
	absent: {
		label: "absent",
		style: {
			background: "color-mix(in srgb, var(--warning) 22%, var(--card))",
			borderColor: "var(--warning)",
		},
	},
	running: {
		label: "running",
		style: {
			background: "color-mix(in srgb, var(--info) 30%, var(--card))",
			borderColor: "var(--info)",
		},
	},
	"no-result": {
		label: "no result",
		style: {
			background: "var(--chart-track)",
			borderColor: "var(--chart-track-border)",
		},
	},
	error: {
		label: "error",
		style: {
			background: "var(--chart-track)",
			border: "2px solid var(--error)",
		},
	},
};

const UNKNOWN_META: PresenceMeta = {
	label: "unknown state",
	style: { background: "var(--secondary)", borderColor: "var(--input)" },
};

/** Queued = a planned repeat with no run yet (owner @52: full rep grid with
 *  grey placeholders). A DISPLAY state derived from repeatsPlanned > runs,
 *  NOT a persisted PresenceState — neutral grey + dashed border, disabled. */
export const QUEUED_META: PresenceMeta = {
	label: "queued",
	style: {
		background: "var(--secondary)",
		borderColor: "var(--input)",
		borderStyle: "dashed",
	},
};

/** Legend entry for queued cells (words + swatch, never color alone). */
export const QUEUED_LEGEND_ITEM: { color: string; label: string } = {
	color: "var(--secondary)",
	label: "queued — not run yet",
};

/** Legend items for LegendRow (words + swatch, never color alone). */
export const PRESENCE_LEGEND_ITEMS: { color: string; label: string }[] = (
	Object.keys(PRESENCE_META) as PresenceState[]
).map((s) => ({
	color: PRESENCE_META[s].style.background as string,
	label: PRESENCE_META[s].label,
}));

export function PresenceStrip({
	states,
	labels = null,
	className,
}: {
	states: PresenceState[];
	/** optional per-cell context for the tip (e.g. «Rep 3», step id). */
	labels?: string[] | null;
	className?: string;
}) {
	if (states.length === 0) {
		return (
			<span className={cn("text-xs text-muted-foreground", className)}>—</span>
		);
	}
	return (
		<span
			className={cn("grid max-w-[160px] gap-[2px]", className)}
			style={{
				gridTemplateColumns: `repeat(${states.length}, minmax(6px, 1fr))`,
			}}
			role="img"
			aria-label={`Presence across ${states.length} runs: ${states
				.map((s) => PRESENCE_META[s]?.label ?? s)
				.join(", ")}`}
		>
			{states.map((s, i) => {
				const meta = PRESENCE_META[s] ?? { ...UNKNOWN_META, label: String(s) };
				const tip = `${labels?.[i] ? `${labels[i]}: ` : ""}${meta.label}`;
				return (
					// biome-ignore lint/suspicious/noArrayIndexKey: static ordered series — recomputed wholesale, never reordered; index is the stable identity
					<Tip key={i} content={tip}>
						<span
							// biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor — the presence square is non-interactive content
							tabIndex={0}
							aria-label={tip}
							style={meta.style}
							className="block h-4 min-w-[6px] cursor-help rounded-[2px] border border-chart-track-border"
						/>
					</Tip>
				);
			})}
		</span>
	);
}
