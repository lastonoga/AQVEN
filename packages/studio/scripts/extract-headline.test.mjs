import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = readFileSync(
	new URL("./extract-real-data.mjs", import.meta.url),
	"utf8",
);
const helper = await import("./extract-headline.mjs").catch(() => null);
const deriveExtractedHeadline = helper?.deriveExtractedHeadline ?? (() => null);

function mapRuns(runsRaw, metricsBy) {
	const registryStart = source.indexOf("const HEADLINE =");
	const runsStart = source.indexOf("const runs = runsRaw.map");
	const start = registryStart >= 0 ? registryStart : runsStart;
	const end = source.indexOf("/* ---------- full detail", runsStart);
	assert.ok(start >= 0 && end > start, "run mapping block remains locatable");
	const evaluate = new Function(
		"runsRaw",
		"metricsBy",
		"checksBy",
		"aggBy",
		"runGolden",
		"PROBE",
		"deriveExtractedHeadline",
		"j",
		`${source.slice(start, end)}; return runs;`,
	);
	return evaluate(
		runsRaw,
		metricsBy,
		{},
		{},
		{},
		"zone.clean-dedup",
		deriveExtractedHeadline,
		(value) => (value == null ? null : JSON.parse(value)),
	);
}

function aggregateMetrics(metricsRaw) {
	const start = source.indexOf("const metricsBy =");
	const end = source.indexOf("const checksBy", start);
	assert.ok(
		start >= 0 && end > start,
		"metric aggregation block remains locatable",
	);
	return new Function(
		"metricsRaw",
		"j",
		`${source.slice(start, end)}; return metricsBy;`,
	)(metricsRaw, (value) => (value == null ? null : JSON.parse(value)));
}

const rawRun = {
	run_id: "run-changed",
	probe_id: "workflow.changed",
	probe_hash: "hash",
	kind: "full",
	status: "done",
	dataset_ref: "dataset",
	matrix_id: null,
	variant_json: null,
	model_requested: null,
	resolved_policy_json: null,
	stats_json: null,
	error: null,
	started_at: "2026-11-27T10:00:00.000Z",
	finished_at: "2026-11-27T10:00:01.000Z",
	input_hash: "input",
	git_sha: null,
};

test("fixture extraction derives a renamed flat headline without a probe registry", () => {
	const [run] = mapRuns([rawRun], {
		"run-changed": {
			"workflow-result": { acceptedRecords: 91, rejectedRecords: 2 },
		},
	});
	assert.deepEqual(run.headline, {
		label: "Accepted records",
		value: 91,
		source: "workflow-result.acceptedRecords",
	});
	assert.ok(
		!/const HEADLINE\s*=/.test(source),
		"probe/metric registry removed",
	);
});

test("fixture extraction marks nested stored JSON unsupported", () => {
	const [run] = mapRuns([rawRun], {
		"run-changed": {
			"workflow-result": {
				payload: { summaries: [{ acceptedRecords: 91 }] },
			},
		},
	});
	assert.equal(run.headline, null);
});

test("fixture aggregation preserves an own __proto__ metric", () => {
	const by = aggregateMetrics([
		{ run_id: "run-changed", name: "__proto__", value_json: "91" },
	]);
	const metrics = by["run-changed"];
	assert.ok(Object.hasOwn(metrics, "__proto__"));
	assert.equal(metrics.__proto__, 91);
	const [run] = mapRuns([rawRun], by);
	assert.deepEqual(run.headline, {
		label: "__proto__",
		value: 91,
		source: "__proto__",
	});
});

test("fixture extraction keeps literal dotted keys distinct and ties ordinal", () => {
	assert.deepEqual(deriveExtractedHeadline({ "a.b": 5, a: { b: 2 } }), {
		label: "A.b",
		value: 5,
		source: "a\\.b",
	});
	const original = String.prototype.localeCompare;
	try {
		for (const locale of ["en-US", "sv-SE"]) {
			String.prototype.localeCompare = function (other) {
				return new Intl.Collator(locale).compare(String(this), String(other));
			};
			assert.equal(deriveExtractedHeadline({ z: 1, ä: 1 }).source, "z");
			assert.equal(
				deriveExtractedHeadline({ root: { ä: 1, z: 1 } }).source,
				"root.z",
			);
		}
	} finally {
		String.prototype.localeCompare = original;
	}
});

test("fixture extraction keeps differently shaped nonnumeric metrics empty", () => {
	const [run] = mapRuns([rawRun], {
		"run-changed": {
			"workflow-result": { payload: { summaries: [{ state: "done" }] } },
		},
	});
	assert.equal(run.headline, null);
});
