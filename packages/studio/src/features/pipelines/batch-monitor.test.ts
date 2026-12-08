import assert from "node:assert/strict";
import test from "node:test";
import { StatusBadge } from "@/components/core";
import {
	SEEN_TERMINAL_BATCHES_STORAGE_KEY,
	compactExternalBatchId,
	computeBatchProgress,
	computeUnifiedNotificationBadgeCount,
	formatBatchElapsed,
	formatBytesCompact,
	partitionBatchNotifications,
	readSeenTerminalBatchTokens,
	terminalBatchHeadline,
	terminalBatchSeenToken,
	writeSeenTerminalBatchTokens,
} from "@/components/layout/batch-notifications-dropdown";
import {
	ACTIVE_BATCH_STATUSES,
	TERMINAL_BATCH_STATUSES,
	isActiveBatchStatus,
	statusMeta,
} from "@/lib/tones";
import {
	BATCH_JOB_STATUSES,
	BATCH_STAGE_MODES,
	type BatchJobStatus,
} from "@aqven/db/enums";
import type {
	BatchJobSummary,
	PipelineBatchReadinessReport,
} from "@aqven/shared";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { summarizeRunBatches } from "./pipeline-run-screen";
import { PipelineBatchReadinessPanel } from "./pipeline-screen";

function makeBatch(overrides: Partial<BatchJobSummary> = {}): BatchJobSummary {
	const batchJobId =
		overrides.batchJobId ?? "b1111111-2222-3333-4444-555555555555";
	const pipelineRunId =
		overrides.pipelineRunId ?? "p1111111-2222-3333-4444-555555555555";
	return {
		batchJobId,
		shortBatchJobId: batchJobId.slice(0, 8),
		pipelineRunId,
		shortPipelineRunId: pipelineRunId.slice(0, 8),
		pipelineId: "catalog.ingest",
		stageId: "item.classify",
		waveIndex: 1,
		transportId: "mock-batch",
		externalBatchId: "ext_batch_01",
		endpoint: "/v1/chat/completions",
		modelRequested: "provider/model-fast",
		batchModelId: "provider/model-fast-batch",
		providerPin: null,
		status: "in_progress",
		totalRequests: 40,
		completedRequests: 15,
		failedRequests: 1,
		mediaItemsCount: 12,
		payloadBytes: 153_600,
		estimatedCostUsd: 0.0125,
		actualCostUsd: null,
		error: null,
		createdAt: "2026-12-07T20:00:00.000Z",
		submittedAt: "2026-12-07T20:00:05.000Z",
		lastPolledAt: "2026-12-07T20:01:00.000Z",
		completedAt: null,
		expiresAt: "2026-12-08T20:00:05.000Z",
		...overrides,
	};
}

test("active vs terminal batch statuses partition BATCH_JOB_STATUSES from @aqven/db/enums cleanly", () => {
	assert.deepEqual(
		[...ACTIVE_BATCH_STATUSES],
		["collecting", "submitting", "validating", "in_progress", "finalizing"],
	);
	assert.deepEqual(
		[...TERMINAL_BATCH_STATUSES],
		["completed", "failed", "expired", "cancelled"],
	);

	for (const status of BATCH_JOB_STATUSES) {
		const active = isActiveBatchStatus(status);
		const terminal = TERMINAL_BATCH_STATUSES.has(status);
		assert.notEqual(
			active,
			terminal,
			`status "${status}" must be exclusively active or terminal`,
		);
		const meta = statusMeta("batchJob", status);
		assert.equal(Boolean(meta.live), active);
	}

	assert.equal(isActiveBatchStatus("unknown_future_status"), false);
	const unknownBadge = renderToStaticMarkup(
		React.createElement(StatusBadge, {
			domain: "batchJob",
			value: "queued_upstream",
			size: "xs",
		}),
	);
	assert.ok(unknownBadge.includes("queued_upstream"));
	assert.ok(unknownBadge.includes('data-unknown="true"'));
});

test("waiting_batch renders cleanly as a live info status across pipelineRun and pipelineStage domains", () => {
	const runMeta = statusMeta("pipelineRun", "waiting_batch");
	assert.equal(runMeta.tone, "info");
	assert.equal(runMeta.live, true);

	const stageMeta = statusMeta("pipelineStage", "waiting_batch");
	assert.equal(stageMeta.tone, "info");
	assert.equal(stageMeta.live, true);

	const html = renderToStaticMarkup(
		React.createElement(StatusBadge, {
			domain: "pipelineRun",
			value: "waiting_batch",
			size: "sm",
		}),
	);
	assert.ok(html.includes(runMeta.label));
	assert.ok(!html.includes('data-unknown="true"'));
});

test("computeBatchProgress and summarizeRunBatches calculate determinate request progress safely", () => {
	assert.deepEqual(
		computeBatchProgress({
			totalRequests: 0,
			completedRequests: 0,
			failedRequests: 0,
		}),
		{
			completed: 0,
			failed: 0,
			settled: 0,
			total: 0,
			pct: 0,
			settledPct: 0,
		},
	);

	const p = computeBatchProgress({
		totalRequests: 50,
		completedRequests: 25,
		failedRequests: 5,
	});
	assert.equal(p.pct, 50);
	assert.equal(p.settled, 30);
	assert.equal(p.settledPct, 60);

	const rollup = summarizeRunBatches([
		makeBatch({
			batchJobId: "wave-1-done",
			waveIndex: 1,
			stageId: "stage.one",
			status: "completed",
			totalRequests: 100,
			completedRequests: 100,
			failedRequests: 0,
		}),
		makeBatch({
			batchJobId: "wave-2-a",
			waveIndex: 2,
			stageId: "stage.two",
			status: "in_progress",
			totalRequests: 40,
			completedRequests: 10,
			failedRequests: 2,
		}),
		makeBatch({
			batchJobId: "wave-2-b",
			waveIndex: 2,
			stageId: "stage.three",
			status: "validating",
			totalRequests: 60,
			completedRequests: 20,
			failedRequests: 0,
		}),
	]);

	assert.equal(rollup.totalBatches, 3);
	assert.equal(rollup.activeBatches.length, 2);
	assert.equal(rollup.totalRequests, 100);
	assert.equal(rollup.completedRequests, 30);
	assert.equal(rollup.failedRequests, 2);
	assert.equal(rollup.pct, 30);
	assert.deepEqual(rollup.activeWaves, [2]);
	assert.deepEqual(rollup.activeStages, ["stage.two", "stage.three"]);

	assert.equal(formatBytesCompact(0), "—");
	assert.equal(formatBytesCompact(null), "—");
	assert.equal(formatBytesCompact(512), "512 B");
	assert.equal(formatBytesCompact(153_600), "150.0 KB");
	assert.equal(
		formatBatchElapsed("2026-12-07T20:00:00.000Z", "2026-12-07T20:00:42.000Z"),
		"42s",
	);
	assert.equal(
		formatBatchElapsed("2026-12-07T20:00:00.000Z", "2026-12-07T20:14:20.000Z"),
		"14m 20s",
	);
	assert.equal(
		formatBatchElapsed("2026-12-07T20:00:00.000Z", "2026-12-07T22:15:00.000Z"),
		"2h 15m",
	);
	assert.equal(
		compactExternalBatchId(
			"projects/123456/locations/us-central1/batchPredictionJobs/987654321",
		),
		"987654321",
	);
	assert.equal(compactExternalBatchId("batch_abc123"), "batch_abc123");
});

test("unified notifications track unread completed batches in storage and increment badge count", () => {
	const store = new Map<string, string>();
	const fakeStorage = {
		getItem: (key: string) => store.get(key) ?? null,
		setItem: (key: string, value: string) => {
			store.set(key, value);
		},
	};

	const activeBatch = makeBatch({
		batchJobId: "batch-active-1",
		status: "in_progress",
	});
	const completedBatch = makeBatch({
		batchJobId: "batch-done-1",
		status: "completed" as BatchJobStatus,
		completedRequests: 40,
		failedRequests: 0,
		completedAt: "2026-12-07T20:10:00.000Z",
	});
	const failedBatch = makeBatch({
		batchJobId: "batch-fail-1",
		status: "failed",
		completedAt: "2026-12-07T20:12:00.000Z",
	});

	const initialSeen = readSeenTerminalBatchTokens(fakeStorage);
	assert.equal(initialSeen.size, 0);

	const firstPartition = partitionBatchNotifications(
		[activeBatch, completedBatch, failedBatch],
		initialSeen,
	);
	assert.equal(firstPartition.activeBatches.length, 1);
	assert.equal(firstPartition.unreadTerminalBatches.length, 2);
	assert.equal(firstPartition.readTerminalBatches.length, 0);
	assert.equal(
		computeUnifiedNotificationBadgeCount({
			pendingHitl: 2,
			activeBatches: firstPartition.activeBatches.length,
			unreadTerminalBatches: firstPartition.unreadTerminalBatches.length,
		}),
		5,
	);

	assert.equal(
		terminalBatchHeadline("completed").title,
		"Batch completed · Pipeline updated",
	);

	writeSeenTerminalBatchTokens(
		[terminalBatchSeenToken(completedBatch)],
		fakeStorage,
	);
	assert.ok(store.has(SEEN_TERMINAL_BATCHES_STORAGE_KEY));

	const reloadedSeen = readSeenTerminalBatchTokens(fakeStorage);
	const secondPartition = partitionBatchNotifications(
		[activeBatch, completedBatch, failedBatch],
		reloadedSeen,
	);
	assert.equal(secondPartition.unreadTerminalBatches.length, 1);
	assert.equal(secondPartition.readTerminalBatches.length, 1);
	assert.equal(
		secondPartition.readTerminalBatches[0]?.batchJobId,
		"batch-done-1",
	);
});

test("batch readiness stage modes derive from BATCH_STAGE_MODES and render routing, media fields, and issues", () => {
	for (const mode of BATCH_STAGE_MODES) {
		const meta = statusMeta("batchStageMode", mode);
		assert.notEqual(meta.glyph, "?", `missing presentation for mode "${mode}"`);
	}

	const report: PipelineBatchReadinessReport = {
		pipelineId: "catalog.enrich",
		ready: true,
		batchConfigured: true,
		defaultTransportId: "mock-batch",
		stages: [
			{
				stageId: "extract.entities",
				probeId: "entity.extractor",
				mode: "batch",
				transportId: "mock-batch",
				models: ["provider/text-model"],
				hasTools: false,
				mediaFields: [
					{
						path: "items[].photoUrl",
						mediaType: "image/jpeg",
						source: "uri",
						supportedInBatch: true,
						requiresMediaStager: true,
					},
				],
				issues: [],
			},
			{
				stageId: "verify.tools",
				probeId: "entity.verifier",
				mode: "sync_tools",
				transportId: null,
				models: ["provider/tool-model"],
				hasTools: true,
				mediaFields: [],
				issues: [],
			},
			{
				stageId: "clip.inspect",
				probeId: "clip.inspector",
				mode: "sync_unsupported_media",
				transportId: null,
				models: ["provider/vision-model"],
				hasTools: false,
				mediaFields: [
					{
						path: "clipBytes",
						mediaType: "video/mp4",
						source: "base64",
						supportedInBatch: false,
						requiresMediaStager: false,
						reason: "Inline video unsupported by transport",
					},
				],
				issues: [
					{
						severity: "warning",
						code: "BATCH_UNSUPPORTED_MEDIA",
						message: "Inline video falls back to synchronous queue",
					},
				],
			},
			{
				stageId: "merge.records",
				mode: "non_llm_step",
				transportId: null,
				models: [],
				hasTools: false,
				mediaFields: [],
				issues: [],
			},
		],
		issues: [
			{
				stageId: "clip.inspect",
				severity: "warning",
				code: "BATCH_UNSUPPORTED_MEDIA",
				message: "Inline video falls back to synchronous queue",
			},
		],
	};

	const html = renderToStaticMarkup(
		React.createElement(
			MemoryRouter,
			null,
			React.createElement(PipelineBatchReadinessPanel, {
				report,
			}),
		),
	);

	assert.ok(html.includes("Batch-routed stages"));
	assert.ok(html.includes("1/4"));
	assert.ok(html.includes("mock-batch"));
	assert.ok(html.includes("items[].photoUrl"));
	assert.ok(html.includes("Sync (tools)"));
	assert.ok(html.includes("Sync (media fallback)"));
	assert.ok(html.includes("Non-LLM step"));
	assert.ok(html.includes("BATCH_UNSUPPORTED_MEDIA"));
	assert.ok(html.includes("Stage batch routing (4)"));
	// Stage-scoped issues must render once on their stage row, never duplicated in a top pipeline alert
	assert.equal(html.split("BATCH_UNSUPPORTED_MEDIA").length - 1, 1);
});
