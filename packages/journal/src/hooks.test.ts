import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { resolvePolicy, withScope } from "@aqven/core";
import { createPlatformDb } from "@aqven/db";
import type { AgentHooks } from "@voltagent/core";
import {
	EVENT_PREVIEW_MAX_CHARS,
	createJournalHooks,
	prepareJournalStep,
} from "./hooks";
import { Journal } from "./journal";

function tempDbUrl(): string {
	const dir = mkdtempSync(path.join(tmpdir(), "hooks-test-"));
	return `file:${path.join(dir, "test.db")}`;
}

async function setupRun(client: Awaited<ReturnType<typeof createPlatformDb>>) {
	const journal = new Journal(client);
	await journal.registerDefinition({
		hash: "h-hooks",
		kind: "probe",
		id: "probe-hooks",
		version: "1",
		content: {},
	});
	const runId = await journal.startRun({
		probeHash: "h-hooks",
		probeId: "probe-hooks",
		kind: "smoke",
		datasetRef: "ds",
		input: {},
		resolvedPolicy: resolvePolicy({}),
	});
	const stepRowId = await journal.startStep({
		runId,
		stepId: "extract",
		stepType: "func",
		input: { item: "x" },
	});
	return { journal, runId, stepRowId };
}

type FallbackArgs = Parameters<NonNullable<AgentHooks["onFallback"]>>[0];

test("onFallback emits llm_fallback event with step attribution and truncated error details", async () => {
	const client = await createPlatformDb(tempDbUrl());
	try {
		const { journal, runId, stepRowId } = await setupRun(client);
		const hooks = createJournalHooks(journal, {
			agentName: "extractor",
			modelRequested: "model-primary",
		});

		const hugeBody = "x".repeat(12_000);
		const upstreamError = Object.assign(new Error("Upstream server error"), {
			statusCode: 503,
			responseBody: hugeBody,
		});

		await withScope(
			{
				runId,
				policy: resolvePolicy({}),
				journal,
				stage: "extract",
				itemKey: "item-1",
				stepRowId,
			},
			async () => {
				await hooks.onFallback?.({
					context: { operationId: "op-1" },
					stage: "execute",
					fromModel: "model-primary",
					fromModelIndex: 0,
					maxRetries: 2,
					attempt: 2,
					error: upstreamError,
					nextModel: "model-fallback",
					nextModelIndex: 1,
				} as unknown as FallbackArgs);
			},
		);

		const events = await client.execute({
			sql: "SELECT type, payload_json FROM run_events WHERE run_id = ? AND type = 'llm_fallback'",
			args: [runId],
		});
		assert.equal(events.rows.length, 1);
		const payload = JSON.parse(String(events.rows[0]?.payload_json)) as {
			stepRowId: string;
			stage: string;
			itemKey: string;
			fromModel: string;
			nextModel: string | null;
			fallbackStage: string;
			error: {
				class: string;
				retryable: boolean;
				message: string;
				statusCode?: number;
				responseBody?: string;
			};
		};
		assert.equal(payload.stepRowId, stepRowId);
		assert.equal(payload.stage, "extract");
		assert.equal(payload.itemKey, "item-1");
		assert.equal(payload.fromModel, "model-primary");
		assert.equal(payload.nextModel, "model-fallback");
		assert.equal(payload.fallbackStage, "execute");
		assert.equal(payload.error.class, "upstream_error");
		assert.equal(payload.error.statusCode, 503);
		assert.equal(payload.error.message, "Upstream server error");
		assert.equal(payload.error.responseBody?.length, 8 * 1024);
	} finally {
		client.close();
	}
});

test("onFallback closes any open attempt as retried before next model opens a new attempt", async () => {
	const client = await createPlatformDb(tempDbUrl());
	try {
		const { journal, runId, stepRowId } = await setupRun(client);
		const hooks = createJournalHooks(journal, {
			agentName: "extractor",
			modelRequested: "model-a",
		});

		await withScope(
			{
				runId,
				policy: resolvePolicy({}),
				journal,
				stage: "extract",
				itemKey: "item-2",
				stepRowId,
			},
			async () => {
				const context = { operationId: "op-2" };
				await hooks.onPrepareModelMessages?.({
					modelMessages: [{ role: "user", content: "hello" }],
					context,
				} as unknown as Parameters<
					NonNullable<AgentHooks["onPrepareModelMessages"]>
				>[0]);

				await hooks.onFallback?.({
					context,
					stage: "execute",
					fromModel: "model-a",
					fromModelIndex: 0,
					maxRetries: 0,
					attempt: 0,
					error: new Error("rate limit exceeded"),
					nextModel: "model-b",
					nextModelIndex: 1,
				} as unknown as FallbackArgs);

				await hooks.onPrepareModelMessages?.({
					modelMessages: [{ role: "user", content: "hello" }],
					context,
				} as unknown as Parameters<
					NonNullable<AgentHooks["onPrepareModelMessages"]>
				>[0]);

				await hooks.onStepFinish?.({
					step: {
						text: '{"ok":true}',
						finishReason: "stop",
						response: { modelId: "model-b" },
					},
					context,
				} as unknown as Parameters<NonNullable<AgentHooks["onStepFinish"]>>[0]);
			},
		);

		const attempts = await client.execute({
			sql: "SELECT status, error, model_observed FROM attempts WHERE run_id = ? ORDER BY attempt_seq",
			args: [runId],
		});
		assert.equal(attempts.rows.length, 2);
		assert.equal(attempts.rows[0]?.status, "retried");
		assert.equal(attempts.rows[0]?.error, "[rate_limited] rate limit exceeded");
		assert.equal(attempts.rows[1]?.status, "ok");
		assert.equal(attempts.rows[1]?.model_observed, "model-b");
	} finally {
		client.close();
	}
});

test("onFallback outside a platform scope is a safe no-op", async () => {
	const client = await createPlatformDb(tempDbUrl());
	try {
		const journal = new Journal(client);
		const hooks = createJournalHooks(journal, { agentName: "extractor" });
		await hooks.onFallback?.({
			context: { operationId: "op-outside" },
			stage: "resolve",
			fromModel: "model-a",
			fromModelIndex: 0,
			maxRetries: 0,
			error: new Error("resolve failed"),
			nextModel: null,
		} as unknown as FallbackArgs);

		const events = await client.execute("SELECT COUNT(*) AS n FROM run_events");
		assert.equal(Number(events.rows[0]?.n ?? 0), 0);
	} finally {
		client.close();
	}
});

test("multi-step prepareJournalStep opens step 1+ attempt before step execution and synthesizes tool-call parsed_output", async () => {
	const client = await createPlatformDb(tempDbUrl());
	try {
		const { journal, runId, stepRowId } = await setupRun(client);
		const hooks = createJournalHooks(journal, {
			agentName: "tool-runner",
			modelRequested: "model-tools",
		});
		const context = { operationId: "op-multi" };

		await withScope(
			{
				runId,
				policy: resolvePolicy({}),
				journal,
				stage: "extract",
				itemKey: "item-tools",
				stepRowId,
			},
			async () => {
				const step0Messages = [{ role: "user", content: "lookup alpha" }];
				await hooks.onPrepareModelMessages?.({
					modelMessages: step0Messages,
					context,
				} as unknown as Parameters<
					NonNullable<AgentHooks["onPrepareModelMessages"]>
				>[0]);

				await hooks.onStepFinish?.({
					step: {
						text: "",
						finishReason: "tool-calls",
						toolCalls: [
							{
								toolCallId: "tc-1",
								toolName: "lookup_doc",
								input: { key: "alpha" },
							},
						],
						toolResults: [
							{
								toolCallId: "tc-1",
								toolName: "lookup_doc",
								output: { found: "doc-alpha" },
							},
						],
						usage: { inputTokens: 12, outputTokens: 8 },
						response: { modelId: "model-tools" },
					},
					context,
				} as unknown as Parameters<NonNullable<AgentHooks["onStepFinish"]>>[0]);

				const step1Messages = [
					...step0Messages,
					{
						role: "assistant",
						content: [
							{
								type: "tool-call",
								toolCallId: "tc-1",
								toolName: "lookup_doc",
								input: { key: "alpha" },
							},
						],
					},
					{
						role: "tool",
						content: [
							{
								type: "tool-result",
								toolCallId: "tc-1",
								toolName: "lookup_doc",
								output: { found: "doc-alpha" },
							},
						],
					},
				];
				await prepareJournalStep(hooks, {
					stepNumber: 1,
					messages: step1Messages,
					operationId: "op-multi",
				});

				// Attempt 2 must already be open ("running") BEFORE onStepFinish fires!
				const runningRows = await client.execute({
					sql: "SELECT status, model_messages FROM attempts WHERE run_id = ? ORDER BY attempt_seq",
					args: [runId],
				});
				assert.equal(runningRows.rows.length, 2);
				assert.equal(runningRows.rows[1]?.status, "running");
				const storedStep1Msgs = JSON.parse(
					String(runningRows.rows[1]?.model_messages),
				) as Array<{ role: string }>;
				assert.deepEqual(
					storedStep1Msgs.map((m) => m.role),
					["user", "assistant", "tool"],
				);

				await hooks.onStepFinish?.({
					step: {
						text: '{"answer":"doc-alpha"}',
						finishReason: "stop",
						usage: { inputTokens: 25, outputTokens: 6 },
						response: { modelId: "model-tools" },
					},
					context,
				} as unknown as Parameters<NonNullable<AgentHooks["onStepFinish"]>>[0]);
			},
		);

		const finalRows = await client.execute({
			sql: "SELECT attempt_seq, status, finish_reason, raw_output, parsed_output FROM attempts WHERE run_id = ? ORDER BY attempt_seq",
			args: [runId],
		});
		assert.equal(finalRows.rows.length, 2);
		assert.equal(finalRows.rows[0]?.status, "ok");
		assert.equal(finalRows.rows[0]?.finish_reason, "tool-calls");
		const parsed0 = JSON.parse(String(finalRows.rows[0]?.parsed_output)) as {
			toolCalls: Array<{ toolCallId: string; toolName: string }>;
			toolResults: Array<{ toolCallId: string; output: unknown }>;
		};
		assert.equal(parsed0.toolCalls[0]?.toolCallId, "tc-1");
		assert.equal(parsed0.toolCalls[0]?.toolName, "lookup_doc");
		assert.deepEqual(parsed0.toolResults[0]?.output, { found: "doc-alpha" });
		assert.ok(String(finalRows.rows[0]?.raw_output).startsWith("{"));

		assert.equal(finalRows.rows[1]?.status, "ok");
		assert.equal(finalRows.rows[1]?.finish_reason, "stop");
		assert.deepEqual(JSON.parse(String(finalRows.rows[1]?.parsed_output)), {
			answer: "doc-alpha",
		});
	} finally {
		client.close();
	}
});

test("interleaved parallel onToolStart/onToolEnd tracks exact per-toolCallId durations and bounds >4096-char previews", async () => {
	const client = await createPlatformDb(tempDbUrl());
	try {
		const { journal, runId, stepRowId } = await setupRun(client);
		const hooks = createJournalHooks(journal, {
			agentName: "parallel-agent",
		});
		const context = { operationId: "op-parallel" };
		const hugePayload = { document: "Z".repeat(EVENT_PREVIEW_MAX_CHARS + 500) };

		await withScope(
			{
				runId,
				policy: resolvePolicy({}),
				journal,
				stage: "extract",
				itemKey: "item-p",
				stepRowId,
			},
			async () => {
				await hooks.onToolStart?.({
					agent: { name: "parallel-agent" },
					tool: { name: "slow_fetch" },
					context,
					args: { id: "A" },
					options: { toolContext: { callId: "call-A" } },
				} as unknown as Parameters<NonNullable<AgentHooks["onToolStart"]>>[0]);

				await hooks.onToolStart?.({
					agent: { name: "parallel-agent" },
					tool: { name: "fast_fetch" },
					context,
					args: { id: "B" },
					options: { toolContext: { callId: "call-B" } },
				} as unknown as Parameters<NonNullable<AgentHooks["onToolStart"]>>[0]);

				await new Promise((r) => setTimeout(r, 8));
				const fastEndRes = await hooks.onToolEnd?.({
					agent: { name: "parallel-agent" },
					tool: { name: "fast_fetch" },
					output: hugePayload,
					error: undefined,
					context,
					options: { toolContext: { callId: "call-B" } },
				} as unknown as Parameters<NonNullable<AgentHooks["onToolEnd"]>>[0]);
				assert.equal(fastEndRes, undefined);

				await new Promise((r) => setTimeout(r, 30));
				const slowEndRes = await hooks.onToolEnd?.({
					agent: { name: "parallel-agent" },
					tool: { name: "slow_fetch" },
					output: { ok: true },
					error: undefined,
					context,
					options: { toolContext: { callId: "call-A" } },
				} as unknown as Parameters<NonNullable<AgentHooks["onToolEnd"]>>[0]);
				assert.equal(slowEndRes, undefined);
			},
		);

		const events = await client.execute({
			sql: "SELECT type, payload_json FROM run_events WHERE run_id = ? AND type IN ('tool_call', 'tool_result', 'tool_error') ORDER BY event_id",
			args: [runId],
		});
		assert.equal(events.rows.length, 4);
		const payloads = events.rows.map((row) => ({
			type: String(row.type),
			payload: JSON.parse(String(row.payload_json)) as Record<string, unknown>,
		}));
		assert.deepEqual(
			payloads.map((e) => `${e.type}:${String(e.payload.toolCallId)}`),
			[
				"tool_call:call-A",
				"tool_call:call-B",
				"tool_result:call-B",
				"tool_result:call-A",
			],
		);
		const fastDuration = Number(payloads[2]?.payload.durationMs ?? 0);
		const slowDuration = Number(payloads[3]?.payload.durationMs ?? 0);
		assert.ok(
			slowDuration > fastDuration,
			`expected slow tool (${slowDuration}ms) > fast tool (${fastDuration}ms)`,
		);
		const fastPreview = payloads[2]?.payload.outputPreview as {
			preview: string;
			truncated: boolean;
			totalChars: number;
		};
		assert.equal(fastPreview.truncated, true);
		assert.equal(fastPreview.preview.length, EVENT_PREVIEW_MAX_CHARS);
		assert.ok(fastPreview.totalChars > EVENT_PREVIEW_MAX_CHARS);
	} finally {
		client.close();
	}
});

test("onStepFinish extracts provider_observed across any non-aqven providerMetadata namespace", async () => {
	const client = await createPlatformDb(tempDbUrl());
	try {
		const { journal, runId, stepRowId } = await setupRun(client);
		const hooks = createJournalHooks(journal, {
			agentName: "multi-provider-agent",
			modelRequested: "anthropic/claude-sonnet-4-5",
		});

		await withScope(
			{
				runId,
				policy: resolvePolicy({}),
				journal,
				stage: "extract",
				itemKey: "item-prov",
				stepRowId,
			},
			async () => {
				for (const [idx, providerMetadata] of [
					{
						aqven: { queueWaitMs: 4, queueKey: "vertex|claude" },
						vertex: { provider: "google-vertex-us-east5" },
					},
					{
						gateway: { provider: "bedrock-us-west-2" },
					},
					{
						aqven: { queueWaitMs: 2, queueKey: "anthropic|claude" },
						anthropic: { cacheCreationInputTokens: 0 },
					},
				].entries()) {
					const context = { operationId: `op-prov-${idx}` };
					await hooks.onPrepareModelMessages?.({
						modelMessages: [{ role: "user", content: `msg-${idx}` }],
						context,
					} as unknown as Parameters<
						NonNullable<AgentHooks["onPrepareModelMessages"]>
					>[0]);
					await hooks.onStepFinish?.({
						step: {
							text: '{"ok":true}',
							finishReason: "stop",
							response: { modelId: `m-${idx}` },
							providerMetadata,
						},
						context,
					} as unknown as Parameters<
						NonNullable<AgentHooks["onStepFinish"]>
					>[0]);
				}
			},
		);

		const attempts = await client.execute({
			sql: "SELECT provider_observed FROM attempts WHERE run_id = ? ORDER BY attempt_seq",
			args: [runId],
		});
		assert.deepEqual(
			attempts.rows.map((r) => r.provider_observed),
			["google-vertex-us-east5", "bedrock-us-west-2", null],
		);
	} finally {
		client.close();
	}
});
