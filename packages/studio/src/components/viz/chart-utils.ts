import { fmtNumber, fmtUsd } from "@/lib/format";
import type { Tone } from "@aqven/shared";
/**
 * Shared viz helpers — honest scales (R10/R37), gaps-not-interpolated,
 * responsive re-render to container width (mockup renderCharts analogue).
 * Internal to the viz layer; not part of the public barrel.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";

/** Tone → SVG fill (aqvendark tokens); components never hardcode tone colors. */
export const TONE_FILL: Record<Tone, string> = {
	success: "var(--success)",
	warning: "var(--warning)",
	error: "var(--error)",
	info: "var(--info)",
	neutral: "var(--secondary-foreground)",
};

/**
 * Container width via ResizeObserver — charts re-render at scale 1
 * (readable type, no internal scroll, R27). SSR-safe: effects skipped on
 * the server, fallback width until first measure.
 */
const useIsomorphicLayoutEffect =
	typeof window !== "undefined" ? useLayoutEffect : useEffect;

export function useContainerWidth<T extends HTMLElement>(fallback = 600) {
	const ref = useRef<T | null>(null);
	const [width, setWidth] = useState(fallback);
	useIsomorphicLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		const measure = () => {
			const w = el.clientWidth;
			if (w > 0) setWidth(w);
		};
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const ro = new ResizeObserver(measure);
		ro.observe(el);
		return () => ro.disconnect();
	}, []);
	return [ref, width] as const;
}

export type Pt = [number, number];

/**
 * Split a series into contiguous segments at null gaps — gaps are NEVER
 * interpolated (Few/Tufte; mockup sparkline/trendLine as-is).
 */
export function lineSegments(
	values: (number | null)[],
	X: (i: number) => number,
	Y: (v: number) => number,
): Pt[][] {
	const segs: Pt[][] = [];
	let seg: Pt[] = [];
	values.forEach((v, i) => {
		if (v == null) {
			if (seg.length) {
				segs.push(seg);
				seg = [];
			}
			return;
		}
		seg.push([X(i), Y(v)]);
	});
	if (seg.length) segs.push(seg);
	return segs;
}

/**
 * Local scale from the row's own data with 20% headroom (R37: shared=null
 * means local, stated in the tip). Flat series get ±0.05 so the line stays
 * visible and the scale is honest about its padding.
 */
export function localScale(values: number[]): [number, number] {
	const mn = Math.min(...values);
	const mx = Math.max(...values);
	const pad = (mx - mn) * 0.2 || 0.05;
	return [mn - pad, mx + pad];
}

/** Index of the last non-null value, or -1 when the series is all gaps. */
export function lastPresentIndex(values: (number | null)[]): number {
	for (let i = values.length - 1; i >= 0; i--) {
		if (values[i] != null) return i;
	}
	return -1;
}

/** Bar value formats (compact top labels + exact hover tooltips). */
export type FmtKind = "int" | "s" | "usd3";

export const CHART_FMT: Record<FmtKind, (x: number) => string> = {
	int: (x) => fmtNumber(x),
	s: (x) => {
		if (!Number.isFinite(x)) return "—";
		if (Math.abs(x) >= 10) return `${Math.round(x)}s`;
		if (Number.isInteger(x)) return `${x}s`;
		return `${Number(x.toFixed(1))}s`;
	},
	usd3: (x) => fmtUsd(x, 3),
};

export const CHART_EXACT_FMT: Record<FmtKind, (x: number) => string> = {
	int: (x) => fmtNumber(x),
	s: (x) => {
		if (!Number.isFinite(x)) return "—";
		if (Number.isInteger(x)) return `${x}s`;
		return `${Number(x.toFixed(2))}s`;
	},
	usd3: (x) => fmtUsd(x, x !== 0 && Math.abs(x) < 0.01 ? 4 : 3),
};

export function pointsAttr(seg: Pt[]): string {
	return seg.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ");
}
