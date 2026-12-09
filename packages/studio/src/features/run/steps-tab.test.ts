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
	StepsTab,
	StepsTable,
	buildAttemptColumns,
	computeStepDepth,
	formatAttemptErrorTitle,
	pickLatestAttempt,
	resolveStepsView,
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

test("LlmMessageTrace renders structured cards for tool-call, tool-result, tool-error, reasoning, and OutputCard toolCalls envelope", () => {
	const html = renderHtml(
		React.createElement(LlmMessageTrace, {
			data: [
				{ role: "user", content: "Check inventory" },
				{
					role: "assistant",
					content: [
						{ type: "reasoning", text: "Need to query warehouse A and B." },
						{
							type: "tool-call",
							toolCallId: "tc-wh-1",
							toolName: "query_warehouse",
							input: { warehouse: "A" },
						},
					],
				},
				{
					role: "tool",
					content: [
						{
							type: "tool-result",
							toolCallId: "tc-wh-1",
							toolName: "query_warehouse",
							output: { stock: 42 },
						},
						{
							type: "tool-error",
							toolCallId: "tc-wh-2",
							toolName: "query_warehouse",
							error: "Warehouse B offline",
						},
					],
				},
			],
			output: {
				toolCalls: [
					{
						toolCallId: "tc-final",
						toolName: "emit_alert",
						input: { level: "warn" },
					},
				],
				toolResults: [
					{
						toolCallId: "tc-final",
						toolName: "emit_alert",
						output: { sent: true },
					},
				],
			},
			defaultOpen: true,
		}),
	);

	assert.ok(html.includes('data-trace-part="reasoning"'));
	assert.ok(html.includes("Need to query warehouse A and B."));
	assert.ok(html.includes('data-trace-part="tool-call"'));
	assert.ok(html.includes("query_warehouse"));
	assert.ok(html.includes("tc-wh-1"));
	assert.ok(html.includes('data-trace-part="tool-result"'));
	assert.ok(html.includes("42"));
	assert.ok(html.includes('data-trace-part="tool-error"'));
	assert.ok(html.includes("Warehouse B offline"));
	assert.ok(html.includes("1 tool call"));
	assert.ok(html.includes("emit_alert"));
	assert.ok(html.includes("tc-final"));
});

test("buildAttemptColumns, AttemptDetails, StepDetails, and eventText render agentName and Step.toolCalls cleanly", () => {
	const supAttempt = makeAttempt({
		id: "att-sup",
		n: 1,
		agentName: "lead-supervisor",
		finishReason: "tool-calls",
	});
	const childAttempt = makeAttempt({
		id: "att-child",
		n: 2,
		agentName: "specialist-worker",
		finishReason: "stop",
	});

	const tableWithAgents = renderHtml(
		React.createElement(DataTable<Attempt>, {
			columns: buildAttemptColumns([supAttempt, childAttempt]),
			rows: [supAttempt, childAttempt],
			rowKey: (a) => a.id,
		}),
	);
	assert.ok(tableWithAgents.includes("Agent"));
	assert.ok(tableWithAgents.includes("lead-supervisor"));
	assert.ok(tableWithAgents.includes("specialist-worker"));

	const tableWithoutAgents = renderHtml(
		React.createElement(DataTable<Attempt>, {
			columns: buildAttemptColumns([makeAttempt({ id: "plain", n: 1 })]),
			rows: [makeAttempt({ id: "plain", n: 1 })],
			rowKey: (a) => a.id,
		}),
	);
	assert.ok(!tableWithoutAgents.includes("Agent"));

	const attemptHtml = renderHtml(
		React.createElement(AttemptDetails, {
			attempt: childAttempt,
			attempts: [supAttempt, childAttempt],
			step: makeStep({ attempts: [supAttempt, childAttempt] }),
			onPick: () => {},
		}),
	);
	assert.ok(attemptHtml.includes("agent:"));
	assert.ok(attemptHtml.includes("specialist-worker"));

	const stepWithTools = makeStep({
		id: "delegate-step",
		pattern: "agent",
		llm: true,
		attempts: [supAttempt, childAttempt],
		toolCalls: [
			{
				toolCallId: "tc-1",
				toolName: "delegate_task",
				agentName: "lead-supervisor",
				status: "ok",
				durationMs: 185,
				inputPreview: { targetAgents: ["specialist-worker"] },
				outputPreview: { ok: true },
			},
			{
				toolCallId: "tc-2",
				toolName: "fetch_external",
				agentName: "specialist-worker",
				status: "error",
				durationMs: 42,
				error: "Connection refused",
			},
		],
	});
	const stepHtml = renderHtml(
		React.createElement(StepDetails, {
			step: stepWithTools,
			onSelectAttempt: () => {},
		}),
	);
	assert.ok(stepHtml.includes("data-step-tool-calls"));
	assert.ok(stepHtml.includes("Tool calls (2)"));
	assert.ok(stepHtml.includes("delegate_task"));
	assert.ok(stepHtml.includes("tc-1"));
	assert.ok(stepHtml.includes("fetch_external"));
	assert.ok(stepHtml.includes("Connection refused"));

	assert.equal(
		eventText("tool_call", {
			toolName: "search_docs",
			agentName: "reader",
			stage: "gather",
		}),
		"tool call search_docs (reader, gather)",
	);
	assert.equal(
		eventText("tool_result", {
			toolName: "search_docs",
			agentName: "reader",
			stage: "gather",
			durationMs: 37,
		}),
		"tool result search_docs (reader, gather) in 37ms",
	);
	assert.equal(
		eventText("tool_error", {
			toolName: "search_docs",
			stage: "gather",
			durationMs: 12,
			error: "timeout",
		}),
		"tool error search_docs (gather) in 12ms: timeout",
	);
	assert.equal(
		eventText("subagent_handoff", {
			sourceAgentName: "supervisor",
			targetAgentName: "worker",
			stage: "gather",
		}),
		"subagent handoff supervisor -> worker (gather)",
	);
	assert.equal(
		eventText("subagent_handoff_complete", {
			sourceAgentName: "supervisor",
			targetAgentName: "worker",
			stage: "gather",
		}),
		"subagent handoff complete supervisor <- worker (gather)",
	);
});

function lazyStepBlob(
	stepId: string,
	rowId: string,
	field: "input" | "output",
) {
	return {
		__blob: {
			href: `/api/runs/run-1/steps/${encodeURIComponent(stepId)}/io?row=${encodeURIComponent(rowId)}`,
			sizeBytes: 128,
			field,
		},
	};
}

test("resolveStepsView and StepsTable deduplicate multi-pass in-place retries, preserve checkpoint-restored subtrees, and drop ghost shards when shard count changes", () => {
	const steps: Step[] = [
		// Upstream stage ran once
		makeStep({
			id: "zone.prepare",
			pattern: "probe",
			status: "success",
			purpose: "zone.prepare",
		}),
		makeStep({
			id: "critic-loop-initial",
			pattern: "initial-adapt",
			parentStepId: "zone.prepare",
			parentStepRowId: "row-zp-1",
		}),
		makeStep({
			id: "critic-loop[1].critic",
			pattern: "loop-iteration",
			iteration: 1,
			parentStepId: "zone.prepare",
			parentStepRowId: "row-zp-1",
		}),
		makeStep({
			id: "critic-loop[4].writer",
			pattern: "loop-iteration",
			iteration: 4,
			parentStepId: "zone.prepare",
			parentStepRowId: "row-zp-1",
		}),
		makeStep({
			id: "critic-loop[5].critic",
			pattern: "loop-iteration",
			iteration: 5,
			parentStepId: "zone.prepare",
			parentStepRowId: "row-zp-1",
		}),
		makeStep({
			id: "critic-loop-finalize",
			pattern: "func",
			parentStepId: "zone.prepare",
			parentStepRowId: "row-zp-1",
		}),

		// Pass 1 of `enrich` (failed on zone.images and service.prepare; service.extract-batched succeeded with 2 batches)
		makeStep({
			id: "enrich",
			pattern: "func",
			status: "error",
			error: "Pass 1 halted at zone.images",
			inputJson: lazyStepBlob("enrich", "row-enrich-1", "input"),
		}),
		makeStep({
			id: "zone.images",
			pattern: "probe",
			status: "error",
			error: "Blocked on img-batch-002",
			parentStepId: "enrich",
			parentStepRowId: "row-enrich-1",
			inputJson: lazyStepBlob("zone.images", "row-zi-1", "input"),
		}),
		makeStep({
			id: "classify-batch[img-batch-001]",
			pattern: "foreach-item",
			parentStepId: "zone.images",
			parentStepRowId: "row-zi-1",
		}),
		makeStep({
			id: "classify-batch[img-batch-002]",
			pattern: "foreach-item",
			status: "error",
			parentStepId: "zone.images",
			parentStepRowId: "row-zi-1",
		}),
		makeStep({
			id: "service.extract-batched",
			pattern: "probe",
			status: "success",
			durationMs: 45000,
			parentStepId: "enrich",
			parentStepRowId: "row-enrich-1",
			inputJson: lazyStepBlob("service.extract-batched", "row-seb-1", "input"),
		}),
		makeStep({
			id: "extract[page-batch-0001]",
			pattern: "foreach-item",
			parentStepId: "service.extract-batched",
			parentStepRowId: "row-seb-1",
		}),
		makeStep({
			id: "extract[page-batch-0002]",
			pattern: "foreach-item",
			parentStepId: "service.extract-batched",
			parentStepRowId: "row-seb-1",
		}),
		makeStep({
			id: "service.prepare",
			pattern: "probe",
			status: "error",
			error: "Pass 1 shard validation failed",
			durationMs: 55000,
			parentStepId: "enrich",
			parentStepRowId: "row-enrich-1",
			inputJson: lazyStepBlob("service.prepare", "row-sp-1", "input"),
		}),
		// Pass 1 had 3 shards (shard-0003 will disappear on Pass 3 when count changes, testing no ghost children!)
		makeStep({
			id: "prepare-shards[shard-0001]",
			pattern: "foreach-item",
			parentStepId: "service.prepare",
			parentStepRowId: "row-sp-1",
		}),
		makeStep({
			id: "prepare-shards[shard-0002]",
			pattern: "foreach-item",
			parentStepId: "service.prepare",
			parentStepRowId: "row-sp-1",
		}),
		makeStep({
			id: "prepare-shards[shard-0003-ghost]",
			pattern: "foreach-item",
			parentStepId: "service.prepare",
			parentStepRowId: "row-sp-1",
		}),

		// Pass 2 of `enrich`: zone.images succeeds with 3 batches; service.extract-batched restores checkpoint (0 kids); service.prepare fails with 2 shards
		makeStep({
			id: "enrich",
			pattern: "func",
			status: "error",
			error: "Pass 2 halted at service.prepare",
			inputJson: lazyStepBlob("enrich", "row-enrich-2", "input"),
		}),
		makeStep({
			id: "zone.images",
			pattern: "probe",
			status: "success",
			durationMs: 36000,
			parentStepId: "enrich",
			parentStepRowId: "row-enrich-2",
			inputJson: lazyStepBlob("zone.images", "row-zi-2", "input"),
		}),
		makeStep({
			id: "classify-batch[img-batch-001]",
			pattern: "foreach-item",
			parentStepId: "zone.images",
			parentStepRowId: "row-zi-2",
		}),
		makeStep({
			id: "classify-batch[img-batch-002]",
			pattern: "foreach-item",
			status: "success",
			parentStepId: "zone.images",
			parentStepRowId: "row-zi-2",
		}),
		makeStep({
			id: "classify-batch[img-batch-003]",
			pattern: "foreach-item",
			parentStepId: "zone.images",
			parentStepRowId: "row-zi-2",
		}),
		makeStep({
			id: "service.extract-batched",
			pattern: "probe",
			status: "success",
			durationMs: 25,
			parentStepId: "enrich",
			parentStepRowId: "row-enrich-2",
			inputJson: lazyStepBlob("service.extract-batched", "row-seb-2", "input"),
		}),
		makeStep({
			id: "service.prepare",
			pattern: "probe",
			status: "error",
			error: "Pass 2 conservation failed",
			durationMs: 48000,
			parentStepId: "enrich",
			parentStepRowId: "row-enrich-2",
			inputJson: lazyStepBlob("service.prepare", "row-sp-2", "input"),
		}),
		makeStep({
			id: "prepare-shards[shard-0001]",
			pattern: "foreach-item",
			parentStepId: "service.prepare",
			parentStepRowId: "row-sp-2",
		}),
		makeStep({
			id: "prepare-shards[shard-0002]",
			pattern: "foreach-item",
			parentStepId: "service.prepare",
			parentStepRowId: "row-sp-2",
		}),

		// Pass 3 of `enrich`: zone.images & service.extract-batched restore checkpoints (0 kids); service.prepare succeeds with 4 shards
		makeStep({
			id: "enrich",
			pattern: "func",
			status: "success",
			durationMs: 34000,
			inputJson: lazyStepBlob("enrich", "row-enrich-3", "input"),
		}),
		makeStep({
			id: "zone.images",
			pattern: "probe",
			status: "success",
			durationMs: 15,
			parentStepId: "enrich",
			parentStepRowId: "row-enrich-3",
			inputJson: lazyStepBlob("zone.images", "row-zi-3", "input"),
		}),
		makeStep({
			id: "service.extract-batched",
			pattern: "probe",
			status: "success",
			durationMs: 20,
			parentStepId: "enrich",
			parentStepRowId: "row-enrich-3",
			inputJson: lazyStepBlob("service.extract-batched", "row-seb-3", "input"),
		}),
		makeStep({
			id: "service.prepare",
			pattern: "probe",
			status: "success",
			durationMs: 33900,
			parentStepId: "enrich",
			parentStepRowId: "row-enrich-3",
			inputJson: lazyStepBlob("service.prepare", "row-sp-3", "input"),
		}),
		makeStep({
			id: "prepare-shards[shard-0001]",
			pattern: "foreach-item",
			parentStepId: "service.prepare",
			parentStepRowId: "row-sp-3",
		}),
		makeStep({
			id: "prepare-shards[shard-0002]",
			pattern: "foreach-item",
			parentStepId: "service.prepare",
			parentStepRowId: "row-sp-3",
		}),
		makeStep({
			id: "prepare-shards[shard-0004-new]",
			pattern: "foreach-item",
			parentStepId: "service.prepare",
			parentStepRowId: "row-sp-3",
		}),
		makeStep({
			id: "prepare-shards[shard-0005-new]",
			pattern: "foreach-item",
			parentStepId: "service.prepare",
			parentStepRowId: "row-sp-3",
		}),

		// `assemble-card` retried in place twice
		makeStep({
			id: "assemble-card",
			pattern: "func",
			status: "success",
			durationMs: 18,
			inputJson: lazyStepBlob("assemble-card", "row-ac-1", "input"),
		}),
		makeStep({
			id: "assemble-card",
			pattern: "func",
			status: "success",
			durationMs: 11,
			inputJson: lazyStepBlob("assemble-card", "row-ac-2", "input"),
		}),
	];

	const view = resolveStepsView(steps);
	assert.equal(view.allRows.length, steps.length);
	const activeIds = view.activeRows.map((r) => r.step.id);

	// Every active step ID is unique — zero duplicate rows and zero ghost shards from Pass 1!
	assert.equal(new Set(activeIds).size, activeIds.length);
	assert.ok(!activeIds.includes("prepare-shards[shard-0003-ghost]"));
	assert.deepEqual(activeIds, [
		"zone.prepare",
		"critic-loop-initial",
		"critic-loop[1].critic",
		"critic-loop[4].writer",
		"critic-loop[5].critic",
		"critic-loop-finalize",
		"enrich",
		"zone.images",
		"classify-batch[img-batch-001]",
		"classify-batch[img-batch-002]",
		"classify-batch[img-batch-003]",
		"service.extract-batched",
		"extract[page-batch-0001]",
		"extract[page-batch-0002]",
		"service.prepare",
		"prepare-shards[shard-0001]",
		"prepare-shards[shard-0002]",
		"prepare-shards[shard-0004-new]",
		"prepare-shards[shard-0005-new]",
		"assemble-card",
	]);
	assert.equal(view.supersededRowCount, steps.length - view.activeRows.length);

	// Execution counts and checkpoint provenance are tracked accurately
	const byId = new Map(view.activeRows.map((r) => [r.step.id, r]));
	assert.equal(byId.get("enrich")?.executions.length, 3);
	assert.equal(byId.get("enrich")?.step.status, "success");
	assert.equal(byId.get("zone.images")?.executions.length, 3);
	assert.equal(byId.get("zone.images")?.checkpointSource?.executionNumber, 2);
	assert.equal(
		byId.get("service.extract-batched")?.checkpointSource?.executionNumber,
		1,
	);
	assert.equal(byId.get("service.prepare")?.executions.length, 3);
	assert.equal(byId.get("prepare-shards[shard-0001]")?.executions.length, 3);
	assert.equal(
		byId.get("prepare-shards[shard-0004-new]")?.executions.length,
		1,
	);
	assert.equal(byId.get("assemble-card")?.executions.length, 2);

	// 0. Every nodeId across active nodes, virtual groups, and nested priorTrees is globally unique (zero React key collisions!)
	const seenNodeIds = new Set<string>();
	const assertUniqueNodeIds = (nodes: typeof view.tree) => {
		for (const n of nodes) {
			assert.ok(!seenNodeIds.has(n.nodeId), `duplicate nodeId: ${n.nodeId}`);
			seenNodeIds.add(n.nodeId);
			assertUniqueNodeIds(n.children);
			if (n.kind === "step") assertUniqueNodeIds(n.priorTrees);
			else assertUniqueNodeIds(n.priorGroupTrees);
		}
	};
	assertUniqueNodeIds(view.tree);

	// 1. Default view: ALL active (latest) containers & groups start EXPANDED,
	//    while ALL older superseded runs start COLLAPSED!
	const defaultHtml = renderHtml(
		React.createElement(StepsTable, {
			steps,
			onStep: () => {},
		}),
	);
	assert.equal(
		(defaultHtml.match(/aria-label="Open details"/g) ?? []).length,
		view.activeRows.length,
	);
	assert.ok(defaultHtml.includes('data-step-expand="zone.prepare"'));
	assert.ok(defaultHtml.includes('data-step-expand="enrich"'));
	assert.ok(defaultHtml.includes('data-step-expand="zone.images"'));
	assert.ok(defaultHtml.includes('data-step-expand="service.prepare"'));
	assert.ok(defaultHtml.includes('data-step-group="critic-loop"'));
	assert.ok(defaultHtml.includes('data-step-group="classify-batch"'));
	assert.ok(defaultHtml.includes('data-step-group="prepare-shards"'));
	assert.ok(defaultHtml.includes("critic-loop[1].critic"));
	assert.ok(defaultHtml.includes("critic-loop[4].writer"));
	assert.ok(defaultHtml.includes("critic-loop[5].critic"));
	// Only retry-boundary stages (`enrich` x3, `assemble-card` x2) show inline older-run toggles;
	// inherited children show `exec 3/3` without duplicating inline `priorTrees`
	assert.ok(defaultHtml.includes('data-step-prior-toggle="enrich"'));
	assert.ok(defaultHtml.includes('data-step-prior-toggle="assemble-card"'));
	assert.ok(!defaultHtml.includes('data-step-prior-toggle="service.prepare"'));
	assert.ok(defaultHtml.includes("2 older runs"));
	assert.ok(defaultHtml.includes("1 older run"));
	assert.ok(defaultHtml.includes('data-step-exec-badge="3/3"'));
	assert.ok(defaultHtml.includes('data-step-checkpoint-badge="2"'));
	assert.ok(defaultHtml.includes('data-step-checkpoint-badge="1"'));
	assert.ok(!defaultHtml.includes("Pass 1 halted at zone.images"));
	assert.ok(!defaultHtml.includes("Pass 2 conservation failed"));
	assert.ok(!defaultHtml.includes("prepare-shards[shard-0003-ghost]"));

	// 2. Collapsing active containers (`Collapse all` / chevron click) collapses sub-trees down to top-level stages
	const collapsedActiveHtml = renderHtml(
		React.createElement(StepsTable, {
			steps,
			view,
			treeState: {
				isExpanded: () => false,
				toggleExpand: () => {},
				isPriorExpanded: () => false,
				togglePrior: () => {},
			},
			onStep: () => {},
		}),
	);
	assert.equal(
		(collapsedActiveHtml.match(/aria-label="Open details"/g) ?? []).length,
		3,
		"only top-level stages zone.prepare, enrich, assemble-card remain visible when collapsed",
	);

	// 3. Expanding older runs inline shows `old #1/3` and `old #2/3` with their own children
	//    collapsed by default until expanded; expanding all nodes reveals historical `shard-0003-ghost`
	const priorOpenCollapsedKidsHtml = renderHtml(
		React.createElement(StepsTable, {
			steps,
			view,
			treeState: {
				isExpanded: (id) => view.allExpandableIds.has(id),
				toggleExpand: () => {},
				isPriorExpanded: () => true,
				togglePrior: () => {},
			},
			onStep: () => {},
		}),
	);
	assert.ok(priorOpenCollapsedKidsHtml.includes("old #1/3"));
	assert.ok(priorOpenCollapsedKidsHtml.includes("old #2/3"));
	assert.ok(
		priorOpenCollapsedKidsHtml.includes("Pass 1 halted at zone.images"),
	);
	assert.ok(
		!priorOpenCollapsedKidsHtml.includes("prepare-shards[shard-0003-ghost]"),
		"older run's own shard child list stays collapsed until its chevron is clicked",
	);

	const priorFullyExpandedHtml = renderHtml(
		React.createElement(StepsTable, {
			steps,
			view,
			treeState: {
				isExpanded: () => true,
				toggleExpand: () => {},
				isPriorExpanded: () => true,
				togglePrior: () => {},
			},
			onStep: () => {},
		}),
	);
	assert.ok(
		priorFullyExpandedHtml.includes("prepare-shards[shard-0003-ghost]"),
	);
	assert.ok(priorFullyExpandedHtml.includes('data-step-superseded="true"'));
	assert.ok(priorFullyExpandedHtml.includes("data-step-superseded-badge"));
});

test("standalone virtual-group retries discard trailing ghost items while preserving genuine loop iterations and HITL resumes", () => {
	// 1. Standalone probe with virtual `prepare-shards` retried from 3 shards down to 2 shards,
	//    and virtual `critic-loop` retried from 2 iterations down to 1 iteration
	const standaloneRetrySteps: Step[] = [
		makeStep({ id: "cluster-candidates", status: "success" }),
		makeStep({
			id: "prepare-shards[shard-0001]",
			pattern: "foreach-item",
			parentStepId: "prepare-shards",
		}),
		makeStep({
			id: "prepare-shards[shard-0002]",
			pattern: "foreach-item",
			parentStepId: "prepare-shards",
		}),
		makeStep({
			id: "prepare-shards[shard-0003]",
			pattern: "foreach-item",
			status: "error",
			parentStepId: "prepare-shards",
		}),
		// In-place retry with fewer shards (2 shards)
		makeStep({ id: "cluster-candidates", status: "success" }),
		makeStep({
			id: "prepare-shards[shard-0001]",
			pattern: "foreach-item",
			parentStepId: "prepare-shards",
		}),
		makeStep({
			id: "prepare-shards[shard-0002]",
			pattern: "foreach-item",
			parentStepId: "prepare-shards",
		}),
		// Critic loop pass 1 failed on iter 2
		makeStep({ id: "critic-loop-initial", pattern: "initial-adapt" }),
		makeStep({
			id: "critic-loop[1].critic",
			pattern: "loop-iteration",
			iteration: 1,
			parentStepId: "critic-loop",
		}),
		makeStep({
			id: "critic-loop[2].writer",
			pattern: "loop-iteration",
			iteration: 2,
			status: "error",
			parentStepId: "critic-loop",
		}),
		// Critic loop retried and passed on iter 1
		makeStep({ id: "critic-loop-initial", pattern: "initial-adapt" }),
		makeStep({
			id: "critic-loop[1].critic",
			pattern: "loop-iteration",
			iteration: 1,
			parentStepId: "critic-loop",
		}),
		makeStep({ id: "critic-loop-finalize", pattern: "func" }),
	];

	const standaloneView = resolveStepsView(standaloneRetrySteps);
	assert.deepEqual(
		standaloneView.activeRows.map((r) => r.step.id),
		[
			"cluster-candidates",
			"prepare-shards[shard-0001]",
			"prepare-shards[shard-0002]",
			"critic-loop-initial",
			"critic-loop[1].critic",
			"critic-loop-finalize",
		],
	);

	// 2. Genuine unnumbered `loop-iteration` steps within a single pass are NEVER collapsed
	const unnumberedLoopSteps: Step[] = [
		makeStep({ id: "custom-loop", pattern: "loop-iteration" }),
		makeStep({ id: "custom-loop", pattern: "loop-iteration" }),
		makeStep({ id: "custom-loop", pattern: "loop-iteration" }),
	];
	assert.equal(resolveStepsView(unnumberedLoopSteps).activeRows.length, 3);
	assert.equal(resolveStepsView(unnumberedLoopSteps).supersededRowCount, 0);

	// 3. HITL suspended -> resumed step preserves prior execution's attempts and toolCalls in history
	const hitlSteps: Step[] = [
		makeStep({ id: "site.collect", pattern: "probe", status: "suspended" }),
		makeStep({
			id: "collect[item-1]",
			pattern: "foreach-item",
			status: "suspended",
			parentStepId: "site.collect",
			parentStepRowId: "row-sc-1",
			attempts: [makeAttempt({ id: "att-pre-hitl", n: 1 })],
		}),
		makeStep({ id: "site.collect", pattern: "probe", status: "success" }),
		makeStep({
			id: "collect[item-1]",
			pattern: "foreach-item",
			status: "success",
			parentStepId: "site.collect",
			parentStepRowId: "row-sc-2",
			attempts: [],
		}),
		makeStep({
			id: "assemble-summary",
			pattern: "func",
			status: "success",
			parentStepId: "site.collect",
			parentStepRowId: "row-sc-2",
		}),
	];
	const hitlView = resolveStepsView(hitlSteps);
	assert.deepEqual(
		hitlView.activeRows.map((r) => `${r.step.id}:${r.step.status}`),
		[
			"site.collect:success",
			"collect[item-1]:success",
			"assemble-summary:success",
		],
	);
	const collectRow = hitlView.activeRows.find(
		(r) => r.step.id === "collect[item-1]",
	);
	assert.equal(collectRow?.executions.length, 2);
	assert.equal(collectRow?.executions[0]?.step.status, "suspended");
	assert.equal(collectRow?.executions[0]?.step.attempts[0]?.id, "att-pre-hitl");
});

test("StepsTab renders Show prior retries toggle and StepDetails switches between historical and latest executions", () => {
	const retriedSteps: Step[] = [
		makeStep({
			id: "service.prepare",
			pattern: "probe",
			status: "error",
			durationMs: 55000,
			error: "Historical failure on pass 1",
			attempts: [
				makeAttempt({
					id: "att-pass-1",
					n: 1,
					status: "retried",
					model: "vendor/model-v1",
				}),
			],
		}),
		makeStep({
			id: "service.prepare",
			pattern: "probe",
			status: "success",
			durationMs: 32000,
			attempts: [
				makeAttempt({
					id: "att-pass-2",
					n: 1,
					status: "ok",
					model: "vendor/model-v2",
				}),
			],
		}),
	];

	const tabHtml = renderHtml(
		React.createElement(StepsTab, { steps: retriedSteps }),
	);
	assert.ok(tabHtml.includes("data-steps-retry-bar"));
	assert.ok(tabHtml.includes("Expand older runs (1)"));
	assert.ok(tabHtml.includes("1 older row collapsed"));

	// Single-pass leaf run omits retry toolbar completely
	const cleanTabHtml = renderHtml(
		React.createElement(StepsTab, {
			steps: [makeStep({ id: "only-once" })],
		}),
	);
	assert.ok(!cleanTabHtml.includes("data-steps-retry-bar"));
	assert.ok(!cleanTabHtml.includes("data-steps-toolbar"));

	const view = resolveStepsView(retriedSteps);
	const row = view.activeRows[0];
	assert.ok(row);

	// Latest execution (#2) selected by default in StepDetails
	const latestDetailHtml = renderHtml(
		React.createElement(StepDetails, {
			step: row.step,
			executions: row.executions,
			onSelectAttempt: () => {},
		}),
	);
	assert.ok(latestDetailHtml.includes('data-step-executions="2"'));
	assert.ok(latestDetailHtml.includes("Showing #2 of 2 (latest)"));
	assert.ok(latestDetailHtml.includes("vendor/model-v2"));
	assert.ok(!latestDetailHtml.includes("Historical failure on pass 1"));

	// Switching to superseded execution #1 shows pass 1's failure cause and attempt
	const pass1DetailHtml = renderHtml(
		React.createElement(StepDetails, {
			step: row.step,
			executions: row.executions,
			selectedExecutionNumber: 1,
			onSelectAttempt: () => {},
		}),
	);
	assert.ok(pass1DetailHtml.includes("Showing #1 of 2 (superseded)"));
	assert.ok(pass1DetailHtml.includes("Historical failure on pass 1"));
	assert.ok(pass1DetailHtml.includes("vendor/model-v1"));
	assert.ok(pass1DetailHtml.includes("Viewing superseded execution #1 of 2"));
});

test("resolveStepsView folds 1-item partial batch fragment into later multi-item group pass and honors explicit step.superseded", () => {
	const lazyIo = (id: string, row: string, field = "input") => ({
		__blob: {
			href: `/api/runs/r1/steps/${encodeURIComponent(id)}/io?row=${row}`,
			sizeBytes: 16,
			field,
		},
	});
	const steps: Step[] = [
		{
			id: "stage.prepare",
			pattern: "probe",
			status: "success",
			purpose: "stage.prepare",
			durationMs: 1200,
			costUsd: 0.01,
			attempts: [],
			inputJson: lazyIo("stage.prepare", "row-stage"),
			outputJson: lazyIo("stage.prepare", "row-stage", "output"),
		},
		// Partial 1-item pass before retry / wave replay:
		{
			id: "prepare-shards[shard-0004]",
			pattern: "foreach-item",
			status: "error",
			purpose: "prepare-shards[shard-0004]",
			parentStepRowId: "row-stage",
			parentStepId: "stage.prepare",
			error: "WORKFLOW_CANCELLED",
			durationMs: 448,
			costUsd: 0,
			attempts: [],
			inputJson: lazyIo("prepare-shards[shard-0004]", "row-s4-cancelled"),
			outputJson: null,
		},
		{
			id: "cluster-prepare",
			pattern: "func",
			status: "success",
			purpose: "cluster-prepare",
			parentStepRowId: "row-stage",
			parentStepId: "stage.prepare",
			durationMs: 20,
			costUsd: 0,
			attempts: [],
			inputJson: lazyIo("cluster-prepare", "row-cp"),
			outputJson: lazyIo("cluster-prepare", "row-cp", "output"),
		},
		// Winning 2-shard pass:
		{
			id: "prepare-shards[shard-0001]",
			pattern: "foreach-item",
			status: "success",
			purpose: "prepare-shards[shard-0001]",
			parentStepRowId: "row-stage",
			parentStepId: "stage.prepare",
			durationMs: 500,
			costUsd: 0.005,
			attempts: [],
			inputJson: lazyIo("prepare-shards[shard-0001]", "row-s1-ok"),
			outputJson: lazyIo("prepare-shards[shard-0001]", "row-s1-ok", "output"),
		},
		{
			id: "prepare-shards[shard-0004]",
			pattern: "foreach-item",
			status: "success",
			purpose: "prepare-shards[shard-0004]",
			parentStepRowId: "row-stage",
			parentStepId: "stage.prepare",
			durationMs: 600,
			costUsd: 0.005,
			attempts: [],
			inputJson: lazyIo("prepare-shards[shard-0004]", "row-s4-ok"),
			outputJson: lazyIo("prepare-shards[shard-0004]", "row-s4-ok", "output"),
		},
		// Stale downstream stage marked superseded in DB after upstream `--stage` retry:
		{
			id: "stage.downstream",
			pattern: "probe",
			status: "error",
			superseded: true,
			error: "old downstream crash",
			purpose: "stage.downstream",
			durationMs: 100,
			costUsd: 0,
			attempts: [],
			inputJson: lazyIo("stage.downstream", "row-old-down"),
			outputJson: null,
		},
	];

	const view = resolveStepsView(steps);
	assert.deepEqual(
		view.activeRows.map((r) => `${r.step.id}:${r.step.status}`),
		[
			"stage.prepare:success",
			"cluster-prepare:success",
			"prepare-shards[shard-0001]:success",
			"prepare-shards[shard-0004]:success",
		],
	);
	assert.equal(view.supersededRowCount, 2);
	const stageNode = view.tree[0];
	assert.equal(stageNode?.kind, "step");
	assert.equal(stageNode?.rollup.hasActiveIssue, false);
});
