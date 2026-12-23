import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type { Agent, PrepareStep } from "@voltagent/core";
import type { ModelMessage } from "ai";
import { z } from "zod";
import { allowedField, withCompleteness } from "../allowed";
import { promptedEnum } from "../describe";
import * as legacyInference from "../inference";
import { AQVEN_AGENT_META_KEY, getAqvenAgentMeta } from "./agent";
import { buildValidateValidator } from "./contract";
import * as modularInference from "./index";
import {
	guardBinaryMediaInInput,
	markBinaryJsonSafe,
	resolveLocalMediaPartsInMessages,
} from "./media-loader";
import { validatePromptTemplateSyntax } from "./prompt";
import {
	REPAIR_ISSUES_CHAR_BUDGET,
	REPAIR_RAW_OUTPUT_CAP,
	buildRepairFeedback,
	completenessHintOf,
	discriminatorFieldOf,
	referenceHintOf,
} from "./repair-hints";

type AssertAssignable<_A extends _B, _B> = true;
type _TypeParityCheck = [
	AssertAssignable<
		modularInference.PlatformAgentConfig,
		legacyInference.PlatformAgentConfig
	>,
	AssertAssignable<
		legacyInference.PlatformAgentConfig,
		modularInference.PlatformAgentConfig
	>,
	AssertAssignable<
		modularInference.InferenceSpec<{ id: string }, { ok: boolean }>,
		legacyInference.InferenceSpec<{ id: string }, { ok: boolean }>
	>,
	AssertAssignable<
		modularInference.InferenceDefinition<{ id: string }, { ok: boolean }>,
		legacyInference.InferenceDefinition<{ id: string }, { ok: boolean }>
	>,
	AssertAssignable<
		modularInference.PromptDefinition<{ id: string }, "Hello {{id}}">,
		legacyInference.PromptBundle<{ id: string }, "Hello {{id}}">
	>,
	AssertAssignable<
		modularInference.ValidateVerdict,
		legacyInference.ValidateResult
	>,
];
const _typeParityVerified: _TypeParityCheck = [
	true,
	true,
	true,
	true,
	true,
	true,
];
void _typeParityVerified;

test("inference/index barrel exports 100% of values exported by ../inference", () => {
	assert.deepEqual(
		Object.keys(modularInference).sort(),
		Object.keys(legacyInference).sort(),
	);
	assert.equal(
		modularInference.AQVEN_AGENT_META_KEY,
		legacyInference.AQVEN_AGENT_META_KEY,
	);
});

test("deduplicateTools normalizes AI SDK v6 ProviderTool items omitting .name and deduplicates by (kind, name)", () => {
	const openRouterSearch = {
		type: "provider",
		id: "openrouter.web_search",
		args: { maxResults: 3 },
	} as unknown as modularInference.ToolLike;
	const openRouterSearchOverride = {
		type: "provider",
		id: "anthropic:web_search",
		args: { maxResults: 5 },
	} as unknown as modularInference.ToolLike;
	const localLookup = {
		name: "lookup_item",
		description: "Lookup item",
	} as unknown as modularInference.ToolLike;
	const toolkitWithSameName = {
		name: "lookup_item",
		tools: [localLookup],
	} as unknown as modularInference.ToolLike;

	const deduped = modularInference.deduplicateTools([
		openRouterSearch,
		localLookup,
		toolkitWithSameName,
		openRouterSearchOverride,
	]);

	assert.equal(deduped.length, 3);
	const first = deduped[0] as unknown as {
		id: string;
		name: string;
		args: { maxResults: number };
	};
	assert.equal(first.name, "web_search");
	assert.equal(first.id, "anthropic:web_search");
	assert.equal(first.args.maxResults, 5);

	const mockAgent = {
		[AQVEN_AGENT_META_KEY]: {
			hasToolsOrSubAgents: true,
			hasCustomStopWhen: false,
			configuredMaxSteps: 4,
		},
	};
	assert.equal(getAqvenAgentMeta(mockAgent)?.configuredMaxSteps, 4);
	assert.equal(getAqvenAgentMeta(null), undefined);
});

test("validatePromptTemplateSyntax detects malformed triple braces and unbalanced placeholders while accepting valid JSON snippets", () => {
	assert.deepEqual(
		validatePromptTemplateSyntax(
			'Classify {{item.id}} with JSON example {"status": "ok"}',
		),
		{ valid: true, issues: [] },
	);
	const tripleResult = validatePromptTemplateSyntax("Bad {{{item}}}");
	assert.equal(tripleResult.valid, false);
	assert.equal(tripleResult.issues.length > 0, true);

	const unclosedResult = validatePromptTemplateSyntax("Bad {{item");
	assert.equal(unclosedResult.valid, false);
});

test("resolveLocalMediaPartsInMessages lazily resolves local media paths and file:// URLs into Uint8Array", async () => {
	const tempDir = mkdtempSync(path.join(tmpdir(), "aqven-media-test-"));
	try {
		const imgPath = path.join(tempDir, "sample.png");
		const pdfPath = path.join(tempDir, "report.pdf");
		const imgBytes = new Uint8Array([137, 80, 78, 71]);
		const pdfBytes = new Uint8Array([37, 80, 68, 70]);
		writeFileSync(imgPath, imgBytes);
		writeFileSync(pdfPath, pdfBytes);

		const remoteMessages: ModelMessage[] = [
			{
				role: "user",
				content: [
					{ type: "text", text: "Inspect remote image" },
					{ type: "image", image: "https://example.com/photo.jpg" },
				],
			},
		];
		const untouched = await resolveLocalMediaPartsInMessages(remoteMessages);
		assert.equal(untouched, remoteMessages);

		const localMessages: ModelMessage[] = [
			{
				role: "user",
				content: [
					{ type: "text", text: "Inspect local assets" },
					{ type: "image", image: imgPath },
					{
						type: "image",
						image: pathToFileURL(imgPath),
					},
					{
						type: "file",
						data: pathToFileURL(pdfPath).href,
						mediaType: "application/pdf",
					},
				],
			},
		];
		const resolved = (await resolveLocalMediaPartsInMessages(
			localMessages,
		)) as ModelMessage[];
		assert.notEqual(resolved, localMessages);
		const parts = resolved[0]?.content as Array<Record<string, unknown>>;
		assert.ok(parts[1]?.image instanceof Uint8Array);
		assert.deepEqual(
			Array.from(parts[1].image as Uint8Array),
			[137, 80, 78, 71],
		);
		assert.ok(parts[2]?.image instanceof Uint8Array);
		assert.deepEqual(
			Array.from(parts[2].image as Uint8Array),
			[137, 80, 78, 71],
		);
		assert.ok(parts[3]?.data instanceof Uint8Array);
		assert.deepEqual(Array.from(parts[3].data as Uint8Array), [37, 80, 68, 70]);

		// Regression guard for SIGABRT V8 heap OOM when VoltAgent AgentTraceContext
		// calls safeStringify (JSON.stringify with replacer) on ModelMessage[] holding multi-MB Uint8Arrays:
		assert.equal(
			Object.keys(parts[1].image as Uint8Array).includes("toJSON"),
			false,
		);
		const largeBytes = markBinaryJsonSafe(new Uint8Array(4 * 1024 * 1024));
		const largeBuf = Buffer.alloc(2 * 1024 * 1024, 0xff);
		const directMsgs: ModelMessage[] = [
			{
				role: "user",
				content: [
					{ type: "text", text: "Batch of high-res photos" },
					{ type: "image", image: largeBytes },
					{ type: "image", image: largeBuf },
				],
			},
		];
		guardBinaryMediaInInput(directMsgs);

		const t0 = performance.now();
		const plainJson = JSON.stringify(directMsgs);
		const replacerJson = JSON.stringify(directMsgs, (_k, v) => {
			if (
				v &&
				typeof v === "object" &&
				typeof (v as { toJSON?: unknown }).toJSON === "function"
			) {
				return (v as { toJSON: () => unknown }).toJSON();
			}
			return v;
		});
		const elapsedMs = performance.now() - t0;

		assert.ok(
			plainJson.length < 512,
			`expected O(1) descriptor JSON, got ${plainJson.length} chars`,
		);
		assert.equal(plainJson, replacerJson);
		assert.ok(plainJson.includes('"byteLength":4194304'));
		assert.ok(plainJson.includes('"byteLength":2097152'));
		assert.ok(
			elapsedMs < 200,
			`expected O(1) stringify (<200ms), took ${elapsedMs.toFixed(1)}ms`,
		);
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test("defineInference strips activeTools ([]) on final step and on forceFinalSchemaTurn after multi-step tool prose", async () => {
	const recordedCalls: Array<{
		input: unknown;
		options: Record<string, unknown>;
	}> = [];
	const prepareStepResults: Array<unknown> = [];

	const agent = {
		[AQVEN_AGENT_META_KEY]: {
			hasToolsOrSubAgents: true,
			hasCustomStopWhen: false,
			configuredMaxSteps: 3,
		},
		generateText: async (input: unknown, options: Record<string, unknown>) => {
			recordedCalls.push({ input, options });
			if (recordedCalls.length === 1) {
				const prep = options.prepareStep as PrepareStep | undefined;
				assert.equal(typeof prep, "function");
				if (prep) {
					const step1Res = await prep({
						stepNumber: 1,
						messages: [
							{ role: "user", content: "Search item" },
							{ role: "assistant", content: "Tool output gathered" },
						],
					} as never);
					prepareStepResults.push(step1Res);
					const step2Res = await prep({
						stepNumber: 2,
						messages: [
							{ role: "user", content: "Search item" },
							{ role: "assistant", content: "Finalizing" },
						],
					} as never);
					prepareStepResults.push(step2Res);
				}
				throw Object.assign(
					new SyntaxError(
						"Unexpected token 'H', \"Here is...\" is not valid JSON",
					),
					{ text: "Here is the summary in prose." },
				);
			}
			return {
				output: { summary: "verified" },
				usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
			};
		},
	} as unknown as Agent;

	const inf = modularInference.defineInference({
		agent,
		maxSteps: 3,
		tools: [
			{
				type: "provider",
				id: "openrouter.web_search",
			} as unknown as modularInference.ToolLike,
		],
		callOptions: {
			prepareStep: (({ stepNumber }: { stepNumber: number }) =>
				stepNumber === 1
					? { toolChoice: "none" as const }
					: undefined) as never,
		},
		prompt: () => "Find verification status",
		output: z.object({ summary: z.string() }).strict(),
	});

	const out = await inf.run({});
	assert.deepEqual(out, { summary: "verified" });
	assert.equal(recordedCalls.length, 2);

	// Step 1 user prepareStep returned `{ toolChoice: "none" }` -> guardedPrepareStep adds `activeTools: []`
	assert.deepEqual(prepareStepResults[0], {
		toolChoice: "none",
		activeTools: [],
	});
	// Step 2 hit `effectiveMaxSteps - 1` -> guardedPrepareStep forces `toolChoice: "none", activeTools: []`
	assert.deepEqual(prepareStepResults[1], {
		toolChoice: "none",
		activeTools: [],
	});

	// Second call is `forceFinalSchemaTurn`: `maxSteps: 1, activeTools: [], toolChoice: "none"` and no `tools`
	assert.equal(recordedCalls[1]?.options.maxSteps, 1);
	assert.deepEqual(recordedCalls[1]?.options.activeTools, []);
	assert.equal(recordedCalls[1]?.options.toolChoice, "none");
	assert.equal("tools" in (recordedCalls[1]?.options ?? {}), false);
});

test("language-agnostic structural repair hints synthesize completeness, reference, and bounded feedback", () => {
	const actionEnum = promptedEnum("decisionAction", [
		{ value: "retain", description: "Keep entry" },
		{ value: "fold", description: "Fold into another retained entry" },
		{ value: "discard", description: "Discard entry" },
	]);
	const entrySchema = z
		.object({
			entryKey: allowedField("entryKey"),
			decision: actionEnum.schema,
			targetKey: z.string().optional(),
			title: z.string().optional(),
		})
		.strict();
	const outputSpec = withCompleteness(
		z.object({ entries: z.array(entrySchema) }).strict(),
		{
			universe: "entryKey",
			refs: (o) => o.entries.map((e) => e.entryKey),
		},
	);

	const rawEntries = [
		{ entryKey: "n1", decision: "retain", title: "Primary node" },
		{ entryKey: "n2", decision: "discard" },
		{ entryKey: "n3", decision: "fold", targetKey: "n2" },
	];

	const itemJsonSchema = z.toJSONSchema(entrySchema) as Record<string, unknown>;
	const disc = discriminatorFieldOf(
		rawEntries,
		new Set(["targetKey", "entryKey"]),
		itemJsonSchema,
	);
	assert.equal(disc?.field, "decision");

	const refHint = referenceHintOf(
		{
			code: "custom",
			path: "entries.2.targetKey",
			message: "targetKey n2 points to discarded entry",
		},
		{ entries: rawEntries },
		() => ({ ...itemJsonSchema, __rawTemplateSchema: outputSpec }),
	);
	assert.ok(refHint?.includes("Valid targets (decision=retain): n1."));
	assert.ok(refHint?.includes("decision=discard"));

	const compHint = completenessHintOf(
		{ entries: rawEntries },
		{
			rawOutputSpec: outputSpec,
			rawAllowedSets: { entryKey: ["n1", "n2", "n3", "n4"] },
		},
	);
	assert.ok(compHint?.includes("Missing IDs: n4."));

	const manyIssues = Array.from({ length: 900 }, (_, i) => ({
		code: "custom",
		path: `entries.${i}.title`,
		message: `Synthetic validation failure message with padding ${"x".repeat(60)}`,
	}));
	const hugeRaw = "z".repeat(REPAIR_RAW_OUTPUT_CAP + 500);
	const feedback = buildRepairFeedback({
		errorClass: "schema_validation",
		issues: manyIssues,
		rawOutput: hugeRaw,
	});
	assert.ok(
		feedback.includes("more issues omitted due to prompt character budget"),
	);
	assert.ok(feedback.includes(`(truncated to ${REPAIR_RAW_OUTPUT_CAP} chars)`));
	assert.ok(
		feedback.length < REPAIR_ISSUES_CHAR_BUDGET + REPAIR_RAW_OUTPUT_CAP + 2048,
	);
});

test("buildValidateValidator preserves string[], ValidateIssue[], and { ok, issues: string[] } messages without 'undefined'", () => {
	const baseSchema = z.object({ items: z.array(z.string()) }).strict();
	const ctx = {
		input: {},
		valuesOf: () => [],
		allowed: {},
	};

	const stringArraySchema = baseSchema.check(
		buildValidateValidator(() => ["first problem", "second problem"])(ctx),
	);
	const res1 = stringArraySchema.safeParse({ items: ["a"] });
	assert.equal(res1.success, false);
	if (!res1.success) {
		assert.deepEqual(
			res1.error.issues.map((i) => i.message),
			["first problem", "second problem"],
		);
	}

	const mixedRecordSchema = baseSchema.check(
		buildValidateValidator(() => ({
			ok: false,
			issues: [
				"plain string issue",
				{ path: ["items", 0], message: "path issue" },
			],
		}))(ctx),
	);
	const res2 = mixedRecordSchema.safeParse({ items: ["a"] });
	assert.equal(res2.success, false);
	if (!res2.success) {
		assert.deepEqual(
			res2.error.issues.map((i) => ({ path: i.path, message: i.message })),
			[
				{ path: [], message: "plain string issue" },
				{ path: ["items", 0], message: "path issue" },
			],
		);
	}
});
