import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProbeSummary } from "@aqven/shared";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { ProbeTable } from "./probe-table";

function makeProbe(overrides: Partial<ProbeSummary> = {}): ProbeSummary {
	return {
		id: "probe-alpha",
		description: "generic probe",
		datasets: [{ ref: "ds-1", label: "dataset-1" }],
		latestRun: {
			id: "run-1",
			status: "done",
			startedAt: "2026-12-01T10:00:00Z",
		},
		runsOk: 1,
		runsTotal: 1,
		versions: 1,
		coverage: { matched: 9, total: 10 },
		ari: 0.96,
		trend: [0.9],
		costUsd: 0.01,
		regression: false,
		stale: false,
		...overrides,
	};
}

function render(probes: ProbeSummary[]): string {
	return renderToStaticMarkup(
		React.createElement(
			MemoryRouter,
			null,
			React.createElement(ProbeTable, { probes }),
		),
	).replace(/<!-- -->/g, "");
}

test("ProbeTable guards empty-golden coverage 0/0 without NaN or error badge", () => {
	const html = render([
		makeProbe({
			id: "probe-empty",
			coverage: { matched: 0, total: 0 },
			ari: null,
		}),
		makeProbe({
			id: "probe-ok",
			coverage: { matched: 9, total: 10 },
			ari: 0.96,
		}),
		makeProbe({ id: "probe-none", coverage: null, ari: null }),
	]);
	assert.ok(!html.includes("NaN"), "must never render NaN");
	assert.ok(!html.includes("0/0"), "must render n/a instead of 0/0");
	assert.ok(
		html.includes(">n/a<"),
		"renders neutral n/a badge for total === 0",
	);
	assert.ok(html.includes("9/10"), "renders matched/total when total > 0");
	assert.ok(
		html.includes("— no reference"),
		"renders no reference when coverage is null",
	);
});
