import { execSync } from "node:child_process";
import path from "node:path";
import type { PipelineRunStatus } from "@aqven/db";
import type { AqvenBatchConfig, BatchTransport } from "../batch-types";
import { type AqvenConfig, projectEmbedderOf } from "../config";
import { createCachedEmbedder } from "../lifecycle";
import { computeCampaignRollupSnapshot } from "../repositories/campaign-rollup";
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
	return rawEmbedder
		? createCachedEmbedder(runtime.client, rawEmbedder)
		: undefined;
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
		const pump = () => {
			if (settled) return;
			while (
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
						if (!settled) {
							settled = true;
							reject(err);
						}
					});
			}
			if (
				!settled &&
				inFlight === 0 &&
				(cursor >= items.length || (shouldStopLaunching?.() ?? false))
			) {
				settled = true;
				resolve();
			}
		};
		pump();
	});
}

export function buildWaitingBatchCampaignWhereSql(pipelineRunId?: string): {
	whereSql: string;
	args: string[];
} {
	const clauses = [
		`(
			status = 'waiting_batch'
			OR (
				status IN ('running', 'aborted', 'error')
				AND (
					EXISTS (
						SELECT 1 FROM pipeline_stage_results psr
						WHERE psr.pipeline_run_id = pipeline_runs.pipeline_run_id
						  AND psr.status = 'waiting_batch'
					)
					OR EXISTS (
						SELECT 1 FROM runs rw
						WHERE rw.pipeline_run_id = pipeline_runs.pipeline_run_id
						  AND rw.status = 'suspended'
						  AND json_extract(rw.suspend_json, '$.reasonCode') = 'waiting_batch'
					)
					OR EXISTS (
						SELECT 1 FROM batch_job_items bji
						JOIN runs r2 ON r2.run_id = bji.run_id
						WHERE bji.pipeline_run_id = pipeline_runs.pipeline_run_id
						  AND bji.status = 'completed'
						  AND r2.status IN ('running', 'aborted')
						  AND NOT EXISTS (
							SELECT 1 FROM pipeline_stage_results psr3
							WHERE psr3.run_id = bji.run_id
							  AND psr3.stage_id = bji.stage_id
							  AND psr3.status IN ('done', 'skipped')
						  )
					)
					OR (
						EXISTS (
							SELECT 1 FROM batch_jobs bj2
							WHERE bj2.pipeline_run_id = pipeline_runs.pipeline_run_id
						)
						AND (
							EXISTS (
								SELECT 1 FROM runs r3
								WHERE r3.pipeline_run_id = pipeline_runs.pipeline_run_id
								  AND r3.probe_id = pipeline_runs.pipeline_id
								  AND r3.status IN ('running', 'evaluating')
							)
							OR EXISTS (
								SELECT 1 FROM pipeline_stage_results psr4
								WHERE psr4.pipeline_run_id = pipeline_runs.pipeline_run_id
								  AND psr4.status IN ('running', 'waiting_barrier')
							)
						)
					)
				)
			)
		)`,
	];
	const args: string[] = [];
	if (pipelineRunId) {
		clauses.push("(pipeline_run_id = ? OR pipeline_run_id LIKE ?)");
		args.push(pipelineRunId, `${pipelineRunId}%`);
	}
	return { whereSql: clauses.join(" AND "), args };
}
