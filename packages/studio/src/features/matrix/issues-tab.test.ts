import assert from "node:assert/strict";
import { test } from "node:test";
import { MATRIX_REPORT } from "@/mocks/fixtures";
import type { StabilityReport } from "@aqven/shared";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { itemPresenceLabels } from "../shared/item-drawer";
import { IssuesTable } from "./issues-tab";

test("R85 issue click targets the exact entity + problem field in Fields", async () => {
	const mod = await import("./issues-navigation").catch(() => null);
	assert.ok(mod, "pure Issues → Fields URL builder module exists");
	assert.equal(typeof mod.issueFieldsQuery, "function");
	const query = mod.issueFieldsQuery(
		{
			id: "конференц зал zone сервис",
			text: "Конференц-зал",
			problemField: "name",
			kind: "blind",
		},
		"tab=issues&theme=dark",
		true,
	);
	const params = new URLSearchParams(query);
	assert.equal(params.get("tab"), "fields");
	assert.equal(params.get("view"), "raw");
	assert.equal(params.get("mode"), "golden");
	assert.equal(params.get("entity"), "конференц зал zone сервис");
	assert.equal(params.get("q"), "Конференц-зал");
	assert.equal(params.get("field"), "name");
	assert.equal(params.get("theme"), "dark");

	const noGolden = new URLSearchParams(
		mod.issueFieldsQuery(
			{ id: "beta", text: "beta", problemField: "group", kind: "flaky" },
			"",
			false,
		),
	);
	assert.equal(noGolden.get("mode"), "between");
	assert.equal(noGolden.get("field"), "all");
	assert.equal(noGolden.get("entity"), "beta");

	const goldenFlaky = new URLSearchParams(
		mod.issueFieldsQuery(
			{
				id: "питьевая галерея group",
				text: "Питьевая галерея",
				problemField: "name",
				kind: "flaky",
			},
			"",
			true,
		),
	);
	assert.equal(goldenFlaky.get("mode"), "between");
	assert.equal(goldenFlaky.get("field"), "all");
	assert.equal(goldenFlaky.get("entity"), "питьевая галерея group");
});

test("IssuesTable and ItemDrawer align issue.presence labels to active (non-superseded) runs", () => {
	const r1 = {
		...MATRIX_REPORT.runs[0],
		runId: "r-sup",
		rep: 1,
		supersededBy: "r-new",
	};
	const r2 = { ...MATRIX_REPORT.runs[1], runId: "r-new", rep: 1 };
	const r3 = { ...MATRIX_REPORT.runs[2], runId: "r-3", rep: 2 };
	const issue = {
		...MATRIX_REPORT.issues[0],
		present: 1,
		runs: 2,
		presence: [
			"present",
			"absent",
		] as StabilityReport["issues"][number]["presence"],
	};
	const report: StabilityReport = {
		...MATRIX_REPORT,
		runs: [r1, r2, r3],
		issues: [issue],
	};
	const tableHtml = renderToStaticMarkup(
		React.createElement(
			MemoryRouter,
			null,
			React.createElement(IssuesTable, { report }),
		),
	);
	assert.ok(tableHtml.includes("Rep 1: present"));
	assert.ok(tableHtml.includes("Rep 2: absent"));
	assert.ok(!tableHtml.includes("Rep 2: present"));
	assert.deepEqual(itemPresenceLabels(report.runs), ["Rep 1", "Rep 2"]);
});
