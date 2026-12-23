import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { createPlatformDb } from "@aqven/db";
import { DEFERRED_LOCAL_FILE_URLS_SYMBOL } from "@aqven/patterns";
import { wrapModelObjectForExecution } from "../execution/model-middleware";
import type { LlmCallInterceptor, LlmQueuePort } from "../ports/llm-port";
import { BatchWaveCollector } from "./collector";
import {
	extractOffendingCustomId,
	isBatchWideConfigurationError,
	pollAndHydrateBatchJobs,
} from "./poller";
import type { AqvenBatchConfig, BatchTransport } from "./types";

describe("multimodal LlmQueue slot gating & batch poller hardening", () => {
	test("extractOffendingCustomId and isBatchWideConfigurationError reject batch-wide schema mismatches", () => {
		const vertexMismatch =
			"Batch request 'req_a2f7498d008c0552aedb' cannot share an upstream input with the requests before it: Split the requests into one batch per configuration.";
		assert.equal(isBatchWideConfigurationError(vertexMismatch), true);
		assert.equal(
			extractOffendingCustomId(vertexMismatch, [
				"req_11111111111111111111",
				"req_a2f7498d008c0552aedb",
			]),
			undefined,
		);

		const genuinePoison =
			"Request req_a2f7498d008c0552aedb failed safety screening: IMAGE_SAFETY";
		assert.equal(isBatchWideConfigurationError(genuinePoison), false);
		assert.equal(
			extractOffendingCustomId(genuinePoison, [
				"req_11111111111111111111",
				"req_a2f7498d008c0552aedb",
			]),
			"req_a2f7498d008c0552aedb",
		);
	});

	test("pollAndHydrateBatchJobs preserves custom route.batchModelId on fallbackProviderPins failover and blocks batch-wide poison-pill loops", async () => {
		const tmpDir = mkdtempSync(path.join(os.tmpdir(), "aqven-batch-hard-"));
		const dbUrl = `file:${path.join(tmpDir, "test.db")}`;
		const client = await createPlatformDb(dbUrl);
		try {
			const submittedBatches: Array<{
				modelId: string;
				providerPin?: string;
				count: number;
			}> = [];
			let statusMode: "url_timeout" | "provider_down" | "schema_mismatch" =
				"url_timeout";

			const mockTransport: BatchTransport = {
				id: "gateway",
				capabilities: {
					structuredOutputs: true,
					embeddings: false,
					imageUrls: true,
					inlineBase64Images: false,
					fileUrls: true,
					inlineBase64Files: false,
					videoUrls: false,
					inlineVideo: false,
					audioUrls: false,
					inlineAudio: false,
					maxRequestsPerBatch: 1_000,
					maxBytesPerBatch: 50 * 1024 * 1024,
				},
				async submitBatch(input) {
					submittedBatches.push({
						modelId: input.modelId,
						providerPin: input.providerPin,
						count: input.requests.length,
					});
					return {
						externalBatchId: `ext_${submittedBatches.length}`,
						status: "validating",
						batchModelId: input.modelId,
						...(input.providerPin
							? { providerObserved: input.providerPin }
							: {}),
					};
				},
				async getBatchStatus(externalBatchId) {
					if (statusMode === "url_timeout") {
						return {
							externalBatchId,
							status: "failed",
							totalRequests: 3,
							completedRequests: 0,
							failedRequests: 3,
							error:
								'HTTP 400: failed to download image: Get "https://unreachable-host.example/assets/broken.jpg": context deadline exceeded',
						};
					}
					if (statusMode === "provider_down") {
						return {
							externalBatchId,
							status: "failed",
							totalRequests: 2,
							completedRequests: 0,
							failedRequests: 2,
							error: "Upstream batch queue temporarily unavailable",
						};
					}
					return {
						externalBatchId,
						status: "failed",
						totalRequests: 2,
						completedRequests: 0,
						failedRequests: 2,
						offendingCustomId: "req_second",
						error:
							"Batch request 'req_second' cannot share an upstream input with the requests before it. Split the requests into one batch per configuration.",
					};
				},
				async getBatchResults() {
					return [];
				},
			};

			const batchConfig: AqvenBatchConfig = {
				transports: { gateway: mockTransport },
				defaultTransport: "gateway",
				minBatchSize: 2,
				routes: {
					"vendor/vision-lite": {
						transport: "gateway",
						batchModelId: "vendor/vision-batch-v2:batch",
						providerPin: "host-alpha",
						fallbackProviderPins: ["host-beta"],
					},
				},
			};

			await client.execute({
				sql: "INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('h_pipe', 'pipeline', 'pipe.alpha', '1', '{}')",
				args: [],
			});
			await client.execute({
				sql: "INSERT INTO definitions (hash, kind, id, version, content_json) VALUES ('h_probe', 'probe', 'probe.vision', '1', '{}')",
				args: [],
			});
			await client.execute({
				sql: `INSERT INTO pipeline_runs (
				        pipeline_run_id, pipeline_hash, pipeline_id, kind, status,
				        dataset_ref, mode, on_check_fail, concurrency, items_total
				      ) VALUES ('pr_1', 'h_pipe', 'pipe.alpha', 'smoke', 'waiting_batch', 'mem', 'settle', 'block', 4, 3)`,
				args: [],
			});
			for (let idx = 1; idx <= 3; idx += 1) {
				await client.execute({
					sql: `INSERT INTO runs (
					        run_id, probe_hash, probe_id, kind, status, dataset_ref,
					        input_hash, pipeline_run_id, pipeline_id, item_key, resolved_policy_json
					      ) VALUES (?, 'h_probe', 'probe.vision', 'smoke', 'suspended', 'mem', ?, 'pr_1', 'pipe.alpha', ?, '{}')`,
					args: [`run_${idx}`, `ih_${idx}`, `item_${idx}`],
				});
			}

			// Submit 3 items: 1 with unreachable URL, 2 clean
			const collector = new BatchWaveCollector();
			const makeBody = (imgUrl: string) => {
				const body = {
					messages: [
						{
							role: "user",
							content: [
								{ type: "text", text: "Classify image" },
								{ type: "image_url", image_url: { url: imgUrl } },
							],
						},
					],
				};
				return { body, json: JSON.stringify(body) };
			};
			const b1 = makeBody("https://unreachable-host.example/assets/broken.jpg");
			const b2 = makeBody("https://cdn.example/assets/clean-1.jpg");
			const b3 = makeBody("https://cdn.example/assets/clean-2.jpg");

			for (const [idx, b] of [b1, b2, b3].entries()) {
				collector.add({
					pipelineRunId: "pr_1",
					pipelineId: "pipe.alpha",
					runId: `run_${idx + 1}`,
					itemKey: `item_${idx + 1}`,
					stageId: "stage.vision",
					agentName: "vision-agent",
					endpoint: "/v1/chat/completions",
					transport: mockTransport,
					modelRequested: "vendor/vision-lite",
					batchModelId: "vendor/vision-batch-v2:batch",
					providerPin: "host-alpha",
					requestHash: `hash_${idx + 1}`,
					body: b.body,
					requestJson: b.json,
					payloadBytes: b.json.length,
					mediaCount: 1,
				});
			}
			await collector.flush(client, {
				batchConfig,
				waveIndex: 1,
			});
			assert.equal(submittedBatches.length, 1);
			assert.equal(submittedBatches[0]?.count, 3);

			// 1) Media URL timeout quarantines ONLY the 1 broken URL item and resubmits 2 clean items
			const poll1 = await pollAndHydrateBatchJobs({ client, batchConfig });
			assert.equal(poll1.quarantinedItems.length, 1);
			assert.equal(poll1.quarantinedItems[0]?.itemKey, "item_1");
			assert.equal(poll1.resubmittedJobIds.length, 1);
			assert.equal(submittedBatches.length, 2);
			assert.equal(submittedBatches[1]?.count, 2);
			assert.equal(
				submittedBatches[1]?.modelId,
				"vendor/vision-batch-v2:batch",
			);

			// 2) Provider failure auto-reroutes to `host-beta` while preserving `vendor/vision-batch-v2:batch`!
			statusMode = "provider_down";
			const poll2 = await pollAndHydrateBatchJobs({ client, batchConfig });
			assert.equal(poll2.resubmittedJobIds.length, 1);
			assert.equal(submittedBatches.length, 3);
			assert.equal(submittedBatches[2]?.providerPin, "host-beta");
			assert.equal(
				submittedBatches[2]?.modelId,
				"vendor/vision-batch-v2:batch",
			);

			// 3) Batch-wide schema mismatch (`cannot share an upstream input`) MUST NOT quarantine 1 item or resubmit!
			statusMode = "schema_mismatch";
			const poll3 = await pollAndHydrateBatchJobs({ client, batchConfig });
			assert.equal(poll3.quarantinedItems.length, 0);
			assert.equal(poll3.resubmittedJobIds.length, 0);
			assert.equal(submittedBatches.length, 3);
		} finally {
			client.close();
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	test("wrapModelObjectForExecution hydrates deferred file:// URLs strictly inside LlmQueue slot", async () => {
		const tmpDir = mkdtempSync(path.join(os.tmpdir(), "aqven-slot-media-"));
		try {
			const filePath = path.join(tmpDir, "asset.png");
			const expectedBytes = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
			writeFileSync(filePath, expectedBytes);

			const events: string[] = [];
			const mockQueue: LlmQueuePort = {
				async acquireSlot() {
					events.push("slot_acquired");
					return {
						leaseId: "lease_1",
						queueWaitMs: 0,
						maxQuotaWaitMs: 60_000,
						async release() {
							events.push("slot_released");
						},
					};
				},
				async reportRateLimit() {
					return 0;
				},
				async waitForBackpressure() {},
				maxQuotaWaitMsOf() {
					return 60_000;
				},
			};
			const noopInterceptor: LlmCallInterceptor = {
				isControlSignal: () => false,
				async beforeGenerate(input) {
					const callOpts = input.callOptions as {
						prompt?: Array<{ content?: Array<{ data?: unknown }> }>;
					};
					// Before slot acquisition, prompt still holds lightweight URL, NOT bytes!
					const preSlotData = callOpts.prompt?.[0]?.content?.[0]?.data;
					assert(preSlotData instanceof URL);
					events.push("before_generate_saw_url");
					return { kind: "proceed_sync" };
				},
				async afterGenerate() {},
			};

			const rawModel = {
				specificationVersion: "v3",
				provider: "test-vlm",
				modelId: "vision-1",
				async doGenerate(callOpts: {
					prompt: Array<{ content: Array<{ data: unknown }> }>;
				}) {
					events.push("do_generate_called");
					const inSlotData = callOpts.prompt[0]?.content[0]?.data;
					assert(inSlotData instanceof Uint8Array);
					assert.deepEqual(Buffer.from(inSlotData), expectedBytes);
					return {
						content: [{ type: "text", text: "ok" }],
						finishReason: "stop",
						usage: { inputTokens: 10, outputTokens: 2 },
					};
				},
			};

			const wrapped = wrapModelObjectForExecution(
				{
					agentName: "vision-worker",
					attemptTimeoutMs: 5_000,
					llmQueue: mockQueue,
					llmCallInterceptor: noopInterceptor,
					resolveModelRef: (m) => m,
				},
				rawModel,
				"vision-1",
				0,
			);
			assert.equal(
				(wrapped as Record<symbol, unknown>)[DEFERRED_LOCAL_FILE_URLS_SYMBOL],
				true,
			);

			const originalCall = {
				prompt: [
					{
						role: "user",
						content: [
							{
								type: "file",
								data: pathToFileURL(filePath),
								mediaType: "image/png",
							},
						],
					},
				],
			};
			await (wrapped.doGenerate as (opts: unknown) => Promise<unknown>)(
				originalCall,
			);

			assert.deepEqual(events, [
				"before_generate_saw_url",
				"slot_acquired",
				"do_generate_called",
				"slot_released",
			]);
			// Caller's prompt object still retains only the lightweight URL handle
			assert(originalCall.prompt[0]?.content[0]?.data instanceof URL);
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
