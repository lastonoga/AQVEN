import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createPlatformDb } from "@aqven/db";
import {
	defineAgent,
	defineInference,
	definePrompt,
	defineWorkflow,
} from "@aqven/patterns";
import { createWorkflowChain } from "@voltagent/core";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import { defineProbe } from "../builder";
import { BrokeredLlmQueue, LlmBroker } from "../llm";
import type { LlmCallInterceptInput, LlmCallInterceptor } from "../ports";
import {
	type ProbeDefinition,
	SmokeGateError,
	acquireRestartLease,
	createProbeRuntime,
	finalizeOrphanedPipelineItemRuns,
	inspectPipelineRunningLeases,
	isProcessAlive,
	isRunExecutionLeaseAlive,
} from "./index";

async function withIsolatedTempWorkspace<T>(
	prefix: string,
	fn: (ctx: { dir: string; dbUrl: string; blobsDir: string }) => Promise<T>,
): Promise<T> {
	const dir = mkdtempSync(path.join(tmpdir(), prefix));
	const previousCwd = process.cwd();
	process.chdir(dir);
	try {
		return await fn({
			dir,
			dbUrl: `file:${path.join(dir, "platform.db")}`,
			blobsDir: path.join(dir, "blobs"),
		});
	} finally {
		process.chdir(previousCwd);
		rmSync(dir, { recursive: true, force: true });
	}
}

function makeJsonMockModel(
	handler: (callCount: number, callOptions: unknown) => Record<string, unknown>,
	modelId = "mock-provider/mock-model",
): MockLanguageModelV3 {
	let callCount = 0;
	const provider = modelId.includes("/")
		? (modelId.split("/")[0] ?? "mock-provider")
		: "mock-provider";
	return new MockLanguageModelV3({
		provider,
		modelId,
		doGenerate: async (callOptions) => {
			callCount += 1;
			const payload = handler(callCount, callOptions);
			return {
				content: [{ type: "text", text: JSON.stringify(payload) }],
				finishReason: { unified: "stop", raw: "stop" },
				usage: {
					inputTokens: {
						total: 12,
						noCache: 12,
						cacheRead: undefined,
						cacheWrite: undefined,
					},
					outputTokens: {
						total: 8,
						text: 8,
						reasoning: undefined,
					},
				},
				warnings: [],
			};
		},
	});
}

test("ExecutionModule barrel: exports 100% of runtime.ts and restart-lease.ts value symbols", async () => {
	const legacyRuntimeMod = await import("../runtime");
	const legacyLeaseMod = await import("../restart-lease");
	const newExecMod = await import("./index");

	for (const key of Object.keys(legacyRuntimeMod)) {
		assert.ok(
			key in newExecMod,
			`missing runtime.ts export "${key}" in packages/runtime/src/execution/index.ts`,
		);
	}
	for (const key of Object.keys(legacyLeaseMod)) {
		assert.ok(
			key in newExecMod,
			`missing restart-lease.ts export "${key}" in packages/runtime/src/execution/index.ts`,
		);
	}
	assert.equal(isProcessAlive(process.pid), true);
	assert.equal(isProcessAlive(-1), false);
});

test("createProbeRuntime with custom LlmQueuePort (BrokeredLlmQueue) & LlmCallInterceptor + active PID execution lease lifecycle", async () => {
	await withIsolatedTempWorkspace(
		"aqven-exec-port-",
		async ({ dbUrl, blobsDir }) => {
			const broker = new LlmBroker({
				defaultLimit: { strategy: "fixed", capacity: 2 },
			});
			const socketPath = `/tmp/aqv-exec-${process.pid}-${Date.now()}.sock`;
			rmSync(socketPath, { force: true });
			const server = http.createServer((req, res) => {
				void broker.handleHttpRequest(req, res, { authToken: "exec-secret" });
			});
			await new Promise<void>((resolve) => server.listen(socketPath, resolve));

			const brokeredQueue = new BrokeredLlmQueue({
				endpoint: socketPath,
				authToken: "exec-secret",
				workerId: "worker-exec-1",
				defaultJobId: "job-exec-1",
			});

			const interceptedCalls: LlmCallInterceptInput[] = [];
			let hydrateNext = false;
			const interceptor: LlmCallInterceptor = {
				async beforeGenerate(input) {
					interceptedCalls.push(input);
					if (hydrateNext) {
						return {
							kind: "hydrated",
							result: {
								content: [
									{
										type: "text",
										text: JSON.stringify({
											summary: "HYDRATED_FROM_INTERCEPTOR",
										}),
									},
								],
								finishReason: { unified: "stop", raw: "stop" },
								usage: {
									inputTokens: {
										total: 4,
										noCache: 4,
										cacheRead: undefined,
										cacheWrite: undefined,
									},
									outputTokens: {
										total: 4,
										text: 4,
										reasoning: undefined,
									},
								},
								warnings: [],
							},
						};
					}
					return { kind: "proceed_sync" };
				},
			};

			let observedLeaseAliveMidRun = false;
			let concurrentClaimRejectedMidRun = false;

			const runtime = await createProbeRuntime({
				dbUrl,
				blobsDir,
				llmQueue: brokeredQueue,
				llmCallInterceptor: interceptor,
				modelFactory: (modelId) =>
					makeJsonMockModel(
						(count) => ({ summary: `LIVE_CALL_${count}` }),
						modelId,
					),
			});

			try {
				const summarizeAgent = defineAgent({
					name: "summarizer",
					model: "vendor-a/test-model",
					instructions: "Return JSON summary.",
				});
				const summarizeInference = defineInference({
					agent: summarizeAgent,
					input: z.object({ text: z.string() }),
					output: z.object({ summary: z.string() }).strict(),
					prompt: {
						template: "Summarize: {{text}}",
					},
				});

				const wf = defineWorkflow({
					id: "exec.port.probe",
					input: z.object({ text: z.string() }),
					result: z.object({ summary: z.string() }).strict(),
					inferences: { summarize: summarizeInference },
					build: (deps, { chain }) =>
						chain
							.andThen({
								id: "check-lease",
								execute: async ({ data }) => {
									const rows = await runtime.client.execute({
										sql: "SELECT run_id, restart_claim_pid, restart_claimed_at, restart_claim_token FROM runs WHERE status = 'running'",
									});
									const activeRow = rows.rows[0];
									assert.ok(activeRow);
									assert.equal(
										Number(activeRow.restart_claim_pid),
										process.pid,
									);
									observedLeaseAliveMidRun =
										isRunExecutionLeaseAlive(activeRow);
									try {
										const stolen = await acquireRestartLease(
											runtime.client,
											String(activeRow.run_id),
										);
										await stolen.release();
									} catch {
										concurrentClaimRejectedMidRun = true;
									}
									return data;
								},
							})
							.andAgent({
								id: "llm-step",
								inference: deps.summarize,
								input: ({ data }) => ({ text: data.text }),
							}),
				});

				const probe = defineProbe({
					id: "exec.port.probe",
					version: 1,
					workflow: wf,
					prepareInput: async () => ({ text: "alpha" }),
				});

				// Unapproved full run is blocked by SmokeGateError before any paid call
				await assert.rejects(
					runtime.runProbe(probe, { datasetRef: "ds-1", kind: "full" }),
					(err: unknown) => err instanceof SmokeGateError,
				);

				// 1. Sync call flows through BrokeredLlmQueue -> LlmBroker and holds PID lease mid-run
				const smokeRun = await runtime.runProbe(probe, {
					datasetRef: "ds-1",
					kind: "smoke",
				});
				assert.equal(smokeRun.status, "done", smokeRun.error);
				assert.deepEqual(smokeRun.result, { summary: "LIVE_CALL_1" });
				assert.equal(observedLeaseAliveMidRun, true);
				assert.equal(concurrentClaimRejectedMidRun, true);
				assert.equal(interceptedCalls.length, 1);
				assert.equal(interceptedCalls[0]?.provider, "vendor-a");
				assert.equal(broker.stats().length, 1);
				assert.equal(broker.activeLeaseCount(), 0);

				// After completion, PID execution lease columns on runs are cleared
				const settledRow = await runtime.client.execute({
					sql: "SELECT restart_claim_pid, restart_claim_token FROM runs WHERE run_id = ?",
					args: [smokeRun.runId],
				});
				assert.equal(settledRow.rows[0]?.restart_claim_pid, null);
				assert.equal(settledRow.rows[0]?.restart_claim_token, null);

				// 2. Hydrated interceptor call bypasses LlmQueue slot acquisition completely
				hydrateNext = true;
				const fullRun = await runtime.runProbe(probe, {
					datasetRef: "ds-1",
					kind: "full",
				});
				assert.equal(fullRun.status, "done", fullRun.error);
				assert.deepEqual(fullRun.result, {
					summary: "HYDRATED_FROM_INTERCEPTOR",
				});
				assert.equal(interceptedCalls.length, 2);
			} finally {
				await runtime.close();
				brokeredQueue.close();
				server.closeAllConnections?.();
				await new Promise<void>((resolve) => server.close(() => resolve()));
				rmSync(socketPath, { force: true });
			}
		},
	);
});

test("execution recovery lifecycle: retryProbeInPlace, resumeHitlProbe with operator guidance, restartProbe, and orphaned pipeline lease finalization", async () => {
	await withIsolatedTempWorkspace(
		"aqven-exec-lifecycle-",
		async ({ dbUrl, blobsDir }) => {
			// --- 1. retryProbeInPlace ---
			let step1Count = 0;
			let shouldFailStep2 = true;
			const retryProbe: ProbeDefinition = {
				id: "exec.retry.probe",
				version: 1,
				build: () =>
					createWorkflowChain({
						id: "exec.retry.probe",
						name: "Retry in place probe",
						input: z.object({ seed: z.number() }),
						result: z.object({ total: z.number() }),
					})
						.andThen({
							id: "step-1",
							execute: async ({ data }) => {
								step1Count += 1;
								return { mid: data.seed + 10 };
							},
						})
						.andThen({
							id: "step-2",
							execute: async ({ data }) => {
								if (shouldFailStep2) {
									throw new Error("transient downstream step failure");
								}
								return { total: data.mid * 3 };
							},
						}) as never,
			};

			const runtime = await createProbeRuntime({
				dbUrl,
				blobsDir,
				modelFactory: () =>
					makeJsonMockModel((_count, callOpts) => {
						const rawText = JSON.stringify(callOpts);
						const guided = rawText.includes("USE_CONCISE_UPPERCASE");
						return { answer: guided ? "GUIDED_OK" : "PLAIN_OK" };
					}),
			});

			try {
				const failedSummary = await runtime.runProbe(retryProbe, {
					datasetRef: "ds-retry",
					input: { seed: 4 },
					kind: "smoke",
				});
				assert.equal(failedSummary.status, "error");
				assert.equal(step1Count, 1);

				shouldFailStep2 = false;
				const retriedSummary = await runtime.retryProbeInPlace(retryProbe, {
					runId: failedSummary.runId,
					stepId: "step-2",
				});
				assert.equal(retriedSummary.runId, failedSummary.runId);
				assert.equal(retriedSummary.status, "done", retriedSummary.error);
				assert.deepEqual(retriedSummary.result, { total: 42 });
				assert.equal(
					step1Count,
					1,
					"retryProbeInPlace must reuse step-1 durable checkpoint without re-executing step-1",
				);

				// --- 2. resumeHitlProbe with operator guidance ---
				const hitlAgent = defineAgent({
					name: "hitl-writer",
					model: "vendor-b/writer",
					instructions: "Write final answer.",
				});
				const hitlInference = defineInference({
					agent: hitlAgent,
					input: z.object({ topic: z.string() }),
					output: z.object({ answer: z.string() }).strict(),
					prompt: {
						template: "Topic: {{topic}}",
					},
				});
				const hitlWorkflow = defineWorkflow({
					id: "exec.hitl.probe",
					input: z.object({ topic: z.string() }),
					result: z.object({ answer: z.string() }).strict(),
					suspendSchema: z.object({
						reasonCode: z.string(),
						availableActions: z.array(z.string()),
					}),
					resumeSchema: z.object({
						action: z.enum(["approve", "abort"]),
						note: z.string().optional(),
					}),
					inferences: { write: hitlInference },
					build: (deps, { chain }) =>
						chain
							.andThen({
								id: "approval-gate",
								execute: async ({ data, resumeData, suspend }) => {
									if (!resumeData) {
										return await suspend("Manual review required", {
											reasonCode: "manual_gate",
											availableActions: ["approve", "abort"],
										});
									}
									return data;
								},
							})
							.andAgent({
								id: "write-step",
								inference: deps.write,
								input: ({ data }) => {
									const unwrapped =
										data &&
										typeof data === "object" &&
										"output" in data &&
										data.output
											? (data.output as { topic: string })
											: (data as { topic: string });
									return { topic: unwrapped.topic };
								},
							}),
				});
				const hitlProbe = defineProbe({
					id: "exec.hitl.probe",
					version: 1,
					workflow: hitlWorkflow,
					prepareInput: async () => ({ topic: "architecture" }),
				});

				const suspendedRun = await runtime.runProbe(hitlProbe, {
					datasetRef: "ds-hitl",
					kind: "smoke",
				});
				assert.equal(suspendedRun.status, "suspended");
				assert.equal(suspendedRun.suspension?.reasonCode, "manual_gate");

				const resumedHitl = await runtime.resumeHitlProbe(hitlProbe, {
					runId: suspendedRun.runId,
					action: "approve",
					resumeData: { note: "Please USE_CONCISE_UPPERCASE" },
				});
				assert.equal(resumedHitl.status, "done", resumedHitl.error);
				assert.deepEqual(resumedHitl.result, { answer: "GUIDED_OK" });

				// --- 3. restartProbe after simulated mid-run crash ---
				let crashStep1Calls = 0;
				let simulateCrashInStep2 = true;
				let capturedCrashRunId = "";
				const crashProbe: ProbeDefinition = {
					id: "exec.restart.probe",
					version: 1,
					build: () =>
						createWorkflowChain({
							id: "exec.restart.probe",
							name: "Crash recovery probe",
							input: z.object({ base: z.number() }),
							result: z.object({ computed: z.number() }),
						})
							.andThen({
								id: "checkpointed-step",
								execute: async ({ data }) => {
									crashStep1Calls += 1;
									return { intermediate: data.base + 5 };
								},
							})
							.andThen({
								id: "interrupted-step",
								execute: async ({ data }) => {
									if (simulateCrashInStep2) {
										const activeRows = await runtime.client.execute({
											sql: "SELECT run_id FROM runs WHERE probe_id = 'exec.restart.probe' ORDER BY started_at DESC LIMIT 1",
										});
										capturedCrashRunId = String(
											activeRows.rows[0]?.run_id ?? "",
										);
										throw new Error("simulated abrupt crash");
									}
									return { computed: data.intermediate * 10 };
								},
							}) as never,
				};

				const abortedAttempt = await runtime.runProbe(crashProbe, {
					datasetRef: "ds-crash",
					input: { base: 7 },
					kind: "smoke",
				});
				assert.equal(abortedAttempt.status, "error");
				assert.equal(crashStep1Calls, 1);
				assert.ok(capturedCrashRunId.length > 0);

				// Simulate how the DB looks when the OS process died mid-step-2 while workflow state was 'running'
				await runtime.client.batch(
					[
						{
							sql: "UPDATE runs SET status = 'running', finished_at = NULL, error = NULL, restart_claim_pid = NULL, restart_claimed_at = NULL, restart_claim_token = NULL WHERE run_id = ?",
							args: [capturedCrashRunId],
						},
						{
							sql: "UPDATE voltagent_memory_workflow_states SET status = 'running' WHERE id = ?",
							args: [capturedCrashRunId],
						},
					],
					"write",
				);

				simulateCrashInStep2 = false;
				const restarted = await runtime.restartProbe(crashProbe, {
					runId: capturedCrashRunId,
				});
				assert.equal(restarted.status, "done", restarted.error);
				assert.deepEqual(restarted.result, { computed: 120 });
				assert.equal(
					crashStep1Calls,
					1,
					"restartProbe must resume from step-1 durable checkpoint without re-running step-1",
				);

				// --- 4. inspectPipelineRunningLeases & finalizeOrphanedPipelineItemRuns ---
				const nowIso = new Date().toISOString();
				await runtime.client.execute({
					sql: `INSERT INTO runs (
						run_id, probe_id, probe_hash, kind, status, dataset_ref, input_hash,
						resolved_policy_json, started_at, pipeline_run_id,
						restart_claim_pid, restart_claimed_at, restart_claim_token
					) VALUES (?, ?, ?, 'smoke', 'running', 'ds', 'ih1', '{}', ?, 'pipe-run-1', ?, ?, ?)`,
					args: [
						"orphan-run-dead",
						"exec.retry.probe",
						retriedSummary.probeHash,
						nowIso,
						999_999_999,
						nowIso,
						"dead-token-1",
					],
				});
				await runtime.client.execute({
					sql: `INSERT INTO runs (
						run_id, probe_id, probe_hash, kind, status, dataset_ref, input_hash,
						resolved_policy_json, started_at, pipeline_run_id,
						restart_claim_pid, restart_claimed_at, restart_claim_token
					) VALUES (?, ?, ?, 'smoke', 'running', 'ds', 'ih2', '{}', ?, 'pipe-run-1', ?, ?, ?)`,
					args: [
						"live-run-self",
						"exec.retry.probe",
						retriedSummary.probeHash,
						nowIso,
						process.pid,
						nowIso,
						"live-token-1",
					],
				});

				const inspection = await inspectPipelineRunningLeases(
					runtime.client,
					"pipe-run-1",
				);
				assert.deepEqual(inspection.liveRunIds, ["live-run-self"]);
				assert.deepEqual(inspection.orphanedRunIds, ["orphan-run-dead"]);

				const finalized = await finalizeOrphanedPipelineItemRuns(
					runtime.client,
					"pipe-run-1",
					["orphan-run-dead", "live-run-self"],
					"worker_pod_exited",
				);
				assert.deepEqual(finalized, ["orphan-run-dead"]);
			} finally {
				await runtime.close();
			}

			const verifyClient = await createPlatformDb(dbUrl);
			try {
				const orphanRow = await verifyClient.execute({
					sql: "SELECT status, error, restart_claim_token FROM runs WHERE run_id = 'orphan-run-dead'",
				});
				assert.equal(orphanRow.rows[0]?.status, "aborted");
				assert.equal(orphanRow.rows[0]?.restart_claim_token, null);
			} finally {
				verifyClient.close();
			}
		},
	);
});
