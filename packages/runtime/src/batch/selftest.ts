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
import type { AqvenConfig } from "../config";
import {
	type PipelineCampaignItemSummary,
	type PipelineDefinition,
	type RunPipelineOptions,
	runPipeline,
	syncPipelineBatches,
	validatePipelineDefinition,
} from "../pipeline";
import { createProbeRuntime } from "../runtime";
import { createMockEmbedder, createMockModel } from "../selftest/mock-model";
import { SELFTEST_ALLOW_SINGLE_BATCH } from "./router";
import {
	type CreateSelftestMockBatchTransportOptions,
	FULL_MOCK_BATCH_CAPABILITIES,
	type SelftestMockTransportStats,
	createMockBatchTransport,
	createSelftestMockBatchTransport,
} from "./transports/mock-transport";
import type {
	AqvenBatchConfig,
	BatchTransport,
	BatchTransportCapabilities,
} from "./types";
import { validatePipelineBatchReadiness } from "./validate";

export {
	FULL_MOCK_BATCH_CAPABILITIES,
	createSelftestMockBatchTransport,
	type CreateSelftestMockBatchTransportOptions,
	type SelftestMockTransportStats,
};

function buildSelftestBatchConfig(inputConfig: AqvenConfig | undefined): {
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
		const fallback = makeMockFor(
			"mock",
			createMockBatchTransport({ id: "mock", pollsBeforeComplete: 2 })
				.capabilities,
		);
		mockTransports.mock = fallback;
		primaryTransport = fallback;
	}

	const effectiveBatch: AqvenBatchConfig = {
		...rawBatch,
		transports: mockTransports,
		defaultTransport:
			rawBatch?.defaultTransport ?? Object.keys(mockTransports)[0] ?? "mock",
		pollIntervalMs: 5,
		[SELFTEST_ALLOW_SINGLE_BATCH]: true,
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
	const validation = validatePipelineDefinition(pipeline);
	const { effectiveConfig, primaryTransport, aggregateStats } =
		buildSelftestBatchConfig(options.config);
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
