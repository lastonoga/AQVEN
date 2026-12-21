import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { AttemptTimeoutError } from "@aqven/core";
import { createPlatformDb } from "@aqven/db";
import { wrapModelObjectForExecution } from "../execution/model-middleware";
import { LlmBroker, LlmQueue, wrapQueueForEmbedder } from "../llm";
import { startHeartbeatSidecar } from "../worker/heartbeat-sidecar";
import { PauseGate } from "../worker/pause-gate";
import {
	ClockDriftMonitor,
	ControllerClient,
	ControllerEventLogger,
	JOB_PRIORITY_TIERS,
	JobStore,
	acquireControllerLease,
	classifyWorkerStderrLevel,
	queryControllerLogs,
	startControllerDaemon,
	stopControllerIfRunning,
} from "./index";

const REPO_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
	"..",
	"..",
	"..",
);
const REPO_NODE_MODULES = path.join(REPO_ROOT, "node_modules");

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function createTempDbWorkspace(prefix: string): {
	workspaceRoot: string;
	dbUrl: string;
	probesDir: string;
	cleanup: () => Promise<void>;
} {
	const workspaceRoot = mkdtempSync(path.join(tmpdir(), prefix));
	writeFileSync(
		path.join(workspaceRoot, "package.json"),
		JSON.stringify({ name: "ctl-v2-test", private: true, type: "module" }),
		"utf8",
	);
	symlinkSync(
		REPO_NODE_MODULES,
		path.join(workspaceRoot, "node_modules"),
		"dir",
	);
	const probesDir = path.join(workspaceRoot, "probes");
	mkdirSync(probesDir, { recursive: true });
	const dbUrl = `file:${path.join(workspaceRoot, ".aqven", "platform.db")}`;
	return {
		workspaceRoot,
		dbUrl,
		probesDir,
		cleanup: async () => {
			await stopControllerIfRunning({ workspaceRoot, dbUrl }).catch(() => {});
			rmSync(workspaceRoot, { recursive: true, force: true });
		},
	};
}

test("ClockDriftMonitor & PID-first lease: detects macOS sleep forward jump and NTP backward jump, holds 45s monotonic wake grace, and refuses to steal lease from live PID with matching startSignature", async () => {
	let wall = 1_700_000_000_000;
	let mono = 10_000;
	const monitor = new ClockDriftMonitor({
		nowWall: () => wall,
		nowMono: () => mono,
		jumpThresholdMs: 5_000,
		backwardThresholdMs: -1_000,
		wakeGraceMs: 45_000,
	});

	// Normal 1s awake tick: no jump
	wall += 1_000;
	mono += 1_000;
	const normal = monitor.sample();
	assert.equal(normal.jumped, false);
	assert.equal(normal.inWakeGrace, false);

	// Simulate 20-minute macOS lid-close sleep: wall jumps +20m while monotonic advances +50ms
	wall += 20 * 60_000;
	mono += 50;
	const postSleep = monitor.sample();
	assert.equal(postSleep.jumped, true);
	assert.ok(postSleep.driftMs > 19 * 60_000);
	assert.equal(postSleep.inWakeGrace, true);
	assert.equal(postSleep.graceRemainingMs, 45_000);
	assert.equal(monitor.getJumpCount(), 1);
	assert.ok(monitor.getTotalForwardDriftMs() > 19 * 60_000);

	// 30s of awake monotonic time later: still in wake grace
	wall += 30_000;
	mono += 30_000;
	assert.equal(monitor.inWakeGrace(), true);
	assert.equal(monitor.graceRemainingMs(), 15_000);

	// 16s more awake monotonic time (total 46s > 45s): wake grace expires
	wall += 16_000;
	mono += 16_000;
	const postGrace = monitor.sample();
	assert.equal(postGrace.jumped, false);
	assert.equal(postGrace.inWakeGrace, false);

	// Simulate backward NTP clock step (-3s)
	wall -= 3_000;
	mono += 100;
	const backward = monitor.sample();
	assert.equal(backward.jumped, true);
	assert.equal(backward.inWakeGrace, true);
	assert.equal(monitor.getJumpCount(), 2);

	// PID-first lease protection across post-sleep wall-clock jump
	const ws = createTempDbWorkspace("aqv-lease-sleep-");
	const db = await createPlatformDb(ws.dbUrl);
	try {
		const t0 = Date.now();
		const first = await acquireControllerLease(db, {
			controllerId: "ctl-primary",
			pid: process.pid,
			transport: "unix",
			endpoint: "/tmp/aqv-dummy-lease.sock",
			authToken: "secret-1",
			ttlMs: 30_000,
			heartbeatMs: 60_000,
			nowMs: t0,
		});
		assert.equal(first.acquired, true);
		if (!first.acquired) return;

		try {
			// Wall clock jumps +20 minutes past expires_at while `process.pid` is alive with matching startSignature
			const rivalAfterSleep = await acquireControllerLease(db, {
				controllerId: "ctl-rival",
				pid: process.pid,
				transport: "unix",
				endpoint: "/tmp/aqv-dummy-lease-2.sock",
				authToken: "secret-2",
				nowMs: t0 + 20 * 60_000,
			});
			assert.equal(
				rivalAfterSleep.acquired,
				false,
				"Must NOT steal controller_lease from live PID with matching OS startSignature after sleep clock jump",
			);

			// Explicit forceTakeover (only used after repeated 4s health checks fail) succeeds
			const forced = await acquireControllerLease(db, {
				controllerId: "ctl-forced",
				pid: process.pid,
				transport: "unix",
				endpoint: "/tmp/aqv-dummy-lease-3.sock",
				authToken: "secret-3",
				nowMs: t0 + 20 * 60_000,
				forceTakeover: true,
			});
			assert.equal(forced.acquired, true);
			if (forced.acquired) {
				assert.equal(forced.handle.epoch, 2);
				await forced.handle.release();
			}
		} finally {
			await first.handle.release();
		}
	} finally {
		db.close();
		await ws.cleanup();
	}
});

test("JobStore v2: resetCrashCountAfterHealthyWindow inverted-math fix, lock_key coalescing & mutex exclusion, priority tiers, and attempt_seq write-side OCC fencing", async () => {
	const ws = createTempDbWorkspace("aqv-jobstore-v2-");
	const db = await createPlatformDb(ws.dbUrl);
	try {
		const store = new JobStore(db);

		// 1. Coalescing duplicate `batch_sync` & `checkpoint_retry` jobs + priority tiers
		const sync1 = await store.createJob({
			spec: { kind: "batch_sync", pipelineRunId: "pipe-alpha" },
		});
		const sync2 = await store.createJob({
			spec: { kind: "batch_sync", pipelineRunId: "pipe-alpha" },
		});
		assert.equal(sync1.jobId, sync2.jobId, "Active batch_sync must coalesce");
		assert.equal(sync1.lockKey, "batch_sync:pipe-alpha");
		assert.equal(sync1.priority, JOB_PRIORITY_TIERS.batchSync);

		const retry1 = await store.createJob({
			spec: {
				kind: "checkpoint_retry",
				targetType: "pipeline_retry",
				targetId: "pipe-beta",
			},
		});
		const retry2 = await store.createJob({
			spec: {
				kind: "checkpoint_retry",
				targetType: "pipeline_retry",
				targetId: "pipe-beta",
			},
		});
		assert.equal(
			retry1.jobId,
			retry2.jobId,
			"Active checkpoint_retry on same lock_key must coalesce",
		);
		assert.equal(retry1.lockKey, "pipeline_run:pipe-beta");
		assert.equal(retry1.priority, JOB_PRIORITY_TIERS.checkpointRetry);

		// Same pipeline target (`pipeline_run:pipe-beta`) with `hitl_resume` (priority 30 > 15)
		const hitlOnSamePipe = await store.createJob({
			spec: {
				kind: "hitl_resume",
				targetType: "pipeline_run",
				targetId: "pipe-beta",
			},
		});
		assert.notEqual(hitlOnSamePipe.jobId, retry1.jobId);
		assert.equal(hitlOnSamePipe.lockKey, "pipeline_run:pipe-beta");
		assert.equal(hitlOnSamePipe.priority, JOB_PRIORITY_TIERS.hitlResume);

		// Claim up to 5 jobs: `hitl_resume` (priority 30) wins `pipeline_run:pipe-beta`,
		// and `retry1` (same `lock_key`) MUST be excluded by mutex while `hitlOnSamePipe` is spawning/running!
		const claimed = await store.claimPendingJobs(5, 1);
		const claimedIds = claimed.map((j) => j.jobId);
		assert.equal(
			claimedIds[0],
			hitlOnSamePipe.jobId,
			"Higher-priority hitl_resume must claim ahead of batch_sync & checkpoint_retry",
		);
		assert.ok(claimedIds.includes(sync1.jobId));
		assert.equal(
			claimedIds.includes(retry1.jobId),
			false,
			"lock_key mutex must exclude sibling job on pipeline_run:pipe-beta while hitl_resume is spawning/running",
		);

		// 2. `attempt_seq` write-side OCC fencing
		const spawnedAttempt1 = await store.recordWorkerSpawn(
			hitlOnSamePipe.jobId,
			{
				workerId: "wrk-1",
				workerPid: process.pid,
				workerGeneration: 1,
				leaseEpoch: 1,
				attemptSeq: 1,
			},
		);
		assert.equal(spawnedAttempt1?.attemptSeq, 1);

		const spawnedAttempt2 = await store.recordWorkerSpawn(
			hitlOnSamePipe.jobId,
			{
				workerId: "wrk-2",
				workerPid: process.pid,
				workerGeneration: 1,
				leaseEpoch: 1,
				attemptSeq: 2,
			},
		);
		assert.equal(spawnedAttempt2?.attemptSeq, 2);

		// Stale zombie worker from attempt 1 must be fenced out of heartbeats, backoff, and terminal writes!
		const zombieBeat = await store.recordWorkerHeartbeat(
			hitlOnSamePipe.jobId,
			"wrk-1",
			{ attemptSeq: 1, progressMade: true },
		);
		assert.equal(zombieBeat.accepted, false);

		const zombieTerminal = await store.markJobTerminal(
			hitlOnSamePipe.jobId,
			"failed",
			{ attemptSeq: 1, error: "zombie crash" },
		);
		assert.equal(zombieTerminal, null);

		const zombieBackoff = await store.transitionToCrashBackoff(
			hitlOnSamePipe.jobId,
			{
				attemptSeq: 1,
				exitCode: 1,
				exitSignal: null,
				reason: "zombie exit",
			},
		);
		assert.equal(zombieBackoff.fenced, true);

		const liveJob = await store.getJobWithSpec(hitlOnSamePipe.jobId);
		assert.equal(liveJob?.phase, "running");
		assert.equal(liveJob?.workerId, "wrk-2");

		// 3. `resetCrashCountAfterHealthyWindow` inverted-math fix:
		// Put a job at crashCount = 2, spawn attempt 3 at t0:
		// Case A: Hung worker (0 progress after spawn, `last_progress_at` is NULL) after 70s -> MUST NOT reset!
		await store.transitionToCrashBackoff(sync1.jobId, {
			exitCode: 1,
			exitSignal: null,
			reason: "crash 1",
		});
		await store.transitionToCrashBackoff(sync1.jobId, {
			exitCode: 1,
			exitSignal: null,
			reason: "crash 2",
		});
		await store.recordWorkerSpawn(sync1.jobId, {
			workerId: "wrk-hung",
			workerPid: process.pid,
			workerGeneration: 1,
			leaseEpoch: 1,
		});
		const afterSpawn = await store.getJobWithSpec(sync1.jobId);
		assert.equal(afterSpawn?.crashCount, 2);
		assert.equal(afterSpawn?.lastProgressAt, null);
		const spawnMs = Date.parse(String(afterSpawn?.spawnedAt));

		await store.recordWorkerHeartbeat(sync1.jobId, "wrk-hung", {
			progressMade: false,
			nowMs: spawnMs + 70_000,
		});
		const stillCrashed = await store.getJobWithSpec(sync1.jobId);
		assert.equal(
			stillCrashed?.crashCount,
			2,
			"Hung worker with 0 progress must NEVER reset crash_count",
		);

		// Case B: Healthy worker updating `last_progress_at` every 5s up to t0 + 65s -> MUST reset crash_count to 0!
		for (let elapsed = 5_000; elapsed <= 65_000; elapsed += 5_000) {
			await store.recordWorkerHeartbeat(sync1.jobId, "wrk-hung", {
				progressMade: true,
				nowMs: spawnMs + elapsed,
			});
		}
		const healthyReset = await store.getJobWithSpec(sync1.jobId);
		assert.equal(
			healthyReset?.crashCount,
			0,
			"Healthy worker continually advancing last_progress_at past 60s window must reset crash_count to 0",
		);
	} finally {
		db.close();
		await ws.cleanup();
	}
});

test("PauseGate & waiting_batch pause: cooperative pause/unpause/abort, paused waiting_batch skips batch_sync spawning, and terminal pipeline_run settles waiting_batch unconditionally", async () => {
	// 1. Unit test `PauseGate` FIFO wake, AbortSignal, and abort()
	const gate = new PauseGate("job-pause-test");
	assert.equal(gate.isPaused(), false);
	await gate.waitIfPaused();

	gate.pause(2);
	assert.equal(gate.isPaused(), true);
	assert.equal(gate.getObservedGeneration(), 2);

	const order: string[] = [];
	const w1 = gate.waitIfPaused().then(() => order.push("w1"));
	const w2 = gate.waitIfPaused().then(() => order.push("w2"));

	const ac = new AbortController();
	const wAborted = gate.waitIfPaused(ac.signal);
	ac.abort(new DOMException("caller cancelled", "AbortError"));
	await assert.rejects(wAborted, /caller cancelled/);

	await sleep(15);
	assert.deepEqual(order, []);

	gate.unpause(3);
	await Promise.all([w1, w2]);
	assert.deepEqual(order, ["w1", "w2"]);
	assert.equal(gate.getObservedGeneration(), 3);

	gate.pause(4);
	const parkedBeforeAbort = gate.waitIfPaused();
	gate.abort("job cancelled");
	await assert.rejects(parkedBeforeAbort, /job cancelled/);

	// 2. Integration: paused `waiting_batch` campaign suppresses `batch_sync` hydration pods,
	//    and unconditional tick settlement settles `waiting_batch` job as soon as `pipeline_runs.status = 'done'`
	const ws = createTempDbWorkspace("aqv-waiting-batch-pause-");
	const db = await createPlatformDb(ws.dbUrl);
	const preStore = new JobStore(db);
	await db.execute({
		sql: `INSERT INTO definitions (hash, kind, id, version, content_json)
		      VALUES ('hash-pipe-1', 'pipeline', 'demo.pipe', '1', '{}')`,
		args: [],
	});
	await db.execute({
		sql: `INSERT INTO pipeline_runs (
		        pipeline_run_id, pipeline_hash, pipeline_id, kind, status,
		        dataset_ref, mode, on_check_fail, concurrency, items_total, batch_mode
		      ) VALUES ('pipe-run-1', 'hash-pipe-1', 'demo.pipe', 'full', 'waiting_batch', 'ds.json', 'settle', 'continue', 2, 4, 'detach')`,
		args: [],
	});
	await db.execute({
		sql: `INSERT INTO batch_jobs (
		        batch_job_id, pipeline_run_id, pipeline_id, stage_id, wave_index,
		        transport_id, external_batch_id, endpoint, model_requested, batch_model_id,
		        status, total_requests
		      ) VALUES ('bjob-1', 'pipe-run-1', 'demo.pipe', 's1', 1, 'mock', 'ext-1', '/v1/batches', 'm1', 'm1', 'in_progress', 4)`,
		args: [],
	});
	const pipeJob = await preStore.createJob({
		spec: {
			kind: "pipeline_run",
			pipelineId: "demo.pipe",
			datasetRef: "ds.json",
			runKind: "full",
			batchMode: "detach",
			probesDir: ws.probesDir,
		},
		pipelineRunId: "pipe-run-1",
	});
	await preStore.markJobTerminal(pipeJob.jobId, "waiting_batch");
	await preStore.updateDesiredState("pipe-run-1", "paused", {
		byPipelineRunId: true,
	});

	const daemon = await startControllerDaemon({
		workspaceRoot: ws.workspaceRoot,
		dbUrl: ws.dbUrl,
		probesDir: ws.probesDir,
		activeTickMs: 40,
		idleTickMs: 60,
		batchPollIntervalMs: 60,
	});
	const client = ControllerClient.fromConnectionInfo(daemon.info);

	try {
		// Let several batch poll intervals run while paused -> 0 `batch_sync` jobs may be spawned!
		await sleep(220);
		const jobsWhilePaused = await client.listJobs();
		assert.equal(
			jobsWhilePaused.filter((j) => j.kind === "batch_sync").length,
			0,
			"Paused waiting_batch campaign must NOT spawn batch_sync hydration pods",
		);
		const pausedSnap = await client.getJob(pipeJob.jobId);
		assert.equal(pausedSnap?.phase, "waiting_batch");
		assert.equal(pausedSnap?.desiredState, "paused");
		assert.equal(pausedSnap?.observedGeneration, pausedSnap?.specGeneration);

		// Mark `pipeline_runs` done and `batch_jobs` completed (e.g. settled externally) ->
		// Reconciler must settle `waiting_batch` job to `succeeded` unconditionally even when pendingBatchWork=false!
		await db.execute(
			"UPDATE batch_jobs SET status = 'completed' WHERE batch_job_id = 'bjob-1'",
		);
		await db.execute(
			"UPDATE pipeline_runs SET status = 'done', finished_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE pipeline_run_id = 'pipe-run-1'",
		);
		await client.setDesiredState("pipe-run-1", "running", {
			byPipelineRunId: true,
		});

		const settled = await client.waitForJob(pipeJob.jobId);
		assert.equal(settled.phase, "succeeded");
	} finally {
		client.close();
		await daemon.stop();
		db.close();
		await ws.cleanup();
	}
});

test("Zombie-cancel prevention: cancelling a checkpoint_retry job updates parent pipeline_run desired_state, writes 'cancelled by operator' (never 'orphaned:'), and spawns 0 zombie retries", async () => {
	const ws = createTempDbWorkspace("aqv-zombie-cancel-");
	const db = await createPlatformDb(ws.dbUrl);
	const daemon = await startControllerDaemon({
		workspaceRoot: ws.workspaceRoot,
		dbUrl: ws.dbUrl,
		probesDir: ws.probesDir,
		activeTickMs: 40,
		idleTickMs: 60,
	});
	const client = ControllerClient.fromConnectionInfo(daemon.info);

	try {
		await db.execute({
			sql: `INSERT INTO definitions (hash, kind, id, version, content_json)
			      VALUES ('hash-z-1', 'pipeline', 'zombie.pipe', '1', '{}'),
			             ('hash-p-1', 'probe', 'zombie.pipe', '1', '{}')`,
			args: [],
		});
		await db.execute({
			sql: `INSERT INTO pipeline_runs (
			        pipeline_run_id, pipeline_hash, pipeline_id, kind, status,
			        dataset_ref, mode, on_check_fail, concurrency, items_total
			      ) VALUES ('pipe-zombie-1', 'hash-z-1', 'zombie.pipe', 'full', 'running', 'ds.json', 'settle', 'continue', 2, 2)`,
			args: [],
		});
		await db.execute({
			sql: `INSERT INTO runs (
			        run_id, probe_hash, probe_id, kind, status, dataset_ref,
			        input_hash, pipeline_run_id, pipeline_id, item_key, resolved_policy_json
			      ) VALUES ('run-z-1', 'hash-p-1', 'zombie.pipe', 'full', 'running', 'ds.json', 'ih1', 'pipe-zombie-1', 'zombie.pipe', 'item-1', '{}')`,
			args: [],
		});

		// Job #1: older terminal `pipeline_run` parent job whose desired_state was originally `'running'`
		const parentJob = await daemon.jobStore.createJob({
			spec: {
				kind: "pipeline_run",
				pipelineId: "zombie.pipe",
				datasetRef: "ds.json",
				runKind: "full",
				probesDir: ws.probesDir,
			},
			pipelineRunId: "pipe-zombie-1",
		});
		await daemon.jobStore.markJobTerminal(parentJob.jobId, "failed", {
			error: "earlier crash",
		});

		// Job #2: active `checkpoint_retry` job in `crash_loop_backoff` with long retry timer
		const retryJob = await daemon.jobStore.createJob({
			spec: {
				kind: "checkpoint_retry",
				targetType: "pipeline_retry",
				targetId: "pipe-zombie-1",
				probesDir: ws.probesDir,
			},
			pipelineRunId: "pipe-zombie-1",
		});
		await daemon.jobStore.transitionToCrashBackoff(retryJob.jobId, {
			exitCode: 1,
			exitSignal: null,
			reason: "worker died",
			baseBackoffMs: 60_000,
			maxBackoffMs: 60_000,
		});

		// Operator cancels `retryJob` directly by jobId!
		await client.setDesiredState(retryJob.jobId, "cancelled");
		const settled = await client.waitForJob(retryJob.jobId);
		assert.equal(settled.phase, "cancelled");

		// Verify parent `pipeline_run` job ALSO transitioned to `desired_state = 'cancelled'`
		const parentAfter = await daemon.jobStore.getJobWithSpec(parentJob.jobId);
		assert.equal(parentAfter?.desiredState, "cancelled");

		// Verify `runs` row was settled with `'cancelled by operator'` (NEVER `'orphaned: ...'`)
		const runRow = (
			await db.execute(
				"SELECT status, error FROM runs WHERE run_id = 'run-z-1'",
			)
		).rows[0];
		assert.equal(runRow?.status, "aborted");
		assert.equal(runRow?.error, "cancelled by operator");
		assert.equal(String(runRow?.error).startsWith("orphaned:"), false);

		// Run diagnostic/orphan sweep and confirm ZERO zombie `checkpoint_retry` jobs are resurrected!
		await client.reconcileNow();
		await sleep(150);
		const allJobs = await client.listJobs({ pipelineRunId: "pipe-zombie-1" });
		assert.equal(
			allJobs.length,
			2,
			`Expected zero zombie auto-resurrected jobs after operator cancel, found ${allJobs.length}`,
		);
	} finally {
		client.close();
		await daemon.stop();
		db.close();
		await ws.cleanup();
	}
});

test("Non-destructive network_wait & POST /internal/jobs/:id/retry: transient network outages hold without burning crash_count, and retryJob resets failed jobs", async () => {
	const ws = createTempDbWorkspace("aqv-netwait-");
	try {
		const probeFolder = path.join(ws.probesDir, "net-flaky");
		mkdirSync(probeFolder, { recursive: true });
		const attemptsFile = path.join(ws.workspaceRoot, "net-attempts.txt");
		const datasetPath = path.join(ws.workspaceRoot, "ds.json");
		writeFileSync(datasetPath, JSON.stringify({ ok: true }));
		writeFileSync(attemptsFile, "0", "utf8");

		// Fails twice with `TypeError: fetch failed` (transient network outage), then succeeds on attempt 3!
		// With `maxCrashes: 1`, burning crash_count would fail permanently after 2 errors;
		// `network_wait` must preserve `crashCount === 0`!
		writeFileSync(
			path.join(probeFolder, "probe.ts"),
			`import { readFileSync, writeFileSync } from "node:fs";
import { createWorkflowChain } from "@voltagent/core";
import { z } from "zod";

const attemptsPath = ${JSON.stringify(attemptsFile)};

export const probe = {
  id: "net.flaky",
  version: 1,
  build: () => createWorkflowChain({
    id: "net.flaky",
    name: "Net Flaky",
    input: z.any(),
    result: z.object({ attempt: z.number() }),
  }).andThen({
    id: "call-remote",
    execute: async () => {
      const n = Number(readFileSync(attemptsPath, "utf8").trim()) + 1;
      writeFileSync(attemptsPath, String(n), "utf8");
      if (n <= 2) {
        const err = new TypeError("fetch failed");
        throw err;
      }
      return { attempt: n };
    },
  }),
};
`,
			"utf8",
		);

		const daemon = await startControllerDaemon({
			workspaceRoot: ws.workspaceRoot,
			dbUrl: ws.dbUrl,
			probesDir: ws.probesDir,
			activeTickMs: 40,
		});
		// Speed up network_wait backoff in test via reconciler options override
		(
			daemon.reconciler as unknown as {
				opts: { networkWaitBaseMs?: number; networkWaitCapMs?: number };
			}
		).opts.networkWaitBaseMs = 60;
		(
			daemon.reconciler as unknown as {
				opts: { networkWaitBaseMs?: number; networkWaitCapMs?: number };
			}
		).opts.networkWaitCapMs = 120;

		const client = ControllerClient.fromConnectionInfo(daemon.info);
		try {
			let sawNetworkWait = false;
			const sub = await client.submitJob(
				{
					kind: "probe_run",
					probeId: "net.flaky",
					datasetRef: datasetPath,
					runKind: "smoke",
					probesDir: ws.probesDir,
				},
				{ maxCrashes: 1 },
			);

			const settled = await client.waitForJob(sub.jobId, {
				onEvent: (frame) => {
					if (frame.job.phase === "network_wait") {
						sawNetworkWait = true;
					}
				},
			});

			assert.equal(sawNetworkWait, true, "Expected job to enter network_wait");
			assert.equal(settled.phase, "succeeded", settled.error ?? "");
			assert.equal(
				settled.crashCount,
				0,
				"network_wait must NOT increment crashCount toward maxCrashes",
			);

			// Test `ControllerClient.retryJob` (`POST /internal/jobs/:id/retry`) on a failed job
			const badSub = await client.submitJob({
				kind: "probe_run",
				probeId: "missing.probe",
				datasetRef: datasetPath,
				runKind: "smoke",
				probesDir: ws.probesDir,
			});
			const failedSnap = await client.waitForJob(badSub.jobId);
			assert.equal(failedSnap.phase, "failed");

			// Now create `missing.probe` on disk and call `client.retryJob(badSub.jobId)`!
			const missingFolder = path.join(ws.probesDir, "missing-probe");
			mkdirSync(missingFolder, { recursive: true });
			writeFileSync(
				path.join(missingFolder, "probe.ts"),
				`import { createWorkflowChain } from "@voltagent/core";
import { z } from "zod";
export const probe = {
  id: "missing.probe",
  version: 1,
  build: () => createWorkflowChain({
    id: "missing.probe",
    name: "Now Present",
    input: z.any(),
    result: z.object({ recovered: z.boolean() }),
  }).andThen({ id: "ok", execute: async () => ({ recovered: true }) }),
};
`,
				"utf8",
			);

			const retriedSnap = await client.retryJob(badSub.jobId);
			assert.equal(retriedSnap.jobId, badSub.jobId);
			const settledAfterRetry = await client.waitForJob(badSub.jobId);
			assert.equal(settledAfterRetry.phase, "succeeded");
			assert.equal(settledAfterRetry.crashCount, 0);
		} finally {
			client.close();
			await daemon.stop();
		}
	} finally {
		await ws.cleanup();
	}
});

test("ControllerEventLogger deduplication & partitioned retention + off-thread heartbeat sidecar + LLM/stream/embedder/broker timeouts", async () => {
	const ws = createTempDbWorkspace("aqv-eventlog-timeouts-");
	const db = await createPlatformDb(ws.dbUrl);
	try {
		// 1. `ControllerEventLogger`: fingerprint coalescing, stderr Warning downgrade, and partitioned retention
		assert.equal(
			classifyWorkerStderrLevel(
				"(node:4123) ExperimentalWarning: CommonJS module loading",
			),
			"debug",
		);
		assert.equal(
			classifyWorkerStderrLevel("Unhandled fatal exception in worker"),
			"warn",
		);

		const logger = new ControllerEventLogger({
			client: db,
			controllerId: "ctl-log-test",
			epoch: 1,
			maxRetainedRows: 50,
			maxWorkerRetainedRows: 12,
			dedupWindowMs: 60_000,
			pruneEveryWrites: 5,
		});

		// Record critical control-plane, batch, and worker:error events
		await logger.record({
			level: "info",
			component: "daemon",
			action: "started",
			message: "Controller daemon booted",
		});
		await logger.record({
			level: "info",
			component: "batch",
			action: "submitted",
			message: "Submitted batch wave 1",
		});
		await logger.record({
			level: "error",
			component: "worker",
			action: "crash_exhausted",
			message: "Worker exhausted max_crashes",
			jobId: "job-1",
		});

		// Record 10 identical worker stderr lines -> must coalesce into repeatCount = 10 (`1` DB row!)
		for (let i = 0; i < 10; i++) {
			await logger.record({
				level: "warn",
				component: "worker",
				action: "stderr",
				message: "Repeated noisy deprecation line",
				jobId: "job-1",
			});
		}

		// Flood 60 distinct worker stdout lines (5x `maxWorkerRetainedRows = 12`)
		for (let i = 0; i < 60; i++) {
			await logger.record({
				level: "debug",
				component: "worker",
				action: "stdout",
				message: `Distinct worker stdout line #${i}`,
				jobId: `job-${i}`,
			});
		}
		await logger.prunePartitions();
		await logger.close();

		const logs = await queryControllerLogs(db, { limit: 200 });
		const daemonEvent = logs.items.find(
			(e) => e.component === "daemon" && e.action === "started",
		);
		const batchEvent = logs.items.find(
			(e) => e.component === "batch" && e.action === "submitted",
		);
		const workerErrEvent = logs.items.find(
			(e) => e.component === "worker" && e.level === "error",
		);
		assert.ok(
			daemonEvent,
			"Control-plane daemon event must NEVER be evicted by worker stdio flood",
		);
		assert.ok(
			batchEvent,
			"Batch event must NEVER be evicted by worker stdio flood",
		);
		assert.ok(
			workerErrEvent,
			"Worker error event must NEVER be evicted by worker non-error stdio flood",
		);

		const nonErrorWorkerRows = logs.items.filter(
			(e) => e.component === "worker" && e.level !== "error",
		);
		assert.ok(
			nonErrorWorkerRows.length <= 12,
			`Expected non-error worker rows capped at 12, got ${nonErrorWorkerRows.length}`,
		);

		// Verify coalescing in fresh logger
		const dedupLogger = new ControllerEventLogger({
			client: db,
			controllerId: "ctl-dedup",
			epoch: 2,
		});
		const idA = await dedupLogger.record({
			level: "warn",
			component: "reconciler",
			action: "network_wait",
			message: "Holding in network_wait",
			jobId: "job-nw",
		});
		const idB = await dedupLogger.record({
			level: "warn",
			component: "reconciler",
			action: "network_wait",
			message: "Holding in network_wait",
			jobId: "job-nw",
		});
		await dedupLogger.close();
		assert.equal(idA, idB, "Coalesced events must update the same event_id");
		const epoch2Logs = await queryControllerLogs(db, { epoch: 2 });
		assert.equal(epoch2Logs.items.length, 1);
		assert.equal(epoch2Logs.items[0]?.repeatCount, 2);

		// 2. Off-thread `startHeartbeatSidecar` increments `progressSeq` atomically
		const sidecar = startHeartbeatSidecar({
			workerId: "wrk-sidecar-unit",
			jobId: "job-sidecar-unit",
			attemptSeq: 1,
		});
		assert.equal(sidecar.getProgressSeq(), 0);
		assert.equal(sidecar.bumpProgress(), 1);
		assert.equal(sidecar.bumpProgress(), 2);
		await sidecar.stop();

		// 3. `wrapModelObjectForExecution`: physical `AbortController` abort on `doGenerate` + `doStream` chunk-idle timeout
		const queue = new LlmQueue({
			defaultLimit: { strategy: "fixed", capacity: 1 },
		});
		let generateSignalAborted = false;
		let streamSignalAborted = false;

		const wrappedModel = wrapModelObjectForExecution(
			{
				agentName: "timeout-agent",
				attemptTimeoutMs: 60,
				streamChunkIdleTimeoutMs: 50,
				llmQueue: queue,
				llmCallInterceptor: {
					beforeGenerate: async () => ({ kind: "proceed_sync" }),
				},
				resolveModelRef: (m) => m,
			},
			{
				provider: "timeout-provider",
				modelId: "timeout-model",
				doGenerate: async (opts: { abortSignal?: AbortSignal }) => {
					opts.abortSignal?.addEventListener("abort", () => {
						generateSignalAborted = true;
					});
					await sleep(500);
					return {};
				},
				doStream: async (opts: { abortSignal?: AbortSignal }) => {
					opts.abortSignal?.addEventListener("abort", () => {
						streamSignalAborted = true;
					});
					let chunkIdx = 0;
					const stream = new ReadableStream({
						async pull(controller) {
							chunkIdx += 1;
							if (chunkIdx === 1) {
								controller.enqueue({ type: "text-delta", delta: "hi" });
								return;
							}
							await sleep(500);
						},
					});
					return { stream };
				},
			},
			"timeout-model",
			0,
		) as {
			doGenerate: (opts: Record<string, unknown>) => Promise<unknown>;
			doStream: (
				opts: Record<string, unknown>,
			) => Promise<{ stream: ReadableStream<unknown> }>;
		};

		await assert.rejects(
			wrappedModel.doGenerate({ prompt: "test" }),
			(err: unknown) => err instanceof AttemptTimeoutError,
		);
		assert.equal(
			generateSignalAborted,
			true,
			"doGenerate timeout must physically abort callOptions.abortSignal before releasing slot",
		);
		assert.equal(queue.stats()[0]?.inFlight, 0);

		const { stream } = await wrappedModel.doStream({ prompt: "stream" });
		const reader = stream.getReader();
		const firstChunk = await reader.read();
		assert.equal(firstChunk.done, false);
		await assert.rejects(
			reader.read(),
			(err: unknown) => err instanceof AttemptTimeoutError,
		);
		assert.equal(
			streamSignalAborted,
			true,
			"doStream chunk-idle timeout must abort stream abortSignal and release slot",
		);
		assert.equal(queue.stats()[0]?.inFlight, 0);

		// 4. `wrapQueueForEmbedder`: timeout + transient network/5xx retry
		let embedCalls = 0;
		const flakyEmbedder = wrapQueueForEmbedder(
			async (texts: string[], opts?: { abortSignal?: AbortSignal }) => {
				embedCalls += 1;
				if (embedCalls === 1) {
					// Simulate stalled TCP socket on attempt 1 -> aborted by 50ms embedder timeout
					await new Promise<void>((_, reject) => {
						opts?.abortSignal?.addEventListener("abort", () => {
							reject(opts.abortSignal?.reason);
						});
					});
				}
				if (embedCalls === 2) {
					throw new TypeError("fetch failed");
				}
				return texts.map((t) => [t.length, 1]);
			},
			queue,
			"embedder|test",
			{ timeoutMs: 50, maxRetries: 3 },
		);
		const vecs = await flakyEmbedder.embedBatch(["hello"]);
		assert.deepEqual(vecs, [[5, 1]]);
		assert.equal(embedCalls, 3);
		assert.equal(
			queue.stats().find((s) => s.key === "embedder|test")?.inFlight,
			0,
		);

		// 5. `LlmBroker.sweepExpiredLeases` reclaims leaked leases past `leaseTtlMs`
		const broker = new LlmBroker({
			defaultLimit: { strategy: "fixed", capacity: 1 },
			leaseTtlMs: 30,
		});
		await broker.acquire({
			workerId: "wrk-leaked",
			routeKey: "p|m",
		});
		assert.equal(broker.activeLeaseCount(), 1);
		await sleep(45);
		const swept = broker.sweepExpiredLeases();
		assert.equal(swept, 1);
		assert.equal(broker.activeLeaseCount(), 0);
		assert.equal(broker.stats()[0]?.inFlight, 0);
	} finally {
		db.close();
		await ws.cleanup();
	}
});

test("Controller v2: JobStore.createJob never coalesces new checkpoint_retry into dormant waiting_batch shells", async () => {
	const ws = createTempDbWorkspace("aqven-ctl-v2-retry-coalesce-");
	const db = await createPlatformDb(ws.dbUrl);
	try {
		const store = new JobStore(db);
		const first = await store.createJob({
			spec: {
				kind: "checkpoint_retry",
				targetType: "pipeline_retry",
				targetId: "pr-wait-1",
				forceDanger: false,
				probesDir: "/tmp/probes",
			},
		});
		assert.equal(first.phase, "pending");
		assert.equal(first.lockKey, "pipeline_run:pr-wait-1");

		// Identical spec while still `pending` MUST coalesce
		const duplicatePending = await store.createJob({
			spec: {
				kind: "checkpoint_retry",
				targetType: "pipeline_retry",
				targetId: "pr-wait-1",
				forceDanger: false,
				probesDir: "/tmp/probes",
			},
		});
		assert.equal(duplicatePending.jobId, first.jobId);

		// Different spec (`itemKeys`) MUST NOT be swallowed into the broader pending retry
		const targetedPending = await store.createJob({
			spec: {
				kind: "checkpoint_retry",
				targetType: "pipeline_retry",
				targetId: "pr-wait-1",
				itemKeys: ["item-a"],
				forceDanger: false,
				probesDir: "/tmp/probes",
			},
		});
		assert.notEqual(targetedPending.jobId, first.jobId);
		await store.setPhase(targetedPending.jobId, "cancelled");

		// Transition `first` into `waiting_batch` (worker exited after batch wave submission)
		await store.setPhase(first.jobId, "waiting_batch");

		// Now submitting a fresh `checkpoint_retry` MUST create a brand-new `pending` job
		// AND supersede the dormant `waiting_batch` shell to `succeeded`!
		const freshAfterWaitingBatch = await store.createJob({
			spec: {
				kind: "checkpoint_retry",
				targetType: "pipeline_retry",
				targetId: "pr-wait-1",
				forceDanger: false,
				probesDir: "/tmp/probes",
			},
		});
		assert.notEqual(freshAfterWaitingBatch.jobId, first.jobId);
		assert.equal(freshAfterWaitingBatch.phase, "pending");

		const supersededFirst = await store.getJob(first.jobId);
		assert.equal(supersededFirst?.phase, "succeeded");
	} finally {
		db.close();
		await ws.cleanup();
	}
});
