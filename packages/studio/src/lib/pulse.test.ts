import assert from "node:assert/strict";
import { test } from "node:test";
import { type ApiPulseSnapshot, StudioStreamError } from "@aqven/shared";
import { httpApi, resetPulseCacheForTests } from "./api";
import {
	LivePoller,
	LiveQueryRegistry,
	type LiveSnapshot,
	SILENCE_LIMIT_MS,
	STALE_INFLIGHT_REFRESH_MS,
} from "./live";
import {
	PULSE_ACTIVE_MS,
	PULSE_DOMAIN_KEYS,
	PULSE_IDLE_MS,
	PULSE_STALE_INFLIGHT_MS,
	type PulseBroadcastMessage,
	type PulseChannelLike,
	PulseMonitor,
	diffPulseDomains,
	formatPulseActivitySummary,
	hasActivePulseWork,
	resolvePulseHealthTone,
} from "./pulse";

function makePulse(
	overrides: {
		dataVersion?: number;
		stamps?: Partial<ApiPulseSnapshot["stamps"]>;
		active?: Partial<ApiPulseSnapshot["active"]>;
	} = {},
): ApiPulseSnapshot {
	return {
		ok: true,
		dataVersion: overrides.dataVersion ?? 1,
		stamps: {
			runs: "r1",
			pipelines: "p1",
			batches: "b1",
			hitl: "h1",
			reports: "rep1",
			definitions: "d1",
			...overrides.stamps,
		},
		active: {
			runningRuns: 0,
			runningPipelines: 0,
			waitingBatchPipelines: 0,
			activeBatches: 0,
			suspendedHitl: 0,
			...overrides.active,
		},
		serverTime: "2026-12-08T00:00:00.000Z",
	};
}

class FakeScheduler {
	nowMs = 1_000;
	private nextId = 1;
	readonly timers = new Map<number, { dueAt: number; fn: () => void }>();

	now = (): number => this.nowMs;

	setTimer = (fn: () => void, ms: number): number => {
		const id = this.nextId++;
		this.timers.set(id, { dueAt: this.nowMs + ms, fn });
		return id;
	};

	clearTimer = (handle: unknown): void => {
		this.timers.delete(handle as number);
	};

	async advance(ms: number): Promise<void> {
		const target = this.nowMs + ms;
		while (true) {
			let earliestId: number | null = null;
			let earliestDue = Number.POSITIVE_INFINITY;
			for (const [id, entry] of this.timers.entries()) {
				if (entry.dueAt <= target && entry.dueAt < earliestDue) {
					earliestDue = entry.dueAt;
					earliestId = id;
				}
			}
			if (earliestId === null) break;
			const entry = this.timers.get(earliestId);
			this.timers.delete(earliestId);
			if (entry) {
				this.nowMs = entry.dueAt;
				entry.fn();
				await flushMicrotasks();
			}
		}
		this.nowMs = target;
		await flushMicrotasks();
	}
}

async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 6; i++) {
		await Promise.resolve();
	}
}

class FakeBroadcastHub {
	private readonly peers = new Set<FakeBroadcastPeer>();

	connect(): PulseChannelLike {
		const peer = new FakeBroadcastPeer(this.peers);
		this.peers.add(peer);
		return peer;
	}
}

class FakeBroadcastPeer implements PulseChannelLike {
	private listener: ((data: unknown) => void) | null = null;
	private closed = false;
	private readonly peers: Set<FakeBroadcastPeer>;

	constructor(peers: Set<FakeBroadcastPeer>) {
		this.peers = peers;
	}

	onMessage(listener: ((data: unknown) => void) | null): void {
		this.listener = listener;
	}

	postMessage(message: PulseBroadcastMessage): void {
		if (this.closed) return;
		for (const peer of this.peers) {
			if (peer !== this && !peer.closed && peer.listener) {
				peer.listener(message);
			}
		}
	}

	close(): void {
		this.closed = true;
		this.listener = null;
		this.peers.delete(this);
	}
}

test("diffPulseDomains selectively invalidates only changed stamp domains", () => {
	const base = makePulse();
	assert.deepEqual(diffPulseDomains(base, makePulse()), []);

	for (const domain of [
		"runs",
		"pipelines",
		"batches",
		"hitl",
		"reports",
		"definitions",
		"controller",
		"incidents",
	] as const) {
		const next = makePulse({ stamps: { [domain]: `${domain}-changed` } });
		assert.deepEqual(
			diffPulseDomains(base, next),
			Array.from(PULSE_DOMAIN_KEYS[domain]),
			`domain ${domain} mismatch`,
		);
	}

	assert.deepEqual(PULSE_DOMAIN_KEYS.incidents, [
		"controller-status",
		"pipelines",
		"pipeline-run",
		"batches",
		"batch-notifications",
	]);

	const multi = makePulse({
		stamps: { batches: "b2", reports: "rep2" },
	});
	const diff = diffPulseDomains(base, multi);
	assert.ok(diff.includes("batchNotifications"));
	assert.ok(diff.includes("matrix"));
	assert.ok(diff.includes("runGolden"));
	assert.ok(!diff.includes("hitlNotifications"));
	assert.equal(new Set(diff).size, diff.length);
});

test("hasActivePulseWork and formatPulseActivitySummary reflect active CLI/batch counts cleanly", () => {
	const idleWithHitl = makePulse({ active: { suspendedHitl: 2 } }).active;
	assert.equal(hasActivePulseWork(idleWithHitl), false);
	assert.equal(formatPulseActivitySummary(idleWithHitl), null);

	const onePipeline = makePulse({ active: { runningPipelines: 1 } }).active;
	assert.equal(hasActivePulseWork(onePipeline), true);
	assert.equal(formatPulseActivitySummary(onePipeline), "live · 1 pipeline");

	const twoRuns = makePulse({ active: { runningRuns: 2 } }).active;
	assert.equal(formatPulseActivitySummary(twoRuns), "live · 2 runs");

	const waitingBatch = makePulse({
		active: { waitingBatchPipelines: 1, activeBatches: 1 },
	}).active;
	assert.equal(formatPulseActivitySummary(waitingBatch), "live · 1 batch");

	const combined = makePulse({
		active: { runningPipelines: 2, runningRuns: 3, activeBatches: 2 },
	}).active;
	assert.equal(
		formatPulseActivitySummary(combined),
		"live · 2 pipelines · 3 runs · 2 batches",
	);
	assert.equal(resolvePulseHealthTone(combined), "success");

	// Degraded & critical controller health / alerts
	const criticalOne = makePulse({
		active: {
			criticalAlerts: 1,
			warningAlerts: 0,
			controllerHealth: "critical",
		},
	}).active;
	assert.equal(hasActivePulseWork(criticalOne), true);
	assert.equal(resolvePulseHealthTone(criticalOne), "error");
	assert.equal(formatPulseActivitySummary(criticalOne), "degraded · 1 alert");

	const warningWithBatch = makePulse({
		active: {
			criticalAlerts: 0,
			warningAlerts: 2,
			activeBatches: 1,
			controllerHealth: "degraded",
		},
	}).active;
	assert.equal(resolvePulseHealthTone(warningWithBatch), "warning");
	assert.equal(
		formatPulseActivitySummary(warningWithBatch),
		"degraded · 2 alerts · 1 batch",
	);

	const degradedNoCount = makePulse({
		active: {
			criticalAlerts: 0,
			warningAlerts: 0,
			controllerHealth: "degraded",
		},
	}).active;
	assert.equal(resolvePulseHealthTone(degradedNoCount), "warning");
	assert.equal(formatPulseActivitySummary(degradedNoCount), "degraded");

	const stoppedIdle = makePulse({
		active: {
			criticalAlerts: 0,
			warningAlerts: 0,
			controllerHealth: "stopped",
		},
	}).active;
	assert.equal(resolvePulseHealthTone(stoppedIdle), "neutral");
	assert.equal(formatPulseActivitySummary(stoppedIdle), null);
});

test("incidents stamp invalidation wakes camelCase LiveQueryRegistry families", async () => {
	const clock = new FakeScheduler();
	const registry = new LiveQueryRegistry({
		now: clock.now,
		setTimer: clock.setTimer,
		clearTimer: clock.clearTimer,
		hidden: () => false,
		bindBrowserVisibility: false,
	});

	let statusLoads = 0;
	let pipeRunLoads = 0;
	let batchNotifLoads = 0;

	const s1 = registry.subscribe(
		JSON.stringify(["controllerStatus"]),
		"controllerStatus",
		{
			load: async () => ({ loads: ++statusLoads }),
			isLive: () => false,
			onChange: () => {},
		},
	);
	const s2 = registry.subscribe(
		JSON.stringify(["pipelineRun", "pr-1"]),
		"pipelineRun",
		{
			load: async () => ({ loads: ++pipeRunLoads }),
			isLive: () => false,
			onChange: () => {},
		},
	);
	const s3 = registry.subscribe(
		JSON.stringify(["batchNotifications"]),
		"batchNotifications",
		{
			load: async () => ({ loads: ++batchNotifLoads }),
			isLive: () => false,
			onChange: () => {},
		},
	);

	await flushMicrotasks();
	assert.equal(statusLoads, 1);
	assert.equal(pipeRunLoads, 1);
	assert.equal(batchNotifLoads, 1);

	const keys = diffPulseDomains(
		makePulse({ stamps: { incidents: "inc-1" } }),
		makePulse({ stamps: { incidents: "inc-2" } }),
	);
	registry.invalidateQueries(keys);
	await flushMicrotasks();

	assert.equal(statusLoads, 2);
	assert.equal(pipeRunLoads, 2);
	assert.equal(batchNotifLoads, 2);

	s1.unsubscribe();
	s2.unsubscribe();
	s3.unsubscribe();
});

test("LivePoller with silenceMs: Infinity never enters outOfDate after 30 minutes", async () => {
	const clock = new FakeScheduler();
	let loads = 0;
	const emitted: LiveSnapshot<{ status: string }>[] = [];

	const poller = new LivePoller({
		load: async () => {
			loads += 1;
			return { status: "running" };
		},
		isLive: (d) => d.status === "running",
		onChange: (snap) => {
			emitted.push(snap);
		},
		now: clock.now,
		setTimer: clock.setTimer,
		clearTimer: clock.clearTimer,
		fastMs: 1_000,
		slowMs: 2_000,
		silenceMs: Number.POSITIVE_INFINITY,
	});

	poller.start();
	await flushMicrotasks();
	assert.equal(loads, 1);
	assert.equal(poller.snapshot.live, true);
	assert.equal(poller.snapshot.outOfDate, false);
	assert.ok(emitted.length >= 2);

	// Advance 30 minutes (6x the default 5-minute SILENCE_LIMIT_MS) without data changing
	await clock.advance(6 * SILENCE_LIMIT_MS);
	assert.ok(loads > 100);
	assert.equal(poller.snapshot.live, true);
	assert.equal(poller.snapshot.outOfDate, false);

	poller.dispose();
	assert.equal(clock.timers.size, 0);
});

test("LiveQueryRegistry deduplicates N simultaneous subscribers into 1 load() call and ref-counts cleanup", async () => {
	const clock = new FakeScheduler();
	const registry = new LiveQueryRegistry({
		now: clock.now,
		setTimer: clock.setTimer,
		clearTimer: clock.clearTimer,
		hidden: () => false,
		bindBrowserVisibility: false,
	});

	let probeLoads = 0;
	let datasetLoads = 0;
	const snapshots: (LiveSnapshot<{ id: string; running: boolean }> | null)[] = [
		null,
		null,
		null,
		null,
		null,
	];

	const depsKey = JSON.stringify(["probe", "p-1", "done-fresh"]);
	const unsubscribes = snapshots.map((_, idx) =>
		registry.subscribe<{ id: string; running: boolean }>(depsKey, "probe", {
			load: async () => {
				probeLoads += 1;
				return { id: "p-1", running: false };
			},
			isLive: (d) => d.running,
			onChange: (snap) => {
				snapshots[idx] = snap;
			},
		}),
	);

	const otherSub = registry.subscribe<{ count: number }>(
		JSON.stringify(["datasets", 1, 10]),
		"datasets",
		{
			load: async () => {
				datasetLoads += 1;
				return { count: 4 };
			},
			isLive: () => false,
			onChange: () => {},
		},
	);

	await flushMicrotasks();

	// 5 subscribers on the same depsKey produced exactly 1 load()
	assert.equal(probeLoads, 1);
	assert.equal(datasetLoads, 1);
	assert.equal(registry.size, 2);
	for (const snap of snapshots) {
		assert.deepEqual(snap?.data, { id: "p-1", running: false });
		assert.equal(snap?.loading, false);
	}

	// Targeted invalidation refreshes matching keyFamily once across all 5 subscribers
	registry.invalidateQueries(["probe"]);
	await flushMicrotasks();
	assert.equal(probeLoads, 2);
	assert.equal(datasetLoads, 1);

	// Unmounting 4 of 5 subscribers keeps the entry registered
	for (let i = 0; i < 4; i++) {
		unsubscribes[i]?.unsubscribe();
	}
	assert.equal(registry.size, 2);

	// Unmounting the final subscriber disposes and removes the entry
	unsubscribes[4]?.unsubscribe();
	assert.equal(registry.size, 1);

	otherSub.unsubscribe();
	assert.equal(registry.size, 0);
});

test("LiveQueryRegistry revives outOfDate pollers once per shared entry on focus and honors max silenceMs", async () => {
	const clock = new FakeScheduler();
	const registry = new LiveQueryRegistry({
		now: clock.now,
		setTimer: clock.setTimer,
		clearTimer: clock.clearTimer,
		hidden: () => false,
		bindBrowserVisibility: false,
	});

	let loads = 0;
	const historyA: LiveSnapshot<{ status: string }>[] = [];
	const historyB: LiveSnapshot<{ status: string }>[] = [];
	const depsKey = JSON.stringify(["run", "run-42", "running"]);

	const subA = registry.subscribe<{ status: string }>(depsKey, "run", {
		load: async () => {
			loads += 1;
			return { status: "running" };
		},
		isLive: (d) => d.status === "running",
		silenceMs: 2_000,
		fastMs: 500,
		slowMs: 500,
		onChange: (s) => {
			historyA.push(s);
		},
	});
	const subB = registry.subscribe<{ status: string }>(depsKey, "run", {
		load: async () => {
			loads += 1;
			return { status: "running" };
		},
		isLive: (d) => d.status === "running",
		silenceMs: 2_000,
		fastMs: 500,
		slowMs: 500,
		onChange: (s) => {
			historyB.push(s);
		},
	});

	await flushMicrotasks();
	assert.equal(loads, 1);
	assert.equal(subA.entry.snapshot.outOfDate, false);

	// Advance past 2_000ms silence window -> transitions to outOfDate and halts timers
	await clock.advance(3_000);
	assert.equal(historyA.at(-1)?.outOfDate, true);
	assert.equal(historyB.at(-1)?.outOfDate, true);
	assert.equal(subA.entry.snapshot.live, false);
	assert.equal(clock.timers.size, 0);

	const loadsBeforeFocus = loads;
	// Focus recovery triggers refresh(true) ONCE for the shared entry (not twice for 2 subscribers)
	registry.notifyFocus();
	await flushMicrotasks();
	assert.equal(loads, loadsBeforeFocus + 1);
	assert.equal(historyA.at(-1)?.outOfDate, false);
	assert.equal(historyB.at(-1)?.outOfDate, false);
	assert.equal(subA.entry.snapshot.live, true);

	// Attaching a subscriber with silenceMs: Infinity prevents future silence timeouts
	const subInfinite = registry.subscribe<{ status: string }>(depsKey, "run", {
		load: async () => {
			loads += 1;
			return { status: "running" };
		},
		isLive: (d) => d.status === "running",
		silenceMs: Number.POSITIVE_INFINITY,
		onChange: () => {},
	});

	await clock.advance(10_000);
	assert.equal(subA.entry.snapshot.outOfDate, false);
	assert.equal(subA.entry.snapshot.live, true);

	subA.unsubscribe();
	subB.unsubscribe();
	subInfinite.unsubscribe();
	assert.equal(registry.size, 0);
});

test("PulseMonitor coordinates multiple visible tabs over BroadcastChannel, pauses hidden tabs, and recovers from outages", async () => {
	const clock = new FakeScheduler();
	const hub = new FakeBroadcastHub();

	let currentPulse = makePulse({
		active: { runningRuns: 1 },
	});
	let shouldFail = false;
	let pulseNetworkCalls = 0;

	const fetchPulse = async (): Promise<ApiPulseSnapshot> => {
		pulseNetworkCalls += 1;
		if (shouldFail) throw new StudioStreamError("ECONNREFUSED /api/pulse");
		return currentPulse;
	};

	const invalidatedTab1: string[][] = [];
	const invalidatedTab2: string[][] = [];
	const invalidatedHiddenTab: string[][] = [];
	let refreshAllTab1 = 0;
	let hiddenTabIsHidden = true;

	// Mock mode monitor never polls /api/pulse
	const mocksMonitor = new PulseMonitor({
		getMode: () => "mocks",
		subscribeMode: () => () => {},
		ensureResolved: async () => {},
		fetchPulse,
		now: clock.now,
		setTimer: clock.setTimer,
		clearTimer: clock.clearTimer,
		bindBrowserVisibility: false,
	});
	mocksMonitor.start();
	await flushMicrotasks();
	assert.equal(mocksMonitor.status.connection, "mocks");
	assert.equal(pulseNetworkCalls, 0);
	mocksMonitor.dispose();

	// Tab 1 (visible, jitter = 0 -> 1500ms active / 3000ms idle)
	const tab1 = new PulseMonitor({
		getMode: () => "live",
		subscribeMode: () => () => {},
		ensureResolved: async () => {},
		fetchPulse,
		onInvalidate: (keys) => invalidatedTab1.push([...keys]),
		onRefreshAll: () => {
			refreshAllTab1 += 1;
		},
		now: clock.now,
		random: () => 0,
		setTimer: clock.setTimer,
		clearTimer: clock.clearTimer,
		hidden: () => false,
		createChannel: () => hub.connect(),
		bindBrowserVisibility: false,
	});

	// Tab 2 (visible, jitter = 0.8 -> 1700ms active / 3200ms idle)
	const tab2 = new PulseMonitor({
		getMode: () => "live",
		subscribeMode: () => () => {},
		ensureResolved: async () => {},
		fetchPulse,
		onInvalidate: (keys) => invalidatedTab2.push([...keys]),
		onRefreshAll: () => {},
		now: clock.now,
		random: () => 0.8,
		setTimer: clock.setTimer,
		clearTimer: clock.clearTimer,
		hidden: () => false,
		createChannel: () => hub.connect(),
		bindBrowserVisibility: false,
	});

	// Tab 3 (hidden background tab -> 0 network polls while hidden)
	const tab3Hidden = new PulseMonitor({
		getMode: () => "live",
		subscribeMode: () => () => {},
		ensureResolved: async () => {},
		fetchPulse,
		onInvalidate: (keys) => invalidatedHiddenTab.push([...keys]),
		onRefreshAll: () => {},
		now: clock.now,
		random: () => 0.4,
		setTimer: clock.setTimer,
		clearTimer: clock.clearTimer,
		hidden: () => hiddenTabIsHidden,
		createChannel: () => hub.connect(),
		bindBrowserVisibility: false,
	});

	tab1.start();
	await flushMicrotasks();
	// Tab 1 fetched baseline once; Tab 2 & Tab 3 have not started yet
	assert.equal(pulseNetworkCalls, 1);
	assert.equal(tab1.status.connection, "live");
	assert.equal(tab1.status.active?.runningRuns, 1);

	tab2.start();
	tab3Hidden.start();
	await flushMicrotasks();
	// Tab 2 did its initial baseline poll (call #2); Tab 3 did 0 polls because hidden
	assert.equal(pulseNetworkCalls, 2);

	// Now stamps.reports and stamps.runs update, and work finishes (idle)
	currentPulse = makePulse({
		dataVersion: 2,
		stamps: { runs: "r2", reports: "rep2" },
		active: { runningRuns: 0 },
	});

	// Advance 1_500ms: Tab 1's active timer (1500ms) fires BEFORE Tab 2's timer (1700ms),
	// broadcasts to Tab 2, invalidates both tabs, and pushes Tab 2's next timer out to 3200ms!
	await clock.advance(PULSE_ACTIVE_MS);
	assert.equal(pulseNetworkCalls, 3);
	assert.equal(invalidatedTab1.length, 1);
	assert.equal(invalidatedTab2.length, 1);
	assert.ok(invalidatedTab2[0]?.includes("matrix"));
	assert.equal(invalidatedHiddenTab.length, 0);

	// Advancing another 400ms (past Tab 2's original 1700ms deadline) makes ZERO extra network calls!
	await clock.advance(400);
	assert.equal(pulseNetworkCalls, 3);

	// Simulate API outage (e.g. tsx watch restarting)
	shouldFail = true;
	await clock.advance(PULSE_IDLE_MS);
	assert.equal(tab1.status.connection, "reconnecting");
	assert.match(tab1.status.error ?? "", /ECONNREFUSED/);

	// API comes back online -> next pulse transitions back to "live" and triggers refreshAll()!
	shouldFail = false;
	currentPulse = makePulse({
		dataVersion: 3,
		stamps: { runs: "r3", reports: "rep2", hitl: "h2" },
	});
	tab1.checkNow();
	await flushMicrotasks();
	assert.equal(tab1.status.connection, "live");
	assert.equal(tab1.status.error, null);
	assert.equal(refreshAllTab1, 1);

	// Hidden Tab 3 becomes visible -> immediate checkNow() establishes baseline
	hiddenTabIsHidden = false;
	tab3Hidden.checkNow();
	await flushMicrotasks();
	assert.equal(tab3Hidden.status.connection, "live");

	tab1.dispose();
	tab2.dispose();
	tab3Hidden.dispose();
	assert.equal(clock.timers.size, 0);
});

test("httpApi.getPulse caches ETag and returns previous snapshot on HTTP 304", async () => {
	resetPulseCacheForTests();
	const originalFetch = globalThis.fetch;
	const seenIfNoneMatch: (string | null)[] = [];
	const snap1 = makePulse({ dataVersion: 7, stamps: { runs: "etag-run-7" } });

	let callIndex = 0;
	globalThis.fetch = (async (_input, init) => {
		callIndex += 1;
		const hdrs = new Headers(init?.headers);
		seenIfNoneMatch.push(hdrs.get("If-None-Match"));
		if (callIndex === 1) {
			return new Response(JSON.stringify(snap1), {
				status: 200,
				headers: {
					"Content-Type": "application/json",
					ETag: 'W/"pulse-v7"',
				},
			});
		}
		return new Response(null, {
			status: 304,
			headers: { ETag: 'W/"pulse-v7"' },
		});
	}) as typeof fetch;

	try {
		const first = await httpApi.getPulse();
		assert.deepEqual(first, snap1);
		assert.equal(seenIfNoneMatch[0], null);

		const second = await httpApi.getPulse();
		assert.deepEqual(second, snap1);
		assert.equal(seenIfNoneMatch[1], 'W/"pulse-v7"');
	} finally {
		globalThis.fetch = originalFetch;
		resetPulseCacheForTests();
	}
});

test("PulseMonitor and LivePoller abort/supersede stalled pre-sleep inFlight requests on post-wake checkNow/refresh", async () => {
	const clock = new FakeScheduler();
	const signals: (AbortSignal | undefined)[] = [];
	let callCount = 0;

	const monitor = new PulseMonitor({
		getMode: () => "live",
		subscribeMode: () => () => {},
		ensureResolved: async () => {},
		fetchPulse: (signal) => {
			callCount += 1;
			signals.push(signal);
			if (callCount === 1) {
				// Simulate a socket hung indefinitely across OS sleep
				return new Promise<ApiPulseSnapshot>(() => {});
			}
			return Promise.resolve(
				makePulse({ dataVersion: 9, active: { runningPipelines: 1 } }),
			);
		},
		now: clock.now,
		setTimer: clock.setTimer,
		clearTimer: clock.clearTimer,
		hidden: () => false,
		bindBrowserVisibility: false,
	});

	monitor.start();
	await flushMicrotasks();
	assert.equal(callCount, 1);
	assert.equal(monitor.status.connection, "connecting");
	assert.equal(signals[0]?.aborted, false);

	// Simulate laptop waking after 60s sleep (`clock.nowMs` jumps past PULSE_STALE_INFLIGHT_MS)
	clock.nowMs += PULSE_STALE_INFLIGHT_MS + 60_000;
	monitor.checkNow();
	await flushMicrotasks();

	assert.equal(signals[0]?.aborted, true);
	assert.equal(callCount, 2);
	assert.equal(monitor.status.connection, "live");
	assert.equal(monitor.status.active?.runningPipelines, 1);
	monitor.dispose();

	// Same post-sleep wake behavior on LivePoller explicit refresh
	let pollerCalls = 0;
	const poller = new LivePoller({
		load: () => {
			pollerCalls += 1;
			if (pollerCalls === 1) {
				return new Promise<{ ok: boolean }>(() => {});
			}
			return Promise.resolve({ ok: true });
		},
		isLive: () => false,
		onChange: () => {},
		now: clock.now,
		setTimer: clock.setTimer,
		clearTimer: clock.clearTimer,
	});
	poller.start();
	await flushMicrotasks();
	assert.equal(pollerCalls, 1);
	assert.equal(poller.snapshot.loading, true);

	clock.nowMs += STALE_INFLIGHT_REFRESH_MS + 30_000;
	poller.refresh(true);
	await flushMicrotasks();
	assert.equal(pollerCalls, 2);
	assert.deepEqual(poller.snapshot.data, { ok: true });
	assert.equal(poller.snapshot.loading, false);
	poller.dispose();
});
