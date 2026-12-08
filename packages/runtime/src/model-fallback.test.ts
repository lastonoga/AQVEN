import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createPlatformDb } from "@aqven/db";
import {
	defineAgent,
	defineInference,
	definePrompt,
	defineWorkflow,
} from "@aqven/patterns";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import { defineProbe } from "./builder";
import { check } from "./checks";
import { resolveRouteLimit } from "./llm-queue";
import {
	extractRequestedModelId,
	summarizeModelDisplayLabel,
	synthesizeDisplayProviderOptions,
} from "./model-spec";
import {
	createProbeRuntime,
	extractProviderFromOptions,
	extractSubProviderPin,
	resolveProviderRouteKey,
	serializeModelSpec,
} from "./runtime";

function tempDir(prefix = "fallback-test-"): string {
	return mkdtempSync(path.join(tmpdir(), prefix));
}

const USAGE = {
	inputTokens: {
		total: 20,
		noCache: 20,
		cacheRead: undefined,
		cacheWrite: undefined,
	},
	outputTokens: { total: 10, text: 10, reasoning: undefined },
};

test("LanguageModelV3 settings inspection, route-key extraction, vendor prefix matching, and secret-free contract serialization work across AI SDK providers", () => {
	const openrouter = createOpenRouter({ apiKey: "sk-secret-must-never-leak" });
	const pinnedModel = openrouter.chat("deepseek/deepseek-v4.1-flash-1017", {
		reasoning: { effort: "none" },
		provider: {
			only: ["deepinfra/fp8"],
			allow_fallbacks: false,
			require_parameters: true,
		},
	});

	assert.equal(
		extractSubProviderPin(pinnedModel.settings),
		"deepinfra/fp8",
		"must extract sub-provider pin directly from LanguageModelV3.settings",
	);
	assert.equal(
		resolveProviderRouteKey({
			modelSettings: pinnedModel.settings,
			rawModelProvider: pinnedModel.provider,
			modelLabel: pinnedModel.modelId,
		}),
		"deepinfra/fp8",
	);
	assert.equal(
		extractRequestedModelId(pinnedModel),
		"deepseek/deepseek-v4.1-flash-1017",
	);
	assert.equal(
		summarizeModelDisplayLabel(pinnedModel),
		"deepseek/deepseek-v4.1-flash-1017",
	);

	// Secret-free deterministic projection for probe_hash & definitions
	const serialized = serializeModelSpec(pinnedModel);
	assert.deepEqual(serialized, {
		provider: "openrouter",
		modelId: "deepseek/deepseek-v4.1-flash-1017",
		settings: {
			reasoning: { effort: "none" },
			provider: {
				only: ["deepinfra/fp8"],
				allow_fallbacks: false,
				require_parameters: true,
			},
		},
	});
	assert.equal(
		JSON.stringify(serialized).includes("sk-secret-must-never-leak"),
		false,
	);
	assert.deepEqual(synthesizeDisplayProviderOptions(pinnedModel, undefined), {
		openrouter: {
			reasoning: { effort: "none" },
			provider: {
				only: ["deepinfra/fp8"],
				allow_fallbacks: false,
				require_parameters: true,
			},
		},
	});

	// Direct AI SDK provider vendor-prefix matching in LlmQueue (e.g. "anthropic.messages" -> providers.anthropic)
	const anthropicLimit = resolveRouteLimit(
		{
			defaultLimit: { capacity: 1 },
			providers: {
				anthropic: { capacity: 5, ratePerMinute: 120 },
				google: { capacity: 7 },
			},
		},
		"anthropic.messages|claude-3-5-haiku",
	);
	assert.equal(anthropicLimit.capacity, 5);
	assert.equal(anthropicLimit.ratePerMinute, 120);

	const googleLimit = resolveRouteLimit(
		{
			defaultLimit: { capacity: 1 },
			providers: {
				google: { capacity: 7 },
			},
		},
		"google.generative-ai|gemini-2.5-flash",
	);
	assert.equal(googleLimit.capacity, 7);

	// Generic providerOptions fallback shapes
	assert.equal(
		extractProviderFromOptions({
			together: { provider: { order: ["together-bf16", "together-fp8"] } },
		}),
		"together-bf16",
	);
	assert.equal(
		resolveProviderRouteKey({
			rawModelProvider: "mock",
			modelLabel: "xai/grok-3-mini",
		}),
		"xai",
	);
});

test("heterogeneous AI SDK LanguageModelV3 fallback chain (Google -> Anthropic -> DeepInfra) skips retries on content_blocked, isolates per-model options, and passes check.attempts", async () => {
	const callLog: Array<{
		provider: string;
		modelId: string;
		providerOptions: unknown;
	}> = [];

	const dir = tempDir();
	const dbUrl = `file:${path.join(dir, "test.db")}`;

	const googlePrimary = new MockLanguageModelV3({
		provider: "google.generative-ai",
		modelId: "gemini-2.5-flash",
		doGenerate: async (opts) => {
			callLog.push({
				provider: "google.generative-ai",
				modelId: "gemini-2.5-flash",
				providerOptions: opts.providerOptions,
			});
			throw new Error(
				"[Google AI] Gemini blocked the request: PROHIBITED_CONTENT",
			);
		},
	});

	const anthropicSecondary = new MockLanguageModelV3({
		provider: "anthropic.messages",
		modelId: "claude-3-5-haiku",
		doGenerate: async (opts) => {
			callLog.push({
				provider: "anthropic.messages",
				modelId: "claude-3-5-haiku",
				providerOptions: opts.providerOptions,
			});
			throw new Error(
				"Anthropic blocked the request: Output blocked by content filtering policy",
			);
		},
	});

	const deepinfraTertiary = new MockLanguageModelV3({
		provider: "deepinfra.chat",
		modelId: "qwen3-vl-30b-a3b",
		doGenerate: async (opts) => {
			callLog.push({
				provider: "deepinfra.chat",
				modelId: "qwen3-vl-30b-a3b",
				providerOptions: opts.providerOptions,
			});
			return {
				content: [
					{
						type: "text" as const,
						text: JSON.stringify({ label: "hydrotherapy-room" }),
					},
				],
				finishReason: { unified: "stop" as const, raw: "stop" },
				response: { modelId: "qwen3-vl-30b-a3b" },
				providerMetadata: {
					deepinfra: { provider: "deepinfra-bf16-us" },
				},
				usage: USAGE,
				warnings: [],
			};
		},
	});

	const runtime = await createProbeRuntime({
		dbUrl,
		llmQueue: {
			providers: {
				google: { capacity: 4 },
				anthropic: { capacity: 4 },
				deepinfra: { capacity: 4 },
			},
		},
	});

	try {
		const vlmAgent = defineAgent({
			name: "heterogeneous-vlm-fallback",
			instructions: "Classify media item.",
			model: [
				{
					id: "primary-google",
					model: googlePrimary as never,
					maxRetries: 3,
					providerOptions: {
						google: {
							safetySettings: [
								{
									category: "HARM_CATEGORY_SEXUALLY_EXPLICIT",
									threshold: "BLOCK_ONLY_HIGH",
								},
							],
						},
					},
				},
				{
					id: "secondary-anthropic",
					model: anthropicSecondary as never,
					maxRetries: 3,
					providerOptions: {
						anthropic: {
							sendReasoning: true,
						},
					},
				},
				{
					id: "tertiary-deepinfra",
					model: deepinfraTertiary as never,
					maxRetries: 2,
				},
			],
		});

		const classifyOne = defineInference({
			agent: vlmAgent,
			prompt: definePrompt<{ item: string }>({
				template: "Classify {{item}}",
				vars: { item: (x) => x.item },
			}),
			input: z.object({ item: z.string() }),
			output: z.object({ label: z.string() }).strict(),
		});

		const workflow = defineWorkflow({
			id: "test.heterogeneous-fallback",
			name: "Test Heterogeneous Multi-Provider Fallback",
			input: z.object({ item: z.string() }),
			result: z.object({ label: z.string() }).strict(),
			inferences: { classifyOne },
			build: (deps, { chain }) =>
				chain.andAgent({
					id: "classify",
					inference: deps.classifyOne,
				}),
		});

		const probe = defineProbe({
			version: 1,
			description:
				"Heterogeneous multi-provider fallback chain on content_blocked",
			workflow,
			prepareInput: async () => ({ item: "sample-20.jpg" }),
			evaluate: {
				checks: [check.attempts({ maxFailed: 0, maxRunaway: 0 })],
				metrics: [],
			},
		});

		const summary = await runtime.runProbe(
			{ ...probe, id: "test.heterogeneous-fallback" },
			{
				kind: "smoke",
				datasetRef: "inline-test",
			},
		);

		assert.equal(summary.status, "done", summary.error);
		assert.deepEqual(summary.result, { label: "hydrotherapy-room" });

		// Both content_blocked providers ran ONCE (0 wasted retries despite maxRetries=3)
		// with completely isolated provider namespaces.
		assert.deepEqual(callLog, [
			{
				provider: "google.generative-ai",
				modelId: "gemini-2.5-flash",
				providerOptions: {
					google: {
						safetySettings: [
							{
								category: "HARM_CATEGORY_SEXUALLY_EXPLICIT",
								threshold: "BLOCK_ONLY_HIGH",
							},
						],
					},
				},
			},
			{
				provider: "anthropic.messages",
				modelId: "claude-3-5-haiku",
				providerOptions: {
					anthropic: {
						sendReasoning: true,
					},
				},
			},
			{
				provider: "deepinfra.chat",
				modelId: "qwen3-vl-30b-a3b",
				providerOptions: undefined,
			},
		]);

		const db = await createPlatformDb(dbUrl);
		try {
			const runRow = await db.execute({
				sql: "SELECT model_requested FROM runs WHERE run_id = ?",
				args: [summary.runId],
			});
			assert.equal(runRow.rows[0]?.model_requested, "gemini-2.5-flash");

			const checksRes = await db.execute({
				sql: "SELECT name, status FROM checks WHERE run_id = ?",
				args: [summary.runId],
			});
			assert.equal(checksRes.rows[0]?.name, "attempts");
			assert.equal(checksRes.rows[0]?.status, "passed");

			const attemptsRes = await db.execute({
				sql: "SELECT status, provider_observed FROM attempts WHERE run_id = ? ORDER BY attempt_seq",
				args: [summary.runId],
			});
			assert.deepEqual(
				attemptsRes.rows.map((r) => r.status),
				["retried", "retried", "ok"],
			);
			assert.equal(attemptsRes.rows[2]?.provider_observed, "deepinfra-bf16-us");

			const fallbackEvents = await db.execute({
				sql: "SELECT type, payload_json FROM run_events WHERE run_id = ? AND type = 'llm_fallback' ORDER BY event_id",
				args: [summary.runId],
			});
			assert.equal(fallbackEvents.rows.length, 2);
		} finally {
			db.close();
		}
	} finally {
		await runtime.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("$0 selftest modelFactory intercepts live AI SDK LanguageModelV3 instances without touching the network or requiring API keys", async () => {
	const dir = tempDir("selftest-live-model-");
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;
		// Real live OpenRouter LanguageModelV3 instance with a failing fetch that would explode if ever called!
		const liveOpenRouter = createOpenRouter({
			fetch: async () => {
				throw new Error("LIVE NETWORK MUST NEVER BE CALLED IN SELFTEST");
			},
		});

		const agent = defineAgent({
			name: "live-instance-agent",
			instructions: "Test offline mock interception.",
			model: [
				{
					id: "primary",
					model: liveOpenRouter.chat("google/gemini-2.5-flash-lite", {
						provider: { only: ["google-ai-studio"], allow_fallbacks: false },
					}),
				},
			],
		});

		const inf = defineInference({
			agent,
			prompt: (x: { q: string }) => x.q,
			input: z.object({ q: z.string() }),
			output: z.object({ interceptedModelId: z.string() }).strict(),
		});

		const probe = defineProbe({
			id: "test.live-instance-selftest",
			version: 1,
			workflow: defineWorkflow({
				id: "wf.live-instance-selftest",
				input: z.object({ q: z.string() }),
				result: z.object({ interceptedModelId: z.string() }).strict(),
				inferences: { inf },
				build: (deps, { chain }) =>
					chain.andAgent({
						id: "call",
						inference: deps.inf,
					}),
			}),
			prepareInput: async () => ({ q: "hello" }),
		});

		const runtime = await createProbeRuntime({
			dbUrl,
			modelFactory: (modelId) =>
				new MockLanguageModelV3({
					provider: "mock",
					modelId,
					doGenerate: async () => ({
						content: [
							{
								type: "text" as const,
								text: JSON.stringify({ interceptedModelId: modelId }),
							},
						],
						finishReason: { unified: "stop" as const, raw: "stop" },
						response: { modelId },
						usage: USAGE,
						warnings: [],
					}),
				}),
		});

		try {
			const summary = await runtime.runProbe(probe, {
				kind: "smoke",
				datasetRef: "inline-selftest",
			});
			assert.equal(summary.status, "done", summary.error);
			assert.deepEqual(summary.result, {
				interceptedModelId: "google/gemini-2.5-flash-lite",
			});
		} finally {
			await runtime.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
