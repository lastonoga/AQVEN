import assert from "node:assert/strict";
import { test } from "node:test";
import {
	ConfirmActionPopover,
	EntityHeader,
	PanelHeading,
	Tip,
} from "@/components/core";
import { Button } from "@/components/ui/button";
import { shouldHydrateDrawerSession } from "@/features/config/cfg";
import {
	NON_TERMINAL_ORCHESTRATOR_JOB_PHASES,
	TERMINAL_ORCHESTRATOR_JOB_PHASES,
	isNonTerminalOrchestratorJobPhase,
} from "@/lib/tones";
import { ORCHESTRATOR_JOB_PHASES } from "@aqven/db/enums";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
	PipelineEconomicRoiCard,
	PipelineGateSection,
	computePipelineBatchRoi,
} from "./pipeline-run-config-drawer";

test("ConfirmActionPopover renders anchored 320px blast-radius confirmation when open and disabled Tip wrapper when disabled", () => {
	const openMarkup = renderToStaticMarkup(
		React.createElement(
			ConfirmActionPopover,
			{
				title: "Stop campaign abc12345?",
				description: "Aborts 12 running items across 3 stages.",
				confirmLabel: "Stop campaign",
				defaultOpen: true,
				pending: true,
				extraContent: React.createElement(
					"span",
					null,
					"Also cancel active provider batch jobs (2)",
				),
				onConfirm: () => true,
			},
			React.createElement(Button, { size: "sm" }, "Stop campaign"),
		),
	);
	assert.ok(openMarkup.includes("w-[320px]"));
	assert.ok(openMarkup.includes("Stop campaign abc12345?"));
	assert.ok(openMarkup.includes("Aborts 12 running items across 3 stages."));
	assert.ok(openMarkup.includes("Also cancel active provider batch jobs (2)"));
	assert.ok(openMarkup.includes("animate-spin"));

	const disabledMarkup = renderToStaticMarkup(
		React.createElement(
			ConfirmActionPopover,
			{
				title: "Stop run?",
				description: "Aborts live run.",
				disabled: true,
				disabledReason: "External run — started outside Studio.",
				onConfirm: () => true,
			},
			React.createElement(Button, { size: "xs" }, "Stop"),
		),
	);
	assert.ok(disabledMarkup.includes("cursor-not-allowed"));
	assert.ok(disabledMarkup.includes("disabled"));
	assert.ok(!disabledMarkup.includes("Aborts live run."));
});

test("computePipelineBatchRoi & PipelineEconomicRoiCard extrapolate Sync vs ~50% Async Batch savings and recommendations", () => {
	// Low-spend (< $10 sync) -> recommends Live Sync
	const lowRoi = computePipelineBatchRoi({
		latestSmoke: {
			pipelineRunId: "smoke-low-12345678",
			status: "done",
			startedAt: "2026-12-09T06:00:00.000Z",
			itemsTotal: 2,
			costUsd: 0.04,
		},
		totalItems: 100,
	});
	assert.ok(lowRoi);
	assert.equal(Math.round(lowRoi.estSyncCostUsd * 100) / 100, 2);
	assert.equal(Math.round(lowRoi.estBatchCostUsd * 100) / 100, 1);
	assert.equal(Math.round(lowRoi.estSavingsUsd * 100) / 100, 1);
	assert.equal(lowRoi.recommendation, "sync");

	const lowCardHtml = renderToStaticMarkup(
		React.createElement(PipelineEconomicRoiCard, {
			roi: lowRoi,
			batchMode: "none",
		}),
	);
	assert.ok(lowCardHtml.includes("Recommended: Live Sync"));
	assert.ok(lowCardHtml.includes("$2.00"));
	assert.ok(lowCardHtml.includes("$1.00"));

	// High-spend (>= $15 sync) -> highlights high-spend batch savings
	const highRoi = computePipelineBatchRoi({
		latestSmoke: {
			pipelineRunId: "smoke-high-12345678",
			status: "done",
			startedAt: "2026-12-09T06:00:00.000Z",
			itemsTotal: 2,
			costUsd: 0.6,
		},
		totalItems: 200,
	});
	assert.ok(highRoi);
	assert.equal(Math.round(highRoi.estSyncCostUsd * 100) / 100, 60);
	assert.equal(Math.round(highRoi.estBatchCostUsd * 100) / 100, 30);
	assert.equal(Math.round(highRoi.estSavingsUsd * 100) / 100, 30);
	assert.equal(highRoi.recommendation, "batch");

	const highCardHtml = renderToStaticMarkup(
		React.createElement(PipelineEconomicRoiCard, {
			roi: highRoi,
			batchMode: "detach",
		}),
	);
	assert.ok(highCardHtml.includes("High-spend batch savings"));
	assert.ok(highCardHtml.includes("$60.00"));
	assert.ok(highCardHtml.includes("$30.00"));

	// Missing cost/items returns null honestly without NaN
	assert.equal(
		computePipelineBatchRoi({ latestSmoke: null, totalItems: 100 }),
		null,
	);
});

test("PipelineGateSection renders unsatisfied smoke gate, pending owner acceptance CTA, and accepted record", () => {
	const noSmokeHtml = renderToStaticMarkup(
		React.createElement(PipelineGateSection, {
			pipelineId: "demo.pipeline",
			datasetRef: "datasets/items.json",
			acceptance: null,
		}),
	);
	assert.ok(noSmokeHtml.includes("Pipeline smoke gate not satisfied"));
	assert.ok(!noSmokeHtml.includes("Accept latest smoke"));

	const doneSmokePendingHtml = renderToStaticMarkup(
		React.createElement(PipelineGateSection, {
			pipelineId: "demo.pipeline",
			datasetRef: "datasets/items.json",
			acceptance: {
				pipelineId: "demo.pipeline",
				pipelineHash: "hash-1",
				datasetRef: "datasets/items.json",
				accepted: false,
				record: null,
				latestSmoke: {
					pipelineRunId: "pr-smoke-abcdef12",
					status: "done",
					startedAt: "2026-12-09T06:00:00.000Z",
					itemsTotal: 2,
					costUsd: 0.12,
				},
			},
		}),
	);
	assert.ok(doneSmokePendingHtml.includes("gate satisfied"));
	assert.ok(doneSmokePendingHtml.includes("Accept latest smoke"));

	const acceptedHtml = renderToStaticMarkup(
		React.createElement(PipelineGateSection, {
			pipelineId: "demo.pipeline",
			datasetRef: "datasets/items.json",
			acceptance: {
				pipelineId: "demo.pipeline",
				pipelineHash: "hash-1",
				datasetRef: "datasets/items.json",
				accepted: true,
				record: {
					reviewer: "reviewer-alpha",
					rationale: "Verified stage metrics",
					acceptedAt: "2026-12-09T06:05:00.000Z",
					smokePipelineRunId: "pr-smoke-abcdef12",
				},
				latestSmoke: {
					pipelineRunId: "pr-smoke-abcdef12",
					status: "done",
					startedAt: "2026-12-09T06:00:00.000Z",
					itemsTotal: 2,
					costUsd: 0.12,
				},
			},
		}),
	);
	assert.ok(acceptedHtml.includes("reviewer-alpha"));
	assert.ok(acceptedHtml.includes("Verified stage metrics"));
});

test("shouldHydrateDrawerSession retains cursor-safe form state across background poll reloads and resets on close or target switch", () => {
	// 1. Not open -> never hydrates, clears key
	assert.deepEqual(
		shouldHydrateDrawerSession("pipe-a:smoke", "pipe-a:smoke", false, true),
		{ hydrate: false, nextHydratedKey: null },
	);

	// 2. Open while data still loading -> waits without locking key
	assert.deepEqual(
		shouldHydrateDrawerSession(null, "pipe-a:smoke", true, false),
		{ hydrate: false, nextHydratedKey: null },
	);

	// 3. First ready render -> hydrates once and locks session key
	const first = shouldHydrateDrawerSession(null, "pipe-a:smoke", true, true);
	assert.deepEqual(first, { hydrate: true, nextHydratedKey: "pipe-a:smoke" });

	// 4. Subsequent background poll reloads with same session key -> does NOT clobber user input!
	const pollReload = shouldHydrateDrawerSession(
		first.nextHydratedKey,
		"pipe-a:smoke",
		true,
		true,
	);
	assert.deepEqual(pollReload, {
		hydrate: false,
		nextHydratedKey: "pipe-a:smoke",
	});

	// 5. Switching kind (smoke -> full) while open -> hydrates new target once
	const switchedKind = shouldHydrateDrawerSession(
		pollReload.nextHydratedKey,
		"pipe-a:full",
		true,
		true,
	);
	assert.deepEqual(switchedKind, {
		hydrate: true,
		nextHydratedKey: "pipe-a:full",
	});
});

test("orchestrator job phase partition derives strictly from ORCHESTRATOR_JOB_PHASES enum", () => {
	assert.equal(
		NON_TERMINAL_ORCHESTRATOR_JOB_PHASES.size +
			TERMINAL_ORCHESTRATOR_JOB_PHASES.size,
		ORCHESTRATOR_JOB_PHASES.length,
	);
	for (const phase of ORCHESTRATOR_JOB_PHASES) {
		const nonTerminal = isNonTerminalOrchestratorJobPhase(phase);
		assert.equal(nonTerminal, !TERMINAL_ORCHESTRATOR_JOB_PHASES.has(phase));
	}
	assert.equal(isNonTerminalOrchestratorJobPhase("paused"), true);
	assert.equal(isNonTerminalOrchestratorJobPhase("running"), true);
	assert.equal(isNonTerminalOrchestratorJobPhase("succeeded"), false);
	assert.equal(
		isNonTerminalOrchestratorJobPhase("unknown_future_phase"),
		false,
	);
});

test("EntityHeader & PanelHeading action buttons preserve identical h-8 / text-xs / px-3 / size-3.5 / data-button contract across direct, Tip-wrapped, ConfirmActionPopover-wrapped, and asChild Link triggers", () => {
	const buttons = React.createElement(
		React.Fragment,
		null,
		React.createElement(Button, { size: "sm" }, "Retry failed (3)"),
		React.createElement(
			Tip,
			{ content: "Re-evaluate at $0" } as never,
			React.createElement(
				Button,
				{ size: "sm", variant: "outline" },
				"Recompute",
			),
		),
		React.createElement(
			ConfirmActionPopover,
			{
				title: "Restart controller?",
				description: "Graceful restart",
				onConfirm: () => true,
			},
			React.createElement(
				Button,
				{ size: "sm", variant: "outline" },
				"Restart",
			),
		),
		React.createElement(
			Button,
			{ size: "sm", variant: "outline", asChild: true },
			React.createElement("a", { href: "/pipelines/demo" }, "View definition"),
		),
	);

	for (const html of [
		renderToStaticMarkup(
			React.createElement(EntityHeader, {
				title: "demo.pipeline",
				primaryAction: buttons,
			}),
		),
		renderToStaticMarkup(
			React.createElement(PanelHeading, {
				title: "System & Controller",
				actions: buttons,
			}),
		),
	]) {
		// Radix TooltipTrigger / PopoverTrigger `asChild` must NEVER clobber `data-slot="button"`
		assert.ok(!html.includes('data-slot="tooltip-trigger"'));
		assert.ok(!html.includes('data-slot="popover-trigger"'));

		const matches = [
			...html.matchAll(/<(?:button|a)\b[^>]*data-button=""[^>]*>/g),
		];
		assert.equal(
			matches.length,
			4,
			"All 4 header action triggers (button + Tip + Popover + asChild anchor) must preserve data-button",
		);
		for (const [tag] of matches) {
			assert.ok(
				tag.includes('data-slot="button"'),
				`Missing data-slot="button" on ${tag}`,
			);
			assert.ok(tag.includes("h-8"), `Missing h-8 height on ${tag}`);
			assert.ok(tag.includes("px-3"), `Missing px-3 padding on ${tag}`);
			assert.ok(tag.includes("text-xs"), `Missing text-xs font size on ${tag}`);
			assert.ok(tag.includes("gap-1.5"), `Missing gap-1.5 spacing on ${tag}`);
			assert.ok(
				tag.includes("[&amp;_svg]:size-3.5") ||
					tag.includes("[&_svg]:size-3.5"),
				`Missing uniform 14px icon rule on ${tag}`,
			);
			assert.ok(
				tag.includes("border"),
				`Missing 1px border box-model parity on ${tag}`,
			);
		}
	}
});

import {
	CriticalIncidentBannerView,
	filterGlobalBannerAlertsForPath,
} from "@/components/layout/app-shell";
import {
	BatchNotificationsSection,
	computeUnifiedNotificationBadgeCount,
} from "@/components/layout/batch-notifications-dropdown";
import { ControllerAlertsNotificationSection } from "@/components/layout/hitl-notifications-dropdown";
import {
	ControllerLogRepeatBadge,
	SystemActiveIncidentsPanel,
	filterControllerLogEntries,
	isWorkerStdioLogEntry,
	resolveDiagnosticCheckPresentation,
} from "@/features/system/system-screen";
import {
	StudioApiError,
	activeAlertsOf,
	httpApi,
	resolveAlertActionDescriptor,
	resolveAlertTargetHref,
} from "@/lib/api";
import { mockApi } from "@/mocks/mock-api";
import type {
	BatchJobSummary,
	ControllerAlertItem,
	ControllerLogEntry,
	OrchestratorJobSummary,
	PipelineSummary,
} from "@aqven/shared";
import { MemoryRouter } from "react-router-dom";
import {
	BatchRecoveryAlertView,
	CampaignIncidentsBanner,
	CampaignOrchestratorHoldBanner,
	detectRecoverableBatchState,
	summarizeRecoverableBatchErrors,
} from "./pipeline-run-screen";
import { summarizePipelineLatestRunAttention } from "./pipelines-screen";

function makeAlert(
	overrides: Partial<ControllerAlertItem> = {},
): ControllerAlertItem {
	return {
		incidentKey: "inc-deadlock-1",
		code: "waiting_batch_deadlock",
		severity: "critical",
		status: "active",
		targetType: "pipeline_run",
		targetId: "c0b1a8ca-1111-2222-3333-444444444444",
		pipelineRunId: "c0b1a8ca-1111-2222-3333-444444444444",
		summary: "Campaign c0b1a8ca parked 27h with 1 stuck submitting batch wave.",
		autoHealingAction: "Reset stale submitting wave #17 to collecting",
		suggestedAction: "Recover failed & stuck waves or fall back to sync",
		occurrences: 4,
		detectedAt: "2026-12-20T10:00:00.000Z",
		updatedAt: "2026-12-20T15:00:00.000Z",
		...overrides,
	};
}

test("ControllerLogRepeatBadge & Hide worker stdio filter coalesce duplicates cleanly while preserving control-plane worker events", () => {
	const [e0, e1, e2]: [
		ControllerLogEntry,
		ControllerLogEntry,
		ControllerLogEntry,
	] = [
		{
			eventId: 1,
			controllerId: "ctrl-1",
			epoch: 3,
			level: "warn",
			component: "worker",
			action: "stderr",
			message: "ExperimentalWarning: buffer.File",
			repeatCount: 42,
			lastSeenAt: "2026-12-20T15:30:00.000Z",
			jobId: "job-1",
			runId: null,
			pipelineRunId: "c0b1a8ca",
			workerPid: 9001,
			details: { stream: "stderr" },
			createdAt: "2026-12-20T15:00:00.000Z",
		},
		{
			eventId: 2,
			controllerId: "ctrl-1",
			epoch: 3,
			level: "info",
			component: "worker",
			action: "completed",
			message: "Job job-1 parked in waiting_batch",
			repeatCount: 1,
			lastSeenAt: null,
			jobId: "job-1",
			runId: null,
			pipelineRunId: "c0b1a8ca",
			workerPid: 9001,
			details: { phase: "waiting_batch" },
			createdAt: "2026-12-20T15:01:00.000Z",
		},
		{
			eventId: 3,
			controllerId: "ctrl-1",
			epoch: 3,
			level: "error",
			component: "batch",
			action: "submit_failed",
			message: "POST /v1/batches failed",
			repeatCount: 3,
			lastSeenAt: "2026-12-20T15:05:00.000Z",
			jobId: null,
			runId: null,
			pipelineRunId: "c0b1a8ca",
			workerPid: null,
			details: null,
			createdAt: "2026-12-20T15:02:00.000Z",
		},
	];
	const entries: ControllerLogEntry[] = [e0, e1, e2];

	assert.equal(isWorkerStdioLogEntry(e0), true);
	assert.equal(isWorkerStdioLogEntry(e1), false);
	assert.equal(isWorkerStdioLogEntry(e2), false);

	const filtered = filterControllerLogEntries(entries, {
		hideWorkerStdio: true,
	});
	assert.deepEqual(
		filtered.map((e) => e.eventId),
		[2, 3],
	);

	// repeatCount === 1 renders nothing; repeatCount > 1 renders ×N badge
	assert.equal(
		renderToStaticMarkup(
			React.createElement(ControllerLogRepeatBadge, { repeatCount: 1 }),
		),
		"",
	);
	const badgeHtml = renderToStaticMarkup(
		React.createElement(ControllerLogRepeatBadge, {
			repeatCount: 42,
			lastSeenAt: "2026-12-20T15:30:00.000Z",
		}),
	);
	assert.ok(badgeHtml.includes("×42"));
	assert.ok(badgeHtml.includes('data-repeat-badge="true"'));
});

test("resolveDiagnosticCheckPresentation turns red on critical alerts, amber on warnings/orphans, and green only when healthy", () => {
	const baseCheck = {
		ok: true,
		checkedAt: "2026-12-20T15:00:00.000Z",
		controllerId: "ctrl-1",
		epoch: 2,
		pid: 1234,
		codeGeneration: 1,
		activeJobsChecked: 1,
		activeWorkersAlive: 0,
		pendingBatchWork: false,
		activeRunsCount: 0,
		orphanedRunsCount: 0,
		llmRoutesCount: 0,
		eventId: 10,
	};

	assert.equal(resolveDiagnosticCheckPresentation(baseCheck).tone, "success");
	assert.equal(
		resolveDiagnosticCheckPresentation({
			...baseCheck,
			orphanedRunsCount: 1,
		}).tone,
		"warning",
	);
	assert.equal(
		resolveDiagnosticCheckPresentation({
			...baseCheck,
			healthState: "degraded",
		}).tone,
		"warning",
	);
	assert.equal(
		resolveDiagnosticCheckPresentation({
			...baseCheck,
			alerts: [makeAlert({ severity: "critical" })],
		}).tone,
		"error",
	);
});

test("Global CriticalIncidentBannerView, SystemActiveIncidentsPanel, and ControllerAlertsNotificationSection render alert recovery CTAs and badge counts", () => {
	const critical = makeAlert();
	const resolved = makeAlert({
		incidentKey: "inc-resolved",
		status: "resolved",
	});
	const active = activeAlertsOf([resolved, critical]);
	assert.equal(active.length, 1);
	assert.equal(
		resolveAlertTargetHref(critical).to,
		"/pipeline-runs/c0b1a8ca-1111-2222-3333-444444444444?tab=batches",
	);
	assert.equal(resolveAlertActionDescriptor(critical)?.label, "Retry as batch");

	assert.equal(
		computeUnifiedNotificationBadgeCount({
			activeAlerts: 2,
			pendingHitl: 1,
			activeBatches: 3,
			unreadTerminalBatches: 1,
		}),
		7,
	);

	const bannerHtml = renderToStaticMarkup(
		React.createElement(
			MemoryRouter,
			null,
			React.createElement(CriticalIncidentBannerView, {
				topAlert: critical,
				totalCriticalCount: 2,
				pending: false,
				disabled: false,
				onExecuteAction: () => {},
			}),
		),
	);
	assert.ok(bannerHtml.includes("Batch queue stalled"));
	assert.ok(bannerHtml.includes("Retry as batch"));
	assert.ok(bannerHtml.includes("+1 more"));

	const systemPanelHtml = renderToStaticMarkup(
		React.createElement(
			MemoryRouter,
			null,
			React.createElement(SystemActiveIncidentsPanel, {
				alerts: [critical],
				actingIncidentKey: null,
				disabled: false,
				onExecuteAction: () => {},
			}),
		),
	);
	assert.ok(systemPanelHtml.includes("Active Incidents &amp; Watchdog (1)"));
	assert.ok(systemPanelHtml.includes("Reset stale submitting wave #17"));
	assert.ok(systemPanelHtml.includes("×4"));

	const bellSectionHtml = renderToStaticMarkup(
		React.createElement(
			MemoryRouter,
			null,
			React.createElement(ControllerAlertsNotificationSection, {
				alerts: [critical],
				actingIncidentKey: null,
				disabled: false,
				onOpenTarget: () => {},
				onExecuteAction: () => {},
			}),
		),
	);
	assert.ok(bellSectionHtml.includes("System &amp; Campaign Alerts (1)"));
	assert.ok(bellSectionHtml.includes("Campaign c0b1a8ca"));
});

test("PipelineRunScreen & PipelinesScreen detect stuck submitting waves, render orchestrator hold banners, and prioritize alerted campaigns", () => {
	const nowMs = Date.parse("2026-12-20T15:30:00.000Z");
	const stuckSubmittingBatch = {
		batchJobId: "b-stuck-17",
		shortBatchJobId: "b-stuck-",
		pipelineRunId: "c0b1a8ca-1111-2222-3333-444444444444",
		shortPipelineRunId: "c0b1a8ca",
		pipelineId: "reviews.pipeline",
		stageId: "extract",
		waveIndex: 17,
		transportId: "openrouter-batch",
		externalBatchId: null,
		endpoint: "/v1/batches",
		modelRequested: "model-a",
		batchModelId: "model-a",
		providerPin: null,
		status: "submitting",
		totalRequests: 50,
		completedRequests: 0,
		failedRequests: 0,
		mediaItemsCount: 0,
		payloadBytes: 1024,
		estimatedCostUsd: 0.1,
		actualCostUsd: null,
		error: null,
		createdAt: "2026-12-20T14:00:00.000Z",
		submittedAt: null,
		lastPolledAt: null,
		completedAt: null,
		expiresAt: null,
	} satisfies BatchJobSummary;

	const diag = detectRecoverableBatchState({
		status: "waiting_batch",
		batches: [stuckSubmittingBatch],
		nowMs,
	});
	assert.equal(diag.needsBatchRecovery, true);
	assert.equal(diag.stuckBatches.length, 1);

	const job: OrchestratorJobSummary = {
		jobId: "job-12345678-aaaa",
		parentJobId: null,
		kind: "pipeline_run",
		desiredState: "running",
		targetId: "reviews.pipeline",
		expectedHash: null,
		attemptSeq: 3,
		phase: "network_wait",
		runId: null,
		matrixId: null,
		pipelineRunId: "c0b1a8ca-1111-2222-3333-444444444444",
		itemKey: null,
		stageId: null,
		workerPid: null,
		workerGeneration: 1,
		crashCount: 2,
		maxCrashes: 5,
		nextRetryAt: "2026-12-20T15:31:00.000Z",
		error: "ENETDOWN: network is down",
		createdAt: "2026-12-20T14:00:00.000Z",
		updatedAt: "2026-12-20T15:29:50.000Z",
		startedAt: "2026-12-20T14:00:05.000Z",
		finishedAt: null,
	};

	const holdHtml = renderToStaticMarkup(
		React.createElement(
			MemoryRouter,
			null,
			React.createElement(CampaignOrchestratorHoldBanner, {
				job,
				nowMs,
				onRetryJobNow: () => {},
			}),
		),
	);
	assert.ok(holdHtml.includes("Network Wait"));
	assert.ok(holdHtml.includes("attempt #3"));
	assert.ok(holdHtml.includes("2/5 restarts"));
	assert.ok(holdHtml.includes("ENETDOWN"));
	assert.ok(holdHtml.includes("Retry job now"));

	const incidentHtml = renderToStaticMarkup(
		React.createElement(
			MemoryRouter,
			null,
			React.createElement(CampaignIncidentsBanner, {
				alerts: [makeAlert()],
				actingIncidentKey: null,
				disabled: false,
				onExecuteAction: () => {},
			}),
		),
	);
	assert.ok(incidentHtml.includes("Active Campaign Incident (1)"));

	const pipelineSummary: PipelineSummary = {
		id: "reviews.pipeline",
		name: "Reviews Pipeline",
		version: "1.0.0",
		description: "Extracts review entities",
		stageCount: 2,
		mode: "settle",
		onCheckFail: "suspend",
		graph: { nodes: [], edges: [] },
		runsTotal: 1,
		latestRun: {
			id: "c0b1a8ca-1111-2222-3333-444444444444",
			shortId: "c0b1a8ca",
			pipelineId: "reviews.pipeline",
			pipelineHash: "h1",
			kind: "full",
			status: "waiting_batch",
			datasetRef: "datasets/reviews.json",
			datasetLabel: "reviews.json",
			mode: "settle",
			onCheckFail: "suspend",
			itemsTotal: 100,
			counts: {
				done: 20,
				suspended: 0,
				waitingBatch: 80,
				error: 0,
				blocked: 0,
				aborted: 0,
				running: 0,
			},
			costUsd: 0.4,
			durationMs: 120_000,
			startedAt: "2026-12-20T14:00:00.000Z",
			finishedAt: null,
		},
	};

	const att = summarizePipelineLatestRunAttention(
		pipelineSummary,
		new Map([["c0b1a8ca-1111-2222-3333-444444444444", [makeAlert()]]]),
		new Map(),
	);
	assert.equal(att.hasAlerts, true);
	assert.equal(att.hasCriticalAlerts, true);
	assert.equal(att.hasStuckOrParkedRun, true);
	assert.equal(att.hasError, true);
	assert.ok(att.score >= 8);
});

test("typed httpApi & mockApi operational control methods target exact endpoints and reject cleanly in mock mode", async () => {
	await assert.rejects(
		() => mockApi.retryControllerJob("job-1"),
		(err: unknown) => err instanceof StudioApiError && err.status === 501,
	);
	await assert.rejects(
		() => mockApi.pausePipelineRun("pr-1"),
		(err: unknown) => err instanceof StudioApiError && err.status === 501,
	);
	await assert.rejects(
		() => mockApi.resumePausedPipelineRun("pr-1"),
		(err: unknown) => err instanceof StudioApiError && err.status === 501,
	);
	await assert.rejects(
		() => mockApi.recoverPipelineBatches("pr-1", { mode: "retry_batch" }),
		(err: unknown) => err instanceof StudioApiError && err.status === 501,
	);

	const originalFetch = globalThis.fetch;
	const calls: { url: string; method?: string; body?: string }[] = [];
	globalThis.fetch = (async (input, init) => {
		calls.push({
			url: String(input),
			method: init?.method,
			body: typeof init?.body === "string" ? init.body : undefined,
		});
		return new Response(
			JSON.stringify({
				pipelineRunId: "pr-1",
				mode: "retry_batch",
				recoveredSubmittingCount: 1,
				retriedBatchCount: 2,
				resubmittedBatchJobIds: ["b1", "b2"],
				jobId: "job-1",
				desiredState: "paused",
				updatedJobIds: ["job-1"],
			}),
			{
				status: 200,
				headers: { "Content-Type": "application/json" },
			},
		);
	}) as typeof fetch;

	try {
		await httpApi.retryControllerJob("job-42");
		await httpApi.pausePipelineRun("pr-1");
		await httpApi.resumePausedPipelineRun("pr-1");
		await httpApi.recoverPipelineBatches("pr-1", {
			mode: "retry_batch",
			includeStuckSubmitting: true,
		});

		assert.equal(calls.length, 4);
		assert.ok(calls[0]?.url.endsWith("/api/controller/jobs/job-42/retry"));
		assert.ok(calls[1]?.url.endsWith("/api/pipeline-runs/pr-1/pause"));
		assert.ok(calls[2]?.url.endsWith("/api/pipeline-runs/pr-1/resume"));
		assert.ok(
			calls[3]?.url.endsWith("/api/pipeline-runs/pr-1/batches/recover"),
		);
		assert.equal(
			calls[3]?.body,
			JSON.stringify({ mode: "retry_batch", includeStuckSubmitting: true }),
		);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("BatchRecoveryAlertView, CriticalIncidentBannerView, and BatchNotificationsSection surface exact verbatim upstream error reasons inline without single-line truncation", () => {
	const exactBalanceError =
		"This batch is estimated to cost $76.77, which exceeds your available balance of $24.13. Add credits at https://openrouter.ai/settings/credits and resubmit.";

	const makeFailedBatch = (
		batchJobId: string,
		waveIndex: number,
		error: string | null,
	): BatchJobSummary => ({
		batchJobId,
		shortBatchJobId: batchJobId.slice(0, 13),
		pipelineRunId: "c0b1a8ca-1111-2222-3333-444444444444",
		shortPipelineRunId: "c0b1a8ca",
		pipelineId: "demo.pipeline",
		stageId: "extract-batched",
		waveIndex,
		transportId: "openrouter",
		externalBatchId: null,
		endpoint: "/v1/batches",
		modelRequested: "model-a",
		batchModelId: "model-a:batch",
		providerPin: "ambient/fp4",
		status: "failed",
		totalRequests: 4629,
		completedRequests: 0,
		failedRequests: 4629,
		mediaItemsCount: 0,
		payloadBytes: 2048,
		estimatedCostUsd: 1.28,
		actualCostUsd: null,
		canRetry: true,
		error,
		createdAt: "2026-12-20T15:00:00.000Z",
		submittedAt: "2026-12-20T15:00:05.000Z",
		lastPolledAt: null,
		completedAt: "2026-12-20T15:00:06.000Z",
		expiresAt: null,
	});

	const w17 = makeFailedBatch("bjob_17171717aaaa", 17, exactBalanceError);
	const w18 = makeFailedBatch("bjob_18181818bbbb", 18, exactBalanceError);

	// 1. Deduplicates identical errors across waves while preserving every wave badge
	const groups = summarizeRecoverableBatchErrors([w17, w18]);
	assert.equal(groups.length, 1);
	assert.equal(groups[0]?.reason, exactBalanceError);
	assert.equal(groups[0]?.waves.length, 2);

	// 2. BatchRecoveryAlertView renders human headline + hint AND preserves full verbatim error reason & wave/pin badges in Technical details
	const alertHtml = renderToStaticMarkup(
		React.createElement(BatchRecoveryAlertView, {
			failedBatches: [w17, w18],
			stuckBatches: [],
		}),
	);
	assert.ok(
		alertHtml.includes("Batch processing paused — provider returned an error"),
	);
	assert.ok(alertHtml.includes("2 failed batches"));
	assert.ok(alertHtml.includes("Not enough provider credits for this batch"));
	assert.ok(alertHtml.includes("Technical details"));
	assert.ok(alertHtml.includes("w#17 · extract-batched · pin:ambient/fp4"));
	assert.ok(alertHtml.includes("w#18 · extract-batched · pin:ambient/fp4"));
	assert.ok(alertHtml.includes(exactBalanceError));

	// 3. CriticalIncidentBannerView wraps summary with break-words (no single-line truncate clipping the error reason)
	const richAlert = makeAlert({
		code: "campaign_parked_batch_failure",
		summary: `Campaign c0b1a8ca (demo.pipeline) parked on failed batch [w#18 · extract-batched · pin:ambient/fp4 · bjob_18181818]: ${exactBalanceError}`,
	});
	const topBannerHtml = renderToStaticMarkup(
		React.createElement(
			MemoryRouter,
			null,
			React.createElement(CriticalIncidentBannerView, {
				topAlert: richAlert,
				totalCriticalCount: 1,
				pending: false,
				disabled: false,
				onExecuteAction: () => {},
			}),
		),
	);
	assert.ok(topBannerHtml.includes(exactBalanceError));
	assert.ok(!topBannerHtml.includes("truncate font-medium text-foreground"));

	// 4. BatchNotificationsSection renders exact batch.error inline on failed terminal notifications
	const bellBatchesHtml = renderToStaticMarkup(
		React.createElement(BatchNotificationsSection, {
			activeBatches: [],
			unreadTerminalBatches: [w18],
			readTerminalBatches: [],
			onOpenBatch: () => {},
			onDismissTerminal: () => {},
			onMarkAllTerminalRead: () => {},
		}),
	);
	assert.ok(bellBatchesHtml.includes(exactBalanceError));
	assert.ok(bellBatchesHtml.includes("pin:ambient/fp4"));

	// 5. Queued 'collecting' chunks behind an active 'in_progress' wave (maxConcurrentBatches queue) are NOT flagged as stuck!
	const activeWave23: BatchJobSummary = {
		...w18,
		batchJobId: "bjob_23232323cccc",
		shortBatchJobId: "bjob_23232323",
		waveIndex: 23,
		status: "in_progress",
		externalBatchId: "batch-23",
		canRetry: false,
		error: null,
		createdAt: "2026-12-20T14:40:00.000Z",
		submittedAt: "2026-12-20T14:55:00.000Z",
		completedAt: null,
	};
	const queuedWave24: BatchJobSummary = {
		...w18,
		batchJobId: "bjob_24242424dddd",
		shortBatchJobId: "bjob_24242424",
		waveIndex: 24,
		status: "collecting",
		externalBatchId: null,
		canRetry: false,
		error: null,
		createdAt: "2026-12-20T14:40:00.000Z",
		submittedAt: null,
		completedAt: null,
	};
	const queuedDiag = detectRecoverableBatchState({
		status: "waiting_batch",
		batches: [activeWave23, queuedWave24],
		nowMs: Date.parse("2026-12-20T15:00:00.000Z"),
	});
	assert.equal(queuedDiag.stuckBatches.length, 0);
	assert.equal(queuedDiag.needsBatchRecovery, false);

	// Whereas if NO remote/fresh-submitting wave is active and 'collecting' has been idle > 3m, it IS flagged as stuck:
	const starvedDiag = detectRecoverableBatchState({
		status: "waiting_batch",
		batches: [queuedWave24],
		nowMs: Date.parse("2026-12-20T15:00:00.000Z"),
	});
	assert.equal(starvedDiag.stuckBatches.length, 1);
	assert.equal(starvedDiag.needsBatchRecovery, true);

	// 6. Global banner suppresses alerts for the currently open `/pipeline-runs/:id` or `/system` page,
	//    and cancelled batches render warm "Batch cancelled — choose how to continue" instead of "provider returned an error"
	assert.equal(
		filterGlobalBannerAlertsForPath(
			[richAlert],
			"/pipeline-runs/c0b1a8ca-1111-2222-3333-444444444444",
		).length,
		0,
	);
	assert.equal(
		filterGlobalBannerAlertsForPath([richAlert], "/system").length,
		0,
	);
	assert.equal(
		filterGlobalBannerAlertsForPath([richAlert], "/probes").length,
		1,
	);

	const cancelledHtml = renderToStaticMarkup(
		React.createElement(BatchRecoveryAlertView, {
			failedBatches: [{ ...w18, status: "cancelled" }],
			stuckBatches: [],
		}),
	);
	assert.ok(cancelledHtml.includes("Batch cancelled — choose how to continue"));
	assert.ok(cancelledHtml.includes("1 cancelled batch"));
});
