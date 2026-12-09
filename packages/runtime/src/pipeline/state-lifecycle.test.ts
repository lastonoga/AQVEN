import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { defineAgent, defineInference, defineWorkflow } from "@aqven/patterns";
import { z } from "zod";
import { createApiApp } from "../api/routes";
import { createMockBatchTransport } from "../batch/transports/mock-transport";
import { defineProbe } from "../builder";
import { check } from "../checks";
import { createProbeRuntime } from "../runtime";
import {
	definePipeline,
	retryPipelineRun,
	runPipeline,
	syncPipelineBatches,
} from "./index";

function createControllableModel(options: {
	modelId: string;
	provider?: string;
	onGenerate: (
		callIndex: number,
		promptJson: string,
	) => Promise<{
		text: string;
		finishReason?: "stop" | "length";
		costUsd?: number;
	}>;
}) {
	let calls = 0;
	return {
		getCalls: () => calls,
		model: {
			specificationVersion: "v3" as const,
			provider: options.provider ?? "mock",
			modelId: options.modelId,
			supportedUrls: { "*/*": [/^https?:\/\//i] },
			async doGenerate(call: { prompt: unknown[] }) {
				calls += 1;
				const idx = calls;
				const out = await options.onGenerate(idx, JSON.stringify(call.prompt));
				const fr = out.finishReason ?? "stop";
				return {
					content: [{ type: "text" as const, text: out.text }],
					finishReason: { unified: fr, raw: fr },
					usage: {
						inputTokens: {
							total: 40,
							noCache: 40,
							cacheRead: undefined,
							cacheWrite: undefined,
						},
						outputTokens: { total: 20, text: 20, reasoning: undefined },
						raw: { cost: out.costUsd ?? 0.002 },
					},
					warnings: [],
					response: {
						id: `${options.modelId}-${idx}`,
						timestamp: new Date("2026-12-08T12:00:00.000Z"),
						modelId: options.modelId,
					},
				};
			},
			async doStream(): Promise<never> {
				throw new Error("test model does not stream");
			},
		},
	};
}

test("1. Slow foreach sibling (400ms > 250ms) during minBatchSize sync-bypass produces zero WORKFLOW_CANCELLED or duplicate wave steps", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-state-lifecycle-wave-"));
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;
		const shardModel = createControllableModel({
			modelId: "shard-model",
			provider: "mock-prov",
			onGenerate: async (_idx, promptJson) => {
				const m = /SHARD=(shard-\d+)/.exec(promptJson);
				return {
					text: JSON.stringify({ shardId: m?.[1] ?? "unknown", ok: true }),
				};
			},
		});

		const mockBatch = createMockBatchTransport({
			id: "mock",
			pollsBeforeComplete: 1,
		});

		const shardInference = defineInference({
			agent: defineAgent({
				name: "shard-worker",
				instructions: "Process shard.",
				model: shardModel.model as never,
			}),
			input: z.object({ shardId: z.string() }),
			output: z.object({ shardId: z.string(), ok: z.boolean() }).strict(),
			prompt: {
				template: "Process SHARD={{shardId}}",
				vars: { shardId: (x) => x.shardId },
			},
		});

		const stageProbe = defineProbe({
			id: "catalog.prepare",
			version: 1,
			workflow: defineWorkflow({
				id: "catalog.prepare.wf",
				input: z.object({ docId: z.string() }),
				result: z.object({ count: z.number() }).strict(),
				inferences: { shardInference },
				build: (deps, { chain }) =>
					chain
						.andThen({
							id: "cluster-prepare",
							execute: () => ({
								shards: [
									"shard-0001",
									"shard-0002",
									"shard-0003",
									"shard-0004",
								],
							}),
						})
						.andForEach({
							id: "prepare-shards",
							concurrency: 4,
							items: ({ data }) => data.shards,
							itemKey: (s) => s,
							step: {
								id: "run-shard",
								execute: async ({ data }) => {
									// Deliberately delay shard-0004 by 400ms so siblings 1..3 throw
									// BatchPendingSignal while shard-0004 is still in-flight!
									if (data === "shard-0004") {
										await new Promise((r) => setTimeout(r, 400));
									}
									return deps.shardInference.run({ shardId: data });
								},
							},
						})
						.andThen({
							id: "finalize-shards",
							execute: ({ data }) => ({ count: data.length }),
						}),
			}),
		});

		const pipeline = definePipeline({
			id: "catalog.pipeline",
			version: 1,
			input: z.object({ docId: z.string() }),
			prepareItems: async () => [{ key: "item-1", input: { docId: "item-1" } }],
			build: ({ chain }) =>
				chain.andProbe(stageProbe, { id: "catalog.prepare" }),
		});

		const rt = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
			config: {
				batch: {
					transports: { mock: mockBatch },
					defaultTransport: "mock",
					// 4 shards < minBatchSize 25 -> Wave 1 collects & bypasses to sync Pass 2!
					minBatchSize: 25,
				},
			},
		});

		try {
			const res = await runPipeline(rt, pipeline, {
				datasetRef: "mem",
				kind: "smoke",
				batch: true,
			});
			assert.equal(res.status, "done");
			assert.equal(mockBatch.counters.submitBatch, 0);
			assert.equal(shardModel.getCalls(), 4);

			const runId = res.items[0]?.runId ?? "";
			const stepRows = (
				await rt.client.execute({
					sql: "SELECT step_id, status, error, superseded_by_pass_id FROM steps WHERE run_id = ? ORDER BY started_at",
					args: [runId],
				})
			).rows;

			// Zero WORKFLOW_CANCELLED or error rows anywhere in SQLite!
			const errorSteps = stepRows.filter((r) => String(r.status) !== "success");
			assert.deepEqual(errorSteps, []);

			// Zero duplicate wave rows: cluster-prepare (1) + 4 shards + finalize-shards (1) + outer stage (1) = 7 rows
			const activeStepIds = stepRows
				.filter((r) => r.superseded_by_pass_id == null)
				.map((r) => String(r.step_id))
				.sort();
			assert.deepEqual(activeStepIds, [
				"catalog.prepare",
				"cluster-prepare",
				"finalize-shards",
				"prepare-shards[shard-0001]",
				"prepare-shards[shard-0002]",
				"prepare-shards[shard-0003]",
				"prepare-shards[shard-0004]",
			]);
		} finally {
			await rt.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("2. Detached multi-wave batch campaign re-binds attempts to winning wave steps, leaves 1 tree per stage, and isolates .andAll branch steps", async () => {
	const dir = mkdtempSync(
		path.join(tmpdir(), "aqven-state-lifecycle-detached-"),
	);
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;
		const syncModel = createControllableModel({
			modelId: "sync-only-model",
			provider: "mock-sync",
			onGenerate: async (_idx, promptJson) => ({
				text: JSON.stringify({
					verdict: promptJson.includes("revised") ? "approved" : "revise",
				}),
				costUsd: 0.005,
			}),
		});
		const batchFallbackModel = createControllableModel({
			modelId: "batch-model",
			provider: "mock-batch",
			onGenerate: async () => ({
				text: JSON.stringify({ draft: "fallback" }),
			}),
		});

		const mockBatch = createMockBatchTransport({
			id: "mock",
			pollsBeforeComplete: 1,
			generateResponse: (item) => {
				const raw = JSON.stringify(item.body.messages);
				if (raw.includes("REVISE")) {
					return {
						json: { draft: "revised-draft" },
						costUsd: 0.003,
					};
				}
				if (raw.includes("BRANCH_B")) {
					return {
						json: { tag: "b-ok" },
						costUsd: 0.001,
					};
				}
				return {
					json: { draft: "initial-draft" },
					costUsd: 0.002,
				};
			},
		});

		const writerAgent = defineAgent({
			name: "wave-writer",
			instructions: "Write JSON.",
			model: batchFallbackModel.model as never,
		});
		const criticAgent = defineAgent({
			name: "wave-critic",
			instructions: "Critique JSON.",
			model: syncModel.model as never,
		});

		const stage1 = defineProbe({
			id: "stage.draft",
			version: 1,
			workflow: defineWorkflow({
				id: "stage.draft.wf",
				input: z.object({ key: z.string() }),
				result: z.object({ draft: z.string() }).strict(),
				inferences: {
					seed: defineInference({
						agent: writerAgent,
						input: z.object({ key: z.string() }),
						output: z.object({ draft: z.string() }).strict(),
						prompt: {
							template: "SEED {{key}}",
							vars: { key: (x) => x.key },
						},
					}),
					revise: defineInference({
						agent: writerAgent,
						input: z.object({ key: z.string() }),
						output: z.object({ draft: z.string() }).strict(),
						prompt: {
							template: "REVISE {{key}}",
							vars: { key: (x) => x.key },
						},
					}),
					critique: defineInference({
						agent: criticAgent,
						input: z.object({ draft: z.string() }),
						output: z
							.object({ verdict: z.enum(["approved", "revise"]) })
							.strict(),
						prompt: {
							template: "CRITIQUE {{draft}}",
							vars: { draft: (x) => x.draft },
						},
					}),
				},
				build: (deps, { chain }) =>
					chain
						.andAgent({
							id: "seed-draft",
							inference: deps.seed,
							input: ({ data }) => ({ key: data.key }),
						})
						.andThen({
							id: "carry-key",
							execute: ({ data, initialInput }) => ({
								key: initialInput.key,
								seed: data,
							}),
						})
						.andCriticLoop({
							id: "review-loop",
							maxIterations: 2,
							initialPrompt: ({ data }) => `Doc ${data.key}`,
							initialOutput: ({ data }) => data.seed,
							writer: {
								inference: deps.revise,
								input: ({ data }) => ({ key: data.key }),
							},
							critic: {
								inference: deps.critique,
								input: ({ state }) => ({ draft: state.writerOutput.draft }),
								isComplete: ({ output }) => output.verdict === "approved",
							},
							finalize: ({ state }) => ({ draft: state.writerOutput.draft }),
						})
						.andThen({
							id: "unwrap",
							execute: ({ data }) => ({ draft: data.state.draft }),
						}),
			}),
		});

		const branchA = defineProbe({
			id: "branch.a",
			version: 1,
			workflow: defineWorkflow({
				id: "branch.a.wf",
				input: z.object({ draft: z.string() }),
				result: z.object({ len: z.number() }).strict(),
				inferences: {},
				build: (_deps, { chain }) =>
					chain.andThen({
						id: "measure",
						execute: ({ data }) => ({ len: data.draft.length }),
					}),
			}),
		});

		const branchB = defineProbe({
			id: "branch.b",
			version: 1,
			workflow: defineWorkflow({
				id: "branch.b.wf",
				input: z.object({ draft: z.string() }),
				result: z.object({ tag: z.string() }).strict(),
				inferences: {
					tagInf: defineInference({
						agent: writerAgent,
						input: z.object({ draft: z.string() }),
						output: z.object({ tag: z.string() }).strict(),
						prompt: {
							template: "BRANCH_B {{draft}}",
							vars: { draft: (x) => x.draft },
						},
					}),
				},
				build: (deps, { chain }) =>
					chain.andAgent({ id: "tag-step", inference: deps.tagInf }),
			}),
		});

		const pipeline = definePipeline({
			id: "multiwave.clean",
			version: 1,
			input: z.object({ key: z.string() }),
			prepareItems: async () => [
				{ key: "k1", input: { key: "k1" } },
				{ key: "k2", input: { key: "k2" } },
			],
			build: ({ chain }) =>
				chain.andProbe(stage1, { id: "stage.draft" }).andAll({
					id: "parallel.enrich",
					branches: {
						a: (sub) => sub.andProbe(branchA, { id: "branch.a" }),
						b: (sub) => sub.andProbe(branchB, { id: "branch.b" }),
					},
				}),
		});

		const batchConfig = {
			transports: { mock: mockBatch },
			defaultTransport: "mock",
			minBatchSize: 2,
			routes: {
				"sync-only-model": { enabled: false },
				"mock-sync|sync-only-model": { enabled: false },
			},
		};

		const rt1 = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
			config: { batch: batchConfig },
		});
		let pipelineRunId = "";
		try {
			const launched = await runPipeline(rt1, pipeline, {
				datasetRef: "mem",
				kind: "smoke",
				batch: "detach",
			});
			pipelineRunId = launched.pipelineRunId;
			assert.equal(launched.status, "waiting_batch");
		} finally {
			await rt1.close();
		}

		for (let tick = 0; tick < 6; tick++) {
			const rtSync = await createProbeRuntime({
				dbUrl,
				blobsDir: path.join(dir, "blobs"),
				config: { batch: batchConfig },
			});
			try {
				const out = await syncPipelineBatches(
					rtSync,
					{ [pipeline.id]: pipeline },
					{ pipelineRunId, resumeWaitingPipelines: true },
				);
				if (out.resumedPipelines[0]?.status === "done") break;
			} finally {
				await rtSync.close();
			}
		}

		const rtCheck = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
			config: { batch: batchConfig },
		});
		try {
			const k1RunId = String(
				(
					await rtCheck.client.execute({
						sql: "SELECT run_id, status FROM runs WHERE pipeline_run_id = ? AND item_key = 'k1'",
						args: [pipelineRunId],
					})
				).rows[0]?.run_id,
			);

			const app = createApiApp({
				client: rtCheck.client,
				probes: new Map(),
				pipelines: new Map(),
				probesDir: dir,
				workspaceRoot: dir,
			} as never);
			const apiRes = await app.request(`/api/runs/${k1RunId}`);
			assert.equal(apiRes.status, 200);
			const detail = (await apiRes.json()) as {
				status: string;
				steps: Array<{
					id: string;
					status: string;
					parentStepId?: string;
					costUsd: number;
					attempts: unknown[];
				}>;
			};
			assert.equal(detail.status, "done");

			// Zero suspended or error ghost steps in `/api/runs/:id`!
			const nonSuccess = detail.steps.filter((s) => s.status !== "success");
			assert.deepEqual(nonSuccess, []);

			// Exactly ONE `stage.draft`, ONE `branch.a`, and ONE `branch.b` (no .andAll double-journaling, no multi-wave duplicates!)
			assert.equal(
				detail.steps.filter((s) => s.id === "stage.draft").length,
				1,
			);
			assert.equal(detail.steps.filter((s) => s.id === "branch.a").length, 1);
			assert.equal(detail.steps.filter((s) => s.id === "branch.b").length, 1);
			assert.equal(
				detail.steps.find((s) => s.id === "branch.a")?.parentStepId,
				"parallel.enrich",
			);

			// Every LLM step on the winning wave has its real attempt & cost re-bound (not 0 attempts / $0)!
			const seedStep = detail.steps.find((s) => s.id === "seed-draft");
			assert.equal(seedStep?.attempts.length, 1);
			assert.ok((seedStep?.costUsd ?? 0) > 0);

			const iter1Critic = detail.steps.find(
				(s) => s.id === "review-loop[1].critic",
			);
			assert.equal(iter1Critic?.attempts.length, 1);
			assert.ok((iter1Critic?.costUsd ?? 0) > 0);
		} finally {
			await rtCheck.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("3. Evicted stage retry supersedes prior runaway/failed attempts so check.attempts({ maxRunaway: 0 }) passes cleanly", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-state-lifecycle-retry-"));
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;
		let failWithRunaway = true;

		const flakyModel = createControllableModel({
			modelId: "flaky-stage-model",
			provider: "mock-flaky",
			onGenerate: async () => {
				if (failWithRunaway) {
					return {
						text: '{"partial": "cut off mid-str',
						finishReason: "length",
						costUsd: 0.01,
					};
				}
				return {
					text: JSON.stringify({ answer: "clean-output" }),
					finishReason: "stop",
					costUsd: 0.004,
				};
			},
		});

		const stageProbe = defineProbe({
			id: "stage.extract",
			version: 1,
			workflow: defineWorkflow({
				id: "stage.extract.wf",
				input: z.object({ id: z.string() }),
				result: z.object({ answer: z.string() }).strict(),
				inferences: {
					ask: defineInference({
						agent: defineAgent({
							name: "extractor",
							instructions: "Extract JSON.",
							model: flakyModel.model as never,
						}),
						input: z.object({ id: z.string() }),
						output: z.object({ answer: z.string() }).strict(),
						prompt: {
							template: "Extract {{id}}",
							vars: { id: (x) => x.id },
						},
					}),
				},
				build: (deps, { chain }) =>
					chain.andAgent({ id: "extract-step", inference: deps.ask }),
			}),
		});

		const pipeline = definePipeline({
			id: "retry.clean.checks",
			version: 1,
			input: z.object({ id: z.string() }),
			prepareItems: async () => [{ key: "doc-1", input: { id: "doc-1" } }],
			evaluate: {
				checks: [check.attempts({ maxFailed: 0, maxRunaway: 0 })],
			},
			build: ({ chain }) => chain.andProbe(stageProbe, { id: "stage.extract" }),
		});

		const rt = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
		});
		try {
			// Pass 1: fails due to truncated runaway output (`finish_reason = 'length'`)
			const first = await runPipeline(rt, pipeline, {
				datasetRef: "mem",
				kind: "smoke",
			});
			assert.equal(first.status, "error");
			const runId = first.items[0]?.runId ?? "";

			// Pass 2: model recovers -> `retryPipelineRun` evicts & supersedes Pass 1's runaway attempt!
			failWithRunaway = false;
			const retried = await retryPipelineRun(rt, pipeline, {
				pipelineRunId: first.pipelineRunId,
				stageId: "stage.extract",
			});
			assert.equal(
				retried.status,
				"done",
				`retried items=${JSON.stringify(retried.retriedItems)}`,
			);

			// Active `journal.runStats` reports 0 runaway, 0 error, 1 ok ($0.004)!
			const activeStats = await rt.journal.runStats(runId);
			assert.equal(activeStats.attempts.runaway, 0);
			assert.equal(activeStats.attempts.error, 0);
			assert.equal(activeStats.attempts.ok, 1);
			assert.equal(Math.round(activeStats.usage.cost * 1000), 4);

			// Append-only audit trail is still preserved in SQLite with `superseded_by_pass_id` set!
			const allAttempts = (
				await rt.client.execute({
					sql: "SELECT status, finish_reason, superseded_by_pass_id FROM attempts WHERE run_id = ? ORDER BY attempt_seq",
					args: [runId],
				})
			).rows;
			assert.ok(allAttempts.length >= 2);
			assert.ok(
				String(allAttempts[0]?.superseded_by_pass_id ?? "").startsWith(
					"retry:",
				),
			);
			assert.equal(
				allAttempts[allAttempts.length - 1]?.superseded_by_pass_id,
				null,
			);
		} finally {
			await rt.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
