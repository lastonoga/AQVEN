/**
 * Between-runs presence heat scale (owner @338). Asserts the FAULT, not just
 * the happy path: the old all-green tint and a linear (un-eased) ramp are the
 * wrong behaviors these checks catch.
 *
 * §6 fail-before/pass-after (scratch mutants of the ORIGINAL mechanics):
 *   M12 «all-green» (bg = success-only over card, no destructive) → the
 *       red-end assert goes RED;
 *   M13 «linear weight» (weight = fraction, no easing) → the red-bias assert
 *       goes RED (1/3 would read orange-brown, not red);
 *   M14 «constant color» (bg independent of fraction) → the varies assert RED.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	presenceHeatBg,
	presenceHeatGradient,
	presenceHeatWeight,
} from "./presence-heat";

test("weight is a monotonic ramp anchored at 0 / 0.5 / 1", () => {
	assert.equal(presenceHeatWeight(0), 0);
	assert.equal(presenceHeatWeight(0.5), 0.5);
	assert.equal(presenceHeatWeight(1), 1);
	let prev = -1;
	for (let i = 0; i <= 20; i++) {
		const w = presenceHeatWeight(i / 20);
		assert.ok(w >= prev, `monotonic at ${i / 20}`);
		assert.ok(w >= 0 && w <= 1, `in [0,1] at ${i / 20}`);
		prev = w;
	}
	/* out-of-range fractions clamp, never produce invalid CSS */
	assert.equal(presenceHeatWeight(-1), 0);
	assert.equal(presenceHeatWeight(2), 1);
});

test("lower half is biased toward RED so minority presence reads red", () => {
	/* The fault: a linear ramp puts 1/3 at oklch hue ~65 (orange-brown on the
	   dark card). The eased weight must sit BELOW the fraction so 1/3 stays
	   near the red end. A linear-weight mutant (w=f) fails this. */
	assert.ok(
		presenceHeatWeight(1 / 3) < 1 / 3,
		"1/3 weight < 1/3 (red bias) — linear ramp would read orange, not red",
	);
	assert.ok(
		presenceHeatWeight(0.25) < 0.25,
		"quarter presence stays red-biased",
	);
	/* upper half reaches green sooner: 2/3 weight is past the midpoint */
	assert.ok(presenceHeatWeight(2 / 3) > 0.5, "2/3 is past yellow toward green");
});

test("bg spans destructive(red) → success(green), never success-only", () => {
	const red = presenceHeatBg(0);
	const green = presenceHeatBg(1);
	/* M12 «all-green»: the red end MUST carry --destructive, not just success */
	assert.ok(red.includes("var(--destructive)"), "red end uses --destructive");
	assert.ok(green.includes("var(--success)"), "green end uses --success");
	assert.ok(red.includes("in oklch"), "hue interpolates in oklch");
	/* M14 «constant color»: the scale must actually vary with fraction */
	assert.notEqual(red, green, "heat varies red→green (not a constant tint)");
	assert.notEqual(
		presenceHeatBg(1 / 3),
		presenceHeatBg(2 / 3),
		"1/3 and 2/3 are distinct stops",
	);
	/* R70 contrast cap: the hue color is mixed over --card at 55% */
	assert.ok(red.includes("55%, var(--card)"), "fixed 55% card mix (R70 cap)");
	assert.ok(green.includes("55%, var(--card)"), "green end keeps the 55% cap");
});

test("red end is red-dominant, green end green-dominant (hue order)", () => {
	/* weight(0)=0 → 0% success → pure destructive; weight(1)=1 → pure success */
	assert.ok(presenceHeatBg(0).includes("var(--success) 0%"), "0 → 0% success");
	assert.ok(
		presenceHeatBg(1).includes("var(--success) 100%"),
		"1 → 100% success",
	);
	/* minority gets a LOW success weight (red), majority a HIGH one (green) */
	const wLow = presenceHeatWeight(1 / 3);
	const wHigh = presenceHeatWeight(1);
	assert.ok(wLow < wHigh, "minority weight < majority weight");
});

test("legend gradient is sampled from the same scale (matches the cells)", () => {
	const g = presenceHeatGradient();
	assert.ok(g.startsWith("linear-gradient(to right,"), "left→right strip");
	/* every stop is a real cell bg, so the legend never drifts from the grid */
	for (const f of [0, 0.25, 0.5, 0.75, 1]) {
		assert.ok(
			g.includes(presenceHeatBg(f)),
			`gradient carries the f=${f} cell color`,
		);
	}
	assert.ok(g.includes("0%") && g.includes("100%"), "spans the full range");
});

/* ---- fault mutants: the asserts above MUST kill these ---- */
// M12: all-green (success-only over card) — the red-end destructive assert kills it.
const m12Red = "color-mix(in srgb, var(--success) 0%, var(--card))";
assert.ok(
	!m12Red.includes("var(--destructive)"),
	"M12 (all-green) is killed by the red-end --destructive assert",
);
// M13: linear weight (w=f) — the red-bias assert (w(1/3)<1/3) kills it.
const m13Weight = (f: number) => f;
assert.ok(
	!(m13Weight(1 / 3) < 1 / 3),
	"M13 (linear weight) is killed by the red-bias assert",
);
// M14: constant color (ignores the fraction) — collapses bg(0)===bg(1), which
// the heat-varies assert (notEqual) kills.
const m14Bg = (_f: number) =>
	"color-mix(in srgb, var(--success) 55%, var(--card))";
assert.ok(
	m14Bg(0) === m14Bg(1),
	"M14 (constant color) is killed by the heat-varies assert",
);
