/**
 * Level-Triggered Watchdog Incident Repository (`controller_incidents`).
 *
 * Evaluates workspace health invariants across `orchestrator_jobs`, `pipeline_runs`,
 * `runs`, `pipeline_stage_results`, `batch_jobs`, `batch_job_items`, and optional
 * live `LlmBroker` route stats.
 *
 * Follows Kubernetes Status Conditions hygiene: `last_transition_at` only updates
 * when `status` (`active <-> resolved`) or `severity` actually transitions,
 * avoiding DB write thrashing on periodic watchdog ticks while remaining safe
 * for read-only passive evaluation (`persist: false`) when the daemon is stopped.
 */
import type {
	ControllerAlertCode,
	ControllerAlertSeverity,
	ControllerHealthState,
} from "@aqven/db";
import type {
	ControllerAlertAction,
	ControllerAlertItem,
	LlmRouteLiveStats,
} from "@aqven/shared";
import type { Client } from "@libsql/client";
import {
	OPEN_BATCH_JOB_STATUSES,
	POLLABLE_REMOTE_BATCH_STATUSES,
	hasBatchTables,
	listUnrecoveredFailedBatchJobs,
} from "./batch-repository";
import type { SqlExecutor } from "./id-resolver";
import { hasPipelineTables } from "./pipeline-repository";
import { type RunLeaseRow, isRunExecutionLeaseAlive } from "./run-leases";

export const SUBMITTING_STALE_THRESHOLD_MS = 180_000;
export const COLLECTING_STARVED_THRESHOLD_MS = 90_000;
export const BATCH_POLL_STALE_THRESHOLD_MS = 300_000;
export const WORKER_PROGRESS_WARN_MS = 20 * 60_000;
export const WORKER_PROGRESS_CRITICAL_MS = 35 * 60_000;
export const JOB_SPAWN_STALLED_MS = 45_000;

export interface EvaluateIncidentsOptions {
	nowMs?: number;
	controllerRunning?: boolean;
	maxConcurrentBatches?: number;
	llmRoutes?: readonly LlmRouteLiveStats[];
	/** When true (writable controller watchdog), upserts/resolves rows in `controller_incidents`. */
	persist?: boolean;
}

export interface WatchdogEvaluationResult {
	healthState: ControllerHealthState;
	ok: boolean;
	alerts: ControllerAlertItem[];
	newlyActivated: ControllerAlertItem[];
	newlyResolvedKeys: string[];
}

async function hasTable(client: SqlExecutor, name: string): Promise<boolean> {
	const res = await client.execute({
		sql: "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
		args: [name],
	});
	return res.rows.length > 0;
}

function deriveHealthState(
	alerts: readonly ControllerAlertItem[],
	controllerRunning: boolean,
): ControllerHealthState {
	if (alerts.some((a) => a.severity === "critical")) return "critical";
	if (!controllerRunning) return "stopped";
	if (alerts.some((a) => a.severity === "warning")) return "degraded";
	return "healthy";
}

function primaryActionForPipelineBatchRecovery(
	pipelineRunId: string,
	label = "Recover failed & stuck batches",
	mode: "retry_batch" | "fallback_sync" = "retry_batch",
): ControllerAlertAction {
	return {
		kind:
			mode === "fallback_sync"
				? "fallback_batches_to_sync"
				: "recover_stuck_batches",
		label,
		endpoint: `/api/pipeline-runs/${encodeURIComponent(pipelineRunId)}/batches/recover`,
		method: "POST",
		body: { mode, includeStuckSubmitting: true },
	};
}

/**
 * Evaluates all level-triggered operational invariants from SQLite + optional
 * live broker stats. When `options.persist === true`, idempotently syncs active
 * and newly-resolved rows into `controller_incidents` without thrashing
 * `last_transition_at`.
 */
export async function evaluateControllerWatchdog(
	client: Client | SqlExecutor,
	options: EvaluateIncidentsOptions = {},
): Promise<WatchdogEvaluationResult> {
	const nowMs = options.nowMs ?? Date.now();
	const nowIso = new Date(nowMs).toISOString();
	const controllerRunning = options.controllerRunning ?? true;
	const maxConcurrentBatches = Math.max(1, options.maxConcurrentBatches ?? 4);

	const detected = new Map<string, ControllerAlertItem>();
	const addAlert = (
		item: Omit<ControllerAlertItem, "occurrences" | "detectedAt" | "updatedAt">,
	) => {
		detected.set(item.incidentKey, {
			...item,
			status: "active",
			occurrences: 1,
			detectedAt: nowIso,
			lastTransitionAt: nowIso,
			updatedAt: nowIso,
			resolvedAt: null,
		});
	};

	const [hasOrchJobs, hasBatches, hasPipelines, hasRuns] = await Promise.all([
		hasTable(client, "orchestrator_jobs"),
		hasBatchTables(client),
		hasPipelineTables(client),
		hasTable(client, "runs"),
	]);

	// 1. Batch invariants (`submitting` stuck, `collecting` starved, `expires_at` past, `last_polled_at` stale)
	let activePollableBatches = 0;
	const stuckSubmittingByPipe = new Map<string, string[]>();
	let hasSupersededCol = false;
	let hasSubmitClaimedCol = false;
	if (hasBatches) {
		const bjColsRes = await client.execute("PRAGMA table_info(batch_jobs)");
		const bjCols = new Set(bjColsRes.rows.map((r) => String(r.name)));
		hasSupersededCol = bjCols.has("superseded_at");
		hasSubmitClaimedCol = bjCols.has("submit_claimed_at");
		const hasErrorCol = bjCols.has("error");
		const hasWaveCol = bjCols.has("wave_index");
		const hasPinCol = bjCols.has("provider_pin");
		const hasNextSubmitCol = bjCols.has("next_submit_at");
		const openList = OPEN_BATCH_JOB_STATUSES.map((s) => `'${s}'`).join(", ");
		const openBatchRows = (
			await client.execute(
				`SELECT batch_job_id, pipeline_run_id, stage_id, status, external_batch_id,
				        created_at, submitted_at, last_polled_at, expires_at${hasSubmitClaimedCol ? ", submit_claimed_at" : ""}${hasErrorCol ? ", error" : ""}${hasWaveCol ? ", wave_index" : ""}${hasPinCol ? ", provider_pin" : ""}${hasNextSubmitCol ? ", next_submit_at" : ""}
				 FROM batch_jobs
				 WHERE status IN (${openList})${hasSupersededCol ? " AND superseded_at IS NULL" : ""}`,
			)
		).rows;

		for (const row of openBatchRows) {
			const status = String(row.status ?? "");
			if (
				(POLLABLE_REMOTE_BATCH_STATUSES as readonly string[]).includes(status)
			) {
				activePollableBatches += 1;
			}
		}

		for (const row of openBatchRows) {
			const bjobId = String(row.batch_job_id ?? "");
			const pipeId = String(row.pipeline_run_id ?? "");
			const stageId = String(row.stage_id ?? "");
			const status = String(row.status ?? "");
			const rowErr =
				row.error != null && String(row.error).trim().length > 0
					? String(row.error).trim()
					: null;
			const wavePart =
				row.wave_index != null ? `w#${Number(row.wave_index)} · ` : "";
			const pinPart =
				row.provider_pin != null && String(row.provider_pin).trim().length > 0
					? ` · pin:${String(row.provider_pin).trim()}`
					: "";
			const createdMs = Date.parse(
				String(row.submit_claimed_at ?? row.created_at ?? ""),
			);

			if (
				status === "submitting" &&
				Number.isFinite(createdMs) &&
				nowMs - createdMs > SUBMITTING_STALE_THRESHOLD_MS
			) {
				const list = stuckSubmittingByPipe.get(pipeId) ?? [];
				list.push(bjobId);
				stuckSubmittingByPipe.set(pipeId, list);
				addAlert({
					incidentKey: `batch_stuck_submitting:${bjobId}`,
					code: "batch_stuck_submitting" satisfies ControllerAlertCode,
					severity: "critical",
					targetType: "batch_job",
					targetId: bjobId,
					pipelineRunId: pipeId || null,
					batchJobId: bjobId,
					summary: `Batch ${bjobId.slice(0, 12)} (${wavePart}${stageId}${pinPart}) has been stuck in 'submitting' for ${Math.round((nowMs - createdMs) / 60_000)}m without completing submission${rowErr ? ` — last error: ${rowErr}` : ""}`,
					autoHealingAction:
						"Controller outbox reclaims expired submit leases back to 'collecting' for idempotent retry",
					suggestedAction:
						"Recover stuck batches or run controller reconcile check",
					primaryAction: pipeId
						? primaryActionForPipelineBatchRecovery(pipeId)
						: null,
				});
			}

			if (
				status === "collecting" &&
				activePollableBatches < maxConcurrentBatches &&
				Number.isFinite(createdMs) &&
				nowMs - createdMs > COLLECTING_STARVED_THRESHOLD_MS
			) {
				const nextSubmitIso =
					row.next_submit_at != null &&
					String(row.next_submit_at).trim().length > 0
						? String(row.next_submit_at).trim()
						: null;
				addAlert({
					incidentKey: `batch_collecting_starved:${bjobId}`,
					code: "batch_collecting_starved" satisfies ControllerAlertCode,
					severity: "warning",
					targetType: "batch_job",
					targetId: bjobId,
					pipelineRunId: pipeId || null,
					batchJobId: bjobId,
					summary: `Queued batch ${bjobId.slice(0, 12)} (${wavePart}${stageId}${pinPart}) has waited ${Math.round((nowMs - createdMs) / 60_000)}m in 'collecting' while remote slots are free (${activePollableBatches}/${maxConcurrentBatches})${rowErr ? ` — last submit error: ${rowErr}` : ""}`,
					autoHealingAction: nextSubmitIso
						? `Batch outbox scheduled next submit retry at ${nextSubmitIso}`
						: "Batch outbox drains queued 'collecting' waves automatically on next tick",
					suggestedAction: "Trigger Poll & Sync Now if controller is paused",
					primaryAction: {
						kind: "sync_batches",
						label: "Poll & Sync Now",
						endpoint: "/api/batches/sync",
						method: "POST",
						body: pipeId ? { pipelineRunId: pipeId } : {},
					},
				});
			}

			if (
				(POLLABLE_REMOTE_BATCH_STATUSES as readonly string[]).includes(status)
			) {
				const expiresMs = row.expires_at
					? Date.parse(String(row.expires_at))
					: Number.NaN;
				if (Number.isFinite(expiresMs) && nowMs > expiresMs + 60_000) {
					addAlert({
						incidentKey: `batch_expired_unsettled:${bjobId}`,
						code: "batch_expired_unsettled" satisfies ControllerAlertCode,
						severity: "warning",
						targetType: "batch_job",
						targetId: bjobId,
						pipelineRunId: pipeId || null,
						batchJobId: bjobId,
						summary: `Remote batch ${bjobId.slice(0, 12)} (${wavePart}${stageId}${pinPart}) passed expires_at without settling${rowErr ? ` — ${rowErr}` : ""}`,
						autoHealingAction:
							"Poller expires overdue remote batches and triggers provider failover if configured",
						suggestedAction: "Poll & Sync Now or retry batch on fallback pin",
						primaryAction: {
							kind: "sync_batches",
							label: "Poll & Sync Now",
							endpoint: "/api/batches/sync",
							method: "POST",
							body: { batchJobId: bjobId },
						},
					});
				}
				const lastPollMs = Date.parse(
					String(
						row.last_polled_at ?? row.submitted_at ?? row.created_at ?? "",
					),
				);
				if (
					Number.isFinite(lastPollMs) &&
					nowMs - lastPollMs > BATCH_POLL_STALE_THRESHOLD_MS
				) {
					addAlert({
						incidentKey: `batch_poll_stale:${bjobId}`,
						code: "batch_poll_stale" satisfies ControllerAlertCode,
						severity: "warning",
						targetType: "batch_job",
						targetId: bjobId,
						pipelineRunId: pipeId || null,
						batchJobId: bjobId,
						summary: `Remote batch ${bjobId.slice(0, 12)} has not been polled for ${Math.round((nowMs - lastPollMs) / 60_000)}m`,
						suggestedAction: controllerRunning
							? "Trigger Poll & Sync Now"
							: "Start controller daemon to resume background batch polling",
						primaryAction: controllerRunning
							? {
									kind: "sync_batches",
									label: "Poll & Sync Now",
									endpoint: "/api/batches/sync",
									method: "POST",
									body: { batchJobId: bjobId },
								}
							: {
									kind: "start_controller",
									label: "Start Controller",
									endpoint: "/api/controller/start",
									method: "POST",
								},
					});
				}
			}
		}
	}

	// 2. Campaign `waiting_batch` deadlock / parked failed batches & `waiting_barrier` deadlock
	if (hasPipelines) {
		const activePipeRows = (
			await client.execute(
				`SELECT pipeline_run_id, pipeline_id, status
				 FROM pipeline_runs
				 WHERE status IN ('running', 'waiting_batch')`,
			)
		).rows;

		for (const pr of activePipeRows) {
			const pipeRunId = String(pr.pipeline_run_id ?? "");
			const pipeId = String(pr.pipeline_id ?? "");
			const prStatus = String(pr.status ?? "");

			if (prStatus === "waiting_batch" && hasBatches) {
				const unrecoveredJobs = await listUnrecoveredFailedBatchJobs(client, {
					pipelineRunId: pipeRunId,
					includeCancelled: true,
				});
				const top = unrecoveredJobs[0];
				if (top) {
					const distinctErrors = [
						...new Set(
							unrecoveredJobs
								.map((b) => b.error)
								.filter((e): e is string => Boolean(e && e.length > 0)),
						),
					];
					const topBadge = `[w#${top.waveIndex} · ${top.stageId}${top.providerPin ? ` · pin:${top.providerPin}` : ""} · ${top.batchJobId.slice(0, 13)}]`;
					const extraWaves =
						unrecoveredJobs.length > 1
							? ` (+${unrecoveredJobs.length - 1} more wave${unrecoveredJobs.length - 1 === 1 ? "" : "s"})`
							: "";
					const summary =
						distinctErrors.length > 0
							? `Campaign ${pipeRunId.slice(0, 8)} (${pipeId}) parked on failed batch ${topBadge}${extraWaves}: ${distinctErrors.join(" | ")}`
							: `Campaign ${pipeRunId.slice(0, 8)} (${pipeId}) is parked in waiting_batch due to ${unrecoveredJobs.length} ${top.status || "failed/cancelled"} batch wave(s) ${topBadge}`;
					addAlert({
						incidentKey: `campaign_parked_batch_failure:${pipeRunId}`,
						code: "campaign_parked_batch_failure" satisfies ControllerAlertCode,
						severity: "critical",
						targetType: "pipeline_run",
						targetId: pipeRunId,
						pipelineRunId: pipeRunId,
						batchJobId: top.batchJobId,
						summary,
						suggestedAction:
							"Recover failed batches (consolidate & resubmit wave) or fallback failed items to synchronous LLM execution",
						primaryAction: primaryActionForPipelineBatchRecovery(
							pipeRunId,
							"Recover All Failed Batches",
							"retry_batch",
						),
					});
				} else {
					const pollableRes = await client.execute({
						sql: `SELECT COUNT(*) AS n FROM batch_jobs
						      WHERE pipeline_run_id = ?
						        AND status IN ('collecting', 'validating', 'in_progress', 'finalizing')${hasSupersededCol ? " AND superseded_at IS NULL" : ""}`,
						args: [pipeRunId],
					});
					const pollableOrQueued = Number(pollableRes.rows[0]?.n ?? 0);
					const stuckSub = stuckSubmittingByPipe.get(pipeRunId)?.length ?? 0;
					if (pollableOrQueued === 0 && stuckSub > 0) {
						addAlert({
							incidentKey: `waiting_batch_deadlock:${pipeRunId}`,
							code: "waiting_batch_deadlock" satisfies ControllerAlertCode,
							severity: "critical",
							targetType: "pipeline_run",
							targetId: pipeRunId,
							pipelineRunId: pipeRunId,
							summary: `Campaign ${pipeRunId.slice(0, 8)} (${pipeId}) is deadlocked in waiting_batch with 0 active remote batches and ${stuckSub} orphaned 'submitting' batch(es)`,
							autoHealingAction:
								"Controller outbox reclaims orphaned 'submitting' rows automatically",
							suggestedAction: "Recover stuck batches",
							primaryAction: primaryActionForPipelineBatchRecovery(pipeRunId),
						});
					}
				}
			}

			// Check `waiting_barrier` deadlock when 0 running/waiting_batch items exist
			const barrierRes = await client.execute({
				sql: `SELECT COUNT(*) AS barrier_cnt
				      FROM pipeline_stage_results
				      WHERE pipeline_run_id = ? AND status = 'waiting_barrier'`,
				args: [pipeRunId],
			});
			if (Number(barrierRes.rows[0]?.barrier_cnt ?? 0) > 0 && hasRuns) {
				const liveSibRes = await client.execute({
					sql: `SELECT r.run_id, r.status, r.restart_claim_pid, r.restart_claimed_at,
					             r.restart_claim_token, r.started_at, r.suspend_json
					      FROM runs r
					      WHERE r.pipeline_run_id = ? AND r.probe_id = ?`,
					args: [pipeRunId, pipeId],
				});
				const anyUpstreamActive = liveSibRes.rows.some((r) => {
					const st = String(r.status ?? "");
					if (st === "running" || st === "evaluating") {
						return isRunExecutionLeaseAlive(r as RunLeaseRow, { nowMs });
					}
					if (st === "suspended" && typeof r.suspend_json === "string") {
						return r.suspend_json.includes('"waiting_batch"');
					}
					return false;
				});
				if (!anyUpstreamActive && !controllerRunning) {
					addAlert({
						incidentKey: `waiting_barrier_deadlock:${pipeRunId}`,
						code: "waiting_barrier_deadlock" satisfies ControllerAlertCode,
						severity: "critical",
						targetType: "pipeline_run",
						targetId: pipeRunId,
						pipelineRunId: pipeRunId,
						summary: `Campaign ${pipeRunId.slice(0, 8)} (${pipeId}) has items parked at waiting_barrier with no active worker or controller`,
						suggestedAction: "Start controller or retry pipeline campaign",
						primaryAction: {
							kind: "retry_pipeline",
							label: "Resume Campaign",
							endpoint: `/api/pipeline-runs/${encodeURIComponent(pipeRunId)}/retry`,
							method: "POST",
							body: {},
						},
					});
				}
			}
		}
	}

	// 3. Orchestrator jobs (`crash_loop_backoff`, `network_wait`, stalled progress, spawn stall, status divergence, stopped controller)
	if (hasOrchJobs) {
		const ojColsRes = await client.execute(
			"PRAGMA table_info(orchestrator_jobs)",
		);
		const hasSpawnedAtCol = ojColsRes.rows.some(
			(r) => String(r.name) === "spawned_at",
		);
		const activeJobRows = (
			await client.execute(
				`SELECT job_id, kind, desired_state, phase, target_id, pipeline_run_id, run_id,
				        crash_count, max_crashes, next_retry_at, heartbeat_at, last_progress_at,
				        ${hasSpawnedAtCol ? "spawned_at, " : ""}started_at, created_at, error
				 FROM orchestrator_jobs
				 WHERE phase NOT IN ('succeeded', 'failed', 'cancelled')`,
			)
		).rows;

		if (!controllerRunning && activeJobRows.length > 0) {
			addAlert({
				incidentKey: "controller_stopped_with_active_work:singleton",
				code: "controller_stopped_with_active_work" satisfies ControllerAlertCode,
				severity: "critical",
				targetType: "controller",
				targetId: "singleton",
				summary: `Controller daemon is stopped while ${activeJobRows.length} active job(s) remain unfinished in SQLite`,
				suggestedAction:
					"Start the Controller daemon so unfinished jobs and batch polls resume",
				primaryAction: {
					kind: "start_controller",
					label: "Start Controller",
					endpoint: "/api/controller/start",
					method: "POST",
				},
			});
		}

		for (const j of activeJobRows) {
			const jobId = String(j.job_id ?? "");
			const phase = String(j.phase ?? "");
			const desiredState = String(j.desired_state ?? "running");
			const pipeRunId =
				j.pipeline_run_id != null ? String(j.pipeline_run_id) : null;
			const runId = j.run_id != null ? String(j.run_id) : null;
			const crashCount = Number(j.crash_count ?? 0);
			const maxCrashes = Number(j.max_crashes ?? 5);

			if (phase === "crash_loop_backoff") {
				const sev: ControllerAlertSeverity =
					crashCount >= maxCrashes - 1 ? "critical" : "warning";
				addAlert({
					incidentKey: `job_crash_loop_backoff:${jobId}`,
					code: "job_crash_loop_backoff" satisfies ControllerAlertCode,
					severity: sev,
					targetType: "orchestrator_job",
					targetId: jobId,
					jobId,
					pipelineRunId: pipeRunId,
					runId,
					summary: `Job ${jobId.slice(0, 8)} (${String(j.kind)}) is in CrashLoopBackOff (attempt ${crashCount}/${maxCrashes})${j.error ? `: ${String(j.error)}` : ""}`,
					autoHealingAction: j.next_retry_at
						? `Next automatic retry scheduled at ${String(j.next_retry_at)}`
						: null,
					suggestedAction: "Retry job immediately or inspect controller logs",
					primaryAction: {
						kind: "restart_job_now",
						label: "Retry Now",
						endpoint: `/api/controller/jobs/${encodeURIComponent(jobId)}/retry`,
						method: "POST",
					},
				});
			}

			if (phase === "network_wait") {
				addAlert({
					incidentKey: `network_outage_hold:${jobId}`,
					code: "network_outage_hold" satisfies ControllerAlertCode,
					severity: "warning",
					targetType: "orchestrator_job",
					targetId: jobId,
					jobId,
					pipelineRunId: pipeRunId,
					runId,
					summary: `Job ${jobId.slice(0, 8)} is holding in Network Wait without burning crash retries${j.error ? ` (${String(j.error)})` : ""}`,
					autoHealingAction:
						"Controller probes upstream connectivity with jittered backoff and resumes automatically when network recovers",
					primaryAction: {
						kind: "restart_job_now",
						label: "Retry Now",
						endpoint: `/api/controller/jobs/${encodeURIComponent(jobId)}/retry`,
						method: "POST",
					},
				});
			}

			if (phase === "spawning" && desiredState === "running") {
				const spawnRefMs = Date.parse(
					String(j.spawned_at ?? j.started_at ?? j.created_at ?? ""),
				);
				if (
					Number.isFinite(spawnRefMs) &&
					nowMs - spawnRefMs > JOB_SPAWN_STALLED_MS
				) {
					addAlert({
						incidentKey: `job_spawn_stalled:${jobId}`,
						code: "job_spawn_stalled" satisfies ControllerAlertCode,
						severity: "warning",
						targetType: "orchestrator_job",
						targetId: jobId,
						jobId,
						pipelineRunId: pipeRunId,
						runId,
						summary: `Job ${jobId.slice(0, 8)} has remained in 'spawning' for ${Math.round((nowMs - spawnRefMs) / 1_000)}s`,
						suggestedAction: "Run reconcile check or retry job",
					});
				}
			}

			if (phase === "running" && desiredState === "running") {
				const progMs = Date.parse(
					String(
						j.last_progress_at ??
							j.spawned_at ??
							j.started_at ??
							j.created_at ??
							"",
					),
				);
				const elapsed = nowMs - progMs;
				if (Number.isFinite(progMs) && elapsed > WORKER_PROGRESS_WARN_MS) {
					const sev: ControllerAlertSeverity =
						elapsed > WORKER_PROGRESS_CRITICAL_MS ? "critical" : "warning";
					addAlert({
						incidentKey: `worker_progress_stalled:${jobId}`,
						code: "worker_progress_stalled" satisfies ControllerAlertCode,
						severity: sev,
						targetType: "orchestrator_job",
						targetId: jobId,
						jobId,
						pipelineRunId: pipeRunId,
						runId,
						summary: `Worker for job ${jobId.slice(0, 8)} has reported 0 step/attempt progress for ${Math.round(elapsed / 60_000)}m`,
						autoHealingAction:
							"Watchdog fences and restarts stalled worker pods from last durable checkpoint at threshold",
					});
				}
			}

			if (pipeRunId && hasPipelines) {
				const prRow = (
					await client.execute({
						sql: "SELECT status FROM pipeline_runs WHERE pipeline_run_id = ? LIMIT 1",
						args: [pipeRunId],
					})
				).rows[0];
				const prStatus = prRow ? String(prRow.status ?? "") : "";
				if (
					["done", "error", "aborted", "suspended"].includes(prStatus) &&
					phase === "waiting_batch"
				) {
					addAlert({
						incidentKey: `pipeline_job_status_divergence:${jobId}`,
						code: "pipeline_job_status_divergence" satisfies ControllerAlertCode,
						severity: "warning",
						targetType: "orchestrator_job",
						targetId: jobId,
						jobId,
						pipelineRunId: pipeRunId,
						summary: `Orchestrator job ${jobId.slice(0, 8)} is still in 'waiting_batch' while pipeline_run ${pipeRunId.slice(0, 8)} is '${prStatus}'`,
						autoHealingAction:
							"Reconciler settles diverged waiting_batch jobs automatically on tick",
					});
				}
			}
		}
	}

	// 4. Live LlmBroker route alerts (`circuit_open`, sustained `cooling_down`)
	if (options.llmRoutes) {
		for (const route of options.llmRoutes) {
			if (route.state === "circuit_open") {
				addAlert({
					incidentKey: `llm_route_circuit_open:${route.key}`,
					code: "llm_route_circuit_open" satisfies ControllerAlertCode,
					severity: route.queued > 0 ? "critical" : "warning",
					targetType: "llm_route",
					targetId: route.key,
					summary: `LLM route "${route.key}" circuit breaker is OPEN (${route.queued} request(s) queued, cooldown ${Math.ceil(route.cooldownRemainingMs / 1_000)}s)`,
					autoHealingAction:
						"LlmBroker probes route automatically after cooldown window",
				});
			} else if (
				route.state === "cooling_down" &&
				route.cooldownRemainingMs > 30_000
			) {
				addAlert({
					incidentKey: `llm_route_rate_limited:${route.key}`,
					code: "llm_route_rate_limited" satisfies ControllerAlertCode,
					severity: "info",
					targetType: "llm_route",
					targetId: route.key,
					summary: `LLM route "${route.key}" cooling down for ${Math.ceil(route.cooldownRemainingMs / 1_000)}s (${route.queued} queued)`,
				});
			}
		}
	}

	const newlyActivated: ControllerAlertItem[] = [];
	const newlyResolvedKeys: string[] = [];

	if (options.persist && (await hasTable(client, "controller_incidents"))) {
		const existingActiveRows = (
			await client.execute(
				`SELECT incident_key, severity, status, occurrences, detected_at, last_transition_at
				 FROM controller_incidents
				 WHERE status = 'active'`,
			)
		).rows;
		const existingByKey = new Map<
			string,
			{
				severity: string;
				status: string;
				occurrences: number;
				detectedAt: string;
				lastTransitionAt: string;
			}
		>();
		for (const r of existingActiveRows) {
			existingByKey.set(String(r.incident_key), {
				severity: String(r.severity),
				status: String(r.status),
				occurrences: Number(r.occurrences ?? 1),
				detectedAt: String(r.detected_at ?? nowIso),
				lastTransitionAt: String(r.last_transition_at ?? nowIso),
			});
		}

		for (const [key, alert] of detected) {
			const prev = existingByKey.get(key);
			if (!prev) {
				newlyActivated.push(alert);
				await client.execute({
					sql: `INSERT INTO controller_incidents (
					        incident_key, code, severity, status, target_type, target_id,
					        pipeline_run_id, run_id, job_id, batch_job_id, summary,
					        auto_healing_action, suggested_action, occurrences,
					        detected_at, last_transition_at, updated_at, resolved_at
					      )
					      VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, NULL)
					      ON CONFLICT(incident_key) DO UPDATE SET
					        severity = excluded.severity,
					        status = 'active',
					        summary = excluded.summary,
					        auto_healing_action = excluded.auto_healing_action,
					        suggested_action = excluded.suggested_action,
					        occurrences = controller_incidents.occurrences + 1,
					        last_transition_at = CASE
					          WHEN controller_incidents.status != 'active' OR controller_incidents.severity != excluded.severity
					          THEN excluded.last_transition_at
					          ELSE controller_incidents.last_transition_at
					        END,
					        updated_at = excluded.updated_at,
					        resolved_at = NULL`,
					args: [
						key,
						String(alert.code),
						alert.severity,
						alert.targetType,
						alert.targetId,
						alert.pipelineRunId ?? null,
						alert.runId ?? null,
						alert.jobId ?? null,
						alert.batchJobId ?? null,
						alert.summary,
						alert.autoHealingAction ?? null,
						alert.suggestedAction ?? null,
						nowIso,
						nowIso,
						nowIso,
					],
				});
			} else {
				alert.detectedAt = prev.detectedAt;
				alert.occurrences = prev.occurrences;
				const transitioned = prev.severity !== alert.severity;
				alert.lastTransitionAt = transitioned ? nowIso : prev.lastTransitionAt;
				if (transitioned) {
					await client.execute({
						sql: `UPDATE controller_incidents
						      SET severity = ?, summary = ?, auto_healing_action = ?,
						          suggested_action = ?, last_transition_at = ?, updated_at = ?
						      WHERE incident_key = ?`,
						args: [
							alert.severity,
							alert.summary,
							alert.autoHealingAction ?? null,
							alert.suggestedAction ?? null,
							nowIso,
							nowIso,
							key,
						],
					});
				}
			}
		}

		for (const [prevKey] of existingByKey) {
			if (!detected.has(prevKey)) {
				newlyResolvedKeys.push(prevKey);
				await client.execute({
					sql: `UPDATE controller_incidents
					      SET status = 'resolved',
					          last_transition_at = ?,
					          updated_at = ?,
					          resolved_at = ?
					      WHERE incident_key = ? AND status = 'active'`,
					args: [nowIso, nowIso, nowIso, prevKey],
				});
			}
		}
	}

	const severityRank: Record<ControllerAlertSeverity, number> = {
		critical: 0,
		warning: 1,
		info: 2,
	};
	const alerts = [...detected.values()].sort(
		(a, b) =>
			(severityRank[a.severity] ?? 3) - (severityRank[b.severity] ?? 3) ||
			a.incidentKey.localeCompare(b.incidentKey),
	);
	const healthState = deriveHealthState(alerts, controllerRunning);
	const ok = healthState === "healthy" || healthState === "degraded";

	return {
		healthState,
		ok,
		alerts,
		newlyActivated,
		newlyResolvedKeys,
	};
}
