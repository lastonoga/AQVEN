import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createMockBatchTransport } from "../batch-engine";
import { createProbeRuntime } from "../runtime";
import { createMockEmbedder, createMockModel } from "../selftest/mock-model";
import { runPipeline } from "./runner";
import type { PipelineDefinition, PipelineSelfTestReport } from "./types";
import { validatePipelineDefinition } from "./validate";

/** `$0` deterministic schema-driven mock selftest across the entire connected pipeline DAG. */
export async function selfTestPipeline(
	pipeline: PipelineDefinition,
	options: {
		datasetRef: string;
		limit?: number;
		autoAction?: string;
		batch?: boolean;
	},
): Promise<PipelineSelfTestReport> {
	const validation = validatePipelineDefinition(pipeline);
	if (!validation.valid) {
		return {
			pipelineId: pipeline.id,
			passed: false,
			pipelineRunId: "",
			status: "error",
			stageCount: validation.stageCount,
			items: [],
			issues: validation.diagnostics
				.filter((d) => d.severity === "error")
				.map((d) => d.message),
		};
	}

	const dir = mkdtempSync(path.join(tmpdir(), "aqven-pipeline-test-"));
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;
		const useBatch =
			options.batch === true || Boolean(pipeline.execution?.batch);
		const mockBatchTransport = useBatch
			? createMockBatchTransport()
			: undefined;
		const runtime = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
			stability: { embedder: createMockEmbedder() },
			modelFactory: (modelId) => createMockModel({ modelId }) as never,
			...(mockBatchTransport
				? {
						config: {
							batch: {
								transports: { [mockBatchTransport.id]: mockBatchTransport },
								defaultTransport: mockBatchTransport.id,
								pollIntervalMs: 10,
							},
						},
					}
				: {}),
		});
		try {
			const summary = await runPipeline(
				runtime,
				options.autoAction
					? {
							...pipeline,
							execution: {
								...pipeline.execution,
								mode: "auto",
								autoResumeData: { action: options.autoAction },
							},
						}
					: pipeline,
				{
					datasetRef: options.datasetRef,
					kind: "smoke",
					limit: options.limit ?? 1,
					...(options.autoAction ? { skipBreakpoints: true } : {}),
					...(options.batch ? { batch: true } : {}),
					...(mockBatchTransport
						? { batchTransportOverride: mockBatchTransport }
						: {}),
				},
			);
			const issues: string[] = [];
			for (const item of summary.items) {
				if (item.status === "error") {
					issues.push(
						`Item "${item.itemKey}" failed: ${item.error ?? "unknown error"}`,
					);
				}
			}
			return {
				pipelineId: pipeline.id,
				passed:
					issues.length === 0 &&
					(summary.status === "done" ||
						summary.status === "suspended" ||
						summary.status === "waiting_batch"),
				pipelineRunId: summary.pipelineRunId,
				status: summary.status,
				stageCount: validation.stageCount,
				items: summary.items,
				issues,
			};
		} finally {
			await runtime.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
