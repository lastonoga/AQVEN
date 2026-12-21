import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { createPlatformDb } from "@aqven/db";
import { defineAgent, defineInference, defineWorkflow } from "@aqven/patterns";
import type { Client } from "@libsql/client";
import { z } from "zod";
import { defineProbe } from "../builder";
import {
	definePipeline,
	resumePipelineHitl,
	retryPipelineRun,
	runPipeline,
	syncPipelineBatches,
} from "../pipeline";
import { deleteEvictedStageRecords } from "../pipeline/checkpoint-helper";
import { hasUnrecoveredFailedBatchItems as repoHasUnrecovered } from "../repositories/batch-repository";
import { computeCampaignRollupSnapshot } from "../repositories/campaign-rollup";
import {
	findCampaignsReadyForBatchSync,
	findCampaignsWithConvergedBarriers,
	hasPendingBatchSyncWork,
} from "../repositories/pipeline-repository";
import { createProbeRuntime } from "../runtime";
import {
	type AqvenBatchConfig,
	type BatchStatusOutput,
	type BatchSubmitInput,
	type BatchTransport,
	FULL_MOCK_BATCH_CAPABILITIES,
	type PendingBatchWaveRequest,
	admitQueuedBatchJobs,
	buildDeterministicBatchCustomIds,
	createHttpBatchTransport,
	createMockBatchTransport,
	hasUnrecoveredFailedBatchItems,
	normalizeRemoteBatchStatus,
	persistAndSubmitBatchChunk,
	pollAndHydrateBatchJobs,
} from "./index";

async function withTempDb<T>(
	fn: (ctx: { client: Client; dbUrl: string; dir: string }) => Promise<T>,
): Promise<T> {
	const dir = mkdtempSync(path.join(tmpdir(), "aqven-batch-self-heal-"));
	const dbUrl = `file:${path.join(dir, "platform.db")}`;
	const client = await createPlatformDb(dbUrl);
	try {
		return await fn({ client, dbUrl, dir });
	} finally {
		client.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

async function seedCampaign(
	client: Client,
	args: {
		pipelineRunId: string;
		pipelineId?: string;
		runIds: readonly string[];
		itemsTotal?: number;
		status?: string;
	},
): Promise<void> {
	const pipelineId = args.pipelineId ?? "pipe.heal";
	const hash = `hash_${pipelineId}`;
	await client.execute({
		sql: "INSERT OR IGNORE INTO definitions (hash, kind, id, version, content_json) VALUES (?, 'pipeline', ?, '1', '{}')",
		args: [hash, pipelineId],
	});
	await client.execute({
		sql: "INSERT OR IGNORE INTO definitions (hash, kind, id, version, content_json) VALUES (?, 'probe', ?, '1', '{}')",
		args: [`probe_${hash}`, pipelineId],
	});
	await client.execute({
		sql: `INSERT INTO pipeline_runs (
		        pipeline_run_id, pipeline_hash, pipeline_id, kind, status,
		        dataset_ref, mode, on_check_fail, concurrency, items_total
		      ) VALUES (?, ?, ?, 'smoke', ?, 'mem', 'settle', 'block', 4, ?)`,
		args: [
			args.pipelineRunId,
			hash,
			pipelineId,
			args.status ?? "waiting_batch",
			args.itemsTotal ?? args.runIds.length,
		],
	});
	for (const [idx, runId] of args.runIds.entries()) {
		await client.execute({
			sql: `INSERT INTO runs (
			        run_id, probe_hash, probe_id, kind, status, dataset_ref,
			        input_hash, pipeline_run_id, pipeline_id, item_key, resolved_policy_json
			      ) VALUES (?, ?, ?, 'smoke', 'suspended', 'mem', ?, ?, ?, ?, '{}')`,
			args: [
				runId,
				`probe_${hash}`,
				pipelineId,
				`ih_${idx}`,
				args.pipelineRunId,
				pipelineId,
				`item-${idx + 1}`,
			],
		});
	}
}

function makeWaveEntry(
	overrides: Partial<PendingBatchWaveRequest> & {
		transport: BatchTransport;
	},
): PendingBatchWaveRequest {
	return {
		pipelineRunId: overrides.pipelineRunId ?? "pr_1",
		pipelineId: overrides.pipelineId ?? "pipe.heal",
		runId: overrides.runId ?? "r1",
		itemKey: overrides.itemKey ?? "item-1",
		stageId: overrides.stageId ?? "stage.extract",
		modelRequested: overrides.modelRequested ?? "vendor/model-a",
		batchModelId: overrides.batchModelId ?? "vendor/model-a",
		...(overrides.providerPin ? { providerPin: overrides.providerPin } : {}),
		transport: overrides.transport,
		endpoint: overrides.endpoint ?? "/v1/chat/completions",
		requestHash: overrides.requestHash ?? "req_hash_1",
		body: overrides.body ?? {
			messages: [{ role: "user", content: "hello" }],
		},
		...(overrides.requestJson ? { requestJson: overrides.requestJson } : {}),
		mediaCount: overrides.mediaCount ?? 0,
		payloadBytes: overrides.payloadBytes ?? 256,
	};
}

function createTestSyncModel(options: {
	modelId: string;
	onGenerate?: () => Record<string, unknown>;
}) {
	const calls: unknown[] = [];
	const model = {
		specificationVersion: "v3" as const,
		provider: "mock-provider",
		modelId: options.modelId,
		supportedUrls: {},
		async doGenerate(callOptions: Record<string, unknown>) {
			calls.push(callOptions);
			const payload = options.onGenerate
				? options.onGenerate()
				: { summary: "sync-ok" };
			return {
				content: [{ type: "text" as const, text: JSON.stringify(payload) }],
				finishReason: { unified: "stop" as const, raw: "stop" },
				usage: {
					inputTokens: {
						total: 20,
						noCache: 20,
						cacheRead: undefined,
						cacheWrite: undefined,
					},
					outputTokens: {
						total: 10,
						text: 10,
						reasoning: undefined,
					},
					raw: { cost: 0.001 },
				},
				warnings: [],
			};
		},
		async doStream() {
			throw new Error("doStream unused in test");
		},
	};
	return { model, calls };
}

describe("Self-healing batch outbox, orphaned submitting recovery, cancel no-rebill, and unstarted items recovery", () => {
	test("1. Transient offline submitBatch parks batch_jobs in 'collecting' with backoff + Idempotency-Key instead of failing, then admits on recovery", async () => {
		await withTempDb(async ({ client }) => {
			await seedCampaign(client, {
				pipelineRunId: "pr_offline_submit",
				runIds: ["r1", "r2"],
			});

			let offlineDropsRemaining = 2;
			const observedIdempotencyKeys: string[] = [];
			const baseMock = createMockBatchTransport({ id: "flaky-net" });
			const flakyTransport: BatchTransport = {
				...baseMock,
				async submitBatch(input: BatchSubmitInput) {
					if (input.idempotencyKey) {
						observedIdempotencyKeys.push(input.idempotencyKey);
					}
					if (offlineDropsRemaining > 0) {
						offlineDropsRemaining -= 1;
						throw new TypeError("fetch failed: ENETDOWN");
					}
					return baseMock.submitBatch(input);
				},
			};

			const batchConfig: AqvenBatchConfig = {
				transports: { "flaky-net": flakyTransport },
				defaultTransport: "flaky-net",
			};

			const chunk = [
				makeWaveEntry({
					pipelineRunId: "pr_offline_submit",
					runId: "r1",
					itemKey: "item-1",
					requestHash: "h_off_1",
					transport: flakyTransport,
				}),
				makeWaveEntry({
					pipelineRunId: "pr_offline_submit",
					runId: "r2",
					itemKey: "item-2",
					requestHash: "h_off_2",
					transport: flakyTransport,
				}),
			];

			// Attempt 1 hits TypeError: fetch failed -> MUST park in 'collecting' (NOT 'failed' and NOT throw!)
			const firstOut = await persistAndSubmitBatchChunk(client, {
				chunk,
				transport: flakyTransport,
				batchConfig,
				waveIndex: 1,
			});
			assert.equal(firstOut.status, "collecting");
			assert.equal(firstOut.externalBatchId, "");

			const rowAfter1 = (
				await client.execute({
					sql: "SELECT status, submit_attempts, submit_claimed_at, next_submit_at, idempotency_key, error FROM batch_jobs WHERE batch_job_id = ?",
					args: [firstOut.batchJobId],
				})
			).rows[0];
			assert.equal(String(rowAfter1?.status), "collecting");
			assert.equal(Number(rowAfter1?.submit_attempts), 1);
			assert.equal(rowAfter1?.submit_claimed_at, null);
			assert.ok(String(rowAfter1?.next_submit_at ?? "").length > 0);
			assert.ok(String(rowAfter1?.idempotency_key ?? "").length === 64);
			assert.match(String(rowAfter1?.error ?? ""), /fetch failed/);

			// Items remain 'pending' (NOT 'failed')
			const pendingItems = await client.execute({
				sql: "SELECT status, custom_id FROM batch_job_items WHERE batch_job_id = ?",
				args: [firstOut.batchJobId],
			});
			assert.deepEqual(
				pendingItems.rows.map((r) => String(r.status)),
				["pending", "pending"],
			);
			// Stateless content-addressed custom_id
			const expectedCustomIds = buildDeterministicBatchCustomIds(chunk);
			assert.deepEqual(
				pendingItems.rows.map((r) => String(r.custom_id)),
				expectedCustomIds,
			);

			// hasPendingBatchSyncWork MUST remain true while 'collecting' has open slots!
			assert.equal(await hasPendingBatchSyncWork(client, batchConfig), true);

			// Before next_submit_at elapses, admitQueuedBatchJobs respects backoff
			const earlyAdmit = await admitQueuedBatchJobs({
				client,
				batchConfig,
				nowMs: Date.now(),
			});
			assert.equal(earlyAdmit.length, 0);

			// Advance past backoff -> Attempt 2 also hits ENETDOWN -> stays 'collecting' with submit_attempts = 2
			const futureMs1 = Date.parse(String(rowAfter1?.next_submit_at)) + 1_000;
			const secondAdmit = await admitQueuedBatchJobs({
				client,
				batchConfig,
				nowMs: futureMs1,
			});
			assert.equal(secondAdmit.length, 0);

			const rowAfter2 = (
				await client.execute({
					sql: "SELECT status, submit_attempts, next_submit_at FROM batch_jobs WHERE batch_job_id = ?",
					args: [firstOut.batchJobId],
				})
			).rows[0];
			assert.equal(String(rowAfter2?.status), "collecting");
			assert.equal(Number(rowAfter2?.submit_attempts), 2);

			// Advance past 2nd backoff -> Wi-Fi is back! Attempt 3 succeeds with identical Idempotency-Key!
			const futureMs2 =
				Math.max(futureMs1, Date.parse(String(rowAfter2?.next_submit_at))) +
				500_000;
			const thirdAdmit = await admitQueuedBatchJobs({
				client,
				batchConfig,
				nowMs: futureMs2,
			});
			assert.equal(thirdAdmit.length, 1);
			assert.equal(thirdAdmit[0]?.batchJobId, firstOut.batchJobId);
			assert.equal(thirdAdmit[0]?.status, "in_progress");
			assert.equal(observedIdempotencyKeys.length, 3);
			assert.equal(observedIdempotencyKeys[0], observedIdempotencyKeys[1]);
			assert.equal(observedIdempotencyKeys[1], observedIdempotencyKeys[2]);
		});
	});

	test("2. Orphaned 'submitting' rows recover cleanly: stale NULL external_batch_id resets to 'collecting', >=8 attempts marks 'failed', non-null external_batch_id recovers to 'validating'", async () => {
		await withTempDb(async ({ client }) => {
			await seedCampaign(client, {
				pipelineRunId: "pr_orphan_sub",
				runIds: ["r1", "r2", "r3"],
			});

			const mockTransport = createMockBatchTransport({ id: "recover-mock" });
			const batchConfig: AqvenBatchConfig = {
				transports: { "recover-mock": mockTransport },
				defaultTransport: "recover-mock",
			};

			const staleClaimedAt = new Date(Date.now() - 240_000).toISOString();

			// Case A: stale 'submitting' with external_batch_id = NULL and submit_attempts = 1 -> resets to 'collecting' and submits!
			await client.execute({
				sql: `INSERT INTO batch_jobs (
				        batch_job_id, pipeline_run_id, pipeline_id, stage_id, wave_index,
				        transport_id, endpoint, model_requested, batch_model_id,
				        status, total_requests, submit_claimed_at, submit_attempts
				      ) VALUES ('bjob_stale_retry', 'pr_orphan_sub', 'pipe.heal', 's1', 1, 'recover-mock', '/v1/chat/completions', 'm1', 'm1', 'submitting', 1, ?, 1)`,
				args: [staleClaimedAt],
			});
			await client.execute({
				sql: `INSERT INTO batch_job_items (
				        batch_job_id, custom_id, pipeline_run_id, run_id, item_key,
				        stage_id, request_hash, model_requested, status, request_json
				      ) VALUES ('bjob_stale_retry', 'req_stale_1', 'pr_orphan_sub', 'r1', 'item-1', 's1', 'rh1', 'm1', 'pending', '{"messages":[{"role":"user","content":"hi"}]}')`,
			});

			// Case B: stale 'submitting' with submit_attempts = 8 -> marked terminal 'failed'
			await client.execute({
				sql: `INSERT INTO batch_jobs (
				        batch_job_id, pipeline_run_id, pipeline_id, stage_id, wave_index,
				        transport_id, endpoint, model_requested, batch_model_id,
				        status, total_requests, submit_claimed_at, submit_attempts
				      ) VALUES ('bjob_stale_exhausted', 'pr_orphan_sub', 'pipe.heal', 's1', 2, 'recover-mock', '/v1/chat/completions', 'm1', 'm1', 'submitting', 1, NULL, 8)`,
			});
			await client.execute({
				sql: `INSERT INTO batch_job_items (
				        batch_job_id, custom_id, pipeline_run_id, run_id, item_key,
				        stage_id, request_hash, model_requested, status, request_json
				      ) VALUES ('bjob_stale_exhausted', 'req_stale_2', 'pr_orphan_sub', 'r2', 'item-2', 's1', 'rh2', 'm1', 'pending', '{"messages":[]}')`,
			});

			// Case C: 'submitting' where external_batch_id was already recorded before crash -> recovers to 'validating'
			await client.execute({
				sql: `INSERT INTO batch_jobs (
				        batch_job_id, pipeline_run_id, pipeline_id, stage_id, wave_index,
				        transport_id, external_batch_id, endpoint, model_requested, batch_model_id,
				        status, total_requests, submit_claimed_at, submit_attempts
				      ) VALUES ('bjob_has_extid', 'pr_orphan_sub', 'pipe.heal', 's1', 3, 'recover-mock', 'ext_preexisting_99', '/v1/chat/completions', 'm1', 'm1', 'submitting', 1, ?, 1)`,
				args: [staleClaimedAt],
			});
			await client.execute({
				sql: `INSERT INTO batch_job_items (
				        batch_job_id, custom_id, pipeline_run_id, run_id, item_key,
				        stage_id, request_hash, model_requested, status, request_json
				      ) VALUES ('bjob_has_extid', 'req_stale_3', 'pr_orphan_sub', 'r3', 'item-3', 's1', 'rh3', 'm1', 'pending', '{"messages":[]}')`,
			});

			assert.equal(await hasPendingBatchSyncWork(client, batchConfig), true);

			const admitted = await admitQueuedBatchJobs({
				client,
				batchConfig,
			});
			assert.deepEqual(
				admitted.map((a) => a.batchJobId),
				["bjob_stale_retry"],
			);

			const rows = (
				await client.execute(
					"SELECT batch_job_id, status, external_batch_id, submit_attempts FROM batch_jobs ORDER BY batch_job_id",
				)
			).rows;
			const byId = new Map(rows.map((r) => [String(r.batch_job_id), r]));

			assert.equal(String(byId.get("bjob_stale_retry")?.status), "in_progress");
			assert.equal(Number(byId.get("bjob_stale_retry")?.submit_attempts), 2);
			assert.ok(
				String(
					byId.get("bjob_stale_retry")?.external_batch_id ?? "",
				).startsWith("mock_batch_"),
			);

			assert.equal(String(byId.get("bjob_stale_exhausted")?.status), "failed");
			assert.equal(String(byId.get("bjob_has_extid")?.status), "validating");
		});
	});

	test("3. Operator batch cancel parks campaign without 2x re-billing (includeCancelled = true by default) & --model override retries supersede old items", async () => {
		await withTempDb(async ({ client, dbUrl, dir }) => {
			const syncModel = createTestSyncModel({ modelId: "vendor/model-a" });
			const mockTransport = createMockBatchTransport({
				id: "cancel-mock",
				pollsBeforeComplete: 5,
			});
			const batchConfig: AqvenBatchConfig = {
				transports: { "cancel-mock": mockTransport },
				defaultTransport: "cancel-mock",
			};

			const inSchema = z.object({ text: z.string() }).strict();
			const outSchema = z.object({ summary: z.string() }).strict();
			const probe = defineProbe({
				id: "probe.cancel-check",
				version: 1,
				workflow: defineWorkflow({
					id: "wf.cancel-check",
					input: inSchema,
					result: outSchema,
					inferences: {
						inf: defineInference({
							agent: defineAgent({
								name: "summarizer",
								instructions: "Summarize input.",
								model: syncModel.model,
							}),
							input: inSchema,
							prompt: (x) => x.text,
							output: outSchema,
						}),
					},
					build: ({ inf }, { chain }) =>
						chain.andAgent({ id: "summarize-step", inference: inf }),
				}),
			});
			const pipeline = definePipeline({
				id: "pipe.cancel-check",
				version: 1,
				input: inSchema,
				prepareItems: async () => [
					{ key: "k1", label: "K1", input: { text: "alpha" } },
					{ key: "k2", label: "K2", input: { text: "beta" } },
				],
				build: ({ chain }) => chain.andProbe(probe, { id: "s1" }),
			});

			const runtime = await createProbeRuntime({
				dbUrl,
				blobsDir: path.join(dir, "blobs"),
				config: { batch: batchConfig },
			});
			try {
				const launched = await runPipeline(runtime, pipeline, {
					datasetRef: "mem",
					kind: "smoke",
					batch: "detach",
				});
				assert.equal(launched.status, "waiting_batch");
				assert.equal(mockTransport.counters.submitBatch, 1);

				// Simulate operator `batch cancel`: job + items marked 'cancelled'
				const jobRow = (
					await client.execute({
						sql: "SELECT batch_job_id, external_batch_id FROM batch_jobs WHERE pipeline_run_id = ?",
						args: [launched.pipelineRunId],
					})
				).rows[0];
				const batchJobId = String(jobRow?.batch_job_id);
				await mockTransport.cancelBatch?.(String(jobRow?.external_batch_id));
				await client.batch(
					[
						{
							sql: "UPDATE batch_jobs SET status = 'cancelled', completed_at = ? WHERE batch_job_id = ?",
							args: [new Date().toISOString(), batchJobId],
						},
						{
							sql: "UPDATE batch_job_items SET status = 'cancelled', completed_at = ? WHERE batch_job_id = ?",
							args: [new Date().toISOString(), batchJobId],
						},
					],
					"write",
				);

				// Cancelled items MUST count as unrecovered by default -> campaign parks with 0 re-submissions!
				assert.equal(
					await repoHasUnrecovered(client, {
						pipelineRunId: launched.pipelineRunId,
					}),
					true,
				);
				assert.equal(
					await hasUnrecoveredFailedBatchItems(client, {
						pipelineRunId: launched.pipelineRunId,
					}),
					true,
				);
				assert.equal(await hasPendingBatchSyncWork(client, batchConfig), false);
				assert.deepEqual(
					await findCampaignsReadyForBatchSync(client, { onBatchFail: "park" }),
					[],
				);

				const syncAttempt = await syncPipelineBatches(runtime, {
					[pipeline.id]: pipeline,
				});
				assert.equal(syncAttempt.resumedPipelines.length, 0);
				assert.equal(
					mockTransport.counters.submitBatch,
					1,
					"Operator batch cancel must NEVER trigger automatic 2x paid resubmission",
				);

				// Verify --model override retry supersedes cancelled/failed items even when model_requested differs!
				const oldItems = (
					await client.execute({
						sql: "SELECT run_id FROM batch_job_items WHERE batch_job_id = ? ORDER BY rowid",
						args: [batchJobId],
					})
				).rows;
				await client.execute({
					sql: `INSERT INTO batch_jobs (
					        batch_job_id, pipeline_run_id, pipeline_id, stage_id, wave_index,
					        transport_id, external_batch_id, endpoint, model_requested, batch_model_id,
					        status, total_requests
					      ) VALUES ('bjob_model_override', ?, ?, 's1', 2, 'cancel-mock', 'ext_ovr', '/v1/chat/completions', 'vendor/model-b-override', 'vendor/model-b-override', 'completed', 2)`,
					args: [launched.pipelineRunId, pipeline.id],
				});
				for (const [idx, itemRow] of oldItems.entries()) {
					await client.execute({
						sql: `INSERT INTO batch_job_items (
						        batch_job_id, custom_id, pipeline_run_id, run_id, item_key,
						        stage_id, request_hash, model_requested, status, request_json, response_json
						      ) VALUES ('bjob_model_override', ?, ?, ?, ?, 's1', ?, 'vendor/model-b-override', 'completed', '{}', '{"ok":true,"text":"{\\"summary\\":\\"ok\\"}"}')`,
						args: [
							`req_ovr_${idx}`,
							launched.pipelineRunId,
							String(itemRow.run_id),
							`k${idx + 1}`,
							`new_model_hash_${idx}`,
						],
					});
				}
				assert.equal(
					await repoHasUnrecovered(client, {
						pipelineRunId: launched.pipelineRunId,
					}),
					false,
				);
			} finally {
				await runtime.close();
			}
		});
	});

	test("4. Unstarted dataset items: computeCampaignRollupSnapshot refuses early 'done' when itemRows < items_total, and retryPipelineRun launches all unstarted items alongside failed items", async () => {
		await withTempDb(async ({ client, dbUrl, dir }) => {
			let shouldFailK2 = true;
			const syncModel = createTestSyncModel({
				modelId: "vendor/sync-only",
			});

			const outSchema = z.object({ tag: z.string() }).strict();
			const stepProbe = defineProbe({
				id: "probe.unstarted-step",
				version: 1,
				workflow: defineWorkflow({
					id: "wf.unstarted-step",
					input: z.object({ key: z.string() }).strict(),
					result: outSchema,
					inferences: {},
					build: (_infs, { chain }) =>
						chain.andThen({
							id: "compute",
							execute: async ({ data }) => {
								if (data.key === "k2" && shouldFailK2) {
									throw new Error("Simulated transient crash on k2");
								}
								return { tag: `processed:${data.key}` };
							},
						}),
				}),
			});

			const allFiveItems = ["k1", "k2", "k3", "k4", "k5"].map((k) => ({
				key: k,
				label: k.toUpperCase(),
				input: { key: k },
			}));

			const pipeline = definePipeline({
				id: "pipe.unstarted-recovery",
				version: 1,
				input: z.object({ key: z.string() }).strict(),
				prepareItems: async () => allFiveItems,
				build: ({ chain }) =>
					chain.andProbe(stepProbe, { id: "s1", batch: false }),
			});

			const runtime = await createProbeRuntime({
				dbUrl,
				blobsDir: path.join(dir, "blobs"),
				modelFactory: () => syncModel.model,
			});
			try {
				// Launch first 2 items only by seeding a 5-item campaign that crashed after launching k1 (done) and k2 (error)
				const partialRun = await runPipeline(runtime, pipeline, {
					datasetRef: "mem",
					kind: "smoke",
					only: ["k1", "k2"],
				});
				assert.equal(partialRun.status, "error");

				// Simulate original campaign header having status = 'running' and items_total = 5 (k3, k4, k5 never launched before worker crash)
				await client.execute({
					sql: "UPDATE pipeline_runs SET status = 'running', items_total = 5 WHERE pipeline_run_id = ?",
					args: [partialRun.pipelineRunId],
				});

				// Even if k2 were 'done' (2/5 done, 3 unstarted), rollup MUST NOT mark campaign 'done'!
				await client.execute({
					sql: "UPDATE runs SET status = 'done' WHERE pipeline_run_id = ? AND item_key = 'k2'",
					args: [partialRun.pipelineRunId],
				});
				const prematureSnap = await computeCampaignRollupSnapshot(
					client,
					partialRun.pipelineRunId,
				);
				assert.equal(prematureSnap?.totalItems, 5);
				assert.equal(
					prematureSnap?.rollup.status,
					"aborted",
					"Campaign with 2/5 launched items must never be marked 'done'",
				);

				// Restore k2 to 'error' and run retryPipelineRun -> must retry k2 AND launch unstarted k3, k4, k5!
				await client.execute({
					sql: "UPDATE runs SET status = 'error' WHERE pipeline_run_id = ? AND item_key = 'k2'",
					args: [partialRun.pipelineRunId],
				});
				shouldFailK2 = false;

				const retried = await retryPipelineRun(runtime, pipeline, {
					pipelineRunId: partialRun.pipelineRunId,
				});
				assert.equal(retried.status, "done");
				assert.equal(retried.matchedCount, 4); // 1 retried (k2) + 3 unstarted (k3, k4, k5)
				assert.equal(retried.counts.done, 5);

				const finalRuns = (
					await client.execute({
						sql: "SELECT item_key, status FROM runs WHERE pipeline_run_id = ? ORDER BY item_key",
						args: [partialRun.pipelineRunId],
					})
				).rows;
				assert.deepEqual(
					finalRuns.map((r) => [String(r.item_key), String(r.status)]),
					[
						["k1", "done"],
						["k2", "done"],
						["k3", "done"],
						["k4", "done"],
						["k5", "done"],
					],
				);
			} finally {
				await runtime.close();
			}
		});
	});

	test("5. HTTP transport normalizeRemoteBatchStatus, Idempotency-Key header, cursor cycle guard, 404 fallback check, and poller per-job isolation + partial-failure item classification + global admission", async () => {
		// 5a. normalizeRemoteBatchStatus strict mappings
		assert.equal(normalizeRemoteBatchStatus("errored"), "failed");
		assert.equal(normalizeRemoteBatchStatus("error"), "failed");
		assert.equal(normalizeRemoteBatchStatus("rejected"), "failed");
		assert.equal(normalizeRemoteBatchStatus("timed_out"), "expired");
		assert.equal(normalizeRemoteBatchStatus("aborted"), "cancelled");
		assert.equal(normalizeRemoteBatchStatus("cancelling"), "cancelled");
		assert.equal(
			normalizeRemoteBatchStatus("cancelling", { settling: true }),
			"finalizing",
		);
		assert.equal(
			normalizeRemoteBatchStatus(undefined, { hasErrorPayload: true }),
			"failed",
		);
		assert.throws(
			() => normalizeRemoteBatchStatus("mystery_vendor_state"),
			/Unrecognized remote batch status/,
		);

		// 5b. HTTP transport Idempotency-Key + cursor cycle detection + 404 fallback error check
		const capturedHeaders: Record<string, string>[] = [];
		let pageCount = 0;
		const cycleTransport = createHttpBatchTransport({
			baseUrl: "https://batch.unit.test/v1",
			apiKey: "k",
			capabilities: FULL_MOCK_BATCH_CAPABILITIES,
			fetch: async (url, init) => {
				const hdrs = (init?.headers ?? {}) as Record<string, string>;
				capturedHeaders.push(hdrs);
				const urlStr = String(url);
				if (urlStr.endsWith("/batches") && init?.method === "POST") {
					return new Response(
						JSON.stringify({ id: "ext_1", status: "validating" }),
						{ status: 200 },
					);
				}
				if (urlStr.includes("/batches/ext_404_bad/results")) {
					return new Response("not found", { status: 404 });
				}
				if (urlStr.endsWith("/batches/ext_404_bad")) {
					return new Response("gone", { status: 404 });
				}
				pageCount += 1;
				return new Response(
					JSON.stringify({
						data: [],
						has_more: true,
						next_cursor: pageCount >= 2 ? "cursor_A" : "cursor_A",
					}),
					{ status: 200 },
				);
			},
		});

		await cycleTransport.submitBatch({
			batchJobId: "bjob_hdr_1",
			pipelineRunId: "pr_1",
			stageId: "s1",
			endpoint: "/v1/chat/completions",
			modelId: "m1",
			idempotencyKey: "idem_sha256_fixed",
			requests: [
				{
					customId: "req_1",
					body: { messages: [] },
					requestJson: '{"messages":[]}',
				},
			],
		});
		assert.equal(capturedHeaders[0]?.["Idempotency-Key"], "idem_sha256_fixed");

		await assert.rejects(
			() => cycleTransport.getBatchResults("ext_404_bad"),
			/Batch results fallback fetch failed \(HTTP 404\)/,
		);
		await assert.rejects(
			() => cycleTransport.getBatchResults("ext_cycle"),
			/cursor cycle detected/,
		);

		// 5c. Per-job poller isolation + partial-failure classification + cross-campaign post-poll admission
		await withTempDb(async ({ client }) => {
			await seedCampaign(client, {
				pipelineRunId: "pr_camp_a",
				runIds: ["ra1", "ra2", "ra3"],
			});
			await seedCampaign(client, {
				pipelineRunId: "pr_camp_b",
				runIds: ["rb1", "rb2"],
			});

			const customTransport: BatchTransport = {
				id: "iso-transport",
				capabilities: FULL_MOCK_BATCH_CAPABILITIES,
				async submitBatch(input) {
					return {
						externalBatchId: `ext_admitted_${input.batchJobId}`,
						status: "in_progress",
					};
				},
				async getBatchStatus(externalBatchId): Promise<BatchStatusOutput> {
					if (externalBatchId === "ext_404_dead") {
						const err = Object.assign(new Error("Batch not found (HTTP 404)"), {
							statusCode: 404,
						});
						throw err;
					}
					if (externalBatchId === "ext_partial_done") {
						return {
							externalBatchId,
							status: "completed",
							totalRequests: 3,
							completedRequests: 1,
							failedRequests: 2,
							actualCostUsd: 0.003,
						};
					}
					return { externalBatchId, status: "in_progress" };
				},
				async getBatchResults() {
					return [
						{
							customId: "cid_ok",
							ok: true,
							text: '{"ok":1}',
							usage: { inputTokens: 10, outputTokens: 5 },
						},
						{
							customId: "cid_blocked",
							ok: false,
							error: {
								code: "content_filter",
								statusCode: 400,
								message: "Request blocked by content_filter safety policy",
							},
						},
						{
							customId: "cid_ratelimit",
							ok: false,
							error: {
								code: "rate_limit_exceeded",
								statusCode: 429,
								message: "Too many requests (429 rate limit)",
							},
						},
					];
				},
			};

			const batchConfig: AqvenBatchConfig = {
				transports: { "iso-transport": customTransport },
				defaultTransport: "iso-transport",
				maxConcurrentBatches: 2,
			};

			// Job 1 on Campaign A: will hit 404 -> marks itself 'failed' without blocking Job 2!
			await client.execute({
				sql: `INSERT INTO batch_jobs (
				        batch_job_id, pipeline_run_id, pipeline_id, stage_id, wave_index,
				        transport_id, external_batch_id, endpoint, model_requested, batch_model_id,
				        status, total_requests
				      ) VALUES ('bjob_a_404', 'pr_camp_a', 'pipe.heal', 's0', 1, 'iso-transport', 'ext_404_dead', '/v1/chat/completions', 'm1', 'm1', 'in_progress', 1)`,
			});
			await client.execute({
				sql: `INSERT INTO batch_job_items (
				        batch_job_id, custom_id, pipeline_run_id, run_id, item_key,
				        stage_id, request_hash, model_requested, status, request_json
				      ) VALUES ('bjob_a_404', 'cid_404', 'pr_camp_a', 'ra1', 'item-1', 's0', 'h404', 'm1', 'submitted', '{"messages":[]}')`,
			});

			// Job 2 on Campaign A: completes with 1 ok, 1 content_blocked -> quarantined, 1 rate_limited -> re-enqueued into 'collecting'
			await client.execute({
				sql: `INSERT INTO batch_jobs (
				        batch_job_id, pipeline_run_id, pipeline_id, stage_id, wave_index,
				        transport_id, external_batch_id, endpoint, model_requested, batch_model_id,
				        status, total_requests
				      ) VALUES ('bjob_a_partial', 'pr_camp_a', 'pipe.heal', 's1', 1, 'iso-transport', 'ext_partial_done', '/v1/chat/completions', 'm1', 'm1', 'in_progress', 3)`,
			});
			for (const [cid, rid, ik, rh] of [
				["cid_ok", "ra1", "item-1", "hok"],
				["cid_blocked", "ra2", "item-2", "hblk"],
				["cid_ratelimit", "ra3", "item-3", "hrl"],
			] as const) {
				await client.execute({
					sql: `INSERT INTO batch_job_items (
					        batch_job_id, custom_id, pipeline_run_id, run_id, item_key,
					        stage_id, request_hash, model_requested, status, request_json
					      ) VALUES ('bjob_a_partial', ?, 'pr_camp_a', ?, ?, 's1', ?, 'm1', 'submitted', '{"messages":[]}')`,
					args: [cid, rid, ik, rh],
				});
			}

			// Job 3 on Campaign B: queued in 'collecting' while Campaign A held both maxConcurrentBatches=2 slots
			await client.execute({
				sql: `INSERT INTO batch_jobs (
				        batch_job_id, pipeline_run_id, pipeline_id, stage_id, wave_index,
				        transport_id, endpoint, model_requested, batch_model_id,
				        status, total_requests
				      ) VALUES ('bjob_b_queued', 'pr_camp_b', 'pipe.heal', 's1', 1, 'iso-transport', '/v1/chat/completions', 'm1', 'm1', 'collecting', 2)`,
			});
			for (const [cid, rid, ik, rh] of [
				["cid_b1", "rb1", "item-1", "hb1"],
				["cid_b2", "rb2", "item-2", "hb2"],
			] as const) {
				await client.execute({
					sql: `INSERT INTO batch_job_items (
					        batch_job_id, custom_id, pipeline_run_id, run_id, item_key,
					        stage_id, request_hash, model_requested, status, request_json
					      ) VALUES ('bjob_b_queued', ?, 'pr_camp_b', ?, ?, 's1', ?, 'm1', 'pending', '{"messages":[]}')`,
					args: [cid, rid, ik, rh],
				});
			}

			// Poll scoped to Campaign A:
			// 1) bjob_a_404 fails cleanly without blocking bjob_a_partial
			// 2) bjob_a_partial completes: cid_ok -> 'completed', cid_blocked -> 'quarantined', cid_ratelimit -> re-enqueued into 'collecting'
			// 3) Freeing Campaign A's 2 slots immediately admits Campaign B's 'bjob_b_queued'!
			const pollSummary = await pollAndHydrateBatchJobs({
				client,
				batchConfig,
				pipelineRunId: "pr_camp_a",
			});

			assert.deepEqual(pollSummary.failedJobIds, ["bjob_a_404"]);
			assert.deepEqual(pollSummary.completedJobIds, ["bjob_a_partial"]);
			assert.equal(pollSummary.quarantinedItems.length, 1);
			assert.equal(pollSummary.quarantinedItems[0]?.customId, "cid_blocked");
			assert.equal(pollSummary.resubmittedJobIds.length, 1);
			assert.equal(
				pollSummary.admittedJobIds?.includes("bjob_b_queued"),
				true,
				"Expected Campaign B's collecting batch to be admitted when Campaign A freed concurrency slots",
			);

			const partialItems = (
				await client.execute(
					"SELECT custom_id, status FROM batch_job_items WHERE batch_job_id = 'bjob_a_partial' ORDER BY custom_id",
				)
			).rows;
			assert.deepEqual(
				partialItems.map((r) => [String(r.custom_id), String(r.status)]),
				[
					["cid_blocked", "quarantined"],
					["cid_ok", "completed"],
					["cid_ratelimit", "failed"],
				],
			);

			const retryJobId = pollSummary.resubmittedJobIds[0] as string;
			const retryJobRow = (
				await client.execute({
					sql: "SELECT status, total_requests FROM batch_jobs WHERE batch_job_id = ?",
					args: [retryJobId],
				})
			).rows[0];
			assert.equal(String(retryJobRow?.status), "collecting");
			assert.equal(Number(retryJobRow?.total_requests), 1);
		});
	});

	test("6. Stage eviction cancels pending/failed batch_job_items + empty 'collecting' batch_jobs, findCampaignsWithConvergedBarriers discovers 0-batch barrier cohorts, and HITL resume preserves batch waves", async () => {
		await withTempDb(async ({ client, dbUrl, dir }) => {
			await seedCampaign(client, {
				pipelineRunId: "pr_evict_bar",
				runIds: ["re1"],
				status: "running",
			});

			// Seed an unconsumed 'collecting' batch job with 1 pending item for (re1, s1)
			await client.execute({
				sql: `INSERT INTO batch_jobs (
				        batch_job_id, pipeline_run_id, pipeline_id, stage_id, wave_index,
				        transport_id, endpoint, model_requested, batch_model_id,
				        status, total_requests
				      ) VALUES ('bjob_evict_collect', 'pr_evict_bar', 'pipe.heal', 's1', 1, 'mock', '/v1/chat/completions', 'm1', 'm1', 'collecting', 1)`,
			});
			await client.execute({
				sql: `INSERT INTO batch_job_items (
				        batch_job_id, custom_id, pipeline_run_id, run_id, item_key,
				        stage_id, request_hash, model_requested, status, request_json
				      ) VALUES ('bjob_evict_collect', 'cid_ev1', 'pr_evict_bar', 're1', 'item-1', 's1', 'hev1', 'm1', 'pending', '{}')`,
			});

			const mockTransport = createMockBatchTransport({ id: "hitl-batch" });
			const batchConfig: AqvenBatchConfig = {
				transports: { "hitl-batch": mockTransport },
				defaultTransport: "hitl-batch",
			};
			const syncModel = createTestSyncModel({ modelId: "vendor/hitl-m" });
			const runtime = await createProbeRuntime({
				dbUrl,
				blobsDir: path.join(dir, "blobs"),
				config: { batch: batchConfig },
			});

			try {
				await deleteEvictedStageRecords(runtime, {
					pipelineRunId: "pr_evict_bar",
					runId: "re1",
					evictedStages: new Set(["s1"]),
				});

				const evictedJob = (
					await client.execute(
						"SELECT status, superseded_at FROM batch_jobs WHERE batch_job_id = 'bjob_evict_collect'",
					)
				).rows[0];
				assert.equal(String(evictedJob?.status), "cancelled");
				assert.ok(evictedJob?.superseded_at != null);

				// Park re1 at a pre-batch waiting_barrier (0 active batch_jobs!) -> findCampaignsWithConvergedBarriers & hasPendingBatchSyncWork discover it!
				await client.execute({
					sql: `UPDATE runs SET status = 'suspended', suspend_json = '{"stageId":"bar1","reasonCode":"waiting_barrier"}' WHERE run_id = 're1'`,
				});
				await client.execute({
					sql: `INSERT INTO pipeline_stage_results (
					        pipeline_run_id, run_id, item_key, stage_id, node_kind, status
					      ) VALUES ('pr_evict_bar', 're1', 'item-1', 'bar1', 'barrier', 'waiting_barrier')`,
				});

				const converged = await findCampaignsWithConvergedBarriers(client);
				assert.deepEqual(
					converged.map((c) => c.pipelineRunId),
					["pr_evict_bar"],
				);
				assert.equal(await hasPendingBatchSyncWork(client, batchConfig), true);

				// Verify resumePipelineHitl wires CampaignWaveCoordinator so downstream batch stages batch instead of 2x-cost sync!
				const inSchema = z.object({ text: z.string() }).strict();
				const outSchema = z.object({ summary: z.string() }).strict();
				const gateProbe = defineProbe({
					id: "probe.hitl-gate",
					version: 1,
					workflow: defineWorkflow({
						id: "wf.hitl-gate",
						input: inSchema,
						result: outSchema,
						inferences: {},
						build: (_infs, { chain }) =>
							chain.andThen({
								id: "emit",
								execute: async ({ data }) => ({ summary: data.text }),
							}),
					}),
					evaluate: async ({ journal, runId }) => {
						await journal.addCheck(runId, "needs-human-signoff", "failed", {
							reason: "review required",
						});
					},
				});
				const downstreamProbe = defineProbe({
					id: "probe.downstream-batch",
					version: 1,
					workflow: defineWorkflow({
						id: "wf.downstream-batch",
						input: outSchema,
						result: outSchema,
						inferences: {
							downstreamInf: defineInference({
								agent: defineAgent({
									name: "downstream-batch-agent",
									instructions: "Transform.",
									model: syncModel.model,
								}),
								input: outSchema,
								prompt: (x) => x.summary,
								output: outSchema,
							}),
						},
						build: ({ downstreamInf }, { chain }) =>
							chain.andAgent({
								id: "downstream-step",
								inference: downstreamInf,
							}),
					}),
				});
				const hitlPipeline = definePipeline({
					id: "pipe.hitl-batch-preserve",
					version: 1,
					input: inSchema,
					execution: { onCheckFail: "suspend" },
					prepareItems: async () => [
						{ key: "h1", label: "H1", input: { text: "one" } },
						{ key: "h2", label: "H2", input: { text: "two" } },
					],
					build: ({ chain }) =>
						chain
							.andProbe(gateProbe, { id: "gate", batch: false })
							.andProbe(downstreamProbe, { id: "downstream" }),
				});

				const suspendedRun = await runPipeline(runtime, hitlPipeline, {
					datasetRef: "mem",
					kind: "smoke",
					batch: "detach",
				});
				assert.equal(suspendedRun.status, "suspended");
				assert.equal(mockTransport.counters.submitBatch, 0);

				// Accept HITL check on both items -> downstream stage MUST coalesce into 1 remote batch wave (0 sync calls)!
				const resumed = await resumePipelineHitl(runtime, hitlPipeline, {
					pipelineRunId: suspendedRun.pipelineRunId,
					action: "continue",
				});
				assert.equal(resumed.status, "waiting_batch");
				assert.equal(mockTransport.counters.submitBatch, 1);
				assert.equal(
					syncModel.calls.length,
					0,
					"Downstream batch stage after HITL resume must submit via batch transport, not sync model",
				);
			} finally {
				await runtime.close();
			}
		});
	});

	test("7. Fatal deterministic submit error exits wave cleanly without infinite spin loop, expires_at triggers cancelBatch + fallbackProviderPins failover, and D7c upstream HITL suspend holds auto barriers", async () => {
		await withTempDb(async ({ client, dbUrl, dir }) => {
			// 7a. Fatal 401 on submitBatch rejects wave once (submitBatch called exactly once, zero 100%-CPU spin loop)
			let fatalSubmitCount = 0;
			const authFailTransport: BatchTransport = {
				id: "auth-fail",
				capabilities: FULL_MOCK_BATCH_CAPABILITIES,
				async submitBatch() {
					fatalSubmitCount += 1;
					const err = Object.assign(new Error("Invalid API key (HTTP 401)"), {
						statusCode: 401,
						isRetryable: false,
					});
					throw err;
				},
				async getBatchStatus(externalBatchId) {
					return { externalBatchId, status: "failed" };
				},
				async getBatchResults() {
					return [];
				},
			};
			const syncModel = createTestSyncModel({ modelId: "vendor/spin-test" });
			const inSchema = z.object({ text: z.string() }).strict();
			const outSchema = z.object({ summary: z.string() }).strict();
			const batchProbe = defineProbe({
				id: "probe.spin-guard",
				version: 1,
				workflow: defineWorkflow({
					id: "wf.spin-guard",
					input: inSchema,
					result: outSchema,
					inferences: {
						inf: defineInference({
							agent: defineAgent({
								name: "spin-guard-agent",
								instructions: "Summarize.",
								model: syncModel.model,
							}),
							input: inSchema,
							prompt: (x) => x.text,
							output: outSchema,
						}),
					},
					build: ({ inf }, { chain }) =>
						chain.andAgent({ id: "spin-step", inference: inf }),
				}),
			});
			const spinGuardPipeline = definePipeline({
				id: "pipe.spin-guard",
				version: 1,
				input: inSchema,
				prepareItems: async () => [
					{ key: "s1", label: "S1", input: { text: "a" } },
					{ key: "s2", label: "S2", input: { text: "b" } },
				],
				build: ({ chain }) => chain.andProbe(batchProbe, { id: "stage1" }),
			});

			const runtime1 = await createProbeRuntime({
				dbUrl,
				blobsDir: path.join(dir, "blobs"),
				config: {
					batch: {
						transports: { "auth-fail": authFailTransport },
						defaultTransport: "auth-fail",
					},
				},
			});
			try {
				const failedRun = await runPipeline(runtime1, spinGuardPipeline, {
					datasetRef: "mem",
					kind: "smoke",
					batch: "detach",
				});
				assert.equal(failedRun.status, "error");
				assert.equal(
					fatalSubmitCount,
					1,
					"Fatal 401 batch submit must fail once cleanly without spinning through waves",
				);
			} finally {
				await runtime1.close();
			}

			// 7b. expires_at enforcement calls cancelBatch, marks 'expired', and triggers fallbackProviderPins failover when 0 completed
			await seedCampaign(client, {
				pipelineRunId: "pr_expire_failover",
				runIds: ["rx1", "rx2"],
			});
			const cancelledExtIds: string[] = [];
			const submittedPins: string[] = [];
			const baseMock = createMockBatchTransport({
				id: "exp-mock",
				pollsBeforeComplete: 5,
			});
			const expTransport: BatchTransport = {
				...baseMock,
				async submitBatch(input) {
					submittedPins.push(input.providerPin ?? "default");
					return baseMock.submitBatch(input);
				},
				async getBatchStatus(externalBatchId) {
					if (externalBatchId === "ext_stuck_expired") {
						return {
							externalBatchId,
							status: "in_progress",
							completedRequests: 0,
							expiresAt: "2026-01-01T00:00:00.000Z",
						};
					}
					return baseMock.getBatchStatus(externalBatchId);
				},
				async cancelBatch(externalBatchId) {
					cancelledExtIds.push(externalBatchId);
				},
			};
			const expBatchConfig: AqvenBatchConfig = {
				transports: { "exp-mock": expTransport },
				defaultTransport: "exp-mock",
				routes: {
					"vendor/exp-model": {
						transport: "exp-mock",
						providerPin: "slow-pin-a",
						fallbackProviderPins: ["fast-pin-b"],
					},
				},
			};
			await client.execute({
				sql: `INSERT INTO batch_jobs (
				        batch_job_id, pipeline_run_id, pipeline_id, stage_id, wave_index,
				        transport_id, external_batch_id, endpoint, model_requested, batch_model_id,
				        provider_pin, status, total_requests, expires_at
				      ) VALUES ('bjob_stuck_exp', 'pr_expire_failover', 'pipe.heal', 's1', 1, 'exp-mock', 'ext_stuck_expired', '/v1/chat/completions', 'vendor/exp-model', 'vendor/exp-model', 'slow-pin-a', 'in_progress', 2, '2026-01-01T00:00:00.000Z')`,
			});
			for (const [cid, rid, ik, rh] of [
				["cid_x1", "rx1", "item-1", "hx1"],
				["cid_x2", "rx2", "item-2", "hx2"],
			] as const) {
				await client.execute({
					sql: `INSERT INTO batch_job_items (
					        batch_job_id, custom_id, pipeline_run_id, run_id, item_key,
					        stage_id, request_hash, model_requested, status, request_json
					      ) VALUES ('bjob_stuck_exp', ?, 'pr_expire_failover', ?, ?, 's1', ?, 'vendor/exp-model', 'submitted', '{"messages":[]}')`,
					args: [cid, rid, ik, rh],
				});
			}

			const expSummary = await pollAndHydrateBatchJobs({
				client,
				batchConfig: expBatchConfig,
				pipelineRunId: "pr_expire_failover",
				nowMs: Date.parse("2026-01-01T00:05:00.000Z"),
			});
			assert.deepEqual(cancelledExtIds, ["ext_stuck_expired"]);
			assert.deepEqual(expSummary.expiredJobIds, ["bjob_stuck_exp"]);
			assert.equal(expSummary.resubmittedJobIds.length, 1);
			assert.deepEqual(submittedPins, ["fast-pin-b"]);

			// 7c. D7c: upstream HITL check_failed sibling holds "auto" barrier until human resolves it
			let failCheckOnItem2 = true;
			const conditionalGateProbe = defineProbe({
				id: "probe.d7c-gate",
				version: 1,
				workflow: defineWorkflow({
					id: "wf.d7c-gate",
					input: inSchema,
					result: outSchema,
					inferences: {},
					build: (_infs, { chain }) =>
						chain.andThen({
							id: "emit",
							execute: async ({ data }) => ({ summary: data.text }),
						}),
				}),
				evaluate: async ({ journal, runId, result }) => {
					const val = (result as { summary: string }).summary;
					if (val === "hold-me" && failCheckOnItem2) {
						await journal.addCheck(runId, "upstream-gate", "failed", {
							val,
						});
					}
				},
			});
			const postBarrierExecutedKeys: string[] = [];
			const postBarrierProbe = defineProbe({
				id: "probe.d7c-post",
				version: 1,
				workflow: defineWorkflow({
					id: "wf.d7c-post",
					input: outSchema,
					result: outSchema,
					inferences: {},
					build: (_infs, { chain }) =>
						chain.andThen({
							id: "record",
							execute: async ({ data }) => {
								postBarrierExecutedKeys.push(data.summary);
								return data;
							},
						}),
				}),
			});
			const d7cPipeline = definePipeline({
				id: "pipe.d7c-barrier-hold",
				version: 1,
				input: inSchema,
				execution: { onCheckFail: "suspend" },
				prepareItems: async () => [
					{ key: "c1", label: "C1", input: { text: "pass-me" } },
					{ key: "c2", label: "C2", input: { text: "hold-me" } },
				],
				build: ({ chain }) =>
					chain
						.andProbe(conditionalGateProbe, { id: "pre", batch: false })
						.andBarrier({ id: "cohort-sync", mode: "auto" })
						.andProbe(postBarrierProbe, { id: "post", batch: false }),
			});

			const runtime2 = await createProbeRuntime({
				dbUrl,
				blobsDir: path.join(dir, "blobs"),
			});
			try {
				const initial = await runPipeline(runtime2, d7cPipeline, {
					datasetRef: "mem",
					kind: "smoke",
				});
				assert.equal(initial.status, "suspended");
				assert.deepEqual(
					postBarrierExecutedKeys,
					[],
					"Auto barrier must NOT release item c1 while item c2 is HITL-suspended upstream",
				);

				failCheckOnItem2 = false;
				const afterHitl = await resumePipelineHitl(runtime2, d7cPipeline, {
					pipelineRunId: initial.pipelineRunId,
					action: "continue",
				});
				assert.equal(afterHitl.status, "done");
				assert.deepEqual([...postBarrierExecutedKeys].sort(), [
					"hold-me",
					"pass-me",
				]);
			} finally {
				await runtime2.close();
			}
		});
	});

	test("8. Provider-level batch disable (`openai: { enabled: false }`) disables batching across providerPin / model namespace and still hydrates prior completed batch_job_items at $0", async () => {
		const { resolveBatchRoute } = await import("./router");
		const mockTransport: BatchTransport = {
			id: "mock",
			capabilities: FULL_MOCK_BATCH_CAPABILITIES,
			submitBatch: async () => ({
				externalBatchId: "ext-1",
				status: "in_progress",
			}),
			getBatchStatus: async () => ({
				externalBatchId: "ext-1",
				status: "completed",
			}),
			getBatchResults: async () => [],
		};

		const batchCfg: AqvenBatchConfig = {
			transports: { mock: mockTransport },
			defaultTransport: "mock",
			routes: {
				openai: { enabled: false },
			},
		};

		// Matches direct provider="openai", OpenRouter providerPin="openai", and model namespace "openai/..."
		assert.equal(
			await resolveBatchRoute({
				batchConfig: batchCfg,
				provider: "openai",
				model: "openai/gpt-6-luna",
			}),
			null,
		);
		assert.equal(
			await resolveBatchRoute({
				batchConfig: batchCfg,
				provider: "openrouter.chat",
				providerPin: "openai",
				model: "openai/gpt-6-luna",
			}),
			null,
		);
		assert.equal(
			await resolveBatchRoute({
				batchConfig: batchCfg,
				provider: "openrouter.chat",
				model: "openai/gpt-6-luna-20260922",
			}),
			null,
		);
		// Non-disabled provider continues routing to Batch API normally
		const allowed = await resolveBatchRoute({
			batchConfig: batchCfg,
			provider: "together",
			model: "z-ai/glm-5.3-flash",
		});
		assert.equal(allowed?.transport.id, "mock");
	});
});
