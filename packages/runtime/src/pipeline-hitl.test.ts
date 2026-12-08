import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { defineInference, definePrompt, defineWorkflow } from "@aqven/patterns";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import { orderStepsByParentRowTree } from "./api/runs";
import {
	DEFAULT_MOCK_BATCH_CAPABILITIES,
	convertCallOptionsToBatchRequest,
	createMockBatchTransport,
} from "./batch-engine";
import { defineProbe } from "./builder";
import { resolveWorkflowMaxInFlight } from "./config";
import {
	OPERATOR_GUIDANCE_MARKER,
	withOperatorGuidance,
} from "./operator-guidance";
import {
	definePipeline,
	resumePipelineHitl,
	runPipeline,
	validatePipelineDefinition,
} from "./pipeline";
import { createProbeRuntime } from "./runtime";

test("standalone probe HITL suspend/resume preserves step status=suspended (including collect containment) and completes on resumeHitlProbe", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-hitl-probe-"));
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;
		const wf = defineWorkflow({
			id: "hitl.gate",
			input: z.object({ blocked: z.boolean(), text: z.string() }),
			result: z.object({ finalText: z.string(), resolution: z.string() }),
			suspendSchema: z.object({
				reasonCode: z.string(),
				availableActions: z.array(z.string()),
			}),
			resumeSchema: z.object({
				action: z.enum(["approve", "fallback"]),
			}),
			inferences: {},
			build: (_deps, { chain }) =>
				chain
					.andThen({
						id: "gate",
						execute: async ({ data, resumeData, suspend }) => {
							if (data.blocked && !resumeData) {
								return await suspend("Site blocked by firewall", {
									reasonCode: "crawl_blocked",
									availableActions: ["approve", "fallback"],
								});
							}
							const act = resumeData?.action ?? "direct";
							return {
								text: act === "fallback" ? "fallback-content" : data.text,
								resolution: act,
							};
						},
					})
					.andThen({
						id: "finalize",
						execute: async ({ data }) => {
							const unwrapped =
								data &&
								typeof data === "object" &&
								"output" in data &&
								data.output
									? (data.output as { text: string; resolution: string })
									: (data as unknown as { text: string; resolution: string });
							return {
								finalText: unwrapped.text.toUpperCase(),
								resolution: unwrapped.resolution,
							};
						},
					}),
		});

		const probe = defineProbe({
			id: "hitl.gate",
			version: 1,
			workflow: wf,
			prepareInput: async () => ({ blocked: true, text: "hello" }),
			evaluate: ({ check, metric }) => ({
				checks: [
					check.everyItem({
						name: "non_empty_final",
						items: ({ result }) => [result],
						key: () => "0",
						where: (r) => r.finalText.length > 0,
					}),
				],
				metrics: [
					metric.scalar({
						name: "chars",
						primary: true,
						value: ({ result }) => result.finalText.length,
					}),
				],
			}),
		});

		const runtime = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
		});
		try {
			const first = await runtime.runProbe(probe, {
				datasetRef: "mem",
				kind: "smoke",
			});
			assert.equal(first.status, "suspended");
			assert.equal(first.suspension?.reasonCode, "crawl_blocked");
			assert.deepEqual(first.suspension?.availableActions, [
				"approve",
				"fallback",
			]);

			const stepRows = await runtime.client.execute({
				sql: "SELECT step_id, status FROM steps WHERE run_id = ?",
				args: [first.runId],
			});
			assert.equal(
				stepRows.rows.some(
					(r) => r.step_id === "gate" && r.status === "suspended",
				),
				true,
			);

			const resumed = await runtime.resumeHitlProbe(probe, {
				runId: first.runId,
				action: "fallback",
			});
			assert.equal(resumed.status, "done");

			const art = (await runtime.journal.getArtifact(
				first.runId,
				"result",
			)) as { finalText: string; resolution: string };
			assert.equal(art.finalText, "FALLBACK-CONTENT");
			assert.equal(art.resolution, "fallback");
		} finally {
			await runtime.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("definePipeline runs settle mode across items, persists per-stage checks/metrics, enforces onCheckFail=block, supports nested pipelines & parallel branches, and bulk-resumes HITL", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-pipeline-e2e-"));
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;
		let stage3ExecutionsForBlockedItem = 0;

		const collectProbe = defineProbe({
			id: "stage.collect",
			version: 1,
			workflow: defineWorkflow({
				id: "stage.collect",
				input: z.object({
					id: z.string(),
					blocked: z.boolean(),
					poisonStage2: z.boolean(),
					hasImages: z.boolean(),
				}),
				result: z.object({
					id: z.string(),
					pagesCount: z.number(),
					poisonStage2: z.boolean(),
					hasImages: z.boolean(),
				}),
				inferences: {},
				build: (_deps, { chain }) =>
					chain.andThen({
						id: "fetch",
						execute: async ({ data, resumeData, suspend }) => {
							const act = (resumeData as { action?: string } | undefined)
								?.action;
							if (data.blocked && !act) {
								return await suspend(`Blocked on ${data.id}`, {
									reasonCode: "crawl_blocked",
									availableActions: ["proceed_reviews_only", "skip_item"],
								});
							}
							return {
								id: data.id,
								pagesCount: act === "proceed_reviews_only" ? 5 : 20,
								poisonStage2: data.poisonStage2,
								hasImages: data.hasImages,
							};
						},
					}),
			}),
			evaluate: ({ check, metric }) => ({
				checks: [
					check.everyItem({
						name: "has_pages",
						items: ({ result }) => [result],
						key: (r) => r.id,
						where: (r) => r.pagesCount > 0,
					}),
				],
				metrics: [
					metric.scalar({
						name: "pages_count",
						primary: true,
						unit: "count",
						polarity: "higher",
						value: ({ result }) => result.pagesCount,
					}),
				],
			}),
		});

		const extractProbe = defineProbe({
			id: "stage.extract",
			version: 1,
			workflow: defineWorkflow({
				id: "stage.extract",
				input: z.object({
					id: z.string(),
					pagesCount: z.number(),
					poisonStage2: z.boolean(),
					hasImages: z.boolean(),
				}),
				result: z.object({
					id: z.string(),
					zonesCount: z.number(),
					hasImages: z.boolean(),
				}),
				inferences: {},
				build: (_deps, { chain }) =>
					chain.andThen({
						id: "extract",
						execute: async ({ data }) => ({
							id: data.id,
							zonesCount: data.poisonStage2 ? 0 : data.pagesCount * 2,
							hasImages: data.hasImages,
						}),
					}),
			}),
			evaluate: ({ check, metric }) => ({
				checks: [
					check.everyItem({
						name: "nonzero_zones",
						items: ({ result }) => [result],
						key: (r) => r.id,
						where: (r) => r.zonesCount > 0,
					}),
				],
				metrics: [
					metric.scalar({
						name: "zones_count",
						primary: true,
						unit: "count",
						polarity: "higher",
						value: ({ result }) => result.zonesCount,
					}),
				],
			}),
		});

		const imagesProbe = defineProbe({
			id: "stage.images",
			version: 1,
			workflow: defineWorkflow({
				id: "stage.images",
				input: z.object({ id: z.string(), zonesCount: z.number() }),
				result: z.object({ assignedImages: z.number() }),
				inferences: {},
				build: (_deps, { chain }) =>
					chain.andThen({
						id: "assign",
						execute: async ({ data }) => ({
							assignedImages: data.zonesCount * 3,
						}),
					}),
			}),
			evaluate: ({ metric }) => ({
				metrics: [
					metric.scalar({
						name: "assigned_images",
						primary: true,
						value: ({ result }) => result.assignedImages,
					}),
				],
			}),
		});

		const servicesProbe = defineProbe({
			id: "stage.services",
			version: 1,
			workflow: defineWorkflow({
				id: "stage.services",
				input: z.object({
					id: z.string(),
					zonesCount: z.number(),
					hasImages: z.boolean(),
				}),
				result: z.object({ servicesCount: z.number() }),
				inferences: {},
				build: (_deps, { chain }) =>
					chain.andThen({
						id: "svc",
						execute: async ({ data }) => {
							if (data.id === "item-poison") {
								stage3ExecutionsForBlockedItem += 1;
							}
							return { servicesCount: data.zonesCount + 10 };
						},
					}),
			}),
			evaluate: ({ metric }) => ({
				metrics: [
					metric.scalar({
						name: "services_count",
						primary: true,
						value: ({ result }) => result.servicesCount,
					}),
				],
			}),
		});

		const nestedServicesPipeline = definePipeline({
			id: "sub.services",
			version: 1,
			input: z.object({
				id: z.string(),
				zonesCount: z.number(),
				hasImages: z.boolean(),
			}),
			build: ({ chain }) => chain.andProbe(servicesProbe),
		});

		const cardPipeline = definePipeline({
			id: "demo.card",
			name: "Demo Card Pipeline",
			version: 1,
			input: z.object({
				id: z.string(),
				blocked: z.boolean(),
				poisonStage2: z.boolean(),
				hasImages: z.boolean(),
			}),
			prepareItems: async () => [
				{
					key: "item-healthy",
					label: "Healthy Site",
					input: {
						id: "item-healthy",
						blocked: false,
						poisonStage2: false,
						hasImages: true,
					},
				},
				{
					key: "item-blocked",
					label: "Blocked Site",
					input: {
						id: "item-blocked",
						blocked: true,
						poisonStage2: false,
						hasImages: false,
					},
				},
				{
					key: "item-poison",
					label: "Broken Stage 2 Site",
					input: {
						id: "item-poison",
						blocked: false,
						poisonStage2: true,
						hasImages: true,
					},
				},
			],
			execution: {
				mode: "settle",
				onCheckFail: "block",
			},
			build: ({ chain }) =>
				chain
					// Zero-glue chaining: output of stage.collect matches input of stage.extract!
					.andProbe(collectProbe)
					.andProbe(extractProbe)
					.andAll({
						id: "enrich",
						branches: {
							images: (b) =>
								b.andProbe(imagesProbe, {
									when: ({ data }) => data.hasImages,
									adapt: ({ data }) => ({
										id: data.id,
										zonesCount: data.zonesCount,
									}),
								}),
							services: (b) => b.andPipeline(nestedServicesPipeline),
						},
					})
					.andThen({
						id: "assemble",
						execute: ({ data, steps }) => ({
							id: steps["stage.collect"].id,
							zonesCount: steps["stage.extract"].zonesCount,
							assignedImages: data.images?.assignedImages ?? 0,
							servicesCount: data.services.servicesCount,
						}),
					}),
		});

		const validation = validatePipelineDefinition(cardPipeline);
		assert.equal(validation.valid, true);
		assert.equal(cardPipeline.graph.nodes.length, 5);

		const runtime = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
		});
		try {
			const campaign = await runPipeline(runtime, cardPipeline, {
				datasetRef: "demo.json",
				kind: "smoke",
			});

			assert.equal(campaign.status, "suspended");
			assert.equal(campaign.counts.done, 1);
			assert.equal(campaign.counts.suspended, 1);
			assert.equal(campaign.counts.error, 1);
			// Stage 3 NEVER ran for item-poison because onCheckFail="block" halted it at stage.extract!
			assert.equal(stage3ExecutionsForBlockedItem, 0);

			// Bulk-resume suspended crawl_blocked items with proceed_reviews_only!
			const resumed = await resumePipelineHitl(runtime, cardPipeline, {
				pipelineRunId: campaign.pipelineRunId,
				stageId: "stage.collect",
				reasonCode: "crawl_blocked",
				action: "proceed_reviews_only",
			});
			assert.equal(resumed.matchedCount, 1);
			assert.equal(resumed.counts.done, 2);
			assert.equal(resumed.counts.suspended, 0);
			assert.equal(resumed.counts.error, 1);

			// Verify per-stage metrics & skipped conditional branch in pipeline_stage_results
			const stageRows = await runtime.client.execute({
				sql: `SELECT item_key, stage_id, status, checks_json, metrics_json
				      FROM pipeline_stage_results
				      WHERE pipeline_run_id = ?
				      ORDER BY item_key, stage_id`,
				args: [campaign.pipelineRunId],
			});
			const byItemStage = new Map(
				stageRows.rows.map((r) => [
					`${String(r.item_key)}::${String(r.stage_id)}`,
					r,
				]),
			);
			assert.equal(
				byItemStage.get("item-healthy::stage.collect")?.status,
				"done",
			);
			assert.equal(
				byItemStage.get("item-blocked::stage.images")?.status,
				"skipped",
			);
			assert.equal(
				byItemStage.get("item-blocked::sub.services/stage.services")?.status,
				"done",
			);
			assert.equal(
				byItemStage.get("item-poison::stage.extract")?.status,
				"blocked",
			);
			assert.equal(
				byItemStage.has("item-poison::sub.services/stage.services"),
				false,
			);
		} finally {
			await runtime.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("onCheckFail=suspend pauses after stage evaluate and resumes on action=continue with 0 stage re-executions", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-pipeline-check-hitl-"));
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;
		let stage1Calls = 0;

		const flakyCheckProbe = defineProbe({
			id: "stage.one",
			version: 1,
			workflow: defineWorkflow({
				id: "stage.one",
				input: z.object({ value: z.number() }),
				result: z.object({ doubled: z.number() }),
				inferences: {},
				build: (_deps, { chain }) =>
					chain.andThen({
						id: "double",
						execute: async ({ data }) => {
							stage1Calls += 1;
							return { doubled: data.value * 2 };
						},
					}),
			}),
			evaluate: ({ check }) => ({
				checks: [
					check.everyItem({
						name: "at_least_10",
						items: ({ result }) => [result],
						key: () => "0",
						where: (r) => r.doubled >= 10,
					}),
				],
			}),
		});

		const stageTwoProbe = defineProbe({
			id: "stage.two",
			version: 1,
			workflow: defineWorkflow({
				id: "stage.two",
				input: z.object({ doubled: z.number() }),
				result: z.object({ final: z.number() }),
				inferences: {},
				build: (_deps, { chain }) =>
					chain.andThen({
						id: "plus_one",
						execute: async ({ data }) => ({ final: data.doubled + 1 }),
					}),
			}),
		});

		const pipe = definePipeline({
			id: "check.suspend.pipe",
			version: 1,
			input: z.object({ value: z.number() }),
			prepareItems: async () => [{ key: "k1", input: { value: 3 } }],
			execution: { mode: "settle", onCheckFail: "suspend" },
			build: ({ chain }) =>
				chain.andProbe(flakyCheckProbe).andProbe(stageTwoProbe),
		});

		const runtime = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
		});
		try {
			const first = await runPipeline(runtime, pipe, {
				datasetRef: "mem",
				kind: "smoke",
			});
			assert.equal(first.status, "suspended");
			assert.deepEqual(first.items[0]?.suspension?.availableActions, [
				"retry_with_note",
				"continue",
				"block",
			]);
			assert.equal(stage1Calls, 1);

			const resumed = await resumePipelineHitl(runtime, pipe, {
				pipelineRunId: first.pipelineRunId,
				reasonCode: "stage_check_failed",
				action: "continue",
			});
			assert.equal(resumed.status, "done");
			// Zero extra executions of stage.one on continue!
			assert.equal(stage1Calls, 1);
		} finally {
			await runtime.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("orderStepsByParentRowTree groups interleaved parallel andAll branches contiguously and resolveWorkflowMaxInFlight derives window from aqven.config.ts", () => {
	const interleaved = [
		{ stepRowId: "r-enrich", stepId: "enrich", parentStepRowId: null },
		{
			stepRowId: "r-svc",
			stepId: "service.extract-batched",
			parentStepRowId: "r-enrich",
		},
		{ stepRowId: "r-img", stepId: "zone.images", parentStepRowId: "r-enrich" },
		{
			stepRowId: "r-img-1",
			stepId: "classify-batch[1]",
			parentStepRowId: "r-img",
		},
		{ stepRowId: "r-svc-1", stepId: "extract[1]", parentStepRowId: "r-svc" },
		{
			stepRowId: "r-img-2",
			stepId: "classify-batch[2]",
			parentStepRowId: "r-img",
		},
		{ stepRowId: "r-svc-2", stepId: "extract[2]", parentStepRowId: "r-svc" },
		{ stepRowId: "r-assemble", stepId: "assemble-card", parentStepRowId: null },
	];
	const grouped = orderStepsByParentRowTree(interleaved);
	assert.deepEqual(
		grouped.map((s) => s.stepId),
		[
			"enrich",
			"service.extract-batched",
			"extract[1]",
			"extract[2]",
			"zone.images",
			"classify-batch[1]",
			"classify-batch[2]",
			"assemble-card",
		],
	);

	assert.equal(resolveWorkflowMaxInFlight(undefined), 4);
	assert.equal(
		resolveWorkflowMaxInFlight({
			providers: {
				"deepinfra/fp8": { capacity: 8 },
				"google-ai-studio": { capacity: 4 },
			},
			defaultLimit: { capacity: 4 },
		}),
		12,
	);
	assert.equal(
		resolveWorkflowMaxInFlight({
			providers: { "deepinfra/fp8": { capacity: 32 } },
		}),
		16,
	);
	assert.equal(
		resolveWorkflowMaxInFlight({
			workflows: { maxInFlight: 6 },
			providers: { "deepinfra/fp8": { capacity: 32 } },
		}),
		6,
	);
});

test("multi-stage pipeline releases child stage executions, evicts upstream intermediate stage payloads on completion, and preserves HITL suspended stage state until resumed", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-pipeline-mem-"));
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;

		const ingestProbe = defineProbe({
			id: "stage.ingest",
			version: 1,
			workflow: defineWorkflow({
				id: "stage.ingest",
				input: z.object({ id: z.string(), pauseTransform: z.boolean() }),
				result: z.object({
					id: z.string(),
					pauseTransform: z.boolean(),
					largeBlob: z.string(),
				}),
				inferences: {},
				build: (_deps, { chain }) =>
					chain.andThen({
						id: "ingest",
						execute: async ({ data }) => ({
							id: data.id,
							pauseTransform: data.pauseTransform,
							largeBlob: `upstream-payload-${data.id}-${"x".repeat(256)}`,
						}),
					}),
			}),
		});

		const transformProbe = defineProbe({
			id: "stage.transform",
			version: 1,
			workflow: defineWorkflow({
				id: "stage.transform",
				input: z.object({
					id: z.string(),
					pauseTransform: z.boolean(),
					largeBlob: z.string(),
				}),
				result: z.object({
					id: z.string(),
					midPayload: z.string(),
				}),
				inferences: {},
				build: (_deps, { chain }) =>
					chain.andThen({
						id: "transform",
						execute: async ({ data, resumeData, suspend }) => {
							const act = (resumeData as { action?: string } | undefined)
								?.action;
							if (data.pauseTransform && !act) {
								return await suspend(`Paused on ${data.id}`, {
									reasonCode: "review_required",
									availableActions: ["approve"],
								});
							}
							return {
								id: data.id,
								midPayload: `mid-${data.largeBlob.length}-${act ?? "auto"}`,
							};
						},
					}),
			}),
		});

		const publishProbe = defineProbe({
			id: "stage.publish",
			version: 1,
			workflow: defineWorkflow({
				id: "stage.publish",
				input: z.object({
					id: z.string(),
					midPayload: z.string(),
					upstreamLen: z.number(),
				}),
				result: z.object({
					id: z.string(),
					summary: z.string(),
				}),
				inferences: {},
				build: (_deps, { chain }) =>
					chain.andThen({
						id: "publish",
						execute: async ({ data }) => ({
							id: data.id,
							summary: `${data.midPayload}:len=${data.upstreamLen}`,
						}),
					}),
			}),
		});

		const runtime = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
		});
		const releasedIds: string[] = [];
		const origRelease = runtime.releaseExecution?.bind(runtime);
		runtime.releaseExecution = (executionId: string) => {
			releasedIds.push(executionId);
			origRelease?.(executionId);
		};

		const readCompletedStageKeys = async (
			executionId: string,
		): Promise<string[]> => {
			const res = await runtime.client.execute({
				sql: "SELECT workflow_state FROM voltagent_memory_workflow_states WHERE id = ?",
				args: [executionId],
			});
			const raw = res.rows[0]?.workflow_state;
			if (!raw) return [];
			const parsed = JSON.parse(String(raw)) as {
				completedStages?: Record<string, unknown>;
			};
			return Object.keys(parsed.completedStages ?? {});
		};

		const completedKeysDuringEvaluate = new Map<string, string[]>();

		const pipeline = definePipeline({
			id: "test.memory.eviction",
			version: 1,
			input: z.object({ id: z.string(), pauseTransform: z.boolean() }),
			prepareItems: async () => [
				{
					key: "item-fast",
					label: "Fast Item",
					input: { id: "item-fast", pauseTransform: false },
				},
				{
					key: "item-hitl",
					label: "HITL Item",
					input: { id: "item-hitl", pauseTransform: true },
				},
			],
			build: ({ chain }) =>
				chain
					.andProbe(ingestProbe)
					.andProbe(transformProbe)
					.andProbe(publishProbe, {
						adapt: ({ data, steps }) => ({
							id: data.id,
							midPayload: data.midPayload,
							upstreamLen: steps["stage.ingest"].largeBlob.length,
						}),
					}),
			evaluate: async ({ runId }) => {
				completedKeysDuringEvaluate.set(
					runId,
					await readCompletedStageKeys(runId),
				);
			},
		});

		try {
			const first = await runPipeline(runtime, pipeline, {
				datasetRef: "mem-ds",
				kind: "smoke",
			});
			assert.equal(first.status, "suspended");

			const fastItem = first.items.find((i) => i.itemKey === "item-fast");
			const hitlItem = first.items.find((i) => i.itemKey === "item-hitl");
			assert.ok(fastItem && hitlItem);
			assert.equal(fastItem.status, "done");
			assert.equal(hitlItem.status, "suspended");

			// 1. Fast item released all 3 child stage executions AND its parent runId
			for (const stageId of [
				"stage.ingest",
				"stage.transform",
				"stage.publish",
			]) {
				assert.equal(
					releasedIds.includes(`${fastItem.runId}::stage::${stageId}`),
					true,
					`expected ${fastItem.runId}::stage::${stageId} to be released`,
				);
			}
			assert.equal(
				releasedIds.includes(fastItem.runId),
				true,
				"settled item runId must be released",
			);

			// 2. Upstream intermediate payloads were already evicted BEFORE pipeline.evaluate ran
			assert.deepEqual(
				completedKeysDuringEvaluate.get(fastItem.runId),
				["stage.publish"],
				"intermediate stages stage.ingest and stage.transform must be evicted before evaluate",
			);
			assert.deepEqual(await readCompletedStageKeys(fastItem.runId), [
				"stage.publish",
			]);

			// 3. Suspended item released stage.ingest, did NOT release suspended stage.transform or parent runId,
			//    and kept stage.ingest in completedStages so downstream adapt can read steps["stage.ingest"] on resume!
			assert.equal(
				releasedIds.includes(`${hitlItem.runId}::stage::stage.ingest`),
				true,
			);
			assert.equal(
				releasedIds.includes(`${hitlItem.runId}::stage::stage.transform`),
				false,
				"suspended stage execution must NOT be released before resume",
			);
			assert.equal(
				releasedIds.includes(hitlItem.runId),
				false,
				"suspended item runId must NOT be released before resume",
			);
			assert.deepEqual(await readCompletedStageKeys(hitlItem.runId), [
				"stage.ingest",
			]);

			// 4. Resume HITL item and verify it completes, releases remaining stage executions, and evicts intermediates
			const resumed = await resumePipelineHitl(runtime, pipeline, {
				pipelineRunId: first.pipelineRunId,
				action: "approve",
			});
			assert.equal(resumed.status, "done");
			assert.equal(resumed.counts.done, 2);

			assert.equal(
				releasedIds.includes(`${hitlItem.runId}::stage::stage.transform`),
				true,
				"resumed stage.transform execution must be released on completion",
			);
			assert.equal(
				releasedIds.includes(`${hitlItem.runId}::stage::stage.publish`),
				true,
				"stage.publish execution must be released on completion",
			);
			assert.equal(
				releasedIds.includes(hitlItem.runId),
				true,
				"resumed item runId must be released on completion",
			);
			assert.deepEqual(
				completedKeysDuringEvaluate.get(hitlItem.runId),
				["stage.publish"],
				"resumed item must evict intermediate stages before evaluate",
			);
			assert.deepEqual(await readCompletedStageKeys(hitlItem.runId), [
				"stage.publish",
			]);

			const finalArtifact = (await runtime.journal.getArtifact(
				hitlItem.runId,
				"result",
			)) as { id: string; summary: string };
			assert.equal(finalArtifact.id, "item-hitl");
			assert.match(finalArtifact.summary, /^mid-\d+-approve:len=\d+$/);
		} finally {
			await runtime.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("onCheckFail=suspend supports action=retry_with_note: injects operator guidance into modelMessages without probe edits, re-suspends if checks still fail, completes when resolved, and bypasses async batching", async () => {
	const dir = mkdtempSync(
		path.join(tmpdir(), "aqven-pipeline-retry-with-note-"),
	);
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;
		const capturedPrompts: string[] = [];

		const mockModel = new MockLanguageModelV3({
			doGenerate: async (call) => {
				const serialized = JSON.stringify(call.prompt);
				capturedPrompts.push(serialized);
				const hasFinalFixNote = serialized.includes(
					"Apply verified bonus +12 from appendix B",
				);
				const score = hasFinalFixNote ? 18 : 6;
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify({
								rationale: hasFinalFixNote
									? "Included appendix B bonus per operator guidance."
									: "Initial base score without appendix B.",
								score,
							}),
						},
					],
					finishReason: { unified: "stop", raw: "stop" },
					usage: {
						inputTokens: {
							total: 40,
							noCache: 40,
							cacheRead: undefined,
							cacheWrite: undefined,
						},
						outputTokens: {
							total: 20,
							text: 20,
							reasoning: undefined,
						},
					},
					warnings: [],
				};
			},
		});

		const scoreInputSchema = z.object({ recordId: z.string() }).strict();
		const scoreOutputSchema = z
			.object({
				rationale: z.string(),
				score: z.number(),
			})
			.strict();

		const scoreInference = defineInference({
			agent: {
				name: "record-scorer",
				model: "mock/scorer",
				instructions: "Compute the record score strictly from context.",
			},
			input: scoreInputSchema,
			prompt: definePrompt<z.infer<typeof scoreInputSchema>>({
				template: "Evaluate record {{recordId}}.",
				vars: {
					recordId: (x) => x.recordId,
				},
			}),
			output: scoreOutputSchema,
		});

		const scoreProbe = defineProbe({
			id: "stage.score",
			version: 1,
			workflow: defineWorkflow({
				id: "stage.score",
				input: scoreInputSchema,
				result: scoreOutputSchema,
				inferences: { scoreInference },
				build: ({ scoreInference: runScorer }, { chain }) =>
					chain.andAgent({
						id: "score",
						inference: runScorer,
					}),
			}),
			evaluate: ({ check, metric }) => ({
				checks: [
					check.everyItem({
						name: "minimum_threshold_10",
						items: ({ result }) => [result],
						key: () => "0",
						where: (r) => r.score >= 10,
					}),
				],
				metrics: [
					metric.scalar({
						name: "score_value",
						primary: true,
						value: ({ result }) => result.score,
					}),
				],
			}),
		});

		const publishProbe = defineProbe({
			id: "stage.publish_score",
			version: 1,
			workflow: defineWorkflow({
				id: "stage.publish_score",
				input: scoreOutputSchema,
				result: z.object({ publishedScore: z.number() }).strict(),
				inferences: {},
				build: (_deps, { chain }) =>
					chain.andThen({
						id: "publish",
						execute: async ({ data }) => ({ publishedScore: data.score }),
					}),
			}),
		});

		const pipe = definePipeline({
			id: "guided.score.pipe",
			version: 1,
			input: scoreInputSchema,
			prepareItems: async () => [
				{ key: "rec-1", input: { recordId: "rec-1" } },
			],
			execution: { mode: "settle", onCheckFail: "suspend" },
			build: ({ chain }) => chain.andProbe(scoreProbe).andProbe(publishProbe),
		});

		// Verify batch-engine bypasses provider batching when operatorGuidance is active
		const mockTransport = createMockBatchTransport({
			capabilities: DEFAULT_MOCK_BATCH_CAPABILITIES,
		});
		const batchEligibility = await withOperatorGuidance(
			{
				note: "Use appendix B",
				stageId: "stage.score",
				priorReason: "minimum_threshold_10 failed",
			},
			() =>
				convertCallOptionsToBatchRequest({
					callOptions: {
						prompt: [{ role: "user", content: "Evaluate record rec-1." }],
					},
					transport: mockTransport,
					batchConfig: {
						transports: { [mockTransport.id]: mockTransport },
						defaultTransport: mockTransport.id,
					},
					modelRequested: "mock/scorer",
					batchModelId: "mock/scorer",
				}),
		);
		assert.deepEqual(batchEligibility, {
			eligible: false,
			reason: "repair_round",
		});

		const runtime = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
			modelFactory: () => mockModel,
		});
		try {
			// Pass 1: score=6 fails minimum_threshold_10 -> suspends with retry_with_note
			const first = await runPipeline(runtime, pipe, {
				datasetRef: "mem",
				kind: "smoke",
			});
			assert.equal(first.status, "suspended");
			assert.equal(capturedPrompts.length, 1);
			assert.equal(
				capturedPrompts[0]?.includes(OPERATOR_GUIDANCE_MARKER),
				false,
			);
			assert.deepEqual(first.items[0]?.suspension?.availableActions, [
				"retry_with_note",
				"continue",
				"block",
			]);

			// Pass 2: retry_with_note that still produces score=6 -> re-suspends cleanly!
			const second = await resumePipelineHitl(runtime, pipe, {
				pipelineRunId: first.pipelineRunId,
				reasonCode: "stage_check_failed",
				action: "retry_with_note",
				resumeData: {
					action: "retry_with_note",
					note: "Double-check base numbers first.",
				},
			});
			assert.equal(second.status, "suspended");
			assert.equal(capturedPrompts.length, 2);
			assert.equal(
				capturedPrompts[1]?.includes(OPERATOR_GUIDANCE_MARKER),
				true,
			);
			assert.equal(
				capturedPrompts[1]?.includes("Double-check base numbers first."),
				true,
			);
			assert.equal(capturedPrompts[1]?.includes("minimum_threshold_10"), true);

			// Pass 3: retry_with_note with corrective operator instruction -> score=18 passes check -> done!
			const third = await resumePipelineHitl(runtime, pipe, {
				pipelineRunId: first.pipelineRunId,
				reasonCode: "stage_check_failed",
				action: "retry_with_note",
				resumeData: {
					action: "retry_with_note",
					note: "Apply verified bonus +12 from appendix B.",
				},
			});
			assert.equal(third.status, "done");
			assert.equal(third.counts.done, 1);
			assert.equal(capturedPrompts.length, 3);
			assert.equal(
				capturedPrompts[2]?.includes(
					"Apply verified bonus +12 from appendix B.",
				),
				true,
			);

			const itemRunId = first.items[0]?.runId as string;
			const finalResult = (await runtime.journal.getArtifact(
				itemRunId,
				"result",
			)) as { publishedScore: number };
			assert.equal(finalResult.publishedScore, 18);

			// Verify journaled attempts table also captured the injected operator guidance prompt
			const attemptRows = await runtime.client.execute({
				sql: "SELECT prompt FROM attempts WHERE run_id = ? ORDER BY attempt_seq",
				args: [itemRunId],
			});
			assert.equal(attemptRows.rows.length, 3);
			assert.equal(
				String(attemptRows.rows[2]?.prompt ?? "").includes(
					"Apply verified bonus +12 from appendix B.",
				),
				true,
			);
		} finally {
			await runtime.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
