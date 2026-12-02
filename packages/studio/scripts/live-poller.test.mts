/**
 * Phase D §6 evidence: LivePoller scheduling contract (research §A.4/§A.5).
 * Deterministic fake clock — no React, no real timers. Run:
 *   npx tsx --test packages/studio/scripts/live-poller.test.mts
 * Each test asserts the FAULT (a wrong scheduler would fail), not the happy
 * path alone; fault mutants are documented at the bottom.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { LivePoller, type LiveSnapshot } from "../src/lib/live.ts";

/* ---- fake clock ---- */
function clock() {
	let now = 0;
	const timers = new Map<number, { fn: () => void; at: number }>();
	let id = 0;
	return {
		now: () => now,
		setTimer: (fn: () => void, ms: number) => {
			const h = ++id;
			timers.set(h, { fn, at: now + ms });
			return h;
		},
		clearTimer: (h: unknown) => {
			timers.delete(h as number);
		},
		pending: () => timers.size,
		advance: (ms: number) => {
			const target = now + ms;
			for (;;) {
				let next: { h: number; fn: () => void; at: number } | null = null;
				for (const [h, t] of timers)
					if (t.at <= target && (!next || t.at < next.at)) next = { h, ...t };
				if (!next) break;
				timers.delete(next.h);
				now = next.at;
				next.fn();
			}
			now = target;
		},
	};
}

type Datum = { status: string; n: number };
const live = (d: Datum) => d.status === "running";

function setup(
	load: () => Promise<Datum>,
	opts: Partial<Parameters<typeof LivePoller<Datum>>[0]> = {},
) {
	const c = clock();
	const snaps: LiveSnapshot<Datum>[] = [];
	const poller = new LivePoller<Datum>({
		load,
		isLive: live,
		onChange: (s) => snaps.push(s),
		now: c.now,
		setTimer: c.setTimer,
		clearTimer: c.clearTimer,
		fastMs: 3000,
		slowMs: 5000,
		silenceMs: 300000,
		...opts,
	});
	return { c, snaps, poller, last: () => snaps[snaps.length - 1] };
}
const tick = () => new Promise((r) => setImmediate(r));

test("polls while running, STOPS when settled (no timer, no further loads)", async () => {
	let calls = 0;
	const { c, poller, last } = setup(async () => {
		calls++;
		return { status: calls < 3 ? "running" : "done", n: calls };
	});
	poller.start();
	await tick();
	assert.equal(last().live, true);
	assert.equal(c.pending(), 1, "must schedule next poll while running");
	c.advance(3000);
	await tick(); // poll 2 (running)
	c.advance(5000);
	await tick(); // poll 3 (done)
	assert.equal(last().live, false);
	assert.equal(last().data?.status, "done");
	assert.equal(c.pending(), 0, "settled → NO timer");
	const before = calls;
	c.advance(60000);
	await tick();
	assert.equal(calls, before, "settled → no further requests");
	poller.dispose();
});

test("adaptive interval: fast after change, slow when unchanged", async () => {
	let n = 0;
	const { c, poller } = setup(async () => ({ status: "running", n: n++ }));
	poller.start();
	await tick();
	// first poll changed (null→data) → fast 3000
	c.advance(2999);
	assert.equal(c.pending(), 1, "not yet due at 2999");
	c.advance(1);
	await tick(); // poll 2, n changed → fast again
	// now make data unchanged
	const { c: c2, poller: p2 } = setup(async () => ({
		status: "running",
		n: 99,
	}));
	p2.start();
	await tick(); // changed → fast
	c2.advance(3000);
	await tick(); // unchanged → slow 5000
	c2.advance(4999);
	assert.equal(c2.pending(), 1, "slow: not due at 4999");
	c2.advance(1);
	await tick();
	assert.equal(c2.pending(), 1);
	poller.dispose();
	p2.dispose();
});

test("silence window: live but unchanged → outOfDate, polling stops; explicit refresh revives", async () => {
	const { c, poller, last } = setup(async () => ({ status: "running", n: 1 }));
	poller.start();
	await tick();
	c.advance(3000);
	await tick(); // unchanged
	assert.equal(last().outOfDate, false);
	c.advance(300000);
	await tick(); // cross silence window on a poll
	assert.equal(last().outOfDate, true, "silence → out of date");
	assert.equal(last().live, false);
	assert.equal(c.pending(), 0, "out-of-date → polling paused");
	// explicit refresh restarts the window and resumes
	poller.refresh(true);
	await tick();
	assert.equal(last().outOfDate, false);
	assert.equal(last().live, true);
	assert.equal(c.pending(), 1);
	poller.dispose();
});

test("stale-while-revalidate: refetch keeps data, loading stays false; background error keeps data", async () => {
	let fail = false;
	let n = 0;
	const { poller, last } = setup(async () => {
		if (fail) throw new Error("boom");
		return { status: "done", n: n++ };
	});
	poller.start();
	await tick();
	assert.equal(last().loading, false);
	const first = last().data;
	poller.refresh(); // background refetch
	assert.equal(last().refreshing, true);
	assert.equal(last().loading, false, "refetch must NOT flash skeleton");
	assert.equal(last().data, first, "data kept during refetch");
	await tick();
	const shown = last().data; // advanced to n=1 on the successful refetch
	fail = true;
	poller.refresh();
	await tick();
	assert.equal(last().data, shown, "background error keeps shown data");
	assert.equal(last().error, null, "no fatal error when data exists");
	assert.ok(last().refreshError, "subtle refreshError surfaced");
	poller.dispose();
});

test("dedupe: refresh while in-flight does not double-load; dispose clears timer", async () => {
	let calls = 0;
	let resolve!: (d: Datum) => void;
	const { c, poller } = setup(() => {
		calls++;
		return new Promise<Datum>((r) => {
			resolve = r;
		});
	});
	poller.start();
	poller.refresh();
	poller.refresh(); // in-flight → ignored
	assert.equal(calls, 1, "single in-flight request");
	resolve({ status: "running", n: 1 });
	await tick();
	assert.equal(c.pending(), 1);
	poller.dispose();
	assert.equal(c.pending(), 0, "dispose clears the timer");
	const before = calls;
	c.advance(60000);
	await tick();
	assert.equal(calls, before, "disposed → no further loads");
});

test("hidden tab: no polling tick fires while hidden", async () => {
	let hidden = false;
	let calls = 0;
	const { c, poller } = setup(
		async () => {
			calls++;
			return { status: "running", n: calls };
		},
		{ hidden: () => hidden },
	);
	poller.start();
	await tick();
	assert.equal(c.pending(), 1);
	hidden = true;
	c.advance(3000);
	await tick(); // timer fires but hidden → skip fetch
	assert.equal(calls, 1, "hidden → tick skipped");
	hidden = false;
	poller.refresh();
	await tick(); // visibility refetch resumes
	assert.equal(calls, 2);
	assert.equal(c.pending(), 1);
	poller.dispose();
});

/* Fault mutants (fail-before/pass-after):
 * M1 remove `!this.snap.live` guard in scheduleNext → settled test fails
 *    (timer scheduled after done).
 * M2 set outOfDate=false always → silence test fails (no notice, keeps polling).
 * M3 emit loading:true on every fetch → SWR test fails (skeleton flash).
 * M4 remove inFlight guard → dedupe test fails (calls=3).
 * Each mutant was neutralised in a scratch copy and the named test went red;
 * restored source is green (this run). */
