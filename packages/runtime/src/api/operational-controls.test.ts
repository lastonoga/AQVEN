import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createPlatformDb, createPlatformReadDb } from "@aqven/db";
import { Journal } from "@aqven/journal";
import { createWorkflowChain } from "@aqven/patterns";
import { z } from "zod";
import { batchCommand } from "../cli/commands/batch";
import { controllerCommand } from "../cli/commands/controller";
import { parseArgs } from "../cli/env";
import {
	ensureControllerRunning,
	readControllerStatus,
	stopControllerIfRunning,
} from "../controller/ensure-controller";
import { JobStore } from "../controller/job-store";
import { definePipeline } from "../pipeline";
import type {
	ControllerClientPort,
	OrchestratorJobSpec,
} from "../ports/controller-port";
import type { ProbeDefinition, ProbeEvaluateContext } from "../runtime";
import { type ApiContext, closeApiContext } from "./context";
import { currentProbeHash } from "./launch";
import { currentPipelineHash } from "./pipelines";
import { createApiApp } from "./routes";

function createTestProbe(options: {
	id: string;
	minScore?: number;
	withEvaluate?: boolean;
	goldenSet?: string;
}): ProbeDefinition {
	const wf = createWorkflowChain({
		id: options.id,
		name: options.id,
		input: z.object({ text: z.string() }).strict(),
		result: z.object({ score: z.number() }).strict(),
	}).andThen({
		id: "compute",
		execute: async () => ({ score: 0.8 }),
	});

	return {
		id: options.id,
		version: 1,
		sourceHash: `src-${options.id}`,
		workflow: wf,
		...(options.goldenSet ? { golden: { set: options.goldenSet } } : {}),
		...(options.withEvaluate !== false
			? {
					evaluate: async ({
						journal,
						runId,
						result,
					}: ProbeEvaluateContext) => {
						const score = Number(
							(result as { score?: unknown } | null)?.score ?? 0,
						);
						const minScore = options.minScore ?? 0.5;
						await journal.setMetric(runId, "quality_score", score);
						await journal.addCheck(
							runId,
							"score_gate",
							score >= minScore ? "passed" : "failed",
							{ score, minScore },
						);
					},
				}
			: {}),
	} as unknown as ProbeDefinition;
}

async function createIsolatedApiFixture(options?: {
	minScore?: number;
	stageWithEvaluate?: boolean;
	batchConfigured?: boolean;
	cancelCalls?: string[];
}) {
	const root = mkdtempSync(path.join(tmpdir(), "aqven-ops-controls-"));
	const dbPath = path.join(root, "platform.db");
	const dbUrl = `file:${dbPath}`;
	const datasetPath = path.join(root, "items.json");
	writeFileSync(
		datasetPath,
		JSON.stringify([
			{ id: "item-1", text: "alpha" },
			{ id: "item-2", text: "beta" },
			{ id: "item-3", text: "gamma" },
			{ id: "item-4", text: "delta" },
		]),
		"utf8",
	);

	const writer = await createPlatformDb(dbUrl);
	const readClient = await createPlatformReadDb(dbUrl);

	const probe = createTestProbe({
		id: "ops.stage",
		minScore: options?.minScore ?? 0.5,
		withEvaluate: options?.stageWithEvaluate ?? true,
		goldenSet: "ops-ref-set",
	});

	const pipeline = definePipeline({
		id: "ops.pipeline",
		version: 1,
		input: z.object({ id: z.string(), text: z.string() }).strict(),
		result: z.object({ score: z.number() }).strict(),
		prepareItems: async () => [
			{ key: "item-1", label: "Item 1", input: { id: "item-1", text: "a" } },
			{ key: "item-2", label: "Item 2", input: { id: "item-2", text: "b" } },
			{ key: "item-3", label: "Item 3", input: { id: "item-3", text: "c" } },
			{ key: "item-4", label: "Item 4", input: { id: "item-4", text: "d" } },
		],
		build: ({ chain }) =>
			chain.andProbe(probe, {
				id: "stage_one",
				adapt: ({ initialInput }) => ({ text: initialInput.text }),
			}),
		evaluate: async ({ journal, runId, result }) => {
			const score = Number((result as { score?: unknown } | null)?.score ?? 0);
			const minScore = options?.minScore ?? 0.5;
			await journal.setMetric(runId, "pipeline_score", score);
			await journal.addCheck(
				runId,
				"pipeline_gate",
				score >= minScore ? "passed" : "failed",
			);
		},
	});
	pipeline.sourceHash = "src-ops-pipeline";

	const probeHash = currentProbeHash(probe);
	const pipelineHash = currentPipelineHash(pipeline);
	await writer.batch(
		[
			{
				sql: "INSERT INTO definitions (hash, kind, id, version, content_json) VALUES (?, 'probe', ?, '1', '{}')",
				args: [probeHash, probe.id],
			},
			{
				sql: "INSERT INTO definitions (hash, kind, id, version, content_json) VALUES (?, 'pipeline', ?, '1', '{}')",
				args: [pipelineHash, pipeline.id],
			},
		],
		"write",
	);

	const cancelCalls = options?.cancelCalls ?? [];
	const config = options?.batchConfigured
		? {
				batch: {
					defaultTransport: "mock-batch",
					transports: {
						"mock-batch": {
							id: "mock-batch",
							submitBatch: async () => ({
								externalBatchId: "ext-1",
								endpoint: "/v1/batches",
								batchModelId: "test-model",
							}),
							pollBatch: async () => ({ status: "in_progress" as const }),
							fetchResults: async () => [],
							cancelBatch: async (extId: string) => {
								cancelCalls.push(extId);
							},
						},
					},
				},
			}
		: undefined;

	const ctx: ApiContext = {
		client: readClient,
		probes: new Map([[probe.id, { definition: probe, dir: "ops-stage" }]]),
		probeErrors: [],
		pipelines: new Map([
			[
				pipeline.id,
				{
					definition: pipeline,
					dir: "ops-pipeline",
					filePath: path.join(root, "pipeline.ts"),
				},
			],
		]),
		pipelineErrors: [],
		pipelineDir: root,
		config: config as unknown as ApiContext["config"],
		probeDir: root,
		dbUrl,
		cwd: root,
		controllerEnabled: true,
	};
	const app = createApiApp(ctx);

	return {
		root,
		dbUrl,
		datasetPath,
		writer,
		ctx,
		app,
		probe,
		probeHash,
		pipeline,
		pipelineHash,
		cancelCalls,
		cleanup: async () => {
			await stopControllerIfRunning({ workspaceRoot: root, dbUrl }).catch(
				() => {},
			);
			closeApiContext(ctx);
			writer.close();
			rmSync(root, { recursive: true, force: true });
		},
	};
}

test("passive GET /api/controller/health and /api/controller/jobs NEVER auto-spawn daemon; lifecycle & job desired-state endpoints work in isolated temp workspace", async () => {
	const f = await createIsolatedApiFixture();
	try {
		// 1. Passive GETs when stopped must NOT spawn a daemon
		const healthRes = await f.app.request("/api/controller/health");
		assert.equal(healthRes.status, 200);
		const healthBody = (await healthRes.json()) as {
			ok: boolean;
			running: boolean;
		};
		assert.equal(healthBody.ok, false);
		assert.equal(healthBody.running, false);

		const jobsRes = await f.app.request("/api/controller/jobs?activeOnly=1");
		assert.equal(jobsRes.status, 200);
		const jobsBody = (await jobsRes.json()) as { jobs: unknown[] };
		assert.deepEqual(jobsBody.jobs, []);

		const afterPassiveCheck = await readControllerStatus({
			workspaceRoot: f.root,
			dbUrl: f.dbUrl,
		});
		assert.equal(afterPassiveCheck.running, false);
		assert.equal(afterPassiveCheck.info, null);

		// 2. Job desired-state fallback via SQLite JobStore while controller is stopped
		const store = new JobStore(f.writer);
		const createdJob = await store.createJob({
			spec: {
				kind: "probe_run",
				probeId: f.probe.id,
				datasetRef: f.datasetPath,
				runKind: "smoke",
			},
		});

		const badStateRes = await f.app.request(
			`/api/controller/jobs/${createdJob.jobId}/desired-state`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ desiredState: "invalid_state" }),
			},
		);
		assert.equal(badStateRes.status, 400);

		const pauseRes = await f.app.request(
			`/api/controller/jobs/${createdJob.jobId.slice(0, 8)}/desired-state`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ desiredState: "paused" }),
			},
		);
		assert.equal(pauseRes.status, 200);
		const pausedBody = (await pauseRes.json()) as {
			jobId: string;
			desiredState: string;
			updatedJobIds: string[];
		};
		assert.equal(pausedBody.jobId, createdJob.jobId);
		assert.equal(pausedBody.desiredState, "paused");
		assert.deepEqual(pausedBody.updatedJobIds, [createdJob.jobId]);

		const stillStopped = await readControllerStatus({
			workspaceRoot: f.root,
			dbUrl: f.dbUrl,
		});
		assert.equal(stillStopped.running, false);

		const cancelRes = await f.app.request(
			`/api/controller/jobs/${createdJob.jobId}/desired-state`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ desiredState: "cancelled" }),
			},
		);
		assert.equal(cancelRes.status, 200);
		const afterCancel = await store.getJob(createdJob.jobId);
		assert.equal(afterCancel?.phase, "cancelled");

		// 3. Explicit lifecycle start -> passive health sees running -> restart -> stop
		const startRes = await f.app.request("/api/controller/start", {
			method: "POST",
		});
		assert.equal(startRes.status, 200);
		const started = (await startRes.json()) as {
			action: string;
			running: boolean;
			pid: number;
			epoch: number;
		};
		assert.equal(started.action, "start");
		assert.equal(started.running, true);
		assert.ok(started.pid > 0);

		const liveHealth = (await (
			await f.app.request("/api/controller/health")
		).json()) as { ok: boolean; pid: number };
		assert.equal(liveHealth.ok, true);
		assert.equal(liveHealth.pid, started.pid);

		const restartRes = await f.app.request("/api/controller/restart", {
			method: "POST",
		});
		assert.equal(restartRes.status, 200);
		const restarted = (await restartRes.json()) as {
			action: string;
			running: boolean;
			epoch: number;
		};
		assert.equal(restarted.action, "restart");
		assert.equal(restarted.running, true);
		assert.ok(restarted.epoch >= started.epoch);

		const stopRes = await f.app.request("/api/controller/stop", {
			method: "POST",
		});
		assert.equal(stopRes.status, 200);
		const stopped = (await stopRes.json()) as {
			action: string;
			running: boolean;
		};
		assert.equal(stopped.action, "stop");
		assert.equal(stopped.running, false);

		// Passive health poll after stop must NOT respawn it
		const postStopHealth = (await (
			await f.app.request("/api/controller/health")
		).json()) as { ok: boolean; running: boolean };
		assert.equal(postStopHealth.ok, false);
		assert.equal(postStopHealth.running, false);
		assert.equal(
			(await ensureControllerRunning) !== undefined &&
				(
					await readControllerStatus({
						workspaceRoot: f.root,
						dbUrl: f.dbUrl,
					})
				).running,
			false,
		);
	} finally {
		await f.cleanup();
	}
});

test("pipeline validation projection, acceptance, launch gates (smoke/acceptance/batch-readiness/confirmBatch), and stop campaign", async () => {
	const cancelCalls: string[] = [];
	const f = await createIsolatedApiFixture({
		stageWithEvaluate: false,
		batchConfigured: false,
		cancelCalls,
	});
	try {
		// 1. PipelineDetail projects validation warnings when stage lacks evaluate
		const detailRes = await f.app.request(`/api/pipelines/${f.pipeline.id}`);
		assert.equal(detailRes.status, 200);
		const detail = (await detailRes.json()) as {
			hash: string;
			validation?: { warnings: Array<{ code: string }> };
		};
		assert.equal(detail.hash, f.pipelineHash);
		assert.ok(
			detail.validation?.warnings.some(
				(w) => w.code === "PIPELINE_STAGE_NO_EVALUATE",
			),
		);

		// Inject a fake controller client so launch tests never spawn worker pods
		const submittedSpecs: OrchestratorJobSpec[] = [];
		const cancelledPipelineRunIds: string[] = [];
		f.ctx.controller = {
			submitJob: async (spec: OrchestratorJobSpec) => {
				submittedSpecs.push(spec);
				return {
					jobId: `job-${submittedSpecs.length}`,
					job: {
						jobId: `job-${submittedSpecs.length}`,
						parentJobId: null,
						kind: spec.kind,
						desiredState: "running",
						targetId: f.pipeline.id,
						expectedHash: f.pipelineHash,
						phase: "running",
						runId: null,
						matrixId: null,
						pipelineRunId: `pr-launched-${submittedSpecs.length}`,
						itemKey: null,
						stageId: null,
						workerPid: 99999,
						workerGeneration: 1,
						crashCount: 0,
						maxCrashes: 5,
						nextRetryAt: null,
						error: null,
						createdAt: new Date().toISOString(),
						updatedAt: new Date().toISOString(),
						startedAt: new Date().toISOString(),
						finishedAt: null,
					},
				};
			},
			getJob: async (jobId: string) => ({
				jobId,
				parentJobId: null,
				kind: "pipeline_run",
				desiredState: "running",
				targetId: f.pipeline.id,
				expectedHash: f.pipelineHash,
				phase: "running",
				runId: null,
				matrixId: null,
				pipelineRunId: "pr-launched-1",
				itemKey: null,
				stageId: null,
				workerPid: 99999,
				workerGeneration: 1,
				crashCount: 0,
				maxCrashes: 5,
				nextRetryAt: null,
				error: null,
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				startedAt: new Date().toISOString(),
				finishedAt: null,
			}),
			setDesiredState: async (targetId: string) => {
				cancelledPipelineRunIds.push(targetId);
				return { updatedJobIds: ["job-stop-1"] };
			},
			close: () => {},
		} as unknown as ApiContext["controller"] &
			ControllerClientPort as ApiContext["controller"];

		// 2. Smoke run rejects batchMode !== "none" (400)
		const badSmokeBatch = await f.app.request(
			`/api/pipelines/${f.pipeline.id}/run`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					dataset: f.datasetPath,
					kind: "smoke",
					batchMode: "detach",
				}),
			},
		);
		assert.equal(badSmokeBatch.status, 400);
		assert.equal(submittedSpecs.length, 0);

		// 3. Full run blocked by smoke gate (403) before any done smoke
		const blockedSmokeGate = await f.app.request(
			`/api/pipelines/${f.pipeline.id}/run`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					dataset: f.datasetPath,
					kind: "full",
				}),
			},
		);
		assert.equal(blockedSmokeGate.status, 403);
		assert.equal(
			((await blockedSmokeGate.json()) as { gate: string }).gate,
			"smoke",
		);

		// 4. Seed a done smoke pipeline_run, check GET /acceptance, verify acceptance gate (403)
		await f.writer.execute({
			sql: `INSERT INTO pipeline_runs (
			        pipeline_run_id, pipeline_hash, pipeline_id, kind, status,
			        dataset_ref, mode, on_check_fail, concurrency, items_total,
			        stats_json, started_at, finished_at
			      ) VALUES (?, ?, ?, 'smoke', 'done', ?, 'settle', 'block', 2, 2, ?, '2026-12-09T05:00:00.000Z', '2026-12-09T05:01:00.000Z')`,
			args: [
				"pr-smoke-1",
				f.pipelineHash,
				f.pipeline.id,
				f.datasetPath,
				JSON.stringify({ costUsd: 0.24, counts: { done: 2 } }),
			],
		});

		const accBefore = (await (
			await f.app.request(
				`/api/pipelines/${f.pipeline.id}/acceptance?dataset=${encodeURIComponent(f.datasetPath)}`,
			)
		).json()) as {
			accepted: boolean;
			datasetItemsTotal: number;
			latestSmoke: {
				pipelineRunId: string;
				costUsd: number;
				itemsTotal: number;
			};
		};
		assert.equal(accBefore.accepted, false);
		assert.equal(accBefore.datasetItemsTotal, 4);
		assert.equal(accBefore.latestSmoke.pipelineRunId, "pr-smoke-1");
		assert.equal(accBefore.latestSmoke.costUsd, 0.24);

		const blockedAccGate = await f.app.request(
			`/api/pipelines/${f.pipeline.id}/run`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					dataset: f.datasetPath,
					kind: "full",
				}),
			},
		);
		assert.equal(blockedAccGate.status, 403);
		assert.equal(
			((await blockedAccGate.json()) as { gate: string }).gate,
			"acceptance",
		);

		// 5. Record pipeline smoke acceptance (201)
		const acceptRes = await f.app.request(
			`/api/pipelines/${f.pipeline.id}/accept`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					dataset: f.datasetPath,
					reviewer: "lead-reviewer",
					rationale: "Stage outputs verified clean",
				}),
			},
		);
		assert.equal(acceptRes.status, 201);

		// 6. Async batch rejected with 400 when batch transport is unconfigured
		const notBatchReadyRes = await f.app.request(
			`/api/pipelines/${f.pipeline.id}/run`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					dataset: f.datasetPath,
					kind: "full",
					batchMode: "detach",
					confirmBatch: true,
				}),
			},
		);
		assert.equal(notBatchReadyRes.status, 400);

		// Configure batch transport & verify confirmBatch gate (400 when missing, 202 when confirmed)
		f.ctx.config = {
			batch: {
				defaultTransport: "mock-batch",
				transports: {
					"mock-batch": {
						id: "mock-batch",
						submitBatch: async () => ({
							externalBatchId: "ext-1",
							endpoint: "/v1/batches",
							batchModelId: "test-model",
						}),
						pollBatch: async () => ({ status: "in_progress" as const }),
						fetchResults: async () => [],
						cancelBatch: async (extId: string) => {
							cancelCalls.push(extId);
						},
					},
				},
			},
		} as unknown as ApiContext["config"];

		const unconfirmedBatchRes = await f.app.request(
			`/api/pipelines/${f.pipeline.id}/run`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					dataset: f.datasetPath,
					kind: "full",
					batchMode: "detach",
					confirmBatch: false,
				}),
			},
		);
		assert.equal(unconfirmedBatchRes.status, 400);

		const launchedRes = await f.app.request(
			`/api/pipelines/${f.pipeline.id}/run`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					dataset: f.datasetPath,
					kind: "full",
					batchMode: "detach",
					confirmBatch: true,
					mode: "fail_fast",
					onCheckFail: "suspend",
					only: ["item-1", "item-2"],
				}),
			},
		);
		assert.equal(launchedRes.status, 202);
		const launchedBody = (await launchedRes.json()) as {
			jobId: string;
			pipelineRunId: string;
			batchMode: string;
		};
		assert.equal(launchedBody.jobId, "job-1");
		assert.equal(launchedBody.pipelineRunId, "pr-launched-1");
		assert.equal(launchedBody.batchMode, "detach");
		assert.equal(submittedSpecs.length, 1);
		const spec0 = submittedSpecs[0];
		assert.equal(spec0?.kind, "pipeline_run");
		if (spec0?.kind === "pipeline_run") {
			assert.equal(spec0.mode, "fail_fast");
			assert.equal(spec0.onCheckFail, "suspend");
			assert.deepEqual(spec0.only, ["item-1", "item-2"]);
		}

		// 7. POST /api/pipeline-runs/:id/stop cancels controller jobs, active remote batches, and running item leases
		await f.writer.batch(
			[
				{
					sql: `INSERT INTO pipeline_runs (
					        pipeline_run_id, pipeline_hash, pipeline_id, kind, status,
					        dataset_ref, mode, on_check_fail, concurrency, items_total
					      ) VALUES ('pr-live-1', ?, ?, 'full', 'waiting_batch', ?, 'settle', 'block', 2, 2)`,
					args: [f.pipelineHash, f.pipeline.id, f.datasetPath],
				},
				{
					sql: `INSERT INTO runs (
					        run_id, probe_hash, probe_id, kind, status, dataset_ref,
					        input_hash, pipeline_run_id, pipeline_id, item_key, item_label,
					        suspend_json, resolved_policy_json
					      ) VALUES ('run-item-live', ?, ?, 'full', 'suspended', ?, 'ih', 'pr-live-1', ?, 'item-1', 'Item 1', '{"reasonCode":"waiting_batch"}', '{}')`,
					args: [f.pipelineHash, f.pipeline.id, f.datasetPath, f.pipeline.id],
				},
				{
					sql: `INSERT INTO pipeline_stage_results (
					        pipeline_run_id, run_id, item_key, stage_id, node_kind, probe_id, status
					      ) VALUES ('pr-live-1', 'run-item-live', 'item-1', 'stage_one', 'probe', ?, 'waiting_batch')`,
					args: [f.probe.id],
				},
				{
					sql: `INSERT INTO batch_jobs (
					        batch_job_id, pipeline_run_id, pipeline_id, stage_id, wave_index,
					        transport_id, external_batch_id, endpoint, model_requested, batch_model_id,
					        status, total_requests
					      ) VALUES ('bj-live-1', 'pr-live-1', ?, 'stage_one', 1, 'mock-batch', 'ext-batch-99', '/v1/batches', 'm1', 'm1', 'in_progress', 2)`,
					args: [f.pipeline.id],
				},
			],
			"write",
		);

		const stopCampaignRes = await f.app.request(
			"/api/pipeline-runs/pr-live-1/stop",
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ cancelActiveBatches: true }),
			},
		);
		assert.equal(stopCampaignRes.status, 200);
		const stopBody = (await stopCampaignRes.json()) as {
			status: string;
			cancelledJobs: number;
			cancelledBatches: number;
			abortedRuns: number;
		};
		assert.equal(stopBody.status, "aborted");
		assert.equal(stopBody.cancelledJobs, 1);
		assert.equal(stopBody.cancelledBatches, 1);
		assert.equal(stopBody.abortedRuns, 1);
		assert.deepEqual(cancelCalls, ["ext-batch-99"]);
		assert.deepEqual(cancelledPipelineRunIds, ["pr-live-1"]);
	} finally {
		await f.cleanup();
	}
});

test("$0 evaluation recompute (run / probe / pipeline-run), human run notes, and draft golden set goldenId approval", async () => {
	const f = await createIsolatedApiFixture({ minScore: 0.5 });
	try {
		const journal = new Journal(f.writer, {
			blobsDir: path.join(f.root, ".aqven", "blobs"),
		});

		// 1. Standalone run initially marked error ("checks failed: score_gate") with persisted result { score: 0.8 }
		await f.writer.execute({
			sql: `INSERT INTO runs (
			        run_id, probe_hash, probe_id, kind, status, dataset_ref,
			        input_hash, resolved_policy_json, error, stats_json,
			        started_at, finished_at
			      ) VALUES ('run-standalone-1', ?, ?, 'smoke', 'error', ?, 'ih', '{}', 'checks failed: score_gate', '{}', '2026-12-09T06:00:00.000Z', '2026-12-09T06:00:05.000Z')`,
			args: [f.probeHash, f.probe.id, f.datasetPath],
		});
		await journal.addArtifact("run-standalone-1", "result", { score: 0.8 });
		await journal.addCheck("run-standalone-1", "score_gate", "failed");

		const runRecompRes = await f.app.request(
			"/api/runs/run-standalone-1/evaluate/recompute",
			{ method: "POST" },
		);
		assert.equal(runRecompRes.status, 200);
		const runRecompBody = (await runRecompRes.json()) as {
			scope: string;
			recomputedRuns: number;
			promotedRuns: number;
		};
		assert.equal(runRecompBody.scope, "run");
		assert.equal(runRecompBody.recomputedRuns, 1);
		assert.equal(runRecompBody.promotedRuns, 1);

		const promotedRow = (
			await f.writer.execute(
				"SELECT status, error FROM runs WHERE run_id = 'run-standalone-1'",
			)
		).rows[0];
		assert.equal(String(promotedRow?.status), "done");
		assert.equal(promotedRow?.error, null);

		// 2. Probe-level $0 recompute
		const probeRecompRes = await f.app.request(
			`/api/probes/${f.probe.id}/evaluate/recompute`,
			{ method: "POST" },
		);
		assert.equal(probeRecompRes.status, 200);
		const probeRecompBody = (await probeRecompRes.json()) as {
			scope: string;
			recomputedRuns: number;
		};
		assert.equal(probeRecompBody.scope, "probe");
		assert.equal(probeRecompBody.recomputedRuns, 1);

		// 3. Pipeline-run $0 recompute re-evaluates completed stage checks/metrics from hydrated steps AND item runs
		await f.writer.batch(
			[
				{
					sql: `INSERT INTO pipeline_runs (
					        pipeline_run_id, pipeline_hash, pipeline_id, kind, status,
					        dataset_ref, mode, on_check_fail, concurrency, items_total,
					        started_at, finished_at
					      ) VALUES ('pr-eval-1', ?, ?, 'smoke', 'error', ?, 'settle', 'block', 1, 1, '2026-12-09T06:05:00.000Z', '2026-12-09T06:05:10.000Z')`,
					args: [f.pipelineHash, f.pipeline.id, f.datasetPath],
				},
				{
					sql: `INSERT INTO runs (
					        run_id, probe_hash, probe_id, kind, status, dataset_ref,
					        input_hash, pipeline_run_id, pipeline_id, item_key, item_label,
					        resolved_policy_json, error, stats_json, started_at, finished_at
					      ) VALUES ('run-pipe-item-1', ?, ?, 'smoke', 'error', ?, 'ih', 'pr-eval-1', ?, 'item-1', 'Item 1', '{}', 'checks failed: pipeline_gate', '{}', '2026-12-09T06:05:00.000Z', '2026-12-09T06:05:10.000Z')`,
					args: [f.pipelineHash, f.pipeline.id, f.datasetPath, f.pipeline.id],
				},
				{
					sql: `INSERT INTO steps (
					        step_row_id, run_id, step_id, step_type, status, input_json, output_json
					      ) VALUES ('sr-1', 'run-pipe-item-1', 'stage_one', 'func', 'success', '{"text":"a"}', '{"score":0.85}')`,
					args: [],
				},
				{
					sql: `INSERT INTO pipeline_stage_results (
					        pipeline_run_id, run_id, item_key, stage_id, node_kind, probe_id,
					        status, checks_json, metrics_json
					      ) VALUES ('pr-eval-1', 'run-pipe-item-1', 'item-1', 'stage_one', 'probe', ?, 'blocked', '[{"name":"score_gate","status":"failed"}]', '{"quality_score":0.1}')`,
					args: [f.probe.id],
				},
			],
			"write",
		);
		await journal.addArtifact("run-pipe-item-1", "result", { score: 0.85 });

		const pipeRecompRes = await f.app.request(
			"/api/pipeline-runs/pr-eval-1/evaluate/recompute",
			{ method: "POST" },
		);
		assert.equal(pipeRecompRes.status, 200);
		const pipeRecompBody = (await pipeRecompRes.json()) as {
			scope: string;
			recomputedRuns: number;
			recomputedStages: number;
			promotedRuns: number;
		};
		assert.equal(pipeRecompBody.scope, "pipeline_run");
		assert.equal(pipeRecompBody.recomputedStages, 1);
		assert.equal(pipeRecompBody.recomputedRuns, 1);
		assert.equal(pipeRecompBody.promotedRuns, 1);

		const stageAfter = (
			await f.writer.execute(
				"SELECT status, metrics_json FROM pipeline_stage_results WHERE run_id = 'run-pipe-item-1' AND stage_id = 'stage_one'",
			)
		).rows[0];
		assert.equal(String(stageAfter?.status), "done");
		assert.deepEqual(JSON.parse(String(stageAfter?.metrics_json)), {
			quality_score: 0.85,
		});

		const headerAfter = (
			await f.writer.execute(
				"SELECT status FROM pipeline_runs WHERE pipeline_run_id = 'pr-eval-1'",
			)
		).rows[0];
		assert.equal(String(headerAfter?.status), "done");

		// 4. POST /api/runs/:id/notes records human note (201) and rejects blank text (400)
		const emptyNoteRes = await f.app.request(
			"/api/runs/run-standalone-1/notes",
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ text: "   " }),
			},
		);
		assert.equal(emptyNoteRes.status, 400);

		const noteRes = await f.app.request("/api/runs/run-standalone-1/notes", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				text: "Verified threshold adjustment fixed check failure without LLM tokens.",
			}),
		});
		assert.equal(noteRes.status, 201);
		const noteBody = (await noteRes.json()) as {
			kind: string;
			text: string;
		};
		assert.equal(noteBody.kind, "human");

		const runDetail = (await (
			await f.app.request("/api/runs/run-standalone-1")
		).json()) as { notes: Array<{ kind: string; text: string }> };
		assert.ok(
			runDetail.notes.some(
				(n) =>
					n.kind === "human" &&
					n.text.includes("Verified threshold adjustment"),
			),
		);

		// 5. GoldenBinding exposes goldenId & draft status for draft journal sets -> POST /api/golden-sets/:id/approve
		await f.writer.batch(
			[
				{
					sql: "INSERT INTO golden_sets (golden_id, name, version, status) VALUES ('gs-ops-draft-1', 'ops-ref-set', 1, 'draft')",
					args: [],
				},
				{
					sql: `INSERT INTO golden_items (golden_id, item_key, payload_json) VALUES ('gs-ops-draft-1', 'k1', '{"score":0.8}')`,
					args: [],
				},
			],
			"write",
		);
		const draftBinding = (await (
			await f.app.request(`/api/probes/${f.probe.id}/golden`)
		).json()) as {
			bound: boolean;
			kind: string;
			goldenId?: string;
			status?: string;
			itemsCount?: number;
		};
		assert.equal(draftBinding.bound, true);
		assert.equal(draftBinding.kind, "set");
		assert.equal(draftBinding.goldenId, "gs-ops-draft-1");
		assert.equal(draftBinding.status, "draft");
		assert.equal(draftBinding.itemsCount, 1);

		const approveSetRes = await f.app.request(
			`/api/golden-sets/${draftBinding.goldenId}/approve`,
			{ method: "POST" },
		);
		assert.equal(approveSetRes.status, 200);

		const approvedBinding = (await (
			await f.app.request(`/api/probes/${f.probe.id}/golden`)
		).json()) as { goldenId?: string; status?: string };
		assert.equal(approvedBinding.goldenId, "gs-ops-draft-1");
		assert.equal(approvedBinding.status, "approved");
	} finally {
		await f.cleanup();
	}
});

test("passive stopped-controller watchdog alerts, POST /api/controller/jobs/:id/retry, >24h can_retry=1 batch notifications, c0b1a8ca deduplicated bulk recovery, campaign pause/resume/stop, and matrix/pipeline run actions", async () => {
	const submittedRemoteBatches: Array<{
		batchJobId: string;
		requestCount: number;
	}> = [];
	const f = await createIsolatedApiFixture({ batchConfigured: false });
	try {
		// Disable auto-spawn initially to test passive stopped-controller diagnostics & SQLite fallbacks
		f.ctx.controllerEnabled = false;

		// 1. Passive stopped-controller health is "stopped" when idle, then flips to "critical" with
		//    `controller_stopped_with_active_work` when an active job exists in SQLite!
		const idleHealth = (await (
			await f.app.request("/api/controller/health")
		).json()) as {
			ok: boolean;
			running: boolean;
			healthState: string;
			alerts: Array<{ code: string }>;
		};
		assert.equal(idleHealth.ok, false);
		assert.equal(idleHealth.running, false);
		assert.equal(idleHealth.healthState, "stopped");
		assert.deepEqual(idleHealth.alerts, []);

		const store = new JobStore(f.writer);
		const crashedJob = await store.createJob({
			spec: {
				kind: "probe_run",
				probeId: f.probe.id,
				datasetRef: f.datasetPath,
				runKind: "smoke",
			},
		});
		await store.transitionToCrashBackoff(crashedJob.jobId, {
			exitCode: 1,
			exitSignal: null,
			reason: "worker died during network drop",
		});

		const stoppedWithWorkHealth = (await (
			await f.app.request("/api/controller/health")
		).json()) as {
			ok: boolean;
			running: boolean;
			healthState: string;
			alerts: Array<{ code: string; severity: string }>;
		};
		assert.equal(stoppedWithWorkHealth.ok, false);
		assert.equal(stoppedWithWorkHealth.running, false);
		assert.equal(stoppedWithWorkHealth.healthState, "critical");
		assert.ok(
			stoppedWithWorkHealth.alerts.some(
				(a) => a.code === "controller_stopped_with_active_work",
			),
		);
		assert.ok(
			stoppedWithWorkHealth.alerts.some(
				(a) => a.code === "job_crash_loop_backoff",
			),
		);

		// POST /api/controller/jobs/:id/retry resets failed/crash_loop_backoff job to pending + crashCount=0
		const retryJobRes = await f.app.request(
			`/api/controller/jobs/${crashedJob.jobId.slice(0, 8)}/retry`,
			{ method: "POST" },
		);
		assert.equal(retryJobRes.status, 200);
		const retriedJobBody = (await retryJobRes.json()) as {
			jobId: string;
			phase: string;
			desiredState: string;
			crashCount: number;
			error: string | null;
		};
		assert.equal(retriedJobBody.jobId, crashedJob.jobId);
		assert.equal(retriedJobBody.phase, "pending");
		assert.equal(retriedJobBody.desiredState, "running");
		assert.equal(retriedJobBody.crashCount, 0);
		assert.equal(retriedJobBody.error, null);

		// 2. Seed campaign `pr-c0b1a8ca` with:
		//    - 1 old (>48h) settled completed batch (should drop from 24h notifications)
		//    - 13 duplicate failed waves (w=4..16, >48h old, can_retry=1) for the SAME 2 requests
		//    - 2 orphaned `submitting` waves (w=2, w=17, external_batch_id IS NULL) for the SAME 2 requests
		const oldIso = new Date(Date.now() - 48 * 60 * 60 * 1_000).toISOString();
		await f.writer.batch(
			[
				{
					sql: `INSERT INTO pipeline_runs (
					        pipeline_run_id, pipeline_hash, pipeline_id, kind, status,
					        dataset_ref, mode, on_check_fail, concurrency, items_total, started_at
					      ) VALUES ('pr-c0b1a8ca', ?, ?, 'full', 'waiting_batch', ?, 'settle', 'block', 2, 2, ?)`,
					args: [f.pipelineHash, f.pipeline.id, f.datasetPath, oldIso],
				},
				{
					sql: `INSERT INTO runs (
					        run_id, probe_hash, probe_id, kind, status, dataset_ref,
					        input_hash, pipeline_run_id, pipeline_id, item_key, item_label,
					        suspend_json, resolved_policy_json, started_at
					      ) VALUES
					        ('run-c0-1', ?, ?, 'full', 'suspended', ?, 'ih1', 'pr-c0b1a8ca', ?, 'item-1', 'Item 1', '{"reasonCode":"waiting_batch"}', '{}', ?),
					        ('run-c0-2', ?, ?, 'full', 'suspended', ?, 'ih2', 'pr-c0b1a8ca', ?, 'item-2', 'Item 2', '{"reasonCode":"waiting_batch"}', '{}', ?)`,
					args: [
						f.pipelineHash,
						f.pipeline.id,
						f.datasetPath,
						f.pipeline.id,
						oldIso,
						f.pipelineHash,
						f.pipeline.id,
						f.datasetPath,
						f.pipeline.id,
						oldIso,
					],
				},
				{
					sql: `INSERT INTO pipeline_stage_results (
					        pipeline_run_id, run_id, item_key, stage_id, node_kind, probe_id, status, started_at
					      ) VALUES
					        ('pr-c0b1a8ca', 'run-c0-1', 'item-1', 'stage_one', 'probe', ?, 'waiting_batch', ?),
					        ('pr-c0b1a8ca', 'run-c0-2', 'item-2', 'stage_one', 'probe', ?, 'waiting_batch', ?)`,
					args: [f.probe.id, oldIso, f.probe.id, oldIso],
				},
				// >48h settled completed batch (must NOT appear in 24h notifications)
				{
					sql: `INSERT INTO batch_jobs (
					        batch_job_id, pipeline_run_id, pipeline_id, stage_id, wave_index,
					        transport_id, external_batch_id, endpoint, model_requested, batch_model_id,
					        status, total_requests, completed_requests, created_at, completed_at
					      ) VALUES ('bj-old-settled', 'pr-c0b1a8ca', ?, 'stage_zero', 1, 'mock-batch', 'ext-done', '/v1/batches', 'm1', 'm1', 'completed', 2, 2, ?, ?)`,
					args: [f.pipeline.id, oldIso, oldIso],
				},
			],
			"write",
		);

		// Insert 13 duplicate failed waves (w=4..16, >48h old!) for the SAME 2 requests (run-c0-1, run-c0-2)
		for (let w = 4; w <= 16; w += 1) {
			const bjobId = `bj-failed-w${w}`;
			await f.writer.batch(
				[
					{
						sql: `INSERT INTO batch_jobs (
						        batch_job_id, pipeline_run_id, pipeline_id, stage_id, wave_index,
						        transport_id, endpoint, model_requested, batch_model_id,
						        status, total_requests, failed_requests, error, created_at, completed_at
						      ) VALUES (?, 'pr-c0b1a8ca', ?, 'stage_one', ?, 'mock-batch', '/v1/batches', 'm1', 'm1', 'failed', 2, 2, 'TypeError: fetch failed', ?, ?)`,
						args: [bjobId, f.pipeline.id, w, oldIso, oldIso],
					},
					{
						sql: `INSERT INTO batch_job_items (
						        batch_job_id, custom_id, pipeline_run_id, run_id, item_key,
						        stage_id, request_hash, model_requested, status, request_json, created_at, completed_at
						      ) VALUES
						        (?, 'req_0_aaaa11112222', 'pr-c0b1a8ca', 'run-c0-1', 'item-1', 'stage_one', 'aaaa111122223333', 'm1', 'failed', '{"messages":[{"role":"user","content":"a"}]}', ?, ?),
						        (?, 'req_1_bbbb11112222', 'pr-c0b1a8ca', 'run-c0-2', 'item-2', 'stage_one', 'bbbb111122223333', 'm1', 'failed', '{"messages":[{"role":"user","content":"b"}]}', ?, ?)`,
						args: [bjobId, oldIso, oldIso, bjobId, oldIso, oldIso],
					},
				],
				"write",
			);
		}

		// Verify GET /api/batches/notifications BEFORE adding open `submitting` waves:
		// All 13 >48h failed batches have `canRetry: true` and are retained despite >24h age,
		// while `bj-old-settled` (>48h completed) is excluded!
		const notifBefore = (await (
			await f.app.request("/api/batches/notifications")
		).json()) as {
			totalActive: number;
			items: Array<{ batchJobId: string; status: string; canRetry?: boolean }>;
		};
		assert.equal(notifBefore.totalActive, 0);
		assert.equal(
			notifBefore.items.some((b) => b.batchJobId === "bj-old-settled"),
			false,
		);
		const failedNotifs = notifBefore.items.filter((b) =>
			b.batchJobId.startsWith("bj-failed-w"),
		);
		assert.equal(failedNotifs.length, 13);
		assert.ok(failedNotifs.every((b) => b.canRetry === true));

		// Now add the 2 orphaned `submitting` waves (`w=2` and `w=17`, `external_batch_id = NULL`) for the SAME 2 requests
		for (const w of [2, 17]) {
			const bjobId = `bj-submitting-w${w}`;
			await f.writer.batch(
				[
					{
						sql: `INSERT INTO batch_jobs (
						        batch_job_id, pipeline_run_id, pipeline_id, stage_id, wave_index,
						        transport_id, endpoint, model_requested, batch_model_id,
						        status, total_requests, created_at
						      ) VALUES (?, 'pr-c0b1a8ca', ?, 'stage_one', ?, 'mock-batch', '/v1/batches', 'm1', 'm1', 'submitting', 2, ?)`,
						args: [bjobId, f.pipeline.id, w, oldIso],
					},
					{
						sql: `INSERT INTO batch_job_items (
						        batch_job_id, custom_id, pipeline_run_id, run_id, item_key,
						        stage_id, request_hash, model_requested, status, request_json, created_at
						      ) VALUES
						        (?, 'req_0_aaaa11112222', 'pr-c0b1a8ca', 'run-c0-1', 'item-1', 'stage_one', 'aaaa111122223333', 'm1', 'pending', '{"messages":[{"role":"user","content":"a"}]}', ?),
						        (?, 'req_1_bbbb11112222', 'pr-c0b1a8ca', 'run-c0-2', 'item-2', 'stage_one', 'bbbb111122223333', 'm1', 'pending', '{"messages":[{"role":"user","content":"b"}]}', ?)`,
						args: [bjobId, oldIso, bjobId, oldIso],
					},
				],
				"write",
			);
		}

		// Attach a campaign orchestrator_job and verify GET /api/pipeline-runs/:id exposes `orchestratorJob` + campaign `alerts`
		const pipeJob = await store.createJob({
			pipelineRunId: "pr-c0b1a8ca",
			spec: {
				kind: "pipeline_run",
				pipelineId: f.pipeline.id,
				datasetRef: f.datasetPath,
				runKind: "full",
				batchMode: "detach",
			},
		});
		await store.markJobTerminal(pipeJob.jobId, "waiting_batch");

		const detailBeforeRecover = (await (
			await f.app.request("/api/pipeline-runs/pr-c0b1a8ca")
		).json()) as {
			orchestratorJob?: { jobId: string; phase: string } | null;
			alerts?: Array<{ code: string; pipelineRunId?: string | null }>;
		};
		assert.equal(detailBeforeRecover.orchestratorJob?.jobId, pipeJob.jobId);
		assert.equal(detailBeforeRecover.orchestratorJob?.phase, "waiting_batch");
		assert.ok(
			(detailBeforeRecover.alerts ?? []).some(
				(a) =>
					a.code === "batch_stuck_submitting" &&
					a.pipelineRunId === "pr-c0b1a8ca",
			),
		);

		// 3. Configure mock transport & call POST /api/pipeline-runs/pr-c0b1a8ca/batches/recover (mode: "retry_batch")
		//    Must reclaim 2 stuck submitting waves + 13 duplicate failed waves and submit EXACTLY 1 remote batch of 2 requests!
		f.ctx.config = {
			batch: {
				defaultTransport: "mock-batch",
				transports: {
					"mock-batch": {
						id: "mock-batch",
						capabilities: {
							maxRequestsPerBatch: 500,
							maxBytesPerBatch: 50 * 1024 * 1024,
						},
						submitBatch: async (input: {
							batchJobId: string;
							requests: unknown[];
						}) => {
							submittedRemoteBatches.push({
								batchJobId: input.batchJobId,
								requestCount: input.requests.length,
							});
							return {
								externalBatchId: `ext-recovered-${submittedRemoteBatches.length}`,
								status: "in_progress" as const,
								batchModelId: "m1",
							};
						},
						getBatchStatus: async () => ({ status: "in_progress" as const }),
						getBatchResults: async () => [],
					},
				},
			},
		} as unknown as ApiContext["config"];

		const recoverRes = await f.app.request(
			"/api/pipeline-runs/pr-c0b1a8ca/batches/recover",
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ mode: "retry_batch" }),
			},
		);
		assert.equal(recoverRes.status, 200);
		const recoverBody = (await recoverRes.json()) as {
			pipelineRunId: string;
			mode: string;
			recoveredSubmittingCount: number;
			retriedBatchCount: number;
			resubmittedBatchJobIds: string[];
			jobId: string | null;
		};
		assert.equal(recoverBody.pipelineRunId, "pr-c0b1a8ca");
		assert.equal(recoverBody.mode, "retry_batch");
		assert.equal(recoverBody.recoveredSubmittingCount, 2);
		assert.equal(recoverBody.resubmittedBatchJobIds.length, 1);
		assert.equal(recoverBody.jobId, pipeJob.jobId);
		assert.equal(submittedRemoteBatches.length, 1);
		assert.equal(submittedRemoteBatches[0]?.requestCount, 2);

		// Calling /batches/recover a second time immediately is a clean no-op (0 duplicate waves!)
		const secondRecover = (await (
			await f.app.request("/api/pipeline-runs/pr-c0b1a8ca/batches/recover", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ mode: "retry_batch" }),
			})
		).json()) as {
			recoveredSubmittingCount: number;
			retriedBatchCount: number;
			resubmittedBatchJobIds: string[];
		};
		assert.equal(secondRecover.recoveredSubmittingCount, 0);
		assert.equal(secondRecover.retriedBatchCount, 0);
		assert.deepEqual(secondRecover.resubmittedBatchJobIds, []);
		assert.equal(submittedRemoteBatches.length, 1);

		// 3b. Verify `mode: "fallback_sync"` reclaims stuck `submitting` waves + quarantines failed waves to synchronous execution
		await f.writer.batch(
			[
				{
					sql: `INSERT INTO pipeline_runs (
					        pipeline_run_id, pipeline_hash, pipeline_id, kind, status,
					        dataset_ref, mode, on_check_fail, concurrency, items_total, started_at
					      ) VALUES ('pr-sync-fallback', ?, ?, 'smoke', 'waiting_batch', ?, 'settle', 'block', 1, 1, ?)`,
					args: [f.pipelineHash, f.pipeline.id, f.datasetPath, oldIso],
				},
				{
					sql: `INSERT INTO runs (
					        run_id, probe_hash, probe_id, kind, status, dataset_ref,
					        input_hash, pipeline_run_id, pipeline_id, item_key, item_label,
					        resolved_policy_json, started_at, finished_at
					      ) VALUES ('run-fb-1', ?, ?, 'smoke', 'done', ?, 'ihf', 'pr-sync-fallback', ?, 'item-1', 'Item 1', '{}', ?, ?)`,
					args: [
						f.pipelineHash,
						f.pipeline.id,
						f.datasetPath,
						f.pipeline.id,
						oldIso,
						oldIso,
					],
				},
				{
					sql: `INSERT INTO batch_jobs (
					        batch_job_id, pipeline_run_id, pipeline_id, stage_id, wave_index,
					        transport_id, endpoint, model_requested, batch_model_id,
					        status, total_requests, created_at
					      ) VALUES ('bj-fb-sub', 'pr-sync-fallback', ?, 'stage_one', 1, 'mock-batch', '/v1/batches', 'm1', 'm1', 'submitting', 1, ?)`,
					args: [f.pipeline.id, oldIso],
				},
				{
					sql: `INSERT INTO batch_job_items (
					        batch_job_id, custom_id, pipeline_run_id, run_id, item_key,
					        stage_id, request_hash, model_requested, status, request_json, created_at
					      ) VALUES ('bj-fb-sub', 'req_0_fb1111222233', 'pr-sync-fallback', 'run-fb-1', 'item-1', 'stage_one', 'fb11112222334455', 'm1', 'pending', '{"messages":[{"role":"user","content":"fb"}]}', ?)`,
					args: [oldIso],
				},
			],
			"write",
		);
		const fbRecoverRes = await f.app.request(
			"/api/pipeline-runs/pr-sync-fallback/batches/recover",
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ mode: "fallback_sync" }),
			},
		);
		assert.equal(fbRecoverRes.status, 200);
		const fbBody = (await fbRecoverRes.json()) as {
			mode: string;
			recoveredSubmittingCount: number;
			retriedBatchCount: number;
			resubmittedBatchJobIds: string[];
		};
		assert.equal(fbBody.mode, "fallback_sync");
		assert.equal(fbBody.recoveredSubmittingCount, 1);
		assert.equal(fbBody.retriedBatchCount, 1);
		assert.deepEqual(fbBody.resubmittedBatchJobIds, []);
		const fbItemRow = (
			await f.writer.execute(
				"SELECT status, error_code FROM batch_job_items WHERE batch_job_id = 'bj-fb-sub'",
			)
		).rows[0];
		assert.equal(String(fbItemRow?.status), "quarantined");
		assert.equal(String(fbItemRow?.error_code), "manual_sync_fallback");

		// 4. Campaign POST /api/pipeline-runs/:id/pause & /resume + matrix/pipeline runAction delegation
		const desiredCalls: Array<{
			targetId: string;
			desiredState: string;
			options?: Record<string, unknown>;
		}> = [];
		const submittedRetrySpecs: OrchestratorJobSpec[] = [];
		f.ctx.controllerEnabled = true;
		f.ctx.controller = {
			health: async () => ({
				ok: true as const,
				controllerId: "ctl-mock",
				epoch: 1,
				pid: process.pid,
				workspaceRoot: f.root,
				dbUrl: f.dbUrl,
				codeGeneration: 1,
				activeWorkers: 1,
				activeJobs: 1,
				startedAt: new Date().toISOString(),
				uptimeMs: 1_000,
			}),
			setDesiredState: async (
				targetId: string,
				desiredState: string,
				options?: Record<string, unknown>,
			) => {
				desiredCalls.push({ targetId, desiredState, options });
				if (options?.byRunId) {
					// Simulate matrix/pipeline child run having 0 direct byRunId jobs
					return { updatedJobIds: [] };
				}
				return { updatedJobIds: [pipeJob.jobId] };
			},
			submitJob: async (spec: OrchestratorJobSpec) => {
				submittedRetrySpecs.push(spec);
				return {
					jobId: "job-checkpoint-retry-1",
					job: {
						jobId: "job-checkpoint-retry-1",
						parentJobId: null,
						kind: spec.kind,
						desiredState: "running" as const,
						targetId: "run-mat-err",
						expectedHash: null,
						phase: "pending" as const,
						runId: "run-mat-err",
						matrixId: null,
						pipelineRunId: null,
						itemKey: null,
						stageId: null,
						workerPid: 54321,
						workerGeneration: 1,
						crashCount: 0,
						maxCrashes: 5,
						nextRetryAt: null,
						error: null,
						createdAt: new Date().toISOString(),
						updatedAt: new Date().toISOString(),
						startedAt: null,
						finishedAt: null,
					},
				};
			},
			close: () => {},
		} as unknown as ApiContext["controller"];

		const pausePipeRes = await f.app.request(
			"/api/pipeline-runs/pr-c0b1a8ca/pause",
			{ method: "POST" },
		);
		assert.equal(pausePipeRes.status, 200);
		assert.deepEqual(await pausePipeRes.json(), {
			pipelineRunId: "pr-c0b1a8ca",
			desiredState: "paused",
			updatedJobIds: [pipeJob.jobId],
		});

		const resumePipeRes = await f.app.request(
			"/api/pipeline-runs/pr-c0b1a8ca/resume",
			{ method: "POST" },
		);
		assert.equal(resumePipeRes.status, 200);
		assert.deepEqual(await resumePipeRes.json(), {
			pipelineRunId: "pr-c0b1a8ca",
			desiredState: "running",
			updatedJobIds: [pipeJob.jobId],
		});

		// Pausing an item run of a pipeline where `{ byRunId: true }` updates 0 jobs escalates to `{ byPipelineRunId: true }`!
		desiredCalls.length = 0;
		const pauseItemRunRes = await f.app.request("/api/runs/run-c0-1/pause", {
			method: "POST",
		});
		assert.equal(pauseItemRunRes.status, 200);
		assert.equal(desiredCalls.length, 2);
		assert.deepEqual(desiredCalls[0], {
			targetId: "run-c0-1",
			desiredState: "paused",
			options: { byRunId: true },
		});
		assert.deepEqual(desiredCalls[1], {
			targetId: "pr-c0b1a8ca",
			desiredState: "paused",
			options: { byPipelineRunId: true },
		});

		// Pausing a matrix rep run where `{ byRunId: true }` updates 0 jobs escalates to `{ byMatrixId: true }`!
		await f.writer.execute({
			sql: `INSERT INTO runs (
			        run_id, probe_hash, probe_id, kind, status, dataset_ref,
			        input_hash, matrix_id, resolved_policy_json
			      ) VALUES ('run-mat-rep1', ?, ?, 'full', 'running', ?, 'ihm', 'mat-001', '{}')`,
			args: [f.probeHash, f.probe.id, f.datasetPath],
		});
		desiredCalls.length = 0;
		const pauseMatrixRunRes = await f.app.request(
			"/api/runs/run-mat-rep1/pause",
			{ method: "POST" },
		);
		assert.equal(pauseMatrixRunRes.status, 200);
		assert.deepEqual(desiredCalls[1], {
			targetId: "mat-001",
			desiredState: "paused",
			options: { byMatrixId: true },
		});

		// Delegating `POST /api/runs/:id/resume` to Controller `checkpoint_retry` when durable checkpoint exists
		await f.writer.batch(
			[
				{
					sql: "CREATE TABLE IF NOT EXISTS voltagent_memory_workflow_states (id TEXT PRIMARY KEY, status TEXT)",
					args: [],
				},
				{
					sql: "INSERT INTO voltagent_memory_workflow_states (id, status) VALUES ('wf-exec-err-1', 'error')",
					args: [],
				},
				{
					sql: `INSERT INTO runs (
					        run_id, probe_hash, probe_id, kind, status, dataset_ref,
					        input_hash, workflow_execution_id, resolved_policy_json
					      ) VALUES ('run-mat-err', ?, ?, 'smoke', 'error', ?, 'ihe', 'wf-exec-err-1', '{}')`,
					args: [f.probeHash, f.probe.id, f.datasetPath],
				},
			],
			"write",
		);
		const resumeRunRes = await f.app.request("/api/runs/run-mat-err/resume", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({}),
		});
		assert.equal(resumeRunRes.status, 200);
		assert.equal(submittedRetrySpecs.length, 1);
		assert.equal(submittedRetrySpecs[0]?.kind, "checkpoint_retry");
		if (submittedRetrySpecs[0]?.kind === "checkpoint_retry") {
			assert.equal(submittedRetrySpecs[0].targetType, "run_replay");
			assert.equal(submittedRetrySpecs[0].targetId, "run-mat-err");
		}

		// 5. POST /api/pipeline-runs/:id/stop settles `waiting_barrier` items/stages and closes `running` attempts with `'cancelled by operator'`
		await f.writer.batch(
			[
				{
					sql: `INSERT INTO pipeline_runs (
					        pipeline_run_id, pipeline_hash, pipeline_id, kind, status,
					        dataset_ref, mode, on_check_fail, concurrency, items_total
					      ) VALUES ('pr-barrier-stop', ?, ?, 'full', 'running', ?, 'settle', 'block', 2, 2)`,
					args: [f.pipelineHash, f.pipeline.id, f.datasetPath],
				},
				{
					sql: `INSERT INTO runs (
					        run_id, probe_hash, probe_id, kind, status, dataset_ref,
					        input_hash, pipeline_run_id, pipeline_id, item_key, item_label,
					        suspend_json, resolved_policy_json
					      ) VALUES ('run-barrier-1', ?, ?, 'full', 'suspended', ?, 'ihb', 'pr-barrier-stop', ?, 'item-1', 'Item 1', '{"reasonCode":"waiting_barrier"}', '{}')`,
					args: [f.pipelineHash, f.pipeline.id, f.datasetPath, f.pipeline.id],
				},
				{
					sql: `INSERT INTO steps (
					        step_row_id, run_id, step_id, step_type, status
					      ) VALUES ('sr-bar-1', 'run-barrier-1', 'stage_one', 'agent', 'running')`,
					args: [],
				},
				{
					sql: `INSERT INTO attempts (
					        attempt_id, run_id, step_row_id, stage, attempt_seq, status
					      ) VALUES ('att-bar-1', 'run-barrier-1', 'sr-bar-1', 'stage_one', 1, 'running')`,
					args: [],
				},
				{
					sql: `INSERT INTO pipeline_stage_results (
					        pipeline_run_id, run_id, item_key, stage_id, node_kind, status
					      ) VALUES ('pr-barrier-stop', 'run-barrier-1', 'item-1', 'barrier_stage', 'barrier', 'waiting_barrier')`,
					args: [],
				},
			],
			"write",
		);

		const stopBarrierRes = await f.app.request(
			"/api/pipeline-runs/pr-barrier-stop/stop",
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ cancelActiveBatches: false }),
			},
		);
		assert.equal(stopBarrierRes.status, 200);

		const stoppedRunRow = (
			await f.writer.execute(
				"SELECT status, error FROM runs WHERE run_id = 'run-barrier-1'",
			)
		).rows[0];
		assert.equal(String(stoppedRunRow?.status), "aborted");
		assert.equal(String(stoppedRunRow?.error), "cancelled by operator");

		const stoppedAttRow = (
			await f.writer.execute(
				"SELECT status, error FROM attempts WHERE attempt_id = 'att-bar-1'",
			)
		).rows[0];
		assert.equal(String(stoppedAttRow?.status), "error");
		assert.equal(String(stoppedAttRow?.error), "cancelled by operator");

		const stoppedStageRow = (
			await f.writer.execute(
				"SELECT status, error FROM pipeline_stage_results WHERE pipeline_run_id = 'pr-barrier-stop' AND stage_id = 'barrier_stage'",
			)
		).rows[0];
		assert.equal(String(stoppedStageRow?.status), "error");
		assert.equal(String(stoppedStageRow?.error), "cancelled by operator");
	} finally {
		await f.cleanup();
	}
});

test("CLI controllerCommand (status/jobs/pause/cancel with healthState & alerts) and batchCommand (--no-controller list/sync)", async () => {
	const f = await createIsolatedApiFixture();
	const prevEnv = {
		AQVEN_WORKSPACE_ROOT: process.env.AQVEN_WORKSPACE_ROOT,
		AQVEN_DB_URL: process.env.AQVEN_DB_URL,
		PLATFORM_DB_URL: process.env.PLATFORM_DB_URL,
		PROBE_DIR: process.env.PROBE_DIR,
	};
	process.env.AQVEN_WORKSPACE_ROOT = f.root;
	process.env.AQVEN_DB_URL = f.dbUrl;
	process.env.PLATFORM_DB_URL = f.dbUrl;
	process.env.PROBE_DIR = f.root;

	const runCaptured = async (fn: () => Promise<number>) => {
		const lines: string[] = [];
		const origLog = console.log;
		console.log = (...args: unknown[]) => {
			lines.push(args.map(String).join(" "));
		};
		try {
			const code = await fn();
			return { code, stdout: lines.join("\n") };
		} finally {
			console.log = origLog;
		}
	};

	try {
		const store = new JobStore(f.writer);
		const job = await store.createJob({
			spec: {
				kind: "probe_run",
				probeId: f.probe.id,
				datasetRef: f.datasetPath,
				runKind: "smoke",
			},
		});

		// 1. `aqven controller status --json` while stopped with active job surfaces healthState="critical" & alerts
		const stRes = await runCaptured(() =>
			controllerCommand(parseArgs(["controller", "status", "--json"])),
		);
		assert.equal(stRes.code, 0);
		const stJson = JSON.parse(stRes.stdout) as {
			running: boolean;
			healthState: string;
			alerts: Array<{ code: string }>;
		};
		assert.equal(stJson.running, false);
		assert.equal(stJson.healthState, "critical");
		assert.ok(
			stJson.alerts.some(
				(a) => a.code === "controller_stopped_with_active_work",
			),
		);

		// 2. `aqven controller jobs --active --json`
		const jobsRes = await runCaptured(() =>
			controllerCommand(
				parseArgs(["controller", "jobs", "--active", "--json"]),
			),
		);
		assert.equal(jobsRes.code, 0);
		const jobsJson = JSON.parse(jobsRes.stdout) as {
			jobs: Array<{ jobId: string }>;
		};
		assert.equal(jobsJson.jobs.length, 1);
		assert.equal(jobsJson.jobs[0]?.jobId, job.jobId);

		// 3. `aqven controller pause <id> --json` & `aqven controller cancel <id> --json`
		const pauseRes = await runCaptured(() =>
			controllerCommand(
				parseArgs(["controller", "pause", job.jobId.slice(0, 8), "--json"]),
			),
		);
		assert.equal(pauseRes.code, 0);
		assert.equal(
			(JSON.parse(pauseRes.stdout) as { desiredState: string }).desiredState,
			"paused",
		);

		const cancelRes = await runCaptured(() =>
			controllerCommand(
				parseArgs(["controller", "cancel", job.jobId.slice(0, 8), "--json"]),
			),
		);
		assert.equal(cancelRes.code, 0);
		assert.equal(
			(JSON.parse(cancelRes.stdout) as { desiredState: string }).desiredState,
			"cancelled",
		);

		// 4. `aqven batch sync --no-controller --json`
		const batchSyncRes = await runCaptured(() =>
			batchCommand(parseArgs(["batch", "sync", "--no-controller", "--json"])),
		);
		assert.equal(batchSyncRes.code, 0);
		assert.equal(
			(JSON.parse(batchSyncRes.stdout) as { polledCount: number }).polledCount,
			0,
		);
	} finally {
		for (const [k, v] of Object.entries(prevEnv)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		await f.cleanup();
	}
});

test("watchdog campaign_parked_batch_failure & CrashLoopBackOff alerts surface full verbatim provider/worker error reasons without truncation", async () => {
	const f = await createIsolatedApiFixture();
	try {
		const nowIso = "2026-12-20T16:00:00.000Z";
		const exactProviderError =
			"This batch is estimated to cost $76.77, which exceeds your available balance of $24.13. Add credits at https://openrouter.ai/settings/credits and resubmit.";

		await f.writer.execute({
			sql: `INSERT INTO pipeline_runs (
			        pipeline_run_id, pipeline_hash, pipeline_id, kind, status,
			        dataset_ref, mode, on_check_fail, concurrency, items_total, started_at
			      ) VALUES (?, ?, ?, 'full', 'waiting_batch', ?, 'settle', 'suspend', 2, 10, ?)`,
			args: [
				"pr-err-reason-1",
				f.pipelineHash,
				f.pipeline.id,
				f.datasetPath,
				nowIso,
			],
		});

		await f.writer.execute({
			sql: `INSERT INTO runs (
			        run_id, probe_hash, probe_id, kind, status, dataset_ref,
			        input_hash, pipeline_run_id, pipeline_id, item_key, item_label,
			        suspend_json, resolved_policy_json, started_at
			      ) VALUES ('run-err-1', ?, ?, 'full', 'suspended', ?, 'ih-err-1', 'pr-err-reason-1', ?, 'item-1', 'Item 1', '{"reasonCode":"waiting_batch"}', '{}', ?)`,
			args: [
				f.pipelineHash,
				f.pipeline.id,
				f.datasetPath,
				f.pipeline.id,
				nowIso,
			],
		});

		await f.writer.execute({
			sql: `INSERT INTO batch_jobs (
			        batch_job_id, pipeline_run_id, pipeline_id, stage_id, wave_index,
			        transport_id, endpoint, model_requested, batch_model_id, provider_pin,
			        status, total_requests, completed_requests, failed_requests, error, created_at, completed_at
			      ) VALUES (?, 'pr-err-reason-1', ?, 's1', 18, 'openrouter', '/v1/batches', 'qwen/qwen3-next', 'qwen/qwen3-next:batch', 'ambient/fp4', 'failed', 1, 0, 1, ?, ?, ?)`,
			args: [
				"bjob_5d0c8934aaaa",
				f.pipeline.id,
				exactProviderError,
				nowIso,
				nowIso,
			],
		});

		await f.writer.execute({
			sql: `INSERT INTO batch_job_items (
			        batch_job_id, custom_id, pipeline_run_id, run_id, item_key, stage_id,
			        request_hash, model_requested, status, request_json, error_message, created_at
			      ) VALUES ('bjob_5d0c8934aaaa', 'cust-1', 'pr-err-reason-1', 'run-err-1', 'item-1', 's1', 'hash-err-1', 'qwen/qwen3-next', 'failed', '{}', ?, ?)`,
			args: [exactProviderError, nowIso],
		});

		const longJobErr =
			"UpstreamProviderTimeoutError: socket hang up after 180000ms while calling https://api.provider.example/v1/chat/completions (trace_id=tr_99887766554433221100_end_marker)";
		const store = new JobStore(f.writer);
		const crashedJob = await store.createJob({
			spec: {
				kind: "probe_run",
				probeId: f.probe.id,
				datasetRef: f.datasetPath,
				runKind: "smoke",
			},
		});
		await f.writer.execute({
			sql: `UPDATE orchestrator_jobs
			      SET phase = 'crash_loop_backoff', crash_count = 3, max_crashes = 5, error = ?
			      WHERE job_id = ?`,
			args: [longJobErr, crashedJob.jobId],
		});

		const healthRes = await f.app.request("/api/controller/health");
		assert.equal(healthRes.status, 200);
		const healthBody = (await healthRes.json()) as {
			healthState: string;
			alerts: Array<{
				code: string;
				summary: string;
				batchJobId?: string | null;
			}>;
		};
		assert.equal(healthBody.healthState, "critical");

		const parkedAlert = healthBody.alerts.find(
			(a) => a.code === "campaign_parked_batch_failure",
		);
		assert.ok(parkedAlert, "expected campaign_parked_batch_failure alert");
		assert.equal(parkedAlert.batchJobId, "bjob_5d0c8934aaaa");
		assert.ok(parkedAlert.summary.includes("w#18 · s1 · pin:ambient/fp4"));
		assert.ok(
			parkedAlert.summary.includes(exactProviderError),
			`expected full provider error in alert summary, got: ${parkedAlert.summary}`,
		);

		const crashAlert = healthBody.alerts.find(
			(a) => a.code === "job_crash_loop_backoff",
		);
		assert.ok(crashAlert, "expected job_crash_loop_backoff alert");
		assert.ok(
			crashAlert.summary.includes("tr_99887766554433221100_end_marker"),
			`expected un-truncated job error in alert summary, got: ${crashAlert.summary}`,
		);

		// Verify POST /api/batches/:id/cancel detaches locally with warning instead of 400 when upstream provider disables remote cancellation
		const { BatchExecutionError } = await import("../errors");
		f.ctx.controllerEnabled = false;
		f.ctx.config = {
			batch: {
				defaultTransport: "no-cancel-org",
				transports: {
					"no-cancel-org": {
						id: "no-cancel-org",
						capabilities: {
							inlineBase64Images: true,
							imageUrls: true,
							inlineBase64Files: true,
							fileUrls: true,
							videoUrls: false,
							inlineVideo: false,
							audioUrls: false,
							inlineAudio: false,
							structuredOutputs: true,
							embeddings: false,
							maxRequestsPerBatch: 500,
							maxBytesPerBatch: 50 * 1024 * 1024,
						},
						submitBatch: async () => ({
							externalBatchId: "ext-uncancellable",
							status: "in_progress",
						}),
						getBatchStatus: async () => ({
							externalBatchId: "ext-uncancellable",
							status: "in_progress",
						}),
						getBatchResults: async () => [],
						cancelBatch: async () => {
							throw new BatchExecutionError(
								"Batch cancellation is not enabled for this organization.",
							);
						},
					},
				},
			},
		} as unknown as ApiContext["config"];

		await f.writer.execute({
			sql: `INSERT INTO batch_jobs (
			        batch_job_id, pipeline_run_id, pipeline_id, stage_id, wave_index,
			        transport_id, external_batch_id, endpoint, model_requested, batch_model_id,
			        status, total_requests, created_at
			      ) VALUES ('bjob_uncancel_1', 'pr-err-reason-1', ?, 's1', 19, 'no-cancel-org', 'ext-uncancellable', '/v1/batches', 'openai/gpt-6-luna', 'openai/gpt-6-luna', 'in_progress', 1, ?)`,
			args: [f.pipeline.id, nowIso],
		});
		await f.writer.execute({
			sql: `INSERT INTO batch_job_items (
			        batch_job_id, custom_id, pipeline_run_id, run_id, item_key, stage_id,
			        request_hash, model_requested, status, request_json, created_at
			      ) VALUES ('bjob_uncancel_1', 'cust-u1', 'pr-err-reason-1', 'run-err-1', 'item-1', 's1', 'hash-u1', 'openai/gpt-6-luna', 'submitted', '{}', ?)`,
			args: [nowIso],
		});

		const cancelNoOrgRes = await f.app.request(
			"/api/batches/bjob_uncancel_1/cancel",
			{ method: "POST" },
		);
		assert.equal(cancelNoOrgRes.status, 200);
		const cancelNoOrgBody = (await cancelNoOrgRes.json()) as {
			status: string;
			batch: {
				status: string;
				canRetry?: boolean;
				error: string | null;
			} | null;
		};
		assert.equal(cancelNoOrgBody.status, "cancelled");
		assert.equal(cancelNoOrgBody.batch?.canRetry, true);
		assert.ok(
			cancelNoOrgBody.batch?.error?.includes(
				"Batch cancellation is not enabled for this organization.",
			),
		);

		// When the batch route is disabled in config (`openai: { enabled: false }`), cancelling an active
		// batch automatically quarantines pending/submitted items to `manual_sync_fallback` (`canRetry: false`)
		// so items enter the live sync queue instead of remaining parked in `waiting_batch`.
		f.ctx.config = {
			...f.ctx.config,
			batch: {
				...f.ctx.config?.batch,
				routes: {
					openai: { enabled: false },
				},
			},
		} as unknown as ApiContext["config"];

		await f.writer.execute({
			sql: `INSERT INTO batch_jobs (
			        batch_job_id, pipeline_run_id, pipeline_id, stage_id, wave_index,
			        transport_id, external_batch_id, endpoint, model_requested, batch_model_id,
			        provider_pin, status, total_requests, created_at
			      ) VALUES ('bjob_disabled_route_1', 'pr-err-reason-1', ?, 's1', 20, 'no-cancel-org', 'ext-disabled-1', '/v1/batches', 'openai/gpt-6-luna', 'openai/gpt-6-luna', 'openai', 'in_progress', 1, ?)`,
			args: [f.pipeline.id, nowIso],
		});
		await f.writer.execute({
			sql: `INSERT INTO batch_job_items (
			        batch_job_id, custom_id, pipeline_run_id, run_id, item_key, stage_id,
			        request_hash, model_requested, status, request_json, created_at
			      ) VALUES ('bjob_disabled_route_1', 'cust-d1', 'pr-err-reason-1', 'run-err-1', 'item-1', 's1', 'hash-d1', 'openai/gpt-6-luna', 'submitted', '{}', ?)`,
			args: [nowIso],
		});

		const cancelDisabledRes = await f.app.request(
			"/api/batches/bjob_disabled_route_1/cancel",
			{ method: "POST" },
		);
		assert.equal(cancelDisabledRes.status, 200);
		const cancelDisabledBody = (await cancelDisabledRes.json()) as {
			status: string;
			fallbackToSync?: boolean;
			batch: { canRetry?: boolean } | null;
		};
		assert.equal(cancelDisabledBody.status, "cancelled");
		assert.equal(cancelDisabledBody.fallbackToSync, true);
		assert.equal(cancelDisabledBody.batch?.canRetry, false);
		const quarantinedRow = (
			await f.writer.execute(
				"SELECT status, error_code FROM batch_job_items WHERE batch_job_id = 'bjob_disabled_route_1'",
			)
		).rows[0];
		assert.equal(String(quarantinedRow?.status), "quarantined");
		assert.equal(String(quarantinedRow?.error_code), "manual_sync_fallback");

		// Verify historical generic `Stage "s1" failed (error)` is enriched from child
		// `voltagent_memory_workflow_states` on both `/api/pipeline-runs/:id` and `/api/runs/:id`.
		await f.writer.execute(
			`CREATE TABLE IF NOT EXISTS voltagent_memory_workflow_states (
				id TEXT PRIMARY KEY,
				workflow_id TEXT,
				workflow_name TEXT,
				status TEXT,
				metadata TEXT,
				cancellation TEXT,
				events TEXT
			)`,
		);
		await f.writer.execute({
			sql: `INSERT OR REPLACE INTO runs (
			        run_id, probe_hash, probe_id, kind, status, dataset_ref,
			        input_hash, pipeline_run_id, pipeline_id, item_key, item_label,
			        resolved_policy_json, error, started_at, finished_at
			      ) VALUES (
			        'run-generic-stage-err', ?, ?, 'full', 'error', ?,
			        'ih-generic-1', 'pr-err-reason-1', ?, 'item-generic-err', 'Generic Err Item',
			        '{}', 'Stage "s1" failed (error)', ?, ?
			      )`,
			args: [
				f.pipelineHash,
				f.pipeline.id,
				f.datasetPath,
				f.pipeline.id,
				nowIso,
				nowIso,
			],
		});
		await f.writer.execute({
			sql: `INSERT INTO steps (
			        step_row_id, run_id, step_id, step_type, stage_id, status, started_at, finished_at, error
			      ) VALUES ('step-generic-s1', 'run-generic-stage-err', 's1', 'stage', 's1', 'error', ?, ?, 'Stage "s1" failed (error)')`,
			args: [nowIso, nowIso],
		});
		await f.writer.execute({
			sql: `INSERT INTO pipeline_stage_results (
			        pipeline_run_id, run_id, item_key, stage_id, node_kind, probe_id, status, error, started_at, finished_at
			      ) VALUES ('pr-err-reason-1', 'run-generic-stage-err', 'item-generic-err', 's1', 'probe', ?, 'error', 'Stage "s1" failed (error)', ?, ?)`,
			args: [f.probe.id, nowIso, nowIso],
		});
		await f.writer.execute({
			sql: `INSERT OR REPLACE INTO voltagent_memory_workflow_states (
			        id, workflow_id, workflow_name, status, metadata, events, created_at, updated_at
			      ) VALUES (
			        'run-generic-stage-err::stage::s1',
			        's1',
			        'Stage 1',
			        'error',
			        '{"errorMessage":"write EPIPE"}',
			        '[{"type":"step-start","from":"extract"},{"type":"workflow-error","error":{"message":"write EPIPE","code":"EPIPE"}}]',
			        ?,
			        ?
			      )`,
			args: [nowIso, nowIso],
		});

		const pipeDetailRes = await f.app.request(
			"/api/pipeline-runs/pr-err-reason-1",
		);
		assert.equal(pipeDetailRes.status, 200);
		const pipeDetail = (await pipeDetailRes.json()) as {
			items: Array<{ itemKey: string; error: string | null }>;
		};
		const genericItem = pipeDetail.items.find(
			(it) => it.itemKey === "item-generic-err",
		);
		assert.equal(
			genericItem?.error,
			'Stage "s1" failed: write EPIPE [step "extract"]',
		);

		const runDetailRes = await f.app.request("/api/runs/run-generic-stage-err");
		assert.equal(runDetailRes.status, 200);
		const runDetail = (await runDetailRes.json()) as {
			headlineVerdict?: { sentence: string };
			steps: Array<{ id: string; error?: string }>;
		};
		assert.ok(
			runDetail.headlineVerdict?.sentence.includes(
				'Stage "s1" failed: write EPIPE [step "extract"]',
			),
		);
		const s1Step = runDetail.steps.find((s) => s.id === "s1");
		assert.equal(
			s1Step?.error,
			'Stage "s1" failed: write EPIPE [step "extract"]',
		);
	} finally {
		await f.cleanup();
	}
});
