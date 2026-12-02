import { LlmQueue } from "../llm-queue";

const queue = new LlmQueue({
	defaultLimit: { capacity: 1, ratePerMinute: 1 },
	failuresToOpen: 1,
	baseCooldownMs: 20,
});
const initialRelease = await queue.acquire("p|m");
initialRelease();
queue.reportOutcome("p|m", "rate_limited");
const probeRelease = await queue.acquire("p|m");
probeRelease();
queue.reportOutcome("p|m");
console.log(`GRANTED resources=${process.getActiveResourcesInfo().join(",")}`);
