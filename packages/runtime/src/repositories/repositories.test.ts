import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createPlatformDb } from "@aqven/db";
import { Journal } from "@aqven/journal";
import {
	AmbiguousEntityIdError,
	CAN_RETRY_BATCH_SELECT_EXPR,
	EntityNotFoundError,
	InvalidEntityIdError,
	TerminalRunError,
	checkPipelineSmokeGate,
	checkProbeSmokeAndAcceptanceGate,
	computeAndPersistCampaignRollup,
	computeDefinitionHash,
	finalizeOrphanedPipelineItemRuns,
	finalizeOrphanedRun,
	findCampaignsReadyForBatchSync,
	hasActiveRemoteBatches,
	hasBatchTables,
	hasPendingBatchSyncWork,
	hasUnrecoveredFailedBatchItems,
	resolveEntityId,
} from "./index";

function tempDir(prefix: string): string {
	return mkdtempSync(path.join(tmpdir(), prefix));
}

test("repositories: resolveEntityId supports exact, prefix, ambiguous, and %-/_ literal safety across all 8 entity kinds + step", async (t) => {
	const dir = tempDir("aqven-repo-id-");
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const dbUrl = `file:${path.join(dir, "platform.db")}`;
	const client = await createPlatformDb(dbUrl);
	t.after(() => client.close());

	// Seed definitions
	await client.execute(
		`INSERT INTO definitions (hash, kind, id, version, content_json)
		 VALUES ('def-alpha-111', 'probe', 'probe.a', '1', '{}'),
		        ('def-alpha-222', 'pipeline', 'pipe.a', '1', '{}')`,
	);

	// Seed pipeline_runs (including an ID that is a prefix of another to test exact-first!)
	await client.execute(
		`INSERT INTO pipeline_runs (
			pipeline_run_id, pipeline_hash, pipeline_id, kind, status,
			dataset_ref, mode, on_check_fail, concurrency, items_total
		 ) VALUES
			('pr-short', 'def-alpha-222', 'pipe.a', 'smoke', 'done', 'd.json', 'settle', 'block', 1, 1),
			('pr-short-extended', 'def-alpha-222', 'pipe.a', 'smoke', 'done', 'd.json', 'settle', 'block', 1, 1)`,
	);

	// Seed runs with matrix_id
	await client.execute(
		`INSERT INTO runs (
			run_id, probe_hash, probe_id, kind, status, dataset_ref,
			input_hash, matrix_id, pipeline_run_id, resolved_policy_json
		 ) VALUES
			('run-100-aaa', 'def-alpha-111', 'probe.a', 'smoke', 'done', 'd.json', 'ih1', 'mat-xyz-1', 'pr-short', '{}'),
			('run-100-bbb', 'def-alpha-111', 'probe.a', 'smoke', 'done', 'd.json', 'ih2', 'mat-xyz-2', 'pr-short', '{}')`,
	);

	// Seed steps & attempts
	await client.execute(
		`INSERT INTO steps (step_row_id, run_id, step_id, step_type, status)
		 VALUES ('step-row-9001', 'run-100-aaa', 's1', 'func', 'success')`,
	);
	await client.execute(
		`INSERT INTO attempts (attempt_id, run_id, step_row_id, attempt_seq, status)
		 VALUES ('att-7700-abc', 'run-100-aaa', 'step-row-9001', 1, 'ok')`,
	);

	// Seed batch_jobs
	await client.execute(
		`INSERT INTO batch_jobs (
			batch_job_id, pipeline_run_id, pipeline_id, stage_id,
			transport_id, endpoint, model_requested, batch_model_id, status, total_requests
		 ) VALUES
			('bj-wave1-001', 'pr-short', 'pipe.a', 's1', 'mock', 'chat', 'm1', 'm1', 'completed', 1)`,
	);

	// Seed golden_sets
	await client.execute(
		`INSERT INTO golden_sets (golden_id, name, version, status)
		 VALUES ('gs-bench-001', 'bench', 1, 'approved')`,
	);

	// Seed orchestrator_jobs
	await client.execute(
		`INSERT INTO orchestrator_jobs (job_id, kind, target_id, spec_json)
		 VALUES ('oj-ctrl-5555', 'probe_run', 'probe.a', '{"kind":"probe_run"}')`,
	);

	// 1. Exact & unambiguous prefix resolution across all kinds
	assert.equal(
		await resolveEntityId(client, "run", "run-100-aaa"),
		"run-100-aaa",
	);
	assert.equal(
		await resolveEntityId(client, "definition", "def-alpha-1"),
		"def-alpha-111",
	);
	// Exact-first precedence even when 'pr-short' is a prefix of 'pr-short-extended'
	assert.equal(
		await resolveEntityId(client, "pipeline_run", "pr-short"),
		"pr-short",
	);
	assert.equal(
		await resolveEntityId(client, "pipeline_run", "pr-short-ext"),
		"pr-short-extended",
	);
	assert.equal(
		await resolveEntityId(client, "batch_job", "bj-wave1"),
		"bj-wave1-001",
	);
	assert.equal(
		await resolveEntityId(client, "attempt", "att-7700"),
		"att-7700-abc",
	);
	assert.equal(
		await resolveEntityId(client, "matrix", "mat-xyz-1"),
		"mat-xyz-1",
	);
	assert.equal(
		await resolveEntityId(client, "golden_set", "gs-bench"),
		"gs-bench-001",
	);
	assert.equal(
		await resolveEntityId(client, "orchestrator_job", "oj-ctrl"),
		"oj-ctrl-5555",
	);
	assert.equal(
		await resolveEntityId(client, "step", "step-row-9"),
		"step-row-9001",
	);

	// 2. Ambiguous prefix error carries structured candidates
	await assert.rejects(
		() => resolveEntityId(client, "run", "run-100-"),
		(err: unknown) => {
			assert.ok(err instanceof AmbiguousEntityIdError);
			assert.equal(err.code, "ambiguous_id");
			assert.deepEqual(err.candidates, ["run-100-aaa", "run-100-bbb"]);
			return true;
		},
	);

	// 3. SQLite LIKE wildcard safety: '%' and '_' must NEVER act as wildcards!
	for (const kind of [
		"run",
		"pipeline_run",
		"batch_job",
		"attempt",
		"matrix",
		"definition",
		"golden_set",
		"orchestrator_job",
	] as const) {
		await assert.rejects(
			() => resolveEntityId(client, kind, "%"),
			(err: unknown) =>
				err instanceof EntityNotFoundError && err.code === "not_found",
		);
		await assert.rejects(
			() => resolveEntityId(client, kind, "___"),
			(err: unknown) =>
				err instanceof EntityNotFoundError && err.code === "not_found",
		);
	}

	// 4. Empty / whitespace input throws InvalidEntityIdError
	await assert.rejects(
		() => resolveEntityId(client, "run", "   "),
		(err: unknown) =>
			err instanceof InvalidEntityIdError && err.code === "invalid_argument",
	);
});

test("repositories: gates-repository computeDefinitionHash, checkProbeSmokeAndAcceptanceGate, and checkPipelineSmokeGate", async (t) => {
	const dir = tempDir("aqven-repo-gates-");
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const dbUrl = `file:${path.join(dir, "platform.db")}`;
	const client = await createPlatformDb(dbUrl);
	t.after(() => client.close());

	const journal = new Journal(client);
	const probeHash = computeDefinitionHash({
		id: "probe.gate",
		version: 1,
		sourceHash: "src-abc",
	});
	assert.equal(
		probeHash,
		computeDefinitionHash({
			id: "probe.gate",
			version: "1",
			sourceHash: "src-abc",
		}),
	);

	await journal.registerDefinition({
		hash: probeHash,
		kind: "probe",
		id: "probe.gate",
		version: "1",
		content: { id: "probe.gate", version: 1 },
	});

	// Initially missing smoke
	const missing = await checkProbeSmokeAndAcceptanceGate(client, {
		probeId: "probe.gate",
		probeHash,
		datasetRef: "items.json",
	});
	assert.equal(missing.satisfied, false);
	assert.equal(missing.smokeRunId, null);

	// Done smoke without acceptance: smokeRunId present, accepted=false, satisfied=false
	const smokeId = await journal.startRun({
		probeHash,
		probeId: "probe.gate",
		kind: "smoke",
		datasetRef: "items.json",
		input: {},
		resolvedPolicy: { concurrency: "max" } as never,
	});
	await journal.finishRun(smokeId, "done");

	const unaccepted = await checkProbeSmokeAndAcceptanceGate(client, {
		probeId: "probe.gate",
		probeHash,
		datasetRef: "items.json",
	});
	assert.equal(unaccepted.satisfied, false);
	assert.equal(unaccepted.accepted, false);
	assert.equal(unaccepted.smokeRunId, smokeId);
	assert.equal(unaccepted.latestStatus, "done");

	// Record owner acceptance -> gate satisfied!
	await journal.recordAcceptance({
		probeId: "probe.gate",
		probeHash,
		datasetRef: "items.json",
		smokeRunId: smokeId,
		reviewer: "owner",
		rationale: "verified trace",
	});
	const accepted = await checkProbeSmokeAndAcceptanceGate(client, {
		probeId: "probe.gate",
		probeHash,
		datasetRef: "items.json",
	});
	assert.equal(accepted.satisfied, true);
	assert.equal(accepted.accepted, true);
	assert.equal(accepted.reviewer, "owner");

	// Newer smoke lapses prior acceptance
	const newerSmokeId = await journal.startRun({
		probeHash,
		probeId: "probe.gate",
		kind: "smoke",
		datasetRef: "items.json",
		input: {},
		resolvedPolicy: { concurrency: "max" } as never,
	});
	await journal.finishRun(newerSmokeId, "done");
	const lapsed = await checkProbeSmokeAndAcceptanceGate(client, {
		probeId: "probe.gate",
		probeHash,
		datasetRef: "items.json",
	});
	assert.equal(lapsed.satisfied, false);
	assert.equal(lapsed.accepted, false);
	assert.equal(lapsed.smokeRunId, newerSmokeId);

	// Pipeline smoke gate
	const pipeHash = computeDefinitionHash({
		id: "pipe.gate",
		version: 1,
		sourceHash: "pipe-src",
	});
	await journal.registerDefinition({
		hash: pipeHash,
		kind: "pipeline",
		id: "pipe.gate",
		version: "1",
		content: { id: "pipe.gate", version: 1 },
	});
	const pipeRunId = await journal.startPipelineRun({
		pipelineHash: pipeHash,
		pipelineId: "pipe.gate",
		kind: "smoke",
		datasetRef: "items.json",
		mode: "settle",
		onCheckFail: "block",
		concurrency: 1,
		itemsTotal: 1,
	});
	assert.equal(
		(
			await checkPipelineSmokeGate(client, {
				pipelineId: "pipe.gate",
				pipelineHash: pipeHash,
				datasetRef: "items.json",
			})
		).satisfied,
		false,
	);
	await journal.updatePipelineRunStatus(pipeRunId, "done", { finished: true });
	const pipeGate = await checkPipelineSmokeGate(client, {
		pipelineId: "pipe.gate",
		pipelineHash: pipeHash,
		datasetRef: "items.json",
	});
	assert.equal(pipeGate.satisfied, true);
	assert.equal(pipeGate.smokeRunId, pipeRunId);
});

test("repositories: finalizeOrphanedRun closes attempts/steps/stages, emits audit event, and reconciles pipeline_runs header + stats_json", async (t) => {
	const dir = tempDir("aqven-repo-orphan-");
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const dbUrl = `file:${path.join(dir, "platform.db")}`;
	const client = await createPlatformDb(dbUrl);
	t.after(() => client.close());

	await client.execute(
		`INSERT INTO definitions (hash, kind, id, version, content_json)
		 VALUES ('hash-pipe-1', 'pipeline', 'pipe.demo', '1', '{}')`,
	);
	await client.execute(
		`INSERT INTO pipeline_runs (
			pipeline_run_id, pipeline_hash, pipeline_id, kind, status,
			dataset_ref, mode, on_check_fail, concurrency, items_total, stats_json
		 ) VALUES (
			'pr-orphan-1', 'hash-pipe-1', 'pipe.demo', 'full', 'running',
			'd.json', 'settle', 'block', 2, 2,
			'{"counts":{"done":1,"running":1,"aborted":0,"error":0,"suspended":0,"waitingBatch":0,"blocked":0},"total":2,"costUsd":0.01}'
		 )`,
	);

	// Item 1: already done with stage cost $0.0125
	await client.execute(
		`INSERT INTO runs (
			run_id, probe_hash, probe_id, kind, status, dataset_ref,
			input_hash, pipeline_run_id, pipeline_id, item_key, resolved_policy_json
		 ) VALUES (
			'item-run-done', 'hash-pipe-1', 'pipe.demo', 'full', 'done', 'd.json',
			'ih-1', 'pr-orphan-1', 'pipe.demo', 'item-1', '{}'
		 )`,
	);
	await client.execute(
		`INSERT INTO pipeline_stage_results (
			pipeline_run_id, run_id, item_key, stage_id, node_kind, status, cost_usd
		 ) VALUES ('pr-orphan-1', 'item-run-done', 'item-1', 'stage-a', 'probe', 'done', 0.0125)`,
	);

	// Item 2: orphaned running with dead PID lease, running step, running attempt, running stage
	await client.execute(
		`INSERT INTO runs (
			run_id, probe_hash, probe_id, kind, status, dataset_ref,
			input_hash, pipeline_run_id, pipeline_id, item_key, resolved_policy_json,
			restart_claim_pid, restart_claimed_at, restart_claim_token
		 ) VALUES (
			'item-run-dead', 'hash-pipe-1', 'pipe.demo', 'full', 'running', 'd.json',
			'ih-2', 'pr-orphan-1', 'pipe.demo', 'item-2', '{}',
			99999991, '2026-01-01T00:00:00.000Z', 'dead-lease-tok'
		 )`,
	);
	await client.execute(
		`INSERT INTO steps (step_row_id, run_id, step_id, step_type, status)
		 VALUES ('step-dead-1', 'item-run-dead', 'stage-a', 'probe', 'running')`,
	);
	await client.execute(
		`INSERT INTO attempts (attempt_id, run_id, step_row_id, attempt_seq, status)
		 VALUES ('att-dead-1', 'item-run-dead', 'step-dead-1', 1, 'running')`,
	);
	await client.execute(
		`INSERT INTO pipeline_stage_results (
			pipeline_run_id, run_id, item_key, stage_id, node_kind, status, cost_usd
		 ) VALUES ('pr-orphan-1', 'item-run-dead', 'item-2', 'stage-a', 'probe', 'running', 0.0075)`,
	);

	// Finalize by prefix!
	const summary = await finalizeOrphanedRun(client, "item-run-de", {
		reason: "worker pod crashed unexpectedly",
		terminalStatus: "aborted",
	});
	assert.equal(summary.runId, "item-run-dead");
	assert.equal(summary.previousStatus, "running");
	assert.equal(summary.terminalStatus, "aborted");
	assert.equal(summary.closedAttemptCount, 1);
	assert.equal(summary.closedStepCount, 1);
	assert.equal(summary.closedStageCount, 1);
	assert.equal(summary.pipelineRunId, "pr-orphan-1");

	// Verify run row closed & lease cleared
	const runAfter = (
		await client.execute(
			"SELECT status, error, finished_at, restart_claim_token FROM runs WHERE run_id = 'item-run-dead'",
		)
	).rows[0];
	assert.equal(runAfter?.status, "aborted");
	assert.match(String(runAfter?.error), /orphaned: worker pod crashed/);
	assert.ok(runAfter?.finished_at);
	assert.equal(runAfter?.restart_claim_token, null);

	// Verify audit event
	const events = (
		await client.execute(
			"SELECT type, payload_json FROM run_events WHERE run_id = 'item-run-dead'",
		)
	).rows;
	assert.equal(events.length, 1);
	assert.equal(events[0]?.type, "run_orphaned_finalized");

	// Verify pipeline_runs header AND stats_json counts reconciled atomically!
	const prAfter = (
		await client.execute(
			"SELECT status, finished_at, stats_json FROM pipeline_runs WHERE pipeline_run_id = 'pr-orphan-1'",
		)
	).rows[0];
	assert.equal(prAfter?.status, "aborted");
	assert.ok(prAfter?.finished_at);
	const stats = JSON.parse(String(prAfter?.stats_json)) as {
		counts: Record<string, number>;
		total: number;
		costUsd: number;
	};
	assert.equal(stats.total, 2);
	assert.equal(stats.counts.done, 1);
	assert.equal(stats.counts.aborted, 1);
	assert.equal(stats.counts.running, 0);
	assert.equal(stats.costUsd, 0.02);

	// Refuses finalizing an already-done run
	await assert.rejects(
		() =>
			finalizeOrphanedRun(client, "item-run-done", {
				reason: "should fail",
			}),
		(err: unknown) => err instanceof TerminalRunError,
	);
});

test("repositories: findCampaignsReadyForBatchSync & hasUnrecoveredFailedBatchItems handle live vs dead PID leases, retry expressions, and rollup", async (t) => {
	const dir = tempDir("aqven-repo-batch-");
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const dbUrl = `file:${path.join(dir, "platform.db")}`;
	const client = await createPlatformDb(dbUrl);
	t.after(() => client.close());

	assert.equal(await hasBatchTables(client), true);
	assert.equal(await hasActiveRemoteBatches(client), false);

	await client.execute(
		`INSERT INTO definitions (hash, kind, id, version, content_json)
		 VALUES ('hash-batch-pipe', 'pipeline', 'pipe.batch', '1', '{}')`,
	);

	// Campaign 1: live worker PID holds execution lease -> NOT ready for batch sync
	const nowIso = new Date().toISOString();
	await client.execute({
		sql: `INSERT INTO pipeline_runs (
			pipeline_run_id, pipeline_hash, pipeline_id, kind, status,
			dataset_ref, mode, on_check_fail, concurrency, items_total, started_at
		) VALUES ('pr-live-lease', 'hash-batch-pipe', 'pipe.batch', 'full', 'waiting_batch', 'd.json', 'settle', 'block', 1, 1, '2026-06-01T00:00:01.000Z')`,
	});
	await client.execute({
		sql: `INSERT INTO runs (
			run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
			pipeline_run_id, pipeline_id, item_key, resolved_policy_json,
			restart_claim_pid, restart_claimed_at, restart_claim_token
		) VALUES (
			'run-live-1', 'hash-batch-pipe', 'pipe.batch', 'full', 'running', 'd.json', 'ih',
			'pr-live-lease', 'pipe.batch', 'k1', '{}', ?, ?, 'live-tok-1'
		)`,
		args: [process.pid, nowIso],
	});
	await client.execute(
		`INSERT INTO pipeline_stage_results (
			pipeline_run_id, run_id, item_key, stage_id, node_kind, status
		) VALUES ('pr-live-lease', 'run-live-1', 'k1', 's1', 'probe', 'waiting_batch')`,
	);

	// Campaign 2: dead worker PID lease + settled batch job -> READY for batch sync (with orphanedRunIds!)
	await client.execute(
		`INSERT INTO pipeline_runs (
			pipeline_run_id, pipeline_hash, pipeline_id, kind, status,
			dataset_ref, mode, on_check_fail, concurrency, items_total, started_at
		) VALUES ('pr-dead-lease', 'hash-batch-pipe', 'pipe.batch', 'full', 'running', 'd.json', 'settle', 'block', 1, 1, '2026-06-01T00:00:02.000Z')`,
	);
	await client.execute(
		`INSERT INTO runs (
			run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
			pipeline_run_id, pipeline_id, item_key, resolved_policy_json,
			restart_claim_pid, restart_claimed_at, restart_claim_token
		) VALUES (
			'run-dead-2', 'hash-batch-pipe', 'pipe.batch', 'full', 'running', 'd.json', 'ih',
			'pr-dead-lease', 'pipe.batch', 'k2', '{}', 99999992, '2026-01-01T00:00:00.000Z', 'dead-tok-2'
		)`,
	);
	await client.execute(
		`INSERT INTO pipeline_stage_results (
			pipeline_run_id, run_id, item_key, stage_id, node_kind, status
		) VALUES ('pr-dead-lease', 'run-dead-2', 'k2', 's1', 'probe', 'waiting_batch')`,
	);
	await client.execute(
		`INSERT INTO batch_jobs (
			batch_job_id, pipeline_run_id, pipeline_id, stage_id,
			transport_id, endpoint, model_requested, batch_model_id, status, total_requests
		) VALUES ('bj-done-2', 'pr-dead-lease', 'pipe.batch', 's1', 'mock', 'chat', 'm1', 'm1', 'completed', 1)`,
	);

	// Campaign 3: waiting_batch with an unrecovered failed batch item
	await client.execute(
		`INSERT INTO pipeline_runs (
			pipeline_run_id, pipeline_hash, pipeline_id, kind, status,
			dataset_ref, mode, on_check_fail, concurrency, items_total, started_at
		) VALUES ('pr-unrecovered', 'hash-batch-pipe', 'pipe.batch', 'full', 'waiting_batch', 'd.json', 'settle', 'block', 1, 1, '2026-06-01T00:00:03.000Z')`,
	);
	await client.execute(
		`INSERT INTO runs (
			run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
			pipeline_run_id, pipeline_id, item_key, resolved_policy_json, suspend_json
		) VALUES (
			'run-unrec-3', 'hash-batch-pipe', 'pipe.batch', 'full', 'suspended', 'd.json', 'ih',
			'pr-unrecovered', 'pipe.batch', 'k3', '{}', '{"reasonCode":"waiting_batch"}'
		)`,
	);
	await client.execute(
		`INSERT INTO batch_jobs (
			batch_job_id, pipeline_run_id, pipeline_id, stage_id,
			transport_id, endpoint, model_requested, batch_model_id, status, total_requests
		) VALUES ('bj-failed-3', 'pr-unrecovered', 'pipe.batch', 's1', 'mock', 'chat', 'm1', 'm1', 'failed', 1)`,
	);
	await client.execute(
		`INSERT INTO batch_job_items (
			batch_job_id, custom_id, pipeline_run_id, run_id, item_key,
			stage_id, request_hash, model_requested, status, request_json
		) VALUES (
			'bj-failed-3', 'cid-1', 'pr-unrecovered', 'run-unrec-3', 'k3',
			's1', 'req-hash-3', 'm1', 'failed', '{}'
		)`,
	);

	// Verify hasUnrecoveredFailedBatchItems & CAN_RETRY_BATCH_SELECT_EXPR
	assert.equal(
		await hasUnrecoveredFailedBatchItems(client, {
			pipelineRunId: "pr-unrecovered",
		}),
		true,
	);
	const canRetryBefore = await client.execute(
		`SELECT j.batch_job_id, ${CAN_RETRY_BATCH_SELECT_EXPR}
		 FROM batch_jobs j WHERE j.batch_job_id = 'bj-failed-3'`,
	);
	assert.equal(Number(canRetryBefore.rows[0]?.can_retry), 1);

	// Under default 'park' policy, ONLY pr-dead-lease is ready (pr-live-lease has live PID; pr-unrecovered has failed item)
	const readyPark = await findCampaignsReadyForBatchSync(client, {
		onBatchFail: "park",
	});
	assert.deepEqual(
		readyPark.map((c) => c.pipelineRunId),
		["pr-dead-lease"],
	);
	assert.deepEqual(readyPark[0]?.orphanedRunIds, ["run-dead-2"]);
	assert.equal(await hasPendingBatchSyncWork(client), true);

	// '%' literal prefix filter must NOT match campaigns as a wildcard!
	assert.deepEqual(
		await findCampaignsReadyForBatchSync(client, { pipelineRunId: "%" }),
		[],
	);

	// Under 'fallback_sync' policy, pr-unrecovered IS also included
	const readyFallback = await findCampaignsReadyForBatchSync(client, {
		onBatchFail: "fallback_sync",
	});
	assert.deepEqual(
		readyFallback.map((c) => c.pipelineRunId),
		["pr-dead-lease", "pr-unrecovered"],
	);

	// Once a superseding completed batch item exists, hasUnrecoveredFailedBatchItems becomes false and can_retry becomes 0
	await client.execute(
		`INSERT INTO batch_jobs (
			batch_job_id, pipeline_run_id, pipeline_id, stage_id,
			transport_id, endpoint, model_requested, batch_model_id, status, total_requests
		) VALUES ('bj-retry-3', 'pr-unrecovered', 'pipe.batch', 's1', 'mock', 'chat', 'm1', 'm1', 'completed', 1)`,
	);
	await client.execute(
		`INSERT INTO batch_job_items (
			batch_job_id, custom_id, pipeline_run_id, run_id, item_key,
			stage_id, request_hash, model_requested, status, request_json
		) VALUES (
			'bj-retry-3', 'cid-1-retry', 'pr-unrecovered', 'run-unrec-3', 'k3',
			's1', 'req-hash-3', 'm1', 'completed', '{}'
		)`,
	);
	assert.equal(
		await hasUnrecoveredFailedBatchItems(client, {
			pipelineRunId: "pr-unrecovered",
		}),
		false,
	);
	const canRetryAfter = await client.execute(
		`SELECT j.batch_job_id, ${CAN_RETRY_BATCH_SELECT_EXPR}
		 FROM batch_jobs j WHERE j.batch_job_id = 'bj-failed-3'`,
	);
	assert.equal(Number(canRetryAfter.rows[0]?.can_retry), 0);

	// Finalize dead-PID orphan via finalizeOrphanedPipelineItemRuns & verify rollup via Journal
	const finalized = await finalizeOrphanedPipelineItemRuns(
		client,
		"pr-dead-lease",
		["run-dead-2", "run-live-1"],
		"dead batch owner",
	);
	assert.deepEqual(finalized, ["run-dead-2"]);

	const journal = new Journal(client);
	const rollup = await computeAndPersistCampaignRollup(
		client,
		journal,
		"pr-unrecovered",
	);
	assert.equal(rollup.status, "waiting_batch");
	assert.equal(rollup.counts.waitingBatch, 1);
});
