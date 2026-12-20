import { resolvePolicy } from "@aqven/core";
import { loadAqvenConfig, resolveWorkflowMaxInFlight } from "../config";
import { EmptyPipelineItemsError } from "../errors";
import { type ProbeRuntime, SmokeGateError } from "../runtime";
import {
	type ResolvedCampaignBatchMode,
	advancePipelineBarriers,
	shouldReleaseItemExecution,
	shouldUseBoundedPreBarrierWindow,
} from "./barrier-coordinator";
import { compilePipelineItemProbe } from "./compiler";
import { retryPipelineRun } from "./retry";
import {
	computeAndPersistCampaignRollup,
	gitSha,
	resolveEffectiveBatchConfig,
	resolveEvaluateEmbedder,
	resolvePipelineItems,
	runAdaptiveItemWindow,
} from "./rollup";
import type {
	PipelineCampaignItemSummary,
	PipelineDefinition,
	PipelineRunSummary,
	RunPipelineOptions,
} from "./types";
import { CampaignWaveCoordinator } from "./wave-barrier";

/** Execute a `PipelineDefinition` across 1 or N items with `aqven.config.ts`-governed concurrency, per-stage evaluation, and HITL support. */
export async function runPipeline(
	runtime: ProbeRuntime,
	pipeline: PipelineDefinition,
	options: RunPipelineOptions,
	probesDir?: string,
): Promise<PipelineRunSummary> {
	const effectivePipeline: PipelineDefinition = {
		...pipeline,
		execution: {
			...pipeline.execution,
			...(options.mode ? { mode: options.mode } : {}),
			...(options.onCheckFail ? { onCheckFail: options.onCheckFail } : {}),
			...(options.stageBarrier ? { stageBarrier: options.stageBarrier } : {}),
		},
	};
	const mode = effectivePipeline.execution?.mode ?? "settle";
	const onCheckFail = effectivePipeline.execution?.onCheckFail ?? "block";
	const haltOnSuspend = effectivePipeline.execution?.haltOnSuspend ?? false;

	const policy = resolvePolicy({ cli: options.policyOverride });
	const registrationProbe = compilePipelineItemProbe(effectivePipeline);
	const { probeHash: pipelineHash } = await runtime.prepareProbeWorkflow(
		registrationProbe,
		{
			policy,
			modelOverride: options.modelOverride,
		},
	);

	if (options.kind === "full" && !options.force) {
		const doneSmoke = await runtime.client.execute({
			sql: `SELECT pipeline_run_id FROM pipeline_runs
			      WHERE pipeline_hash = ? AND kind = 'smoke' AND status = 'done'
			        AND dataset_ref = ?
			      ORDER BY started_at DESC LIMIT 1`,
			args: [pipelineHash, options.datasetRef],
		});
		if (doneSmoke.rows.length === 0) {
			throw new SmokeGateError(effectivePipeline.id);
		}
	}

	const items = await resolvePipelineItems(runtime, effectivePipeline, options);
	if (items.length === 0) {
		throw new EmptyPipelineItemsError(effectivePipeline.id, options.datasetRef);
	}

	const projectConfig =
		runtime.config ?? (await loadAqvenConfig(probesDir)) ?? undefined;
	const baseMaxInFlight = resolveWorkflowMaxInFlight(projectConfig);
	const effectiveBatchConfig = resolveEffectiveBatchConfig(
		projectConfig?.batch,
		options.batchTransportOverride,
	);

	const rawBatchMode =
		options.batch ??
		effectivePipeline.execution?.batch ??
		Boolean(options.batchTransportOverride);
	const hasAnyBatchTransport =
		Boolean(options.batchTransportOverride) ||
		Boolean(
			effectiveBatchConfig.transports &&
				Object.keys(effectiveBatchConfig.transports).length > 0,
		);
	const batchActive =
		(rawBatchMode === true ||
			rawBatchMode === "auto" ||
			rawBatchMode === "detach") &&
		hasAnyBatchTransport;
	const isDetachBatch = rawBatchMode === "detach";
	const batchMode: ResolvedCampaignBatchMode = !batchActive
		? "none"
		: isDetachBatch
			? "detach"
			: "attached";
	const stageBarrier =
		effectivePipeline.execution?.stageBarrier ??
		(batchActive ? "batch" : "none");
	const boundedPreBarrier =
		batchActive &&
		shouldUseBoundedPreBarrierWindow(
			effectivePipeline,
			projectConfig,
			effectiveBatchConfig,
		);
	const maxInFlight =
		batchActive && !boundedPreBarrier
			? (effectiveBatchConfig.waveMaxItems ?? Math.max(baseMaxInFlight, 256))
			: baseMaxInFlight;
	const pollIntervalMs = Math.max(
		10,
		effectiveBatchConfig.pollIntervalMs ?? 15_000,
	);

	const evaluateEmbedder = resolveEvaluateEmbedder(runtime, projectConfig);

	let pipelineRunId: string;
	let executionItems = items;
	const recoveredResults: PipelineCampaignItemSummary[] = [];

	if (options.resumePipelineRunId) {
		const existingRow = (
			await runtime.client.execute({
				sql: "SELECT pipeline_run_id FROM pipeline_runs WHERE pipeline_run_id = ? LIMIT 1",
				args: [options.resumePipelineRunId],
			})
		).rows[0];
		if (existingRow) {
			pipelineRunId = options.resumePipelineRunId;
			try {
				await runtime.client.execute({
					sql: "UPDATE pipeline_runs SET batch_mode = COALESCE(batch_mode, ?) WHERE pipeline_run_id = ?",
					args: [batchMode, pipelineRunId],
				});
			} catch {
				// Ignore pre-migration DBs without batch_mode
			}
			// 1. Settle any dead-lease `running` items and recover `aborted` / `error` items from stage checkpoints
			const retried = await retryPipelineRun(
				runtime,
				effectivePipeline,
				{
					pipelineRunId,
					forceDanger: true,
					unclaimedGraceMs: 0,
					deferBarrierRelease: true,
					...(options.batch !== undefined ? { batch: options.batch } : {}),
					...(options.batchTransportOverride
						? { batchTransportOverride: options.batchTransportOverride }
						: {}),
					...(options.skipBreakpoints !== undefined
						? { skipBreakpoints: options.skipBreakpoints }
						: {}),
					modelOverride: options.modelOverride,
					policyOverride: options.policyOverride,
				},
				probesDir,
			);
			recoveredResults.push(...retried.retriedItems);
			// 2. Skip items that already have a `runs` row in this campaign so only unstarted items launch fresh
			const existingRuns = (
				await runtime.client.execute({
					sql: "SELECT item_key FROM runs WHERE pipeline_run_id = ? AND item_key IS NOT NULL",
					args: [pipelineRunId],
				})
			).rows;
			const existingItemKeys = new Set(
				existingRuns.map((r) => String(r.item_key)),
			);
			executionItems = items.filter((item) => !existingItemKeys.has(item.key));
			if (executionItems.length > 0) {
				await runtime.journal.updatePipelineRunStatus(pipelineRunId, "running");
			}
		} else {
			pipelineRunId = await runtime.journal.startPipelineRun({
				pipelineHash,
				pipelineId: effectivePipeline.id,
				kind: options.kind,
				datasetRef: options.datasetRef,
				mode,
				onCheckFail,
				concurrency: Math.min(maxInFlight, items.length),
				itemsTotal: items.length,
				batchMode,
				parentPipelineRunId: options.fromPipelineRunId,
				gitSha: gitSha(),
			});
		}
	} else {
		pipelineRunId = await runtime.journal.startPipelineRun({
			pipelineHash,
			pipelineId: effectivePipeline.id,
			kind: options.kind,
			datasetRef: options.datasetRef,
			mode,
			onCheckFail,
			concurrency: Math.min(maxInFlight, items.length),
			itemsTotal: items.length,
			batchMode,
			parentPipelineRunId: options.fromPipelineRunId,
			gitSha: gitSha(),
		});
	}

	const results: Array<PipelineCampaignItemSummary | undefined> = new Array(
		executionItems.length,
	);
	let stopLaunching = false;

	if (!batchActive || boundedPreBarrier) {
		await runAdaptiveItemWindow({
			items: executionItems,
			maxInFlight: baseMaxInFlight,
			shouldStopLaunching: () => stopLaunching,
			executeItem: async (item, idx) => {
				const itemProbe = compilePipelineItemProbe(effectivePipeline, {
					runtime,
					pipeline: effectivePipeline,
					pipelineRunId,
					datasetRef: options.datasetRef,
					kind: options.kind,
					itemsTotal: items.length,
					skipBreakpoints: options.skipBreakpoints,
					itemKey: item.key,
					itemLabel: item.label ?? item.key,
					modelOverride: options.modelOverride,
					policyOverride: options.policyOverride,
					evaluateEmbedder,
				});
				const summary = await runtime.runProbe(itemProbe, {
					datasetRef: options.datasetRef,
					input: item.input,
					kind: options.kind,
					force: options.force,
					skipSmokeGate: true,
					skipLifecycleHooks: true,
					pipelineRunId,
					pipelineId: effectivePipeline.id,
					itemKey: item.key,
					itemLabel: item.label ?? item.key,
					modelOverride: options.modelOverride,
					policyOverride: options.policyOverride,
				});
				if (shouldReleaseItemExecution(summary)) {
					runtime.releaseExecution?.(summary.runId);
				}
				results[idx] = {
					itemKey: item.key,
					itemLabel: item.label ?? item.key,
					runId: summary.runId,
					status: summary.status,
					...(summary.error ? { error: summary.error } : {}),
					...(summary.suspension ? { suspension: summary.suspension } : {}),
				};
				if (summary.status === "error" && mode === "fail_fast") {
					stopLaunching = true;
				}
				if (
					summary.status === "suspended" &&
					summary.suspension?.reasonCode !== "waiting_batch" &&
					summary.suspension?.reasonCode !== "waiting_barrier" &&
					haltOnSuspend
				) {
					stopLaunching = true;
				}
				return {
					status:
						summary.suspension?.reasonCode === "waiting_barrier"
							? "done"
							: summary.status,
					error: summary.error,
					rateLimitedRetries: summary.rateLimitedRetries,
				};
			},
		});
	} else {
		// Batch Wave Execution: process items in wave slices of `maxInFlight` (default 256)
		// with a shared `CampaignWaveCoordinator` so staggered sync upstream stages
		// converge at each batch stage barrier and submit 1 coalesced batch job per wave!
		const sliceSize = Math.max(1, maxInFlight);
		for (
			let offset = 0;
			offset < executionItems.length && !stopLaunching;
			offset += sliceSize
		) {
			const slice = executionItems.slice(offset, offset + sliceSize);
			const waveCoordinator = new CampaignWaveCoordinator({
				runtime,
				pipelineRunId,
				pipelineId: effectivePipeline.id,
				batchConfig: effectiveBatchConfig,
				transportOverride: options.batchTransportOverride,
				detach: isDetachBatch,
				pollIntervalMs,
				graph: effectivePipeline.graph,
				stageBarrier,
			});
			const tokens = slice.map(
				(item, relIdx) => `${offset + relIdx}::${item.key}`,
			);
			for (const tok of tokens) {
				waveCoordinator.registerActiveItem(tok);
			}

			await Promise.all(
				slice.map(async (item, relIdx) => {
					const idx = offset + relIdx;
					const itemToken = tokens[relIdx] as string;
					try {
						const itemProbe = compilePipelineItemProbe(effectivePipeline, {
							runtime,
							pipeline: effectivePipeline,
							pipelineRunId,
							datasetRef: options.datasetRef,
							kind: options.kind,
							itemsTotal: items.length,
							skipBreakpoints: options.skipBreakpoints,
							itemKey: item.key,
							itemLabel: item.label ?? item.key,
							itemToken,
							waveCoordinator,
							modelOverride: options.modelOverride,
							policyOverride: options.policyOverride,
							evaluateEmbedder,
						});
						const summary = await runtime.runProbe(itemProbe, {
							datasetRef: options.datasetRef,
							input: item.input,
							kind: options.kind,
							force: options.force,
							skipSmokeGate: true,
							skipLifecycleHooks: true,
							pipelineRunId,
							pipelineId: effectivePipeline.id,
							itemKey: item.key,
							itemLabel: item.label ?? item.key,
							modelOverride: options.modelOverride,
							policyOverride: options.policyOverride,
						});
						if (shouldReleaseItemExecution(summary)) {
							runtime.releaseExecution?.(summary.runId);
						}
						results[idx] = {
							itemKey: item.key,
							itemLabel: item.label ?? item.key,
							runId: summary.runId,
							status: summary.status,
							...(summary.error ? { error: summary.error } : {}),
							...(summary.suspension ? { suspension: summary.suspension } : {}),
						};
						if (summary.status === "error" && mode === "fail_fast") {
							stopLaunching = true;
						}
						if (
							summary.status === "suspended" &&
							summary.suspension?.reasonCode !== "waiting_batch" &&
							summary.suspension?.reasonCode !== "waiting_barrier" &&
							haltOnSuspend
						) {
							stopLaunching = true;
						}
					} finally {
						waveCoordinator.removeActiveItem(itemToken);
					}
				}),
			);
		}
	}

	const barrierResumed = await advancePipelineBarriers({
		runtime,
		pipeline: effectivePipeline,
		pipelineRunId,
		datasetRef: options.datasetRef,
		kind: options.kind,
		itemsTotal: items.length,
		projectConfig,
		effectiveBatchConfig,
		batchMode,
		baseMaxInFlight,
		pollIntervalMs,
		stageBarrier,
		skipBreakpoints: options.skipBreakpoints,
		batchTransportOverride: options.batchTransportOverride,
		modelOverride: options.modelOverride,
		policyOverride: options.policyOverride,
		evaluateEmbedder,
	});
	const summaryByItemKey = new Map<string, PipelineCampaignItemSummary>();
	for (const rec of recoveredResults) {
		summaryByItemKey.set(rec.itemKey, rec);
	}
	for (const entry of results) {
		if (entry) summaryByItemKey.set(entry.itemKey, entry);
	}
	for (const adv of barrierResumed) {
		summaryByItemKey.set(adv.itemKey, adv);
	}

	const { status, counts } = await computeAndPersistCampaignRollup(
		runtime,
		pipelineRunId,
	);

	return {
		pipelineRunId,
		pipelineId: effectivePipeline.id,
		pipelineHash,
		status,
		mode,
		onCheckFail,
		itemsTotal: items.length,
		counts,
		items: [...summaryByItemKey.values()],
	};
}
