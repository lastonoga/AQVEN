/**
 * Parallel-reps pool (owner @101, data-reconciliation §9.4).
 *
 * §6 fail-before/pass-after: every timing test drives DEFERRED executors and
 * asserts the fault (sequential execution under K>1, growth after 429, stale
 * credit, overlapping run(), lost rep order), not the happy path. Mutants
 * verified on a scratch copy of the ORIGINAL snapshot:
 *  - "K ignored → sequential"      → the K=3 in-flight test goes RED;
 *  - "429 grows concurrency"       → the halving test goes RED;
 *  - "credit preserved after 429"  → the reset test goes RED.
 * No LLM, no real runs: deterministic probes over :memory: journals only.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createPlatformDb } from "@aqven/db";
import type { Client } from "@libsql/client";
import type { ApiContext } from "./api/context";
import type { RunRecord } from "./api/journal";
import { parseMatrixConfig } from "./api/launch";
import { stabilityReportOf } from "./api/matrix";
import { ApiError } from "./api/routes";
import { recomputeStabilityReport, resolveParallelReps } from "./lifecycle";
import { parseArgs } from "./parse-args";
import type { ProbeDefinition } from "./runtime";
import {
	AdaptiveRepPool,
	isRateLimitError,
	parseParallelReps,
} from "./stability-pool";
import { buildPlatformInvocation } from "./ui-actions";

interface Deferred<T> {
	promise: Promise<T>;
	resolve: (value: T) => void;
	reject: (error: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** Explicit readiness with a bounded wait: a sequential mutant FAILS fast
 *  instead of hanging the suite (negative control, not a random sleep). */
async function within<T>(
	promise: Promise<T>,
	ms: number,
	why: string,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(`timeout: ${why}`)), ms);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/* ---------- flag validation ---------- */

test("parseParallelReps: default 1, integer 1..10, everything else throws", () => {
	assert.equal(parseParallelReps(undefined), 1);
	for (let k = 1; k <= 10; k += 1) {
		assert.equal(parseParallelReps(String(k)), k);
	}
	for (const bad of ["0", "11", "-2", "2.5", "abc", "true", ""]) {
		assert.throws(() => parseParallelReps(bad), /1\.\.10/, `value ${bad}`);
	}
});

/* ---------- pool timing (deferred executors, real in-flight counts) ---------- */

test("K=3 keeps THREE reps in flight (mutant: K ignored → sequential goes red)", async () => {
	const gates = new Map<number, Deferred<void>>();
	const wave1Ready = deferred();
	const wave2Ready = deferred();
	const starts: number[] = [];
	let inFlight = 0;
	let maxInFlight = 0;
	const pool = new AdaptiveRepPool<number>({
		maxLimit: 3,
		executeRep: async (rep) => {
			starts.push(rep);
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			if (starts.length === 3) wave1Ready.resolve();
			if (starts.length === 6) wave2Ready.resolve();
			const gate = deferred();
			gates.set(rep, gate);
			await gate.promise;
			inFlight -= 1;
			return { status: "passed" };
		},
	});
	const running = pool.run([1, 2, 3, 4, 5, 6]);
	await within(
		wave1Ready.promise,
		2000,
		"wave 1 never reached 3 in-flight reps",
	);
	assert.equal(inFlight, 3, "exactly K reps run at once");
	assert.equal(maxInFlight, 3, "the pool never exceeds K");
	for (const rep of [1, 2, 3]) gates.get(rep)?.resolve();
	await within(wave2Ready.promise, 2000, "wave 2 never started");
	assert.equal(inFlight, 3);
	for (const rep of [4, 5, 6]) gates.get(rep)?.resolve();
	const results = await running;
	assert.deepEqual(
		results.map((r) => r.task),
		[1, 2, 3, 4, 5, 6],
	);
	assert.equal(maxInFlight, 3);
	assert.deepEqual(starts, [1, 2, 3, 4, 5, 6], "waves start in task order");
});

test("K=1 is strictly sequential — the legacy stabilize execution order", async () => {
	const gates = new Map<number, Deferred<void>>();
	const started = new Map<number, Deferred<void>>();
	let inFlight = 0;
	let maxInFlight = 0;
	const pool = new AdaptiveRepPool<number>({
		maxLimit: 1,
		executeRep: async (rep) => {
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			const gate = deferred();
			gates.set(rep, gate);
			started.get(rep)?.resolve();
			await gate.promise;
			inFlight -= 1;
			return { status: "passed" };
		},
	});
	for (const rep of [1, 2, 3]) started.set(rep, deferred());
	const running = pool.run([1, 2, 3]);
	for (const rep of [1, 2, 3]) {
		const ready = started.get(rep);
		assert.ok(ready, `rep ${rep} readiness missing`);
		await within(ready.promise, 2000, `rep ${rep} never started`);
		assert.equal(inFlight, 1, "K=1 never overlaps reps");
		gates.get(rep)?.resolve();
	}
	const results = await running;
	assert.deepEqual(
		results.map((r) => r.task),
		[1, 2, 3],
	);
	assert.equal(maxInFlight, 1);
});

test("429 HALVES the limit (floor 1); wave sizes follow the verified policy", async () => {
	// increaseEvery 100 → no growth inside this test; only halving moves.
	const outcomes = new Map<
		number,
		{ status: "passed" | "error"; error?: unknown }
	>([
		[1, { status: "error", error: { statusCode: 429 } }],
		[2, { status: "passed" }],
		[3, { status: "passed" }],
		[4, { status: "passed" }],
		[5, { status: "passed" }],
		[6, { status: "passed" }],
		[7, { status: "error", error: "provider: too many requests" }],
		[8, { status: "passed" }],
		[9, { status: "passed" }],
		[10, { status: "passed" }],
	]);
	const waveSizes: number[] = [];
	let inFlight = 0;
	let waveTarget = 4;
	let waveReady = deferred();
	const gates = new Map<number, Deferred<void>>();
	const pool = new AdaptiveRepPool<number>({
		maxLimit: 4,
		increaseEvery: 100,
		executeRep: async (rep) => {
			inFlight += 1;
			if (inFlight === waveTarget) waveReady.resolve();
			const gate = deferred();
			gates.set(rep, gate);
			await gate.promise;
			inFlight -= 1;
			return outcomes.get(rep) ?? { status: "passed" };
		},
	});
	const running = pool.run(Array.from({ length: 10 }, (_, i) => i + 1));
	// Expected waves: 4 (one 429 → 2), 2, 2 (one 429 → 1), 1, 1.
	for (const expected of [4, 2, 2, 1, 1]) {
		waveTarget = expected;
		await within(waveReady.promise, 2000, `wave of ${expected} never filled`);
		waveSizes.push(inFlight);
		assert.equal(inFlight, expected);
		const current = [...gates.keys()];
		for (const rep of current) gates.get(rep)?.resolve();
		gates.clear();
		waveReady = deferred();
	}
	await running;
	assert.deepEqual(waveSizes, [4, 2, 2, 1, 1]);
	assert.equal(pool.currentLimit, 1, "two rate-limited waves halve 4 → 2 → 1");
});

test("recovered 429 still throttles the pool instead of counting as a clean success", async () => {
	const pool = new AdaptiveRepPool<number>({
		maxLimit: 2,
		initialLimit: 2,
		executeRep: async () => ({
			status: "passed",
			rateLimitedRetries: 1,
		}),
	});
	const results = await pool.run([1, 2, 3, 4]);
	assert.equal(results.length, 4);
	assert.equal(pool.currentLimit, 1);
});

test("429 RESETS success credit: growth needs a full group again (mutant: preserved credit goes red)", async () => {
	const outcomes = new Map<
		number,
		{ status: "passed" | "error"; error?: unknown }
	>([
		[1, { status: "passed" }], // credit 1 (increaseEvery 2)
		[2, { status: "error", error: { class: "rate_limited" } }], // halve 2→1, credit 0
		[3, { status: "passed" }], // credit 1 — NO growth (reset proved)
		[4, { status: "passed" }], // credit 2 → limit 2
		[5, { status: "passed" }],
	]);
	const waveSizes: number[] = [];
	let inFlight = 0;
	let waveTarget = 2;
	let waveReady = deferred();
	const gates = new Map<number, Deferred<void>>();
	const pool = new AdaptiveRepPool<number>({
		maxLimit: 4,
		initialLimit: 2,
		increaseEvery: 2,
		executeRep: async (rep) => {
			inFlight += 1;
			if (inFlight === waveTarget) waveReady.resolve();
			const gate = deferred();
			gates.set(rep, gate);
			await gate.promise;
			inFlight -= 1;
			return outcomes.get(rep) ?? { status: "passed" };
		},
	});
	const running = pool.run([1, 2, 3, 4, 5]);
	// Waves: 2 (429 → limit 1, credit 0), 1, 1 (credit 2 → limit 2), 2→1 left.
	for (const expected of [2, 1, 1, 1]) {
		waveTarget = expected;
		await within(waveReady.promise, 2000, `wave of ${expected} never filled`);
		waveSizes.push(inFlight);
		const current = [...gates.keys()];
		for (const rep of current) gates.get(rep)?.resolve();
		gates.clear();
		waveReady = deferred();
	}
	await running;
	assert.deepEqual(waveSizes, [2, 1, 1, 1]);
	assert.equal(
		pool.currentLimit,
		2,
		"regrowth only after a FULL success group",
	);
});

test("growth: +1 per increaseEvery successes, MULTIPLE increases per wave, leftover credit kept", async () => {
	// Verified-policy shape (pitfall waves [16,17,2]): every complete group
	// applies, leftover credit survives between rate limits.
	const waveSizes: number[] = [];
	let inFlight = 0;
	let waveTarget = 1;
	let waveReady = deferred();
	const gates = new Map<number, Deferred<void>>();
	const pool = new AdaptiveRepPool<number>({
		maxLimit: 4,
		initialLimit: 1,
		increaseEvery: 2,
		executeRep: async (rep) => {
			inFlight += 1;
			if (inFlight === waveTarget) waveReady.resolve();
			const gate = deferred();
			gates.set(rep, gate);
			await gate.promise;
			inFlight -= 1;
			return { status: "passed" };
		},
	});
	const running = pool.run(Array.from({ length: 12 }, (_, i) => i + 1));
	// credit: 1 | 2→limit2 | 2→limit3 | 3→limit4 credit1 | 1+4=5→+2 capped4 credit1 | 1+1=2→+1 capped4
	for (const expected of [1, 1, 2, 3, 4, 1]) {
		waveTarget = expected;
		await within(waveReady.promise, 2000, `wave of ${expected} never filled`);
		waveSizes.push(inFlight);
		const current = [...gates.keys()];
		for (const rep of current) gates.get(rep)?.resolve();
		gates.clear();
		waveReady = deferred();
	}
	await running;
	assert.deepEqual(waveSizes, [1, 1, 2, 3, 4, 1]);
	assert.equal(pool.currentLimit, 4, "never above maxLimit");
});

test("reentrancy guard: overlapping run() rejects; the guard releases in finally", async () => {
	const gate = deferred();
	const pool = new AdaptiveRepPool<number>({
		maxLimit: 2,
		executeRep: async () => {
			await gate.promise;
			return { status: "passed" };
		},
	});
	const first = pool.run([1]);
	await assert.rejects(pool.run([2]), /already in progress/);
	gate.resolve();
	await first;
	// Guard released: a later run() works again.
	const second = await pool.run([3]);
	assert.deepEqual(
		second.map((r) => r.task),
		[3],
	);
});

test("abort stops NEW waves; settled results keep task order", async () => {
	const controller = new AbortController();
	const gates = new Map<number, Deferred<void>>();
	const started: number[] = [];
	const waveReady = deferred();
	const pool = new AdaptiveRepPool<number>({
		maxLimit: 2,
		executeRep: async (rep) => {
			started.push(rep);
			if (started.length === 2) waveReady.resolve();
			const gate = deferred();
			gates.set(rep, gate);
			await gate.promise;
			return { status: "passed" };
		},
	});
	const running = pool.run([1, 2, 3, 4], { signal: controller.signal });
	await within(waveReady.promise, 2000, "wave 1 never filled");
	controller.abort();
	gates.get(1)?.resolve();
	gates.get(2)?.resolve();
	const results = await running;
	assert.deepEqual(
		results.map((r) => r.task),
		[1, 2],
		"no wave after abort",
	);
	assert.deepEqual(started, [1, 2]);
});

test("out-of-order completion keeps TASK order in the results", async () => {
	const gates = new Map<number, Deferred<void>>();
	const ready = deferred();
	let started = 0;
	const pool = new AdaptiveRepPool<number, string>({
		maxLimit: 3,
		executeRep: async (rep) => {
			started += 1;
			if (started === 3) ready.resolve();
			const gate = deferred();
			gates.set(rep, gate);
			await gate.promise;
			return { status: "passed", result: `run-${rep}` };
		},
	});
	const running = pool.run([1, 2, 3]);
	await within(ready.promise, 2000, "wave never filled");
	// Release in REVERSE completion order.
	gates.get(3)?.resolve();
	gates.get(1)?.resolve();
	gates.get(2)?.resolve();
	const results = await running;
	assert.deepEqual(
		results.map((r) => r.task),
		[1, 2, 3],
	);
	assert.deepEqual(
		results.map((r) => r.result),
		["run-1", "run-2", "run-3"],
	);
});

test("executor throws become rep errors; rate-limit detection reads platform shapes", () => {
	assert.equal(isRateLimitError("HTTP 429"), true);
	assert.equal(isRateLimitError({ statusCode: 429 }), true);
	assert.equal(isRateLimitError({ status: "429" }), true);
	assert.equal(isRateLimitError({ class: "rate_limited" }), true);
	assert.equal(
		isRateLimitError({ message: "[rate_limited] provider quota exceeded" }),
		true,
	);
	assert.equal(isRateLimitError("Too Many Requests"), true);
	assert.equal(
		isRateLimitError({ cause: { message: "rate limit exceeded" } }),
		true,
	);
	assert.equal(
		isRateLimitError({ message: "schema validation failed" }),
		false,
	);
	assert.equal(isRateLimitError(undefined), false);
	assert.equal(isRateLimitError({ class: "upstream_error" }), false);
});

test("pool surfaces executor throws as error results without killing the wave", async () => {
	const pool = new AdaptiveRepPool<number>({
		maxLimit: 2,
		executeRep: async (rep) => {
			if (rep === 1) throw new Error("smoke gate");
			return { status: "passed" };
		},
	});
	const results = await pool.run([1, 2]);
	assert.equal(results[0]?.status, "error");
	assert.match(String(results[0]?.error), /smoke gate/);
	assert.equal(results[1]?.status, "passed");
});

/* ---------- invocation wiring: K=1 byte-identical, K>1 parseable ---------- */

test("stabilize invocation: K=1/absent is byte-identical; K=3 adds --parallel-reps", () => {
	const base = buildPlatformInvocation({
		cwd: "/project",
		launchId: "launch-pr",
		action: { type: "stabilize", probeId: "p", dataset: "d.json", n: 10 },
	});
	assert.deepEqual(base.args.slice(-8), [
		"stabilize",
		"p",
		"--dataset",
		"d.json",
		"-n",
		"10",
		"--ui-launch",
		"launch-pr",
	]);
	const sequential = buildPlatformInvocation({
		cwd: "/project",
		launchId: "launch-pr",
		action: {
			type: "stabilize",
			probeId: "p",
			dataset: "d.json",
			n: 10,
			options: { parallelReps: 1 },
		},
	});
	assert.deepEqual(sequential.args, base.args, "K=1 argv is byte-identical");
	const parallel = buildPlatformInvocation({
		cwd: "/project",
		launchId: "launch-pr",
		action: {
			type: "stabilize",
			probeId: "p",
			dataset: "d.json",
			n: 10,
			options: { parallelReps: 3 },
		},
	});
	assert.deepEqual(parallel.args.slice(-10), [
		"stabilize",
		"p",
		"--dataset",
		"d.json",
		"-n",
		"10",
		"--parallel-reps",
		"3",
		"--ui-launch",
		"launch-pr",
	]);
	const cliIndex = parallel.args.findIndex((arg) =>
		arg.endsWith("packages/runtime/src/cli.ts"),
	);
	const parsed = parseArgs(parallel.args.slice(cliIndex + 1));
	assert.equal(parsed.flags.get("--parallel-reps"), "3");
	assert.equal(parseParallelReps(parsed.flags.get("--parallel-reps")), 3);
});

test("parseMatrixConfig: parallelReps default 1, integer 1..10, else 400", () => {
	assert.equal(
		parseMatrixConfig({ dataset: "d.json", repeats: 10 }).parallelReps,
		1,
	);
	assert.equal(
		parseMatrixConfig({ dataset: "d.json", repeats: 10, parallelReps: 3 })
			.parallelReps,
		3,
	);
	for (const bad of [0, 11, -1, 2.5, "abc"]) {
		assert.throws(
			() =>
				parseMatrixConfig({
					dataset: "d.json",
					repeats: 10,
					parallelReps: bad,
				}),
			(err: unknown) =>
				err instanceof ApiError &&
				err.status === 400 &&
				/parallelReps/.test(err.message),
			`value ${String(bad)}`,
		);
	}
});

/* ---------- derive: rep identity + parallelReps metadata (out-of-order) ---------- */

const PR_PROBE: ProbeDefinition = {
	id: "probe.pr",
	version: 1,
	sourceHash: "pr-source-v1",
	stability: {
		items: (result) =>
			(result as { names: string[] }).names.map((name) => ({ name })),
		identity: "name",
	},
} as ProbeDefinition;

async function seedMatrix(client: Client): Promise<void> {
	await client.execute(
		"INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('hash-pr', 'probe', 'probe.pr', '1', '{}')",
	);
	// reps START in rep order but COMPLETE out of order (rep 3 first) — the
	// pool's real out-of-order case. variant.rep is the identity.
	const reps = [
		{
			runId: "pr-r1",
			rep: 1,
			started: "2026-11-25T10:00:00.000Z",
			finished: "2026-11-25T10:00:30.000Z",
			names: ["alpha", "beta"],
			step: "success",
		},
		{
			runId: "pr-r2",
			rep: 2,
			started: "2026-11-25T10:00:00.100Z",
			finished: "2026-11-25T10:00:20.000Z",
			names: ["alpha"],
			step: "error",
		},
		{
			runId: "pr-r3",
			rep: 3,
			started: "2026-11-25T10:00:00.200Z",
			finished: "2026-11-25T10:00:10.000Z",
			names: ["alpha", "beta"],
			step: "success",
		},
	];
	for (const r of reps) {
		await client.execute({
			sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
			      model_requested, resolved_policy_json, matrix_id, variant_json, started_at, finished_at)
			      VALUES (?, 'hash-pr', 'probe.pr', 'full', 'done', 'd.json', 'ih', 'model-v1', '{}', 'matrix-pr', ?, ?, ?)`,
			args: [r.runId, JSON.stringify({ rep: r.rep }), r.started, r.finished],
		});
		await client.execute({
			sql: "INSERT INTO artifacts (run_id, name, json) VALUES (?, 'result', ?)",
			args: [r.runId, JSON.stringify({ names: r.names })],
		});
		await client.execute({
			sql: `INSERT INTO steps (step_row_id, run_id, step_id, step_type, status, started_at)
			      VALUES (?, ?, 'extract', 'workflow', ?, ?)`,
			args: [`${r.runId}-s1`, r.runId, r.step, r.started],
		});
	}
}

function runRecord(
	rep: number,
	runId: string,
	started: string,
	finished: string,
): RunRecord {
	return {
		id: runId,
		probeId: "probe.pr",
		probeHash: "hash-pr",
		kind: "full",
		status: "done",
		datasetRef: "d.json",
		matrixId: "matrix-pr",
		variant: { rep },
		modelRequested: "model-v1",
		startedAt: started,
		finishedAt: finished,
		error: null,
		attempts: { ok: 1, total: 1 },
		costUsd: 0.01,
		tokensIn: 0,
		tokensOut: 0,
		metrics: [],
		checks: [],
		headline: { label: "items", value: 2, source: "metric" },
		coverage: null,
		golden: null,
		goldenComputedAt: null,
	};
}

test("derive persists parallelReps from the launch event; K=1/absent stays byte-identical", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		await seedMatrix(client);
		const probes = new Map([["probe.pr", { definition: PR_PROBE }]] as const);
		const ctx = { client, probes, config: undefined };
		// No launch event yet → honest sequential default, payload unchanged.
		assert.equal(await resolveParallelReps(client, "matrix-pr"), 1);
		const before = await recomputeStabilityReport("matrix-pr", ctx);
		assert.equal(before.payload.parallelReps, undefined);
		assert.equal(before.payload.repeatsPlanned, 3); // runs.length fallback
		// CLI pool launch event (first settled rep carries it).
		await client.execute({
			sql: `INSERT INTO run_events (run_id, type, payload_json)
			      VALUES ('pr-r3', 'stability_launch', ?)`,
			args: [
				JSON.stringify({
					matrixId: "matrix-pr",
					n: 3,
					probeId: "probe.pr",
					dataset: "d.json",
					parallelReps: 3,
				}),
			],
		});
		assert.equal(await resolveParallelReps(client, "matrix-pr"), 3);
		const after = await recomputeStabilityReport("matrix-pr", ctx);
		assert.equal(after.payload.parallelReps, 3);
		assert.equal(after.payload.repeatsPlanned, 3);
		// The load profile is METADATA: it never changes the report numbers
		// or the fingerprint (same runs, same results).
		assert.equal(after.fingerprint, before.fingerprint);
		assert.deepEqual(after.payload.report, before.payload.report);
	} finally {
		client.close();
	}
});

test("rep identity survives out-of-order completion: rows/stepStatuses align BY REP", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		await seedMatrix(client);
		await client.execute({
			sql: `INSERT INTO run_events (run_id, type, payload_json)
			      VALUES ('pr-r1', 'stability_launch', ?)`,
			args: [
				JSON.stringify({
					matrixId: "matrix-pr",
					n: 3,
					probeId: "probe.pr",
					dataset: "d.json",
					parallelReps: 3,
				}),
			],
		});
		const probes = new Map([["probe.pr", { definition: PR_PROBE }]] as const);
		await recomputeStabilityReport("matrix-pr", {
			client,
			probes,
			config: undefined,
		});
		const apiCtx: ApiContext = {
			client,
			probes: new Map([
				["probe.pr", { definition: PR_PROBE, dir: "pr" }],
			] as const),
			probeErrors: [],
			config: undefined,
			probeDir: "/nonexistent-probe-dir",
			dbUrl: ":memory:",
		};
		// Index arrives in COMPLETION order (rep 3 finished first).
		const index = [
			runRecord(
				3,
				"pr-r3",
				"2026-11-25T10:00:00.200Z",
				"2026-11-25T10:00:10.000Z",
			),
			runRecord(
				2,
				"pr-r2",
				"2026-11-25T10:00:00.100Z",
				"2026-11-25T10:00:20.000Z",
			),
			runRecord(
				1,
				"pr-r1",
				"2026-11-25T10:00:00.000Z",
				"2026-11-25T10:00:30.000Z",
			),
		];
		const dto = await stabilityReportOf(apiCtx, "matrix-pr", index);
		assert.ok(dto);
		assert.deepEqual(
			dto.runs.map((r) => r.rep),
			[1, 2, 3],
		);
		assert.deepEqual(
			dto.runs.map((r) => r.runId),
			["pr-r1", "pr-r2", "pr-r3"],
		);
		// stepStatuses states are looked up BY REP: rep 2's step errored.
		assert.deepEqual(dto.stepStatuses, [
			{ stepId: "extract", states: ["present", "error", "present"] },
		]);
	} finally {
		client.close();
	}
});

test("payload run order is REP order even when started_at interleaves (pool start race)", async () => {
	const client = await createPlatformDb(":memory:");
	try {
		await seedMatrix(client);
		// Simulate the pool start race: rep 3's startRun landed FIRST.
		await client.execute(
			"UPDATE runs SET started_at = '2026-11-25T09:59:59.000Z' WHERE run_id = 'pr-r3'",
		);
		const probes = new Map([["probe.pr", { definition: PR_PROBE }]] as const);
		const stored = await recomputeStabilityReport("matrix-pr", {
			client,
			probes,
			config: undefined,
		});
		// itemAnalysis cells follow the canonical REP order (fieldsData rep =
		// index + 1 in the mapper), not the interleaved started_at order.
		const cells = stored.payload.itemAnalysis[0]?.cells ?? [];
		assert.deepEqual(
			cells.map((c) => c.runId),
			["pr-r1", "pr-r2", "pr-r3"],
		);
	} finally {
		client.close();
	}
});
