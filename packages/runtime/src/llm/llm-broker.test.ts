import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import http from "node:http";
import { test } from "node:test";
import {
	BrokeredLlmQueue,
	JobCancelledError,
	LlmBroker,
	LlmQueue,
	isJobCancelledError,
	parseRateLimitHeaders,
	resolveProviderRouteKey,
	resolveRouteLimit,
	routeKeyOf,
	serializeModelSpec,
	wrapQueueForEmbedder,
} from "./index";

const tick = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let socketSeq = 0;

async function startUnixBrokerServer(
	broker: LlmBroker,
	authToken = "broker-test-token",
): Promise<{
	socketPath: string;
	authToken: string;
	close: () => Promise<void>;
}> {
	// Keep Unix domain socket path well under macOS 104-byte sun_path limit.
	const socketPath = `/tmp/aqv-brk-${process.pid}-${++socketSeq}.sock`;
	rmSync(socketPath, { force: true });
	const server = http.createServer((req, res) => {
		void broker.handleHttpRequest(req, res, { authToken });
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, () => resolve());
	});
	return {
		socketPath,
		authToken,
		close: async () => {
			server.closeAllConnections?.();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			rmSync(socketPath, { force: true });
		},
	};
}

test("LlmModule barrel: exports 100% of llm-queue and model-spec symbols plus broker primitives", async () => {
	const legacyQueueMod = await import("../llm-queue");
	const legacyModelSpecMod = await import("../model-spec");
	const newLlmMod = await import("./index");

	for (const key of Object.keys(legacyQueueMod)) {
		assert.ok(
			key in newLlmMod,
			`missing llm-queue export "${key}" in packages/runtime/src/llm/index.ts`,
		);
	}
	for (const key of Object.keys(legacyModelSpecMod)) {
		assert.ok(
			key in newLlmMod,
			`missing model-spec export "${key}" in packages/runtime/src/llm/index.ts`,
		);
	}
	assert.equal(typeof LlmBroker, "function");
	assert.equal(typeof BrokeredLlmQueue, "function");
	assert.equal(typeof wrapQueueForEmbedder, "function");
	assert.equal(routeKeyOf({ provider: "v1", model: "m1" }), "v1|m1");
	assert.equal(
		parseRateLimitHeaders({ "Retry-After-Ms": "250" }).retryAfterMs,
		250,
	);
	assert.equal(
		resolveRouteLimit({ defaultLimit: { capacity: 5 } }, "v1|m1").strategy,
		"fixed",
	);
	assert.equal(
		resolveProviderRouteKey({ modelLabel: "vendor/model-x" }),
		"vendor",
	);
	assert.equal(serializeModelSpec("vendor/model-x"), "vendor/model-x");
});

test("3 Worker Pods over Unix socket sharing 1 LlmBroker: simultaneous 429 burst triggers single AIMD x0.7 decrease", async () => {
	const broker = new LlmBroker({
		defaultLimit: {
			strategy: "auto",
			initialCapacity: 10,
			maxCapacity: 16,
			increaseEvery: 2,
		},
	});
	const srv = await startUnixBrokerServer(broker);
	const pods = ["pod-1", "pod-2", "pod-3"].map(
		(workerId) =>
			new BrokeredLlmQueue({
				endpoint: srv.socketPath,
				authToken: srv.authToken,
				workerId,
				defaultJobId: `job-${workerId}`,
			}),
	);

	try {
		const route = "provider-a|model-alpha";
		const leases = await Promise.all(pods.map((pod) => pod.acquireSlot(route)));
		assert.equal(broker.activeLeaseCount(), 3);
		assert.equal(broker.stats()[0]?.inFlight, 3);
		assert.equal(broker.stats()[0]?.capacity, 10);

		// All 3 pods hit a 429 on the same burst and report concurrently
		const waits = await Promise.all(
			pods.map((pod, idx) =>
				pod.reportRateLimit(
					route,
					{ responseHeaders: { "retry-after-ms": "60" } },
					leases[idx]?.leaseId,
				),
			),
		);
		assert.deepEqual(waits, [60, 60, 60]);

		// Release all 3 slots (idempotent outcome handling after reportRateLimit)
		await Promise.all(
			leases.map((lease) =>
				lease.release({
					failureClass: "rate_limited",
					responseHeaders: { "retry-after-ms": "60" },
				}),
			),
		);

		const snapshot = broker.stats()[0];
		assert.ok(snapshot);
		assert.equal(snapshot.inFlight, 0);
		assert.equal(
			snapshot.capacity,
			7,
			"expected single debounced AIMD floor(10 * 0.7) = 7 decrease across 3 concurrent pods",
		);

		const firstPod = pods[0];
		assert.ok(firstPod);
		const remoteDetailed = await firstPod.detailedStats();
		assert.equal(remoteDetailed[0]?.capacity, 7);
		assert.equal(remoteDetailed[0]?.state, "cooling_down");

		// Wait out cooldown and verify AIMD ramps back up cleanly across pods
		await sleep(75);
		for (let i = 0; i < 2; i += 1) {
			const pod = pods[i % pods.length];
			assert.ok(pod);
			const slot = await pod.acquireSlot(route);
			await slot.release({
				responseHeaders: { "x-ratelimit-remaining-requests": "42" },
			});
		}
		assert.equal(broker.stats()[0]?.capacity, 8);
		assert.equal(broker.detailedStats()[0]?.windowRemaining, 42);
	} finally {
		for (const pod of pods) pod.close();
		await srv.close();
	}
});

test("cooperative pauseJob / unpauseJob waits before taking a p-queue slot without dropping in-flight leases or blocking sibling jobs", async () => {
	const broker = new LlmBroker({
		defaultLimit: { strategy: "fixed", capacity: 1 },
	});
	const srv = await startUnixBrokerServer(broker);
	const podA = new BrokeredLlmQueue({
		endpoint: srv.socketPath,
		authToken: srv.authToken,
		workerId: "pod-a",
		defaultJobId: "job-a",
	});
	const podB = new BrokeredLlmQueue({
		endpoint: srv.socketPath,
		authToken: srv.authToken,
		workerId: "pod-b",
		defaultJobId: "job-b",
	});
	const podC = new BrokeredLlmQueue({
		endpoint: srv.socketPath,
		authToken: srv.authToken,
		workerId: "pod-c",
		defaultJobId: "job-c",
	});

	try {
		const route = "provider-a|shared-1";

		// Pod A holds the single active slot while pauseJob("job-a") is requested
		const inFlightA = await podA.acquireSlot(route);
		broker.pauseJob("job-a");
		assert.equal(broker.isJobPaused("job-a"), true);
		assert.equal(broker.activeLeaseCount("pod-a"), 1);

		// In-flight call finishes cleanly without severed connection
		await inFlightA.release({});
		assert.equal(broker.activeLeaseCount("pod-a"), 0);

		// Next acquire from paused job-a parks BEFORE p-queue; sibling pods B & C freely acquire the 1-slot route!
		let pausedGranted = false;
		const pausedAcquire = podA.acquireSlot(route).then((slot) => {
			pausedGranted = true;
			return slot;
		});
		await sleep(20);
		assert.equal(pausedGranted, false);
		assert.equal(
			broker.stats()[0]?.inFlight,
			0,
			"paused job must not occupy p-queue capacity",
		);

		const slotB = await podB.acquireSlot(route);
		await slotB.release({});
		const slotC = await podC.acquireSlot(route);
		await slotC.release({});
		assert.equal(
			pausedGranted,
			false,
			"job-a must remain parked while paused even as sibling jobs use the route",
		);

		// Unpause job-a -> wakes immediately and acquires slot
		broker.unpauseJob("job-a");
		const resumedSlotA = await pausedAcquire;
		assert.equal(pausedGranted, true);
		await resumedSlotA.release({});
	} finally {
		podA.close();
		podB.close();
		podC.close();
		await srv.close();
	}
});

test("cancelJob rejects paused, p-queue-queued, and future slot acquisitions immediately with JOB_CANCELLED", async () => {
	const broker = new LlmBroker({
		defaultLimit: { strategy: "fixed", capacity: 1 },
	});
	const srv = await startUnixBrokerServer(broker);
	const pod1 = new BrokeredLlmQueue({
		endpoint: srv.socketPath,
		authToken: srv.authToken,
		workerId: "pod-1",
		defaultJobId: "job-1",
	});
	const pod2 = new BrokeredLlmQueue({
		endpoint: srv.socketPath,
		authToken: srv.authToken,
		workerId: "pod-2",
		defaultJobId: "job-2",
	});
	const pod3 = new BrokeredLlmQueue({
		endpoint: srv.socketPath,
		authToken: srv.authToken,
		workerId: "pod-3",
		defaultJobId: "job-3",
	});

	try {
		const route = "provider-a|cancel-route";

		// 1. Cancel a job parked at the pause barrier
		broker.pauseJob("job-1");
		const parkedPromise = pod1.acquireSlot(route);
		await sleep(15);
		broker.cancelJob("job-1");
		await assert.rejects(
			parkedPromise,
			(err: unknown) =>
				isJobCancelledError(err) &&
				err instanceof JobCancelledError &&
				err.code === "JOB_CANCELLED",
		);

		// Future acquire for cancelled job-1 rejects immediately
		await assert.rejects(
			pod1.acquireSlot(route),
			(err: unknown) =>
				isJobCancelledError(err) && err.code === "JOB_CANCELLED",
		);

		// 2. Cancel a job already waiting inside p-queue behind pod-2's active slot
		const activePod2 = await pod2.acquireSlot(route);
		const queuedPod3 = pod3.acquireSlot(route);
		await sleep(20);
		assert.equal(broker.stats()[0]?.queued, 1);

		broker.cancelJob("job-3");
		await assert.rejects(
			queuedPod3,
			(err: unknown) =>
				isJobCancelledError(err) && err.code === "JOB_CANCELLED",
		);
		await tick();
		assert.equal(broker.stats()[0]?.queued, 0);

		await activePod2.release({});
	} finally {
		pod1.close();
		pod2.close();
		pod3.close();
		await srv.close();
	}
});

test("reclaimWorkerLeases instantly recovers slots on pod crash without tripping the 5xx circuit breaker", async () => {
	const circuitEvents: string[] = [];
	const broker = new LlmBroker({
		defaultLimit: { strategy: "fixed", capacity: 2 },
		failuresToOpen: 1,
		baseCooldownMs: 5_000,
		onEvent: (ev) => circuitEvents.push(ev.state),
	});
	const srv = await startUnixBrokerServer(broker);
	const crashedPod = new BrokeredLlmQueue({
		endpoint: srv.socketPath,
		authToken: srv.authToken,
		workerId: "pod-crash",
		defaultJobId: "job-crash",
	});
	const healthyPod1 = new BrokeredLlmQueue({
		endpoint: srv.socketPath,
		authToken: srv.authToken,
		workerId: "pod-healthy-1",
		defaultJobId: "job-h1",
	});
	const healthyPod2 = new BrokeredLlmQueue({
		endpoint: srv.socketPath,
		authToken: srv.authToken,
		workerId: "pod-healthy-2",
		defaultJobId: "job-h2",
	});

	try {
		const route = "provider-a|crash-test";

		// Crashed pod saturates both slots
		const leaked1 = await crashedPod.acquireSlot(route);
		const leaked2 = await crashedPod.acquireSlot(route);
		assert.equal(broker.activeLeaseCount("pod-crash"), 2);
		assert.equal(broker.stats()[0]?.inFlight, 2);

		// Healthy pods queue behind saturated route
		let h1Granted = false;
		let h2Granted = false;
		const waitH1 = healthyPod1.acquireSlot(route).then((s) => {
			h1Granted = true;
			return s;
		});
		const waitH2 = healthyPod2.acquireSlot(route).then((s) => {
			h2Granted = true;
			return s;
		});
		await sleep(20);
		assert.equal(h1Granted, false);
		assert.equal(h2Granted, false);

		// Controller detects pod-crash exit and reclaims its leases
		const reclaimed = broker.reclaimWorkerLeases("pod-crash");
		assert.equal(reclaimed, 2);
		assert.equal(broker.activeLeaseCount("pod-crash"), 0);

		// Healthy pods immediately receive the freed slots and 5xx circuit stays closed!
		const [slotH1, slotH2] = await Promise.all([waitH1, waitH2]);
		assert.equal(h1Granted, true);
		assert.equal(h2Granted, true);
		assert.deepEqual(
			circuitEvents,
			[],
			"reclaiming crashed worker leases must never trip the upstream 5xx circuit breaker",
		);

		// Stale/duplicate release calls for reclaimed leases are safe idempotent no-ops
		await leaked1.release({ failureClass: "upstream_error" });
		await leaked2.release({ failureClass: "timeout" });
		assert.deepEqual(circuitEvents, []);

		await slotH1.release({});
		await slotH2.release({});
		assert.equal(broker.stats()[0]?.inFlight, 0);
	} finally {
		crashedPod.close();
		healthyPod1.close();
		healthyPod2.close();
		await srv.close();
	}
});

test("live updateOptions hot-reload, unauthorized token rejection, and wrapQueueForEmbedder over BrokeredLlmQueue", async () => {
	const inProc = new LlmQueue({
		defaultLimit: { strategy: "fixed", capacity: 1 },
	});
	const broker = new LlmBroker(inProc);
	const srv = await startUnixBrokerServer(broker, "top-secret");

	const unauthorizedPod = new BrokeredLlmQueue({
		endpoint: `unix://${srv.socketPath}`,
		authToken: "wrong-secret",
		workerId: "pod-unauth",
	});
	const pod = new BrokeredLlmQueue({
		endpoint: `unix://${srv.socketPath}`,
		authToken: "top-secret",
		workerId: "pod-embed",
		defaultJobId: "job-embed",
	});

	try {
		await assert.rejects(
			unauthorizedPod.acquireSlot("embedder|v1"),
			/Unauthorized/,
		);

		// Hot-reload route concurrency from 1 -> 2
		broker.updateOptions({
			defaultLimit: { strategy: "max", maxCapacity: 2, maxQuotaWaitMs: 500 },
		});

		let inFlight = 0;
		let maxInFlight = 0;
		let failFirst = true;
		const rawEmbedder = Object.assign(
			async (texts: string[]): Promise<number[][]> => {
				if (texts.length === 0) return [];
				inFlight += 1;
				maxInFlight = Math.max(maxInFlight, inFlight);
				await sleep(15);
				inFlight -= 1;
				if (texts[0] === "alpha" && failFirst) {
					failFirst = false;
					throw Object.assign(new Error("429 rate limited"), {
						statusCode: 429,
						responseHeaders: { "retry-after-ms": "25" },
					});
				}
				return texts.map((t) => [t.length]);
			},
			{ id: "broker-embedder", dimensions: 1 },
		);

		const wrapped = wrapQueueForEmbedder(rawEmbedder, pod, "embedder|v1");
		assert.equal(wrapped.id, "broker-embedder");
		assert.deepEqual(await wrapped.embedBatch([]), []);
		assert.deepEqual(broker.stats(), []);

		const [r1, r2, r3] = await Promise.all([
			wrapped.embedBatch(["alpha"]),
			wrapped.embedBatch(["beta"]),
			wrapped.embed("gamma"),
		]);
		assert.equal(maxInFlight, 2);
		assert.deepEqual(r1, [[5]]);
		assert.deepEqual(r2, [[4]]);
		assert.deepEqual(r3, [5]);
		await pod.waitForBackpressure("embedder|v1");
	} finally {
		unauthorizedPod.close();
		pod.close();
		await srv.close();
	}
});
