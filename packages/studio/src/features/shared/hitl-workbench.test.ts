import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { StaticRouter } from "react-router-dom";
import {
	HitlDecisionCard,
	HitlReviewWorkbench,
	RETRY_WITH_NOTE_HINT,
	buildGroupHitlResumeRequest,
	buildSingleRunHitlResumeBody,
	cleanHitlReason,
	computeDisplayedBatchGroupItemKeys,
	extractSuspendFacts,
	humanizeHitlAction,
	isRunWaitingOnBarrier,
	isRunWaitingOnBatch,
	isWaitingBarrierSuspension,
	isWaitingBatchSuspension,
	reconcilePinnedSuspendedItems,
	resolveHitlActionSubmission,
	resolveRunBadgeTarget,
	shouldSubmitRetryWithNoteOnKey,
} from "./hitl-workbench";

Object.assign(globalThis, { React });

describe("HITL workbench & decision card helpers", () => {
	it("strips redundant [reason_code] Label: prefixes and humanizes snake_case actions", () => {
		assert.equal(
			cleanHitlReason(
				"[site_unreachable] Hotel Alpha (http://alpha.test): Domain returned hosting parking stub.",
			),
			"Domain returned hosting parking stub.",
		);
		assert.equal(
			humanizeHitlAction("proceed_reviews_only"),
			"Proceed reviews only",
		);
		assert.equal(
			humanizeHitlAction("retry_with_note"),
			"Continue with comment",
		);
		assert.equal(humanizeHitlAction("skip_item"), "Skip item");
	});

	it("guards retry_with_note against empty notes, supports Enter submission, and builds { action, resumeData } payloads", () => {
		assert.deepEqual(resolveHitlActionSubmission("retry_with_note", "   "), {
			kind: "prompt_for_note",
		});
		assert.deepEqual(
			resolveHitlActionSubmission(
				"retry_with_note",
				"  Use https://new.example/prices  ",
			),
			{
				kind: "submit",
				action: "retry_with_note",
				note: "Use https://new.example/prices",
			},
		);
		// Non-comment actions still submit immediately when note is blank
		assert.deepEqual(resolveHitlActionSubmission("continue", ""), {
			kind: "submit",
			action: "continue",
			note: undefined,
		});

		// Enter key submits retry_with_note only when present, non-empty, not composing, and not busy
		assert.equal(
			shouldSubmitRetryWithNoteOnKey({
				key: "Enter",
				hasRetryWithNote: true,
				rawNote: "   ",
				disabled: false,
				submittingAction: null,
			}),
			false,
		);
		assert.equal(
			shouldSubmitRetryWithNoteOnKey({
				key: "Enter",
				isComposing: true,
				hasRetryWithNote: true,
				rawNote: "Check /prices",
				disabled: false,
				submittingAction: null,
			}),
			false,
		);
		assert.equal(
			shouldSubmitRetryWithNoteOnKey({
				key: "Enter",
				hasRetryWithNote: true,
				rawNote: "Check /prices",
				disabled: false,
				submittingAction: null,
			}),
			true,
		);
		assert.equal(
			shouldSubmitRetryWithNoteOnKey({
				key: "Enter",
				hasRetryWithNote: false,
				rawNote: "Check /prices",
				disabled: false,
				submittingAction: null,
			}),
			false,
		);

		assert.deepEqual(
			buildSingleRunHitlResumeBody("retry_with_note", "  Fix threshold "),
			{
				action: "retry_with_note",
				resumeData: {
					action: "retry_with_note",
					note: "Fix threshold",
				},
			},
		);
		assert.deepEqual(buildSingleRunHitlResumeBody("continue"), {
			action: "continue",
			resumeData: {
				action: "continue",
			},
		});
	});

	it("renders HitlDecisionCard with Continue with comment label, instruction placeholder, and omits retry_with_note from commentless batch bar", () => {
		const cardHtml = renderToStaticMarkup(
			createElement(
				StaticRouter,
				{ location: "/runs/run-1?tab=hitl" },
				createElement(HitlDecisionCard, {
					title: "Stage Check Item",
					runId: "run-1",
					shortRunId: "run-1",
					defaultNoteOpen: true,
					suspension: {
						stageId: "stage.score",
						reasonCode: "stage_check_failed",
						reason: 'Stage "stage.score" failed checks: min_score',
						availableActions: ["retry_with_note", "continue", "block"],
						suspendedAt: "2026-12-08T05:00:00.000Z",
					},
					onDecide: async () => {},
				}),
			),
		);

		assert.ok(cardHtml.includes("Continue with comment"));
		assert.ok(cardHtml.includes(RETRY_WITH_NOTE_HINT));

		const workbenchHtml = renderToStaticMarkup(
			createElement(
				StaticRouter,
				{ location: "/pipeline-runs/pr-2?tab=hitl" },
				createElement(HitlReviewWorkbench, {
					pipelineRunId: "pr-2",
					hitlGroups: [
						{
							stageId: "stage.score",
							reasonCode: "stage_check_failed",
							reason: "Failed stage check",
							count: 2,
							availableActions: ["retry_with_note", "continue", "block"],
							sampleItems: [],
						},
					],
					items: [
						{
							itemKey: "i1",
							itemLabel: "Item 1",
							runId: "r-1",
							shortRunId: "r-1",
							status: "suspended",
							currentStageId: "stage.score",
							currentStageStatus: "suspended",
							stagesCompleted: 0,
							stagesTotal: 2,
							costUsd: 0.01,
							durationMs: 100,
							error: null,
							stageHeadlines: {},
							suspension: {
								stageId: "stage.score",
								reasonCode: "stage_check_failed",
								reason: "Failed stage check",
								availableActions: ["retry_with_note", "continue", "block"],
								suspendedAt: "2026-12-08T05:00:00.000Z",
							},
						},
						{
							itemKey: "i2",
							itemLabel: "Item 2",
							runId: "r-2",
							shortRunId: "r-2",
							status: "suspended",
							currentStageId: "stage.score",
							currentStageStatus: "suspended",
							stagesCompleted: 0,
							stagesTotal: 2,
							costUsd: 0.01,
							durationMs: 100,
							error: null,
							stageHeadlines: {},
							suspension: {
								stageId: "stage.score",
								reasonCode: "stage_check_failed",
								reason: "Failed stage check",
								availableActions: ["retry_with_note", "continue", "block"],
								suspendedAt: "2026-12-08T05:00:00.000Z",
							},
						},
					],
					onResumeCampaign: async () => null,
					onResumeSingleRun: async () => null,
					onReload: () => {},
				}),
			),
		);

		assert.ok(workbenchHtml.includes("Continue all (2)"));
		assert.ok(workbenchHtml.includes("Block all (2)"));
		assert.equal(
			workbenchHtml.includes("Continue with comment all (2)"),
			false,
		);
		assert.ok(workbenchHtml.includes("Continue with comment"));
	});

	it("extracts scalar and structured facts from suspendData while hiding internal plumbing keys", () => {
		const facts = extractSuspendFacts({
			childExecutionId: "run-1::stage::s1",
			childWorkflowId: "s1",
			stageId: "s1",
			reasonCode: "review_gate",
			availableActions: ["approve", "skip_item"],
			rationale: "Primary explanation",
			notes: "Secondary operator note",
			siteUrl: "https://alpha.example",
			existingReviewCount: 49,
			groupsPreview: [{ groupId: "g1", zonesCount: 4 }],
		});

		assert.equal(facts.rationale, "Primary explanation");
		assert.equal(facts.notes, "Secondary operator note");
		assert.deepEqual(
			facts.scalarFacts.map((f) => f.key),
			["siteUrl", "existingReviewCount"],
		);
		assert.deepEqual(
			facts.structuredFacts.map((f) => f.key),
			["groupsPreview"],
		);
	});

	it("renders HitlDecisionCard and multi-item HitlReviewWorkbench cleanly", () => {
		const html = renderToStaticMarkup(
			createElement(
				StaticRouter,
				{ location: "/pipeline-runs/pr-1?tab=hitl" },
				createElement(HitlReviewWorkbench, {
					pipelineRunId: "pr-1",
					hitlGroups: [
						{
							stageId: "stage.collect",
							reasonCode: "site_unreachable",
							reason: "Unreachable site",
							count: 2,
							availableActions: ["proceed_reviews_only", "skip_item"],
							sampleItems: [],
						},
					],
					items: [
						{
							itemKey: "item-1",
							itemLabel: "Item One",
							runId: "run-11111111",
							shortRunId: "run-1111",
							status: "suspended",
							currentStageId: "stage.collect",
							currentStageStatus: "suspended",
							stagesCompleted: 0,
							stagesTotal: 4,
							costUsd: 0.01,
							durationMs: 1200,
							error: null,
							stageHeadlines: {},
							suspension: {
								stageId: "stage.collect",
								reasonCode: "site_unreachable",
								reason: "[site_unreachable] Item One: Domain offline.",
								availableActions: ["proceed_reviews_only", "skip_item"],
								suspendData: {
									siteUrl: "https://one.example",
									existingReviewCount: 49,
									notes: "Verified via search.",
								},
								suspendedAt: "2026-12-07T19:00:00.000Z",
							},
						},
						{
							itemKey: "item-2",
							itemLabel: "Item Two",
							runId: "run-22222222",
							shortRunId: "run-2222",
							status: "suspended",
							currentStageId: "stage.collect",
							currentStageStatus: "suspended",
							stagesCompleted: 0,
							stagesTotal: 4,
							costUsd: 0.02,
							durationMs: 1500,
							error: null,
							stageHeadlines: {},
							suspension: {
								stageId: "stage.collect",
								reasonCode: "site_unreachable",
								reason: "[site_unreachable] Item Two: Connection timeout.",
								availableActions: ["proceed_reviews_only", "skip_item"],
								suspendData: {
									siteUrl: "https://two.example",
									existingReviewCount: 120,
								},
								suspendedAt: "2026-12-07T19:01:00.000Z",
							},
						},
					],
					onResumeCampaign: async () => null,
					onResumeSingleRun: async () => null,
					onReload: () => {},
				}),
			),
		);

		assert.ok(html.includes("Batch resolve 2 items"));
		assert.ok(html.includes("Item One"));
		assert.ok(html.includes("Item Two"));
		assert.ok(html.includes("Proceed reviews only"));
		assert.ok(html.includes("Add note"));
		void HitlDecisionCard;
	});

	it("passes explicit displayedGroupItemKeys in group resume and uses displayed item count over stale group count", () => {
		const group = {
			stageId: "stage.collect",
			reasonCode: "site_unreachable",
			reason: "Unreachable site",
			count: 5, // stale or server-inflated count; UI only displays 2 matching items
			availableActions: ["proceed_reviews_only", "skip_item"],
			sampleItems: [],
		};
		const displayedItems = [
			{
				itemKey: "alpha-1",
				itemLabel: "Alpha One",
				runId: "run-a1",
				shortRunId: "run-a1",
				status: "suspended" as const,
				currentStageId: "stage.collect",
				currentStageStatus: "suspended" as const,
				stagesCompleted: 0,
				stagesTotal: 3,
				costUsd: 0.01,
				durationMs: 500,
				error: null,
				stageHeadlines: {},
				suspension: {
					stageId: "stage.collect",
					reasonCode: "site_unreachable",
					reason: "Offline",
					availableActions: ["proceed_reviews_only", "skip_item"],
					suspendedAt: "2026-12-08T05:10:00.000Z",
				},
			},
			{
				itemKey: "alpha-2",
				itemLabel: "Alpha Two",
				runId: "run-a2",
				shortRunId: "run-a2",
				status: "suspended" as const,
				currentStageId: "stage.collect",
				currentStageStatus: "suspended" as const,
				stagesCompleted: 0,
				stagesTotal: 3,
				costUsd: 0.01,
				durationMs: 600,
				error: null,
				stageHeadlines: {},
				suspension: {
					stageId: "stage.collect",
					reasonCode: "site_unreachable",
					reason: "Timeout",
					availableActions: ["proceed_reviews_only", "skip_item"],
					suspendedAt: "2026-12-08T05:11:00.000Z",
				},
			},
			{
				itemKey: "other-group-item",
				itemLabel: "Other Group",
				runId: "run-other",
				shortRunId: "run-oth",
				status: "suspended" as const,
				currentStageId: "stage.score",
				currentStageStatus: "suspended" as const,
				stagesCompleted: 1,
				stagesTotal: 3,
				costUsd: 0.02,
				durationMs: 700,
				error: null,
				stageHeadlines: {},
				suspension: {
					stageId: "stage.score",
					reasonCode: "low_confidence",
					reason: "Below threshold",
					availableActions: ["continue", "skip_item"],
					suspendedAt: "2026-12-08T05:12:00.000Z",
				},
			},
		];

		const keys = computeDisplayedBatchGroupItemKeys(displayedItems, group);
		assert.deepEqual(keys, ["alpha-1", "alpha-2"]);

		const req = buildGroupHitlResumeRequest(
			group,
			"proceed_reviews_only",
			keys,
		);
		assert.deepEqual(req, {
			stageId: "stage.collect",
			reasonCode: "site_unreachable",
			action: "proceed_reviews_only",
			itemKeys: ["alpha-1", "alpha-2"],
		});

		// Fallback when items array is not populated omits itemKeys and renders group.count
		const fallbackReq = buildGroupHitlResumeRequest(
			group,
			"proceed_reviews_only",
			[],
		);
		assert.deepEqual(fallbackReq, {
			stageId: "stage.collect",
			reasonCode: "site_unreachable",
			action: "proceed_reviews_only",
		});

		const htmlWithItems = renderToStaticMarkup(
			createElement(
				StaticRouter,
				{ location: "/pipeline-runs/pr-9?tab=hitl" },
				createElement(HitlReviewWorkbench, {
					pipelineRunId: "pr-9",
					hitlGroups: [group],
					items: displayedItems,
					onResumeCampaign: async () => null,
					onResumeSingleRun: async () => null,
					onReload: () => {},
				}),
			),
		);
		assert.ok(
			htmlWithItems.includes("Proceed reviews only all (2)"),
			"button count must reflect the 2 currently displayed group items, not the stale count 5",
		);

		const htmlFallbackNoItems = renderToStaticMarkup(
			createElement(
				StaticRouter,
				{ location: "/pipeline-runs/pr-9?tab=hitl" },
				createElement(HitlReviewWorkbench, {
					pipelineRunId: "pr-9",
					hitlGroups: [group],
					items: [],
					onResumeCampaign: async () => null,
					onResumeSingleRun: async () => null,
					onReload: () => {},
				}),
			),
		);
		assert.ok(
			htmlFallbackNoItems.includes("Proceed reviews only all (5)"),
			"falls back to activeBatchGroup.count only when items array is empty",
		);
	});

	it("pins visible item order while interacting and defers newly arrived suspended items without resetting drafts", () => {
		const mkItem = (runId: string, itemKey: string, label: string) => ({
			itemKey,
			itemLabel: label,
			runId,
			shortRunId: runId,
			status: "suspended" as const,
			currentStageId: "stage.a",
			currentStageStatus: "suspended" as const,
			stagesCompleted: 0,
			stagesTotal: 2,
			costUsd: 0.01,
			durationMs: 100,
			error: null,
			stageHeadlines: {},
			suspension: {
				stageId: "stage.a",
				reasonCode: "gate_a",
				reason: "Review needed",
				availableActions: ["continue", "skip_item"],
				suspendedAt: "2026-12-08T05:00:00.000Z",
			},
		});

		const itemA = mkItem("run-a", "key-a", "Item A");
		const itemB = mkItem("run-b", "key-b", "Item B");
		const itemNew = mkItem("run-new", "key-new", "Newly Arrived");

		// Poll arrives with new item prepended and existing items reordered while user is typing
		const whileInteracting = reconcilePinnedSuspendedItems(
			[itemNew, itemB, itemA],
			["run-a", "run-b"],
			true,
		);
		assert.deepEqual(
			whileInteracting.visibleItems.map((i) => i.runId),
			["run-a", "run-b"],
		);
		assert.deepEqual(
			whileInteracting.deferredItems.map((i) => i.runId),
			["run-new"],
		);

		// Once interaction finishes, deferred items merge cleanly
		const afterInteraction = reconcilePinnedSuspendedItems(
			[itemNew, itemB, itemA],
			["run-a", "run-b"],
			false,
		);
		assert.deepEqual(
			afterInteraction.visibleItems.map((i) => i.runId),
			["run-new", "run-b", "run-a"],
		);
		assert.equal(afterInteraction.deferredItems.length, 0);

		// Controlled draft prop on HitlDecisionCard preserves typed text across re-renders
		const draftCardHtml = renderToStaticMarkup(
			createElement(
				StaticRouter,
				{ location: "/runs/run-a?tab=hitl" },
				createElement(HitlDecisionCard, {
					title: "Item A",
					runId: "run-a",
					shortRunId: "run-a",
					suspension: itemA.suspension,
					draft: { noteOpen: true, note: "Keep existing draft across polls" },
					onDecide: async () => {},
				}),
			),
		);
		assert.ok(draftCardHtml.includes("Keep existing draft across polls"));
	});

	it("excludes internal waiting_batch and waiting_barrier checkpoints from HITL and maps badges honestly", () => {
		assert.equal(
			isWaitingBatchSuspension({ reasonCode: "waiting_batch" }),
			true,
		);
		assert.equal(
			isWaitingBarrierSuspension({ reasonCode: "waiting_barrier" }),
			true,
		);
		assert.equal(
			isWaitingBatchSuspension({ reasonCode: "stage_check_failed" }),
			false,
		);
		assert.equal(
			isRunWaitingOnBatch({
				status: "suspended",
				suspension: { reasonCode: "waiting_batch" },
			}),
			true,
		);
		assert.equal(
			isRunWaitingOnBarrier({
				status: "suspended",
				currentStageStatus: "waiting_barrier",
				suspension: null,
			}),
			true,
		);
		assert.deepEqual(
			resolveRunBadgeTarget({
				status: "suspended",
				suspension: { reasonCode: "waiting_batch" },
			}),
			{ domain: "pipelineStage", value: "waiting_batch" },
		);
		assert.deepEqual(
			resolveRunBadgeTarget({
				status: "suspended",
				currentStageStatus: "waiting_barrier",
				suspension: null,
			}),
			{ domain: "pipelineStage", value: "waiting_barrier" },
		);
		assert.deepEqual(
			resolveRunBadgeTarget({
				status: "suspended",
				suspension: { reasonCode: "stage_check_failed" },
			}),
			{ domain: "run", value: "suspended" },
		);

		const html = renderToStaticMarkup(
			createElement(
				StaticRouter,
				{ location: "/pipeline-runs/pr-1?tab=hitl" },
				createElement(HitlReviewWorkbench, {
					pipelineRunId: "pr-1",
					hitlGroups: [],
					items: [
						{
							itemKey: "catalog/item-alpha",
							itemLabel: "Item Alpha",
							runId: "r-wb",
							shortRunId: "r-wb",
							status: "suspended",
							currentStageId: "section.prepare",
							currentStageStatus: "waiting_batch",
							stagesCompleted: 2,
							stagesTotal: 8,
							costUsd: 0.05,
							durationMs: 1000,
							error: null,
							stageHeadlines: {},
							suspension: {
								stageId: "section.prepare",
								reasonCode: "waiting_batch",
								reason: "Stage waiting for async batch completion",
								suspendedAt: "2026-12-08T05:56:00.000Z",
							},
						},
						{
							itemKey: "catalog/item-beta",
							itemLabel: "Item Beta",
							runId: "r-wbar",
							shortRunId: "r-wbar",
							status: "suspended",
							currentStageId: "after-collect",
							currentStageStatus: "waiting_barrier",
							stagesCompleted: 1,
							stagesTotal: 8,
							costUsd: 0.02,
							durationMs: 500,
							error: null,
							stageHeadlines: {},
							suspension: null,
						},
					],
					onResumeCampaign: async () => null,
					onResumeSingleRun: async () => null,
					onReload: () => {},
				}),
			),
		);
		assert.equal(html.includes("Item Alpha"), false);
		assert.equal(html.includes("Item Beta"), false);
		assert.equal(html.includes("No pending human-in-the-loop"), true);
	});
});
