import assert from "node:assert/strict";
import { test } from "node:test";
import { DataTable } from "@/components/core";
import { eventText } from "@/mocks/fixtures";
import type { Attempt, Step } from "@aqven/shared";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
	AttemptDetails,
	LlmMessageTrace,
	StepDetails,
	StepsTable,
	buildAttemptColumns,
	computeStepDepth,
	formatAttemptErrorTitle,
	pickLatestAttempt,
} from "./steps-tab";

function renderHtml(node: React.ReactElement): string {
	return renderToStaticMarkup(node).replace(/<!-- -->/g, "");
}

function makeAttempt(overrides: Partial<Attempt> = {}): Attempt {
	return {
		id: "att-1",
		n: 1,
		status: "ok",
		model: "provider-a/model-x",
		costUsd: 0.001,
		durationMs: 250,
		tokensIn: 100,
		tokensOut: 20,
		finishReason: "stop",
		promptJson: null,
		rawJson: null,
		parsedJson: null,
		modelMessages: null,
		...overrides,
	};
}

function makeStep(overrides: Partial<Step> = {}): Step {
	return {
		id: "step-a",
		pattern: "func",
		status: "success",
		purpose: "Run stage",
		durationMs: 120,
		costUsd: 0.001,
		attempts: [],
		inputJson: null,
		outputJson: null,
		...overrides,
	};
}

test("formatAttemptErrorTitle only prepends HTTP for numeric status codes", () => {
	assert.equal(
		formatAttemptErrorTitle({ code: "429", message: "rate limited" }),
		"HTTP 429 — rate limited",
	);
	assert.equal(
		formatAttemptErrorTitle({ code: "503", message: "upstream unavailable" }),
		"HTTP 503 — upstream unavailable",
	);
	assert.equal(
		formatAttemptErrorTitle({
			code: "schema_validation",
			message: "missing required field",
		}),
		"schema_validation — missing required field",
	);
	assert.equal(
		formatAttemptErrorTitle({
			code: "rate_limited",
			message: "quota exceeded",
		}),
		"rate_limited — quota exceeded",
	);
	assert.equal(
		formatAttemptErrorTitle({ code: "timeout", message: "request timed out" }),
		"timeout — request timed out",
	);
});

test("AttemptDetails renders domain error title without HTTP prefix and shows providerObserved only when present", () => {
	const withObserved = makeAttempt({
		status: "error",
		providerObserved: "UpstreamVendorA",
		error: { code: "schema_validation", message: "invalid payload" },
	});
	const htmlWith = renderHtml(
		React.createElement(AttemptDetails, {
			attempt: withObserved,
			attempts: [withObserved],
			step: makeStep({ attempts: [withObserved] }),
			onPick: () => {},
		}),
	);
	assert.ok(htmlWith.includes("schema_validation — invalid payload"));
	assert.ok(!htmlWith.includes("HTTP schema_validation"));
	assert.ok(htmlWith.includes("provider:"));
	assert.ok(htmlWith.includes("UpstreamVendorA"));

	const withoutObserved = makeAttempt({
		status: "error",
		error: { code: "502", message: "bad gateway" },
	});
	const htmlWithout = renderHtml(
		React.createElement(AttemptDetails, {
			attempt: withoutObserved,
			attempts: [withoutObserved],
			step: makeStep({ attempts: [withoutObserved] }),
			onPick: () => {},
		}),
	);
	assert.ok(htmlWithout.includes("HTTP 502 — bad gateway"));
	assert.ok(!htmlWithout.includes("provider:"));
});

test("StepDrawer attemptColumns renders providerObserved when present and omits column when absent", () => {
	const withProvider = makeAttempt({
		id: "a1",
		n: 1,
		providerObserved: "VendorCloud",
	});
	const siblingWithout = makeAttempt({
		id: "a2",
		n: 2,
		status: "error",
	});
	const htmlPresent = renderHtml(
		React.createElement(DataTable<Attempt>, {
			columns: buildAttemptColumns([withProvider, siblingWithout]),
			rows: [withProvider, siblingWithout],
			rowKey: (a) => a.id,
		}),
	);
	assert.ok(htmlPresent.includes("Provider"));
	assert.ok(htmlPresent.includes("VendorCloud"));

	const htmlAbsent = renderHtml(
		React.createElement(DataTable<Attempt>, {
			columns: buildAttemptColumns([siblingWithout]),
			rows: [siblingWithout],
			rowKey: (a) => a.id,
		}),
	);
	assert.ok(!htmlAbsent.includes("Provider"));
});

test("computeStepDepth resolves parent chains safely and avoids cycles", () => {
	const root = makeStep({ id: "root" });
	const child = makeStep({
		id: "child",
		parentStepRowId: "row-root",
		parentStepId: "root",
	});
	const grandchild = makeStep({
		id: "grandchild",
		parentStepId: "child",
	});
	const virtualParentChild = makeStep({
		id: "branch-a",
		parentStepId: "virtual-parallel",
	});
	const rowIdOnlyChild = makeStep({
		id: "row-only",
		parentStepRowId: "row-opaque-1",
	});
	const selfCycle = makeStep({ id: "self", parentStepId: "self" });
	const cycleA = makeStep({ id: "cycle-a", parentStepId: "cycle-b" });
	const cycleB = makeStep({ id: "cycle-b", parentStepId: "cycle-a" });

	const byId = new Map(
		[
			root,
			child,
			grandchild,
			virtualParentChild,
			rowIdOnlyChild,
			selfCycle,
			cycleA,
			cycleB,
		].map((s) => [s.id, s]),
	);

	assert.equal(computeStepDepth(root, byId), 0);
	assert.equal(computeStepDepth(child, byId), 1);
	assert.equal(computeStepDepth(grandchild, byId), 2);
	assert.equal(computeStepDepth(virtualParentChild, byId), 1);
	assert.equal(computeStepDepth(rowIdOnlyChild, byId), 1);
	assert.equal(computeStepDepth(selfCycle, byId), 0);
	assert.equal(computeStepDepth(cycleA, byId), 1);
});

test("StepsTable visually indents nested steps, groups virtual parents, and suppresses redundant parent labels", () => {
	const steps: Step[] = [
		makeStep({ id: "pre-pass", purpose: "Prepare items" }),
		makeStep({
			id: "nested-substep",
			parentStepRowId: "row-pre",
			parentStepId: "pre-pass",
			purpose: "Inner work",
		}),
		makeStep({
			id: "loop-stage[1]",
			parentStepId: "loop-stage",
			iteration: 1,
			purpose: "First pass",
		}),
		makeStep({
			id: "loop-stage[2]",
			parentStepId: "loop-stage",
			iteration: 2,
			purpose: "Second pass",
		}),
	];

	const html = renderHtml(
		React.createElement(StepsTable, {
			steps,
			onStep: () => {},
		}),
	);

	assert.ok(html.includes("pre-pass"));
	assert.ok(html.includes("nested-substep"));
	assert.ok(html.includes("padding-left:14px"));
	assert.ok(html.includes('data-step-group="loop-stage"'));
	assert.ok(html.includes("2 steps"));
	assert.ok(!html.includes("parent: pre-pass"));
	assert.ok(!html.includes("parent: loop-stage"));
	assert.ok(html.includes("iter 1"));
	assert.ok(html.includes("iter 2"));
});

test("StepsTable groups composite divergent and critic-loop blocks and deduplicates identical purpose", () => {
	const steps: Step[] = [
		makeStep({ id: "pre-pass", purpose: "pre-pass" }),
		makeStep({ id: "embed-merge", purpose: "embed-merge" }),
		makeStep({
			id: "zone-divergent-glm",
			parentStepId: "zone-divergent",
			purpose: "GLM branch",
		}),
		makeStep({
			id: "zone-divergent-deepseek",
			parentStepId: "zone-divergent",
			purpose: "DeepSeek branch",
		}),
		makeStep({
			id: "zone-divergent-result",
			purpose: "zone-divergent-result",
		}),
		makeStep({
			id: "critic-loop-initial",
			purpose: "Initial draft",
		}),
		makeStep({
			id: "critic-loop[1].critic",
			parentStepId: "critic-loop",
			iteration: 1,
			purpose: "Critique pass",
		}),
		makeStep({
			id: "critic-loop[2].writer",
			parentStepId: "critic-loop",
			iteration: 2,
			purpose: "Rewrite pass",
		}),
		makeStep({
			id: "critic-loop-finalize",
			purpose: "Finalize output",
		}),
		makeStep({
			id: "detached-child",
			parentStepId: "pre-pass",
			purpose: "Detached work",
		}),
	];

	const html = renderHtml(
		React.createElement(StepsTable, {
			steps,
			onStep: () => {},
		}),
	);

	// Identical purpose === id is not duplicated
	assert.equal(html.match(/>pre-pass</g)?.length ?? 0, 1);
	assert.equal(html.match(/>embed-merge</g)?.length ?? 0, 1);
	assert.equal(html.match(/>zone-divergent-result</g)?.length ?? 0, 1);

	// Virtual composite group headers render before their children
	assert.ok(html.includes('data-step-group="zone-divergent"'));
	assert.ok(html.includes("3 steps"));
	assert.ok(html.includes('data-step-group="critic-loop"'));
	assert.ok(html.includes("4 steps"));

	const zdGroupIdx = html.indexOf('data-step-group="zone-divergent"');
	const zdGlmIdx = html.indexOf("zone-divergent-glm");
	const clGroupIdx = html.indexOf('data-step-group="critic-loop"');
	const clInitialIdx = html.indexOf("critic-loop-initial");
	const clCriticIdx = html.indexOf("critic-loop[1].critic");
	assert.ok(zdGroupIdx < zdGlmIdx && zdGlmIdx < clGroupIdx);
	assert.ok(clGroupIdx < clInitialIdx && clInitialIdx < clCriticIdx);

	// Group header rows are visual-only (not clickable step rows)
	assert.doesNotMatch(
		html,
		/<tr[^>]*data-step-group="zone-divergent"[^>]*aria-label="Open details"/,
	);
	assert.equal(
		(html.match(/aria-label="Open details"/g) ?? []).length,
		steps.length,
	);

	// Redundant parent labels suppressed inside contiguous blocks, preserved for detached child
	assert.ok(!html.includes("parent: zone-divergent"));
	assert.ok(!html.includes("parent: critic-loop"));
	assert.ok(html.includes("parent: pre-pass"));
});

test("mock eventText formats llm_fallback payloads cleanly", () => {
	assert.equal(
		eventText("llm_fallback", {
			stepRowId: "row-1",
			stage: "extract",
			itemKey: "item-1",
			fromModel: "model-primary",
			nextModel: "model-fallback",
			fallbackStage: "execute",
			error: {
				class: "upstream_5xx",
				retryable: true,
				message: "Upstream server error",
				statusCode: 503,
			},
		}),
		"LLM fallback model-primary -> model-fallback (extract, fallbackStage=execute, upstream_5xx): Upstream server error",
	);
	assert.equal(
		eventText("llm_fallback", {
			fromModel: "model-a",
			nextModel: null,
			fallbackStage: "primary",
			error: "no more fallbacks",
		}),
		"LLM fallback model-a -> none (fallbackStage=primary): no more fallbacks",
	);
	assert.equal(
		eventText("llm_fallback", {
			fromModel: "model-a",
			nextModel: "model-b",
			stage: "propose",
			class: "rate_limited",
			message: "429 quota exceeded",
		}),
		"LLM fallback model-a -> model-b (propose, rate_limited): 429 quota exceeded",
	);
});

test("pickLatestAttempt and StepDetails render latest attempt above Step I/O with collapsible bodies collapsed by default", () => {
	assert.equal(pickLatestAttempt([]), null);

	const first = makeAttempt({
		id: "att-1",
		n: 1,
		status: "error",
		modelMessages: [{ role: "user", content: "First attempt prompt" }],
	});
	const second = makeAttempt({
		id: "att-2",
		n: 2,
		status: "ok",
		model: "provider-b/model-y",
		providerObserved: "VendorObservedB",
		finishReason: "stop",
		costUsd: 0.0123,
		durationMs: 420,
		tokensIn: 321,
		tokensOut: 45,
		modelMessages: [
			{ role: "system", content: "System instructions" },
			{ role: "user", content: "Second attempt prompt" },
		],
		promptJson: { promptSecret: "should-stay-collapsed" },
		rawJson: { rawSecret: "should-stay-collapsed" },
		parsedJson: { parsedSecret: "should-stay-collapsed" },
	});
	assert.equal(pickLatestAttempt([first, second])?.id, "att-2");

	const llmStep = makeStep({
		id: "extract-stage",
		pattern: "agent",
		llm: true,
		inputJson: { inputKey: "v1" },
		outputJson: { outputKey: "v2" },
		attempts: [first, second],
	});
	const llmHtml = renderHtml(
		React.createElement(StepDetails, {
			step: llmStep,
			onSelectAttempt: () => {},
		}),
	);
	assert.ok(llmHtml.includes('data-latest-attempt="att-2"'));
	assert.ok(llmHtml.includes("Latest attempt (#2)"));
	assert.ok(llmHtml.includes("provider-b/model-y"));
	assert.ok(llmHtml.includes("VendorObservedB"));
	assert.ok(llmHtml.includes("stop"));
	assert.ok(llmHtml.includes("Cost:"));
	assert.ok(llmHtml.includes("Duration:"));
	assert.ok(llmHtml.includes("321"));
	assert.ok(llmHtml.includes("45"));
	assert.ok(llmHtml.includes("Messages"));
	assert.ok(llmHtml.includes("3 messages (2 in + output)"));
	assert.ok(!llmHtml.includes("Model input"));
	assert.ok(!llmHtml.includes("Raw prompt"));
	assert.ok(!llmHtml.includes("Raw response"));
	assert.ok(!llmHtml.includes("Parsed output"));
	assert.ok(!llmHtml.includes("Raw debug payloads"));
	assert.ok(llmHtml.includes("Step I/O"));
	assert.ok(llmHtml.includes("input_json"));
	assert.ok(llmHtml.includes("output_json"));
	assert.ok(
		llmHtml.indexOf("Latest attempt (#2)") < llmHtml.indexOf("Step I/O"),
	);

	// All heavy bodies remain collapsed by default in StepDetails
	assert.ok(!llmHtml.includes("System instructions"));
	assert.ok(!llmHtml.includes("Second attempt prompt"));
	assert.ok(!llmHtml.includes("First attempt prompt"));
	assert.ok(!llmHtml.includes("inputKey"));
	assert.ok(!llmHtml.includes("outputKey"));
	assert.ok(!llmHtml.includes("should-stay-collapsed"));

	const funcStep = makeStep({
		id: "func-stage",
		pattern: "func",
		llm: false,
		attempts: [],
	});
	const funcHtml = renderHtml(
		React.createElement(StepDetails, {
			step: funcStep,
			onSelectAttempt: () => {},
		}),
	);
	assert.ok(!funcHtml.includes("data-latest-attempt="));
	assert.ok(funcHtml.includes("Step I/O"));
});

test("AttemptDetails opens Messages with large messages (>4KB) collapsed, includes output card, and tucks Raw debug payloads away collapsed", () => {
	const largeContent = "X".repeat(6500);
	const attempt = makeAttempt({
		id: "att-big",
		n: 1,
		modelMessages: [
			{ role: "system", content: "Short system rule" },
			{ role: "user", content: largeContent },
		],
		promptJson: { promptHidden: "prompt-body-value" },
		rawJson: { rawHidden: "raw-body-value" },
		parsedJson: { parsedVisible: "parsed-body-value" },
	});
	const html = renderHtml(
		React.createElement(AttemptDetails, {
			attempt,
			attempts: [attempt],
			step: makeStep({ attempts: [attempt] }),
			onPick: () => {},
		}),
	);
	assert.ok(html.includes("Messages"));
	assert.ok(html.includes("3 messages (2 in + output)"));
	assert.ok(html.includes("Message 1"));
	assert.ok(html.includes("Short system rule"));
	assert.ok(html.includes("Message 2"));
	assert.ok(html.includes("6.3 KB"));
	assert.ok(!html.includes(largeContent));
	assert.ok(html.includes("Message 3"));
	assert.ok(html.includes(">output<"));
	assert.ok(html.includes("parsedVisible"));
	assert.ok(html.includes("parsed-body-value"));
	assert.ok(html.includes("Raw debug payloads"));
	assert.ok(!html.includes("Raw prompt"));
	assert.ok(!html.includes("Raw response"));
	assert.ok(!html.includes("Parsed output"));
	assert.ok(!html.includes("prompt-body-value"));
	assert.ok(!html.includes("raw-body-value"));
});

test("LlmMessageTrace renders output card with >4KB auto-collapse, raw fallback badge, and string output", () => {
	const largeOutputText = "Y".repeat(5200);
	const largeOutputHtml = renderHtml(
		React.createElement(LlmMessageTrace, {
			data: [
				{ role: "system", content: "Rule" },
				{ role: "user", content: "Prompt" },
			],
			output: { summary: largeOutputText },
			rawOutput: { ignoredWhenParsedPresent: true },
			defaultOpen: true,
		}),
	);
	assert.ok(largeOutputHtml.includes("Messages"));
	assert.ok(largeOutputHtml.includes("3 messages (2 in + output)"));
	assert.ok(largeOutputHtml.includes("Message 1"));
	assert.ok(largeOutputHtml.includes("Message 2"));
	assert.ok(largeOutputHtml.includes("Message 3"));
	assert.ok(largeOutputHtml.includes(">output<"));
	assert.ok(!largeOutputHtml.includes(">raw<"));
	assert.ok(!largeOutputHtml.includes(largeOutputText));

	const rawFallbackHtml = renderHtml(
		React.createElement(LlmMessageTrace, {
			data: [{ role: "user", content: "Prompt" }],
			output: null,
			rawOutput: '{"answer":"from-raw"}',
			defaultOpen: true,
		}),
	);
	assert.ok(rawFallbackHtml.includes("2 messages (1 in + output)"));
	assert.ok(rawFallbackHtml.includes("Message 2"));
	assert.ok(rawFallbackHtml.includes(">output<"));
	assert.ok(rawFallbackHtml.includes(">raw<"));
	assert.ok(rawFallbackHtml.includes("from-raw"));
});

test("StepDetails and AttemptDetails fall back to No model messages recorded plus raw blocks when modelMessages is null", () => {
	const legacyAttempt = makeAttempt({
		id: "att-legacy",
		n: 1,
		modelMessages: null,
		promptJson: { promptHidden: "legacy-prompt" },
		rawJson: { rawHidden: "legacy-raw" },
		parsedJson: { parsedHidden: "legacy-parsed" },
	});
	const legacyStep = makeStep({
		id: "legacy-step",
		pattern: "agent",
		llm: true,
		attempts: [legacyAttempt],
	});

	const stepHtml = renderHtml(
		React.createElement(StepDetails, {
			step: legacyStep,
			onSelectAttempt: () => {},
		}),
	);
	assert.ok(stepHtml.includes("No model messages recorded"));
	assert.ok(stepHtml.includes("Raw prompt"));
	assert.ok(stepHtml.includes("Raw response"));
	assert.ok(stepHtml.includes("Parsed output"));
	assert.ok(!stepHtml.includes("legacy-prompt"));
	assert.ok(!stepHtml.includes("legacy-raw"));
	assert.ok(!stepHtml.includes("legacy-parsed"));

	const attemptHtml = renderHtml(
		React.createElement(AttemptDetails, {
			attempt: legacyAttempt,
			attempts: [legacyAttempt],
			step: legacyStep,
			onPick: () => {},
		}),
	);
	assert.ok(attemptHtml.includes("No model messages recorded"));
	assert.ok(attemptHtml.includes("Raw prompt"));
	assert.ok(attemptHtml.includes("Raw response"));
	assert.ok(attemptHtml.includes("Parsed output"));
	assert.ok(!attemptHtml.includes("legacy-prompt"));
	assert.ok(!attemptHtml.includes("legacy-raw"));
	assert.ok(!attemptHtml.includes("legacy-parsed"));
});
