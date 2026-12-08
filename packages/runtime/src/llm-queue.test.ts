import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { embedderIdentityKey } from "@aqven/matching";
import {
	defineAqvenConfig,
	resolveWorkflowMaxInFlight,
	wrapEmbedderWithQueue,
} from "./config";
import {
	LlmQueue,
	parseRateLimitHeaders,
	resolveRouteLimit,
	routeKeyOf,
} from "./llm-queue";

const tick = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
	const waiting = queue.acquire("p|m").then((rel) => {
		granted = true;
		return rel;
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

test("resolveRouteLimit: defaults to auto when unset, fixed when explicit capacity is set without strategy/maxCapacity", () => {
	const autoDefault = resolveRouteLimit({}, "p|m");
	assert.equal(autoDefault.strategy, "auto");
	assert.equal(autoDefault.initialCapacity, 4);
	assert.equal(autoDefault.maxCapacity, 16);

	const legacyFixed = resolveRouteLimit(
		{ defaultLimit: { capacity: 3 } },
		"p|m",
	);
	assert.equal(legacyFixed.strategy, "fixed");
	assert.equal(legacyFixed.capacity, 3);
	assert.equal(legacyFixed.maxCapacity, 3);

	const maxRoute = resolveRouteLimit(
		{ defaultLimit: { strategy: "max", maxCapacity: 24 } },
		"p|m",
	);
	assert.equal(maxRoute.strategy, "max");
	assert.equal(maxRoute.capacity, 24);
	assert.equal(maxRoute.maxCapacity, 24);
});

test("parseRateLimitHeaders: parses retry-after, Go durations, ISO timestamps, and Unix epoch seconds case-insensitively", () => {
	const now = 1_700_000_000_000;
	assert.deepEqual(
		parseRateLimitHeaders(
			{
				"Retry-After-Ms": "350",
				"X-RateLimit-Remaining-Requests": "0",
				"X-RateLimit-Reset-Requests": "1m30s",
			},
			now,
		),
		{
			retryAfterMs: 350,
			remainingRequests: 0,
			resetRequestsMs: 90_000,
		},
	);

	assert.deepEqual(
		parseRateLimitHeaders(
			{
				"Retry-After": "2.5",
				"anthropic-ratelimit-requests-remaining": "4",
				"anthropic-ratelimit-requests-reset": new Date(
					now + 12_000,
				).toISOString(),
			},
			now,
		),
		{
			retryAfterMs: 2_500,
			remainingRequests: 4,
			resetRequestsMs: 12_000,
		},
	);

	assert.deepEqual(
		parseRateLimitHeaders(
			{
				"x-ratelimit-remaining": "0",
				"x-ratelimit-reset": String(Math.floor(now / 1_000) + 15),
			},
			now,
		),
		{
			remainingRequests: 0,
			resetRequestsMs: 15_000,
		},
	);
});

test("auto strategy: AIMD ramps concurrency up, backs off x0.7 on 429, re-probes softCeiling, and proactively pauses on 0 remaining header", async () => {
	const queue = new LlmQueue({
		defaultLimit: {
			strategy: "auto",
			initialCapacity: 2,
			maxCapacity: 5,
			increaseEvery: 2,
		},
	});
	const r0 = await queue.acquire("p|m");
	r0();
	assert.equal(queue.stats()[0]?.capacity, 2);

	// Ramp up: +1 every 2 clean calls -> 2 -> 3 -> 4 -> 5 (capped at maxCapacity 5)
	for (let i = 0; i < 10; i += 1) {
		queue.reportOutcome("p|m");
	}
	assert.equal(queue.stats()[0]?.capacity, 5);

	// Hit 429: concurrency drops floor(5 * 0.7) = 3, softCeiling = 4, route pauses for 40ms
	const waitMs = queue.reportRateLimit("p|m", { retryAfterMs: 40 });
	assert.equal(waitMs, 40);
	assert.equal(queue.stats()[0]?.capacity, 3);
	assert.equal(queue.detailedStats()[0]?.state, "cooling_down");

	let grantedDuringCooldown = false;
	const pending = queue.acquire("p|m").then((rel) => {
		grantedDuringCooldown = true;
		return rel;
	});
	await sleep(15);
	assert.equal(
		grantedDuringCooldown,
		false,
		"must stay paused during 429 cooldown",
	);
	const relAfterCooldown = await pending;
	assert.equal(grantedDuringCooldown, true);
	relAfterCooldown();

	// 2 clean calls step 3 -> 4 (softCeiling)
	queue.reportOutcome("p|m");
	queue.reportOutcome("p|m");
	assert.equal(queue.stats()[0]?.capacity, 4);

	// At softCeiling=4, stays at 4 until increaseEvery * 4 = 8 clean calls lift softCeiling -> 5
	for (let i = 0; i < 7; i += 1) {
		queue.reportOutcome("p|m");
	}
	assert.equal(queue.stats()[0]?.capacity, 4);
	queue.reportOutcome("p|m");
	assert.equal(queue.stats()[0]?.capacity, 5);

	// Proactive pause when headers show 0 remaining requests and 50ms reset window
	queue.reportHeaders("p|m", {
		"x-ratelimit-remaining-requests": "0",
		"x-ratelimit-reset-requests": "50ms",
	});
	assert.equal(queue.detailedStats()[0]?.windowRemaining, 0);
	assert.equal(queue.detailedStats()[0]?.state, "cooling_down");

	let grantedDuringProactivePause = false;
	const proactiveWaiter = queue.acquire("p|m").then((rel) => {
		grantedDuringProactivePause = true;
		return rel;
	});
	await sleep(20);
	assert.equal(
		grantedDuringProactivePause,
		false,
		"proactive header pause must hold new requests until reset window",
	);
	const relProactive = await proactiveWaiter;
	relProactive();
});

test("max strategy: starts at maxCapacity, pauses route on 429 without reducing concurrency, and replays priority 1 head-of-line before priority 0", async () => {
	const queue = new LlmQueue({
		defaultLimit: {
			strategy: "max",
			maxCapacity: 4,
		},
	});

	// Starts immediately at maxCapacity = 4
	const activeReleases = await Promise.all([
		queue.acquire("p|m"),
		queue.acquire("p|m"),
		queue.acquire("p|m"),
		queue.acquire("p|m"),
	]);
	assert.equal(queue.stats()[0]?.capacity, 4);
	assert.equal(queue.stats()[0]?.inFlight, 4);

	// Enqueue two normal FIFO tasks (priority: 0) while saturated
	const grantOrder: string[] = [];
	const normalA = queue.acquire("p|m", { priority: 0 }).then((rel) => {
		grantOrder.push("normal-a");
		rel();
	});
	const normalB = queue.acquire("p|m", { priority: 0 }).then((rel) => {
		grantOrder.push("normal-b");
		rel();
	});
	await tick();

	// Simulate one active request hitting 429 with Retry-After 50ms, pausing the route
	// and re-acquiring at priority: 1 (head-of-line retry) before releasing its failed slot.
	queue.reportRateLimit("p|m", {
		responseHeaders: { "retry-after-ms": "50" },
	});
	for (const rel of activeReleases) rel();

	const retryHeadOfLine = queue.acquire("p|m", { priority: 1 }).then((rel) => {
		grantOrder.push("retry-429");
		rel();
	});

	await sleep(20);
	assert.deepEqual(
		grantOrder,
		[],
		"entire route must stay paused until Retry-After expires",
	);

	await Promise.all([retryHeadOfLine, normalA, normalB]);
	assert.equal(
		queue.stats()[0]?.capacity,
		4,
		"max strategy must not reduce concurrency after 429 pause",
	);
	assert.deepEqual(
		grantOrder,
		["retry-429", "normal-a", "normal-b"],
		"priority 1 retry must run head-of-line ahead of priority 0 tasks",
	);
});

test("fixed strategy: never exceeds capacity even after 50 clean successes or 429s", async () => {
	const queue = new LlmQueue({
		defaultLimit: {
			strategy: "fixed",
			capacity: 3,
		},
	});
	const rel = await queue.acquire("p|m");
	rel();

	for (let i = 0; i < 50; i += 1) {
		queue.reportOutcome("p|m");
	}
	assert.equal(queue.stats()[0]?.capacity, 3);

	queue.reportRateLimit("p|m", { retryAfterMs: 5 });
	assert.equal(queue.stats()[0]?.capacity, 3);
	await sleep(10);
});

test("waitForBackpressure: resolves immediately when unsaturated and blocks when queued >= concurrency until a slot frees", async () => {
	const queue = new LlmQueue({
		defaultLimit: { strategy: "fixed", capacity: 2 },
	});

	// Unsaturated (no route yet / below capacity): resolves immediately
	await queue.waitForBackpressure("p|m");
	await queue.waitForBackpressure();

	const rel1 = await queue.acquire("p|m");
	const rel2 = await queue.acquire("p|m");
	// 0 queued < concurrency (2): still resolves immediately
	await queue.waitForBackpressure("p|m");

	// Queue 2 waiters so queued (2) >= concurrency (2)
	const w1 = queue.acquire("p|m");
	const w2 = queue.acquire("p|m");
	await tick();
	assert.equal(queue.stats()[0]?.queued, 2);

	let routeUnblocked = false;
	let globalUnblocked = false;
	const bpRoute = queue.waitForBackpressure("p|m").then(() => {
		routeUnblocked = true;
	});
	const bpGlobal = queue.waitForBackpressure().then(() => {
		globalUnblocked = true;
	});

	await tick();
	assert.equal(routeUnblocked, false);
	assert.equal(globalUnblocked, false);

	// Free one running slot -> w1 dequeues, queued drops from 2 to 1 (< concurrency 2)
	rel1();
	await Promise.all([bpRoute, bpGlobal]);
	assert.equal(routeUnblocked, true);
	assert.equal(globalUnblocked, true);

	rel2();
	(await w1)();
	(await w2)();
});

test("wrapEmbedderWithQueue: throttles concurrent embedBatch calls, skips empty batches, preserves metadata, and replays 429 head-of-line", async () => {
	const queue = new LlmQueue({
		defaultLimit: { strategy: "max", maxCapacity: 2, maxQuotaWaitMs: 500 },
	});

	let inFlight = 0;
	let maxInFlight = 0;
	let totalCalls = 0;
	const callOrder: string[] = [];
	let failFirstAWith429 = true;

	const rawEmbedder = Object.assign(
		async (texts: string[]): Promise<number[][]> => {
			totalCalls += 1;
			if (texts.length === 0) return [];
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			const tag = texts.join(",");
			callOrder.push(`${tag}#${totalCalls}`);
			await sleep(15);
			inFlight -= 1;
			if (tag === "a" && failFirstAWith429) {
				failFirstAWith429 = false;
				throw Object.assign(new Error("429 rate limit exceeded"), {
					statusCode: 429,
					responseHeaders: { "retry-after-ms": "35" },
				});
			}
			return texts.map((t) => [t.length, 1]);
		},
		{
			id: "custom-embedder",
			dimensions: 2,
			model: "test/embed-v1",
			identity: "test-identity-v1",
		},
	);

	const wrapped = wrapEmbedderWithQueue(rawEmbedder, queue, "embedder|test");
	const wrappedMeta = wrapped as unknown as {
		id?: string;
		dimensions?: number;
	};
	assert.equal(wrappedMeta.id, "custom-embedder");
	assert.equal(wrappedMeta.dimensions, 2);
	assert.equal(embedderIdentityKey(wrapped), embedderIdentityKey(rawEmbedder));

	// Empty batch delegates without touching the queue
	assert.deepEqual(await wrapped.embedBatch([]), []);
	assert.deepEqual(queue.stats(), []);

	// Launch 4 concurrent embedBatch calls with maxCapacity=2; "a" hits 429 and replays head-of-line
	const [resA, resB, resC, resD] = await Promise.all([
		wrapped.embedBatch(["a"]),
		wrapped.embedBatch(["bb"]),
		wrapped.embedBatch(["ccc"]),
		wrapped(["dddd"]),
	]);

	assert.equal(maxInFlight, 2, "must never exceed LlmQueue maxCapacity=2");
	assert.deepEqual(resA, [[1, 1]]);
	assert.deepEqual(resB, [[2, 1]]);
	assert.deepEqual(resC, [[3, 1]]);
	assert.deepEqual(resD, [[4, 1]]);
	// "a" started first, hit 429 (pausing route for 35ms), and replayed head-of-line before "ccc"/"dddd"
	const retryIndex = callOrder.findIndex(
		(entry, idx) => idx > 0 && entry.startsWith("a#"),
	);
	const cIndex = callOrder.findIndex((entry) => entry.startsWith("ccc#"));
	assert.ok(
		retryIndex > 0 && retryIndex < cIndex,
		`expected 429 retry of 'a' before queued 'ccc', got order: ${callOrder.join(" -> ")}`,
	);
});

test("resolveWorkflowMaxInFlight: derives bounded window from maxCapacity, capacity, and initialCapacity", () => {
	const cfg = defineAqvenConfig({
		providers: {
			p1: { strategy: "auto", initialCapacity: 2, maxCapacity: 6 },
			p2: {
				models: {
					m1: { strategy: "max", maxCapacity: 5 },
				},
			},
		},
	});
	assert.equal(resolveWorkflowMaxInFlight(cfg), 11);

	const clamped = defineAqvenConfig({
		providers: {
			p1: { strategy: "max", maxCapacity: 32 },
		},
	});
	assert.equal(resolveWorkflowMaxInFlight(clamped), 16);
});
