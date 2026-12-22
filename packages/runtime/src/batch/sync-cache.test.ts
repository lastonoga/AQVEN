import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { defineAgent, defineInference, defineWorkflow } from "@aqven/patterns";
import { z } from "zod";
import { defineProbe } from "../builder";
import {
	definePipeline,
	retryPipelineRun,
	runPipeline,
	syncPipelineBatches,
} from "../pipeline";
import { createProbeRuntime } from "../runtime";
import {
	computeSyncCallHash,
	deserializeCachedSyncGenerateResult,
	isCacheableSyncGenerateResult,
	serializeSyncGenerateResult,
} from "./sync-cache";
import { createMockBatchTransport } from "./transports/mock-transport";

function createNonDeterministicSyncModel(options: {
	modelId: string;
	provider?: string;
	onGenerate: (
		callIndex: number,
		promptJson: string,
	) => Promise<{ text: string; costUsd?: number }>;
}) {
	let liveCalls = 0;
	return {
		getLiveCalls: () => liveCalls,
		model: {
			specificationVersion: "v3" as const,
			provider: options.provider ?? "mock",
			modelId: options.modelId,
			supportedUrls: { "*/*": [/^https?:\/\//i] },
			async doGenerate(call: { prompt: unknown[] }) {
				liveCalls += 1;
				const idx = liveCalls;
				const out = await options.onGenerate(idx, JSON.stringify(call.prompt));
				return {
					content: [{ type: "text" as const, text: out.text }],
					finishReason: { unified: "stop" as const, raw: "stop" },
					usage: {
						inputTokens: {
							total: 32,
							noCache: 32,
							cacheRead: undefined,
							cacheWrite: undefined,
						},
						outputTokens: { total: 16, text: 16, reasoning: undefined },
						raw: { cost: out.costUsd ?? 0.001 },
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

test("unit: isCacheableSyncGenerateResult rejects truncated/filtered responses and revives Date + dedupAttempt", () => {
	assert.equal(
		isCacheableSyncGenerateResult({
			content: [{ type: "text", text: "{}" }],
			finishReason: { unified: "length", raw: "length" },
		}),
		false,
	);
	assert.equal(
		isCacheableSyncGenerateResult({
			content: [{ type: "text", text: "" }],
			finishReason: { unified: "content-filter", raw: "content_filter" },
		}),
		false,
	);

	const okOutcome = {
		content: [{ type: "text", text: '{"ok":true}' }],
		finishReason: { unified: "stop", raw: "stop" },
		usage: {
			inputTokens: { total: 10, noCache: 10 },
			outputTokens: { total: 5, text: 5 },
		},
		warnings: [],
		response: {
			id: "resp-1",
			timestamp: new Date("2026-12-08T10:00:00.000Z"),
			modelId: "sync-critic",
		},
	};
	assert.equal(isCacheableSyncGenerateResult(okOutcome), true);

	const serialized = serializeSyncGenerateResult(okOutcome);
	const revived = deserializeCachedSyncGenerateResult(serialized, true);
	const resp = revived.response as { timestamp: unknown; id: string };
	assert.ok(resp.timestamp instanceof Date);
	assert.equal(
		(resp.timestamp as Date).toISOString(),
		"2026-12-08T10:00:00.000Z",
	);
	const meta = revived.providerMetadata as {
		aqven: { dedupAttempt: boolean; syncCacheHit: boolean };
	};
	assert.equal(meta.aqven.dedupAttempt, true);
	assert.equal(meta.aqven.syncCacheHit, true);

	const h1 = computeSyncCallHash({
		modelId: "sync-critic",
		provider: "openai",
		scopeStage: "critic-loop",
		scopeItemKey: "a",
		callOptions: { prompt: [{ role: "user", content: "hello" }] },
	});
	const h2 = computeSyncCallHash({
		modelId: "sync-critic",
		provider: "openai",
		scopeStage: "critic-loop",
		scopeItemKey: "b",
		callOptions: { prompt: [{ role: "user", content: "hello" }] },
	});
	assert.notEqual(
		h1,
		h2,
		"distinct scopeItemKey values must not collide in sync cache",
	);
});

test("multi-wave detached hybrid stage (batch repair + sync enabled:false critic + batch writer) converges in 2 waves without re-invoking sync models or drifting requestHash", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-hybrid-sync-cache-"));
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;

		// Batch writer model: live sync calls only happen during schema_validation auto-repair!
		// Every live sync repair emits a unique non-deterministic nonce (`repair-nonce-${callIndex}`).
		// Without `batch_sync_calls`, re-running this repair on Wave 2+ would change the input to
		// `critic-loop` and drift every downstream batch `requestHash` forever.
		const batchWriterSync = createNonDeterministicSyncModel({
			modelId: "batch-writer-model",
			provider: "mock-batch-prov",
			onGenerate: async (callIndex, promptJson) => {
				if (promptJson.includes("Repair feedback")) {
					return {
						text: JSON.stringify({
							draft: `repaired-draft-nonce-${callIndex}`,
							valid: true,
						}),
					};
				}
				if (promptJson.includes("REVISE_DRAFT")) {
					return {
						text: JSON.stringify({
							draft: `revised-for:sync-retry-${callIndex}`,
							valid: true,
						}),
					};
				}
				return {
					text: JSON.stringify({
						draft: `sync-seed-writer-${callIndex}`,
						valid: true,
					}),
				};
			},
		});

		// Sync-only critic model (`batch.routes["sync-critic-model"].enabled = false`):
		// Emits a fresh non-deterministic critique string (`critique-nonce-${callIndex}`) on
		// every live invocation. Approves only once the batch writer incorporates `revised-for:`.
		const syncCritic = createNonDeterministicSyncModel({
			modelId: "sync-critic-model",
			provider: "mock-sync-prov",
			onGenerate: async (callIndex, promptJson) => {
				if (promptJson.includes("revised-for:")) {
					return {
						text: JSON.stringify({
							verdict: "approved",
							note: `approved-nonce-${callIndex}`,
						}),
					};
				}
				return {
					text: JSON.stringify({
						verdict: "revise",
						note: `critique-nonce-${callIndex}`,
					}),
				};
			},
		});

		// Remote batch transport: `pollsBeforeComplete: 2` forces detached `waiting_batch`
		// boundaries between Wave 1 (initial draft) and Wave 2 (critic-loop writer revision).
		const mockBatch = createMockBatchTransport({
			id: "mock",
			pollsBeforeComplete: 2,
			generateResponse: (item) => {
				const raw = JSON.stringify(item.body.messages);
				if (raw.includes("INITIAL_SEED_DRAFT")) {
					// Deliberately emit `valid: false` on Wave 1 batch so `validate` triggers
					// a synchronous auto-repair round (`## Repair feedback`)!
					return {
						json: {
							draft: "raw-invalid-batch-draft",
							valid: false,
						},
						finishReason: "stop",
						inputTokens: 25,
						outputTokens: 12,
						costUsd: 0.0005,
					};
				}
				// Wave 2 (`critic-loop` writer revision): extract the critique nonce so
				// we prove the exact cached critique reached Wave 2 and hydrated cleanly!
				const match = /critique-nonce-\d+/.exec(raw);
				const critiqueTag = match ? match[0] : "missing-critique";
				return {
					json: {
						draft: `revised-for:${critiqueTag}`,
						valid: true,
					},
					finishReason: "stop",
					inputTokens: 30,
					outputTokens: 15,
					costUsd: 0.0005,
				};
			},
		});

		const writerAgent = defineAgent({
			name: "hybrid-batch-writer",
			instructions: "Produce structured draft JSON.",
			model: batchWriterSync.model as never,
		});
		const criticAgent = defineAgent({
			name: "hybrid-sync-critic",
			instructions: "Critique structured draft JSON.",
			model: syncCritic.model as never,
		});

		const draftSchema = z
			.object({
				draft: z.string(),
				valid: z.boolean(),
			})
			.strict();

		const seedInference = defineInference({
			agent: writerAgent,
			input: z.object({ docId: z.string() }),
			output: draftSchema,
			prompt: {
				template: "INITIAL_SEED_DRAFT for {{docId}}",
				vars: { docId: (x) => x.docId },
			},
			validate: ({ output }) =>
				output.valid ? [] : ["draft must have valid=true"],
		});

		const reviseInference = defineInference({
			agent: writerAgent,
			input: z.object({ docId: z.string() }),
			output: draftSchema,
			prompt: {
				template: "REVISE_DRAFT for {{docId}}",
				vars: { docId: (x) => x.docId },
			},
		});

		const critiqueInference = defineInference({
			agent: criticAgent,
			input: z.object({
				docId: z.string(),
				draftText: z.string(),
			}),
			output: z
				.object({
					verdict: z.enum(["approved", "revise"]),
					note: z.string(),
				})
				.strict(),
			prompt: {
				template: "CRITIQUE doc={{docId}} draft={{draftText}}",
				vars: {
					docId: (x) => x.docId,
					draftText: (x) => x.draftText,
				},
			},
		});

		const hybridWorkflow = defineWorkflow({
			id: "hybrid.stage.wf",
			name: "Hybrid Sync + Batch Stage",
			input: z.object({ docId: z.string() }),
			result: z
				.object({ finalDraft: z.string(), verdictNote: z.string() })
				.strict(),
			inferences: { seedInference, reviseInference, critiqueInference },
			build: (deps, { chain }) =>
				chain
					.andAgent({
						id: "seed-step",
						inference: deps.seedInference,
						input: ({ data }) => ({ docId: data.docId }),
					})
					.andThen({
						id: "with-doc",
						execute: ({ data, initialInput }) => ({
							docId: initialInput.docId,
							seedDraft: data,
						}),
					})
					.andCriticLoop({
						id: "critic-loop",
						maxIterations: 3,
						initialPrompt: ({ data }) => `Reviewing doc ${data.docId}`,
						initialOutput: ({ data }) => data.seedDraft,
						writer: {
							inference: deps.reviseInference,
							input: ({ data }) => ({ docId: data.docId }),
						},
						critic: {
							inference: deps.critiqueInference,
							input: ({ data, state }) => ({
								docId: data.docId,
								draftText: state.writerOutput.draft,
							}),
							isComplete: ({ output }) => output.verdict === "approved",
						},
						finalize: ({ state }) => ({
							finalDraft: state.writerOutput.draft,
							verdictNote: state.critic?.note ?? "",
						}),
					})
					.andThen({
						id: "pack",
						execute: ({ data }) => ({
							finalDraft: data.state.finalDraft,
							verdictNote: data.state.verdictNote,
						}),
					}),
		});

		const hybridProbe = defineProbe({
			id: "hybrid.stage",
			version: 1,
			workflow: hybridWorkflow,
		});

		const pipeline = definePipeline({
			id: "hybrid.pipeline",
			version: 1,
			input: z.object({ docId: z.string() }),
			prepareItems: async () => [
				{ key: "doc-a", input: { docId: "doc-a" } },
				{ key: "doc-b", input: { docId: "doc-b" } },
			],
			execution: { mode: "settle" },
			build: ({ chain }) => chain.andProbe(hybridProbe, { id: "hybrid.stage" }),
		});

		const batchConfig = {
			transports: { mock: mockBatch },
			defaultTransport: "mock",
			pollIntervalMs: 5,
			routes: {
				"sync-critic-model": { enabled: false },
				"mock-sync-prov|sync-critic-model": { enabled: false },
			},
		};

		// 1. Detached launch -> collects Wave 1 (`seed-step` for doc-a & doc-b) and parks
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
			assert.equal(
				launched.status,
				"waiting_batch",
				`items=${JSON.stringify(launched.items)}`,
			);
			assert.equal(mockBatch.counters.submitBatch, 1);
			assert.equal(batchWriterSync.getLiveCalls(), 0);
			assert.equal(syncCritic.getLiveCalls(), 0);
		} finally {
			await rt1.close();
		}

		// 2. Drive detached `syncPipelineBatches` passes (simulating central BatchController ticks)
		const pipelinesRegistry = { [pipeline.id]: pipeline };
		for (let tick = 0; tick < 6; tick++) {
			const rtSync = await createProbeRuntime({
				dbUrl,
				blobsDir: path.join(dir, "blobs"),
				config: { batch: batchConfig },
			});
			try {
				await syncPipelineBatches(rtSync, pipelinesRegistry, {
					pipelineRunId,
					resumeWaitingPipelines: true,
				});
				const statusRow = (
					await rtSync.client.execute({
						sql: "SELECT status FROM pipeline_runs WHERE pipeline_run_id = ?",
						args: [pipelineRunId],
					})
				).rows[0];
				if (String(statusRow?.status) === "done") {
					break;
				}
			} finally {
				await rtSync.close();
			}
		}

		// 3. Verify clean convergence in EXACTLY 2 batch waves and ZERO duplicate sync calls!
		const rtVerify = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
			config: { batch: batchConfig },
		});
		try {
			const pr = (
				await rtVerify.client.execute({
					sql: "SELECT status, error FROM pipeline_runs WHERE pipeline_run_id = ?",
					args: [pipelineRunId],
				})
			).rows[0];
			const itemRuns = (
				await rtVerify.client.execute({
					sql: "SELECT item_key, status, error FROM runs WHERE pipeline_run_id = ?",
					args: [pipelineRunId],
				})
			).rows;
			assert.equal(
				String(pr?.status),
				"done",
				`error=${String(pr?.error)} runs=${JSON.stringify(itemRuns)}`,
			);

			// Exactly 2 remote batch submissions total:
			//   Wave 1: seed-step (2 items)
			//   Wave 2: critic-loop iter-1 writer revision (2 items)
			assert.equal(mockBatch.counters.submitBatch, 2);

			// Sync repair ran ONCE per item (2 total, NOT re-run on Wave 2 hydration!)
			assert.equal(batchWriterSync.getLiveCalls(), 2);

			// Sync `enabled: false` critic ran TWICE per item (iter 1 revise + iter 2 approve = 4 total,
			// NOT re-run for iter 1 when resuming after Wave 2!)
			assert.equal(syncCritic.getLiveCalls(), 4);

			const syncCacheRows = (
				await rtVerify.client.execute({
					sql: "SELECT run_id, stage_id, model_requested FROM batch_sync_calls WHERE pipeline_run_id = ?",
					args: [pipelineRunId],
				})
			).rows;
			// 2 repair calls + 4 critic calls = 6 cached intra-stage sync entries across 2 items
			assert.equal(syncCacheRows.length, 6);

			// Verify zero duplicate `llm_retry` spam on Wave 2 replay (only 1 repair event per run = 2 total)
			const retryEvents = (
				await rtVerify.client.execute({
					sql: `SELECT e.run_id
					      FROM run_events e
					      JOIN runs r ON r.run_id = e.run_id
					      WHERE r.pipeline_run_id = ? AND e.type = 'llm_retry'`,
					args: [pipelineRunId],
				})
			).rows;
			assert.equal(retryEvents.length, 2);

			// 4. Verify explicit `retryPipelineRun` (`--stage hybrid.stage --items doc-a`) evicts
			// `batch_sync_calls` for `doc-a` while leaving `doc-b`'s cache intact!
			const docARunRow = (
				await rtVerify.client.execute({
					sql: "SELECT run_id FROM runs WHERE pipeline_run_id = ? AND item_key = 'doc-a'",
					args: [pipelineRunId],
				})
			).rows[0];
			const docARunId = String(docARunRow?.run_id);

			const retried = await retryPipelineRun(rtVerify, pipeline, {
				pipelineRunId,
				stageId: "hybrid.stage",
				itemKeys: ["doc-a"],
			});
			assert.equal(retried.matchedCount, 1);

			const docBSyncCacheRows = (
				await rtVerify.client.execute({
					sql: "SELECT 1 FROM batch_sync_calls WHERE pipeline_run_id = ? AND run_id != ?",
					args: [pipelineRunId, docARunId],
				})
			).rows;
			assert.equal(
				docBSyncCacheRows.length,
				3,
				"doc-b sync cache entries must remain untouched when retrying doc-a",
			);
		} finally {
			await rtVerify.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("retryPipelineRun invalidates only failed batch foreach-item shards so retry runs a fresh Round 1 without re-hydrating poisoned batch output while reusing healthy sibling shards at $0", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-failed-shard-batch-"));
	const dbUrl = `file:${path.join(dir, "platform.db")}`;

	try {
		const shardPromptsSeenByLiveSync: string[] = [];
		let allowLiveRepairOrRound1ToSucceed = false;

		const liveSyncModel = createNonDeterministicSyncModel({
			modelId: "shard-dedup-model",
			provider: "mock-batch-prov",
			onGenerate: async (_idx, promptJson) => {
				shardPromptsSeenByLiveSync.push(promptJson);
				if (!allowLiveRepairOrRound1ToSucceed) {
					// During initial run's repair turn on shard-bad, keep returning broken output
					// so shard-bad exhausts repair and fails `coverage` check (`onCheckFail: "block"`).
					return {
						text: JSON.stringify({
							shardId: "shard-bad",
							mergeValid: false,
						}),
					};
				}
				// On retry, assert this is a FRESH Round 1 call (no `<previous_output>` repair wrapper!)
				assert.equal(
					promptJson.includes("<previous_output>"),
					false,
					"Failed batch shard must run a clean Round 1 from scratch on retry, not repair cached poisoned batch JSON",
				);
				return {
					text: JSON.stringify({
						shardId: "shard-bad",
						mergeValid: true,
					}),
				};
			},
		});

		const mockBatch = createMockBatchTransport({
			id: "mock-shard-batch",
			pollsBeforeComplete: 0,
			generateResponse: (item) => {
				const bodyStr = JSON.stringify(item.body.messages);
				const isBadShard = bodyStr.includes("shard-bad");
				return {
					json: {
						shardId: isBadShard ? "shard-bad" : "shard-ok",
						mergeValid: !isBadShard,
					},
					finishReason: "stop",
					inputTokens: 20,
					outputTokens: 10,
					costUsd: 0.0005,
				};
			},
		});

		const shardSchema = z
			.object({
				shardId: z.string(),
				mergeValid: z.boolean(),
			})
			.strict();

		const shardAgent = defineAgent({
			name: "shard-dedup-agent",
			instructions: "Process shard.",
			model: liveSyncModel.model as never,
		});

		const shardInf = defineInference({
			agent: shardAgent,
			input: z.object({ shardId: z.string() }).strict(),
			prompt: {
				template: "Deduplicate {{shardId}}",
				vars: { shardId: (x) => x.shardId },
			},
			output: shardSchema,
			validate: ({ output }) =>
				output.mergeValid ? [] : ["cannot merge into dropped node"],
		});

		const multiShardProbe = defineProbe({
			id: "shards.prepare",
			version: 1,
			workflow: defineWorkflow({
				id: "shards.prepare",
				input: z.object({ itemId: z.string() }).strict(),
				result: z
					.object({
						totalShards: z.number(),
						okShards: z.number(),
					})
					.strict(),
				inferences: { shardInf },
				build: (infs, { chain }) =>
					chain
						.andForEach({
							id: "prepare-shards",
							items: () => [
								{ shardId: "shard-ok-1" },
								{ shardId: "shard-ok-2" },
								{ shardId: "shard-bad" },
							],
							itemKey: (s) => s.shardId,
							containment: "collect",
							step: {
								id: "run-shard",
								execute: async ({ data: s }) => infs.shardInf.run(s),
							},
						})
						.andThen({
							id: "reduce-shards",
							execute: ({ data }) => {
								const list = data as Array<{ status: string }>;
								return {
									totalShards: list.length,
									okShards: list.filter((r) => r.status === "ok").length,
								};
							},
						}),
			}),
			evaluate: ({ check }) => ({
				checks: [
					check.everyItem({
						name: "all-shards-ok",
						items: ({ result }) => [result],
						key: () => "shards",
						where: (r) => r.okShards === r.totalShards,
					}),
				],
			}),
		});

		const pipeline = definePipeline({
			id: "shards.pipeline",
			version: 1,
			input: z.object({ itemId: z.string() }).strict(),
			prepareItems: async () => [
				{ key: "item-1", input: { itemId: "item-1" } },
			],
			execution: { mode: "settle", onCheckFail: "block" },
			build: ({ chain }) =>
				chain.andProbe(multiShardProbe, { id: "shards.prepare" }),
		});

		const runtime = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
			config: {
				batch: {
					transports: { mock: mockBatch },
					defaultTransport: "mock",
					minBatchSize: 2,
					pollIntervalMs: 5,
				},
			},
		});
		try {
			const first = await runPipeline(runtime, pipeline, {
				datasetRef: "mem",
				kind: "smoke",
				batch: true,
			});
			assert.equal(first.counts.error, 1);
			assert.equal(mockBatch.counters.submitBatch, 1);

			// Before retry: flip switch so a clean Round 1 succeeds, clear prompt log
			const callsBeforeRetry = liveSyncModel.getLiveCalls();
			shardPromptsSeenByLiveSync.length = 0;
			allowLiveRepairOrRound1ToSucceed = true;

			const retried = await retryPipelineRun(runtime, pipeline, {
				pipelineRunId: first.pipelineRunId,
			});
			assert.equal(retried.status, "done");
			assert.equal(retried.counts.done, 1);
			// Healthy sibling shards (`shard-ok-1`, `shard-ok-2`) hydrated from `batch_job_items` at $0;
			// ONLY `shard-bad` executed 1 fresh live Round 1 call (1 < minBatchSize=2 -> sync bypass)!
			assert.equal(liveSyncModel.getLiveCalls() - callsBeforeRetry, 1);
			assert.equal(shardPromptsSeenByLiveSync.length, 1);
			assert.equal(mockBatch.counters.submitBatch, 1);
		} finally {
			await runtime.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
