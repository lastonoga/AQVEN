import assert from "node:assert/strict";
import { test } from "node:test";
import { REAL, RUN_A_ID, findRunDetail } from "./fixtures";

test("Studio query metrics preserve flat values and mark nested data n/a", () => {
	const real = REAL.runs.find(
		(run) => run.id !== RUN_A_ID && !REAL.runDetails[run.id],
	);
	assert.ok(real);
	const saved = real.metrics;
	try {
		real.metrics = {
			"workflow-result": {
				flat: 2,
				text: "ok",
				nested: { acceptedRecords: 91 },
				list: [1, 2],
			},
			arrayMetric: [1, 2],
		};
		const detail = findRunDetail(real.id);
		assert.ok(detail);
		assert.deepEqual(detail.metrics, [
			{
				name: "workflow-result",
				value: { flat: 2, text: "ok", nested: "n/a", list: "n/a" },
			},
			{ name: "arrayMetric", value: { value: "n/a" } },
		]);
	} finally {
		real.metrics = saved;
	}
});
