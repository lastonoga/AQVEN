/**
 * Display formatters. Data layer carries numbers/Ratio objects; «N/M»,
 * «$0.0116», «58.6s» etc. are produced here (display layer only).
 * Tabular figures: pair fmtNumber output with the `tnum`/tabular-nums class.
 */
import type { Ratio } from "@aqven/shared";

/** «65/68»; null/undefined → «—» (missing, never a fake 0). */
export function fmtRatio(r: Ratio | null | undefined): string {
	return r ? `${r.matched}/${r.total}` : "—";
}

/** Ratio as a 0…1 fraction; total 0 → null (no division by zero). */
export function ratioFraction(r: Ratio | null | undefined): number | null {
	if (!r || r.total === 0) return null;
	return r.matched / r.total;
}

/** USD with fixed decimals (mockup: cost $0.0116, matrix $0.011). */
export function fmtUsd(value: number | null | undefined, digits = 4): string {
	if (value == null || !Number.isFinite(value)) return "—";
	return `$${value.toFixed(digits)}`;
}

/** ms → seconds, one decimal (58600 → «58.6s»). */
export function fmtDuration(ms: number | null | undefined): string {
	if (ms == null || !Number.isFinite(ms)) return "—";
	return `${(ms / 1000).toFixed(1)}s`;
}

/** Integer/decimal with en-US grouping for tabular columns (413,967). */
export function fmtNumber(value: number | null | undefined): string {
	if (value == null || !Number.isFinite(value)) return "—";
	return value.toLocaleString("en-US");
}

/** ARI/similarity with 3 decimals; null → «—» (degenerate/not measured). */
export function fmtScore(value: number | null | undefined, digits = 3): string {
	if (value == null || !Number.isFinite(value)) return "—";
	return value.toFixed(digits);
}

/** 0…1 → percent (0.162 → «16.2%»). */
export function fmtPct(value: number | null | undefined, digits = 1): string {
	if (value == null || !Number.isFinite(value)) return "—";
	return `${(value * 100).toFixed(digits)}%`;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * Relative time for ISO timestamps («just now», «12 min ago», «3 h ago»,
 * «2 d ago»); older than 7 days → absolute «23 Nov 2026».
 * `now` is injectable for deterministic tests.
 */
export function fmtRelativeTime(iso: string, now: number = Date.now()): string {
	const t = Date.parse(iso);
	if (!Number.isFinite(t)) return iso;
	const diff = now - t;
	if (diff < 0) return "just now";
	if (diff < MINUTE) return "just now";
	if (diff < HOUR) return `${Math.floor(diff / MINUTE)} min ago`;
	if (diff < DAY) return `${Math.floor(diff / HOUR)} h ago`;
	if (diff < 7 * DAY) return `${Math.floor(diff / DAY)} d ago`;
	return new Date(t).toLocaleDateString("en-GB", {
		day: "numeric",
		month: "short",
		year: "numeric",
	});
}

/** Absolute short date-time («23 Nov 2026, 21:25») for headers/metadata. */
export function fmtDateTime(iso: string): string {
	const t = Date.parse(iso);
	if (!Number.isFinite(t)) return iso;
	const d = new Date(t);
	const date = d.toLocaleDateString("en-GB", {
		day: "numeric",
		month: "short",
		year: "numeric",
	});
	const time = d.toLocaleTimeString("en-GB", {
		hour: "2-digit",
		minute: "2-digit",
	});
	return `${date}, ${time}`;
}

/**
 * Pure, domain-agnostic dataset header/card fields from DTO metadata.
 * Never looks up hardcoded fixture labels: uses explicit `note` when present,
 * falling back to splitting legacy `"name · source"` labels only when `note`
 * is omitted.
 */
export function datasetCardOf(input: {
	ref?: string;
	label: string;
	note?: string;
}): {
	name: string;
	source?: string;
	ref?: string;
} {
	const ref = input.ref || undefined;
	if (input.note) {
		const note = input.note.trim();
		const suffix = ` · ${note}`;
		const rawLabel = input.label.trim();
		const strippedName = rawLabel.endsWith(suffix)
			? rawLabel.slice(0, -suffix.length).trim() || rawLabel
			: rawLabel;
		return {
			name: strippedName,
			...(note && strippedName !== note ? { source: note } : {}),
			...(ref ? { ref } : {}),
		};
	}
	const split = input.label.split(" · ");
	if (split.length > 1) {
		const name = split[0]?.trim() || input.label;
		const source = split.slice(1).join(" · ").trim() || undefined;
		return {
			name,
			...(source && source !== name ? { source } : {}),
			...(ref ? { ref } : {}),
		};
	}
	return {
		name: input.label,
		...(ref ? { ref } : {}),
	};
}
