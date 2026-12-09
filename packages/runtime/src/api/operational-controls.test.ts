import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createPlatformDb, createPlatformReadDb } from "@aqven/db";
import { Journal } from "@aqven/journal";
import { createWorkflowChain } from "@aqven/patterns";
import { z } from "zod";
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
