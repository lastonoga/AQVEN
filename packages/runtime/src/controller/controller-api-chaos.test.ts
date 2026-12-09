/**
 * End-to-end API + Unified Controller + Worker Pod chaos regression test (`$0` LLM spend):
 *  1. Fresh workspace boot (`enableController: true` before `.aqven/platform.db` exists)
 *  2. Mid-run `SIGKILL` (`kill -9`) on active Worker Pod while `/api/control/runs` polls
 *     continuously -> zero false orphan aborts during `running` or `crash_loop_backoff`,
 *     automatic Step-1 checkpoint recovery (`step1Executions === 1`)
 *  3. `SIGKILL` (`kill -9`) on the `aqven controller` daemon while `startApiServer` stays up ->
 *     `withApiController` transparently respawns daemon (`epoch` increments `1 -> 2`)
 *  4. Live `POST /api/runs/:id/stop` terminates controller-owned Worker Pod -> `status === "aborted"`.
 */
import assert from "node:assert/strict";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startApiServer } from "../api/server";
import { stopControllerIfRunning } from "./ensure-controller";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitForBoundRunId(
	baseUrl: string,
	launchId: string,
	initialRunId: string | null,
): Promise<string> {
	if (initialRunId) return initialRunId;
	for (let i = 0; i < 120; i++) {
		const res = (await fetch(`${baseUrl}/api/controller/jobs`).then((r) =>
			r.json(),
		)) as {
			jobs?: Array<{
				jobId: string;
				runId: string | null;
				error?: string | null;
			}>;
		};
		const job = res.jobs?.find((j) => j.jobId === launchId);
		if (job?.runId) return job.runId;
		await sleep(100);
	}
	throw new Error(`Timed out waiting for job ${launchId} to bind runId`);
}

test("live API + Controller + Worker Pod chaos: fresh DB boot, Worker SIGKILL checkpoint recovery under /api/control/runs polling, Controller SIGKILL self-heal, and POST /api/runs/:id/stop", async () => {
	const here = path.dirname(fileURLToPath(import.meta.url));
	const runtimeIndexPath = path.resolve(here, "../index.ts");
	const patternsIndexPath = path.resolve(
		here,
		"../../../patterns/src/index.ts",
	);
	const zodIndexPath = path.resolve(
		here,
		"../../../../node_modules/zod/index.js",
	);

	const ws = mkdtempSync(path.join(tmpdir(), "aqv-api-chaos-"));
	const probesDir = path.join(ws, "probes");
	const probeFolder = path.join(probesDir, "chaos-probe");
	const datasetsDir = path.join(ws, "datasets");
	const dbPath = path.join(ws, ".aqven", "platform.db");
	const dbUrl = `file:${dbPath}`;
	const traceLog = path.join(ws, "step-executions.log");
	const holdFile = path.join(ws, "hold-step2.flag");

	mkdirSync(probeFolder, { recursive: true });
	mkdirSync(datasetsDir, { recursive: true });
	// Deliberately do NOT create `platform.db` ahead of time — verifies fresh workspace boot!

	writeFileSync(path.join(datasetsDir, "ds.json"), JSON.stringify([{ x: 10 }]));
	writeFileSync(holdFile, "HOLD");

	writeFileSync(
		path.join(probeFolder, "probe.ts"),
		`
import { appendFileSync, existsSync } from "node:fs";
import { createWorkflowChain } from ${JSON.stringify(patternsIndexPath)};
import { z } from ${JSON.stringify(zodIndexPath)};
import { defineProbe } from ${JSON.stringify(runtimeIndexPath)};

const traceLog = ${JSON.stringify(traceLog)};
const holdFile = ${JSON.stringify(holdFile)};

export const probe = defineProbe({
	id: "chaos.probe",
	version: 1,
	prepareInput: async () => ({ seed: 21 }),
	build: () =>
		createWorkflowChain({
			id: "chaos.probe",
			name: "Chaos Recovery Probe",
			input: z.object({ seed: z.number() }),
			result: z.object({ answer: z.number() }),
		})
			.andThen({
				id: "step-1-checkpoint",
				execute: async ({ data }) => {
					appendFileSync(traceLog, "STEP1_EXEC\\n");
					return { doubled: data.seed * 2 };
				},
			})
			.andThen({
				id: "step-2-kill-window",
				execute: async ({ data }) => {
					appendFileSync(traceLog, \`STEP2_ENTER:\${process.pid}\\n\`);
					while (existsSync(holdFile)) {
						await new Promise((r) => setTimeout(r, 50));
					}
					appendFileSync(traceLog, \`STEP2_DONE:\${process.pid}\\n\`);
					return { answer: data.doubled + 100 };
				},
			}) as never,
});
`,
	);

	const api = await startApiServer({
		port: 0,
		probeDir: probesDir,
		dbUrl,
		cwd: ws,
		enableController: true,
	});
	const baseUrl = `http://127.0.0.1:${api.port}`;

	try {
		// 1. Fresh-workspace controller auto-start (epoch 1)
		const h1 = (await fetch(`${baseUrl}/api/controller/health`).then((r) =>
			r.json(),
		)) as {
			ok: boolean;
			pid: number;
			epoch: number;
		};
		assert.equal(h1.ok, true);
		assert.equal(h1.epoch, 1);

		// 2. Launch run #1 via POST /api/probes/chaos.probe/run
		const launch1Res = await fetch(`${baseUrl}/api/probes/chaos.probe/run`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				dataset: path.join(datasetsDir, "ds.json"),
				kind: "smoke",
			}),
		});
		assert.equal(launch1Res.status, 202);
		const launch1 = (await launch1Res.json()) as {
			launchId: string;
			pid: number;
			runId: string | null;
		};
		const run1Id = await waitForBoundRunId(
			baseUrl,
			launch1.launchId,
			launch1.runId,
		);

		let firstWorkerPid = 0;
		for (let i = 0; i < 80; i++) {
			const content = (() => {
				try {
					return readFileSync(traceLog, "utf8");
				} catch {
					return "";
				}
			})();
			const m = /STEP2_ENTER:(\d+)/.exec(content);
			if (m) {
				firstWorkerPid = Number(m[1]);
				break;
			}
			await sleep(50);
		}
		assert.ok(firstWorkerPid > 0, "Worker Pod did not enter step-2");

		const ctrlBeforeKill = (await fetch(`${baseUrl}/api/control/runs`).then(
			(r) => r.json(),
		)) as Array<{
			runId: string;
			ownership: string;
			alive: boolean;
			orphan: boolean;
			jobId?: string;
		}>;
		assert.equal(ctrlBeforeKill.length, 1);
		assert.equal(ctrlBeforeKill[0]?.ownership, "ui");
		assert.equal(ctrlBeforeKill[0]?.alive, true);
		assert.equal(ctrlBeforeKill[0]?.orphan, false);
		assert.equal(ctrlBeforeKill[0]?.jobId, launch1.launchId);

		// 3. Hard SIGKILL on active Worker Pod while polling /api/control/runs
		process.kill(firstWorkerPid, "SIGKILL");
		for (let i = 0; i < 4; i++) {
			const statuses = (await fetch(`${baseUrl}/api/control/runs`).then((r) =>
				r.json(),
			)) as Array<{ orphan: boolean }>;
			for (const st of statuses) {
				assert.equal(st.orphan, false);
			}
			await sleep(80);
		}
		rmSync(holdFile, { force: true });

		let finalRun1Status = "";
		let finalRun1Result: unknown = null;
		for (let i = 0; i < 100; i++) {
			const detail = (await fetch(`${baseUrl}/api/runs/${run1Id}`).then((r) =>
				r.json(),
			)) as { status: string };
			finalRun1Status = detail.status;
			if (
				detail.status === "done" ||
				detail.status === "error" ||
				detail.status === "aborted"
			) {
				finalRun1Result = await fetch(
					`${baseUrl}/api/runs/${run1Id}/result`,
				).then((r) => r.json());
				break;
			}
			await sleep(100);
		}
		assert.equal(finalRun1Status, "done");
		assert.deepEqual(finalRun1Result, { answer: 142 });
		const logLines = readFileSync(traceLog, "utf8").trim().split("\n");
		assert.equal(
			logLines.filter((l) => l === "STEP1_EXEC").length,
			1,
			"Step 1 must not re-execute on checkpoint recovery",
		);
		assert.equal(
			logLines.filter((l) => l.startsWith("STEP2_ENTER:")).length,
			2,
		);

		// 4. Hard SIGKILL on Controller Daemon while API server stays running:
		//    - Passive GET /api/controller/health honestly reports stopped (never auto-spawning on passive reads)
		//    - Active POST /api/controller/reconcile self-heals the singleton controller into epoch >= 2
		process.kill(h1.pid, "SIGKILL");
		await sleep(150);
		const passiveDown = (await fetch(`${baseUrl}/api/controller/health`).then(
			(r) => r.json(),
		)) as {
			ok: boolean;
			running: boolean;
		};
		assert.equal(passiveDown.ok, false);
		assert.equal(passiveDown.running, false);

		const reconRes = await fetch(`${baseUrl}/api/controller/reconcile`, {
			method: "POST",
		});
		assert.equal(reconRes.status, 200);

		const h2 = (await fetch(`${baseUrl}/api/controller/health`).then((r) =>
			r.json(),
		)) as {
			ok: boolean;
			pid: number;
			epoch: number;
		};
		assert.equal(h2.ok, true);
		assert.notEqual(h2.pid, h1.pid);
		assert.ok(
			h2.epoch >= 2,
			`Expected epoch >= 2 after SIGKILL self-heal, got ${h2.epoch}`,
		);

		// 5. Launch run #2 and cancel via POST /api/runs/:id/stop
		writeFileSync(holdFile, "HOLD_AGAIN");
		appendFileSync(traceLog, "---RUN2---\n");
		const launch2Res = await fetch(`${baseUrl}/api/probes/chaos.probe/run`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				dataset: path.join(datasetsDir, "ds.json"),
				kind: "smoke",
			}),
		});
		assert.equal(launch2Res.status, 202);
		const launch2 = (await launch2Res.json()) as {
			launchId: string;
			runId: string | null;
		};
		const run2Id = await waitForBoundRunId(
			baseUrl,
			launch2.launchId,
			launch2.runId,
		);

		for (let i = 0; i < 80; i++) {
			const afterSplit =
				readFileSync(traceLog, "utf8").split("---RUN2---")[1] ?? "";
			if (afterSplit.includes("STEP2_ENTER:")) break;
			await sleep(50);
		}
		const stopRes = await fetch(`${baseUrl}/api/runs/${run2Id}/stop`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{}",
		});
		assert.equal(stopRes.status, 200);

		let finalRun2Status = "";
		for (let i = 0; i < 80; i++) {
			const detail = (await fetch(`${baseUrl}/api/runs/${run2Id}`).then((r) =>
				r.json(),
			)) as { status: string };
			finalRun2Status = detail.status;
			if (
				detail.status === "aborted" ||
				detail.status === "error" ||
				detail.status === "done"
			) {
				break;
			}
			await sleep(100);
		}
		assert.equal(finalRun2Status, "aborted");

		// 6. Trigger on-demand diagnostic check & verify durable multi-epoch controller logs
		const checkRes = await fetch(`${baseUrl}/api/controller/reconcile`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{}",
		});
		assert.equal(checkRes.status, 200);
		const checkJson = (await checkRes.json()) as {
			ok: boolean;
			epoch: number;
			orphanedRunsCount: number;
			eventId: number | null;
		};
		assert.equal(checkJson.ok, true);
		assert.ok(
			checkJson.epoch >= 2,
			`Expected respawned controller epoch >= 2, got ${checkJson.epoch}`,
		);
		assert.equal(checkJson.orphanedRunsCount, 0);
		assert.ok(typeof checkJson.eventId === "number" && checkJson.eventId > 0);

		const logsRes = await fetch(
			`${baseUrl}/api/controller/logs?limit=100&includeFileTail=1`,
		);
		assert.equal(logsRes.status, 200);
		const logsJson = (await logsRes.json()) as {
			total: number;
			epochs: number[];
			items: Array<{ epoch: number; component: string; action: string }>;
		};
		assert.ok(logsJson.total >= 5);
		assert.ok(
			logsJson.epochs.includes(1) && logsJson.epochs[0] === checkJson.epoch,
			`Expected multi-epoch logs ending at epoch 1 and headed by ${checkJson.epoch}, got ${JSON.stringify(logsJson.epochs)}`,
		);
		assert.ok(
			logsJson.items.some(
				(e) => e.component === "worker" && e.action === "crash_backoff",
			),
			"Expected worker:crash_backoff log event to survive controller SIGKILL",
		);
		assert.ok(
			logsJson.items.some(
				(e) => e.component === "lease" && e.action === "takeover_acquired",
			),
			"Expected lease:takeover_acquired log event on epoch 2",
		);
		assert.ok(
			logsJson.items.some(
				(e) => e.component === "reconciler" && e.action === "diagnostic_check",
			),
			"Expected reconciler:diagnostic_check log event",
		);
	} finally {
		api.close();
		await stopControllerIfRunning({ workspaceRoot: ws, dbUrl }).catch(() => {});
		rmSync(ws, { recursive: true, force: true });
	}
});
