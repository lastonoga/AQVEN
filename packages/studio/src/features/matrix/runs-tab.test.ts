import assert from "node:assert/strict";
import { test } from "node:test";
import { MATRIX_REPORT } from "@/mocks/fixtures";
import type { CheckStatus, StabilityReport } from "@aqven/shared";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { decisionKpis } from "./decision-kpis";
import { PerFieldStabilitySection } from "./matrix-screen";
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

test("Matrix RunsTab renders probeMetrics, probeChecks, and PerFieldStabilitySection with zero duplicate rules or badge soup", () => {
	const enriched: StabilityReport = {
		...MATRIX_REPORT,
		matchingRules: {
			...MATRIX_REPORT.matchingRules,
			identity: "recordId",
			identitySource: "stability.identity(item.recordId)",
			gates: [
				{
					field: "recordId",
					type: "exact",
					threshold: 1,
					rule: "exact",
					method: "exact",
				},
				{
					field: "summary",
					type: "embedding",
					threshold: 0.85,
					rule: "cosine ≥ 0.85",
					method: "cosine",
				},
			],
		},
		probeMetrics: [
			{
				name: "keptCount",
				kind: "scalar",
				unit: "count",
				polarity: "higher",
				primary: true,
				target: { min: 50 },
				desc: "Kept items per run",
				formula: "result.kept.length",
				evaluatedRuns: 3,
				scalar: {
					evaluatedRuns: 3,
					mean: 54,
					min: 51,
					p50: 54,
					max: 57,
					targetMetRuns: 3,
					byRun: [],
				},
			},
			{
				name: "validRate",
				kind: "ratio",
				unit: "ratio",
				polarity: "higher",
				target: { min: 0.9 },
				evaluatedRuns: 3,
				ratio: {
					evaluatedRuns: 3,
					mean: 0.95,
					min: 0.9,
					p50: 0.95,
					max: 1,
					targetMetRuns: 3,
					numeratorSum: 57,
					denominatorSum: 60,
					pooledValue: 0.95,
					byRun: [
						{ rep: 1, runId: "r-1", value: 0.9 },
						{ rep: 2, runId: "r-2", value: 0.95 },
						{ rep: 3, runId: "r-3", value: 1 },
					],
				},
			},
			{
				name: "errorRate",
				kind: "ratio",
				unit: "ratio",
				polarity: "lower",
				target: { max: 0 },
				evaluatedRuns: 0,
				ratio: {
					evaluatedRuns: 0,
					mean: null,
					min: null,
					p50: null,
					max: null,
					targetMetRuns: 0,
					numeratorSum: 0,
					denominatorSum: 0,
					pooledValue: null,
					byRun: [],
				},
			},
			{
				name: "stageCounts",
				primary: false,
				headlineKey: "kept",
				evaluatedRuns: 3,
				recordFields: {
					numeric: [
						{ key: "dropped", mean: 6, min: 3, p50: 6, max: 9 },
						{ key: "kept", mean: 54, min: 51, p50: 54, max: 57 },
					],
					categorical: [{ key: "outcome", counts: { approved: 3 } }],
				},
			},
		],
		probeChecks: [
			{
				name: "idConservation",
				desc: "Every input ID is accounted for exactly once",
				rule: "bijection(input.ids, output.ids)",
				threshold: "100%",
				evaluatedRuns: 3,
				passedRuns: 3,
				failedRuns: 0,
				skippedRuns: 0,
				byRun: [
					{ rep: 1, runId: "r-1", status: "passed" },
					{ rep: 2, runId: "r-2", status: "passed" },
					{ rep: 3, runId: "r-3", status: "custom_check_state" as CheckStatus },
				],
			},
		],
	};

	const sectionHtml = renderToStaticMarkup(
		React.createElement(PerFieldStabilitySection, {
			report: enriched,
			onInspect: () => {},
			onRules: () => {},
		}),
	).replace(/<!-- -->/g, "");
	assert.match(sectionHtml, /Matched 1-to-1 by/);
	assert.match(sectionHtml, /stability\.identity\(item\.recordId\)/);
	assert.match(sectionHtml, /recordId/);
	assert.match(sectionHtml, /summary ≥ 0\.85/);
	assert.match(sectionHtml, /Matching rules/);

	/* Tied fields calm state: no fake Weakest/Strongest alarm when all fields are 100.0% */
	const tiedReport: StabilityReport = {
		...enriched,
		fieldStability: enriched.fieldStability.map((f) => ({ ...f, mean: 1 })),
	};
	const tiedHtml = renderToStaticMarkup(
		React.createElement(PerFieldStabilitySection, {
			report: tiedReport,
			onInspect: () => {},
			onRules: () => {},
		}),
	).replace(/<!-- -->/g, "");
	assert.match(
		tiedHtml.replace(/<[^>]+>/g, ""),
		new RegExp(`All ${tiedReport.fieldStability.length} fields at 100\\.0%`),
	);
	assert.doesNotMatch(tiedHtml, />weakest</);

	const kpis = decisionKpis(enriched);
	for (const kpi of kpis) {
		assert.ok(
			!kpi.secondary?.includes("gates:"),
			"decision KPIs do not repeat gate field names",
		);
	}

	const html = render(enriched);
	assert.match(html, /Probe metrics across repeats \(4\)/);
	assert.match(html, /Kept count/);
	assert.match(html, /3\/3 met target/);
	assert.doesNotMatch(html, /0\/0 met target/);
	assert.doesNotMatch(html, /ratio · ratio/);
	assert.match(html, /not batched \(0 \/ 0 items evaluated\)/);
	assert.match(html, /Kept items per run/);
	assert.match(html, /aria-label="formula: result\.kept\.length"/);
	assert.match(html, /95\.0%/);
	assert.match(html, /\(57\/60\)/);
	assert.match(html, /By repeat \(3\)/);
	assert.match(html, /Compare R1 vs R3/);
	assert.match(html, /href="\/compare\?a=r-1&amp;b=r-3"/);
	assert.match(html, /href="\/runs\/r-1"/);
	assert.ok(
		html.indexOf(">kept<") < html.indexOf(">dropped<"),
		"headlineKey sub-field renders first",
	);
	assert.match(html, /approved ×3/);
	assert.match(html, /Contract checks across repeats \(1\)/);
	assert.match(html, /3\/3 runs passed/);
	assert.match(html, /Every input ID is accounted for exactly once/);
	assert.match(html, /aria-label="rule: bijection\(input\.ids, output\.ids\)"/);
	assert.match(html, /aria-label="idConservation Rep 3: custom_check_state"/);
});
