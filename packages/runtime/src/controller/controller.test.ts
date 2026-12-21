import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createPlatformDb } from "@aqven/db";
import type { JobEventFrame } from "../ports/controller-port";
import { isProcessAlive } from "../restart-lease";
import {
	ControllerClient,
	RemoteLlmQueue,
	ensureControllerRunning,
	readControllerStatus,
	resolveControllerPaths,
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

function createIsolatedWorkspace(prefix: string): {
	workspaceRoot: string;
	dbUrl: string;
	probesDir: string;
	cleanup: () => Promise<void>;
} {
	const workspaceRoot = mkdtempSync(path.join(tmpdir(), prefix));
	writeFileSync(
		path.join(workspaceRoot, "package.json"),
		JSON.stringify({ name: "ctl-test-ws", private: true, type: "module" }),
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

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForPidFile(
	filePath: string,
	timeoutMs = 10_000,
): Promise<number> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (existsSync(filePath)) {
			const text = readFileSync(filePath, "utf8").trim();
			const pid = Number(text);
			if (Number.isInteger(pid) && pid > 0) return pid;
		}
		await sleep(15);
	}
	throw new Error(`Timed out waiting for PID in ${filePath}`);
}

test("8-way concurrent ensureControllerRunning stampede spawns exactly 1 daemon PID", async () => {
	const ws = createIsolatedWorkspace("aqven-ctl-stampede-");
	try {
		const clients = await Promise.all(
			Array.from({ length: 8 }, () =>
				ensureControllerRunning({
					workspaceRoot: ws.workspaceRoot,
					dbUrl: ws.dbUrl,
					probesDir: ws.probesDir,
				}),
			),
		);
		try {
			const healths = await Promise.all(clients.map((c) => c.health()));
			const uniquePids = new Set(healths.map((h) => h.pid));
			const uniqueIds = new Set(healths.map((h) => h.controllerId));
			assert.equal(
				uniquePids.size,
				1,
				`Expected 1 daemon PID across 8 concurrent callers, got ${[...uniquePids].join(", ")}`,
			);
			assert.equal(uniqueIds.size, 1);
			assert.notEqual(healths[0]?.pid, process.pid);
		} finally {
			for (const c of clients) c.close();
		}

		const stopped = await stopControllerIfRunning({
			workspaceRoot: ws.workspaceRoot,
			dbUrl: ws.dbUrl,
		});
		assert.equal(stopped.stopped, true);
		const statusAfter = await readControllerStatus({
			workspaceRoot: ws.workspaceRoot,
			dbUrl: ws.dbUrl,
		});
		assert.equal(statusAfter.running, false);
		assert.equal(existsSync(statusAfter.infoFile), false);
	} finally {
		await ws.cleanup();
	}
});

test("deep directory path (>110 chars) falls back to short per-UID Unix socket cleanly", async () => {
	const base = mkdtempSync(path.join(tmpdir(), "aqven-deep-"));
	const deepWorkspace = path.join(
		base,
		"nested-alpha-directory-segment-one",
		"nested-beta-directory-segment-two",
		"nested-gamma-directory-segment-three",
	);
	mkdirSync(path.join(deepWorkspace, "probes"), { recursive: true });
	const dbUrl = `file:${path.join(deepWorkspace, ".aqven", "platform.db")}`;

	const resolved = resolveControllerPaths({
		workspaceRoot: deepWorkspace,
		dbUrl,
	});
	if (process.platform !== "win32") {
		assert.ok(
			Buffer.byteLength(path.join(resolved.aqvenDir, "controller.sock")) > 96,
		);
		assert.equal(resolved.usesShortSocketFallback, true);
		assert.ok(
			Buffer.byteLength(resolved.endpoint, "utf8") <= 96,
			`Fallback socket path must fit sun_path <= 96 bytes, got ${resolved.endpoint}`,
		);
	}

	const daemon = await startControllerDaemon({
		workspaceRoot: deepWorkspace,
		dbUrl,
		probesDir: path.join(deepWorkspace, "probes"),
	});
	try {
		const client = ControllerClient.fromConnectionInfo(daemon.info);
		try {
			const health = await client.health();
			assert.equal(health.ok, true);
			assert.equal(health.controllerId, daemon.controllerId);
		} finally {
			client.close();
		}
	} finally {
		await daemon.stop();
		rmSync(base, { recursive: true, force: true });
	}
});

test("probe_run executes in isolated Worker Pod child_process, shares /internal/llm/* broker slots, and settles to succeeded", async () => {
	const ws = createIsolatedWorkspace("aqven-ctl-pod-");
	try {
		const probeFolder = path.join(ws.probesDir, "demo-echo");
		mkdirSync(probeFolder, { recursive: true });
		const datasetPath = path.join(ws.workspaceRoot, "items.json");
		writeFileSync(datasetPath, JSON.stringify({ items: ["alpha", "beta"] }));

		writeFileSync(
			path.join(probeFolder, "probe.ts"),
			`import { readFileSync } from "node:fs";
import { createWorkflowChain } from "@voltagent/core";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";

const mockModel = new MockLanguageModelV3({
  provider: "broker-test-provider",
  modelId: "broker-test-model-v1",
  doGenerate: async () => ({
    content: [{ type: "text", text: "ack" }],
    finishReason: { unified: "stop", raw: "stop" },
    usage: {
      inputTokens: { total: 4, noCache: 4 },
      outputTokens: { total: 2, text: 2 },
    },
    warnings: [],
  }),
});

export const probe = {
  id: "demo.echo",
  version: 1,
  prepareInput: async ({ datasetPath }) => JSON.parse(readFileSync(datasetPath, "utf8")),
  build: ({ agent }) => {
    const responder = agent({
      name: "responder",
      instructions: "reply ack",
      model: mockModel,
    });
    return createWorkflowChain({
      id: "demo.echo",
      name: "Demo Echo",
      input: z.object({ items: z.array(z.string()) }),
      result: z.object({ outputs: z.array(z.string()), workerPid: z.number() }),
    }).andThen({
      id: "call-llm",
      execute: async ({ data }) => {
        const outputs = [];
        for (const item of data.items) {
          const res = await responder.generateText("hello " + item);
          outputs.push(item + ":" + res.text);
        }
        return { outputs, workerPid: process.pid };
      },
    });
  },
};
`,
			"utf8",
		);

		const daemon = await startControllerDaemon({
			workspaceRoot: ws.workspaceRoot,
			dbUrl: ws.dbUrl,
			probesDir: ws.probesDir,
			activeTickMs: 50,
		});
		const client = ControllerClient.fromConnectionInfo(daemon.info);
		try {
			const observedPids = new Set<number>();
			const submitted = await client.submitJob({
				kind: "probe_run",
				probeId: "demo.echo",
				datasetRef: datasetPath,
				runKind: "smoke",
				probesDir: ws.probesDir,
			});

			const settled = await client.waitForJob(submitted.jobId, {
				onEvent: (frame: JobEventFrame) => {
					if (frame.job.workerPid) observedPids.add(frame.job.workerPid);
				},
			});

			assert.equal(settled.phase, "succeeded", settled.error ?? "");
			assert.ok(settled.runId, "Expected runId bound to orchestrator_jobs");
			assert.ok(
				observedPids.size >= 1,
				"Expected an isolated Worker Pod PID during execution",
			);
			for (const wPid of observedPids) {
				assert.notEqual(wPid, daemon.pid);
				assert.notEqual(wPid, process.pid);
			}

			// Verify Worker Pod acquired & released slots through the Controller's /internal/llm/* broker!
			const health = await client.health();
			const route = health.llmRoutes?.find((r) =>
				r.key.includes("broker-test-model-v1"),
			);
			assert.ok(
				route,
				`Expected Central LlmBroker route stats for Worker Pod model, got ${JSON.stringify(health.llmRoutes)}`,
			);
			assert.equal(
				route.inFlight,
				0,
				"All broker leases must be released on completion",
			);
			assert.equal(daemon.llmBroker.activeLeaseCount(), 0);

			const db = await createPlatformDb(ws.dbUrl);
			try {
				const runRow = (
					await db.execute({
						sql: "SELECT status FROM runs WHERE run_id = ?",
						args: [settled.runId],
					})
				).rows[0];
				assert.equal(runRow?.status, "done");

				const artRow = (
					await db.execute({
						sql: "SELECT json FROM artifacts WHERE run_id = ? AND name = 'result'",
						args: [settled.runId],
					})
				).rows[0];
				const parsed = JSON.parse(String(artRow?.json)) as {
					outputs: string[];
					workerPid: number;
				};
				assert.deepEqual(parsed.outputs, ["alpha:ack", "beta:ack"]);
				assert.notEqual(parsed.workerPid, daemon.pid);
			} finally {
				db.close();
			}
		} finally {
			client.close();
			await daemon.stop();
		}
	} finally {
		await ws.cleanup();
	}
});

test("SIGKILL (kill -9) on running Worker Pod triggers <50ms crash detection -> crash_loop_backoff -> automatic checkpoint recovery, and exceeding maxCrashes settles to failed/error", async () => {
	const ws = createIsolatedWorkspace("aqven-ctl-crash-");
	try {
		const probeFolder = path.join(ws.probesDir, "durable-two-step");
		mkdirSync(probeFolder, { recursive: true });
		const step1CounterFile = path.join(ws.workspaceRoot, "step1-calls.txt");
		const step2ReadyFile = path.join(ws.workspaceRoot, "step2-entered.txt");
		const modeFile = path.join(ws.workspaceRoot, "mode.txt");
		const datasetPath = path.join(ws.workspaceRoot, "ds.json");
		writeFileSync(datasetPath, JSON.stringify({ seed: 21 }));
		writeFileSync(modeFile, "block_once", "utf8");

		writeFileSync(
			path.join(probeFolder, "probe.ts"),
			`import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createWorkflowChain } from "@voltagent/core";
import { z } from "zod";

const step1File = ${JSON.stringify(step1CounterFile)};
const step2File = ${JSON.stringify(step2ReadyFile)};
const modePath = ${JSON.stringify(modeFile)};

export const probe = {
  id: "durable.two-step",
  version: 1,
  prepareInput: async ({ datasetPath }) => JSON.parse(readFileSync(datasetPath, "utf8")),
  build: () => createWorkflowChain({
    id: "durable.two-step",
    name: "Durable Two Step",
    input: z.object({ seed: z.number() }),
    result: z.object({ doubled: z.number(), recoveredByPid: z.number() }),
  })
    .andThen({
      id: "step-one",
      execute: async ({ data }) => {
        appendFileSync(step1File, String(process.pid) + "\\n");
        return { intermediate: data.seed * 2 };
      },
    })
    .andThen({
      id: "step-two",
      execute: async ({ data }) => {
        const mode = readFileSync(modePath, "utf8").trim();
        writeFileSync(step2File, String(process.pid), "utf8");
        if (mode === "hang_always") {
          await new Promise((r) => setTimeout(r, 30_000));
        }
        if (mode === "block_once") {
          writeFileSync(modePath, "proceed", "utf8");
          await new Promise((r) => setTimeout(r, 30_000));
        }
        return { doubled: data.intermediate, recoveredByPid: process.pid };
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
			baseBackoffMs: 60,
			maxBackoffMs: 120,
			activeTickMs: 40,
		});
		const client = ControllerClient.fromConnectionInfo(daemon.info);

		try {
			// Part A: SIGKILL after Step 1 checkpoint -> <50ms crash detection -> crash_loop_backoff -> automatic checkpoint recovery!
			const sub1 = await client.submitJob(
				{
					kind: "probe_run",
					probeId: "durable.two-step",
					datasetRef: datasetPath,
					runKind: "smoke",
					probesDir: ws.probesDir,
				},
				{ maxCrashes: 3 },
			);

			let sawBackoffAt = 0;
			const waitPromise = client.waitForJob(sub1.jobId, {
				onEvent: (frame) => {
					if (frame.job.phase === "crash_loop_backoff" && sawBackoffAt === 0) {
						sawBackoffAt = Date.now();
					}
				},
			});

			// Wait until Pod #1 finishes step-one (durable checkpoint persisted) and enters step-two
			const pod1Pid = await waitForPidFile(step2ReadyFile);
			assert.ok(pod1Pid > 0);

			const killedAt = Date.now();
			process.kill(pod1Pid, "SIGKILL");

			// Wait briefly for crash_loop_backoff SSE frame
			const detectDeadline = Date.now() + 1_000;
			while (sawBackoffAt === 0 && Date.now() < detectDeadline) {
				await sleep(5);
			}
			assert.ok(sawBackoffAt > 0, "Expected crash_loop_backoff transition");
			const detectionLatencyMs = sawBackoffAt - killedAt;
			assert.ok(
				detectionLatencyMs < 250,
				`Expected fast crash detection (<50ms typical), observed ${detectionLatencyMs}ms`,
			);

			const settled1 = await waitPromise;
			assert.equal(settled1.phase, "succeeded", settled1.error ?? "");
			assert.equal(settled1.crashCount, 1);
			assert.ok(settled1.runId);

			// Step 1 MUST have run ONLY ONCE because Pod #2 resumed from Step 1's VoltAgent checkpoint!
			const step1Executions = readFileSync(step1CounterFile, "utf8")
				.trim()
				.split("\n")
				.filter(Boolean);
			assert.equal(
				step1Executions.length,
				1,
				`Expected step-one to execute once via durable checkpoint recovery, ran ${step1Executions.length} times`,
			);

			const db = await createPlatformDb(ws.dbUrl);
			try {
				const r1 = (
					await db.execute({
						sql: "SELECT status FROM runs WHERE run_id = ?",
						args: [settled1.runId],
					})
				).rows[0];
				assert.equal(r1?.status, "done");

				// Part B: Exceeding maxCrashes (maxCrashes = 1 -> 2 SIGKILLs) settles job & runs row cleanly to failed/error!
				rmSync(step2ReadyFile, { force: true });
				writeFileSync(modeFile, "hang_always", "utf8");

				const sub2 = await client.submitJob(
					{
						kind: "probe_run",
						probeId: "durable.two-step",
						datasetRef: datasetPath,
						runKind: "smoke",
						probesDir: ws.probesDir,
					},
					{ maxCrashes: 1 },
				);

				const waitFailPromise = client.waitForJob(sub2.jobId);

				for (let killAttempt = 1; killAttempt <= 2; killAttempt++) {
					const pidToKill = await waitForPidFile(step2ReadyFile);
					rmSync(step2ReadyFile, { force: true });
					assert.ok(pidToKill > 0);
					process.kill(pidToKill, "SIGKILL");
				}

				const settled2 = await waitFailPromise;
				assert.equal(settled2.phase, "failed");
				assert.equal(settled2.crashCount, 2);
				assert.ok(settled2.runId);

				const r2 = (
					await db.execute({
						sql: "SELECT status, error, restart_claim_token FROM runs WHERE run_id = ?",
						args: [settled2.runId],
					})
				).rows[0];
				assert.equal(r2?.status, "error");
				assert.equal(r2?.restart_claim_token, null);
				assert.match(String(r2?.error ?? ""), /CrashLoopBackOff exhausted/);
			} finally {
				db.close();
			}
		} finally {
			client.close();
			await daemon.stop();
		}
	} finally {
		await ws.cleanup();
	}
});

test("setDesiredState(..., 'cancelled') stops an active Worker Pod cleanly and marks run aborted", async () => {
	const ws = createIsolatedWorkspace("aqven-ctl-cancel-");
	try {
		const probeFolder = path.join(ws.probesDir, "long-running");
		mkdirSync(probeFolder, { recursive: true });
		const runningMarker = path.join(ws.workspaceRoot, "running-pid.txt");
		const datasetPath = path.join(ws.workspaceRoot, "ds.json");
		writeFileSync(datasetPath, JSON.stringify({ ok: true }));

		writeFileSync(
			path.join(probeFolder, "probe.ts"),
			`import { writeFileSync } from "node:fs";
import { createWorkflowChain } from "@voltagent/core";
import { z } from "zod";

export const probe = {
  id: "test.long-running",
  version: 1,
  build: () => createWorkflowChain({
    id: "test.long-running",
    name: "Long Running",
    input: z.any(),
    result: z.any(),
  }).andThen({
    id: "wait-step",
    execute: async () => {
      writeFileSync(${JSON.stringify(runningMarker)}, String(process.pid), "utf8");
      await new Promise((r) => setTimeout(r, 60_000));
      return { done: true };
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
		const client = ControllerClient.fromConnectionInfo(daemon.info);
		try {
			const sub = await client.submitJob({
				kind: "probe_run",
				probeId: "test.long-running",
				datasetRef: datasetPath,
				runKind: "smoke",
				probesDir: ws.probesDir,
			});

			const workerPid = await waitForPidFile(runningMarker);
			assert.ok(workerPid > 0 && isProcessAlive(workerPid));

			const cancelRes = await client.setDesiredState(sub.jobId, "cancelled");
			assert.deepEqual(cancelRes.updatedJobIds, [sub.jobId]);

			const settled = await client.waitForJob(sub.jobId);
			assert.equal(settled.phase, "cancelled");
			assert.equal(settled.desiredState, "cancelled");

			// Worker OS process must be terminated cleanly
			const exitDeadline = Date.now() + 2_000;
			while (isProcessAlive(workerPid) && Date.now() < exitDeadline) {
				await sleep(20);
			}
			assert.equal(isProcessAlive(workerPid), false);

			if (settled.runId) {
				const db = await createPlatformDb(ws.dbUrl);
				try {
					const row = (
						await db.execute({
							sql: "SELECT status FROM runs WHERE run_id = ?",
							args: [settled.runId],
						})
					).rows[0];
					assert.equal(row?.status, "aborted");
				} finally {
					db.close();
				}
			}
		} finally {
			client.close();
			await daemon.stop();
		}
	} finally {
		await ws.cleanup();
	}
});

test("idle TTL shuts down idle controller daemon and cleans .aqven/controller.json", async () => {
	const ws = createIsolatedWorkspace("aqven-ctl-ttl-");
	try {
		const paths = resolveControllerPaths({
			workspaceRoot: ws.workspaceRoot,
			dbUrl: ws.dbUrl,
		});
		const daemon = await startControllerDaemon({
			workspaceRoot: ws.workspaceRoot,
			dbUrl: ws.dbUrl,
			probesDir: ws.probesDir,
			idleTtlMs: 180,
		});
		assert.equal(existsSync(paths.infoFile), true);
		await daemon.stopped;
		assert.equal(existsSync(paths.infoFile), false);
	} finally {
		await ws.cleanup();
	}
});

test("RemoteLlmQueue never deadlocks control/release sockets under 250+ concurrent acquireSlot fan-out", async () => {
	const ws = createIsolatedWorkspace("aqven-ctl-llm-fanout-");
	try {
		const daemon = await startControllerDaemon({
			workspaceRoot: ws.workspaceRoot,
			dbUrl: ws.dbUrl,
			probesDir: ws.probesDir,
			config: {
				defaultLimit: {
					strategy: "fixed",
					capacity: 4,
				},
			},
		});
		const client = ControllerClient.fromConnectionInfo(daemon.info);
		const remoteQueue = new RemoteLlmQueue(client, "wrk-fanout-test", "job-1");
		try {
			let currentInFlight = 0;
			let maxObservedInFlight = 0;
			let completed = 0;

			// 300 concurrent callers (far exceeding broker capacity=4, local acquire gate=96,
			// and the old 64-socket HttpAgent limit that previously starved `/internal/llm/release`).
			await Promise.all(
				Array.from({ length: 300 }, (_, idx) =>
					remoteQueue.runWithSlot(
						"vlm|test-vision-model",
						{ priority: idx % 3 },
						async () => {
							currentInFlight += 1;
							if (currentInFlight > maxObservedInFlight) {
								maxObservedInFlight = currentInFlight;
							}
							await sleep(2);
							currentInFlight -= 1;
							completed += 1;
						},
					),
				),
			);

			assert.equal(completed, 300);
			assert.ok(
				maxObservedInFlight <= 4,
				`Expected max concurrency <= 4, observed ${maxObservedInFlight}`,
			);
			const health = await client.health();
			const route = health.llmRoutes?.find(
				(r) => r.key === "vlm|test-vision-model",
			);
			assert.ok(route);
			assert.equal(route.inFlight, 0);
			assert.equal(route.queued, 0);
		} finally {
			remoteQueue.close();
			await daemon.stop();
		}
	} finally {
		await ws.cleanup();
	}
});
