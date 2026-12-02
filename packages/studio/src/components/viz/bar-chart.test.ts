import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BarChart } from "./bar-chart";

function geometry(values: number[]) {
	const html = renderToStaticMarkup(React.createElement(BarChart, { values }));
	const numberAttr = (tag: string, name: string): number => {
		const match = tag.match(new RegExp(`${name}="([^"]+)"`));
		assert.ok(match, `${name} exists in ${tag}`);
		return Number(match[1]);
	};
	const line = html.match(/<line\b[^>]*>/)?.[0];
	assert.ok(line);
	return {
		html,
		zeroY: numberAttr(line, "y1"),
		bars: [...html.matchAll(/<rect\b[^>]*>/g)].map((match) => ({
			y: numberAttr(match[0], "y"),
			height: numberAttr(match[0], "height"),
		})),
	};
}

const close = (actual: number, expected: number) =>
	assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} ≈ ${expected}`);

test("mixed signs share a zero baseline with positive-height bars in both directions", () => {
	const { zeroY, bars } = geometry([-1, 2]);
	assert.equal(bars.length, 2);
	for (const bar of bars) {
		assert.ok(Number.isFinite(bar.y) && bar.y >= 0);
		assert.ok(Number.isFinite(bar.height) && bar.height > 0);
	}
	const [negative, positive] = bars;
	close(negative.y, zeroY);
	assert.ok(negative.y + negative.height > zeroY, "negative extends downward");
	assert.ok(positive.y < zeroY, "positive starts above zero");
	close(positive.y + positive.height, zeroY);
});

test("all-negative series starts at zero and extends downward without hiding values", () => {
	const { html, zeroY, bars } = geometry([-2, -1]);
	assert.equal(bars.length, 2);
	for (const bar of bars) {
		assert.ok(bar.y >= 0 && bar.height > 0);
		close(bar.y, zeroY);
		assert.ok(bar.y + bar.height > zeroY);
	}
	assert.ok(html.includes("Run 1: -2"));
	assert.ok(html.includes("Run 2: -1"));
});
