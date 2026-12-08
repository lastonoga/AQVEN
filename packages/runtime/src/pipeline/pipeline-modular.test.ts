import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
	defineAgent,
	defineInference,
	defineWorkflow,
	mediaBase64,
	mediaUrl,
} from "@aqven/patterns";
import { z } from "zod";
import { createMockBatchTransport } from "../batch-engine";
import { defineProbe } from "../builder";
import { check } from "../checks";
import * as legacyPipeline from "../pipeline";
import { createProbeRuntime } from "../runtime";
import { createMockModel } from "../selftest/mock-model";
import * as modularPipeline from "./index";
import type {
	AndProbeOptions,
	BatchSyncPipelineOutcome,
	BatchSyncResult,
	BranchResultOf,
	DiscoveredPipelines,
	InternalStageOp,
	LoadedPipeline,
	PipelineCampaignItemSummary,
	PipelineChainBuilder,
	PipelineDefinition,
	PipelineExecutionConfig,
	PipelineGraph,
	PipelineGraphEdge,
	PipelineGraphNode,
	PipelineInputType,
	PipelineItem,
	PipelineLoadError,
	PipelineLookupInput,
	PipelineProbeStageOptions,
	PipelineResultType,
	PipelineRunSummary,
	PipelineSelfTestReport,
	PipelineStepContext,
	PipelineValidationDiagnostic,
	PipelineValidationResult,
	ProbeInputType,
	ProbeResultType,
	ResumePipelineHitlOptions,
	ResumePipelineHitlSummary,
	RetryPipelineRunOptions,
	RetryPipelineRunSummary,
	RunPipelineOptions,
	SyncPipelineBatchesOptions,
} from "./index";

// Compile-time type parity assertions against legacy `../pipeline` exports
type AssertExact<A, B> = [A] extends [B]
	? [B] extends [A]
		? true
		: never
	: never;

const _typeParityChecks: [
	AssertExact<PipelineItem, legacyPipeline.PipelineItem>,
	AssertExact<PipelineExecutionConfig, legacyPipeline.PipelineExecutionConfig>,
	AssertExact<
		PipelineProbeStageOptions,
		legacyPipeline.PipelineProbeStageOptions
	>,
	AssertExact<PipelineStepContext, legacyPipeline.PipelineStepContext>,
	AssertExact<ProbeInputType<unknown>, legacyPipeline.ProbeInputType<unknown>>,
	AssertExact<
		ProbeResultType<unknown>,
		legacyPipeline.ProbeResultType<unknown>
	>,
	AssertExact<
		PipelineInputType<unknown>,
		legacyPipeline.PipelineInputType<unknown>
	>,
	AssertExact<
		PipelineResultType<unknown>,
		legacyPipeline.PipelineResultType<unknown>
	>,
	AssertExact<
		AndProbeOptions<unknown, unknown, Record<string, unknown>, unknown>,
		legacyPipeline.AndProbeOptions<
			unknown,
			unknown,
			Record<string, unknown>,
			unknown
		>
	>,
	AssertExact<BranchResultOf<unknown>, legacyPipeline.BranchResultOf<unknown>>,
	AssertExact<
		keyof PipelineChainBuilder,
		keyof legacyPipeline.PipelineChainBuilder
	>,
	AssertExact<PipelineGraphNode, legacyPipeline.PipelineGraphNode>,
	AssertExact<PipelineGraphEdge, legacyPipeline.PipelineGraphEdge>,
	AssertExact<PipelineGraph, legacyPipeline.PipelineGraph>,
	AssertExact<InternalStageOp, legacyPipeline.InternalStageOp>,
	AssertExact<PipelineDefinition, legacyPipeline.PipelineDefinition>,
	AssertExact<
		PipelineValidationDiagnostic,
		legacyPipeline.PipelineValidationDiagnostic
	>,
	AssertExact<
		PipelineValidationResult,
		legacyPipeline.PipelineValidationResult
	>,
	AssertExact<RunPipelineOptions, legacyPipeline.RunPipelineOptions>,
	AssertExact<
		PipelineCampaignItemSummary,
		legacyPipeline.PipelineCampaignItemSummary
	>,
	AssertExact<PipelineRunSummary, legacyPipeline.PipelineRunSummary>,
	AssertExact<
		ResumePipelineHitlOptions,
		legacyPipeline.ResumePipelineHitlOptions
	>,
	AssertExact<
		ResumePipelineHitlSummary,
		legacyPipeline.ResumePipelineHitlSummary
	>,
	AssertExact<RetryPipelineRunOptions, legacyPipeline.RetryPipelineRunOptions>,
	AssertExact<RetryPipelineRunSummary, legacyPipeline.RetryPipelineRunSummary>,
	AssertExact<PipelineSelfTestReport, legacyPipeline.PipelineSelfTestReport>,
	AssertExact<LoadedPipeline, legacyPipeline.LoadedPipeline>,
	AssertExact<PipelineLoadError, legacyPipeline.PipelineLoadError>,
	AssertExact<DiscoveredPipelines, legacyPipeline.DiscoveredPipelines>,
	AssertExact<PipelineLookupInput, legacyPipeline.PipelineLookupInput>,
	AssertExact<
		SyncPipelineBatchesOptions,
		legacyPipeline.SyncPipelineBatchesOptions
	>,
	AssertExact<
		BatchSyncPipelineOutcome,
		legacyPipeline.BatchSyncPipelineOutcome
	>,
	AssertExact<BatchSyncResult, legacyPipeline.BatchSyncResult>,
] = [
	true,
	true,
	true,
	true,
	true,
	true,
	true,
	true,
	true,
	true,
	true,
	true,
	true,
	true,
	true,
	true,
	true,
	true,
	true,
	true,
	true,
	true,
	true,
	true,
	true,
	true,
	true,
	true,
	true,
	true,
	true,
	true,
	true,
];
void _typeParityChecks;

test("1. Barrel export parity: pipeline/index.ts exports 100% of legacy pipeline.ts runtime symbols", () => {
	const legacyKeys = Object.keys(legacyPipeline).sort();
	for (const key of legacyKeys) {
		assert.ok(
			key in modularPipeline,
			`Missing runtime export "${key}" in packages/runtime/src/pipeline/index.ts`,
		);
		assert.equal(
			typeof (modularPipeline as Record<string, unknown>)[key],
			typeof (legacyPipeline as Record<string, unknown>)[key],
			`Mismatched typeof for "${key}"`,
		);
	}
});

test("2. definePipeline (andProbe, andAll, andPipeline, andThen) + validatePipelineDefinition inline media guards", () => {
	const makeSimpleProbe = <TResult extends z.ZodTypeAny>(
		id: string,
		resultSchema: TResult,
	) =>
		defineProbe({
			id,
			version: 1,
			workflow: defineWorkflow({
				id,
				input: z.object({ text: z.string() }),
				result: resultSchema,
				inferences: {},
				build: (_deps, { chain }) =>
					chain.andThen({
						id: "compute",
						execute: async ({ data }) =>
							({ summary: data.text }) as z.infer<TResult>,
					}),
			}),
			evaluate: () => ({
				checks: [
					check.cardinality({
						name: "nonEmpty",
						items: ({ result }) => [result],
						min: 1,
					}),
				],
			}),
		});

	const stageA = makeSimpleProbe(
		"mod.stage-a",
		z.object({ summary: z.string() }).strict(),
	);
	const stageB = makeSimpleProbe(
		"mod.stage-b",
		z.object({ summary: z.string(), assetUrl: mediaUrl("image/*") }).strict(),
	);
	const subPipeline = modularPipeline.definePipeline({
		id: "mod.sub-pipeline",
		version: 1,
		input: z.object({ text: z.string() }).strict(),
		result: z.object({ enriched: z.string() }).strict(),
		build: ({ chain }) =>
			chain.andProbe(stageA, { id: "subProbe" }).andThen({
				id: "subFormat",
				execute: ({ data }) => ({ enriched: `sub:${data.summary}` }),
			}),
	});

	const validComposite = modularPipeline.definePipeline({
		id: "mod.composite-valid",
		version: 1,
		input: z.object({ text: z.string() }).strict(),
		result: z
			.object({
				left: z.string(),
				right: z.string(),
				nested: z.string(),
			})
			.strict(),
		build: ({ chain }) =>
			chain
				.andAll({
					id: "parallelSplit",
					branches: {
						left: (sub) => sub.andProbe(stageA, { id: "leftStage" }),
						right: (sub) => sub.andProbe(stageB, { id: "rightStage" }),
					},
				})
				.andPipeline(subPipeline, {
					id: "nestedPipe",
					adapt: ({ data }) => ({ text: data.left.summary }),
				})
				.andThen({
					id: "assemble",
					execute: ({ data, steps }) => ({
						left: steps.parallelSplit.left.summary,
						right: steps.parallelSplit.right.summary,
						nested: data.enriched,
					}),
				}),
	});

	const validRes = modularPipeline.validatePipelineDefinition(validComposite);
	assert.equal(validRes.valid, true);
	assert.equal(
		validRes.diagnostics.filter((d) => d.severity === "error").length,
		0,
	);
	assert.equal(modularPipeline.collectPipelineProbes(validComposite).length, 2);

	const inlineStageProbe = makeSimpleProbe(
		"mod.inline-stage",
		z
			.object({
				summary: z.string(),
				rawImage: mediaBase64("image/*"),
			})
			.strict(),
	);
	const invalidPipeline = modularPipeline.definePipeline({
		id: "mod.inline-forbidden",
		version: 1,
		input: z.object({ text: z.string() }).strict(),
		result: z
			.object({
				summary: z.string(),
				finalBlob: mediaBase64("image/*"),
			})
			.strict(),
		build: ({ chain }) =>
			chain.andProbe(inlineStageProbe, { id: "badStage" }).andThen({
				id: "wrap",
				execute: ({ data }) => ({
					summary: data.summary,
					finalBlob: data.rawImage,
				}),
			}),
	});

	const invalidRes =
		modularPipeline.validatePipelineDefinition(invalidPipeline);
	assert.equal(invalidRes.valid, false);
	const codes = new Set(invalidRes.diagnostics.map((d) => d.code));
	assert.ok(codes.has("PIPELINE_OUTPUT_INLINE_MEDIA_FORBIDDEN"));
	assert.ok(codes.has("PIPELINE_STAGE_OUTPUT_INLINE_MEDIA_FORBIDDEN"));
});

test("3. Lazy steps[...] hydration across andAll branches + compact completedStages & pendingCheckFailures artifact offload", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-mod-lazy-steps-"));
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;
		let allowGateCheckToPass = false;

		const branchLeftProbe = defineProbe({
			id: "lazy.left",
			version: 1,
			workflow: defineWorkflow({
				id: "lazy.left",
				input: z.object({ seed: z.string() }),
				result: z.object({ leftPayload: z.string() }),
				inferences: {},
				build: (_deps, { chain }) =>
					chain.andThen({
						id: "make-left",
						execute: async ({ data }) => ({
							leftPayload: `LEFT(${data.seed})`,
						}),
					}),
			}),
		});

		const branchRightProbe = defineProbe({
			id: "lazy.right",
			version: 1,
			workflow: defineWorkflow({
				id: "lazy.right",
				input: z.object({ seed: z.string() }),
				result: z.object({ rightPayload: z.string() }),
				inferences: {},
				build: (_deps, { chain }) =>
					chain.andThen({
						id: "make-right",
						execute: async ({ data }) => ({
							rightPayload: `RIGHT(${data.seed})`,
						}),
					}),
			}),
		});

		const gatedConsumerProbe = defineProbe({
			id: "lazy.consumer",
			version: 1,
			workflow: defineWorkflow({
				id: "lazy.consumer",
				input: z.object({ combined: z.string() }),
				result: z.object({ verifiedText: z.string() }),
				inferences: {},
				build: (_deps, { chain }) =>
					chain.andThen({
						id: "verify",
						execute: async ({ data }) => ({
							verifiedText: `VERIFIED[${data.combined}]`,
						}),
					}),
			}),
			evaluate: async ({ journal, runId }) => {
				await journal.addCheck(
					runId,
					"gate_approval",
					allowGateCheckToPass ? "passed" : "failed",
					{ reason: "operator review required" },
				);
			},
		});

		const dynamicRightKey = ["right", "Branch", "Stage"].join("");
		const pipeline = modularPipeline.definePipeline({
			id: "lazy.and-all-pipeline",
			version: 1,
			input: z.object({ seed: z.string() }).strict(),
			result: z.object({ finalOut: z.string() }).strict(),
			execution: { mode: "settle", onCheckFail: "suspend" },
			prepareItems: async () => [{ key: "item-1", input: { seed: "alpha" } }],
			build: ({ chain }) =>
				chain
					.andAll({
						id: "fanout",
						branches: {
							left: (sub) =>
								sub.andProbe(branchLeftProbe, { id: "leftBranchStage" }),
							right: (sub) =>
								sub.andProbe(branchRightProbe, { id: "rightBranchStage" }),
						},
					})
					.andProbe(gatedConsumerProbe, {
						id: "gatedConsumer",
						adapt: ({ steps }) => {
							// Exercise BOTH static key pre-hydration (`leftBranchStage`) AND
							// dynamic proxy miss hydration (`LazyStepMissSignal` on `rightBranchStage`)!
							const left = (
								steps as unknown as Record<string, { leftPayload: string }>
							).leftBranchStage.leftPayload;
							const right = (
								steps as unknown as Record<string, { rightPayload: string }>
							)[dynamicRightKey]?.rightPayload;
							return { combined: `${left}+${String(right)}` };
						},
					})
					.andThen({
						id: "finalize",
						execute: ({ data, steps }) => ({
							finalOut: `${data.verifiedText}::${steps.fanout.left.leftPayload}`,
						}),
					}),
		});

		const runtime = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
		});
		try {
			const first = await modularPipeline.runPipeline(runtime, pipeline, {
				datasetRef: "mem-ds",
				kind: "smoke",
			});
			assert.equal(first.status, "suspended");
			assert.equal(first.counts.suspended, 1);
			const itemRunId = first.items[0]?.runId ?? "";
			assert.ok(itemRunId.length > 0);

			// Inspect raw VoltAgent durable workflowState while suspended mid-pipeline:
			// 1. completedStages entries MUST NOT contain `.output`
			// 2. pendingCheckFailures MUST NOT contain `.stageOutput` (offloaded to artifact)
			const stateRows = (
				await runtime.client.execute({
					sql: "SELECT workflow_state FROM voltagent_memory_workflow_states WHERE id = ?",
					args: [itemRunId],
				})
			).rows;
			assert.equal(stateRows.length, 1);
			const wfState = JSON.parse(String(stateRows[0]?.workflow_state)) as {
				completedStages?: Record<string, Record<string, unknown>>;
				pendingCheckFailures?: Record<string, Record<string, unknown>>;
			};
			assert.ok(wfState.completedStages);
			for (const [stageKey, meta] of Object.entries(wfState.completedStages)) {
				assert.equal(
					"output" in meta,
					false,
					`completedStages["${stageKey}"] must never embed .output`,
				);
			}
			const pendingEntry = wfState.pendingCheckFailures?.gatedConsumer;
			assert.ok(pendingEntry);
			assert.equal(
				"stageOutput" in pendingEntry,
				false,
				"pendingCheckFailures must offload stageOutput to artifact",
			);
			const offloaded = await runtime.journal.getArtifact(
				itemRunId,
				"gatedConsumer::__pending_output",
			);
			assert.deepEqual(offloaded, {
				verifiedText: "VERIFIED[LEFT(alpha)+RIGHT(alpha)]",
			});

			// Resume HITL with action: "continue" -> restores offloaded artifact, deletes it, and finishes!
			allowGateCheckToPass = true;
			const resumed = await modularPipeline.resumePipelineHitl(
				runtime,
				pipeline,
				{
					pipelineRunId: first.pipelineRunId,
					action: "continue",
					resumeData: { action: "continue" },
				},
			);
			assert.equal(resumed.status, "done");
			assert.equal(resumed.counts.done, 1);

			const cleanedArtifact = await runtime.journal.getArtifact(
				itemRunId,
				"gatedConsumer::__pending_output",
			);
			assert.equal(cleanedArtifact, undefined);

			const terminalSteps = (
				await runtime.client.execute({
					sql: "SELECT output_json FROM steps WHERE run_id = ? AND step_id = 'finalize' AND status = 'success'",
					args: [itemRunId],
				})
			).rows;
			assert.equal(terminalSteps.length, 1);
			assert.deepEqual(JSON.parse(String(terminalSteps[0]?.output_json)), {
				finalOut: "VERIFIED[LEFT(alpha)+RIGHT(alpha)]::LEFT(alpha)",
			});
		} finally {
			await runtime.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("4. selfTestPipeline passes for both batch: false and batch: true", async () => {
	const agent = defineAgent({
		name: "selftest-agent",
		model: "mock-provider/model-fast",
		instructions: "Emit structured record.",
	});
	const outSchema = z
		.object({
			tag: z.string().min(1),
		})
		.strict();
	const infer = defineInference({
		agent,
		input: z.object({ query: z.string() }),
		output: outSchema,
		prompt: (input) => `Summarize: ${input.query}`,
	});
	const llmProbe = defineProbe({
		id: "selftest.llm-stage",
		version: 1,
		workflow: defineWorkflow({
			id: "selftest.llm-stage",
			input: z.object({ query: z.string() }),
			result: outSchema,
			inferences: { infer },
			build: (deps, { chain }) =>
				chain.andAgent({
					id: "call-agent",
					inference: deps.infer,
					input: ({ data }) => data,
				}),
		}),
		evaluate: ({ check: boundCheck }) => ({
			checks: [
				boundCheck.cardinality({
					name: "hasTag",
					items: ({ result }) => [result.tag],
					min: 1,
				}),
			],
		}),
	});

	const pipeline = modularPipeline.definePipeline({
		id: "selftest.modular-pipeline",
		version: 1,
		input: z.object({ query: z.string() }).strict(),
		result: z.object({ finalTag: z.string() }).strict(),
		prepareItems: async () => [
			{ key: "k1", input: { query: "first" } },
			{ key: "k2", input: { query: "second" } },
		],
		build: ({ chain }) =>
			chain.andProbe(llmProbe, { id: "extractTag" }).andThen({
				id: "formatOut",
				execute: ({ data }) => ({ finalTag: data.tag }),
			}),
	});

	const syncReport = await modularPipeline.selfTestPipeline(pipeline, {
		datasetRef: "selftest-ds",
		limit: 2,
		batch: false,
	});
	assert.equal(syncReport.passed, true, syncReport.issues.join("; "));
	assert.equal(syncReport.status, "done");
	assert.equal(syncReport.items.length, 2);

	const batchReport = await modularPipeline.selfTestPipeline(pipeline, {
		datasetRef: "selftest-ds",
		limit: 2,
		batch: true,
	});
	assert.equal(batchReport.passed, true, batchReport.issues.join("; "));
	assert.equal(batchReport.status, "done");
	assert.equal(batchReport.items.length, 2);
});

test("5. retryPipelineRun in-place checkpoint hydration preserves completed upstream and sibling andAll branches at $0", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-mod-retry-"));
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;
		const callCounts = {
			upstream: new Map<string, number>(),
			siblingOk: new Map<string, number>(),
			siblingFlaky: new Map<string, number>(),
			downstream: new Map<string, number>(),
		};
		const bump = (m: Map<string, number>, key: string) => {
			m.set(key, (m.get(key) ?? 0) + 1);
		};

		const buildPipelineVariant = (version: number, fixFlakyBranch: boolean) => {
			const upstreamProbe = defineProbe({
				id: "retry.upstream",
				version: 1,
				workflow: defineWorkflow({
					id: "retry.upstream",
					input: z.object({ itemId: z.string() }),
					result: z.object({ itemId: z.string(), base: z.string() }),
					inferences: {},
					build: (_deps, { chain }) =>
						chain.andThen({
							id: "prep",
							execute: async ({ data }) => {
								bump(callCounts.upstream, data.itemId);
								return {
									itemId: data.itemId,
									base: `UP(${data.itemId})`,
								};
							},
						}),
				}),
			});

			const siblingOkProbe = defineProbe({
				id: "retry.sibling-ok",
				version: 1,
				workflow: defineWorkflow({
					id: "retry.sibling-ok",
					input: z.object({ itemId: z.string(), base: z.string() }),
					result: z.object({ okVal: z.string() }),
					inferences: {},
					build: (_deps, { chain }) =>
						chain.andThen({
							id: "ok-work",
							execute: async ({ data }) => {
								bump(callCounts.siblingOk, data.itemId);
								return { okVal: `OK(${data.base})` };
							},
						}),
				}),
			});

			const siblingFlakyProbe = defineProbe({
				id: "retry.sibling-flaky",
				version,
				workflow: defineWorkflow({
					id: "retry.sibling-flaky",
					input: z.object({ itemId: z.string(), base: z.string() }),
					result: z.object({ flakyVal: z.string() }),
					inferences: {},
					build: (_deps, { chain }) =>
						chain.andThen({
							id: "flaky-work",
							execute: async ({ data }) => {
								bump(callCounts.siblingFlaky, data.itemId);
								if (data.itemId === "item-2" && !fixFlakyBranch) {
									throw new Error("transient defect on item-2");
								}
								return { flakyVal: `FIXED_V${version}(${data.base})` };
							},
						}),
				}),
			});

			return modularPipeline.definePipeline({
				id: "retry.branch-conservation",
				version,
				input: z.object({ itemId: z.string() }).strict(),
				result: z.object({ summary: z.string() }).strict(),
				prepareItems: async () => [
					{ key: "item-1", input: { itemId: "item-1" } },
					{ key: "item-2", input: { itemId: "item-2" } },
				],
				build: ({ chain }) =>
					chain
						.andProbe(upstreamProbe, { id: "upstreamStage" })
						.andAll({
							id: "parallelWork",
							branches: {
								okBranch: (sub) =>
									sub.andProbe(siblingOkProbe, { id: "okBranchStage" }),
								flakyBranch: (sub) =>
									sub.andProbe(siblingFlakyProbe, { id: "flakyBranchStage" }),
							},
						})
						.andThen({
							id: "mergeOut",
							execute: ({ data, initialInput, steps }) => {
								bump(callCounts.downstream, initialInput.itemId);
								return {
									summary: `${steps.upstreamStage.base}|${data.okBranch.okVal}|${data.flakyBranch.flakyVal}`,
								};
							},
						}),
			});
		};

		const runtime = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
		});
		try {
			const v1 = buildPipelineVariant(1, false);
			const initial = await modularPipeline.runPipeline(runtime, v1, {
				datasetRef: "retry-ds",
				kind: "smoke",
			});
			assert.equal(initial.status, "error");
			assert.equal(initial.counts.done, 1);
			assert.equal(initial.counts.error, 1);
			assert.equal(callCounts.upstream.get("item-1"), 1);
			assert.equal(callCounts.upstream.get("item-2"), 1);
			assert.equal(callCounts.siblingOk.get("item-2"), 1);
			assert.equal(callCounts.siblingFlaky.get("item-2"), 1);
			assert.equal(callCounts.downstream.get("item-2") ?? 0, 0);

			const v2 = buildPipelineVariant(2, true);
			await assert.rejects(
				() =>
					modularPipeline.retryPipelineRun(runtime, v2, {
						pipelineRunId: initial.pipelineRunId,
					}),
				/pipeline_hash mismatch/,
			);

			const retried = await modularPipeline.retryPipelineRun(runtime, v2, {
				pipelineRunId: initial.pipelineRunId,
				forceDanger: true,
			});
			assert.equal(retried.status, "done");
			assert.equal(retried.matchedCount, 1);
			assert.equal(retried.counts.done, 2);
			assert.equal(retried.counts.error, 0);

			// $0 checkpoint conservation assertions:
			assert.equal(
				callCounts.upstream.get("item-1"),
				1,
				"healthy item-1 must not re-run",
			);
			assert.equal(
				callCounts.upstream.get("item-2"),
				1,
				"item-2 completed upstreamStage must not re-run",
			);
			assert.equal(
				callCounts.siblingOk.get("item-2"),
				1,
				"item-2 completed sibling okBranchStage must not re-run",
			);
			assert.equal(
				callCounts.siblingFlaky.get("item-2"),
				2,
				"item-2 failed flakyBranchStage must re-run once",
			);
			assert.equal(callCounts.downstream.get("item-2"), 1);

			const item2RunId = retried.retriedItems[0]?.runId ?? "";
			const mergeRows = (
				await runtime.client.execute({
					sql: "SELECT output_json FROM steps WHERE run_id = ? AND step_id = 'mergeOut' AND status = 'success' ORDER BY rowid DESC LIMIT 1",
					args: [item2RunId],
				})
			).rows;
			assert.equal(mergeRows.length, 1);
			assert.deepEqual(JSON.parse(String(mergeRows[0]?.output_json)), {
				summary: "UP(item-2)|OK(UP(item-2))|FIXED_V2(UP(item-2))",
			});
		} finally {
			await runtime.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("6. syncPipelineBatches auto-recovers dead-PID orphaned running items alongside waiting_batch siblings", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-mod-batch-orphan-"));
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;
		const mockBatch = createMockBatchTransport({
			id: "mock-batch",
			pollsBeforeComplete: 0,
			generateResponse: (req) => {
				const raw = JSON.stringify(req.body.messages);
				const match = /KEY=([a-z0-9-]+)/i.exec(raw);
				const key = match?.[1] ?? "unknown";
				return {
					text: JSON.stringify({
						value: `BATCHED(${key})`,
					}),
				};
			},
		});

		const makeBatchProbe = (id: string, prefix: string) => {
			const agent = defineAgent({
				name: `${id}-agent`,
				model: "mock/batch-model",
				instructions: "Return JSON value.",
			});
			const outSchema = z.object({ value: z.string() }).strict();
			const infer = defineInference({
				agent,
				input: z.object({ token: z.string() }),
				output: outSchema,
				prompt: (input) => `${prefix} KEY=${input.token}`,
			});
			return defineProbe({
				id,
				version: 1,
				workflow: defineWorkflow({
					id,
					input: z.object({ token: z.string() }),
					result: outSchema,
					inferences: { infer },
					build: (deps, { chain }) =>
						chain.andAgent({
							id: "infer-step",
							inference: deps.infer,
							input: ({ data }) => data,
						}),
				}),
			});
		};

		const stageOne = makeBatchProbe("batch.stage-1", "S1");
		const stageTwo = makeBatchProbe("batch.stage-2", "S2");

		const pipeline = modularPipeline.definePipeline({
			id: "batch.orphan-recovery-pipeline",
			version: 1,
			input: z.object({ token: z.string() }).strict(),
			result: z.object({ finalValue: z.string() }).strict(),
			prepareItems: async () => [
				{ key: "item-a", input: { token: "item-a" } },
				{ key: "item-b", input: { token: "item-b" } },
			],
			build: ({ chain }) =>
				chain
					.andProbe(stageOne, { id: "stage1" })
					.andProbe(stageTwo, {
						id: "stage2",
						adapt: ({ initialInput }) => ({ token: initialInput.token }),
					})
					.andThen({
						id: "combine",
						execute: ({ data, steps }) => ({
							finalValue: `${steps.stage1.value}->${data.value}`,
						}),
					}),
		});

		const runtime = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
			modelFactory: (modelId) => createMockModel({ modelId }) as never,
			config: {
				batch: {
					transports: { [mockBatch.id]: mockBatch },
					defaultTransport: mockBatch.id,
					pollIntervalMs: 10,
				},
			},
		});
		try {
			// Detach after Wave 1 (`stage1` submitted for both item-a and item-b)
			const detached = await modularPipeline.runPipeline(runtime, pipeline, {
				datasetRef: "batch-ds",
				kind: "smoke",
				batch: "detach",
				batchTransportOverride: mockBatch,
			});
			assert.equal(detached.status, "waiting_batch");
			assert.equal(detached.items.length, 2);

			const itemB = detached.items.find((it) => it.itemKey === "item-b");
			assert.ok(itemB);

			// Simulate a worker crash during an earlier resume on `item-b`:
			// `item-a` stays cleanly parked in `waiting_batch`, while `item-b` is stuck
			// in `status = 'running'` with a dead OS PID (`99999999`) and a `running` stage row!
			const staleClaimedAt = new Date(Date.now() - 60_000).toISOString();
			await runtime.client.batch(
				[
					{
						sql: `UPDATE runs
						      SET status = 'running',
						          suspend_json = NULL,
						          finished_at = NULL,
						          restart_claim_pid = 99999999,
						          restart_claimed_at = ?,
						          restart_claim_token = 'dead-worker-lease'
						      WHERE run_id = ?`,
						args: [staleClaimedAt, itemB.runId],
					},
					{
						sql: `UPDATE pipeline_stage_results
						      SET status = 'running', finished_at = NULL
						      WHERE pipeline_run_id = ? AND run_id = ? AND stage_id = 'stage1'`,
						args: [detached.pipelineRunId, itemB.runId],
					},
					{
						sql: "UPDATE pipeline_runs SET status = 'running' WHERE pipeline_run_id = ?",
						args: [detached.pipelineRunId],
					},
				],
				"write",
			);

			// First sync: polls & hydrates Wave 1 (`stage1`), auto-recovers dead-PID `item-b`
			// alongside `waiting_batch` `item-a`, and advances both to Wave 2 (`stage2` -> `waiting_batch`)!
			const syncWave1 = await modularPipeline.syncPipelineBatches(
				runtime,
				[pipeline],
				{
					pipelineRunId: detached.pipelineRunId,
					batchTransportOverride: mockBatch,
				},
			);
			assert.equal(syncWave1.resumedPipelines.length, 1);
			assert.equal(syncWave1.resumedPipelines[0]?.resumedItemsCount, 2);
			assert.equal(syncWave1.resumedPipelines[0]?.status, "waiting_batch");

			// Verify `run_orphaned_finalized` lineage event was recorded for dead-PID `item-b`
			const orphanEvents = (
				await runtime.client.execute({
					sql: "SELECT payload_json FROM run_events WHERE run_id = ? AND type = 'run_orphaned_finalized'",
					args: [itemB.runId],
				})
			).rows;
			assert.equal(orphanEvents.length, 1);

			// Second sync: polls & hydrates Wave 2 (`stage2`) and completes both items to `done`!
			const syncWave2 = await modularPipeline.syncPipelineBatches(
				runtime,
				[pipeline],
				{
					pipelineRunId: detached.pipelineRunId,
					batchTransportOverride: mockBatch,
				},
			);
			assert.equal(syncWave2.resumedPipelines.length, 1);
			assert.equal(syncWave2.resumedPipelines[0]?.status, "done");
			assert.equal(syncWave2.resumedPipelines[0]?.counts.done, 2);

			const finalRuns = (
				await runtime.client.execute({
					sql: "SELECT item_key, status FROM runs WHERE pipeline_run_id = ? ORDER BY item_key",
					args: [detached.pipelineRunId],
				})
			).rows;
			assert.deepEqual(
				finalRuns.map((r) => ({
					key: String(r.item_key),
					status: String(r.status),
				})),
				[
					{ key: "item-a", status: "done" },
					{ key: "item-b", status: "done" },
				],
			);
		} finally {
			await runtime.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
