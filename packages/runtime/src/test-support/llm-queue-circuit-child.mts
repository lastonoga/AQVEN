import { LlmQueue } from "../llm-queue";

async function main(): Promise<void> {
	const queue = new LlmQueue({
		defaultLimit: { capacity: 1 },
		failuresToOpen: 1,
		baseCooldownMs: 60,
	});
	const initialRelease = await queue.acquire("p|m");
	initialRelease();
	queue.reportOutcome("p|m", "rate_limited");

	if (process.argv.includes("--waiter")) {
		const release = await queue.acquire("p|m");
		release();
		console.log("GRANTED");
	}
}

void main();
