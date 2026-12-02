import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createPlatformDb } from "@aqven/db";
import { compareItems } from "./compare";
import { Journal } from "./journal";

function tempDbUrl(): string {
	const dir = mkdtempSync(path.join(tmpdir(), "golden-test-"));
	return `file:${path.join(dir, "test.db")}`;
}

test("verdict 'fix' without a correction is rejected", async () => {
	const client = await createPlatformDb(tempDbUrl());
	const journal = new Journal(client);
	await assert.rejects(
		journal.golden.addVerdict({
			targetKind: "item",
			targetKey: "r1",
			verdict: "fix",
		}),
		/correction/,
	);
	client.close();
});

test("build composes golden from verdicts: keep→candidate, fix→correction, drop excluded", async () => {
	const client = await createPlatformDb(tempDbUrl());
	const journal = new Journal(client);
	await journal.golden.addVerdict({
		targetKind: "item",
		targetKey: "keep-1",
		verdict: "keep",
		candidate: { label: "positive" },
	});
	await journal.golden.addVerdict({
		targetKind: "item",
		targetKey: "fix-1",
		verdict: "fix",
		candidate: { label: "neutral" },
		correction: { label: "positive" },
	});
	await journal.golden.addVerdict({
		targetKind: "item",
		targetKey: "drop-1",
		verdict: "drop",
		candidate: { label: "junk" },
	});

	const created = await journal.golden.createGoldenSet("test-set");
	const verdicts = await journal.golden.listVerdicts({ targetKind: "item" });
	const items = verdicts.flatMap((verdict) => {
		if (verdict.verdict === "drop") return [];
		return [
			{
				itemKey: verdict.targetKey,
				payload:
					verdict.verdict === "fix" ? verdict.correction : verdict.candidate,
				sourceVerdictId: verdict.verdictId,
			},
		];
	});
	await journal.golden.addGoldenItems(created.goldenId, items);

	const set = await journal.golden.getGoldenSet({ name: "test-set" });
	assert.ok(set);
	assert.equal(set.status, "draft");
	assert.equal(set.items.length, 2);
	assert.deepEqual(
		set.items.find((item) => item.itemKey === "fix-1")?.payload,
		{ label: "positive" },
	);
	assert.ok(set.items.every((item) => item.sourceVerdictId));
	client.close();
});

test("approved set is immutable; fork creates a new draft version", async () => {
	const client = await createPlatformDb(tempDbUrl());
	const journal = new Journal(client);
	const created = await journal.golden.createGoldenSet("immutable-set");
	await journal.golden.addGoldenItems(created.goldenId, [
		{ itemKey: "a", payload: 1 },
	]);
	await journal.golden.approveGoldenSet(created.goldenId);

	await assert.rejects(
		journal.golden.addGoldenItems(created.goldenId, [
			{ itemKey: "b", payload: 2 },
		]),
		/immutable|fork/,
	);
	await assert.rejects(journal.golden.approveGoldenSet(created.goldenId));

	const fork = await journal.golden.forkGoldenSet(created.goldenId);
	assert.equal(fork.version, 2);
	const forked = await journal.golden.getGoldenSet({
		goldenId: fork.goldenId,
	});
	assert.deepEqual(
		forked?.items.map((item) => item.payload),
		[1],
	);
	client.close();
});

test("compareItems: match/mismatch/missing/extra and summary math", () => {
	const { summary, rows } = compareItems(
		[
			{ key: "a", payload: { v: 1 } },
			{ key: "b", payload: { v: 2 } },
			{ key: "c", payload: { v: 3 } },
		],
		[
			{ key: "a", payload: { v: 1 } },
			{ key: "b", payload: { v: 99 } },
			{ key: "d", payload: { v: 4 } },
		],
	);
	assert.deepEqual(summary, {
		total: 4,
		matched: 1,
		mismatched: 1,
		missingInRun: 1,
		extraInRun: 1,
		matchRate: 0.25,
	});
	assert.equal(rows.find((row) => row.key === "c")?.status, "missing-in-run");
	assert.equal(rows.find((row) => row.key === "d")?.status, "extra-in-run");
});

test("compareItems preserves duplicate keys instead of silently overwriting", () => {
	const { summary, rows } = compareItems(
		[
			{ key: "dup", payload: { v: 1 } },
			{ key: "dup", payload: { v: 2 } },
		],
		[
			{ key: "dup", payload: { v: 2 } },
			{ key: "dup", payload: { v: 1 } },
			{ key: "dup", payload: { v: 3 } },
		],
	);
	assert.deepEqual(summary, {
		total: 3,
		matched: 2,
		mismatched: 0,
		missingInRun: 0,
		extraInRun: 1,
		matchRate: 2 / 3,
	});
	assert.equal(
		rows.filter((r) => r.key === "dup" && r.status === "match").length,
		2,
	);
	assert.equal(
		rows.filter((r) => r.key === "dup" && r.status === "extra-in-run").length,
		1,
	);
});

test("runGoldenComparison writes artifact and metric", async () => {
	const dbUrl = tempDbUrl();
	const client = await createPlatformDb(dbUrl);
	const journal = new Journal(client);
	await journal.registerDefinition({
		hash: "h-golden",
		kind: "probe",
		id: "p",
		version: "1",
		content: {},
	});
	const runId = await journal.startRun({
		probeHash: "h-golden",
		probeId: "p",
		kind: "smoke",
		datasetRef: "d",
		input: {},
		resolvedPolicy: {},
	});

	const created = await journal.golden.createGoldenSet("cmp-set");
	await journal.golden.addGoldenItems(created.goldenId, [
		{ itemKey: "a", payload: { v: 1 } },
		{ itemKey: "b", payload: { v: 2 } },
	]);
	await journal.golden.approveGoldenSet(created.goldenId);

	const summary = await journal.runGoldenComparison({
		runId,
		goldenRef: { name: "cmp-set" },
		actualItems: [
			{ key: "a", payload: { v: 1 } },
			{ key: "b", payload: { v: 2 } },
		],
	});
	assert.equal(summary.matchRate, 1);

	const artifact = (await journal.getArtifact(runId, "golden-comparison")) as {
		summary: { matched: number };
	};
	assert.equal(artifact.summary.matched, 2);
	client.close();
});
