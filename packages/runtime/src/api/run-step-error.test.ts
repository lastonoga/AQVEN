/**
 * Step error + retry-trace visibility (matrix K=3 rep3 d61f0571, 25.11 08:01):
 * the failed clean-group step persisted steps.error AND two llm_retry
 * schema_validation repair rounds in run_events, but the run-detail mapper
 * dropped both — the API/UI showed an error step with no cause.
 *
 * Fixture = the REAL persisted rows of run d61f0571-6ac4-48c8-8415-49cca5bef0eb
 * (error message, 2 repair rounds with issuesTop, 3 ok/stop attempts — usage
 * trimmed to the cost/token fields the mapper reads). Fail-before targets:
 *  - M1 «mapper drops step.error» (the ORIGINAL bug) → error assertions red;
 *  - M2 «mapper drops the llm_retry projection» → retryTrace assertions red;
 *  - M3 «fabricated class fallback» → unknown-class passthrough red.
 * Healthy runs must stay ADDITIVE-ONLY: no error/retryTrace keys appear on
 * steps without persisted errors/retries (byte-identical payload shape).
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createPlatformDb, createPlatformReadDb } from "@aqven/db";
import type { Step } from "@aqven/shared";
import type { ApiContext } from "./context";
import { createApiApp } from "./routes";
import { eventText, retryTraceByStage } from "./runs";

const RUN_ID = "d61f0571-6ac4-48c8-8415-49cca5bef0eb";
const HEALTHY_ID = "healthy-0000-0000-0000-000000000001";
const PROBE_ID = "zone.clean-dedup";
const HASH = "5a7316ee5b7b07c26a906084acba6195236b04c64d87b3438023d235d61bafd2";
const STEP_ERROR = "No object generated: response did not match schema.";
const RUN_ERROR =
	"workflow produced no result — failed steps: clean-group: No object generated: response did not match schema.";
const RETRY_MESSAGE =
	"[schema_validation] No object generated: response did not match schema.";
const ISSUE = {
	code: "custom",
	message: "mergeInto targets a dropped zone: zone-0108",
	path: "decisions.98.mergeInto",
};
const POLICY =
	'{"concurrency":"max","concurrencyLimit":64,"maxRetries":3,"retry":"standard"}';

function repairPayload(round: number): string {
	return JSON.stringify({
		class: "schema_validation",
		details: {
			issuesCount: 1,
			issuesTop: [ISSUE],
			repair: true,
			round,
		},
		message: RETRY_MESSAGE,
		retryable: true,
		stage: "clean-group",
	});
}

async function fixture() {
	const root = mkdtempSync(path.join(tmpdir(), "api-step-error-"));
	const dbPath = path.join(root, "platform.db");
	const writer = await createPlatformDb(`file:${dbPath}`);
	await writer.execute({
		sql: "INSERT INTO definitions (hash, kind, id, version, content_json, created_at) VALUES (?, 'probe', ?, '7', ?, '2026-11-24T21:00:00.000Z')",
		args: [
			HASH,
			PROBE_ID,
			JSON.stringify({
				id: PROBE_ID,
				graph: {
					nodes: [
						{ id: "pre-pass", pattern: "func", type: "func" },
						{ id: "embed", pattern: "func", type: "func" },
						{ id: "embed-merge", pattern: "func", type: "func" },
						{ id: "clean-group", pattern: "func", type: "func" },
					],
				},
			}),
		],
	});
	/* The real failed run: status error + runs.error + 4 steps (clean-group
	   error with steps.error) + 3 ok/stop attempts + 2 repair rounds. */
	await writer.execute({
		sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
		      matrix_id, variant_json, model_requested, resolved_policy_json, error, started_at, finished_at)
		      VALUES (?, ?, ?, 'full', 'error', '.aqven/runs/zone.extract-batched/e8e76184.result.json', 'input-hash',
		      'stab-zone.clean-dedup-2026-11-250801', '{"rep":3}', 'deepseek/deepseek-v4.1-flash-1017', ?, ?,
		      '2026-11-25T08:01:56.634Z', '2026-11-25T08:04:01.885Z')`,
		args: [RUN_ID, HASH, PROBE_ID, POLICY, RUN_ERROR],
	});
	const steps = [
		[
			"4589bd79",
			"pre-pass",
			"success",
			"2026-11-25T08:01:56.761Z",
			"2026-11-25T08:01:56.863Z",
			null,
		],
		[
			"7874eb67",
			"embed",
			"success",
			"2026-11-25T08:01:56.965Z",
			"2026-11-25T08:02:00.280Z",
			null,
		],
		[
			"ca684319",
			"embed-merge",
			"success",
			"2026-11-25T08:02:00.562Z",
			"2026-11-25T08:02:00.670Z",
			null,
		],
		[
			"827eab7c",
			"clean-group",
			"error",
			"2026-11-25T08:02:00.744Z",
			"2026-11-25T08:04:01.686Z",
			STEP_ERROR,
		],
	] as const;
	for (const [rowId, stepId, status, startedAt, finishedAt, error] of steps) {
		await writer.execute({
			sql: `INSERT INTO steps (step_row_id, run_id, step_id, step_type, status, started_at, finished_at, error)
			      VALUES (?, ?, ?, 'func', ?, ?, ?, ?)`,
			args: [
				`${rowId}-real`,
				RUN_ID,
				stepId,
				status,
				startedAt,
				finishedAt,
				error,
			],
		});
	}
	/* Native andAgent / andDoUntil calls are journaled with a REAL step_row_id.
	 * Their stage is the loop id, not the concrete iteration step_id. */
	for (const [rowId, stepId, startedAt] of [
		["critic-row-1", "critic-loop[1]", "2026-11-25T08:04:10.000Z"],
		["critic-row-2", "critic-loop[2.1]", "2026-11-25T08:04:20.000Z"],
		["foreach-row", "extract[item-a]", "2026-11-25T08:04:30.000Z"],
	] as const) {
		await writer.execute({
			sql: `INSERT INTO steps (step_row_id, run_id, step_id, step_type, status, started_at, finished_at)
			      VALUES (?, ?, ?, 'loop-iteration', 'success', ?, ?)`,
			args: [rowId, RUN_ID, stepId, startedAt, startedAt],
		});
	}
	const attempts = [
		[
			"9691a1ec",
			1,
			44594,
			326203,
			5406,
			0.033557258,
			"2026-11-25T08:02:00.759Z",
		],
		[
			"b3c77336",
			2,
			40225,
			328827,
			5496,
			0.00283762136,
			"2026-11-25T08:02:45.491Z",
		],
		[
			"9e7c4167",
			3,
			35912,
			328827,
			5414,
			0.00257015976,
			"2026-11-25T08:03:25.744Z",
		],
	] as const;
	for (const [id, seq, durationMs, tin, tout, cost, startedAt] of attempts) {
		await writer.execute({
			sql: `INSERT INTO attempts (attempt_id, run_id, step_row_id, stage, agent_name, model_requested,
			      attempt_seq, status, finish_reason, usage_json, duration_ms, started_at)
			      VALUES (?, ?, NULL, 'clean-group', 'clean-dedup', 'deepseek/deepseek-v4.1-flash-1017',
			      ?, 'ok', 'stop', ?, ?, ?)`,
			args: [
				`${id}-real`,
				RUN_ID,
				seq,
				JSON.stringify({ inputTokens: tin, outputTokens: tout, raw: { cost } }),
				durationMs,
				startedAt,
			],
		});
	}
	for (const attempt of [
		{
			id: "critic-attempt-1",
			seq: 4,
			stepRowId: "critic-row-1",
			stage: "critic-loop",
			itemKey: "1",
			agent: "zone-prepare-critic",
		},
		{
			id: "revision-attempt-2",
			seq: 5,
			stepRowId: "critic-row-2",
			stage: "critic-loop",
			itemKey: "2",
			agent: "zone-prepare",
		},
		{
			id: "legacy-foreach-attempt",
			seq: 6,
			stepRowId: null,
			stage: "extract",
			itemKey: "item-a",
			agent: "legacy-agent",
		},
		{
			id: "actually-unassigned-attempt",
			seq: 7,
			stepRowId: null,
			stage: "missing-stage",
			itemKey: "missing-item",
			agent: "legacy-agent",
		},
		{
			id: "legacy-same-loop-attempt",
			seq: 8,
			stepRowId: null,
			stage: "critic-loop",
			itemKey: "1",
			agent: "legacy-critic",
		},
	] as const) {
		await writer.execute({
			sql: `INSERT INTO attempts (attempt_id, run_id, step_row_id, stage, item_key, agent_name, model_requested,
			      attempt_seq, status, finish_reason, prompt, model_messages, started_at)
			      VALUES (?, ?, ?, ?, ?, ?, 'deepseek/deepseek-v4.1-flash-1017', ?, 'ok', 'stop', '{}', '[]', ?)`,
			args: [
				attempt.id,
				RUN_ID,
				attempt.stepRowId,
				attempt.stage,
				attempt.itemKey,
				attempt.agent,
				attempt.seq,
				"2026-11-25T08:04:40.000Z",
			],
		});
	}
	await writer.execute({
		sql: "INSERT INTO run_events (run_id, type, payload_json, created_at) VALUES (?, 'llm_retry', ?, '2026-11-25T08:02:45.483Z')",
		args: [RUN_ID, repairPayload(1)],
	});
	await writer.execute({
		sql: "INSERT INTO run_events (run_id, type, payload_json, created_at) VALUES (?, 'llm_retry', ?, '2026-11-25T08:03:25.738Z')",
		args: [RUN_ID, repairPayload(2)],
	});
	await writer.execute({
		sql: "INSERT INTO run_events (run_id, type, payload_json, created_at) VALUES (?, 'run_finished', ?, '2026-11-25T08:04:01.885Z')",
		args: [RUN_ID, JSON.stringify({ error: RUN_ERROR, status: "error" })],
	});
	/* Healthy run: same probe, one success step, one ok attempt, NO retries,
	   NO error — the additive-only control (payload shape must not change). */
	await writer.execute({
		sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref, input_hash,
		      model_requested, resolved_policy_json, started_at, finished_at)
		      VALUES (?, ?, ?, 'full', 'done', 'datasets/test.json', 'input-hash', 'model-v1', ?,
		      '2026-11-25T08:10:00.000Z', '2026-11-25T08:11:00.000Z')`,
		args: [HEALTHY_ID, HASH, PROBE_ID, POLICY],
	});
	await writer.execute({
		sql: `INSERT INTO steps (step_row_id, run_id, step_id, step_type, status, input_json, output_json, started_at, finished_at)
		      VALUES ('healthy-s1', ?, 'pre-pass', 'func', 'success', '{"a":1}', '{"b":2}',
		      '2026-11-25T08:10:00.100Z', '2026-11-25T08:10:01.000Z')`,
		args: [HEALTHY_ID],
	});
	await writer.execute({
		sql: "INSERT INTO run_events (run_id, type, payload_json, created_at) VALUES (?, 'run_finished', '{\"status\":\"done\"}', '2026-11-25T08:11:00.000Z')",
		args: [HEALTHY_ID],
	});
	writer.close();
	const client = await createPlatformReadDb(`file:${dbPath}`);
	const ctx: ApiContext = {
		client,
		probes: new Map([
			[
				PROBE_ID,
				{ definition: { id: PROBE_ID, version: 7 }, dir: "clean-dedup" },
			],
		]),
		probeErrors: [],
		config: undefined,
		probeDir: path.join(root, "probes"),
		dbUrl: `file:${dbPath}`,
	};
	return {
		ctx,
		app: createApiApp(ctx),
		close: () => client.close(),
	};
}

async function detailOf(
	app: ReturnType<typeof createApiApp>,
	id: string,
): Promise<{ steps: Step[]; events: { at: string; text: string }[] }> {
	const res = await app.request(`/api/runs/${id}`);
	assert.equal(res.status, 200);
	return (await res.json()) as {
		steps: Step[];
		events: { at: string; text: string }[];
	};
}

test("step.error propagates the persisted steps.error (M1: mapper drops it)", async () => {
	const f = await fixture();
	try {
		const run = await detailOf(f.app, RUN_ID);
		const failed = run.steps.find((s) => s.id === "clean-group");
		assert.ok(failed);
		assert.equal(failed.status, "error");
		// The exact persisted message — the cause the UI never showed.
		assert.equal(failed.error, STEP_ERROR);
		// Healthy sibling steps carry NO error key (additive only).
		for (const s of run.steps.filter((x) => x.id !== "clean-group")) {
			assert.ok(!("error" in s), `step ${s.id} must not carry an error key`);
		}
	} finally {
		f.close();
	}
});

test("retryTrace projects both persisted repair rounds with issuesTop (M2: projection dropped)", async () => {
	const f = await fixture();
	try {
		const run = await detailOf(f.app, RUN_ID);
		const failed = run.steps.find((s) => s.id === "clean-group");
		assert.ok(failed?.retryTrace, "failed step must carry the retry trace");
		assert.equal(failed.retryTrace.length, 2);
		const [r1, r2] = failed.retryTrace;
		assert.equal(r1.class, "schema_validation");
		assert.equal(r1.repair, true);
		assert.equal(r1.round, 1);
		assert.equal(r2.round, 2);
		assert.equal(r1.message, RETRY_MESSAGE);
		assert.equal(r1.issuesCount, 1);
		assert.deepEqual(r1.issuesTop, [ISSUE]);
		assert.deepEqual(r2.issuesTop, [ISSUE]);
		assert.equal(r1.at, "2026-11-25T08:02:45.483Z");
		assert.equal(r2.at, "2026-11-25T08:03:25.738Z");
		// All 3 LLM calls are ok/stop — the failure is AFTER them (repair).
		assert.equal(failed.attempts.length, 3);
		assert.ok(failed.attempts.every((a) => a.status === "ok"));
		// Steps without retries carry NO trace key; payload stays compact.
		for (const s of run.steps.filter((x) => x.id !== "clean-group")) {
			assert.ok(!("retryTrace" in s), `step ${s.id} must not carry a trace`);
		}
		assert.ok(
			JSON.stringify(run).length < 100_000,
			"run detail must stay under the lazy-io 100KB budget",
		);
	} finally {
		f.close();
	}
});

test("unknown llm_retry class passes through raw, never fabricated (M3)", async () => {
	const f = await fixture();
	try {
		const writer = await createPlatformDb(f.ctx.dbUrl);
		await writer.execute({
			sql: "INSERT INTO run_events (run_id, type, payload_json, created_at) VALUES (?, 'llm_retry', ?, '2026-11-25T08:03:50.000Z')",
			args: [
				RUN_ID,
				JSON.stringify({
					class: "brand_new_class",
					retryable: true,
					message: "something else",
					stage: "clean-group",
					attempt: 1,
					maxRetries: 3,
				}),
			],
		});
		writer.close();
		const run = await detailOf(f.app, RUN_ID);
		const trace = run.steps.find((s) => s.id === "clean-group")?.retryTrace;
		assert.ok(trace);
		const transport = trace.find((e) => e.class === "brand_new_class");
		assert.ok(transport, "unknown class must survive the projection raw");
		assert.equal(transport.repair, false);
		assert.equal(transport.attempt, 1);
		assert.equal(transport.maxRetries, 3);
		assert.equal(transport.message, "something else");
		assert.equal(transport.round, undefined);
		assert.equal(transport.issuesTop, undefined);
	} finally {
		f.close();
	}
});

test("andAgent loop attempts join by step_row_id; legacy rows use stage/item fallback", async () => {
	const f = await fixture();
	try {
		const run = await detailOf(f.app, RUN_ID);
		const byId = new Map(run.steps.map((step) => [step.id, step]));
		assert.deepEqual(
			byId.get("critic-loop[1]")?.attempts.map((a) => a.n),
			[4, 8],
			"modern and legacy attempts merge in attempt_seq order on the same step",
		);
		assert.deepEqual(
			byId.get("critic-loop[2.1]")?.attempts.map((a) => a.n),
			[5],
			"revision belongs to its concrete nested loop step",
		);
		assert.deepEqual(
			byId.get("extract[item-a]")?.attempts.map((a) => a.n),
			[6],
			"legacy foreach attempt falls back to stage[itemKey]",
		);
		assert.deepEqual(
			byId.get("clean-group")?.attempts.map((a) => a.n),
			[1, 2, 3],
			"legacy simple-stage mapping is preserved",
		);
		assert.deepEqual(
			byId.get("(unassigned attempts)")?.attempts.map((a) => a.n),
			[7],
			"only a genuinely unmatched attempt remains unassigned",
		);
	} finally {
		f.close();
	}
});

test("healthy run payload shape is additive-only (no new keys anywhere)", async () => {
	const f = await fixture();
	try {
		const res = await f.app.request(`/api/runs/${HEALTHY_ID}`);
		assert.equal(res.status, 200);
		const body = await res.text();
		const run = JSON.parse(body);
		assert.equal(run.steps.length, 1);
		const step = run.steps[0];
		assert.deepEqual(Object.keys(step).sort(), [
			"attempts",
			"costUsd",
			"durationMs",
			"id",
			"inputJson",
			"outputJson",
			"pattern",
			"purpose",
			"status",
		]);
		assert.ok(!body.includes("retryTrace"));
		assert.ok(!body.includes('"error"'));
	} finally {
		f.close();
	}
});

test("events log renders the llm_retry class/round/message (was empty reason)", async () => {
	const f = await fixture();
	try {
		const run = await detailOf(f.app, RUN_ID);
		const retryTexts = run.events.filter((e) => e.text.startsWith("LLM retry"));
		assert.equal(retryTexts.length, 2);
		assert.ok(
			retryTexts[0].text.includes("schema_validation"),
			`class must be visible: ${retryTexts[0].text}`,
		);
		assert.ok(
			retryTexts[0].text.includes("round 1"),
			`round must be visible: ${retryTexts[0].text}`,
		);
		assert.ok(
			retryTexts[0].text.includes("No object generated"),
			`message must be visible: ${retryTexts[0].text}`,
		);
	} finally {
		f.close();
	}
});

test("retry trace preserves until-success budget instead of implying a bounded cap", () => {
	const traces = retryTraceByStage([
		{
			type: "llm_retry",
			createdAt: "2026-11-28T08:00:00.000Z",
			payload: {
				stage: "critic-loop",
				class: "rate_limited",
				attempt: 7,
				maxRetries: 6,
				retryBudget: "until_success",
			},
		},
	]);
	const entry = traces.get("critic-loop")?.[0];
	assert.equal(entry?.attempt, 7);
	assert.equal(entry?.maxRetries, 6);
	assert.equal(entry?.retryBudget, "until_success");
});

test("attempt.error.code reads error_details_json.class/code and projects providerObserved", async () => {
	const f = await fixture();
	try {
		const writer = await createPlatformDb(f.ctx.dbUrl);
		await writer.execute({
			sql: `INSERT INTO attempts (attempt_id, run_id, step_row_id, stage, agent_name, model_requested,
			      model_observed, provider_observed, attempt_seq, status, finish_reason, error, error_details_json, started_at)
			      VALUES
			      ('err-rate', ?, '827eab7c-real', 'clean-group', 'clean-dedup', 'm1', 'm1-obs', 'deepinfra/fp4', 9, 'error', 'error', '429 limit', ?, '2026-11-25T08:04:50.000Z'),
			      ('err-code', ?, '827eab7c-real', 'clean-group', 'clean-dedup', 'm1', 'm1-obs', NULL, 10, 'error', 'error', 'custom fail', ?, '2026-11-25T08:04:51.000Z'),
			      ('err-plain', ?, '827eab7c-real', 'clean-group', 'clean-dedup', 'm1', NULL, NULL, 11, 'error', 'error', 'plain fail', NULL, '2026-11-25T08:04:52.000Z')`,
			args: [
				RUN_ID,
				JSON.stringify({
					class: "rate_limited",
					retryable: true,
					statusCode: 429,
				}),
				RUN_ID,
				JSON.stringify({ code: "E_PROVIDER_TIMEOUT" }),
				RUN_ID,
			],
		});
		writer.close();
		const run = await detailOf(f.app, RUN_ID);
		const failed = run.steps.find((s) => s.id === "clean-group");
		assert.ok(failed);
		const byAttemptId = new Map(failed.attempts.map((a) => [a.id, a]));
		const rateAttempt = byAttemptId.get("err-rate");
		assert.equal(rateAttempt?.providerObserved, "deepinfra/fp4");
		assert.equal(rateAttempt?.error?.code, "rate_limited");
		assert.equal(rateAttempt?.error?.message, "429 limit");

		const codeAttempt = byAttemptId.get("err-code");
		assert.ok(codeAttempt);
		assert.ok(!("providerObserved" in codeAttempt));
		assert.equal(codeAttempt.error?.code, "E_PROVIDER_TIMEOUT");

		const plainAttempt = byAttemptId.get("err-plain");
		assert.equal(plainAttempt?.error?.code, "error");
	} finally {
		f.close();
	}
});

test("step hierarchy projects parentStepRowId, parentStepId, and iteration onto flat steps", async () => {
	const f = await fixture();
	try {
		const writer = await createPlatformDb(f.ctx.dbUrl);
		await writer.execute({
			sql: "UPDATE definitions SET content_json = ? WHERE hash = ?",
			args: [
				JSON.stringify({
					id: PROBE_ID,
					graph: {
						nodes: [
							{ id: "pre-pass", pattern: "func", type: "func" },
							{
								id: "divergent-stage",
								pattern: "divergent",
								type: "parallel-all",
								children: [{ id: "branch-a", pattern: "task", type: "func" }],
							},
						],
					},
				}),
				HASH,
			],
		});
		await writer.execute({
			sql: `INSERT INTO steps (step_row_id, run_id, step_id, step_type, parent_step_row_id, status, started_at, finished_at)
			      VALUES
			      ('child-row-1', ?, 'nested-substep', 'func', '4589bd79-real', 'success', '2026-11-25T08:05:00.000Z', '2026-11-25T08:05:01.000Z'),
			      ('branch-row-a', ?, 'branch-a', 'func', NULL, 'success', '2026-11-25T08:05:02.000Z', '2026-11-25T08:05:03.000Z'),
			      ('foreach-item-row-1', ?, 'extract[item-a]', 'foreach-item', NULL, 'success', '2026-11-25T08:05:04.000Z', '2026-11-25T08:05:05.000Z')`,
			args: [RUN_ID, RUN_ID, RUN_ID],
		});
		writer.close();
		const run = await detailOf(f.app, RUN_ID);
		const byId = new Map(run.steps.map((s) => [s.id, s]));

		const nested = byId.get("nested-substep");
		assert.equal(nested?.parentStepRowId, "4589bd79-real");
		assert.equal(nested?.parentStepId, "pre-pass");
		assert.equal(nested?.iteration, undefined);

		const branch = byId.get("branch-a");
		assert.equal(branch?.parentStepRowId, undefined);
		assert.equal(branch?.parentStepId, "divergent-stage");

		const loop1 = byId.get("critic-loop[1]");
		assert.equal(loop1?.parentStepId, "critic-loop");
		assert.equal(loop1?.iteration, 1);

		const loop2 = byId.get("critic-loop[2.1]");
		assert.equal(loop2?.parentStepId, "critic-loop");
		assert.equal(loop2?.iteration, 2);

		const foreachItem = byId.get("extract[item-a]");
		assert.equal(foreachItem?.parentStepId, "extract");
		assert.equal(foreachItem?.iteration, undefined);

		// Flat array preserved: parent and child steps are both top-level entries
		assert.ok(byId.has("pre-pass"));
		assert.ok(byId.has("nested-substep"));
	} finally {
		f.close();
	}
});

test("stepRowId-scoped retryTrace isolates sibling steps sharing the same stage/stepId", async () => {
	const f = await fixture();
	try {
		const writer = await createPlatformDb(f.ctx.dbUrl);
		await writer.execute({
			sql: `INSERT INTO steps (step_row_id, run_id, step_id, step_type, status, started_at, finished_at)
			      VALUES
			      ('critic-row-iter-1', ?, 'critic-loop-critic', 'func', 'success', '2026-11-25T08:06:00.000Z', '2026-11-25T08:06:01.000Z'),
			      ('critic-row-iter-2', ?, 'critic-loop-critic', 'func', 'success', '2026-11-25T08:06:02.000Z', '2026-11-25T08:06:03.000Z')`,
			args: [RUN_ID, RUN_ID],
		});
		await writer.execute({
			sql: "INSERT INTO run_events (run_id, type, payload_json, created_at) VALUES (?, 'llm_retry', ?, '2026-11-25T08:06:00.500Z')",
			args: [
				RUN_ID,
				JSON.stringify({
					stage: "critic-loop-critic",
					stepRowId: "critic-row-iter-1",
					class: "schema_validation",
					details: {
						repair: true,
						round: 1,
						issuesCount: 1,
						issuesTop: [ISSUE],
					},
					message: "repair on iter 1 only",
				}),
			],
		});
		writer.close();

		const run = await detailOf(f.app, RUN_ID);
		const criticSteps = run.steps.filter((s) => s.id === "critic-loop-critic");
		assert.equal(criticSteps.length, 2);
		assert.equal(criticSteps[0]?.retryTrace?.length, 1);
		assert.equal(
			criticSteps[0]?.retryTrace?.[0]?.message,
			"repair on iter 1 only",
		);
		assert.ok(
			!("retryTrace" in (criticSteps[1] ?? {})),
			"second iteration with same stepId must NOT inherit iter 1 retryTrace",
		);
	} finally {
		f.close();
	}
});

test("llm_fallback formats fromModel -> nextModel and fallbackStage cleanly in eventText and run events", async () => {
	assert.equal(
		eventText("llm_fallback", {
			fromModel: "model-a",
			nextModel: "model-b",
			fallbackStage: "primary",
			stage: "propose",
			class: "rate_limited",
			message: "429 quota exceeded",
		}),
		"LLM fallback model-a -> model-b (propose, fallbackStage=primary, rate_limited): 429 quota exceeded",
	);
	assert.equal(
		eventText("llm_fallback", {
			fromModel: "model-a",
			nextModel: null,
			error: "no more fallbacks",
		}),
		"LLM fallback model-a -> none: no more fallbacks",
	);

	assert.equal(
		eventText("llm_fallback", {
			fromModel: "model-a",
			nextModel: "model-b",
			fallbackStage: "primary",
			stage: "propose",
			error: {
				class: "rate_limited",
				retryable: true,
				message: "429 quota exceeded",
				statusCode: 429,
			},
		}),
		"LLM fallback model-a -> model-b (propose, fallbackStage=primary, rate_limited): 429 quota exceeded",
	);
	assert.equal(
		eventText("llm_fallback", {
			fromModel: "model-a",
			nextModel: null,
			error: "no more fallbacks",
		}),
		"LLM fallback model-a -> none: no more fallbacks",
	);

	const f = await fixture();
	try {
		const writer = await createPlatformDb(f.ctx.dbUrl);
		await writer.execute({
			sql: "INSERT INTO run_events (run_id, type, payload_json, created_at) VALUES (?, 'llm_fallback', ?, '2026-11-25T08:03:55.000Z')",
			args: [
				RUN_ID,
				JSON.stringify({
					stage: "clean-group",
					stepRowId: "827eab7c-real",
					fallbackStage: "primary",
					fromModel: "deepseek/v4",
					nextModel: "google/gemini-2.5-flash",
					error: {
						class: "provider_unavailable",
						retryable: true,
						message: "upstream 503",
						statusCode: 503,
					},
				}),
			],
		});
		writer.close();
		const run = await detailOf(f.app, RUN_ID);
		const fallbackEvent = run.events.find((e) =>
			e.text.startsWith("LLM fallback"),
		);
		assert.ok(fallbackEvent);
		assert.ok(
			fallbackEvent.text.includes("deepseek/v4 -> google/gemini-2.5-flash"),
		);
		assert.ok(fallbackEvent.text.includes("fallbackStage=primary"));
		assert.ok(fallbackEvent.text.includes("provider_unavailable"));
		assert.ok(fallbackEvent.text.includes("upstream 503"));
	} finally {
		f.close();
	}
});

test("stepHierarchyOf nests historical composite helpers (-initial/-finalize/-result/-prepare) without persisted parentStepId", async () => {
	const f = await fixture();
	try {
		const writer = await createPlatformDb(f.ctx.dbUrl);
		await writer.execute({
			sql: "UPDATE definitions SET content_json = ? WHERE hash = ?",
			args: [
				JSON.stringify({
					id: PROBE_ID,
					graph: {
						nodes: [
							{
								id: "zone-divergent",
								type: "parallel-all",
								pattern: "diverge",
								children: [
									{ id: "zone-divergent-glm", type: "agent", pattern: "agent" },
									{
										id: "zone-divergent-deepseek",
										type: "agent",
										pattern: "agent",
									},
								],
							},
							{ id: "zone-divergent-result", type: "func", pattern: "task" },
							{ id: "converge-prepare", type: "func", pattern: "embed" },
							{ id: "converge", type: "func", pattern: "merge" },
							{
								id: "critic-loop-initial",
								type: "func",
								pattern: "critic-initial",
							},
							{
								id: "critic-loop",
								type: "loop",
								pattern: "loop",
								children: [
									{
										id: "critic-loop-writer",
										type: "agent",
										pattern: "agent",
									},
								],
							},
							{ id: "critic-loop-finalize", type: "func", pattern: "task" },
						],
					},
				}),
				HASH,
			],
		});
		await writer.execute({
			sql: `INSERT INTO steps (step_row_id, run_id, step_id, step_type, parent_step_row_id, status, started_at, finished_at)
			      VALUES
			      ('row-div-glm', ?, 'zone-divergent-glm', 'func', NULL, 'success', '2026-11-25T08:04:01.000Z', '2026-11-25T08:04:02.000Z'),
			      ('row-div-res', ?, 'zone-divergent-result', 'func', NULL, 'success', '2026-11-25T08:04:03.000Z', '2026-11-25T08:04:04.000Z'),
			      ('row-conv-prep', ?, 'converge-prepare', 'func', NULL, 'success', '2026-11-25T08:04:05.000Z', '2026-11-25T08:04:06.000Z'),
			      ('row-conv', ?, 'converge', 'func', NULL, 'success', '2026-11-25T08:04:07.000Z', '2026-11-25T08:04:08.000Z'),
			      ('row-cl-init', ?, 'critic-loop-initial', 'initial-adapt', NULL, 'success', '2026-11-25T08:04:09.000Z', '2026-11-25T08:04:09.500Z'),
			      ('row-cl-fin', ?, 'critic-loop-finalize', 'func', NULL, 'success', '2026-11-25T08:04:25.000Z', '2026-11-25T08:04:26.000Z')`,
			args: [RUN_ID, RUN_ID, RUN_ID, RUN_ID, RUN_ID, RUN_ID],
		});
		writer.close();

		const run = await detailOf(f.app, RUN_ID);
		const byId = new Map(run.steps.map((s) => [s.id, s]));
		assert.equal(
			byId.get("zone-divergent-result")?.parentStepId,
			"zone-divergent",
		);
		assert.equal(byId.get("converge-prepare")?.parentStepId, "converge");
		assert.equal(byId.get("critic-loop-initial")?.parentStepId, "critic-loop");
		assert.equal(byId.get("critic-loop-finalize")?.parentStepId, "critic-loop");
		// Flat chronological array preserved
		const orderedIds = run.steps.map((s) => s.id);
		assert.ok(
			orderedIds.indexOf("converge-prepare") < orderedIds.indexOf("converge"),
		);
		assert.ok(
			orderedIds.indexOf("critic-loop-initial") <
				orderedIds.indexOf("critic-loop[1]"),
		);
		assert.ok(
			orderedIds.indexOf("critic-loop[2.1]") <
				orderedIds.indexOf("critic-loop-finalize"),
		);
	} finally {
		f.close();
	}
});
