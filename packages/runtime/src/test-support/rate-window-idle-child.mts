import { LlmQueue } from "../llm-queue";

const queue = new LlmQueue({
	defaultLimit: { capacity: 1, ratePerMinute: 2 },
	failuresToOpen: 1,
	baseCooldownMs: 20,
});
const initialRelease = await queue.acquire("p|m");
initialRelease();
queue.reportOutcome("p|m", "rate_limited");
const probeRelease = await queue.acquire("p|m");
probeRelease();
queue.reportOutcome("p|m");

// Force PQueue to arm its 60s sliding-window timer on a 3rd request, then abort
// to drain the waiting queue and verify no referenced Timeout remains active.
const abortController = new AbortController();
const rateBlocked = queue.acquire("p|m", { signal: abortController.signal });
abortController.abort();
await rateBlocked.catch(() => {});
await Promise.resolve();
await Promise.resolve();

console.log(`GRANTED resources=${process.getActiveResourcesInfo().join(",")}`);
