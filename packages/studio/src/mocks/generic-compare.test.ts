import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveApi } from "./data-access";
import { RUN_A_ID, RUN_B_ID, findRun } from "./fixtures";

test("mock compare never treats different headline sources as like-for-like regression", async () => {
	const a = findRun(RUN_A_ID);
	const b = findRun(RUN_B_ID);
	assert.ok(a && b);
	const saved = {
		aHeadline: a.headline,
		bHeadline: b.headline,
		aHash: a.probeHash,
		bHash: b.probeHash,
	};
	try {
		a.probeHash = "same-hash";
		b.probeHash = "same-hash";
		a.headline = {
			label: "Accepted records",
			value: 91,
			source: "old-result.acceptedRecords",
		};
		b.headline = {
			label: "Rejected records",
			value: 90,
			source: "workflow-result.rejectedRecords",
		};
		const result = await (await resolveApi()).getCompare(
			a.id,
			b.id,
			"comparable",
		);
		assert.ok(result);
		assert.equal(result.verdict.tone, "neutral");
		assert.ok(
			result.verdict.sentence.includes(
				"Accepted records 91 (old-result.acceptedRecords)",
			),
			result.verdict.sentence,
		);
		assert.ok(
			result.verdict.sentence.includes(
				"Rejected records 90 (workflow-result.rejectedRecords)",
			),
			result.verdict.sentence,
		);
		assert.ok(!/Fewer|More/.test(result.verdict.sentence));
		assert.deepEqual(result.metricsAB.slice(0, 2), [
			{
				name: "old-result.acceptedRecords",
				a: 91,
				b: null,
				delta: null,
			},
			{
				name: "workflow-result.rejectedRecords",
				a: null,
				b: 90,
				delta: null,
			},
		]);
		assert.deepEqual(result.counters, { improved: 0, regressed: 0 });
		assert.equal(result.itemDiff.added, 0);
		assert.equal(result.itemDiff.unchanged, 0);
		assert.equal(result.resultDiffCount, 0);
	} finally {
		a.headline = saved.aHeadline;
		b.headline = saved.bHeadline;
		a.probeHash = saved.aHash;
		b.probeHash = saved.bHash;
	}
});
