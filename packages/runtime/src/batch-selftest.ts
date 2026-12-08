/**
 * `$0` End-to-End Batch Pipeline Selftest Runner.
 *
 * Verifies pipeline definition contracts, pre-flight Zod media & transport
 * batch readiness, and executes the entire pipeline DAG in a temporary SQLite
 * database with `$0` schema-driven mock models, mock embedder, and an in-memory
 * simulated 2-poll `BatchTransport` (zero live API spend or external uploads).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PipelineRunStatus } from "@aqven/db";
import type { PipelineBatchReadinessReport } from "@aqven/shared";
import type {
	AqvenBatchConfig,
	BatchRequestItem,
	BatchResultItem,
	BatchStatusOutput,
	BatchSubmitInput,
	BatchSubmitOutput,
	BatchTransport,
	BatchTransportCapabilities,
} from "./batch-types";
import { validatePipelineBatchReadiness } from "./batch-validate";
import type { AqvenConfig } from "./config";
import {
	type PipelineCampaignItemSummary,
	type PipelineDefinition,
	type RunPipelineOptions,
	runPipeline,
	syncPipelineBatches,
	validatePipelineDefinition,
} from "./pipeline";
import { type ProbeRuntime, createProbeRuntime } from "./runtime";
import { sampleFromJsonSchema } from "./selftest/json-schema-sample";
import { createMockEmbedder, createMockModel } from "./selftest/mock-model";

export const FULL_MOCK_BATCH_CAPABILITIES: BatchTransportCapabilities = {
	inlineBase64Images: true,
	imageUrls: true,
	inlineBase64Files: true,
	fileUrls: true,
	videoUrls: true,
	inlineVideo: true,
	audioUrls: true,
	inlineAudio: true,
	structuredOutputs: true,
	embeddings: true,
	maxRequestsPerBatch: 1_000,
	maxBytesPerBatch: 50 * 1024 * 1024,
	maxMediaItemsPerBatch: 300,
};

export interface SelftestMockTransportStats {
	submissions: number;
	polls: number;
	resultsFetched: number;
	requestsSubmitted: number;
}

export interface CreateSelftestMockBatchTransportOptions {
	readonly id?: string;
	readonly capabilities?: BatchTransportCapabilities;
	readonly pollsBeforeComplete?: number;
	readonly supportsModel?: BatchTransport["supportsModel"];
	readonly resolveBatchModelId?: BatchTransport["resolveBatchModelId"];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractRequestJsonSchema(item: BatchRequestItem): unknown {
	const body = item.body;
	if (!isPlainRecord(body)) return undefined;

	const responseFormat = isPlainRecord(body.response_format)
		? body.response_format
		: isPlainRecord(body.responseFormat)
			? body.responseFormat
			: undefined;

	if (responseFormat) {
		if (
			isPlainRecord(responseFormat.json_schema) &&
			responseFormat.json_schema.schema !== undefined
		) {
			return responseFormat.json_schema.schema;
		}
		if (responseFormat.schema !== undefined) {
			return responseFormat.schema;
		}
	}

	const textCfg = isPlainRecord(body.text) ? body.text : undefined;
	if (textCfg && isPlainRecord(textCfg.format)) {
		if (textCfg.format.schema !== undefined) {
			return textCfg.format.schema;
		}
	}

	return undefined;
}

/**
 * Create a `$0` deterministic in-memory `BatchTransport` that simulates a real
 * multi-poll asynchronous lifecycle (`validating` -> `in_progress` -> `completed`)
 * and synthesizes JSON-Schema-valid structured outputs for every request.
 */
export function createSelftestMockBatchTransport(
	options: CreateSelftestMockBatchTransportOptions = {},
): {
	transport: BatchTransport;
	stats: SelftestMockTransportStats;
} {
	const transportId = options.id ?? "mock";
	const capabilities = options.capabilities ?? FULL_MOCK_BATCH_CAPABILITIES;
	const pollsBeforeComplete = Math.max(1, options.pollsBeforeComplete ?? 2);

	const stats: SelftestMockTransportStats = {
		submissions: 0,
		polls: 0,
		resultsFetched: 0,
		requestsSubmitted: 0,
	};

	interface StoredJob {
		input: BatchSubmitInput;
		batchModelId: string;
		polls: number;
		cancelled: boolean;
	}

	const jobs = new Map<string, StoredJob>();
	let jobSeq = 0;

	const transport: BatchTransport = {
		id: transportId,
		capabilities,
		...(options.supportsModel ? { supportsModel: options.supportsModel } : {}),
		...(options.resolveBatchModelId
			? { resolveBatchModelId: options.resolveBatchModelId }
			: {}),
		async submitBatch(input: BatchSubmitInput): Promise<BatchSubmitOutput> {
			jobSeq += 1;
			stats.submissions += 1;
			stats.requestsSubmitted += input.requests.length;
			const externalBatchId = `selftest_${transportId}_${jobSeq}`;
			const batchModelId = options.resolveBatchModelId
				? options.resolveBatchModelId(input.modelId, input.providerPin)
				: input.modelId;
			jobs.set(externalBatchId, {
				input,
				batchModelId,
				polls: 0,
				cancelled: false,
			});
			return {
				externalBatchId,
				status: "validating",
				batchModelId,
				providerObserved: "mock",
				estimatedCostUsd: 0,
			};
		},
		async getBatchStatus(externalBatchId: string): Promise<BatchStatusOutput> {
			stats.polls += 1;
			const job = jobs.get(externalBatchId);
			if (!job) {
				return {
					externalBatchId,
					status: "failed",
					error: `Unknown mock batch job: ${externalBatchId}`,
				};
			}
			if (job.cancelled) {
				return {
					externalBatchId,
					status: "cancelled",
					totalRequests: job.input.requests.length,
					completedRequests: 0,
					failedRequests: 0,
					actualCostUsd: 0,
					providerObserved: "mock",
				};
			}
			job.polls += 1;
			const total = job.input.requests.length;
			if (job.polls < pollsBeforeComplete) {
				return {
					externalBatchId,
					status: "in_progress",
					totalRequests: total,
					completedRequests: Math.floor(total / 2),
					failedRequests: 0,
					actualCostUsd: 0,
					providerObserved: "mock",
				};
			}
			return {
				externalBatchId,
				status: "completed",
				totalRequests: total,
				completedRequests: total,
				failedRequests: 0,
				actualCostUsd: 0,
				providerObserved: "mock",
			};
		},
		async getBatchResults(
			externalBatchId: string,
		): Promise<readonly BatchResultItem[]> {
			stats.resultsFetched += 1;
			const job = jobs.get(externalBatchId);
			if (!job) {
				throw new Error(`Unknown mock batch job: ${externalBatchId}`);
			}
			return job.input.requests.map((req): BatchResultItem => {
				const schema = extractRequestJsonSchema(req);
				const payload = schema
					? sampleFromJsonSchema(schema)
					: { text: "mock" };
				return {
					customId: req.customId,
					ok: true,
					text: JSON.stringify(payload),
					finishReason: "stop",
					modelObserved: job.batchModelId,
					providerObserved: "mock",
					usage: {
						inputTokens: 10,
						outputTokens: 5,
						totalTokens: 15,
						costUsd: 0,
					},
				};
			});
		},
		async cancelBatch(externalBatchId: string): Promise<void> {
			const job = jobs.get(externalBatchId);
			if (job) {
				job.cancelled = true;
			}
		},
	};

	return { transport, stats };
}

interface BatchEngineDynamicModule {
	createMockBatchTransport?: (options?: {
		id?: string;
		capabilities?: Partial<BatchTransportCapabilities>;
		pollsBeforeComplete?: number;
	}) => BatchTransport;
	syncPipelineBatches?: (
		runtime: ProbeRuntime,
		request?: Record<string, unknown>,
		extra?: Record<string, unknown>,
	) => Promise<{
		polledBatches: number;
		completedBatches: number;
		failedBatches: number;
		resumedPipelineRunIds: string[];
	}>;
}

async function tryLoadBatchEngine(): Promise<
	BatchEngineDynamicModule | undefined
> {
	try {
		const spec = "./batch-engine";
		return (await import(spec)) as BatchEngineDynamicModule;
	} catch {
		return undefined;
	}
}

function buildSelftestBatchConfig(
	inputConfig: AqvenConfig | undefined,
	engineModule: BatchEngineDynamicModule | undefined,
): {
	effectiveConfig: AqvenConfig;
	primaryTransport: BatchTransport;
	aggregateStats: () => SelftestMockTransportStats;
} {
	const rawBatch = inputConfig?.batch;
	const rawTransports = rawBatch?.transports;
	const statsList: SelftestMockTransportStats[] = [];

	const makeMockFor = (
		id: string,
		capabilities: BatchTransportCapabilities,
		base?: BatchTransport,
	): BatchTransport => {
		const created = createSelftestMockBatchTransport({
			id,
			capabilities,
			pollsBeforeComplete: 2,
			supportsModel: base?.supportsModel,
			resolveBatchModelId: base?.resolveBatchModelId,
		});
		statsList.push(created.stats);
		return created.transport;
	};

	const mockTransports: Record<string, BatchTransport> = {};
	let primaryTransport: BatchTransport | undefined;

	if (rawTransports && Object.keys(rawTransports).length > 0) {
		for (const [key, configured] of Object.entries(rawTransports)) {
			const mocked = makeMockFor(
				configured.id || key,
				configured.capabilities,
				configured,
			);
			mockTransports[key] = mocked;
			if (!primaryTransport) {
				primaryTransport = mocked;
			}
		}
		if (
			rawBatch?.defaultTransport &&
			mockTransports[rawBatch.defaultTransport]
		) {
			primaryTransport = mockTransports[rawBatch.defaultTransport];
		}
	} else {
		// Use batch-engine's mock transport if available, wrapped with telemetry counters, or our built-in 2-poll mock
		const fallback = engineModule?.createMockBatchTransport
			? makeMockFor(
					"mock",
					engineModule.createMockBatchTransport({
						id: "mock",
						pollsBeforeComplete: 2,
					}).capabilities,
				)
			: makeMockFor("mock", FULL_MOCK_BATCH_CAPABILITIES);
		mockTransports.mock = fallback;
		primaryTransport = fallback;
	}

	const effectiveBatch: AqvenBatchConfig = {
		...rawBatch,
		transports: mockTransports,
		defaultTransport:
			rawBatch?.defaultTransport ?? Object.keys(mockTransports)[0] ?? "mock",
		pollIntervalMs: 5,
		[Symbol.for("aqven.selftest.allowSingleBatch")]: true,
		// Preserve whether stageMedia was configured while guaranteeing $0 offline staging
		...(typeof rawBatch?.stageMedia === "function"
			? {
					stageMedia: async (media) =>
						`https://selftest-stage.invalid/${media.sha256}`,
				}
			: {}),
	} as AqvenBatchConfig;

	return {
		effectiveConfig: {
			...(inputConfig ?? {}),
			batch: effectiveBatch,
		},
		primaryTransport: primaryTransport as BatchTransport,
		aggregateStats: () =>
			statsList.reduce<SelftestMockTransportStats>(
				(acc, s) => ({
					submissions: acc.submissions + s.submissions,
					polls: acc.polls + s.polls,
					resultsFetched: acc.resultsFetched + s.resultsFetched,
					requestsSubmitted: acc.requestsSubmitted + s.requestsSubmitted,
				}),
				{
					submissions: 0,
					polls: 0,
					resultsFetched: 0,
					requestsSubmitted: 0,
				},
			),
	};
}

export interface PipelineBatchSelfTestOptions {
	datasetRef: string;
	limit?: number;
	config?: AqvenConfig;
	autoAction?: string;
	simulateDisconnect?: boolean;
}

export interface PipelineBatchSelfTestReport {
	pipelineId: string;
	passed: boolean;
	pipelineRunId: string;
	status: PipelineRunStatus;
	stageCount: number;
	readiness: PipelineBatchReadinessReport;
	batchJobsCount: number;
	batchRequestsCount: number;
	transportStats: SelftestMockTransportStats;
	disconnectSimulated: boolean;
	items: PipelineCampaignItemSummary[];
	issues: string[];
}

/**
 * Execute a `$0` pre-flight + end-to-end batch mode selftest for a `PipelineDefinition`.
 */
export async function selfTestPipelineBatch(
	pipeline: PipelineDefinition,
	options: PipelineBatchSelfTestOptions,
): Promise<PipelineBatchSelfTestReport> {
	const batchEngine = await tryLoadBatchEngine();
	const validation = validatePipelineDefinition(pipeline);
	const { effectiveConfig, primaryTransport, aggregateStats } =
		buildSelftestBatchConfig(options.config, batchEngine);
	const readiness = validatePipelineBatchReadiness(pipeline, effectiveConfig);

	const preflightIssues: string[] = [
		...validation.diagnostics
			.filter((d) => d.severity === "error")
			.map((d) => d.message),
		...readiness.issues
			.filter((issue) => issue.severity === "error")
			.map((issue) =>
				issue.stageId
					? `[${issue.stageId}] ${issue.code}: ${issue.message}`
					: `${issue.code}: ${issue.message}`,
			),
	];

	if (!validation.valid || !readiness.ready) {
		return {
			pipelineId: pipeline.id,
			passed: false,
			pipelineRunId: "",
			status: "error",
			stageCount: validation.stageCount,
			readiness,
			batchJobsCount: 0,
			batchRequestsCount: 0,
			transportStats: aggregateStats(),
			disconnectSimulated: false,
			items: [],
			issues: preflightIssues,
		};
	}

	const dir = mkdtempSync(path.join(tmpdir(), "aqven-batch-selftest-"));
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;
		const runtime = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
			config: effectiveConfig,
			stability: { embedder: createMockEmbedder() },
			modelFactory: (modelId) => createMockModel({ modelId }) as never,
		});

		try {
			const effectivePipeline: PipelineDefinition = options.autoAction
				? {
						...pipeline,
						execution: {
							...pipeline.execution,
							mode: "auto",
							autoResumeData: { action: options.autoAction },
						},
					}
				: pipeline;

			const runOpts = {
				datasetRef: options.datasetRef,
				kind: "smoke" as const,
				limit: options.limit ?? 1,
				batch: options.simulateDisconnect ? "detach" : true,
				batchTransportOverride: primaryTransport,
				config: effectiveConfig,
			} as RunPipelineOptions & Record<string, unknown>;

			const summary = await runPipeline(runtime, effectivePipeline, runOpts);
			let finalStatus: PipelineRunStatus = summary.status;
			let finalItems = summary.items;
			let disconnectSimulated = false;

			if (options.simulateDisconnect || finalStatus === "waiting_batch") {
				disconnectSimulated = finalStatus === "waiting_batch";
				const pipelinesMap = new Map<string, PipelineDefinition>([
					[effectivePipeline.id, effectivePipeline],
				]);
				for (let round = 0; round < 16; round += 1) {
					if (finalStatus !== "waiting_batch") break;
					await syncPipelineBatches(runtime, pipelinesMap, {
						pipelineRunId: summary.pipelineRunId,
						resumeWaitingPipelines: true,
						batchTransportOverride: primaryTransport,
					});
					const campaignRow = (
						await runtime.client.execute({
							sql: "SELECT status FROM pipeline_runs WHERE pipeline_run_id = ?",
							args: [summary.pipelineRunId],
						})
					).rows[0];
					if (campaignRow?.status) {
						finalStatus = String(campaignRow.status) as PipelineRunStatus;
					} else {
						break;
					}
				}

				const itemRows = (
					await runtime.client.execute({
						sql: `SELECT run_id, item_key, item_label, status, error
						      FROM runs
						      WHERE pipeline_run_id = ? AND probe_id = ?
						      ORDER BY started_at, item_key`,
						args: [summary.pipelineRunId, effectivePipeline.id],
					})
				).rows;
				if (itemRows.length > 0) {
					finalItems = itemRows.map((row) => ({
						itemKey: String(row.item_key ?? ""),
						itemLabel: String(row.item_label ?? row.item_key ?? ""),
						runId: String(row.run_id),
						status: String(row.status) as PipelineCampaignItemSummary["status"],
						...(row.error ? { error: String(row.error) } : {}),
					}));
				}
			}

			let batchJobsCount = 0;
			let batchRequestsCount = 0;
			try {
				const batchRow = (
					await runtime.client.execute({
						sql: `SELECT COUNT(*) AS jobs_count,
						             COALESCE(SUM(total_requests), 0) AS req_count
						      FROM batch_jobs
						      WHERE pipeline_run_id = ?`,
						args: [summary.pipelineRunId],
					})
				).rows[0];
				batchJobsCount = Number(batchRow?.jobs_count ?? 0);
				batchRequestsCount = Number(batchRow?.req_count ?? 0);
			} catch {
				// Graceful fallback when running against pre-migration @aqven/db dist
			}

			const issues: string[] = [];
			for (const item of finalItems) {
				if (item.status === "error") {
					issues.push(
						`Item "${item.itemKey}" failed: ${item.error ?? "unknown error"}`,
					);
				}
			}
			if (finalStatus === "waiting_batch" && !options.simulateDisconnect) {
				issues.push(
					`Pipeline run ${summary.pipelineRunId} remained in "waiting_batch" after selftest completion`,
				);
			}

			return {
				pipelineId: pipeline.id,
				passed:
					issues.length === 0 &&
					(finalStatus === "done" ||
						finalStatus === "suspended" ||
						(Boolean(options.simulateDisconnect) &&
							finalStatus === "waiting_batch")),
				pipelineRunId: summary.pipelineRunId,
				status: finalStatus,
				stageCount: validation.stageCount,
				readiness,
				batchJobsCount,
				batchRequestsCount,
				transportStats: aggregateStats(),
				disconnectSimulated,
				items: finalItems,
				issues,
			};
		} finally {
			await runtime.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
