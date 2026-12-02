import assert from "node:assert/strict";
import { LlmQueue } from "../llm-queue";

const queue = new LlmQueue({
	defaultLimit: { capacity: 2 },
	failuresToOpen: 1,
	baseCooldownMs: 80,
	maxCooldownMs: 320,
});
const releaseA = await queue.acquire("p|m");
const releaseB = await queue.acquire("p|m");
releaseA();
queue.reportOutcome("p|m", "timeout");

const releaseProbe = await queue.acquire("p|m");
releaseProbe();
queue.reportOutcome("p|m", "timeout");

releaseB();
queue.reportOutcome("p|m");
const releaseC = await queue.acquire("p|m");
releaseC();
queue.reportOutcome("p|m", "timeout");

const startedAt = Date.now();
const releaseD = await queue.acquire("p|m");
const elapsedMs = Date.now() - startedAt;
releaseD();
console.log(
	`reopened probe granted after ${elapsedMs} ms; expected about 80 ms`,
);
assert.ok(
	elapsedMs < 130,
	`stale prior cooldown delayed the new probe: ${elapsedMs} ms`,
);
