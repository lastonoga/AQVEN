import assert from "node:assert/strict";
import { test } from "node:test";
import { MATRIX_REPORT } from "@/mocks/fixtures";
import type { StabilityReport } from "@aqven/shared";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { RunsTab } from "./runs-tab";

function render(report: StabilityReport): string {
	return renderToStaticMarkup(
		React.createElement(
			MemoryRouter,
			null,
			React.createElement(RunsTab, { report }),
		),
	).replace(/<!-- -->/g, "");
}

function reportWithHeadline(headline: {
	label: string;
	value: number | null;
	source: string;
}): StabilityReport {
	const row = { ...MATRIX_REPORT.runs[0], headline };
	return {
		...MATRIX_REPORT,
		runs: [row],
		repeatsPlanned: 1,
		byRunCharts: {
			...MATRIX_REPORT.byRunCharts,
			headline: [headline],
			durationS: [row.durationS],
			costUsd: [row.costUsd],
		},
		stepStatuses: [],
	};
}

test("Runs tab presents the actual generic headline, never a domain literal", () => {
	const html = render(
		reportWithHeadline({
			label: "Accepted",
			value: 91,
			source: "outputStats.accepted",
		}),
	);
	assert.ok(html.includes("Accepted"), "actual headline label is visible");
	assert.ok(html.includes("91"), "actual headline value is visible");
	assert.ok(
		html.includes("outputStats.accepted"),
		"exact headline source is visible",
	);
	assert.ok(
		!html.includes("Zones"),
		"generic metric is not presented as Zones",
	);
});

test("Runs tab keeps a missing headline visible as an honest neutral state", () => {
	const html = render(
		reportWithHeadline({
			label: "No metric",
			value: null,
			source: "no metric",
		}),
	);
	assert.ok(html.includes("No metric"));
	assert.ok(html.includes("no metric"));
	assert.ok(html.includes("—"));
	assert.ok(!html.includes("Zones"));
});
