import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Journal } from "@aqven/journal";
import { defineWorkflow } from "@aqven/patterns";
import { z } from "zod";
import {
	type WorkflowInputOf,
	type WorkflowResultOf,
	defineProbe,
} from "./builder";
import {
	type CheckContext,
	type CheckOutcome,
	type CollectedItem,
	check,
	coverage,
	errorRate,
	exactCoverCheck,
	metric,
	noFailedAttempts,
} from "./components";
import { probeContractSnapshot } from "./contract-snapshot";
import { createProbeRuntime } from "./runtime";

const ctx = (items: CollectedItem[]): CheckContext => ({
	journal: undefined as unknown as Journal,
	runId: "run-test",
	result: undefined,
	input: undefined,
	items,
});

test("coverage details list ALL failed items — no top-N cap (owner rule 2026-11-23)", async () => {
	// 15 failed items (> old cap of 10): the check details are stored as
	// the canonical check outcome, so every failure must be listed.
	const items: CollectedItem[] = [
		{ itemKey: "ok-1", status: "ok" },
		...Array.from({ length: 15 }, (_, i) => ({
			itemKey: `bad-${i}`,
			status: "error" as const,
			error: `boom ${i}`,
		})),
	];
	const outcome = await coverage()(ctx(items));
	assert.equal(outcome.status, "failed");
	const details = outcome.details as {
		total: number;
		failed: number;
		failedItems: Array<{ itemKey: string; error?: string }>;
	};
	assert.equal(details.failed, 15);
	assert.equal(details.failedItems.length, 15);
	assert.deepEqual(
		details.failedItems.map((item) => item.itemKey),
		items.slice(1).map((item) => item.itemKey),
	);
	assert.equal(details.failedItems[14]?.error, "boom 14");
});

test("errorRate, exactCoverCheck, and noFailedAttempts preserve legacy payloads while carrying contract metadata", async () => {
	const rate = errorRate();
	assert.equal(rate.kind, "ratio");
	assert.equal(rate.unit, "ratio");
	assert.equal(rate.polarity, "lower");
	assert.deepEqual(rate.target, { max: 0 });
	assert.equal(rate.formula, "failedItems / totalItems");
	assert.equal(
		rate.desc,
		"Failed batch items over total evaluated batch items",
	);
	assert.deepEqual(
		await rate(
			ctx([
				{ itemKey: "1", status: "ok" },
				{ itemKey: "2", status: "error" },
			]),
		),
		{ value: 0.5, total: 2, failed: 1 },
	);

	const cover = exactCoverCheck<{ u: string[]; r: string[] }>({
		name: "exact-ids",
		universe: ({ result }) => result.u,
		refs: ({ result }) => result.r,
	});
	assert.equal(cover.rule, "bijection(observed: result.r, expected: result.u)");
	assert.equal(coverage().rule, "succeededItems == totalItems");
	assert.equal(coverage().desc, "All batch items completed without error");
	const keyedCov = coverage<{ ids: string[] }, { expected: string[] }>({
		expect: ({ input }) => input.expected,
		cover: (item) => [item.itemKey],
	});
	assert.equal(
		keyedCov.rule,
		"every key in input.expected covered by [item.itemKey]",
	);
	const coverOut = (await cover.run({
		journal: undefined as unknown as Journal,
		runId: "r1",
		result: { u: ["a", "b"], r: ["a", "a", "x"] },
		input: undefined,
		items: [],
	})) as CheckOutcome;
	assert.equal(coverOut.status, "failed");
	assert.deepEqual(coverOut.details, {
		ok: false,
		universe: 2,
		selected: 3,
		missing: ["b"],
		unknown: ["x"],
		duplicates: ["a"],
	});

	const noErr = noFailedAttempts();
	const mockJournal = {
		countAttempts: async (_runId: string, status: string) =>
			status === "error" ? 2 : 0,
	} as unknown as Journal;
	const noErrOut = await noErr({
		journal: mockJournal,
		runId: "r2",
		result: undefined,
		input: undefined,
		items: [],
	});
	assert.equal(noErrOut.status, "failed");
	assert.deepEqual(noErrOut.details, { failedAttempts: 2 });
});

test("runProbe passes workflow input into CheckContext.input for check.* and metric.*", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "check-ctx-input-"));
	try {
		const wf = defineWorkflow({
			id: "test.ctx-input",
			input: z.object({ allowedIds: z.array(z.string()) }),
			result: z.object({ selectedIds: z.array(z.string()) }),
			inferences: {},
			build(_deps, { chain }) {
				return chain.andThen({
					id: "pass-through",
					execute: async ({ data }) => ({ selectedIds: data.allowedIds }),
				});
			},
		});
		type TestInput = WorkflowInputOf<typeof wf>;
		type TestResult = WorkflowResultOf<typeof wf>;
		const probe = defineProbe({
			version: 1,
			workflow: wf,
			prepareInput: async () => ({ allowedIds: ["id-1", "id-2"] }),
			evaluate: {
				checks: [
					check.setCover<TestResult, TestInput>({
						name: "bijection-vs-input",
						mode: "bijection",
						observed: ({ result }) => result.selectedIds,
						expected: ({ input }) => input.allowedIds,
					}),
				],
				metrics: [
					metric.scalar<TestResult, TestInput>({
						name: "inputCount",
						primary: true,
						value: ({ input }) => input.allowedIds.length,
					}),
				],
			},
		});

		const boundProbe = defineProbe({
			id: "test.ctx-input.bound",
			version: 1,
			workflow: wf,
			prepareInput: async () => ({ allowedIds: ["id-1", "id-2", "id-3"] }),
			evaluate: ({ check: c, metric: m }) => ({
				checks: [
					c.setCover({
						name: "bijection-vs-input",
						mode: "bijection",
						observed: ({ result }) => result.selectedIds,
						expected: ({ input }) => input.allowedIds,
					}),
					c.everyItem({
						name: "non-empty-ids",
						items: ({ result }) => result.selectedIds,
						key: (id) => id,
						where: (id, { input }) => input.allowedIds.includes(id),
					}),
				],
				metrics: [
					m.scalar({
						name: "inputCount",
						primary: true,
						value: ({ input }) => input.allowedIds.length,
					}),
					m.scalar({
						name: "selectedCount",
						items: ({ result }) => result.selectedIds,
						reduce: "count",
					}),
				],
			}),
		});
		const snapshot = probeContractSnapshot(boundProbe);
		assert.deepEqual(
			snapshot?.checks.map((entry) => entry.name),
			["bijection-vs-input", "non-empty-ids"],
		);
		assert.deepEqual(
			snapshot?.metrics.map((entry) => entry.name),
			["inputCount", "selectedCount"],
		);

		let legacyImperativeRan = false;
		const imperativeProbe = defineProbe({
			id: "test.ctx-input.imperative",
			version: 1,
			workflow: wf,
			prepareInput: async () => ({ allowedIds: ["id-1"] }),
			evaluate: async ({ journal, runId }) => {
				legacyImperativeRan = true;
				await journal.addCheck(runId, "imperative-ok", "passed");
			},
		});
		assert.equal(legacyImperativeRan, false);

		const runtime = await createProbeRuntime({
			dbUrl: `file:${path.join(dir, "run.db")}`,
			blobsDir: path.join(dir, "blobs"),
		});
		const summary = await runtime.runProbe(probe, {
			datasetRef: "d.json",
			kind: "smoke",
		});
		const boundSummary = await runtime.runProbe(boundProbe, {
			datasetRef: "d.json",
			kind: "smoke",
		});
		const imperativeSummary = await runtime.runProbe(imperativeProbe, {
			datasetRef: "d.json",
			kind: "smoke",
		});
		await runtime.close();
		assert.equal(summary.status, "done", summary.error);
		assert.equal(boundSummary.status, "done", boundSummary.error);
		assert.equal(imperativeSummary.status, "done", imperativeSummary.error);
		assert.equal(legacyImperativeRan, true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
