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
