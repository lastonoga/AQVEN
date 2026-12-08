import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
	createTool,
	defineAgent,
	defineInference,
	defineWorkflow,
	successfulOutputs,
} from "@aqven/patterns";
import { z } from "zod";
import { hasActiveBatches, hasPendingBatchSyncWork } from "./api/batches";
import {
	type MockBatchStoredJob,
	createHttpBatchTransport,
	createMockBatchTransport,
	hasUnrecoveredFailedBatchItems,
	retryFailedBatchJob,
} from "./batch-engine";
import type { BatchRequestItem, BatchTransport } from "./batch-types";
import { defineProbe } from "./builder";
import { definePipeline, runPipeline, syncPipelineBatches } from "./pipeline";
import { createProbeRuntime } from "./runtime";

function createTestSyncModel(options: {
	modelId: string;
	provider?: string;
	onGenerate: (call: {
		prompt: unknown[];
		tools?: unknown[];
		responseFormat?: { type?: string; schema?: unknown };
	}) => Promise<{ text: string; costUsd?: number }>;
}) {
	const calls: Array<{ prompt: unknown[]; tools?: unknown[] }> = [];
	return {
		calls,
		model: {
			specificationVersion: "v3" as const,
			provider: options.provider ?? "mock",
			modelId: options.modelId,
			supportedUrls: { "*/*": [/^https?:\/\//i] },
			async doGenerate(call: {
				prompt: unknown[];
				tools?: unknown[];
				responseFormat?: { type?: string; schema?: unknown };
			}) {
				calls.push({ prompt: call.prompt, tools: call.tools });
				const out = await options.onGenerate(call);
				return {
					content: [{ type: "text" as const, text: out.text }],
					finishReason: { unified: "stop" as const, raw: "stop" },
					usage: {
						inputTokens: {
							total: 40,
							noCache: 40,
							cacheRead: undefined,
							cacheWrite: undefined,
						},
						outputTokens: { total: 20, text: 20, reasoning: undefined },
						...(out.costUsd !== undefined
							? { raw: { cost: out.costUsd } }
							: {}),
					},
					warnings: [],
					response: {
						id: `sync-${calls.length}`,
						timestamp: new Date(0),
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

function promptTextOf(prompt: unknown): string {
	return JSON.stringify(prompt);
}

test("1. Cross-item Wave Barrier Coalescing: 4 staggered tool-stage items (10ms..80ms) coalesce 4x3=12 Stage-2 calls into 1 single batch_job", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-batch-coalesce-"));
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;
		const syncCallsByStage = { stage1: 0, stage2: 0 };

		const syncModel = createTestSyncModel({
			modelId: "test/model-v1",
			onGenerate: async (call) => {
				const raw = promptTextOf(call.prompt);
				const delayMatch = /DELAY_MS=\\?"?(\d+)/.exec(raw);
				if (delayMatch) {
					syncCallsByStage.stage1 += 1;
					const ms = Number(delayMatch[1]);
					await new Promise((r) => setTimeout(r, ms));
					const keyMatch = /ITEM_KEY=\\?"?([a-z0-9-]+)/i.exec(raw);
					const key = keyMatch?.[1] ?? "unknown";
					return {
						text: JSON.stringify({
							itemKey: key,
							chunks: [`${key}-c1`, `${key}-c2`, `${key}-c3`],
						}),
					};
				}
				syncCallsByStage.stage2 += 1;
				return { text: JSON.stringify({ summary: "unexpected-sync" }) };
			},
		});

		const mockBatch = createMockBatchTransport({
			id: "mock",
			pollsBeforeComplete: 1,
			generateResponse: (req) => {
				const raw = JSON.stringify(req.body.messages);
				const chunkMatch = /CHUNK=\\?"?([a-z0-9-]+)/i.exec(raw);
				return {
					json: { summary: `batched:${chunkMatch?.[1] ?? "chunk"}` },
				};
			},
		});

		const lookupTool = createTool({
			name: "lookup_meta",
			description: "Lookup item metadata",
			parameters: z.object({ key: z.string() }),
			execute: async ({ key }) => ({ key }),
		});

		const stage1Probe = defineProbe({
			id: "stage1.collect",
			version: 1,
			workflow: defineWorkflow({
				id: "stage1.collect",
				input: z.object({ itemKey: z.string(), delayMs: z.number() }),
				result: z.object({
					itemKey: z.string(),
					chunks: z.array(z.string()),
				}),
				inferences: {
					collect: defineInference({
						agent: defineAgent({
							name: "collector-tool-agent",
							instructions: "Collect chunks.",
							model: syncModel.model,
							tools: [lookupTool],
						}),
						input: z.object({ itemKey: z.string(), delayMs: z.number() }),
						prompt: {
							template: "Collect ITEM_KEY={{itemKey}} DELAY_MS={{delayMs}}",
							vars: {
								itemKey: (x) => x.itemKey,
								delayMs: (x) => String(x.delayMs),
							},
						},
						output: z
							.object({
								itemKey: z.string(),
								chunks: z.array(z.string()),
							})
							.strict(),
					}),
				},
				build: ({ collect }, { chain }) =>
					chain.andAgent({
						id: "collect-step",
						inference: collect,
					}),
			}),
		});

		const stage2Probe = defineProbe({
			id: "stage2.extract",
			version: 1,
			workflow: defineWorkflow({
				id: "stage2.extract",
				input: z.object({
					itemKey: z.string(),
					chunks: z.array(z.string()),
				}),
				result: z.object({
					itemKey: z.string(),
					summaries: z.array(z.string()),
				}),
				inferences: {
					extractChunk: defineInference({
						agent: defineAgent({
							name: "chunk-extractor",
							instructions: "Extract chunk summary.",
							model: syncModel.model,
						}),
						input: z.object({ chunkId: z.string() }),
						prompt: {
							template: "Extract CHUNK={{chunkId}}",
							vars: { chunkId: (x) => x.chunkId },
						},
						output: z.object({ summary: z.string() }).strict(),
					}),
				},
				build: ({ extractChunk }, { chain }) =>
					chain
						.andForEach({
							id: "extract-chunks",
							containment: "collect",
							items: ({ data }) => data.chunks.map((chunkId) => ({ chunkId })),
							itemKey: (item) => item.chunkId,
							step: {
								id: "run-chunk",
								execute: async ({ data }) => extractChunk.run(data),
							},
						})
						.andThen({
							id: "assemble",
							execute: async ({ data, initialInput }) => ({
								itemKey: initialInput.itemKey,
								summaries: successfulOutputs(data).map((d) => d.summary),
							}),
						}),
			}),
		});

		const pipeline = definePipeline({
			id: "coalesce.pipeline",
			version: 1,
			input: z.object({ itemKey: z.string(), delayMs: z.number() }),
			prepareItems: async () => [
				{ key: "item-1", input: { itemKey: "item-1", delayMs: 10 } },
				{ key: "item-2", input: { itemKey: "item-2", delayMs: 30 } },
				{ key: "item-3", input: { itemKey: "item-3", delayMs: 55 } },
				{ key: "item-4", input: { itemKey: "item-4", delayMs: 80 } },
			],
			execution: { batch: true },
			build: ({ chain }) => chain.andProbe(stage1Probe).andProbe(stage2Probe),
		});

		const runtime = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
			config: {
				batch: {
					transports: { mock: mockBatch },
					defaultTransport: "mock",
					pollIntervalMs: 10,
				},
			},
		});

		try {
			const summary = await runPipeline(runtime, pipeline, {
				datasetRef: "mem",
				kind: "smoke",
				batch: true,
			});

			assert.equal(
				summary.status,
				"done",
				`Expected done, got ${summary.status}: ${JSON.stringify(summary.items)}`,
			);
			assert.equal(summary.counts.done, 4);
			assert.equal(summary.counts.error, 0);

			// Stage 1 (tool agent) executed 4 sync calls; Stage 2 executed 0 sync calls!
			assert.equal(syncCallsByStage.stage1, 4);
			assert.equal(syncCallsByStage.stage2, 0);

			// ALL 12 Stage-2 calls across all 4 staggered items coalesced into 1 batch_job!
			assert.equal(mockBatch.counters.submitBatch, 1);

			const jobs = (
				await runtime.client.execute({
					sql: "SELECT batch_job_id, stage_id, status, total_requests, completed_requests FROM batch_jobs WHERE pipeline_run_id = ?",
					args: [summary.pipelineRunId],
				})
			).rows;
			assert.equal(jobs.length, 1);
			assert.equal(String(jobs[0]?.status), "completed");
			assert.equal(Number(jobs[0]?.total_requests), 12);
			assert.equal(Number(jobs[0]?.completed_requests), 12);

			const items = (
				await runtime.client.execute({
					sql: "SELECT status FROM batch_job_items WHERE pipeline_run_id = ?",
					args: [summary.pipelineRunId],
				})
			).rows;
			assert.equal(items.length, 12);
			assert.equal(
				items.every((r) => String(r.status) === "completed"),
				true,
			);
		} finally {
			await runtime.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("2. Multi-Wave Probe inside Pipeline: Wave 1 (prepare) -> Wave 2 (reconcile) submits 2 sequential batch_jobs, hydrates Wave 1 in 0ms, and leaves 0 phantom failed attempts", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-batch-multiwave-"));
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;
		let unexpectedSyncCalls = 0;

		const syncModel = createTestSyncModel({
			modelId: "test/multiwave-v1",
			onGenerate: async () => {
				unexpectedSyncCalls += 1;
				return { text: JSON.stringify({ draft: "sync", final: "sync" }) };
			},
		});

		const mockBatch = createMockBatchTransport({
			id: "mock",
			pollsBeforeComplete: 1,
			generateResponse: (req) => {
				const raw = JSON.stringify(req.body.messages);
				if (raw.includes("WAVE=PREPARE")) {
					const m = /DOC=([a-z0-9-]+)/i.exec(raw);
					return { json: { draft: `draft-${m?.[1] ?? "x"}` } };
				}
				const dm = /DRAFT=([a-z0-9-]+)/i.exec(raw);
				return { json: { final: `reconciled-${dm?.[1] ?? "x"}` } };
			},
		});

		const multiWaveProbe = defineProbe({
			id: "multiwave.probe",
			version: 1,
			workflow: defineWorkflow({
				id: "multiwave.probe",
				input: z.object({ docId: z.string() }),
				result: z.object({ final: z.string() }),
				inferences: {
					prepare: defineInference({
						agent: defineAgent({
							name: "wave1-preparer",
							instructions: "Prepare draft.",
							model: syncModel.model,
						}),
						input: z.object({ docId: z.string() }),
						prompt: {
							template: "WAVE=PREPARE DOC={{docId}}",
							vars: { docId: (x) => x.docId },
						},
						output: z.object({ draft: z.string() }).strict(),
					}),
					reconcile: defineInference({
						agent: defineAgent({
							name: "wave2-reconciler",
							instructions: "Reconcile draft.",
							model: syncModel.model,
						}),
						input: z.object({ draft: z.string() }),
						prompt: {
							template: "WAVE=RECONCILE DRAFT={{draft}}",
							vars: { draft: (x) => x.draft },
						},
						output: z.object({ final: z.string() }).strict(),
					}),
				},
				build: ({ prepare, reconcile }, { chain }) =>
					chain
						.andAgent({
							id: "prepare",
							inference: prepare,
						})
						.andAgent({
							id: "reconcile",
							inference: reconcile,
						}),
			}),
		});

		const pipeline = definePipeline({
			id: "multiwave.pipeline",
			version: 1,
			input: z.object({ docId: z.string() }),
			prepareItems: async () => [
				{ key: "doc-1", input: { docId: "doc-1" } },
				{ key: "doc-2", input: { docId: "doc-2" } },
				{ key: "doc-3", input: { docId: "doc-3" } },
				{ key: "doc-4", input: { docId: "doc-4" } },
			],
			build: ({ chain }) => chain.andProbe(multiWaveProbe),
		});

		const runtime = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
			config: {
				batch: {
					transports: { mock: mockBatch },
					defaultTransport: "mock",
					pollIntervalMs: 10,
				},
			},
		});

		try {
			const summary = await runPipeline(runtime, pipeline, {
				datasetRef: "mem",
				kind: "smoke",
				batch: true,
			});

			assert.equal(summary.status, "done");
			assert.equal(summary.counts.done, 4);
			assert.equal(unexpectedSyncCalls, 0);
			assert.equal(mockBatch.counters.submitBatch, 2);

			const jobs = (
				await runtime.client.execute(
					"SELECT wave_index, total_requests, status FROM batch_jobs ORDER BY wave_index",
				)
			).rows;
			assert.equal(jobs.length, 2);
			assert.equal(Number(jobs[0]?.wave_index), 1);
			assert.equal(Number(jobs[0]?.total_requests), 4);
			assert.equal(String(jobs[0]?.status), "completed");
			assert.equal(Number(jobs[1]?.wave_index), 2);
			assert.equal(Number(jobs[1]?.total_requests), 4);
			assert.equal(String(jobs[1]?.status), "completed");

			// Zero phantom failed/retried/running attempts and exact 8 ok attempts (4 Wave-1 + 4 Wave-2)!
			const attempts = (
				await runtime.client.execute(
					"SELECT status, agent_name FROM attempts ORDER BY started_at",
				)
			).rows;
			assert.equal(attempts.length, 8);
			assert.equal(
				attempts.every((a) => String(a.status) === "ok"),
				true,
			);

			const errorSteps = (
				await runtime.client.execute(
					"SELECT step_id, status FROM steps WHERE status = 'error'",
				)
			).rows;
			assert.equal(errorSteps.length, 0);
		} finally {
			await runtime.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("3. Detached waiting_batch + Process Kill/Restart Recovery: detach parks in waiting_batch, new runtime syncPipelineBatches completes with 0 duplicate submits and exact discounted costUsd", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-batch-detach-"));
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;
		const sharedRemoteBatches = new Map<string, MockBatchStoredJob>();

		const buildPipeline = (syncModelObj: unknown) => {
			const classifyProbe = defineProbe({
				id: "detach.classify",
				version: 1,
				workflow: defineWorkflow({
					id: "detach.classify",
					input: z.object({ text: z.string() }),
					result: z.object({ label: z.string() }),
					inferences: {
						classify: defineInference({
							agent: defineAgent({
								name: "detach-classifier",
								instructions: "Classify text.",
								model: syncModelObj as never,
							}),
							input: z.object({ text: z.string() }),
							prompt: {
								template: "Classify: {{text}}",
								vars: { text: (x) => x.text },
							},
							output: z.object({ label: z.string() }).strict(),
						}),
					},
					build: ({ classify }, { chain }) =>
						chain.andAgent({ id: "classify", inference: classify }),
				}),
			});

			return definePipeline({
				id: "detach.pipeline",
				version: 1,
				input: z.object({ text: z.string() }),
				prepareItems: async () => [
					{ key: "k1", input: { text: "alpha" } },
					{ key: "k2", input: { text: "beta" } },
					{ key: "k3", input: { text: "gamma" } },
				],
				build: ({ chain }) => chain.andProbe(classifyProbe),
			});
		};

		// --- Process #1: submit & detach ---
		const transport1 = createMockBatchTransport({
			id: "mock",
			sharedStore: sharedRemoteBatches,
			pollsBeforeComplete: 1,
			inputCostPer1kUsd: 0.001,
			outputCostPer1kUsd: 0.002,
			generateResponse: () => ({
				json: { label: "positive" },
				inputTokens: 1000,
				outputTokens: 500,
				// 1000 * $0.001/1k + 500 * $0.002/1k = $0.002 per item => $0.006 for 3 items
				costUsd: 0.002,
			}),
		});
		const syncModel1 = createTestSyncModel({
			modelId: "test/detach-v1",
			onGenerate: async () => {
				throw new Error("sync model must not be called");
			},
		});
		const pipeline1 = buildPipeline(syncModel1.model);

		const runtime1 = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
			config: {
				batch: {
					transports: { mock: transport1 },
					defaultTransport: "mock",
				},
			},
		});

		let pipelineRunId = "";
		try {
			const detached = await runPipeline(runtime1, pipeline1, {
				datasetRef: "mem",
				kind: "smoke",
				batch: "detach",
			});
			pipelineRunId = detached.pipelineRunId;
			assert.equal(detached.status, "waiting_batch");
			assert.equal(detached.counts.waitingBatch, 3);
			assert.equal(transport1.counters.submitBatch, 1);
			assert.equal(transport1.counters.getBatchStatus, 0);

			const prRow = (
				await runtime1.client.execute({
					sql: "SELECT status FROM pipeline_runs WHERE pipeline_run_id = ?",
					args: [pipelineRunId],
				})
			).rows[0];
			assert.equal(String(prRow?.status), "waiting_batch");

			const bjRow = (
				await runtime1.client.execute({
					sql: "SELECT status, total_requests FROM batch_jobs WHERE pipeline_run_id = ?",
					args: [pipelineRunId],
				})
			).rows[0];
			assert.equal(String(bjRow?.status), "in_progress");
			assert.equal(Number(bjRow?.total_requests), 3);
		} finally {
			await runtime1.close();
		}

		// --- Process #2: brand-new runtime on the same SQLite DB ---
		const transport2 = createMockBatchTransport({
			id: "mock",
			sharedStore: sharedRemoteBatches,
			pollsBeforeComplete: 1,
		});
		const syncModel2 = createTestSyncModel({
			modelId: "test/detach-v1",
			onGenerate: async () => {
				throw new Error("sync model must not be called on batch hydration");
			},
		});
		const pipeline2 = buildPipeline(syncModel2.model);

		const runtime2 = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
			config: {
				batch: {
					transports: { mock: transport2 },
					defaultTransport: "mock",
				},
			},
		});

		try {
			const syncRes = await syncPipelineBatches(runtime2, {
				[pipeline2.id]: pipeline2,
			});

			// Zero duplicate batch submissions on restart/sync!
			assert.equal(transport2.counters.submitBatch, 0);
			assert.equal(syncRes.completedJobIds.length, 1);
			assert.equal(syncRes.resumedPipelines.length, 1);

			const outcome = syncRes.resumedPipelines[0];
			assert.equal(outcome?.pipelineRunId, pipelineRunId);
			assert.equal(outcome?.status, "done");
			assert.equal(outcome?.counts.done, 3);
			assert.equal(Math.round((outcome?.costUsd ?? 0) * 10000), 60); // $0.0060

			const prAfter = (
				await runtime2.client.execute({
					sql: "SELECT status, finished_at FROM pipeline_runs WHERE pipeline_run_id = ?",
					args: [pipelineRunId],
				})
			).rows[0];
			assert.equal(String(prAfter?.status), "done");
			assert.notEqual(prAfter?.finished_at, null);
		} finally {
			await runtime2.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("4. Round-2 validate() Auto-Repair via Sync Lane: invalid Round-1 batch value repairs automatically via sync LlmQueue with 0 extra batch jobs", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-batch-repair-"));
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;

		const syncModel = createTestSyncModel({
			modelId: "test/repair-v1",
			onGenerate: async (call) => {
				const promptStr = promptTextOf(call.prompt);
				assert.equal(
					promptStr.includes("Repair feedback"),
					true,
					"Expected Round-2 sync call to carry validation repair feedback",
				);
				return { text: JSON.stringify({ code: "VALID_REPAIRED" }) };
			},
		});

		const mockBatch = createMockBatchTransport({
			id: "mock",
			pollsBeforeComplete: 1,
			generateResponse: (req) => {
				const raw = JSON.stringify(req.body.messages);
				if (raw.includes("item-2")) {
					return { json: { code: "BAD_VALUE" } };
				}
				return { json: { code: "VALID_BATCH" } };
			},
		});

		const validatedProbe = defineProbe({
			id: "repair.probe",
			version: 1,
			workflow: defineWorkflow({
				id: "repair.probe",
				input: z.object({ itemId: z.string() }),
				result: z.object({ code: z.string() }),
				inferences: {
					generateCode: defineInference({
						agent: defineAgent({
							name: "code-generator",
							instructions: "Emit valid code.",
							model: syncModel.model,
						}),
						input: z.object({ itemId: z.string() }),
						prompt: {
							template: "Generate code for ITEM={{itemId}}",
							vars: { itemId: (x) => x.itemId },
						},
						output: z.object({ code: z.string() }).strict(),
						validate: ({ output }) =>
							output.code.startsWith("VALID_")
								? []
								: [
										{
											path: ["code"],
											message: `Expected code starting with VALID_, got ${output.code}`,
										},
									],
					}),
				},
				build: ({ generateCode }, { chain }) =>
					chain.andAgent({ id: "gen", inference: generateCode }),
			}),
		});

		const pipeline = definePipeline({
			id: "repair.pipeline",
			version: 1,
			input: z.object({ itemId: z.string() }),
			prepareItems: async () => [
				{ key: "item-1", input: { itemId: "item-1" } },
				{ key: "item-2", input: { itemId: "item-2" } },
				{ key: "item-3", input: { itemId: "item-3" } },
			],
			build: ({ chain }) => chain.andProbe(validatedProbe),
		});

		const runtime = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
			config: {
				batch: {
					transports: { mock: mockBatch },
					defaultTransport: "mock",
					pollIntervalMs: 10,
				},
			},
		});

		try {
			const summary = await runPipeline(runtime, pipeline, {
				datasetRef: "mem",
				kind: "smoke",
				batch: true,
			});

			assert.equal(summary.status, "done");
			assert.equal(summary.counts.done, 3);

			// Only 1 batch job submitted (Round 1); 0 extra batch jobs for Round-2 repair!
			assert.equal(mockBatch.counters.submitBatch, 1);
			// Only item-2's Round-2 repair hit the real-time sync lane!
			assert.equal(syncModel.calls.length, 1);
		} finally {
			await runtime.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("5. Multimodal base64 -> stageMedia URL Staging + maxMediaItemsPerBatch Chunking + PROHIBITED_CONTENT Poison-Pill Quarantine to Sync Fallback Model", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-batch-multimodal-"));
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;

		// 5 images: img-1 and img-5 share identical bytes (tests SHA-256 upload dedup!),
		// img-2 triggers PROHIBITED_CONTENT in batch screening AND primary sync VLM!
		const poisonShaPayload =
			Buffer.from("POISON_IMAGE_BYTES").toString("base64");
		const stagedUploads: Array<{ sha256: string; mediaType: string }> = [];
		let poisonStagedUrl = "";

		const stageMedia = async (media: {
			bytes: Uint8Array;
			mediaType: string;
			sha256: string;
		}): Promise<string> => {
			stagedUploads.push({ sha256: media.sha256, mediaType: media.mediaType });
			const tag = Buffer.from(media.bytes).toString("utf8").includes("POISON")
				? "poison"
				: "clean";
			const url = `https://cdn.example.test/staged/${tag}-${media.sha256.slice(0, 12)}.png`;
			if (tag === "poison") poisonStagedUrl = url;
			return url;
		};

		const primaryVlm = createTestSyncModel({
			modelId: "vlm/primary-pro",
			provider: "primary-cloud",
			onGenerate: async (call) => {
				const raw = promptTextOf(call.prompt);
				if (
					raw.includes("img-2-poison") ||
					raw.includes(poisonShaPayload) ||
					(poisonStagedUrl && raw.includes(poisonStagedUrl))
				) {
					const err = new Error(
						"PROHIBITED_CONTENT: image blocked by primary safety filter",
					) as Error & { statusCode?: number; isRetryable?: boolean };
					err.statusCode = 400;
					err.isRetryable = false;
					throw err;
				}
				return { text: JSON.stringify({ tag: "primary-sync" }) };
			},
		});

		const fallbackVlm = createTestSyncModel({
			modelId: "vlm/fallback-open",
			provider: "fallback-cloud",
			onGenerate: async () => ({
				text: JSON.stringify({ tag: "fallback-recovered" }),
			}),
		});

		const mockBatch = createMockBatchTransport({
			id: "url-only-vlm-batch",
			pollsBeforeComplete: 1,
			capabilities: {
				inlineBase64Images: false,
				imageUrls: true,
				maxMediaItemsPerBatch: 3,
			},
			shouldBlockRequest: (req) => {
				const raw = JSON.stringify(req.body);
				if (poisonStagedUrl && raw.includes(poisonStagedUrl)) {
					return `Batch validation error: request ${req.customId} rejected due to prohibited content`;
				}
				return false;
			},
			generateResponse: () => ({
				json: { tag: "batch-clean" },
			}),
		});

		const visionProbe = defineProbe({
			id: "vision.classify",
			version: 1,
			workflow: defineWorkflow({
				id: "vision.classify",
				input: z.object({
					photoId: z.string(),
					dataUri: z.string(),
				}),
				result: z.object({ tag: z.string() }),
				inferences: {
					inspectPhoto: defineInference({
						agent: defineAgent({
							name: "vision-inspector",
							instructions: "Classify the image.",
							model: [
								{ id: "primary", model: primaryVlm.model },
								{ id: "fallback", model: fallbackVlm.model },
							],
						}),
						input: z.object({
							photoId: z.string(),
							dataUri: z.string(),
						}),
						prompt: {
							template: "Inspect PHOTO={{photoId}}",
							vars: { photoId: (x) => x.photoId },
						},
						messages: (input, renderedPrompt) => [
							{
								role: "user",
								content: [
									{ type: "text", text: renderedPrompt },
									{ type: "image", image: input.dataUri },
								],
							},
						],
						output: z.object({ tag: z.string() }).strict(),
					}),
				},
				build: ({ inspectPhoto }, { chain }) =>
					chain.andAgent({ id: "inspect", inference: inspectPhoto }),
			}),
		});

		const sharedCleanB64 = Buffer.from("SHARED_CLEAN_IMAGE_1").toString(
			"base64",
		);
		const pipeline = definePipeline({
			id: "vision.pipeline",
			version: 1,
			input: z.object({ photoId: z.string(), dataUri: z.string() }),
			prepareItems: async () => [
				{
					key: "img-1",
					input: {
						photoId: "img-1",
						dataUri: `data:image/png;base64,${sharedCleanB64}`,
					},
				},
				{
					key: "img-2-poison",
					input: {
						photoId: "img-2-poison",
						dataUri: `data:image/png;base64,${poisonShaPayload}`,
					},
				},
				{
					key: "img-3",
					input: {
						photoId: "img-3",
						dataUri: `data:image/png;base64,${Buffer.from("CLEAN_IMAGE_3").toString("base64")}`,
					},
				},
				{
					key: "img-4",
					input: {
						photoId: "img-4",
						dataUri: `data:image/png;base64,${Buffer.from("CLEAN_IMAGE_4").toString("base64")}`,
					},
				},
				{
					key: "img-5-dup",
					input: {
						photoId: "img-5-dup",
						dataUri: `data:image/png;base64,${sharedCleanB64}`,
					},
				},
			],
			build: ({ chain }) => chain.andProbe(visionProbe),
		});

		const runtime = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
			config: {
				batch: {
					transports: { [mockBatch.id]: mockBatch },
					defaultTransport: mockBatch.id,
					stageMedia,
					maxMediaItemsPerBatch: 3,
					pollIntervalMs: 10,
				},
			},
		});

		try {
			const summary = await runPipeline(runtime, pipeline, {
				datasetRef: "mem",
				kind: "smoke",
				batch: true,
			});

			assert.equal(summary.status, "done");
			assert.equal(summary.counts.done, 5);

			// 5 images with 1 duplicate blob => stageMedia uploaded 4 unique blobs!
			assert.equal(stagedUploads.length, 4);

			// Initial wave of 5 images split by maxMediaItemsPerBatch=3 into [3, 2],
			// then chunk #1 failed on poison-pill and resubmitted the 2 clean items => [3, 2, 2]!
			assert.deepEqual(
				mockBatch.submissions.map((s) => s.requests.length),
				[3, 2, 2],
			);

			// Verify every submitted batch request carried staged https:// image_url (no inline data: base64)
			for (const sub of mockBatch.submissions) {
				for (const req of sub.requests) {
					const serialized = JSON.stringify(req.body);
					assert.equal(
						serialized.includes("https://cdn.example.test/staged/"),
						true,
					);
					assert.equal(serialized.includes("data:image/"), false);
				}
			}

			// Verify ONLY the 1 poison image was quarantined and ran through sync primary -> fallback VLM!
			assert.equal(primaryVlm.calls.length, 1);
			assert.equal(fallbackVlm.calls.length, 1);

			const quarantinedRows = (
				await runtime.client.execute(
					"SELECT item_key, status FROM batch_job_items WHERE status = 'quarantined'",
				)
			).rows;
			assert.equal(quarantinedRows.length, 1);
			assert.equal(String(quarantinedRows[0]?.item_key), "img-2-poison");

			const completedRows = (
				await runtime.client.execute(
					"SELECT item_key FROM batch_job_items WHERE status = 'completed'",
				)
			).rows;
			assert.equal(completedRows.length, 4);
		} finally {
			await runtime.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("6. HTTP & OpenRouter SDK batch transports serialize metadata keys strictly before requests", async () => {
	const capturedBodies: string[] = [];
	const mockFetch: typeof globalThis.fetch = async (input, init) => {
		const rawBody =
			input instanceof Request
				? await input.clone().text()
				: typeof init?.body === "string"
					? init.body
					: init?.body
						? await new Response(init.body as BodyInit).text()
						: "";
		capturedBodies.push(rawBody);
		return new Response(
			JSON.stringify({
				id: "batch_ext_123",
				object: "batch",
				endpoint: "/v1/chat/completions",
				model: "qwen/qwen3.5-27b",
				provider: "Together",
				completion_window: "24h",
				status: "validating",
				created_at: 1700000000,
				expires_at: 1700086400,
				finalized_at: null,
				error: null,
				request_counts: { total: 1, completed: 0, failed: 0 },
				results: null,
				usage: null,
			}),
			{ status: 202, headers: { "Content-Type": "application/json" } },
		);
	};

	const httpTransport = createHttpBatchTransport({
		baseUrl: "https://api.example.test/v1",
		apiKey: "test-key",
		fetch: mockFetch,
		capabilities: {
			inlineBase64Images: false,
			imageUrls: true,
			inlineBase64Files: false,
			fileUrls: true,
			videoUrls: false,
			inlineVideo: false,
			audioUrls: false,
			inlineAudio: false,
			structuredOutputs: true,
			embeddings: true,
			maxRequestsPerBatch: 1000,
			maxBytesPerBatch: 10 * 1024 * 1024,
		},
	});

	await httpTransport.submitBatch({
		batchJobId: "bj_1",
		pipelineRunId: "pr_1",
		stageId: "s1",
		endpoint: "/v1/chat/completions",
		modelId: "qwen/qwen3.5-27b",
		providerPin: "together",
		callbackUrl: "https://hooks.example.test/batch",
		requests: [
			{
				customId: "req_0",
				body: { messages: [{ role: "user", content: "hi" }] },
			},
		],
	});

	assert.equal(capturedBodies.length, 1);
	for (const wire of capturedBodies) {
		const requestsIdx = wire.indexOf('"requests"');
		assert.equal(requestsIdx > 0, true);
		for (const metaKey of [
			'"endpoint"',
			'"model"',
			'"provider"',
			'"completion_window"',
			'"callback_url"',
		]) {
			const idx = wire.indexOf(metaKey);
			assert.equal(
				idx >= 0 && idx < requestsIdx,
				true,
				`Expected ${metaKey} (at ${idx}) to appear before "requests" (at ${requestsIdx}) in: ${wire}`,
			);
		}
	}
});

test("7. Provider failover + onBatchFail='park' + retryFailedBatchJob: stays 100% in batch mode across failed provider pins and resumes on live provider switch", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-batch-provider-retry-"));
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;

		const syncModel = createTestSyncModel({
			modelId: "vendor/flash-model",
			provider: "gateway",
			onGenerate: async () => ({
				text: JSON.stringify({ summary: "SYNC_SHOULD_NOT_BE_CALLED" }),
			}),
		});

		const extJobs = new Map<
			string,
			{ providerPin: string; requests: readonly BatchRequestItem[] }
		>();
		const submittedPins: string[] = [];
		let extSeq = 0;

		const failoverTransport: BatchTransport = {
			id: "gateway-batch",
			capabilities: {
				inlineBase64Images: true,
				imageUrls: true,
				inlineBase64Files: true,
				fileUrls: true,
				videoUrls: false,
				inlineVideo: false,
				audioUrls: false,
				inlineAudio: false,
				structuredOutputs: true,
				embeddings: true,
				maxRequestsPerBatch: 100,
				maxBytesPerBatch: 10 * 1024 * 1024,
			},
			supportsModel: () => true,
			async submitBatch(input) {
				extSeq += 1;
				const extId = `ext_failover_${extSeq}`;
				const pin = input.providerPin ?? "unpinned";
				submittedPins.push(pin);
				extJobs.set(extId, { providerPin: pin, requests: input.requests });
				return {
					externalBatchId: extId,
					status: "validating",
					providerObserved: pin,
				};
			},
			async getBatchStatus(externalBatchId) {
				const job = extJobs.get(externalBatchId);
				assert.ok(job, `Unknown externalBatchId: ${externalBatchId}`);
				if (job.providerPin.startsWith("broken-")) {
					return {
						externalBatchId,
						status: "failed",
						providerObserved: job.providerPin,
						totalRequests: job.requests.length,
						completedRequests: 0,
						failedRequests: job.requests.length,
						error: "Failed to submit batch to provider.",
					};
				}
				return {
					externalBatchId,
					status: "completed",
					providerObserved: job.providerPin,
					totalRequests: job.requests.length,
					completedRequests: job.requests.length,
					failedRequests: 0,
				};
			},
			async getBatchResults(externalBatchId) {
				const job = extJobs.get(externalBatchId);
				assert.ok(job);
				return job.requests.map((req) => ({
					customId: req.customId,
					ok: true,
					statusCode: 200,
					text: JSON.stringify({
						summary: `BATCH_OK:${job.providerPin}:${JSON.stringify(req.body.messages).includes("alpha") ? "alpha" : "beta"}`,
					}),
					finishReason: "stop",
					providerObserved: job.providerPin,
					modelObserved: "vendor/flash-model",
					usage: {
						inputTokens: 40,
						outputTokens: 12,
						totalTokens: 52,
						costUsd: 0.001,
					},
				}));
			},
			async cancelBatch() {},
		};

		const probe = defineProbe({
			id: "failover.probe",
			version: 1,
			workflow: defineWorkflow({
				id: "failover.probe",
				input: z.object({ slug: z.string() }),
				result: z.object({ summary: z.string() }),
				inferences: {
					summarize: defineInference({
						agent: defineAgent({
							name: "summarizer",
							instructions: "Summarize in batch.",
							model: syncModel.model,
						}),
						input: z.object({ slug: z.string() }),
						prompt: {
							template: "Summarize {{slug}}",
							vars: { slug: (x) => x.slug },
						},
						output: z.object({ summary: z.string() }).strict(),
					}),
				},
				build: ({ summarize }, { chain }) =>
					chain.andAgent({ id: "sum", inference: summarize }),
			}),
		});

		const pipeline = definePipeline({
			id: "failover.pipeline",
			version: 1,
			input: z.object({ slug: z.string() }),
			prepareItems: async () => [
				{ key: "alpha", input: { slug: "alpha" } },
				{ key: "beta", input: { slug: "beta" } },
			],
			build: ({ chain }) => chain.andProbe(probe, { id: "sum-stage" }),
		});

		const batchConfig = {
			transports: { [failoverTransport.id]: failoverTransport },
			defaultTransport: failoverTransport.id,
			pollIntervalMs: 10,
			// Default onBatchFail ("park"): never silently charge full-price sync tokens!
			routes: {
				"vendor/flash-model": {
					transport: failoverTransport.id,
					providerPin: "broken-a",
					fallbackProviderPins: ["broken-b"],
				},
			},
		};

		const runtime = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
			config: { batch: batchConfig },
		});

		try {
			// 1. Run starts on broken-a -> auto-reroutes to broken-b -> exhausts configured fallbacks -> parks in waiting_batch!
			const parked = await runPipeline(runtime, pipeline, {
				datasetRef: "mem",
				kind: "smoke",
				batch: true,
			});

			assert.equal(parked.status, "waiting_batch");
			assert.deepEqual(submittedPins, ["broken-a", "broken-b"]);
			assert.equal(
				syncModel.calls.length,
				0,
				"Expected 0 silent sync LLM calls when onBatchFail defaults to 'park'",
			);
			assert.equal(
				await hasUnrecoveredFailedBatchItems(runtime.client, {
					pipelineRunId: parked.pipelineRunId,
				}),
				true,
			);
			// Background poller must NOT spin on a parked failed batch awaiting human action
			assert.equal(
				await hasPendingBatchSyncWork(runtime.client, batchConfig),
				false,
			);

			const failedJobs = (
				await runtime.client.execute({
					sql: "SELECT batch_job_id, provider_pin, status, error FROM batch_jobs WHERE pipeline_run_id = ? ORDER BY created_at",
					args: [parked.pipelineRunId],
				})
			).rows;
			assert.equal(failedJobs.length, 2);
			assert.equal(String(failedJobs[0]?.provider_pin), "broken-a");
			assert.equal(
				String(failedJobs[0]?.error).includes("auto-rerouted"),
				true,
			);
			assert.equal(String(failedJobs[1]?.provider_pin), "broken-b");
			assert.equal(
				String(failedJobs[1]?.error),
				"[provider=broken-b] Failed to submit batch to provider.",
			);

			// 2. Operator switches provider pin to "healthy-c" in Live Studio / CLI -> resubmits batch & completes run!
			const retryOutcome = await retryFailedBatchJob(runtime.client, {
				batchJobId: String(failedJobs[1]?.batch_job_id),
				providerPin: "healthy-c",
				batchConfig,
			});
			assert.equal(retryOutcome.mode, "resubmitted_batch");
			assert.equal(retryOutcome.providerPin, "healthy-c");
			assert.ok(retryOutcome.newBatchJobId);

			// While healthy-c batch is open, unrecovered failed items is already false (superseded by active replacement batch)
			assert.equal(
				await hasUnrecoveredFailedBatchItems(runtime.client, {
					pipelineRunId: parked.pipelineRunId,
				}),
				false,
			);

			const syncRes = await syncPipelineBatches(
				runtime,
				{ [pipeline.id]: pipeline },
				{ pipelineRunId: parked.pipelineRunId },
			);
			assert.equal(syncRes.resumedPipelines.length, 1);
			assert.equal(syncRes.resumedPipelines[0]?.status, "done");
			assert.equal(syncRes.resumedPipelines[0]?.counts.done, 2);
			assert.equal(syncModel.calls.length, 0);
			assert.deepEqual(submittedPins, ["broken-a", "broken-b", "healthy-c"]);
			assert.equal(
				await hasPendingBatchSyncWork(runtime.client, batchConfig),
				false,
			);
		} finally {
			await runtime.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("8. hasPendingBatchSyncWork stays true when batch_jobs are already completed (0 active batches) while pipeline_run is still waiting_batch", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-batch-pending-work-"));
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;
		const syncModel = createTestSyncModel({
			modelId: "vendor/flash-model",
			provider: "vendor",
			onGenerate: async () => ({ text: JSON.stringify({ out: "sync" }) }),
		});
		const mockBatch = createMockBatchTransport({
			id: "mock-batch",
			pollsBeforeComplete: 0,
			generateResponse: () => ({ json: { out: "batch-done" } }),
		});
		const probe = defineProbe({
			id: "pending.probe",
			version: 1,
			workflow: defineWorkflow({
				id: "pending.probe",
				input: z.object({ k: z.string() }),
				result: z.object({ out: z.string() }),
				inferences: {
					gen: defineInference({
						agent: defineAgent({
							name: "gen",
							instructions: "Gen",
							model: syncModel.model,
						}),
						input: z.object({ k: z.string() }),
						prompt: { template: "K={{k}}", vars: { k: (x) => x.k } },
						output: z.object({ out: z.string() }).strict(),
					}),
				},
				build: ({ gen }, { chain }) =>
					chain.andAgent({ id: "gen", inference: gen }),
			}),
		});
		const pipeline = definePipeline({
			id: "pending.pipeline",
			version: 1,
			input: z.object({ k: z.string() }),
			prepareItems: async () => [
				{ key: "item-1", input: { k: "item-1" } },
				{ key: "item-2", input: { k: "item-2" } },
			],
			build: ({ chain }) => chain.andProbe(probe, { id: "stage-1" }),
		});
		const batchConfig = {
			transports: { [mockBatch.id]: mockBatch },
			defaultTransport: mockBatch.id,
			pollIntervalMs: 10,
		};
		const runtime = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
			config: { batch: batchConfig },
		});
		try {
			const detached = await runPipeline(runtime, pipeline, {
				datasetRef: "mem",
				kind: "smoke",
				batch: "detach",
			});
			assert.equal(detached.status, "waiting_batch");
			assert.equal(await hasActiveBatches(runtime.client), true);
			assert.equal(
				await hasPendingBatchSyncWork(runtime.client, batchConfig),
				true,
			);

			// Poll & hydrate ONLY (simulating server crash/restart right after batch_jobs hit 'completed'
			// before syncPipelineBatches resumed the waiting_batch items!)
			const hydratedOnly = await syncPipelineBatches(
				runtime,
				{ [pipeline.id]: pipeline },
				{
					pipelineRunId: detached.pipelineRunId,
					resumeWaitingPipelines: false,
				},
			);
			assert.equal(hydratedOnly.completedJobIds.length, 1);
			assert.equal(hydratedOnly.resumedPipelines.length, 0);

			// Active remote batches is now FALSE, yet hasPendingBatchSyncWork MUST remain TRUE!
			assert.equal(await hasActiveBatches(runtime.client), false);
			assert.equal(
				await hasPendingBatchSyncWork(runtime.client, batchConfig),
				true,
			);

			// Resuming settles the campaign -> hasPendingBatchSyncWork drops to FALSE.
			const settled = await syncPipelineBatches(
				runtime,
				{ [pipeline.id]: pipeline },
				{
					pipelineRunId: detached.pipelineRunId,
					resumeWaitingPipelines: true,
				},
			);
			assert.equal(settled.resumedPipelines[0]?.status, "done");
			assert.equal(
				await hasPendingBatchSyncWork(runtime.client, batchConfig),
				false,
			);
		} finally {
			await runtime.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("9. minBatchSize (default 2): 1 single request never submits a remote batch and runs directly via sync LlmQueue", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-min-batch-size-"));
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;
		const syncModel = createTestSyncModel({
			modelId: "vendor/flash-model",
			provider: "vendor",
			onGenerate: async () => ({
				text: JSON.stringify({ out: "sync-direct" }),
			}),
		});
		const mockBatch = createMockBatchTransport({
			id: "mock-batch",
			pollsBeforeComplete: 2,
			generateResponse: () => ({ json: { out: "from-batch" } }),
		});
		const probe = defineProbe({
			id: "single.probe",
			version: 1,
			workflow: defineWorkflow({
				id: "single.probe",
				input: z.object({ k: z.string() }),
				result: z.object({ out: z.string() }).strict(),
				inferences: {
					gen: defineInference({
						agent: defineAgent({
							name: "gen",
							instructions: "Gen",
							model: syncModel.model,
						}),
						input: z.object({ k: z.string() }),
						prompt: { template: "K={{k}}", vars: { k: (x) => x.k } },
						output: z.object({ out: z.string() }).strict(),
					}),
				},
				build: ({ gen }, { chain }) =>
					chain.andAgent({ id: "gen", inference: gen }),
			}),
		});
		const singleItemPipeline = definePipeline({
			id: "single.pipeline",
			version: 1,
			input: z.object({ k: z.string() }),
			prepareItems: async () => [{ key: "only-1", input: { k: "only-1" } }],
			build: ({ chain }) => chain.andProbe(probe, { id: "stage-1" }),
		});
		const runtime = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
			config: {
				batch: {
					transports: { [mockBatch.id]: mockBatch },
					defaultTransport: mockBatch.id,
					pollIntervalMs: 10,
				},
			},
		});
		try {
			// Even with batch: "detach", 1 single request (< minBatchSize=2) NEVER creates a batch_job or parks!
			const summary = await runPipeline(runtime, singleItemPipeline, {
				datasetRef: "mem",
				kind: "smoke",
				batch: "detach",
			});
			assert.equal(summary.status, "done");
			assert.equal(summary.counts.done, 1);
			assert.equal(mockBatch.counters.submitBatch, 0);
			assert.equal(syncModel.calls.length, 1);
		} finally {
			await runtime.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("10. Dead-PID orphaned running items never deadlock sibling waiting_batch items (while live-PID running items defer background sync)", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-orphan-batch-sync-"));
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;
		const syncModel = createTestSyncModel({
			modelId: "vendor/flash-model",
			provider: "vendor",
			onGenerate: async () => ({ text: JSON.stringify({ out: "sync-ok" }) }),
		});
		const mockBatch = createMockBatchTransport({
			id: "mock-batch",
			pollsBeforeComplete: 0,
			generateResponse: (req) => ({
				json: { out: `batch:${req.customId}` },
			}),
		});
		const makeStageProbe = (id: string) =>
			defineProbe({
				id,
				version: 1,
				workflow: defineWorkflow({
					id,
					input: z.object({ k: z.string() }),
					result: z.object({ out: z.string() }).strict(),
					inferences: {
						gen: defineInference({
							agent: defineAgent({
								name: `${id}-agent`,
								instructions: "Gen",
								model: syncModel.model,
							}),
							input: z.object({ k: z.string() }),
							prompt: { template: "K={{k}}", vars: { k: (x) => x.k } },
							output: z.object({ out: z.string() }).strict(),
						}),
					},
					build: ({ gen }, { chain }) =>
						chain.andAgent({ id: "gen", inference: gen }),
				}),
			});

		const stage1 = makeStageProbe("stage.one");
		const stage2 = makeStageProbe("stage.two");
		const twoStagePipeline = definePipeline({
			id: "orphan.recovery.pipeline",
			version: 1,
			input: z.object({ k: z.string() }),
			prepareItems: async () => [
				{ key: "item-a", input: { k: "item-a" } },
				{ key: "item-b", input: { k: "item-b" } },
				{ key: "item-c", input: { k: "item-c" } },
				{ key: "item-d", input: { k: "item-d" } },
			],
			build: ({ chain }) =>
				chain.andProbe(stage1, { id: "stage-1" }).andProbe(stage2, {
					id: "stage-2",
					adapt: ({ initialInput }) => initialInput,
				}),
		});

		const batchConfig = {
			transports: { [mockBatch.id]: mockBatch },
			defaultTransport: mockBatch.id,
			pollIntervalMs: 10,
		};
		const runtime = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
			config: { batch: batchConfig },
		});
		try {
			const detached = await runPipeline(runtime, twoStagePipeline, {
				datasetRef: "mem",
				kind: "smoke",
				batch: "detach",
			});
			assert.equal(detached.status, "waiting_batch");

			// Poll stage-1 batch to completed WITHOUT resuming yet (0 active batches left)
			await syncPipelineBatches(
				runtime,
				{ [twoStagePipeline.id]: twoStagePipeline },
				{
					pipelineRunId: detached.pipelineRunId,
					resumeWaitingPipelines: false,
				},
			);
			assert.equal(await hasActiveBatches(runtime.client), false);

			// Simulate a crashed reload mid-sync where 2 items entered stage-2 (`running`)
			// while 2 sibling items remained `waiting_batch` on stage-1:
			const runsRows = (
				await runtime.client.execute({
					sql: "SELECT run_id, item_key FROM runs WHERE pipeline_run_id = ? ORDER BY item_key",
					args: [detached.pipelineRunId],
				})
			).rows;
			assert.equal(runsRows.length, 4);
			const orphanRunIds = [
				String(runsRows[0]?.run_id),
				String(runsRows[1]?.run_id),
			];

			await runtime.client.execute({
				sql: "UPDATE pipeline_runs SET status = 'running' WHERE pipeline_run_id = ?",
				args: [detached.pipelineRunId],
			});

			// 1) While a LIVE PID (`process.pid`) holds the execution lease on `orphanRunIds`,
			// `hasPendingBatchSyncWork` MUST defer (`false`) so it never races a live worker:
			const nowIso = new Date().toISOString();
			for (const rid of orphanRunIds) {
				await runtime.client.execute({
					sql: `UPDATE runs
					      SET status = 'running',
					          suspend_json = NULL,
					          restart_claim_pid = ?,
					          restart_claimed_at = ?,
					          restart_claim_token = 'live-lease-token'
					      WHERE run_id = ?`,
					args: [process.pid, nowIso, rid],
				});
				await runtime.client.execute({
					sql: `UPDATE pipeline_stage_results
					      SET status = 'running', suspend_json = NULL
					      WHERE pipeline_run_id = ? AND run_id = ? AND stage_id = 'stage-1'`,
					args: [detached.pipelineRunId, rid],
				});
			}
			assert.equal(
				await hasPendingBatchSyncWork(runtime.client, batchConfig),
				false,
			);

			// 2) Once the owning PID is dead (`999_999_999`), `hasPendingBatchSyncWork` MUST flip
			// immediately to `true` and `syncPipelineBatches` MUST recover BOTH the 2 orphaned items
			// and the 2 waiting_batch siblings without manual `run finalize` intervention!
			for (const rid of orphanRunIds) {
				await runtime.client.execute({
					sql: `UPDATE runs
					      SET restart_claim_pid = 999999999,
					          restart_claim_token = 'dead-lease-token'
					      WHERE run_id = ?`,
					args: [rid],
				});
			}
			assert.equal(
				await hasPendingBatchSyncWork(runtime.client, batchConfig),
				true,
			);

			// Sync pass 1 hydrates stage-1 for all 4 items and submits stage-2's wave batch
			const pass1 = await syncPipelineBatches(
				runtime,
				{ [twoStagePipeline.id]: twoStagePipeline },
				{
					pipelineRunId: detached.pipelineRunId,
					resumeWaitingPipelines: true,
				},
			);
			assert.equal(pass1.resumedPipelines[0]?.resumedItemsCount, 4);
			assert.equal(pass1.resumedPipelines[0]?.status, "waiting_batch");

			// Sync pass 2 polls stage-2's batch and settles all 4 items to `done`!
			const pass2 = await syncPipelineBatches(
				runtime,
				{ [twoStagePipeline.id]: twoStagePipeline },
				{
					pipelineRunId: detached.pipelineRunId,
					resumeWaitingPipelines: true,
				},
			);
			assert.equal(pass2.resumedPipelines[0]?.status, "done");
			assert.equal(pass2.resumedPipelines[0]?.counts.done, 4);
			assert.equal(
				await hasPendingBatchSyncWork(runtime.client, batchConfig),
				false,
			);
		} finally {
			await runtime.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
