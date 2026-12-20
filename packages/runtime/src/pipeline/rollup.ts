import { execSync } from "node:child_process";
import path from "node:path";
import type { PipelineRunStatus } from "@aqven/db";
import type { AqvenBatchConfig, BatchTransport } from "../batch-types";
import { type AqvenConfig, type Embedder, projectEmbedderOf } from "../config";
import { createCachedEmbedder } from "../lifecycle";
import { computeCampaignRollupSnapshot } from "../repositories/campaign-rollup";
import { buildWaitingBatchCampaignWhereSql as buildCanonicalWaitingBatchCampaignWhereSql } from "../repositories/pipeline-repository";
import type { ProbeRuntime } from "../runtime";
import { isRateLimitError } from "../stability-pool";
import type {
	PipelineDefinition,
	PipelineItem,
	PipelineRunSummary,
	RunPipelineOptions,
} from "./types";

export function gitSha(): string | undefined {
	try {
		return execSync("git rev-parse --short HEAD", {
			stdio: ["ignore", "pipe", "ignore"],
		})
			.toString()
			.trim();
	} catch {
		return undefined;
	}
}

export function resolveEvaluateEmbedder(
	runtime: ProbeRuntime,
	projectConfig: AqvenConfig | undefined,
): ReturnType<typeof createCachedEmbedder> | undefined {
	if (runtime.embedder) return runtime.embedder;
	const rawEmbedder = projectEmbedderOf(projectConfig);
	if (!rawEmbedder) return undefined;
	const wrapEmbedder = (
		runtime as ProbeRuntime & {
			wrapEmbedderForQueue?: (embedder: Embedder) => Embedder;
		}
	).wrapEmbedderForQueue;
	return createCachedEmbedder(
		runtime.client,
		wrapEmbedder ? wrapEmbedder(rawEmbedder) : rawEmbedder,
	);
}

export function resolveEffectiveBatchConfig(
	baseBatchConfig: AqvenBatchConfig | undefined,
	transportOverride?: BatchTransport,
): AqvenBatchConfig {
	const base = baseBatchConfig ?? {};
	if (!transportOverride) return base;
	return {
		...base,
		transports: {
			...(base.transports ?? {}),
			[transportOverride.id]: transportOverride,
		},
		defaultTransport: base.defaultTransport ?? transportOverride.id,
	};
}

export async function resolvePipelineItems(
	runtime: ProbeRuntime,
	pipeline: PipelineDefinition,
	options: RunPipelineOptions,
): Promise<PipelineItem[]> {
	let subsetKeys: Set<string> | undefined;
	if (options.fromPipelineRunId) {
		const args: Array<string> = [options.fromPipelineRunId];
		const clauses = ["r.pipeline_run_id = ?"];
		if (
			options.filterStageId ||
			options.filterReasonCode ||
			options.filterStatus
		) {
			const stageClauses = [
				"psr.pipeline_run_id = r.pipeline_run_id",
				"psr.run_id = r.run_id",
			];
			if (options.filterStageId) {
				stageClauses.push("psr.stage_id = ?");
				args.push(options.filterStageId);
			}
			if (options.filterStatus) {
				stageClauses.push("psr.status = ?");
				args.push(options.filterStatus);
			}
			if (options.filterReasonCode) {
				stageClauses.push("json_extract(psr.suspend_json, '$.reasonCode') = ?");
				args.push(options.filterReasonCode);
			}
			clauses.push(
				`EXISTS (SELECT 1 FROM pipeline_stage_results psr WHERE ${stageClauses.join(" AND ")})`,
			);
		}
		const rows = (
			await runtime.client.execute({
				sql: `SELECT DISTINCT r.item_key FROM runs r WHERE ${clauses.join(" AND ")}`,
				args,
			})
		).rows;
		subsetKeys = new Set(
			rows
				.map((r) => (r.item_key ? String(r.item_key) : ""))
				.filter((k) => k.length > 0),
		);
	}

	const combinedOnly =
		options.only && subsetKeys
			? options.only.filter((k) => subsetKeys?.has(k))
			: (options.only ?? (subsetKeys ? [...subsetKeys] : undefined));

	if (pipeline.prepareItems) {
		const loaded = await pipeline.prepareItems({
			datasetPath: options.datasetRef,
			limit: options.limit,
			only: combinedOnly,
		});
		const filtered = combinedOnly
			? loaded.filter((item) => combinedOnly.includes(item.key))
			: loaded;
		return options.limit !== undefined
			? filtered.slice(0, options.limit)
			: filtered;
	}

	if (pipeline.prepareInput) {
		const single = await pipeline.prepareInput({
			datasetPath: options.datasetRef,
			limit: options.limit,
			only: combinedOnly,
		});
		const key = path.basename(options.datasetRef) || "item-0";
		return [{ key, label: key, input: single }];
	}

	return [
		{
			key: "item-0",
			label: options.datasetRef,
			input: {
				datasetPath: options.datasetRef,
				...(options.limit !== undefined ? { limit: options.limit } : {}),
			},
		},
	];
}

export async function computeAndPersistCampaignRollup(
	runtime: ProbeRuntime,
	pipelineRunId: string,
): Promise<{
	status: PipelineRunStatus;
	counts: PipelineRunSummary["counts"];
	costUsd: number;
}> {
	const snapshot = await computeCampaignRollupSnapshot(
		runtime.client,
		pipelineRunId,
	);
	const counts: PipelineRunSummary["counts"] = snapshot
		? {
				done: snapshot.rollup.counts.done,
				suspended: snapshot.rollup.counts.suspended,
				error: snapshot.rollup.counts.error,
				aborted: snapshot.rollup.counts.aborted,
				running: snapshot.rollup.counts.running,
				...(snapshot.rollup.counts.waitingBatch > 0
					? { waitingBatch: snapshot.rollup.counts.waitingBatch }
					: {}),
				...((snapshot.rollup.counts.waitingBarrier ?? 0) > 0
					? { waitingBarrier: snapshot.rollup.counts.waitingBarrier }
					: {}),
			}
		: {
				done: 0,
				suspended: 0,
				error: 0,
				aborted: 0,
				running: 0,
			};
	const status: PipelineRunStatus = snapshot?.rollup.status ?? "done";
	const costUsd = snapshot?.rollup.costUsd ?? 0;
	const total = snapshot?.totalItems ?? 0;

	await runtime.journal.updatePipelineRunStatus(pipelineRunId, status, {
		stats: {
			counts,
			total,
			costUsd: Math.round(costUsd * 10000) / 10000,
		},
		finished:
			status !== "running" &&
			status !== "waiting_batch" &&
			status !== "suspended",
	});

	return { status, counts, costUsd };
}

export async function runAdaptiveItemWindow<TItem>(options: {
	items: readonly TItem[];
	maxInFlight: number;
	shouldStopLaunching?: () => boolean;
	executeItem: (
		item: TItem,
		idx: number,
	) => Promise<{
		rateLimitedRetries?: number;
		error?: unknown;
		status?: string;
	}>;
}): Promise<void> {
	const { items, shouldStopLaunching, executeItem } = options;
	if (items.length === 0) return;
	const maxLimit = Math.max(1, Math.min(options.maxInFlight, items.length));
	let activeLimit = maxLimit;
	let successCredit = 0;
	let inFlight = 0;
	let cursor = 0;

	await new Promise<void>((resolve, reject) => {
		let settled = false;
		let fatalError: unknown;
		let hasFatalError = false;
		const maybeFinish = () => {
			if (settled || inFlight > 0) return;
			if (hasFatalError) {
				settled = true;
				reject(fatalError);
				return;
			}
			if (cursor >= items.length || (shouldStopLaunching?.() ?? false)) {
				settled = true;
				resolve();
			}
		};
		const pump = () => {
			if (settled) return;
			while (
				!hasFatalError &&
				cursor < items.length &&
				inFlight < activeLimit &&
				!(shouldStopLaunching?.() ?? false)
			) {
				const idx = cursor;
				const item = items[idx] as TItem;
				cursor += 1;
				inFlight += 1;
				executeItem(item, idx)
					.then((outcome) => {
						inFlight -= 1;
						if (
							(outcome.rateLimitedRetries ?? 0) > 0 ||
							(outcome.error !== undefined && isRateLimitError(outcome.error))
						) {
							activeLimit = Math.max(1, Math.floor(activeLimit / 2));
							successCredit = 0;
						} else if (outcome.status === "done") {
							successCredit += 1;
							if (successCredit >= 10) {
								successCredit -= 10;
								activeLimit = Math.min(maxLimit, activeLimit + 1);
							}
						}
						pump();
					})
					.catch((err) => {
						inFlight -= 1;
						if (!hasFatalError) {
							hasFatalError = true;
							fatalError = err;
						}
						maybeFinish();
					});
			}
			maybeFinish();
		};
		pump();
	});
}

export function buildWaitingBatchCampaignWhereSql(pipelineRunId?: string): {
	whereSql: string;
	args: string[];
} {
	return buildCanonicalWaitingBatchCampaignWhereSql(
		pipelineRunId,
		"pipeline_runs",
	);
}
