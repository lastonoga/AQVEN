/**
 * Between-runs presence heat (owner @338): a CONTINUOUS red→green scale by
 * presence fraction. Replaces the old all-green tint («heatmap сделай от
 * красного к зеленому потому что в between runs там как-то не оч») where a
 * minority value looked nearly the same as full agreement.
 *
 * Mechanics (CSS Color 4 `color-mix` + the OKLCH perceptual hue path):
 * - Hue interpolates in OKLCH between --destructive (red, fraction 0) and
 *   --success (green, fraction 1); intermediate fractions pass through
 *   orange → yellow → yellow-green. OKLCH keeps the path perceptually even.
 * - The mix weight is EASED, not linear: the lower half is biased toward red
 *   (a minority value must read red, not orange-brown) and the upper half
 *   reaches green sooner. With 3 reps this reads 1/3 red, 2/3 yellow-green,
 *   3/3 green; for any N it stays a smooth red→green ramp.
 * - The hue color is mixed over --card at a FIXED 55% strength (the R70 cap):
 *   white --heat-cell-ink clears ≥4.5:1 on every stop (worst 4.64:1 at the
 *   green end). Strength no longer scales with fraction, so even a 1/N value
 *   gets a fully saturated red and minority presence is visible.
 * - Absent (no value in a rep) is NOT this scale — it stays neutral --card.
 *
 * Pure + data-first: the input is a fraction only, never a field/kind literal
 * (owner @344), so the scale is unit-testable without a DOM
 * (presence-heat.test.ts) and adapts to any probe field.
 */

/** % of the hue color over --card. R70 cap: white ink ≥4.5:1 (worst 4.64). */
const STRENGTH = 55;

/** Clamp to [0,1] so an out-of-range fraction never yields invalid CSS. */
const clamp01 = (f: number): number => Math.min(1, Math.max(0, f));

/**
 * Eased OKLCH mix weight (the weight of --success) for a presence fraction.
 * Lower half ^2.2 (stays red), upper half ^0.85 (reaches green). Monotonic
 * with weight(0)=0, weight(0.5)=0.5, weight(1)=1.
 */
export function presenceHeatWeight(fraction: number): number {
	const f = clamp01(fraction);
	return f <= 0.5
		? 0.5 * (f / 0.5) ** 2.2
		: 0.5 + 0.5 * ((f - 0.5) / 0.5) ** 0.85;
}

/** Whole-cell heat background for a Between-runs presence fraction (0→1). */
export function presenceHeatBg(fraction: number): string {
	const p = Math.round(presenceHeatWeight(fraction) * 100);
	return `color-mix(in srgb, color-mix(in oklch, var(--success) ${p}%, var(--destructive)) ${STRENGTH}%, var(--card))`;
}

/** Legend gradient sampled from the SAME scale, so the strip matches cells. */
const GRADIENT_STOPS = [0, 0.25, 0.5, 0.75, 1];
export function presenceHeatGradient(): string {
	const stops = GRADIENT_STOPS.map(
		(f) => `${presenceHeatBg(f)} ${Math.round(f * 100)}%`,
	);
	return `linear-gradient(to right, ${stops.join(", ")})`;
}
