import assert from "node:assert/strict";
import { LlmQueue } from "../llm-queue";

type Task = { id: number; at: number; cb: () => void };
let now = 0;
let nextId = 1;
const tasks = new Map<number, Task>();
Date.now = () => now;
globalThis.setTimeout = ((cb: () => void, delay = 0) => {
	const task = { id: nextId++, at: now + Math.max(0, delay), cb };
	tasks.set(task.id, task);
	return { ref: () => {}, unref: () => {} };
}) as unknown as typeof setTimeout;
globalThis.clearTimeout = ((handle: unknown) => {
	tasks.delete((handle as { id?: number })?.id ?? -1);
}) as unknown as typeof clearTimeout;
const nextTask = () =>
	[...tasks.values()].sort((a, b) => a.at - b.at || a.id - b.id)[0];
const runNext = () => {
	const task = nextTask();
	tasks.delete(task.id);
	now = task.at;
	task.cb();
	return task;
};

const queue = new LlmQueue({
	defaultLimit: { capacity: 1, ratePerMinute: 1 },
	failuresToOpen: 1,
	baseCooldownMs: 70_000,
});
const initialRelease = await queue.acquire("p|m");
initialRelease();
queue.reportOutcome("p|m", "timeout");
void queue.acquire("p|m");
if (nextTask().at >= 60_000 && nextTask().at <= 60_005) runNext();
assert.ok(
	nextTask().at >= 70_000 && nextTask().at <= 70_005,
	"open circuit must not cause a 1 ms rate-timer retry loop",
);
