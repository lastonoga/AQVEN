import type { ConcurrencyPolicy, RetryPolicyName } from "@aqven/core";
import type { PipelineExecutionMode, StageCheckPolicy } from "@aqven/db";
import { createPlatformDb, createPlatformReadDb } from "@aqven/db";
import { selfTestPipelineBatch } from "../../batch-selftest";
import { validatePipelineBatchReadiness } from "../../batch-validate";
import { loadAqvenConfig } from "../../config";
import { ensureControllerRunning } from "../../controller/ensure-controller";
import { withHotImportScope } from "../../hot-import";
import {
	discoverPipelines,
	exportPipelineRunToDirectory,
	resolvePipelinesDir,
	resumePipelineHitl,
	retryPipelineRun,
	runPipeline,
	selfTestPipeline,
	validatePipelineDefinition,
} from "../../pipeline";
import { computeCampaignRollupSnapshot } from "../../repositories/campaign-rollup";

type PipelineRetrySummary = Awaited<ReturnType<typeof retryPipelineRun>>;
import { SmokeGateError, createProbeRuntime } from "../../runtime";
import {
	type ParsedArgs,
	installSignalHandlers,
	resolveCliDbUrl,
	resolveCliWorkspaceRoot,
	resolveProbesDir,
	shouldDelegateToController,
} from "../env";

export async function pipelinesListCommand(): Promise<number> {
	const probesDir = resolveProbesDir();
	const pipelinesDir = resolvePipelinesDir(probesDir);
	const { result: discovered } = await withHotImportScope((importer) =>
		discoverPipelines(pipelinesDir, probesDir, { importer }),
	);
	for (const [id, loaded] of discovered.pipelines) {
		const def = loaded.definition;
		console.log(
			`${id}  (${loaded.dir})  stages=${def.graph.nodes.length}  mode=${def.execution?.mode ?? "settle"}  onCheckFail=${def.execution?.onCheckFail ?? "block"}`,
		);
	}
	for (const err of discovered.errors) {
		console.log(`ERROR  ${err.dir}: ${err.error}`);
	}
	return discovered.errors.length > 0 ? 1 : 0;
}

export async function pipelineCommand(parsed: ParsedArgs): Promise<number> {
	const sub = parsed.positionals[0];
	const targetArg = parsed.positionals[1];
	const probesDir = resolveProbesDir();
	const pipelinesDir = resolvePipelinesDir(probesDir);
	const dbUrl = resolveCliDbUrl();
	const { result: discovered } = await withHotImportScope((importer) =>
		discoverPipelines(pipelinesDir, probesDir, { importer }),
	);

	if (sub === "validate") {
		const checkBatch = parsed.flags.has("--batch");
		const jsonOut = parsed.flags.has("--json");
		const effectiveId =
			targetArg ??
			(() => {
				const bVal = parsed.flags.get("--batch");
				if (bVal && bVal !== "true") return bVal;
				const jVal = parsed.flags.get("--json");
				if (jVal && jVal !== "true") return jVal;
				return undefined;
			})();
		if (!effectiveId) {
			console.error(
				"pipeline validate requires <pipeline-id> [--batch] [--json]",
			);
			return 1;
		}
		const loaded = discovered.pipelines.get(effectiveId);
		if (!loaded) {
			console.error(
				`Unknown pipeline "${effectiveId}". Known: ${[...discovered.pipelines.keys()].join(", ") || "(none)"}`,
			);
			return 1;
		}
		const res = validatePipelineDefinition(loaded.definition);
		const config = checkBatch
			? (
					await withHotImportScope((importer) =>
						loadAqvenConfig(probesDir, { importer }),
					)
				).result
			: undefined;
		const batchReport = checkBatch
			? validatePipelineBatchReadiness(loaded.definition, config)
			: undefined;

		if (jsonOut) {
			console.log(
				JSON.stringify(
					{
						...res,
						...(batchReport ? { batchReadiness: batchReport } : {}),
					},
					null,
					2,
				),
			);
			return res.valid && (!batchReport || batchReport.ready) ? 0 : 1;
		}

		for (const d of res.diagnostics) {
			console.log(
				`${d.severity === "error" ? "FAIL" : "WARN"} [${d.code}]${d.stageId ? ` (${d.stageId})` : ""}: ${d.message}`,
			);
		}
		if (batchReport) {
			console.log(
				`batch readiness: ${batchReport.ready ? "ready" : "NOT READY"} (configured=${batchReport.batchConfigured}, defaultTransport=${batchReport.defaultTransportId ?? "none"})`,
			);
			for (const st of batchReport.stages) {
				const mediaNote =
					st.mediaFields.length > 0
						? ` media=[${st.mediaFields.map((m) => `${m.path}:${m.mediaType}(${m.source}${m.requiresMediaStager ? "+stager" : ""})`).join(", ")}]`
						: "";
				console.log(
					`  stage ${st.stageId}: mode=${st.mode}${st.transportId ? ` transport=${st.transportId}` : ""}${st.models.length > 0 ? ` models=${[...new Set(st.models)].join(",")}` : ""}${mediaNote}`,
				);
				for (const issue of st.issues) {
					console.log(
						`    ${issue.severity === "error" ? "FAIL" : "WARN"} [${issue.code}]: ${issue.message}`,
					);
				}
			}
			for (const issue of batchReport.issues.filter((i) => !i.stageId)) {
				console.log(
					`  ${issue.severity === "error" ? "FAIL" : "WARN"} [${issue.code}]: ${issue.message}`,
				);
			}
		}
		if (res.valid && (!batchReport || batchReport.ready)) {
			console.log(`${effectiveId}: valid (${res.stageCount} stages)`);
			return 0;
		}
		return 1;
	}

	if (sub === "test") {
		const dataset = parsed.flags.get("--dataset");
		const useBatch = parsed.flags.has("--batch");
		const simulateDisconnect = parsed.flags.has("--simulate-disconnect");
		const effectiveId =
			targetArg ??
			(() => {
				const bVal = parsed.flags.get("--batch");
				if (bVal && bVal !== "true") return bVal;
				return undefined;
			})();
		if (!effectiveId || !dataset) {
			console.error(
				"pipeline test requires <pipeline-id> and --dataset <path> [--batch] [--simulate-disconnect]",
			);
			return 1;
		}
		const loaded = discovered.pipelines.get(effectiveId);
		if (!loaded) {
			console.error(`Unknown pipeline "${effectiveId}".`);
			return 1;
		}
		const limitRaw = parsed.flags.get("--limit");
		if (useBatch || simulateDisconnect) {
			const config = await loadAqvenConfig(probesDir);
			const report = await selfTestPipelineBatch(loaded.definition, {
				datasetRef: dataset,
				limit: limitRaw !== undefined ? Number(limitRaw) : 1,
				config,
				autoAction: parsed.flags.get("--auto-action"),
				simulateDisconnect,
			});
			if (report.passed) {
				console.log(
					`${effectiveId}: batch selftest passed (pipeline_run ${report.pipelineRunId.slice(0, 8)}, status=${report.status}, stages=${report.stageCount}, batch_jobs=${report.batchJobsCount}, batch_requests=${report.batchRequestsCount}, disconnectSimulated=${report.disconnectSimulated})`,
				);
				return 0;
			}
			for (const issue of report.issues) {
				console.error(`FAIL: ${issue}`);
			}
			return 1;
		}
		const report = await selfTestPipeline(loaded.definition, {
			datasetRef: dataset,
			limit: limitRaw !== undefined ? Number(limitRaw) : 1,
			autoAction: parsed.flags.get("--auto-action"),
		});
		if (report.passed) {
			console.log(
				`${effectiveId}: selftest passed (pipeline_run ${report.pipelineRunId.slice(0, 8)}, status=${report.status}, stages=${report.stageCount})`,
			);
			return 0;
		}
		for (const issue of report.issues) {
			console.error(`FAIL: ${issue}`);
		}
		return 1;
	}

	if (sub === "run") {
		const dataset = parsed.flags.get("--dataset");
		if (!targetArg || !dataset) {
			console.error("pipeline run requires <pipeline-id> and --dataset <path>");
			return 1;
		}
		const loaded = discovered.pipelines.get(targetArg);
		if (!loaded) {
			console.error(`Unknown pipeline "${targetArg}".`);
			return 1;
		}
		const smoke = parsed.flags.get("--smoke");
		const kind = smoke !== undefined ? "smoke" : "full";
		const limit =
			smoke !== undefined && smoke !== "true" ? Number(smoke) : undefined;
		const onlyRaw = parsed.flags.get("--only");
		const only = onlyRaw
			? onlyRaw
					.split(",")
					.map((s) => s.trim())
					.filter(Boolean)
			: undefined;
		const batchMode = parsed.flags.has("--batch-detach")
			? ("detach" as const)
			: parsed.flags.has("--batch")
				? true
				: undefined;
		const policyOverride =
			parsed.flags.has("--concurrency") || parsed.flags.has("--retry")
				? {
						...(parsed.flags.get("--concurrency")
							? { concurrency: parsed.flags.get("--concurrency") }
							: {}),
						...(parsed.flags.get("--retry")
							? { retry: parsed.flags.get("--retry") }
							: {}),
					}
				: undefined;

		if (shouldDelegateToController(parsed)) {
			const ctl = await ensureControllerRunning({
				workspaceRoot: resolveCliWorkspaceRoot(),
				dbUrl,
				probesDir,
			});
			let submittedJobId: string | undefined;
			const removeSignals = installSignalHandlers(async () => {
				if (submittedJobId) {
					await ctl
						.setDesiredState(submittedJobId, "cancelled")
						.catch(() => {});
				}
				ctl.close();
				process.exit(130);
			});
			try {
				const submitted = await ctl.submitJob({
					kind: "pipeline_run",
					pipelineId: targetArg,
					datasetRef: dataset,
					runKind: kind,
					...(limit !== undefined ? { limit } : {}),
					...(only ? { only } : {}),
					...(batchMode === "detach"
						? { batchMode: "detach" }
						: batchMode === true
							? { batchMode: "attached" }
							: {}),
					...(parsed.flags.get("--mode")
						? { mode: parsed.flags.get("--mode") as PipelineExecutionMode }
						: {}),
					...(parsed.flags.get("--on-check-fail")
						? {
								onCheckFail: parsed.flags.get(
									"--on-check-fail",
								) as StageCheckPolicy,
							}
						: {}),
					...(parsed.flags.has("--skip-breakpoints")
						? { skipBreakpoints: true }
						: {}),
					...(parsed.flags.has("--force") ? { force: true } : {}),
					...(parsed.flags.get("--model")
						? { modelOverride: parsed.flags.get("--model") }
						: {}),
					...(policyOverride ? { policyOverride } : {}),
					...(parsed.flags.get("--from-run")
						? { fromPipelineRunId: parsed.flags.get("--from-run") }
						: {}),
					...(parsed.flags.get("--stage")
						? { filterStageId: parsed.flags.get("--stage") }
						: {}),
					...(parsed.flags.get("--reason")
						? { filterReasonCode: parsed.flags.get("--reason") }
						: {}),
					...(parsed.flags.get("--status")
						? { filterStatus: parsed.flags.get("--status") as never }
						: {}),
					probesDir,
					pipelinesDir,
				});
				submittedJobId = submitted.jobId;
				const settled = await ctl.waitForJob(submitted.jobId);
				if (!settled.pipelineRunId) {
					const errText =
						settled.error ?? "pipeline run failed before campaign binding";
					console.error(errText);
					return errText.includes("Smoke gate") || errText.includes("smoke run")
						? 2
						: 1;
				}
				const readDb = await createPlatformReadDb(dbUrl);
				try {
					const prRow = (
						await readDb.execute({
							sql: "SELECT pipeline_id, pipeline_hash, status, items_total FROM pipeline_runs WHERE pipeline_run_id = ? LIMIT 1",
							args: [settled.pipelineRunId],
						})
					).rows[0];
					const snap = await computeCampaignRollupSnapshot(
						readDb,
						settled.pipelineRunId,
					);
					const pipeId = String(prRow?.pipeline_id ?? targetArg);
					const pipeHash = String(prRow?.pipeline_hash ?? "");
					const st = String(snap?.rollup.status ?? prRow?.status ?? "error");
					const itemsTotal = Number(
						snap?.totalItems ?? prRow?.items_total ?? 0,
					);
					const c = snap?.rollup.counts ?? {
						done: 0,
						waitingBatch: 0,
						suspended: 0,
						error: 0,
					};
					console.log(
						`pipeline_run ${settled.pipelineRunId} pipeline=${pipeId} hash=${pipeHash.slice(0, 12)} status=${st} items=${itemsTotal} (done=${c.done}, waiting_batch=${c.waitingBatch ?? 0}, suspended=${c.suspended}, error=${c.error})`,
					);
					return st === "done" || st === "suspended" || st === "waiting_batch"
						? 0
						: 1;
				} finally {
					readDb.close();
				}
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				console.error(msg);
				return msg.includes("Smoke gate") || msg.includes("smoke run") ? 2 : 1;
			} finally {
				removeSignals();
				ctl.close();
			}
		}

		const runtime = await createProbeRuntime({ dbUrl, probesDir });
		try {
			const summary = await runPipeline(
				runtime,
				loaded.definition,
				{
					datasetRef: dataset,
					kind,
					limit,
					only,
					force: parsed.flags.has("--force"),
					...(parsed.flags.has("--skip-breakpoints")
						? { skipBreakpoints: true }
						: {}),
					...(batchMode !== undefined ? { batch: batchMode } : {}),
					mode: parsed.flags.get("--mode") as PipelineExecutionMode | undefined,
					onCheckFail: parsed.flags.get("--on-check-fail") as
						| StageCheckPolicy
						| undefined,
					modelOverride: parsed.flags.get("--model"),
					fromPipelineRunId: parsed.flags.get("--from-run"),
					filterStageId: parsed.flags.get("--stage"),
					filterReasonCode: parsed.flags.get("--reason"),
					filterStatus: parsed.flags.get("--status") as never,
				},
				probesDir,
			);
			console.log(
				`pipeline_run ${summary.pipelineRunId} pipeline=${summary.pipelineId} hash=${summary.pipelineHash.slice(0, 12)} status=${summary.status} items=${summary.itemsTotal} (done=${summary.counts.done}, waiting_batch=${summary.counts.waitingBatch ?? 0}, suspended=${summary.counts.suspended}, error=${summary.counts.error})`,
			);
			return summary.status === "done" ||
				summary.status === "suspended" ||
				summary.status === "waiting_batch"
				? 0
				: 1;
		} catch (err) {
			if (err instanceof SmokeGateError) {
				console.error(err.message);
				return 2;
			}
			console.error(err instanceof Error ? err.message : String(err));
			return 1;
		} finally {
			await runtime.close();
		}
	}

	if (sub === "resume") {
		if (!targetArg) {
			console.error(
				"pipeline resume requires <pipeline-run-id> --action <name>",
			);
			return 1;
		}
		const rawAction = parsed.flags.get("--action");
		const resumeDataRaw = parsed.flags.get("--resume-data");
		const action =
			rawAction ?? (resumeDataRaw === undefined ? "continue" : undefined);
		const client = await createPlatformDb(dbUrl);
		let fullPipelineRunId: string;
		let pipelineId: string;
		try {
			const rows = (
				await client.execute({
					sql: `SELECT pipeline_run_id, pipeline_id FROM pipeline_runs
					      WHERE pipeline_run_id = ? OR substr(pipeline_run_id, 1, ?) = ?
					      ORDER BY started_at DESC LIMIT 2`,
					args: [targetArg, targetArg.length, targetArg],
				})
			).rows;
			if (rows.length !== 1) {
				console.error(`Pipeline run "${targetArg}" not found (or ambiguous).`);
				return 1;
			}
			fullPipelineRunId = String(rows[0]?.pipeline_run_id);
			pipelineId = String(rows[0]?.pipeline_id);
		} finally {
			client.close();
		}
		const loaded = discovered.pipelines.get(pipelineId);
		if (!loaded) {
			console.error(`Pipeline "${pipelineId}" not found on disk.`);
			return 1;
		}
		const itemsRaw = parsed.flags.get("--items");
		const itemKeys = itemsRaw
			? itemsRaw
					.split(",")
					.map((s) => s.trim())
					.filter(Boolean)
			: undefined;
		const parsedResumeData =
			resumeDataRaw !== undefined ? JSON.parse(resumeDataRaw) : undefined;

		if (shouldDelegateToController(parsed)) {
			const ctl = await ensureControllerRunning({
				workspaceRoot: resolveCliWorkspaceRoot(),
				dbUrl,
				probesDir,
			});
			let submittedJobId: string | undefined;
			const removeSignals = installSignalHandlers(async () => {
				if (submittedJobId) {
					await ctl
						.setDesiredState(submittedJobId, "cancelled")
						.catch(() => {});
				}
				ctl.close();
				process.exit(130);
			});
			try {
				const resumed = await ctl.resumeHitl(
					"pipeline_run",
					fullPipelineRunId,
					{
						...(action ? { action } : {}),
						...(parsedResumeData !== undefined
							? { resumeData: parsedResumeData }
							: {}),
						...(parsed.flags.get("--stage")
							? { stageId: parsed.flags.get("--stage") }
							: {}),
						...(parsed.flags.get("--reason")
							? { reasonCode: parsed.flags.get("--reason") }
							: {}),
						...(itemKeys ? { itemKeys } : {}),
						probesDir,
						pipelinesDir,
					},
				);
				const readDb = await createPlatformReadDb(dbUrl);
				try {
					const snap = await computeCampaignRollupSnapshot(
						readDb,
						fullPipelineRunId,
					);
					const st = String(snap?.rollup.status ?? resumed.status);
					const c = snap?.rollup.counts ?? {
						done: 0,
						suspended: 0,
						error: 0,
					};
					console.log(
						`pipeline_run ${fullPipelineRunId} matched=${resumed.matchedCount} status=${st} (done=${c.done}, suspended=${c.suspended}, error=${c.error})`,
					);
					return st === "done" || st === "suspended" || st === "waiting_batch"
						? 0
						: 1;
				} finally {
					readDb.close();
				}
			} finally {
				removeSignals();
				ctl.close();
			}
		}

		const runtime = await createProbeRuntime({ dbUrl, probesDir });
		try {
			const summary = await resumePipelineHitl(
				runtime,
				loaded.definition,
				{
					pipelineRunId: fullPipelineRunId,
					action,
					resumeData: parsedResumeData,
					stageId: parsed.flags.get("--stage"),
					reasonCode: parsed.flags.get("--reason"),
					itemKeys,
				},
				probesDir,
			);
			console.log(
				`pipeline_run ${summary.pipelineRunId} matched=${summary.matchedCount} status=${summary.status} (done=${summary.counts.done}, suspended=${summary.counts.suspended}, error=${summary.counts.error})`,
			);
			return summary.status === "done" ||
				summary.status === "suspended" ||
				summary.status === "waiting_batch"
				? 0
				: 1;
		} finally {
			await runtime.close();
		}
	}

	if (sub === "retry") {
		const forceDangerVal = parsed.flags.get("--force-danger");
		const forceDanger = forceDangerVal !== undefined;
		const jsonVal = parsed.flags.get("--json");
		const jsonOut = jsonVal !== undefined;
		const retryRunArg =
			targetArg ??
			(forceDangerVal && forceDangerVal !== "true"
				? forceDangerVal
				: jsonVal && jsonVal !== "true"
					? jsonVal
					: undefined);
		if (!retryRunArg) {
			console.error(
				"pipeline retry requires <pipeline-run-id> [--stage <stage-id>] [--items <k1,k2>] [--model <id>] [--force-danger] [--json]",
			);
			return 1;
		}
		const client = await createPlatformDb(dbUrl);
		let fullPipelineRunId: string;
		let pipelineId: string;
		try {
			const rows = (
				await client.execute({
					sql: `SELECT pipeline_run_id, pipeline_id FROM pipeline_runs
					      WHERE pipeline_run_id = ? OR substr(pipeline_run_id, 1, ?) = ?
					      ORDER BY started_at DESC LIMIT 2`,
					args: [retryRunArg, retryRunArg.length, retryRunArg],
				})
			).rows;
			if (rows.length !== 1) {
				console.error(
					`Pipeline run "${retryRunArg}" not found (or ambiguous).`,
				);
				return 1;
			}
			fullPipelineRunId = String(rows[0]?.pipeline_run_id);
			pipelineId = String(rows[0]?.pipeline_id);
		} finally {
			client.close();
		}
		const loaded = discovered.pipelines.get(pipelineId);
		if (!loaded) {
			console.error(`Pipeline "${pipelineId}" not found on disk.`);
			return 1;
		}
		if (forceDanger) {
			console.error(
				`[FORCE-DANGER] Retrying pipeline_run ${fullPipelineRunId} across potential code/hash changes — ensure upstream checkpoint schemas remain compatible.`,
			);
		}
		const itemsRaw = parsed.flags.get("--items");
		const itemKeys = itemsRaw
			? itemsRaw
					.split(",")
					.map((s) => s.trim())
					.filter(Boolean)
			: undefined;
		const retryPolicyOverride =
			parsed.flags.has("--concurrency") || parsed.flags.has("--retry")
				? {
						...(parsed.flags.get("--concurrency")
							? { concurrency: parsed.flags.get("--concurrency") }
							: {}),
						...(parsed.flags.get("--retry")
							? { retry: parsed.flags.get("--retry") }
							: {}),
					}
				: undefined;

		if (shouldDelegateToController(parsed)) {
			const ctl = await ensureControllerRunning({
				workspaceRoot: resolveCliWorkspaceRoot(),
				dbUrl,
				probesDir,
			});
			let submittedJobId: string | undefined;
			const removeSignals = installSignalHandlers(async () => {
				if (submittedJobId) {
					await ctl
						.setDesiredState(submittedJobId, "cancelled")
						.catch(() => {});
				}
				ctl.close();
				process.exit(130);
			});
			try {
				const retried = await ctl.retryPipeline(fullPipelineRunId, {
					...(parsed.flags.get("--stage")
						? { stageId: parsed.flags.get("--stage") }
						: {}),
					...(itemKeys ? { itemKeys } : {}),
					...(forceDanger ? { forceDanger: true } : {}),
					...(parsed.flags.get("--model")
						? { modelOverride: parsed.flags.get("--model") }
						: {}),
					probesDir,
					pipelinesDir,
				});
				const readDb = await createPlatformReadDb(dbUrl);
				try {
					const snap = await computeCampaignRollupSnapshot(
						readDb,
						fullPipelineRunId,
					);
					const retriedItems: PipelineRetrySummary["retriedItems"] = [];
					if (retried.retriedRunIds.length > 0) {
						const ph = retried.retriedRunIds.map(() => "?").join(",");
						const rRows = (
							await readDb.execute({
								sql: `SELECT run_id, item_key, item_label, status, error FROM runs WHERE run_id IN (${ph})`,
								args: retried.retriedRunIds,
							})
						).rows;
						const byId = new Map(rRows.map((r) => [String(r.run_id), r]));
						for (const rid of retried.retriedRunIds) {
							const r = byId.get(rid);
							if (!r) continue;
							retriedItems.push({
								itemKey: String(r.item_key ?? rid),
								itemLabel: String(r.item_label ?? r.item_key ?? rid),
								runId: rid,
								status: String(r.status) as never,
								...(r.error ? { error: String(r.error) } : {}),
							});
						}
					}
					const st = (snap?.rollup.status ??
						retried.status) as PipelineRetrySummary["status"];
					const counts = snap?.rollup.counts ?? {
						done: 0,
						suspended: 0,
						error: 0,
						aborted: 0,
						running: 0,
					};
					const costUsd = snap?.rollup.costUsd ?? 0;
					const summary: PipelineRetrySummary = {
						pipelineRunId: fullPipelineRunId,
						pipelineId,
						matchedCount: retried.matchedCount,
						status: st,
						costUsd,
						counts,
						retriedItems,
					};
					if (jsonOut) {
						console.log(JSON.stringify(summary, null, 2));
					} else {
						console.log(
							`pipeline_run ${summary.pipelineRunId} pipeline=${summary.pipelineId} retried=${summary.matchedCount} status=${summary.status} cost=$${summary.costUsd.toFixed(4)} (done=${summary.counts.done}, suspended=${summary.counts.suspended}, error=${summary.counts.error}, aborted=${summary.counts.aborted})`,
						);
						for (const item of summary.retriedItems) {
							console.log(
								`  item ${item.itemKey} (${item.runId.slice(0, 8)}): ${item.status}${item.error ? ` — ${item.error}` : ""}`,
							);
						}
					}
					return st === "done" || st === "suspended" || st === "waiting_batch"
						? 0
						: 1;
				} finally {
					readDb.close();
				}
			} catch (err) {
				console.error(err instanceof Error ? err.message : String(err));
				return 1;
			} finally {
				removeSignals();
				ctl.close();
			}
		}

		const runtime = await createProbeRuntime({ dbUrl, probesDir });
		const removeSignals = installSignalHandlers(async () => {
			await runtime.abortCurrentRun();
			await runtime.close();
			process.exit(130);
		});
		try {
			const summary = await retryPipelineRun(
				runtime,
				loaded.definition,
				{
					pipelineRunId: fullPipelineRunId,
					stageId: parsed.flags.get("--stage"),
					itemKeys,
					forceDanger,
					modelOverride: parsed.flags.get("--model"),
					policyOverride: {
						concurrency: parsed.flags.get("--concurrency") as
							| ConcurrencyPolicy
							| undefined,
						retry: parsed.flags.get("--retry") as RetryPolicyName | undefined,
					},
				},
				probesDir,
			);
			if (jsonOut) {
				console.log(JSON.stringify(summary, null, 2));
			} else {
				console.log(
					`pipeline_run ${summary.pipelineRunId} pipeline=${summary.pipelineId} retried=${summary.matchedCount} status=${summary.status} cost=$${summary.costUsd.toFixed(4)} (done=${summary.counts.done}, suspended=${summary.counts.suspended}, error=${summary.counts.error}, aborted=${summary.counts.aborted})`,
				);
				for (const item of summary.retriedItems) {
					console.log(
						`  item ${item.itemKey} (${item.runId.slice(0, 8)}): ${item.status}${item.error ? ` — ${item.error}` : ""}`,
					);
				}
			}
			return summary.status === "done" ||
				summary.status === "suspended" ||
				summary.status === "waiting_batch"
				? 0
				: 1;
		} catch (err) {
			console.error(err instanceof Error ? err.message : String(err));
			return 1;
		} finally {
			removeSignals();
			await runtime.close();
		}
	}

	if (sub === "export") {
		const outDir = parsed.flags.get("--out");
		const includeMedia = parsed.flags.has("--include-media");
		const compact = parsed.flags.has("--compact");
		const overwrite = parsed.flags.has("--overwrite");
		const jsonOut = parsed.flags.has("--json");
		const exportRunArg =
			targetArg ??
			(() => {
				for (const flagName of [
					"--include-media",
					"--compact",
					"--overwrite",
					"--json",
				]) {
					const val = parsed.flags.get(flagName);
					if (val && val !== "true") return val;
				}
				return undefined;
			})();
		if (!exportRunArg || !outDir || outDir === "true") {
			console.error(
				"pipeline export requires <pipeline-run-id> --out <dir> [--include-media] [--items <k1,k2>] [--compact] [--overwrite] [--json]",
			);
			return 1;
		}
		const itemsRaw = parsed.flags.get("--items");
		const itemKeys = itemsRaw
			? itemsRaw
					.split(",")
					.map((s) => s.trim())
					.filter(Boolean)
			: undefined;
		const client = await createPlatformReadDb(dbUrl);
		try {
			const headerRes = await client.execute({
				sql: `SELECT pipeline_id FROM pipeline_runs
				      WHERE pipeline_run_id = ? OR substr(pipeline_run_id, 1, ?) = ?
				      ORDER BY started_at DESC LIMIT 2`,
				args: [exportRunArg, exportRunArg.length, exportRunArg],
			});
			const matchedPipelineId =
				headerRes.rows.length === 1
					? String(headerRes.rows[0]?.pipeline_id ?? "")
					: "";
			const loaded = matchedPipelineId
				? discovered.pipelines.get(matchedPipelineId)
				: undefined;
			const summary = await exportPipelineRunToDirectory({
				client,
				pipelineRunId: exportRunArg,
				outputDir: outDir,
				pipeline: loaded?.definition,
				includeMedia,
				itemKeys,
				compact,
				overwrite,
				cwd: resolveCliWorkspaceRoot(),
				dbUrl,
				probesDir,
			});
			if (jsonOut) {
				console.log(JSON.stringify(summary, null, 2));
			} else {
				const mediaPart = summary.includeMedia
					? `, media_files=${summary.counts.mediaFilesCopied} (${summary.counts.totalMediaBytes} bytes)`
					: "";
				console.log(
					`exported pipeline_run ${summary.pipelineRunId} (${summary.pipelineId}) -> ${summary.outputDir} (exported=${summary.counts.exportedItems}/${summary.counts.totalItems}, skipped=${summary.counts.skippedItems}, json_bytes=${summary.counts.totalJsonBytes}${mediaPart})`,
				);
				console.log(`manifest: ${summary.manifestPath}`);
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
		`Unknown pipeline subcommand "${String(sub)}". Expected: validate | test | run | resume | retry | export`,
	);
	return 1;
}
