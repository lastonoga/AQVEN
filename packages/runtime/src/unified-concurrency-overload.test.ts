import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { embeddingMatcher, normalizedMatcher } from "@aqven/matching";
import {
	defineAgent,
	defineInference,
	defineWorkflow,
	successfulOutputs,
} from "@aqven/patterns";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import { defineProbe } from "./builder";
import { defineAqvenConfig, queueOptionsOf } from "./config";
import { LlmQueue, resolveRouteLimit } from "./llm-queue";
import { definePipeline, runPipeline } from "./pipeline";
import { createProbeRuntime } from "./runtime";

const USAGE = {
	inputTokens: {
		total: 12,
		noCache: 12,
		cacheRead: undefined,
		cacheWrite: undefined,
	},
	outputTokens: { total: 6, text: 6, reasoning: undefined },
};

function makeTempDir(prefix: string): string {
	return mkdtempSync(path.join(tmpdir(), prefix));
}

test("strategy cascading overrides: defaultLimit -> provider -> model inherits ratePerMinute, maxQuotaWaitMs, and strategy cleanly", () => {
	const options = {
		defaultLimit: {
			strategy: "auto" as const,
			initialCapacity: 4,
			maxCapacity: 16,
			maxQuotaWaitMs: 90_000,
			increaseEvery: 6,
		},
		providers: {
			"prov-auto": {
				ratePerMinute: 240,
				initialCapacity: 3,
				maxCapacity: 10,
				models: {
					"narrow-auto": { initialCapacity: 2, maxCapacity: 4 },
					"pinned-fixed": { capacity: 2 },
					"burst-max": { strategy: "max" as const, maxCapacity: 12 },
				},
			},
			"prov-inherit": {
				ratePerMinute: 60,
			},
		},
	};

	const narrow = resolveRouteLimit(options, "prov-auto|narrow-auto");
	assert.equal(narrow.strategy, "auto");
	assert.equal(narrow.initialCapacity, 2);
	assert.equal(narrow.maxCapacity, 4);
	assert.equal(narrow.ratePerMinute, 240);
	assert.equal(narrow.maxQuotaWaitMs, 90_000);
	assert.equal(narrow.increaseEvery, 6);

	const pinned = resolveRouteLimit(options, "prov-auto|pinned-fixed");
	assert.equal(pinned.strategy, "fixed");
	assert.equal(pinned.capacity, 2);
	assert.equal(pinned.maxCapacity, 2);
	assert.equal(pinned.ratePerMinute, 240);
	assert.equal(pinned.maxQuotaWaitMs, 90_000);

	const burst = resolveRouteLimit(options, "prov-auto|burst-max");
	assert.equal(burst.strategy, "max");
	assert.equal(burst.capacity, 12);
	assert.equal(burst.maxCapacity, 12);
	assert.equal(burst.ratePerMinute, 240);

	const inherited = resolveRouteLimit(options, "prov-inherit|any-model");
	assert.equal(inherited.strategy, "auto");
	assert.equal(inherited.initialCapacity, 4);
	assert.equal(inherited.maxCapacity, 16);
	assert.equal(inherited.ratePerMinute, 60);
	assert.equal(inherited.maxQuotaWaitMs, 90_000);
});

test("overload burst immunity: simultaneous 429s from one in-flight wave back off auto AIMD once (not N times) and drain 60 overloaded tasks across auto and max", async () => {
	const autoQueue = new LlmQueue({
		defaultLimit: {
			strategy: "auto",
			initialCapacity: 8,
			maxCapacity: 10,
			increaseEvery: 3,
		},
	});

	const wave = await Promise.all(
		Array.from({ length: 8 }, () => autoQueue.acquire("prov|auto-m")),
	);
	assert.equal(autoQueue.stats()[0]?.capacity, 8);

	// All 8 already-in-flight requests hit the exact same 429 burst within a few ms
	for (let i = 0; i < 8; i += 1) {
		autoQueue.reportRateLimit("prov|auto-m", { retryAfterMs: 30 });
	}
	for (const rel of wave) rel();

	assert.equal(
		autoQueue.stats()[0]?.capacity,
		5,
		"simultaneous 429 responses from the same flight must only back off AIMD once per cooldown epoch",
	);
	await sleep(35);

	const maxQueue = new LlmQueue({
		defaultLimit: {
			strategy: "max",
			maxCapacity: 6,
		},
	});
	let inFlight = 0;
	let peakInFlight = 0;
	let windowTokens = 10;
	let completed = 0;

	const runMaxTask = async (id: number): Promise<number> => {
		let priority = 0;
		for (;;) {
			const release = await maxQueue.acquire("prov|max-m", { priority });
			inFlight += 1;
			peakInFlight = Math.max(peakInFlight, inFlight);
			try {
				await sleep(4);
				if (windowTokens <= 0) {
					maxQueue.reportRateLimit("prov|max-m", { retryAfterMs: 20 });
					setTimeout(() => {
						windowTokens = Math.max(windowTokens, 12);
					}, 18).unref?.();
					priority = 1;
					continue;
				}
				windowTokens -= 1;
				if (windowTokens === 0) {
					maxQueue.reportHeaders("prov|max-m", {
						"x-ratelimit-remaining-requests": "0",
						"x-ratelimit-reset-requests": "18ms",
					});
					setTimeout(() => {
						windowTokens = Math.max(windowTokens, 12);
					}, 16).unref?.();
				}
				maxQueue.reportOutcome("prov|max-m");
				completed += 1;
				return id;
			} finally {
				inFlight -= 1;
				release();
			}
		}
	};

	const results = await Promise.all(
		Array.from({ length: 60 }, (_, idx) => runMaxTask(idx)),
	);
	assert.equal(completed, 60);
	assert.equal(results.length, 60);
	assert.ok(
		peakInFlight <= 6,
		`expected peakInFlight <= 6, got ${peakInFlight}`,
	);
	assert.equal(
		maxQueue.stats()[0]?.capacity,
		6,
		"max strategy must retain full maxCapacity=6 across all 429 quota pauses",
	);
});

test("runtime 429 + 5xx independence & maxQuotaWaitMs cutoff: standard policy survives 5x 429 + 2x 503, and aborts cleanly when maxQuotaWaitMs is exceeded", async () => {
	const dir = makeTempDir("aqven-overload-retry-");
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;
		let attemptCount = 0;
		const mixedFaultModel = new MockLanguageModelV3({
			provider: "prov-std",
			modelId: "mixed-model",
			doGenerate: async () => {
				attemptCount += 1;
				// First 5 attempts hit 429 (> standard maxRetries=3!)
				if (attemptCount <= 5) {
					throw {
						name: "APICallError",
						message: "429 Too Many Requests",
						statusCode: 429,
						responseHeaders: { "retry-after": "0.005" },
						isRetryable: true,
					};
				}
				// Next 2 attempts hit transient 503 (<= standard maxRetries=3, proving 429 did not consume 5xx budget!)
				if (attemptCount <= 7) {
					throw {
						name: "APICallError",
						message: "503 Service Unavailable",
						statusCode: 503,
						isRetryable: true,
					};
				}
				return {
					content: [
						{ type: "text" as const, text: JSON.stringify({ ok: true }) },
					],
					finishReason: { unified: "stop" as const, raw: "stop" },
					usage: USAGE,
					warnings: [],
				};
			},
		});

		const agent = defineAgent({
			name: "mixed-agent",
			instructions: "test",
			model: mixedFaultModel as never,
			retryPolicy: "standard",
		});
		const inf = defineInference({
			agent,
			prompt: (x: { q: string }) => `ask:${x.q}`,
			output: z.object({ ok: z.boolean() }).strict(),
		});
		const probe = defineProbe({
			id: "probe.mixed",
			version: 1,
			workflow: defineWorkflow({
				id: "wf.mixed",
				input: z.object({ q: z.string() }),
				result: z.object({ ok: z.boolean() }),
				inferences: { inf },
				build: (deps, { chain }) =>
					chain.andAgent({
						id: "call",
						inference: deps.inf,
						input: ({ data }) => data,
					}),
			}),
		});

		const cfg = defineAqvenConfig({
			providers: {
				"prov-std": {
					strategy: "auto",
					initialCapacity: 2,
					maxCapacity: 4,
					maxQuotaWaitMs: 15_000,
				},
			},
		});

		const runtime = await createProbeRuntime({
			dbUrl,
			llmQueue: queueOptionsOf(cfg),
		});

		const summary = await runtime.runProbe(probe, {
			datasetRef: "inline",
			input: { q: "hello" },
			kind: "smoke",
		});
		assert.equal(summary.status, "done", summary.error);
		assert.equal(attemptCount, 8);

		// Verify maxQuotaWaitMs cutoff stops an infinite 429 blackhole cleanly
		const blackholeModel = new MockLanguageModelV3({
			provider: "prov-capped",
			modelId: "dead-quota",
			doGenerate: async () => {
				throw {
					name: "APICallError",
					message: "429 Daily quota exhausted",
					statusCode: 429,
					responseHeaders: { "retry-after": "0.03" },
					isRetryable: true,
				};
			},
		});
		const cappedInf = defineInference({
			agent: defineAgent({
				name: "capped-agent",
				instructions: "test",
				model: blackholeModel as never,
				retryPolicy: "standard",
			}),
			prompt: (x: { q: string }) => x.q,
			output: z.object({ ok: z.boolean() }).strict(),
		});
		const cappedProbe = defineProbe({
			id: "probe.capped",
			version: 1,
			workflow: defineWorkflow({
				id: "wf.capped",
				input: z.object({ q: z.string() }),
				result: z.object({ ok: z.boolean() }),
				inferences: { cappedInf },
				build: (deps, { chain }) =>
					chain.andAgent({
						id: "call",
						inference: deps.cappedInf,
						input: ({ data }) => data,
					}),
			}),
		});

		const cappedCfg = defineAqvenConfig({
			providers: {
				"prov-capped": {
					strategy: "max",
					maxCapacity: 2,
					maxQuotaWaitMs: 45,
				},
			},
		});
		const cappedRuntime = await createProbeRuntime({
			dbUrl,
			llmQueue: queueOptionsOf(cappedCfg),
		});
		const failedSummary = await cappedRuntime.runProbe(cappedProbe, {
			datasetRef: "inline",
			input: { q: "quota-dead" },
			kind: "smoke",
		});
		assert.equal(failedSummary.status, "error");
		assert.match(String(failedSummary.error ?? ""), /429|quota/i);

		await runtime.close();
		await cappedRuntime.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("full-stack 10 parallel runs + multi-stage pipeline across ALL workflow components (andAgent, andForEach, andDivergent, andMerge+embedder, andCriticLoop) under shared LlmQueue & 429 overload", async () => {
	const dir = makeTempDir("aqven-fullstack-10runs-");
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;

		const routeInFlight = {
			fixedTriage: 0,
			maxExtract: 0,
			autoWriter: 0,
			embedder: 0,
		};
		const routePeak = {
			fixedTriage: 0,
			maxExtract: 0,
			autoWriter: 0,
			embedder: 0,
		};
		const callCounts = {
			fixedTriage: 0,
			maxExtract: 0,
			autoWriter: 0,
			embedder: 0,
			rateLimitsTriggered: 0,
		};

		let activeMappedPayloads = 0;
		let peakMappedPayloads = 0;

		const triageModel = new MockLanguageModelV3({
			provider: "prov-fixed",
			modelId: "triage-v1",
			doGenerate: async () => {
				callCounts.fixedTriage += 1;
				routeInFlight.fixedTriage += 1;
				routePeak.fixedTriage = Math.max(
					routePeak.fixedTriage,
					routeInFlight.fixedTriage,
				);
				try {
					await sleep(6);
					if (callCounts.fixedTriage % 7 === 0) {
						callCounts.rateLimitsTriggered += 1;
						throw {
							name: "APICallError",
							message: "429 fixed route limit",
							statusCode: 429,
							responseHeaders: { "retry-after": "0.012" },
							isRetryable: true,
						};
					}
					return {
						content: [
							{
								type: "text" as const,
								text: JSON.stringify({ tag: "verified" }),
							},
						],
						finishReason: { unified: "stop" as const, raw: "stop" },
						usage: USAGE,
						warnings: [],
					};
				} finally {
					routeInFlight.fixedTriage -= 1;
				}
			},
		});

		const extractModel = new MockLanguageModelV3({
			provider: "prov-max",
			modelId: "extract-v1",
			doGenerate: async () => {
				callCounts.maxExtract += 1;
				routeInFlight.maxExtract += 1;
				routePeak.maxExtract = Math.max(
					routePeak.maxExtract,
					routeInFlight.maxExtract,
				);
				try {
					await sleep(8);
					if (callCounts.maxExtract % 9 === 0) {
						callCounts.rateLimitsTriggered += 1;
						throw {
							name: "APICallError",
							message: "429 max window full",
							statusCode: 429,
							responseHeaders: { "retry-after": "0.015" },
							isRetryable: true,
						};
					}
					const headers =
						callCounts.maxExtract % 13 === 0
							? {
									"x-ratelimit-remaining-requests": "0",
									"x-ratelimit-reset-requests": "12ms",
								}
							: undefined;
					return {
						content: [
							{
								type: "text" as const,
								text: JSON.stringify({ label: "Alpha Pool" }),
							},
						],
						finishReason: { unified: "stop" as const, raw: "stop" },
						usage: USAGE,
						warnings: [],
						...(headers ? { response: { headers } } : {}),
					};
				} finally {
					routeInFlight.maxExtract -= 1;
				}
			},
		});

		const writerCriticModel = new MockLanguageModelV3({
			provider: "prov-auto",
			modelId: "reasoner-v1",
			doGenerate: async (opts) => {
				callCounts.autoWriter += 1;
				routeInFlight.autoWriter += 1;
				routePeak.autoWriter = Math.max(
					routePeak.autoWriter,
					routeInFlight.autoWriter,
				);
				try {
					await sleep(6);
					if (callCounts.autoWriter % 11 === 0) {
						callCounts.rateLimitsTriggered += 1;
						throw {
							name: "APICallError",
							message: "429 auto route throttle",
							statusCode: 429,
							responseHeaders: { "retry-after": "0.012" },
							isRetryable: true,
						};
					}
					const promptJson = JSON.stringify(opts.prompt);
					const isCritic = promptJson.includes("CRITIC_CHECK:");
					if (isCritic) {
						const approved = promptJson.includes("REVISED_DRAFT");
						return {
							content: [
								{
									type: "text" as const,
									text: JSON.stringify({
										approved,
										feedback: approved ? "clean" : "needs polish",
									}),
								},
							],
							finishReason: { unified: "stop" as const, raw: "stop" },
							usage: USAGE,
							warnings: [],
						};
					}
					const isRevision = promptJson.includes("needs polish");
					return {
						content: [
							{
								type: "text" as const,
								text: JSON.stringify({
									summary: isRevision ? "REVISED_DRAFT" : "INITIAL_DRAFT",
								}),
							},
						],
						finishReason: { unified: "stop" as const, raw: "stop" },
						usage: USAGE,
						warnings: [],
					};
				} finally {
					routeInFlight.autoWriter -= 1;
				}
			},
		});

		const rawEmbedder = async (texts: string[]): Promise<number[][]> => {
			callCounts.embedder += 1;
			routeInFlight.embedder += 1;
			routePeak.embedder = Math.max(routePeak.embedder, routeInFlight.embedder);
			try {
				await sleep(6);
				if (callCounts.embedder % 5 === 0) {
					callCounts.rateLimitsTriggered += 1;
					throw Object.assign(new Error("429 embedder quota window"), {
						statusCode: 429,
						responseHeaders: { "retry-after-ms": "12" },
					});
				}
				return texts.map((t) => {
					const norm = t.toLowerCase().includes("alpha") ? 1 : 0;
					return [norm, 1 - norm, 0.5];
				});
			} finally {
				routeInFlight.embedder -= 1;
			}
		};

		const projectConfig = defineAqvenConfig({
			defaultLimit: {
				strategy: "auto",
				initialCapacity: 2,
				maxCapacity: 4,
				increaseEvery: 2,
			},
			providers: {
				"prov-fixed": {
					strategy: "fixed",
					capacity: 2,
				},
				"prov-max": {
					strategy: "max",
					maxCapacity: 4,
				},
				"prov-auto": {
					strategy: "auto",
					initialCapacity: 2,
					maxCapacity: 4,
					increaseEvery: 2,
				},
				embedder: {
					strategy: "fixed",
					capacity: 2,
				},
			},
			resources: {
				embedder: rawEmbedder,
			},
		});

		const triageInf = defineInference({
			agent: defineAgent({
				name: "triage-agent",
				instructions: "test",
				model: triageModel as never,
			}),
			prompt: (i: { runIdx: number }) => `triage:${i.runIdx}`,
			output: z.object({ tag: z.string() }).strict(),
		});

		const extractInf = defineInference({
			agent: defineAgent({
				name: "extract-agent",
				instructions: "test",
				model: extractModel as never,
			}),
			prompt: (i: { chunk: string }) => `extract:${i.chunk}`,
			output: z.object({ label: z.string() }).strict(),
		});

		const perspectiveInf = defineInference({
			agent: defineAgent({
				name: "perspective-agent",
				instructions: "test",
				model: writerCriticModel as never,
			}),
			prompt: (i: { items: string[]; angle: string }) =>
				`angle:${i.angle}:${i.items.join(",")}`,
			output: z.object({ summary: z.string() }).strict(),
		});

		const writerInf = defineInference({
			agent: defineAgent({
				name: "writer-agent",
				instructions: "test",
				model: writerCriticModel as never,
			}),
			prompt: (i: { mergedCount: number; feedback?: string }) =>
				`write:${i.mergedCount}:${i.feedback ?? "first"}`,
			output: z.object({ summary: z.string() }).strict(),
		});

		const criticInf = defineInference({
			agent: defineAgent({
				name: "critic-agent",
				instructions: "test",
				model: writerCriticModel as never,
			}),
			prompt: (i: { draft: string }) => `CRITIC_CHECK:${i.draft}`,
			output: z
				.object({ approved: z.boolean(), feedback: z.string() })
				.strict(),
		});

		const allPatternsInputSchema = z.object({
			runIdx: z.number(),
			chunks: z.array(z.string()),
		});
		const allPatternsResultSchema = z
			.object({
				runIdx: z.number(),
				tag: z.string(),
				extractedCount: z.number(),
				divergentBranches: z.number(),
				mergedCount: z.number(),
				finalSummary: z.string(),
			})
			.strict();

		const allPatternsWorkflow = defineWorkflow({
			id: "wf.all-patterns",
			input: allPatternsInputSchema,
			result: allPatternsResultSchema,
			inferences: {
				triageInf,
				extractInf,
				perspectiveInf,
				writerInf,
				criticInf,
			},
			build: (deps, { chain }) =>
				chain
					.andAgent({
						id: "triage",
						inference: deps.triageInf,
						input: ({ data }) => ({ runIdx: data.runIdx }),
					})
					.andForEach({
						id: "extract-batches",
						items: ({ initialInput }) => initialInput.chunks,
						itemKey: (chunk, idx) => `${idx}-${chunk}`,
						containment: "collect",
						map: async (_ctx, chunk) => {
							activeMappedPayloads += 1;
							peakMappedPayloads = Math.max(
								peakMappedPayloads,
								activeMappedPayloads,
							);
							return { chunk };
						},
						step: {
							id: "extract-one",
							execute: async ({ data }) => {
								try {
									return await deps.extractInf.run(data);
								} finally {
									activeMappedPayloads -= 1;
								}
							},
						},
					})
					.andThen({
						id: "collect-extracted",
						execute: ({ data }) =>
							successfulOutputs(data).map((item) => item.label),
					})
					.andDivergent({
						id: "perspectives",
						writers: (w) => [
							w({
								id: "view-a",
								inference: deps.perspectiveInf,
								input: ({ data }) => ({ items: [...data], angle: "a" }),
							}),
							w({
								id: "view-b",
								inference: deps.perspectiveInf,
								input: ({ data }) => ({ items: [...data], angle: "b" }),
							}),
						],
					})
					.andThen({
						id: "candidates-for-merge",
						execute: ({ data, steps }) => [
							...steps["collect-extracted"],
							...data.variants.map((v) => v.output.summary),
						],
					})
					.andMerge({
						id: "merge-entities",
						fields: {
							sem: { matcher: embeddingMatcher({ threshold: 0.85 }) },
							norm: { matcher: normalizedMatcher() },
						},
						output: (res) => ({
							merged: [
								...res.matched.map((g) => g.items[0] as string),
								...res.unmatched.map((u) => u.item),
							],
						}),
					})
					.andCriticLoop({
						id: "polish-loop",
						maxIterations: 3,
						writer: {
							inference: deps.writerInf,
							input: ({ data, history }) => {
								let feedback: string | undefined;
								for (let i = history.length - 1; i >= 0; i -= 1) {
									const entry = history[i];
									if (entry?.stage === "critic") {
										feedback = entry.output.feedback;
										break;
									}
								}
								return {
									mergedCount: data.merged.length,
									feedback,
								};
							},
						},
						critic: {
							inference: deps.criticInf,
							input: ({ state }) => ({ draft: state.writerOutput.summary }),
							isComplete: ({ output }) => output.approved,
						},
					})
					.andThen({
						id: "assemble",
						execute: ({ data, initialInput, steps }) => ({
							runIdx: initialInput.runIdx,
							tag: steps.triage.tag,
							extractedCount: steps["collect-extracted"].length,
							divergentBranches: steps.perspectives.variants.length,
							mergedCount: steps["merge-entities"].merged.length,
							finalSummary: data.state.writerOutput.summary,
						}),
					}),
		});

		const allPatternsProbe = defineProbe({
			id: "probe.all-patterns",
			version: 1,
			workflow: allPatternsWorkflow,
		});

		const runtime = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
			llmQueue: queueOptionsOf(projectConfig),
			resources: projectConfig.resources,
		});

		// Launch 10 PARALLEL RUNS simultaneously against the SINGLE shared PlatformRuntime & LlmQueue!
		const tenRuns = await Promise.all(
			Array.from({ length: 10 }, (_, runIdx) =>
				runtime.runProbe(allPatternsProbe, {
					datasetRef: `dataset-${runIdx}`,
					input: {
						runIdx,
						chunks: ["c1", "c2", "c3", "c4"],
					},
					kind: "smoke",
				}),
			),
		);

		for (let i = 0; i < 10; i += 1) {
			const run = tenRuns[i];
			assert.ok(run);
			assert.equal(run.status, "done", `run ${i} failed: ${run.error ?? ""}`);
			const res = run.result as {
				runIdx: number;
				tag: string;
				extractedCount: number;
				divergentBranches: number;
				mergedCount: number;
				finalSummary: string;
			};
			assert.equal(res.runIdx, i);
			assert.equal(res.tag, "verified");
			assert.equal(res.extractedCount, 4);
			assert.equal(res.divergentBranches, 2);
			assert.ok(res.mergedCount >= 1);
			assert.equal(res.finalSummary, "REVISED_DRAFT");
		}

		// Verify EVERY route strictly honored its global concurrency ceiling across ALL 10 parallel runs combined!
		assert.ok(
			routePeak.fixedTriage <= 2,
			`fixed route exceeded capacity 2: peak=${routePeak.fixedTriage}`,
		);
		assert.ok(
			routePeak.maxExtract <= 4,
			`max route exceeded maxCapacity 4: peak=${routePeak.maxExtract}`,
		);
		assert.ok(
			routePeak.autoWriter <= 4,
			`auto route exceeded maxCapacity 4: peak=${routePeak.autoWriter}`,
		);
		assert.ok(
			routePeak.embedder <= 2,
			`embedder route exceeded capacity 2: peak=${routePeak.embedder}`,
		);
		assert.ok(
			callCounts.rateLimitsTriggered >= 8,
			`expected multiple 429 overload triggers across routes, got ${callCounts.rateLimitsTriggered}`,
		);
		assert.equal(activeMappedPayloads, 0);

		// Also run a 2-stage definePipeline across 6 items concurrently on the SAME shared runtime!
		const stage2Probe = defineProbe({
			id: "probe.stage2-verify",
			version: 1,
			workflow: defineWorkflow({
				id: "wf.stage2-verify",
				input: z.object({ summary: z.string(), runIdx: z.number() }),
				result: z.object({ card: z.string() }).strict(),
				inferences: { triageInf },
				build: (deps, { chain }) =>
					chain
						.andAgent({
							id: "verify-card",
							inference: deps.triageInf,
							input: ({ data }) => ({ runIdx: data.runIdx }),
						})
						.andThen({
							id: "pack-card",
							execute: ({ data, initialInput }) => ({
								card: `${initialInput.summary}:${data.tag}`,
							}),
						}),
			}),
		});

		const multiStagePipeline = definePipeline({
			id: "pipeline.overload-e2e",
			version: 1,
			input: allPatternsInputSchema,
			prepareItems: async () =>
				Array.from({ length: 6 }, (_, idx) => ({
					key: `obj-${idx}`,
					label: `Object ${idx}`,
					input: {
						runIdx: idx,
						chunks: ["p1", "p2", "p3"],
					},
				})),
			build: ({ chain }) =>
				chain.andProbe(allPatternsProbe).andProbe(stage2Probe, {
					adapt: ({ data }) => ({
						summary: data.finalSummary,
						runIdx: data.runIdx,
					}),
				}),
		});

		const campaign = await runPipeline(runtime, multiStagePipeline, {
			datasetRef: "pipeline-overload.json",
			kind: "full",
			force: true,
		});

		assert.equal(campaign.status, "done");
		assert.equal(campaign.counts.done, 6);
		assert.equal(campaign.counts.error, 0);
		assert.ok(routePeak.fixedTriage <= 2);
		assert.ok(routePeak.maxExtract <= 4);
		assert.ok(routePeak.autoWriter <= 4);
		assert.ok(routePeak.embedder <= 2);

		await runtime.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
