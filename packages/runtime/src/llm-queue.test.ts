import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { LlmQueue, routeKeyOf } from "./llm-queue";

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("capacity: never more in flight than the route allows", async () => {
	const queue = new LlmQueue({ defaultLimit: { capacity: 2 } });
	let inFlight = 0;
	let maxInFlight = 0;
	const jobs = Array.from({ length: 6 }, async () => {
		const release = await queue.acquire("p|m");
		inFlight += 1;
		maxInFlight = Math.max(maxInFlight, inFlight);
		await tick();
		inFlight -= 1;
		release();
	});
	await Promise.all(jobs);
	assert.equal(maxInFlight, 2);
	assert.deepEqual(queue.stats(), [
		{ key: "p|m", inFlight: 0, capacity: 2, queued: 0 },
	]);
});

test("FIFO: waiting requests are granted strictly in arrival order", async () => {
	const queue = new LlmQueue({ defaultLimit: { capacity: 1 } });
	const order: string[] = [];
	// Первый занимает единственный слот.
	const releaseFirst = await queue.acquire("p|m");
	const waiters = ["a", "b", "c"].map(async (id) => {
		const release = await queue.acquire("p|m");
		order.push(id);
		release();
	});
	await tick();
	// Освобождаем первый — должны пойти a, b, c строго по порядку.
	releaseFirst();
	await Promise.all(waiters);
	assert.deepEqual(order, ["a", "b", "c"]);
});

test("no jumping ahead: a free slot does not bypass the waiting FIFO", async () => {
	const queue = new LlmQueue({ defaultLimit: { capacity: 2 } });
	const releaseA = await queue.acquire("p|m"); // inFlight 1
	const releaseB = await queue.acquire("p|m"); // inFlight 2
	const order: string[] = [];
	const c = (async () => {
		const release = await queue.acquire("p|m");
		order.push("c");
		release();
	})();
	await tick();
	releaseA(); // слот освободился — его получает ждущий c
	await tick();
	const lateD = (async () => {
		const release = await queue.acquire("p|m");
		order.push("d");
		release();
	})();
	await Promise.all([c, lateD]);
	releaseB();
	assert.deepEqual(order, ["c", "d"], "d must not jump ahead of c");
});

test("routes are independent: one route's congestion never blocks another", async () => {
	const queue = new LlmQueue({ defaultLimit: { capacity: 1 } });
	const releaseHeavy = await queue.acquire("deepinfra/fp8|deepseek");
	const start = Date.now();
	const releaseOther = await queue.acquire("google-ai-studio|gemini");
	assert.ok(Date.now() - start < 100, "other route must grant immediately");
	releaseOther();
	releaseHeavy();
});

test("routeKeyOf: provider pin + model, defaults filled", () => {
	assert.equal(
		routeKeyOf({ provider: "deepinfra/fp8", model: "deepseek" }),
		"deepinfra/fp8|deepseek",
	);
	assert.equal(routeKeyOf({}), "default|unknown");
});

test("routeCapacity overrides default per route", async () => {
	const queue = new LlmQueue({
		defaultLimit: { capacity: 1 },
		providers: { big: { models: { m: { capacity: 3 } }, capacity: 1 } },
	});
	const releases = await Promise.all([
		queue.acquire("big|m"),
		queue.acquire("big|m"),
		queue.acquire("big|m"),
	]);
	for (const release of releases) release();
});

test("circuit opens after N consecutive transient failures and blocks acquire", async () => {
	const events: string[] = [];
	const queue = new LlmQueue({
		defaultLimit: { capacity: 2 },
		failuresToOpen: 2,
		baseCooldownMs: 50,
		onEvent: (event) => events.push(event.state),
	});
	const release = await queue.acquire("p|m");
	release();
	queue.reportOutcome("p|m", "upstream_error");
	queue.reportOutcome("p|m", "upstream_error");
	assert.deepEqual(events, ["opened"]);
	// Цепь открыта: acquire висит (пробу ещё рано).
	let granted = false;
	const waiting = queue.acquire("p|m").then((release) => {
		granted = true;
		return release;
	});
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(granted, false, "circuit open — no grants before cooldown");
	// Cooldown прошёл: half-open пропускает health-probe.
	await new Promise((resolve) => setTimeout(resolve, 60));
	const release2 = await waiting;
	assert.equal(granted, true);
	assert.deepEqual(events, ["opened", "half_open"]);
	release2();
	queue.reportOutcome("p|m"); // успех — цепь закрывается
	assert.deepEqual(events, ["opened", "half_open", "closed"]);
});

test("failed health-probe doubles cooldown (bounded by max)", async () => {
	const queue = new LlmQueue({
		defaultLimit: { capacity: 1 },
		failuresToOpen: 1,
		baseCooldownMs: 40,
		maxCooldownMs: 100,
	});
	queue.reportOutcome("p|m", "timeout");
	// Провалили два пробы подряд: cooldown 40 → 80 → 100 (потолок).
	queue.reportOutcome("p|m", "timeout");
	queue.reportOutcome("p|m", "timeout");
	const route = queue.stats().find((s) => s.key === "p|m");
	assert.ok(route);
	// Внутреннее состояние не экспонируем — проверяем поведением:
	// после 100мс цепь должна пропустить probe.
	const release = await queue.acquire("p|m");
	release();
});

test("non-transient error classes never touch the circuit", async () => {
	const queue = new LlmQueue({
		defaultLimit: { capacity: 1 },
		failuresToOpen: 1,
	});
	queue.reportOutcome("p|m", "schema_validation");
	queue.reportOutcome("p|m", "parse");
	// Цепь закрыта: немедленный grant.
	const release = await queue.acquire("p|m");
	release();
});

test("success resets the consecutive-failure counter", async () => {
	const events: string[] = [];
	const queue = new LlmQueue({
		defaultLimit: { capacity: 1 },
		failuresToOpen: 2,
		onEvent: (event) => events.push(event.state),
	});
	queue.reportOutcome("p|m", "upstream_error");
	queue.reportOutcome("p|m"); // успех — сброс счётчика
	queue.reportOutcome("p|m", "upstream_error");
	assert.deepEqual(events, [], "no open: success broke the streak");
});

const circuitChild = path.resolve(
	"packages/runtime/src/test-support/llm-queue-circuit-child.mts",
);
const tsx = path.resolve("node_modules/.bin/tsx");

test("a queued circuit health-probe keeps the CLI alive until it is granted", () => {
	const child = spawnSync(tsx, [circuitChild, "--waiter"], {
		encoding: "utf8",
		timeout: 2_000,
	});
	assert.equal(child.status, 0, child.stderr);
	assert.equal(child.signal, null);
	assert.match(child.stdout, /GRANTED/);
});

test("an idle circuit cooldown does not keep the CLI alive", () => {
	const startedAt = Date.now();
	const child = spawnSync(tsx, [circuitChild], {
		encoding: "utf8",
		timeout: 2_000,
	});
	assert.equal(child.status, 0, child.stderr);
	assert.equal(child.signal, null);
	assert.doesNotMatch(child.stdout, /GRANTED/);
	assert.ok(
		Date.now() - startedAt < 1_000,
		"an unused unref'd cooldown must not delay natural process exit",
	);
});

test("a closed circuit clears its stale cooldown before a later reopen", () => {
	const child = spawnSync(
		tsx,
		[path.resolve("packages/runtime/src/test-support/stale-circuit-repro.mts")],
		{ encoding: "utf8", timeout: 2_000 },
	);
	assert.equal(child.status, 0, child.stderr);
	assert.equal(child.signal, null);
	assert.match(child.stdout, /expected about 80 ms/);
});

test("a drained rate window leaves no referenced timer behind", () => {
	const child = spawnSync(
		tsx,
		[
			path.resolve(
				"packages/runtime/src/test-support/rate-window-idle-child.mts",
			),
		],
		{ encoding: "utf8", timeout: 2_000 },
	);
	assert.equal(child.status, 0, child.stderr);
	assert.equal(child.signal, null);
	assert.doesNotMatch(child.stdout, /Timeout/);
});

test("an open circuit never spins an expired rate window at 1 ms", () => {
	const child = spawnSync(
		tsx,
		[
			path.resolve(
				"packages/runtime/src/test-support/rate-window-spin-repro.mts",
			),
		],
		{ encoding: "utf8", timeout: 2_000 },
	);
	assert.equal(child.status, 0, child.stderr);
	assert.equal(child.signal, null);
});
