import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { withScope } from "@aqven/core";
import { createPlatformDb } from "@aqven/db";
import { Journal } from "@aqven/journal";
import {
	defineAgent,
	defineInference,
	defineWorkflow,
	mediaBase64,
	mediaUrl,
} from "@aqven/patterns";
import type { Client } from "@libsql/client";
import { z } from "zod";
import * as legacyBatchEngine from "../batch-engine";
import * as legacyBatchSelftest from "../batch-selftest";
import * as legacyBatchValidate from "../batch-validate";
import { defineProbe } from "../builder";
import { defineAqvenConfig } from "../config";
import { definePipeline } from "../pipeline";
import * as modularBatch from "./index";
import {
	type AqvenBatchConfig,
	BatchController,
	BatchPendingSignal,
	type BatchStatusOutput,
	type BatchTransport,
	type BatchTransportCapabilities,
	BatchWaveCollector,
	FULL_MOCK_BATCH_CAPABILITIES,
	type PendingBatchWaveRequest,
	computeAdaptiveBatchPollDelayMs,
	createAmbientBatchCallInterceptor,
	createBatchStageContext,
	createMockBatchTransport,
	isBatchPendingSignal,
	persistAndSubmitBatchChunk,
	pollAndHydrateBatchJobs,
	resolveBatchRoute,
	resolveEffectiveMinBatchSize,
	selfTestPipelineBatch,
	validatePipelineBatchReadiness,
	withBatchStageContext,
} from "./index";

async function withTempBatchDb<T>(
	fn: (ctx: { client: Client; journal: Journal; dir: string }) => Promise<T>,
): Promise<T> {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-batch-mod-test-"));
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;
		const client = await createPlatformDb(dbUrl);
		const journal = new Journal(client, {
			blobsDir: path.join(dir, "blobs"),
		});
		try {
			return await fn({ client, journal, dir });
		} finally {
			client.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

async function seedCampaignAndRuns(
	client: Client,
	input: {
		pipelineRunId: string;
		pipelineId?: string;
		runIds: readonly string[];
	},
): Promise<void> {
	const pipelineId = input.pipelineId ?? "pipe.modular";
	const hash = `hash_${input.pipelineRunId}`;
	await client.execute({
		sql: `INSERT OR IGNORE INTO definitions (hash, kind, id, version, content_json)
		      VALUES (?, 'pipeline', ?, '1', '{}')`,
		args: [hash, pipelineId],
	});
	await client.execute({
		sql: `INSERT OR IGNORE INTO pipeline_runs (
		        pipeline_run_id, pipeline_hash, pipeline_id, kind, status,
		        dataset_ref, mode, on_check_fail, concurrency, items_total
		      ) VALUES (?, ?, ?, 'smoke', 'waiting_batch', 'mem:test', 'settle', 'block', 4, ?)`,
		args: [input.pipelineRunId, hash, pipelineId, input.runIds.length],
	});
	for (const [idx, runId] of input.runIds.entries()) {
		await client.execute({
			sql: `INSERT OR IGNORE INTO runs (
			        run_id, probe_hash, probe_id, kind, status, dataset_ref,
			        input_hash, pipeline_run_id, pipeline_id, item_key, resolved_policy_json
			      ) VALUES (?, ?, ?, 'smoke', 'running', 'mem:test', ?, ?, ?, ?, '{}')`,
			args: [
				runId,
				hash,
				pipelineId,
				`ih_${runId}`,
				input.pipelineRunId,
				pipelineId,
				`item-${idx + 1}`,
			],
		});
	}
}

function makePendingWaveEntry(
	overrides: Partial<PendingBatchWaveRequest> & {
		runId: string;
		itemKey: string;
		requestHash: string;
		transport: BatchTransport;
	},
): PendingBatchWaveRequest {
	return {
		pipelineRunId: overrides.pipelineRunId ?? "pr_mod_1",
		pipelineId: overrides.pipelineId ?? "pipe.modular",
		runId: overrides.runId,
		itemKey: overrides.itemKey,
		stageId: overrides.stageId ?? "stage.extract",
		agentName: overrides.agentName ?? "extractor",
		modelRequested: overrides.modelRequested ?? "provider-a/model-fast",
		batchModelId: overrides.batchModelId ?? "provider-a/model-fast",
		...(overrides.providerPin ? { providerPin: overrides.providerPin } : {}),
		transport: overrides.transport,
		endpoint: overrides.endpoint ?? "/v1/chat/completions",
		requestHash: overrides.requestHash,
		body: overrides.body ?? {
			messages: [{ role: "user", content: `item=${overrides.itemKey}` }],
		},
		mediaCount: overrides.mediaCount ?? 0,
		payloadBytes: overrides.payloadBytes ?? 256,
	};
}

describe("batch/index barrel export parity", () => {
	test("exports 100% of legacy batch-engine, batch-validate, and batch-selftest symbols plus v0.3.0 additions", () => {
		const modularKeys = new Set(Object.keys(modularBatch));
		for (const mod of [
			legacyBatchEngine,
			legacyBatchValidate,
			legacyBatchSelftest,
		]) {
			for (const key of Object.keys(mod)) {
				assert.equal(
					modularKeys.has(key),
					true,
					`Missing exported symbol "${key}" on packages/runtime/src/batch/index.ts`,
				);
			}
		}

		for (const v3Symbol of [
			"createAmbientBatchCallInterceptor",
			"BatchController",
			"computeAdaptiveBatchPollDelayMs",
			"admitQueuedBatchJobs",
			"persistAndSubmitBatchChunk",
			"loadBatchRequestBodiesInSlices",
		]) {
			assert.equal(
				modularKeys.has(v3Symbol),
				true,
				`Missing v0.3.0 symbol "${v3Symbol}" on packages/runtime/src/batch/index.ts`,
			);
		}
	});
});

describe("resolveBatchRoute & resolveEffectiveMinBatchSize", () => {
	test("enforces minBatchSize floor >= 2 and honors per-model/per-route enabled: false sync bypass", async () => {
		assert.equal(resolveEffectiveMinBatchSize(undefined), 2);
		assert.equal(resolveEffectiveMinBatchSize({}), 2);
		assert.equal(resolveEffectiveMinBatchSize({ minBatchSize: 1 }), 2);
		assert.equal(resolveEffectiveMinBatchSize({ minBatchSize: 0 }), 2);
		assert.equal(resolveEffectiveMinBatchSize({ minBatchSize: 4 }), 4);

		const transport = createMockBatchTransport({ id: "gateway-batch" });
		const batchConfig: AqvenBatchConfig = {
			transports: { "gateway-batch": transport },
			defaultTransport: "gateway-batch",
			routes: {
				gateway: {
					transport: "gateway-batch",
					providerPin: "upstream-fp8",
				},
				"vendor/realtime-only": {
					enabled: false,
				},
				"gateway|vendor/pinned-disabled": {
					enabled: false,
				},
			},
		};

		// Disabled by model key even when provider has an enabled route rule
		const bypassedByModel = await resolveBatchRoute({
			batchConfig,
			provider: "gateway",
			model: "vendor/realtime-only",
		});
		assert.equal(bypassedByModel, null);

		// Disabled by exact provider|model key
		const bypassedByComposite = await resolveBatchRoute({
			batchConfig,
			provider: "gateway",
			model: "vendor/pinned-disabled",
		});
		assert.equal(bypassedByComposite, null);

		// Sibling model on the same provider resolves to batch transport + providerPin
		const resolved = await resolveBatchRoute({
			batchConfig,
			provider: "gateway",
			model: "vendor/batch-eligible",
		});
		assert.ok(resolved);
		assert.equal(resolved.transport.id, "gateway-batch");
		assert.equal(resolved.batchModelId, "vendor/batch-eligible");
		assert.equal(resolved.providerPin, "upstream-fp8");
	});
});

describe("BatchWaveCollector.flushWithBypass minBatchSize >= 2", () => {
	test("bypasses 1-item bucket without creating any remote batch job", async () => {
		await withTempBatchDb(async ({ client }) => {
			await seedCampaignAndRuns(client, {
				pipelineRunId: "pr_single",
				runIds: ["run_1"],
			});
			const transport = createMockBatchTransport({ id: "mock" });
			const collector = new BatchWaveCollector();

			collector.add(
				makePendingWaveEntry({
					pipelineRunId: "pr_single",
					runId: "run_1",
					itemKey: "item-1",
					requestHash: "hash_single_001",
					transport,
				}),
			);
			assert.equal(collector.size, 1);

			const outcome = await collector.flushWithBypass(client, {
				batchConfig: { transports: { mock: transport } },
				waveIndex: 1,
			});

			assert.equal(outcome.submitted.length, 0);
			assert.equal(outcome.bypassedEntries.length, 1);
			assert.equal(outcome.bypassedEntries[0]?.runId, "run_1");
			assert.equal(transport.counters.submitBatch, 0);

			const dbJobs = await client.execute(
				"SELECT COUNT(*) AS n FROM batch_jobs",
			);
			assert.equal(Number(dbJobs.rows[0]?.n ?? 0), 0);
		});
	});

	test("submits 2-item chunk remotely and bypasses 1-item tail chunk when maxRequestsPerBatch splits 3 items into [2, 1]", async () => {
		await withTempBatchDb(async ({ client }) => {
			await seedCampaignAndRuns(client, {
				pipelineRunId: "pr_tail",
				runIds: ["run_1", "run_2", "run_3"],
			});
			const transport = createMockBatchTransport({
				id: "mock",
				capabilities: { maxRequestsPerBatch: 2 },
			});
			const collector = new BatchWaveCollector();

			for (const idx of [1, 2, 3]) {
				collector.add(
					makePendingWaveEntry({
						pipelineRunId: "pr_tail",
						runId: `run_${idx}`,
						itemKey: `item-${idx}`,
						requestHash: `hash_tail_00${idx}`,
						transport,
					}),
				);
			}

			const outcome = await collector.flushWithBypass(client, {
				batchConfig: {
					transports: { mock: transport },
					minBatchSize: 2,
					maxRequestsPerBatch: 2,
				},
				waveIndex: 1,
			});

			assert.equal(outcome.submitted.length, 1);
			assert.equal(outcome.submitted[0]?.totalRequests, 2);
			assert.equal(outcome.bypassedEntries.length, 1);
			assert.equal(outcome.bypassedEntries[0]?.itemKey, "item-3");
			assert.equal(transport.counters.submitBatch, 1);
			assert.equal(transport.submissions[0]?.requests.length, 2);
		});
	});
});

describe("createAmbientBatchCallInterceptor", () => {
	test("handles proceed_sync outside/disabled/bypassed context, throws BatchPendingSignal on collection, and returns hydrated result after completion", async () => {
		await withTempBatchDb(async ({ client, journal }) => {
			await seedCampaignAndRuns(client, {
				pipelineRunId: "pr_intercept",
				runIds: ["run_a", "run_b"],
			});

			const transport = createMockBatchTransport({
				id: "mock",
				pollsBeforeComplete: 1,
				generateResponse: (req) => ({
					json: {
						verdict: JSON.stringify(req.body).includes("alpha")
							? "approved-alpha"
							: "approved-beta",
					},
					inputTokens: 80,
					outputTokens: 20,
					costUsd: 0.0004,
				}),
			});
			const batchConfig: AqvenBatchConfig = {
				transports: { mock: transport },
				defaultTransport: "mock",
				routes: {
					"vendor/sync-only": { enabled: false },
				},
			};

			const interceptor = createAmbientBatchCallInterceptor({ client });

			const alphaCallOptions = {
				prompt: [{ role: "user", content: "Evaluate alpha payload" }],
				responseFormat: {
					type: "json",
					name: "response",
					schema: {
						type: "object",
						properties: { verdict: { type: "string" } },
						required: ["verdict"],
					},
				},
			};
			const betaCallOptions = {
				prompt: [{ role: "user", content: "Evaluate beta payload" }],
				responseFormat: alphaCallOptions.responseFormat,
			};

			// 1. Outside BatchStageContext -> proceed_sync
			const outsideOutcome = await interceptor.beforeGenerate({
				agentName: "reviewer",
				modelId: "vendor/batch-model",
				callOptions: alphaCallOptions,
			});
			assert.deepEqual(outsideOutcome, { kind: "proceed_sync" });

			const collector = new BatchWaveCollector();
			const mediaUrlCache = new Map<string, Promise<string>>();
			const syncBypassRequestKeys = new Set<string>();

			const ctxA = createBatchStageContext({
				pipelineRunId: "pr_intercept",
				pipelineId: "pipe.modular",
				runId: "run_a",
				itemKey: "item-1",
				stageId: "stage.review",
				waveIndex: 1,
				batchConfig,
				collector,
				mediaUrlCache,
				syncBypassRequestKeys,
			});

			// 2. Disabled route inside BatchStageContext -> proceed_sync
			const disabledOutcome = await withBatchStageContext(ctxA, () =>
				interceptor.beforeGenerate({
					agentName: "reviewer",
					modelId: "vendor/sync-only",
					callOptions: alphaCallOptions,
				}),
			);
			assert.deepEqual(disabledOutcome, { kind: "proceed_sync" });

			// 3. Collection pass for run_a and run_b -> throws BatchPendingSignal
			let caughtSignalA: unknown;
			await withBatchStageContext(ctxA, () =>
				withScope({ runId: "run_a", journal }, async () => {
					try {
						await interceptor.beforeGenerate({
							agentName: "reviewer",
							modelId: "vendor/batch-model",
							callOptions: alphaCallOptions,
						});
					} catch (err) {
						caughtSignalA = err;
					}
				}),
			);
			assert.ok(caughtSignalA instanceof BatchPendingSignal);
			assert.equal(interceptor.isControlSignal?.(caughtSignalA), true);
			assert.equal(isBatchPendingSignal(caughtSignalA), true);
			assert.equal(ctxA.sawPendingSignal, true);

			const ctxB = createBatchStageContext({
				pipelineRunId: "pr_intercept",
				pipelineId: "pipe.modular",
				runId: "run_b",
				itemKey: "item-2",
				stageId: "stage.review",
				waveIndex: 1,
				batchConfig,
				collector,
				mediaUrlCache,
				syncBypassRequestKeys,
			});
			await assert.rejects(
				() =>
					withBatchStageContext(ctxB, () =>
						interceptor.beforeGenerate({
							agentName: "reviewer",
							modelId: "vendor/batch-model",
							callOptions: betaCallOptions,
						}),
					),
				(err: unknown) => isBatchPendingSignal(err),
			);
			assert.equal(collector.size, 2);

			// 4. Flush wave & poll to completed
			const flushed = await collector.flushWithBypass(client, {
				batchConfig,
				waveIndex: 1,
			});
			assert.equal(flushed.submitted.length, 1);
			const pollSummary = await pollAndHydrateBatchJobs({
				client,
				batchConfig,
				pipelineRunId: "pr_intercept",
			});
			assert.equal(pollSummary.completedJobIds.length, 1);

			// 5. Hydration pass via 0-arg createAmbientBatchCallInterceptor() reading client from scope journal!
			const zeroArgInterceptor = createAmbientBatchCallInterceptor();
			const hydrateCtxA = createBatchStageContext({
				pipelineRunId: "pr_intercept",
				pipelineId: "pipe.modular",
				runId: "run_a",
				itemKey: "item-1",
				stageId: "stage.review",
				waveIndex: 2,
				batchConfig,
				collector,
				mediaUrlCache,
			});
			const hydratedOutcome = await withBatchStageContext(hydrateCtxA, () =>
				withScope({ runId: "run_a", journal }, () =>
					zeroArgInterceptor.beforeGenerate({
						agentName: "reviewer",
						modelId: "vendor/batch-model",
						callOptions: alphaCallOptions,
					}),
				),
			);
			assert.equal(hydratedOutcome.kind, "hydrated");
			if (hydratedOutcome.kind === "hydrated") {
				const gen = hydratedOutcome.result as {
					content: Array<{ type: string; text: string }>;
					providerMetadata?: { aqven?: { batchJobId?: string } };
				};
				assert.deepEqual(JSON.parse(gen.content[0]?.text ?? "{}"), {
					verdict: "approved-alpha",
				});
				assert.equal(
					gen.providerMetadata?.aqven?.batchJobId,
					flushed.submitted[0]?.batchJobId,
				);
			}
		});
	});
});

describe("BatchController single-flight, adaptive polling, and maxConcurrentBatches admission", () => {
	test("computeAdaptiveBatchPollDelayMs implements state-aware <2m / completed_requests growth (10s), x1.5 stagnant scaling up to 180s, and exponential error backoff", () => {
		// < 2m -> min(10_000, basePollMs)
		assert.equal(
			computeAdaptiveBatchPollDelayMs({
				basePollMs: 15_000,
				openBatchAgesMs: [90_000],
				random: () => 0.5,
			}),
			10_000,
		);
		assert.equal(
			computeAdaptiveBatchPollDelayMs({
				basePollMs: 2_500,
				openBatchAgesMs: [12_000],
				random: () => 0.5,
			}),
			2_500,
		);

		// >= 2m with completed_requests growth -> resets to fast 10_000ms cadence
		assert.equal(
			computeAdaptiveBatchPollDelayMs({
				basePollMs: 15_000,
				openBatchAgesMs: [15 * 60_000],
				completedRequestsGrew: true,
				stagnantPolls: 5,
				random: () => 0.5,
			}),
			10_000,
		);

		// >= 2m stagnant -> scales x1.5 per stagnant poll with jitter up to 180_000ms
		assert.equal(
			computeAdaptiveBatchPollDelayMs({
				basePollMs: 15_000,
				openBatchAgesMs: [5 * 60_000],
				stagnantPolls: 0,
				jitterRatio: 0,
			}),
			15_000,
		);
		assert.equal(
			computeAdaptiveBatchPollDelayMs({
				basePollMs: 15_000,
				openBatchAgesMs: [12 * 60_000],
				stagnantPolls: 2,
				jitterRatio: 0.1,
				random: () => 0.5,
			}),
			Math.round(15_000 * 1.5 ** 2) +
				Math.round(Math.round(15_000 * 1.5 ** 2) * 0.1 * 0.5),
		);
		assert.equal(
			computeAdaptiveBatchPollDelayMs({
				basePollMs: 45_000,
				openBatchAgesMs: [25 * 60_000],
				stagnantPolls: 10,
				jitterRatio: 0.1,
				random: () => 0.9,
			}),
			180_000,
		);

		// Exponential error backoff capped at 180_000 ms (180s)
		assert.equal(
			computeAdaptiveBatchPollDelayMs({
				basePollMs: 15_000,
				openBatchAgesMs: [5_000],
				consecutiveErrors: 1,
				jitterRatio: 0,
			}),
			30_000,
		);
		assert.equal(
			computeAdaptiveBatchPollDelayMs({
				basePollMs: 15_000,
				openBatchAgesMs: [5_000],
				consecutiveErrors: 2,
				jitterRatio: 0,
			}),
			60_000,
		);
		assert.equal(
			computeAdaptiveBatchPollDelayMs({
				basePollMs: 15_000,
				openBatchAgesMs: [5_000],
				consecutiveErrors: 5,
				jitterRatio: 0,
			}),
			180_000,
		);
	});

	test("coalesces concurrent syncNow() calls into a single-flight mutex and tracks transient error backoff + recovery", async () => {
		await withTempBatchDb(async ({ client }) => {
			await seedCampaignAndRuns(client, {
				pipelineRunId: "pr_ctrl_sf",
				runIds: ["r1", "r2"],
			});

			let activeStatusCalls = 0;
			let maxConcurrentStatusCalls = 0;
			let totalStatusCalls = 0;
			let failNextPolls = 0;

			const baseMock = createMockBatchTransport({
				id: "slow-mock",
				pollsBeforeComplete: 3,
			});
			const slowTransport: BatchTransport = {
				...baseMock,
				async getBatchStatus(externalBatchId): Promise<BatchStatusOutput> {
					activeStatusCalls += 1;
					totalStatusCalls += 1;
					maxConcurrentStatusCalls = Math.max(
						maxConcurrentStatusCalls,
						activeStatusCalls,
					);
					try {
						await new Promise((r) => setTimeout(r, 35));
						if (failNextPolls > 0) {
							failNextPolls -= 1;
							throw new Error("HTTP 503 upstream gateway timeout");
						}
						return await baseMock.getBatchStatus(externalBatchId);
					} finally {
						activeStatusCalls -= 1;
					}
				},
			};

			const batchConfig: AqvenBatchConfig = {
				transports: { "slow-mock": slowTransport },
				defaultTransport: "slow-mock",
				pollIntervalMs: 15_000,
			};

			await persistAndSubmitBatchChunk(client, {
				chunk: [
					makePendingWaveEntry({
						pipelineRunId: "pr_ctrl_sf",
						runId: "r1",
						itemKey: "item-1",
						requestHash: "sf_h1",
						transport: slowTransport,
					}),
					makePendingWaveEntry({
						pipelineRunId: "pr_ctrl_sf",
						runId: "r2",
						itemKey: "item-2",
						requestHash: "sf_h2",
						transport: slowTransport,
					}),
				],
				transport: slowTransport,
				batchConfig,
				waveIndex: 1,
			});

			let simulatedNowMs = Date.now();
			const controller = new BatchController({
				client,
				batchConfig,
				now: () => simulatedNowMs,
				jitterRatio: 0,
			});

			// Fire 6 concurrent syncNow() calls across UI / CLI / timer simultaneously
			const results = await Promise.all([
				controller.syncNow(),
				controller.syncNow(),
				controller.syncNow({ pipelineRunId: "pr_ctrl_sf" }),
				controller.syncNow(),
				controller.syncNow(),
				controller.syncNow(),
			]);

			assert.equal(maxConcurrentStatusCalls, 1);
			assert.equal(totalStatusCalls, 1);
			assert.equal(results[0]?.stillOpenJobIds.length, 1);
			// Freshly submitted batch (< 2m old) -> adaptive poll delay is min(10_000, 15_000) = 10_000ms
			assert.equal(results[0]?.nextPollDelayMs, 10_000);

			// Per-job isolated transient poll errors record pollErrors without crashing syncNow()
			// and increment consecutiveErrors backoff up to 180s when all open batches fail transiently
			failNextPolls = 2;
			const errPass1 = await controller.syncNow();
			assert.equal(errPass1.pollErrors?.length, 1);
			assert.equal(errPass1.pollErrors?.[0]?.transient, true);
			assert.equal(controller.consecutiveErrors, 1);
			assert.equal(controller.lastNextPollDelayMs, 30_000);

			const errPass2 = await controller.syncNow();
			assert.equal(errPass2.pollErrors?.length, 1);
			assert.equal(controller.consecutiveErrors, 2);
			assert.equal(controller.lastNextPollDelayMs, 60_000);

			// Advance simulated clock by 12 minutes; next poll succeeds (poll #2 of 3 -> still open, stagnantPolls = 1 -> 15000 * 1.5 = 22500ms)
			simulatedNowMs += 12 * 60_000;
			const recovered = await controller.syncNow();
			assert.equal(controller.consecutiveErrors, 0);
			assert.equal(recovered.consecutiveErrors, 0);
			assert.equal(recovered.nextPollDelayMs, 22_500);

			// Final poll (#3 of 3) settles the batch
			const settled = await controller.syncNow();
			assert.equal(settled.completedJobIds.length, 1);
			assert.equal(settled.stillOpenJobIds.length, 0);
		});
	});

	test("enforces maxConcurrentBatches admission gate, flushing queued 'collecting' batch jobs as active jobs finish, plus updateConfig/start/stop", async () => {
		await withTempBatchDb(async ({ client }) => {
			await seedCampaignAndRuns(client, {
				pipelineRunId: "pr_admit",
				runIds: ["r1", "r2", "r3", "r4", "r5", "r6"],
			});

			const mockTransport = createMockBatchTransport({
				id: "mock",
				pollsBeforeComplete: 2,
			});
			const batchConfig: AqvenBatchConfig = {
				transports: { mock: mockTransport },
				defaultTransport: "mock",
				maxConcurrentBatches: 2,
				pollIntervalMs: 40,
			};

			// Submit 3 distinct batch chunks (2 requests each) under maxConcurrentBatches = 2
			const jobRecords = [];
			for (const [chunkIdx, pair] of [
				[
					["r1", "item-1", "adm_1"],
					["r2", "item-2", "adm_2"],
				],
				[
					["r3", "item-3", "adm_3"],
					["r4", "item-4", "adm_4"],
				],
				[
					["r5", "item-5", "adm_5"],
					["r6", "item-6", "adm_6"],
				],
			].entries()) {
				const rec = await persistAndSubmitBatchChunk(client, {
					chunk: pair.map(([runId, itemKey, requestHash]) =>
						makePendingWaveEntry({
							pipelineRunId: "pr_admit",
							stageId: `stage.${chunkIdx + 1}`,
							runId: runId as string,
							itemKey: itemKey as string,
							requestHash: requestHash as string,
							transport: mockTransport,
						}),
					),
					transport: mockTransport,
					batchConfig,
					waveIndex: 1,
				});
				jobRecords.push(rec);
			}

			// First 2 chunks submitted immediately; 3rd chunk parked in 'collecting'!
			assert.equal(mockTransport.counters.submitBatch, 2);
			assert.equal(jobRecords[0]?.status, "in_progress");
			assert.equal(jobRecords[1]?.status, "in_progress");
			assert.equal(jobRecords[2]?.status, "collecting");
			assert.equal(jobRecords[2]?.externalBatchId, "");

			const controller = new BatchController({
				client,
				batchConfig,
				initialDelayMs: 5_000,
			});

			// Sync 1: active 2 batches are on poll 1 of 2 (still in_progress) -> 3rd stays 'collecting'
			const sync1 = await controller.syncNow();
			assert.equal(sync1.completedJobIds.length, 0);
			assert.equal(sync1.admittedJobIds.length, 0);
			assert.equal(mockTransport.counters.submitBatch, 2);

			// Sync 2: first 2 batches complete on poll 2 of 2 -> frees slots and admits 3rd 'collecting' batch!
			const sync2 = await controller.syncNow();
			assert.equal(sync2.completedJobIds.length, 2);
			assert.deepEqual(sync2.admittedJobIds, [jobRecords[2]?.batchJobId]);
			assert.equal(mockTransport.counters.submitBatch, 3);

			// Live config reload + start/stop background loop drives 3rd batch through remaining 2 polls to 'completed'
			controller.start();
			assert.equal(controller.isRunning, true);
			controller.updateConfig({
				...batchConfig,
				pollIntervalMs: 15,
				maxConcurrentBatches: 4,
			});
			assert.equal(controller.config.maxConcurrentBatches, 4);

			const deadline = Date.now() + 2_000;
			let thirdStatus = "";
			while (Date.now() < deadline) {
				const row = (
					await client.execute({
						sql: "SELECT status FROM batch_jobs WHERE batch_job_id = ?",
						args: [jobRecords[2]?.batchJobId ?? ""],
					})
				).rows[0];
				thirdStatus = String(row?.status ?? "");
				if (thirdStatus === "completed") break;
				await new Promise((r) => setTimeout(r, 20));
			}
			controller.stop();
			assert.equal(controller.isRunning, false);
			assert.equal(thirdStatus, "completed");
		});
	});
});

describe("validatePipelineBatchReadiness & selfTestPipelineBatch", () => {
	const urlOnlyCaps: BatchTransportCapabilities = {
		...FULL_MOCK_BATCH_CAPABILITIES,
		inlineBase64Images: false,
		imageUrls: true,
	};

	function makeVisionPipeline() {
		const inputSchema = z
			.object({
				inlinePhoto: mediaBase64("image/jpeg"),
				remoteThumb: mediaUrl("image/png"),
			})
			.strict();
		const outputSchema = z.object({ label: z.string().min(1) }).strict();
		const agent = defineAgent({
			name: "vision-agent",
			model: "provider-a/vlm-fast",
			instructions: "Classify visual assets.",
		});
		const infer = defineInference({
			agent,
			input: inputSchema,
			prompt: (x) => JSON.stringify(x),
			output: outputSchema,
		});
		const probe = defineProbe({
			id: "modular.vision",
			version: 1,
			workflow: defineWorkflow({
				id: "modular.vision",
				input: inputSchema,
				result: outputSchema,
				inferences: { infer },
				build: (deps, { chain }) =>
					chain.andAgent({ id: "classify", inference: deps.infer }),
			}),
		});
		return definePipeline({
			id: "modular.vision-pipeline",
			version: 1,
			input: inputSchema,
			prepareItems: async () => [
				{
					key: "asset-1",
					input: {
						inlinePhoto: "aGVsbG8=",
						remoteThumb: "https://assets.example.test/1.png",
					},
				},
				{
					key: "asset-2",
					input: {
						inlinePhoto: "d29ybGQ=",
						remoteThumb: "https://assets.example.test/2.png",
					},
				},
			],
			build: ({ chain }) => chain.andProbe(probe),
		});
	}

	test("flags minBatchSize < 2 with batch-invalid-min-batch-size and checks media capabilities", () => {
		const pipeline = makeVisionPipeline();
		const urlOnlyTransport = createMockBatchTransport({
			id: "url-only",
			capabilities: urlOnlyCaps,
		});

		const badMinReport = validatePipelineBatchReadiness(
			pipeline,
			defineAqvenConfig({
				batch: {
					transports: { "url-only": urlOnlyTransport },
					minBatchSize: 1,
					stageMedia: async (m) => `https://cdn.example.test/${m.sha256}`,
				},
			}),
		);
		assert.equal(badMinReport.ready, false);
		assert.equal(
			badMinReport.issues.some(
				(i) => i.code === "batch-invalid-min-batch-size",
			),
			true,
		);

		const strictMissingStager = validatePipelineBatchReadiness(
			pipeline,
			defineAqvenConfig({
				batch: {
					transports: { "url-only": urlOnlyTransport },
					minBatchSize: 2,
					onUnsupportedMedia: "error",
				},
			}),
		);
		assert.equal(strictMissingStager.ready, false);
		assert.equal(
			strictMissingStager.issues.some(
				(i) => i.code === "batch-unsupported-media",
			),
			true,
		);

		const readyWithStager = validatePipelineBatchReadiness(
			pipeline,
			defineAqvenConfig({
				batch: {
					transports: { "url-only": urlOnlyTransport },
					minBatchSize: 2,
					onUnsupportedMedia: "error",
					stageMedia: async (m) => `https://cdn.example.test/${m.sha256}`,
				},
			}),
		);
		assert.equal(readyWithStager.ready, true);
		assert.equal(readyWithStager.stages[0]?.mode, "batch");
	});

	test("selfTestPipelineBatch passes $0 end-to-end with simulateDisconnect", async () => {
		const pipeline = makeVisionPipeline();
		const urlOnlyTransport = createMockBatchTransport({
			id: "url-only",
			capabilities: urlOnlyCaps,
		});

		const report = await selfTestPipelineBatch(pipeline, {
			datasetRef: "mem:selftest",
			limit: 2,
			simulateDisconnect: true,
			config: defineAqvenConfig({
				batch: {
					transports: { "url-only": urlOnlyTransport },
					minBatchSize: 2,
					onUnsupportedMedia: "error",
					stageMedia: async (m) => `https://cdn.example.test/${m.sha256}`,
				},
			}),
		});

		assert.equal(
			report.passed,
			true,
			`Expected selftest pass, got issues: ${report.issues.join("; ")}`,
		);
		assert.equal(report.disconnectSimulated, true);
		assert.equal(report.status, "done");
		assert.equal(report.batchJobsCount, 1);
		assert.equal(report.batchRequestsCount, 2);
	});
});
