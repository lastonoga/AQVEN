import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { resolvePolicy, withScope } from "@aqven/core";
import { createPlatformDb } from "@aqven/db";
import type { AgentHooks } from "@voltagent/core";
import { createJournalHooks } from "./hooks";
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
