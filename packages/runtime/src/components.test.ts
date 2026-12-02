import assert from "node:assert/strict";
import { test } from "node:test";
import type { Journal } from "@aqven/journal";
import { type CheckContext, type CollectedItem, coverage } from "./components";

const ctx = (items: CollectedItem[]): CheckContext => ({
	journal: undefined as unknown as Journal,
	runId: "run-test",
	result: undefined,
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
