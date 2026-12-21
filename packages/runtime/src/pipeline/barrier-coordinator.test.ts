import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
	defineAgent,
	defineInference,
	definePrompt,
	defineWorkflow,
} from "@aqven/patterns";
import { z } from "zod";
import { createMockBatchTransport } from "../batch-engine";
import { defineProbe } from "../builder";
import { createProbeRuntime } from "../runtime";
import { createMockModel } from "../selftest/mock-model";
import {
	definePipeline,
	resumePipelineHitl,
	retryPipelineRun,
	runPipeline,
	syncPipelineBatches,
} from "./index";

const itemInputSchema = z
	.object({ id: z.string(), slow: z.boolean() })
	.strict();
const parsedSchema = z
	.object({ id: z.string(), text: z.string(), slow: z.boolean() })
	.strict();
const llmOutSchema = z.object({ summary: z.string() }).strict();

function makeBatchProbe(probeId: string, modelId = "mock/batch-model") {
	const agent = defineAgent({
		name: `${probeId}-agent`,
		model: createMockModel({ modelId }) as never,
		instructions: "Return structured summary.",
	});
	const inf = defineInference({
		agent,
		input: z.object({ text: z.string() }).strict(),
		prompt: definePrompt({
			template: "Summarize: {{text}}",
			vars: { text: (x: { text: string }) => x.text },
		}),
		output: llmOutSchema,
	});
	const wf = defineWorkflow({
		id: probeId,
		name: probeId,
		input: parsedSchema,
		result: z.object({ id: z.string(), summary: z.string() }).strict(),
		inferences: { inf },
		build: (deps, { chain }) =>
			chain
				.andAgent({
					id: "call-llm",
					inference: deps.inf,
					input: ({ data }) => ({ text: data.text }),
				})
				.andThen({
					id: "pack",
					execute: ({ data, initialInput }) => ({
						id: initialInput.id,
						summary: data.summary,
					}),
				}),
	});
	return defineProbe({
		id: probeId,
		version: 1,
		workflow: wf,
		evaluate: ({ check }) => ({ checks: [check.attempts()] }),
	});
}

test("1. Bounded pre-barrier sync concurrency (workflows.maxInFlight) + auto andBarrier coalesces full cohort into 1 batch job", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-barrier-window-"));
	try {
		let activeSync = 0;
		let peakSync = 0;

		const collectWf = defineWorkflow({
			id: "sync.collect",
			name: "sync.collect",
			input: itemInputSchema,
			result: parsedSchema,
			inferences: {},
			build: (_deps, { chain }) =>
				chain.andThen({
					id: "crawl",
					execute: async ({ data }) => {
						activeSync += 1;
						peakSync = Math.max(peakSync, activeSync);
						await new Promise((r) => setTimeout(r, data.slow ? 35 : 5));
						activeSync -= 1;
						return {
							id: data.id,
							text: `content-${data.id}`,
							slow: data.slow,
						};
					},
				}),
		});
		const collectProbe = defineProbe({
			id: "sync.collect",
			version: 1,
			workflow: collectWf,
			evaluate: ({ check }) => ({ checks: [check.attempts()] }),
		});
		const extractProbe = makeBatchProbe("batch.extract");

		const pipeline = definePipeline({
			id: "test.bounded-barrier",
			version: 1,
			input: itemInputSchema,
			prepareItems: async () =>
				Array.from({ length: 12 }, (_, idx) => ({
					key: `item-${String(idx + 1).padStart(2, "0")}`,
					input: { id: `item-${idx + 1}`, slow: idx % 2 === 0 },
				})),
			build: ({ chain }) =>
				chain
					.andProbe(collectProbe, { id: "collect", batch: false })
					.andBarrier({ id: "after-collect", mode: "auto" })
					.andProbe(extractProbe, { id: "extract" }),
		});

		const transport = createMockBatchTransport({ pollsBeforeComplete: 0 });
		const runtime = await createProbeRuntime({
			dbUrl: `file:${path.join(dir, "platform.db")}`,
			blobsDir: path.join(dir, "blobs"),
			modelFactory: (modelId) => createMockModel({ modelId }) as never,
			config: {
				workflows: { maxInFlight: 3 },
				batch: {
					transports: { [transport.id]: transport },
					defaultTransport: transport.id,
					minBatchSize: 2,
					pollIntervalMs: 15,
				},
			},
		});

		try {
			const detached = await runPipeline(runtime, pipeline, {
				datasetRef: "mem:12",
				kind: "full",
				force: true,
				batch: "detach",
				batchTransportOverride: transport,
			});

			assert.ok(
				peakSync <= 3,
				`Expected Stage 1 concurrency <= 3 (workflows.maxInFlight), got ${peakSync}`,
			);
			assert.equal(detached.status, "waiting_batch");

			const jobs = (
				await runtime.client.execute({
					sql: "SELECT stage_id, total_requests FROM batch_jobs WHERE pipeline_run_id = ?",
					args: [detached.pipelineRunId],
				})
			).rows;
			assert.equal(
				jobs.length,
				1,
				"All 12 staggered items must converge at after-collect and submit exactly 1 batch job",
			);
			assert.equal(Number(jobs[0]?.total_requests), 12);

			const doneSync = await syncPipelineBatches(runtime, [pipeline], {
				pipelineRunId: detached.pipelineRunId,
				batchTransportOverride: transport,
			});
			assert.equal(doneSync.resumedPipelines[0]?.status, "done");
			assert.equal(doneSync.resumedPipelines[0]?.counts.done, 12);
		} finally {
			await runtime.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("2. Operator andBreakpoint pauses cohort, merges retried failed items at breakpoint, and Continue submits 1 full batch wave", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-breakpoint-"));
	try {
		let failOnce = true;
		const collectWf = defineWorkflow({
			id: "bp.collect",
			name: "bp.collect",
			input: itemInputSchema,
			result: parsedSchema,
			inferences: {},
			build: (_deps, { chain }) =>
				chain.andThen({
					id: "crawl",
					execute: async ({ data }) => {
						if (data.id === "item-3" && failOnce) {
							failOnce = false;
							throw new Error("transient crawl timeout");
						}
						return { id: data.id, text: `doc-${data.id}`, slow: data.slow };
					},
				}),
		});
		const collectProbe = defineProbe({
			id: "bp.collect",
			version: 1,
			workflow: collectWf,
			evaluate: ({ check }) => ({ checks: [check.attempts()] }),
		});
		const extractProbe = makeBatchProbe("bp.extract");

		const pipeline = definePipeline({
			id: "test.breakpoint",
			version: 1,
			input: itemInputSchema,
			prepareItems: async () =>
				Array.from({ length: 6 }, (_, idx) => ({
					key: `item-${idx + 1}`,
					input: { id: `item-${idx + 1}`, slow: false },
				})),
			build: ({ chain }) =>
				chain
					.andProbe(collectProbe, { id: "collect", batch: false })
					.andBreakpoint({ id: "inspect-collected" })
					.andProbe(extractProbe, { id: "extract" }),
		});

		const transport = createMockBatchTransport({ pollsBeforeComplete: 0 });
		const runtime = await createProbeRuntime({
			dbUrl: `file:${path.join(dir, "platform.db")}`,
			blobsDir: path.join(dir, "blobs"),
			modelFactory: (modelId) => createMockModel({ modelId }) as never,
			config: {
				workflows: { maxInFlight: 2 },
				batch: {
					transports: { [transport.id]: transport },
					defaultTransport: transport.id,
					minBatchSize: 2,
					pollIntervalMs: 10,
				},
			},
		});

		try {
			const first = await runPipeline(runtime, pipeline, {
				datasetRef: "mem:6",
				kind: "full",
				force: true,
				batch: "detach",
				batchTransportOverride: transport,
			});
			assert.equal(first.status, "suspended");
			assert.equal(first.counts.suspended, 5);
			assert.equal(first.counts.error, 1);

			// Retry the 1 failed item -> it finishes collect and joins the other 5 at the breakpoint!
			const retried = await retryPipelineRun(runtime, pipeline, {
				pipelineRunId: first.pipelineRunId,
				batchTransportOverride: transport,
			});
			assert.equal(retried.status, "suspended");
			assert.equal(retried.counts.suspended, 6);
			assert.equal(retried.counts.error, 0);

			// Operator clicks Continue -> all 6 items cross the breakpoint together and submit 1 batch job!
			const resumed = await resumePipelineHitl(runtime, pipeline, {
				pipelineRunId: first.pipelineRunId,
				action: "continue",
				batchTransportOverride: transport,
			});
			assert.equal(resumed.status, "waiting_batch");

			const jobs = (
				await runtime.client.execute({
					sql: "SELECT total_requests FROM batch_jobs WHERE pipeline_run_id = ?",
					args: [first.pipelineRunId],
				})
			).rows;
			assert.equal(jobs.length, 1);
			assert.equal(Number(jobs[0]?.total_requests), 6);

			const settled = await syncPipelineBatches(runtime, [pipeline], {
				pipelineRunId: first.pipelineRunId,
				batchTransportOverride: transport,
			});
			assert.equal(settled.resumedPipelines[0]?.status, "done");
			assert.equal(settled.resumedPipelines[0]?.counts.done, 6);
		} finally {
			await runtime.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("3. Default stageBarrier='batch' holds fast items before Stage 3 while slow items finish Stage 2 Round 2 in --batch-detach", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-stage-barrier-"));
	try {
		const agent = defineAgent({
			name: "multi-round-agent",
			model: createMockModel({ modelId: "mock/multi" }) as never,
			instructions: "Return structured summary.",
		});
		const round1Inf = defineInference({
			agent,
			input: z.object({ text: z.string() }).strict(),
			prompt: definePrompt({
				template: "Round 1: {{text}}",
				vars: { text: (x: { text: string }) => x.text },
			}),
			output: llmOutSchema,
		});
		const round2Inf = defineInference({
			agent,
			input: z.object({ text: z.string() }).strict(),
			prompt: definePrompt({
				template: "Round 2 critic: {{text}}",
				vars: { text: (x: { text: string }) => x.text },
			}),
			output: llmOutSchema,
		});

		// Slow items perform 2 sequential LLM calls inside `prepare` (2 batch waves),
		// while fast items perform only 1 LLM call (1 batch wave).
		const prepareWf = defineWorkflow({
			id: "multi.prepare",
			name: "multi.prepare",
			input: parsedSchema,
			result: parsedSchema,
			inferences: { round1Inf, round2Inf },
			build: (deps, { chain }) =>
				chain
					.andAgent({
						id: "r1",
						inference: deps.round1Inf,
						input: ({ data }) => ({ text: data.text }),
					})
					.andThen({
						id: "maybe-r2",
						execute: async ({ data, initialInput }) => {
							const afterR1 = {
								id: initialInput.id,
								text: `${initialInput.text}:${data.summary}`,
								slow: initialInput.slow,
							};
							if (!initialInput.slow) return afterR1;
							const r2 = await deps.round2Inf.run({ text: afterR1.text });
							return {
								...afterR1,
								text: `${afterR1.text}:r2:${r2.summary}`,
							};
						},
					}),
		});
		const prepareProbe = defineProbe({
			id: "multi.prepare",
			version: 1,
			workflow: prepareWf,
			evaluate: ({ check }) => ({ checks: [check.attempts()] }),
		});
		const groupProbe = makeBatchProbe("downstream.group");

		const pipeline = definePipeline({
			id: "test.stage-barrier",
			version: 1,
			input: parsedSchema,
			prepareItems: async () =>
				Array.from({ length: 8 }, (_, idx) => ({
					key: `item-${idx + 1}`,
					input: {
						id: `item-${idx + 1}`,
						text: `seed-${idx + 1}`,
						slow: idx >= 5, // 5 fast items, 3 slow items
					},
				})),
			build: ({ chain }) =>
				chain
					.andProbe(prepareProbe, { id: "prepare" })
					.andProbe(groupProbe, { id: "group" }),
		});

		const transport = createMockBatchTransport({ pollsBeforeComplete: 0 });
		const runtime = await createProbeRuntime({
			dbUrl: `file:${path.join(dir, "platform.db")}`,
			blobsDir: path.join(dir, "blobs"),
			modelFactory: (modelId) => createMockModel({ modelId }) as never,
			config: {
				batch: {
					transports: { [transport.id]: transport },
					defaultTransport: transport.id,
					minBatchSize: 2,
					pollIntervalMs: 10,
				},
			},
		});

		try {
			// Wave 1: all 8 items submit `prepare` Round 1
			const wave1 = await runPipeline(runtime, pipeline, {
				datasetRef: "mem:8",
				kind: "full",
				force: true,
				batch: "detach",
				batchTransportOverride: transport,
			});
			assert.equal(wave1.status, "waiting_batch");

			// Sync #1: 5 fast items finish `prepare`, 3 slow items submit `prepare` Round 2!
			// Because `stageBarrier: "batch"` is default, the 5 fast items MUST wait for the 3 slow items
			// instead of submitting a fragmented 5-item `group` batch early!
			const sync1 = await syncPipelineBatches(runtime, [pipeline], {
				pipelineRunId: wave1.pipelineRunId,
				batchTransportOverride: transport,
			});
			assert.equal(sync1.resumedPipelines[0]?.status, "waiting_batch");

			const groupJobsAfterSync1 = (
				await runtime.client.execute({
					sql: "SELECT total_requests FROM batch_jobs WHERE pipeline_run_id = ? AND stage_id = 'group'",
					args: [wave1.pipelineRunId],
				})
			).rows;
			assert.equal(
				groupJobsAfterSync1.length,
				0,
				"Fast items must NOT launch downstream 'group' batch while slow items are still on 'prepare' Wave 2",
			);

			// Sync #2: 3 slow items finish `prepare` Round 2 and join the 5 fast items -> 1 single 8-item `group` batch!
			const sync2 = await syncPipelineBatches(runtime, [pipeline], {
				pipelineRunId: wave1.pipelineRunId,
				batchTransportOverride: transport,
			});
			assert.equal(sync2.resumedPipelines[0]?.status, "waiting_batch");

			const groupJobsAfterSync2 = (
				await runtime.client.execute({
					sql: "SELECT total_requests FROM batch_jobs WHERE pipeline_run_id = ? AND stage_id = 'group'",
					args: [wave1.pipelineRunId],
				})
			).rows;
			assert.equal(groupJobsAfterSync2.length, 1);
			assert.equal(
				Number(groupJobsAfterSync2[0]?.total_requests),
				8,
				"All 8 items (5 fast + 3 slow) must coalesce into one 8-request batch on Stage 'group'",
			);

			// Sync #3: `group` batch completes -> all 8 items done!
			const sync3 = await syncPipelineBatches(runtime, [pipeline], {
				pipelineRunId: wave1.pipelineRunId,
				batchTransportOverride: transport,
			});
			assert.equal(sync3.resumedPipelines[0]?.status, "done");
			assert.equal(sync3.resumedPipelines[0]?.counts.done, 8);
		} finally {
			await runtime.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("4. In-place resumePipelineRunId after inserting andBarrier preserves completed Stage 1 checkpoints and merges retried + unstarted items into 1 batch wave", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-barrier-resume-"));
	try {
		const collectCalls = new Map<string, number>();
		let failMidRun = true;

		const collectProbe = defineProbe({
			id: "res.collect",
			version: 1,
			workflow: defineWorkflow({
				id: "res.collect",
				name: "res.collect",
				input: itemInputSchema,
				result: parsedSchema,
				inferences: {},
				build: (_deps, { chain }) =>
					chain.andThen({
						id: "crawl",
						execute: async ({ data }) => {
							collectCalls.set(data.id, (collectCalls.get(data.id) ?? 0) + 1);
							if (failMidRun && data.id === "item-3") {
								throw new Error("interrupted crawl");
							}
							return {
								id: data.id,
								text: `collected-${data.id}`,
								slow: false,
							};
						},
					}),
			}),
			evaluate: ({ check }) => ({ checks: [check.attempts()] }),
		});
		const extractProbe = defineProbe({
			id: "res.extract",
			version: 1,
			workflow: defineWorkflow({
				id: "res.extract",
				name: "res.extract",
				input: parsedSchema,
				result: z.object({ id: z.string(), summary: z.string() }).strict(),
				inferences: {
					inf: defineInference({
						agent: defineAgent({
							name: "res-extract-agent",
							model: createMockModel({ modelId: "mock/batch-model" }) as never,
							instructions: "Return structured summary.",
						}),
						input: z.object({ text: z.string() }).strict(),
						prompt: definePrompt({
							template: "Summarize: {{text}}",
							vars: { text: (x: { text: string }) => x.text },
						}),
						output: llmOutSchema,
					}),
				},
				build: (deps, { chain }) =>
					chain
						.andThen({
							id: "guard",
							execute: ({ data }) => {
								if (failMidRun && data.id === "item-1") {
									throw new Error("worker stopped before extract");
								}
								return data;
							},
						})
						.andAgent({
							id: "call-llm",
							inference: deps.inf,
							input: ({ data }) => ({ text: data.text }),
						})
						.andThen({
							id: "pack",
							execute: ({ data, initialInput }) => ({
								id: initialInput.id,
								summary: data.summary,
							}),
						}),
			}),
			evaluate: ({ check }) => ({ checks: [check.attempts()] }),
		});

		const pipelineV1 = definePipeline({
			id: "test.resume-barrier",
			version: 1,
			input: itemInputSchema,
			execution: { mode: "fail_fast" },
			prepareItems: async () =>
				Array.from({ length: 6 }, (_, idx) => ({
					key: `item-${idx + 1}`,
					input: { id: `item-${idx + 1}`, slow: false },
				})),
			build: ({ chain }) =>
				chain
					.andProbe(collectProbe, { id: "collect", batch: false })
					.andProbe(extractProbe, { id: "extract" }),
		});

		const pipelineV2WithBarrier = definePipeline({
			id: "test.resume-barrier",
			version: 2,
			input: itemInputSchema,
			execution: { mode: "settle" },
			prepareItems: async () =>
				Array.from({ length: 6 }, (_, idx) => ({
					key: `item-${idx + 1}`,
					input: { id: `item-${idx + 1}`, slow: false },
				})),
			build: ({ chain }) =>
				chain
					.andProbe(collectProbe, { id: "collect", batch: false })
					.andBarrier({ id: "after-collect", mode: "auto" })
					.andProbe(extractProbe, { id: "extract" }),
		});

		const transport = createMockBatchTransport({ pollsBeforeComplete: 0 });
		const runtime = await createProbeRuntime({
			dbUrl: `file:${path.join(dir, "platform.db")}`,
			blobsDir: path.join(dir, "blobs"),
			modelFactory: (modelId) => createMockModel({ modelId }) as never,
			config: {
				workflows: { maxInFlight: 2 },
				batch: {
					transports: { [transport.id]: transport },
					defaultTransport: transport.id,
					minBatchSize: 2,
					pollIntervalMs: 10,
				},
			},
		});

		try {
			// Initial partial run: item-1 finishes `collect` and aborts at `extract` entry; item-3 fails on `collect`
			const initial = await runPipeline(runtime, pipelineV1, {
				datasetRef: "mem:6",
				kind: "full",
				only: ["item-1", "item-3"],
				force: true,
				batch: "detach",
				batchTransportOverride: transport,
			});

			// Now resume the ENTIRE 6-item campaign using `pipelineV2WithBarrier` (with `.andBarrier("after-collect")` inserted!)
			failMidRun = false;
			const resumed = await runPipeline(runtime, pipelineV2WithBarrier, {
				datasetRef: "mem:6",
				kind: "full",
				force: true,
				batch: "detach",
				resumePipelineRunId: initial.pipelineRunId,
				batchTransportOverride: transport,
			});
			assert.equal(resumed.status, "waiting_batch");

			// `item-1` MUST NOT have re-run `collect` (preserved checkpoint!), while all 6 items converged into 1 batch!
			assert.equal(
				collectCalls.get("item-1"),
				1,
				"Completed Stage 1 checkpoint on item-1 must not re-run after inserting andBarrier",
			);

			const jobs = (
				await runtime.client.execute({
					sql: "SELECT total_requests FROM batch_jobs WHERE pipeline_run_id = ?",
					args: [initial.pipelineRunId],
				})
			).rows;
			assert.equal(
				jobs.length,
				1,
				"Recovered items + newly started items must converge at after-collect into 1 unified 6-item batch",
			);
			assert.equal(Number(jobs[0]?.total_requests), 6);

			const settled = await syncPipelineBatches(
				runtime,
				[pipelineV2WithBarrier],
				{
					pipelineRunId: initial.pipelineRunId,
					batchTransportOverride: transport,
				},
			);
			assert.equal(settled.resumedPipelines[0]?.status, "done");
			assert.equal(settled.resumedPipelines[0]?.counts.done, 6);
		} finally {
			await runtime.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("6. Multi-shard andForEach batch stage bypasses live waitForBackpressure IPC so all shards across all items coalesce into Wave 1", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-foreach-wave-coalesce-"));
	try {
		const shardInputSchema = z
			.object({
				id: z.string(),
				shards: z.array(z.string()),
			})
			.strict();
		const shardStageOutSchema = z
			.object({
				summaries: z.array(z.string()),
			})
			.strict();

		const agent = defineAgent({
			name: "shard-batch-agent",
			model: createMockModel({ modelId: "mock/shard-batch" }) as never,
			instructions: "Summarize shard.",
		});
		const shardInf = defineInference({
			agent,
			input: z.object({ text: z.string() }).strict(),
			prompt: definePrompt({
				template: "Shard: {{text}}",
				vars: { text: (x: { text: string }) => x.text },
			}),
			output: llmOutSchema,
		});

		const shardedExtractProbe = defineProbe({
			id: "test.sharded-extract",
			version: 1,
			workflow: defineWorkflow({
				id: "test.sharded-extract",
				input: shardInputSchema,
				result: shardStageOutSchema,
				inferences: { shardInf },
				build: (deps, { chain }) =>
					chain
						.andForEach({
							id: "extract-shards",
							items: ({ data }) => data.shards,
							itemKey: (shard, idx) => `shard-${idx}-${shard}`,
							containment: "collect",
							step: {
								id: "extract-shard-item",
								execute: async ({ data: shard }) => {
									const out = await deps.shardInf.run({ text: shard });
									return out.summary;
								},
							},
						})
						.andThen({
							id: "reduce-shards",
							execute: ({ data }) => ({
								summaries: (data as Array<{ status: string; output?: string }>)
									.filter((r) => r.status === "ok" && r.output !== undefined)
									.map((r) => r.output as string),
							}),
						}),
			}),
		});

		const pipeline = definePipeline({
			id: "test.sharded-batch-coalesce",
			version: 1,
			input: shardInputSchema,
			result: shardStageOutSchema,
			prepareItems: async () =>
				Array.from({ length: 10 }, (_, itemIdx) => ({
					key: `item-${itemIdx + 1}`,
					input: {
						id: `item-${itemIdx + 1}`,
						shards: Array.from(
							{ length: 8 },
							(__, sIdx) => `i${itemIdx + 1}-s${sIdx + 1}`,
						),
					},
				})),
			build: ({ chain }) =>
				chain.andProbe(shardedExtractProbe, { id: "extract" }),
		});

		let backpressureCallsDuringBatch = 0;
		const slowIpcQueue = {
			acquireSlot: async () => ({
				leaseId: "l-1",
				queueWaitMs: 0,
				maxQuotaWaitMs: 60_000,
				release: () => {},
			}),
			runWithSlot: async <T>(
				_key: string,
				_opts: unknown,
				fn: (lease: {
					leaseId: string;
					queueWaitMs: number;
					maxQuotaWaitMs: number;
					release: () => void;
				}) => Promise<T>,
			) =>
				fn({
					leaseId: "l-1",
					queueWaitMs: 0,
					maxQuotaWaitMs: 60_000,
					release: () => {},
				}),
			reportRateLimit: () => 0,
			waitForBackpressure: async () => {
				backpressureCallsDuringBatch += 1;
				await new Promise((r) => setTimeout(r, 12));
			},
			maxQuotaWaitMsOf: () => 60_000,
			detailedStats: () => [],
		};

		const transport = createMockBatchTransport({ pollsBeforeComplete: 0 });
		const runtime = await createProbeRuntime({
			dbUrl: `file:${path.join(dir, "platform.db")}`,
			blobsDir: path.join(dir, "blobs"),
			llmQueue: slowIpcQueue,
			modelFactory: (modelId) => createMockModel({ modelId }) as never,
			config: {
				batch: {
					transports: { [transport.id]: transport },
					defaultTransport: transport.id,
					minBatchSize: 2,
					pollIntervalMs: 10,
				},
			},
		});

		try {
			const detached = await runPipeline(runtime, pipeline, {
				datasetRef: "mem:10x8",
				kind: "full",
				force: true,
				batch: "detach",
				batchTransportOverride: transport,
			});
			assert.equal(detached.status, "waiting_batch");
			assert.equal(
				backpressureCallsDuringBatch,
				0,
				"Batch wave collection must bypass live LlmQueue backpressure IPC",
			);

			const jobs = (
				await runtime.client.execute({
					sql: "SELECT wave_index, total_requests FROM batch_jobs WHERE pipeline_run_id = ?",
					args: [detached.pipelineRunId],
				})
			).rows;
			assert.equal(
				jobs.length,
				1,
				"All 10 items x 8 shards (80 requests) must coalesce into 1 single Wave 1 batch job",
			);
			assert.equal(Number(jobs[0]?.wave_index), 1);
			assert.equal(Number(jobs[0]?.total_requests), 80);

			const settled = await syncPipelineBatches(runtime, [pipeline], {
				pipelineRunId: detached.pipelineRunId,
				batchTransportOverride: transport,
			});
			assert.equal(settled.resumedPipelines[0]?.status, "done");
			assert.equal(settled.resumedPipelines[0]?.counts.done, 10);
		} finally {
			await runtime.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
