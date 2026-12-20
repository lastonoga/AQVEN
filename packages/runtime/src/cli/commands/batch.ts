import { createPlatformDb } from "@aqven/db";
import {
	cancelBatchJobById,
	listBatchJobsOf,
	retryBatchJobById,
} from "../../api/batches";
import { loadAqvenConfig } from "../../config";
import { ensureControllerRunning } from "../../controller/ensure-controller";
import {
	discoverPipelines,
	resolvePipelinesDir,
	syncPipelineBatches,
} from "../../pipeline";
import { createProbeRuntime } from "../../runtime";
import {
	type ParsedArgs,
	resolveCliDbUrl,
	resolveCliWorkspaceRoot,
	resolveProbesDir,
} from "../env";

export async function batchCommand(parsed: ParsedArgs): Promise<number> {
	const sub = parsed.positionals[0] ?? "list";
	const targetArg = parsed.positionals[1];
	const jsonOut = parsed.flags.has("--json");
	const workspaceRoot = resolveCliWorkspaceRoot();
	const dbUrl = resolveCliDbUrl();
	const useController =
		!parsed.flags.has("--no-controller") &&
		!dbUrl.includes("mode=ro") &&
		!dbUrl.includes(":memory:");

	if (sub === "list") {
		const pipelineRunId = parsed.flags.get("--pipeline-run");
		const activeOnly = parsed.flags.has("--active");
		const probesDir = resolveProbesDir();
		const config = await loadAqvenConfig(probesDir);
		const client = await createPlatformDb(dbUrl);
		try {
			const batches = await listBatchJobsOf(client, {
				...(pipelineRunId && pipelineRunId !== "true" ? { pipelineRunId } : {}),
				activeOnly,
				batchConfig: config?.batch,
			});
			if (jsonOut) {
				console.log(JSON.stringify({ batches }, null, 2));
				return 0;
			}
			if (batches.length === 0) {
				console.log("No batch jobs recorded.");
				return 0;
			}
			for (const b of batches) {
				const costPart =
					b.actualCostUsd != null
						? ` cost=$${b.actualCostUsd.toFixed(4)}`
						: b.estimatedCostUsd != null
							? ` est=$${b.estimatedCostUsd.toFixed(4)}`
							: "";
				const pinPart = b.providerPin ? ` pin=${b.providerPin}` : "";
				const extPart = b.externalBatchId ? ` ext=${b.externalBatchId}` : "";
				const retryPart = b.canRetry ? " [RETRYABLE]" : "";
				console.log(
					`batch ${b.shortBatchJobId} run=${b.shortPipelineRunId} pipeline=${b.pipelineId} stage=${b.stageId}#w${b.waveIndex} status=${b.status}${retryPart} reqs=${b.completedRequests}/${b.totalRequests}${b.failedRequests > 0 ? ` (failed=${b.failedRequests})` : ""}${b.mediaItemsCount > 0 ? ` media=${b.mediaItemsCount}` : ""} model=${b.batchModelId}${pinPart}${extPart}${costPart}`,
				);
				if (b.error) {
					console.log(`  error: ${b.error}`);
				}
			}
			return 0;
		} finally {
			client.close();
		}
	}

	if (sub === "sync") {
		const probesDir = resolveProbesDir();
		const pipelineRunArg = parsed.flags.get("--pipeline-run");
		const batchJobArg = parsed.flags.get("--batch");
		const resumeWaitingPipelines = !parsed.flags.has("--no-resume");

		if (useController) {
			try {
				const ctl = await ensureControllerRunning({
					workspaceRoot,
					dbUrl,
					probesDir,
				});
				try {
					const res = await ctl.syncBatches({
						...(pipelineRunArg && pipelineRunArg !== "true"
							? { pipelineRunId: pipelineRunArg }
							: {}),
						...(batchJobArg && batchJobArg !== "true"
							? { batchJobId: batchJobArg }
							: {}),
						resumeWaitingPipelines,
					});
					if (jsonOut) {
						console.log(JSON.stringify(res, null, 2));
					} else {
						console.log(
							`batch sync: polled=${res.polledBatches} completed=${res.completedBatches} failed=${res.failedBatches} resumed_runs=${res.resumedPipelineRunIds.length}`,
						);
						for (const resumedId of res.resumedPipelineRunIds) {
							console.log(`  resumed pipeline_run ${resumedId}`);
						}
					}
					return 0;
				} finally {
					ctl.close();
				}
			} catch (err) {
				console.error(err instanceof Error ? err.message : String(err));
				return 1;
			}
		}

		const pipelinesDir = resolvePipelinesDir(probesDir);
		const discovered = await discoverPipelines(pipelinesDir, probesDir);
		const runtime = await createProbeRuntime({ dbUrl, probesDir });
		try {
			const res = await syncPipelineBatches(runtime, discovered.pipelines, {
				...(pipelineRunArg && pipelineRunArg !== "true"
					? { pipelineRunId: pipelineRunArg }
					: {}),
				...(batchJobArg && batchJobArg !== "true"
					? { batchJobId: batchJobArg }
					: {}),
				resumeWaitingPipelines,
				probesDir,
			});
			if (jsonOut) {
				console.log(JSON.stringify(res, null, 2));
			} else {
				console.log(
					`batch sync: polled=${res.polledCount} completed=${res.completedJobIds.length} failed=${res.failedJobIds.length} resumed_runs=${res.resumedPipelines.length}`,
				);
				for (const resumed of res.resumedPipelines) {
					console.log(
						`  resumed pipeline_run ${resumed.pipelineRunId} status=${res.resumedPipelines.length > 0 ? resumed.status : ""}`.trimEnd(),
					);
				}
			}
			return 0;
		} catch (err) {
			console.error(err instanceof Error ? err.message : String(err));
			return 1;
		} finally {
			await runtime.close();
		}
	}

	if (sub === "cancel") {
		const idArg =
			targetArg ??
			(() => {
				for (const flag of ["--json", "--no-controller"]) {
					const val = parsed.flags.get(flag);
					if (val && val !== "true") return val;
				}
				return undefined;
			})();
		if (!idArg) {
			console.error("batch cancel requires <batch-job-id>");
			return 1;
		}
		const probesDir = resolveProbesDir();
		if (useController) {
			try {
				const ctl = await ensureControllerRunning({
					workspaceRoot,
					dbUrl,
					probesDir,
				});
				try {
					const res = await ctl.cancelBatch(idArg);
					if (jsonOut) {
						console.log(JSON.stringify(res, null, 2));
					} else {
						console.log(`batch ${res.batchJobId} status=${res.status}`);
					}
					return 0;
				} finally {
					ctl.close();
				}
			} catch (err) {
				console.error(err instanceof Error ? err.message : String(err));
				return 1;
			}
		}

		const config = await loadAqvenConfig(probesDir);
		const client = await createPlatformDb(dbUrl);
		try {
			const res = await cancelBatchJobById({
				client,
				dbUrl,
				config,
				batchJobIdOrPrefix: idArg,
			});
			if (jsonOut) {
				console.log(JSON.stringify(res, null, 2));
			} else {
				console.log(`batch ${res.batchJobId} status=${res.status}`);
			}
			return 0;
		} catch (err) {
			console.error(err instanceof Error ? err.message : String(err));
			return 1;
		} finally {
			client.close();
		}
	}

	if (sub === "retry") {
		const idArg =
			targetArg ??
			(() => {
				for (const flag of [
					"--json",
					"--auto-provider",
					"--fallback-sync",
					"--no-controller",
				]) {
					const val = parsed.flags.get(flag);
					if (val && val !== "true") return val;
				}
				return undefined;
			})();
		if (!idArg) {
			console.error(
				"batch retry requires <batch-job-id> [--provider <slug>|--auto-provider|--fallback-sync] [--json]",
			);
			return 1;
		}
		const probesDir = resolveProbesDir();
		const providerArg = parsed.flags.get("--provider");
		const autoProvider = parsed.flags.has("--auto-provider");
		const fallbackToSync = parsed.flags.has("--fallback-sync");
		const providerPin = autoProvider
			? null
			: providerArg && providerArg !== "true"
				? providerArg
				: undefined;

		if (useController) {
			try {
				const ctl = await ensureControllerRunning({
					workspaceRoot,
					dbUrl,
					probesDir,
				});
				try {
					const res = await ctl.retryBatch(idArg, {
						...(providerPin !== undefined ? { providerPin } : {}),
						fallbackToSync,
						resumeWaitingPipelines: true,
					});
					if (jsonOut) {
						console.log(JSON.stringify(res, null, 2));
					} else if (res.mode === "fallback_sync") {
						console.log(
							`batch ${res.originalBatchJobId} switched to real-time sync queue (resumed_runs=${res.resumedPipelineRunIds.length})`,
						);
					} else {
						console.log(
							`batch ${res.originalBatchJobId} resubmitted -> ${res.newBatchJob?.batchJobId ?? "new"} status=${res.newBatchJob?.status ?? "submitted"} provider=${res.newBatchJob?.providerPin ?? "(auto)"} ext=${res.newBatchJob?.externalBatchId ?? "—"}`,
						);
					}
					return 0;
				} finally {
					ctl.close();
				}
			} catch (err) {
				console.error(err instanceof Error ? err.message : String(err));
				return 1;
			}
		}

		const pipelinesDir = resolvePipelinesDir(probesDir);
		const [config, discovered] = await Promise.all([
			loadAqvenConfig(probesDir),
			discoverPipelines(pipelinesDir, probesDir),
		]);
		const client = await createPlatformDb(dbUrl);
		try {
			const res = await retryBatchJobById({
				client,
				dbUrl,
				probeDir: probesDir,
				config,
				pipelines: discovered.pipelines,
				batchJobIdOrPrefix: idArg,
				body: {
					...(providerPin !== undefined ? { providerPin } : {}),
					fallbackToSync,
					resumeWaitingPipelines: true,
				},
			});
			if (jsonOut) {
				console.log(JSON.stringify(res, null, 2));
			} else if (res.mode === "fallback_sync") {
				console.log(
					`batch ${res.originalBatchJobId} switched to real-time sync queue (resumed_runs=${res.resumedPipelineRunIds.length})`,
				);
			} else {
				console.log(
					`batch ${res.originalBatchJobId} resubmitted -> ${res.newBatchJob?.batchJobId ?? "new"} status=${res.newBatchJob?.status ?? "submitted"} provider=${res.newBatchJob?.providerPin ?? "(auto)"} ext=${res.newBatchJob?.externalBatchId ?? "—"}`,
				);
			}
			return 0;
		} catch (err) {
			console.error(err instanceof Error ? err.message : String(err));
			return 1;
		} finally {
			client.close();
		}
	}

	console.error(
		`Unknown batch subcommand "${String(sub)}". Expected: list | sync | retry | cancel`,
	);
	return 1;
}
