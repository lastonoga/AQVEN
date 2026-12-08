/**
 * SQLite repository over `orchestrator_jobs` (`JobStore`).
 *
 * Uses `substr(..., 1, len) = prefix` (never `LIKE` wildcards), cascading
 * desired-state updates across parent->child job trees, CAS job claiming,
 * exponential `CrashLoopBackOff` (`min(300_000, base * 2^(crashCount - 1)) + jitter`),
 * and 60s healthy-window crash counter reset.
 */
import { randomUUID } from "node:crypto";
import type {
	OrchestratorDesiredState,
	OrchestratorJobKind,
	OrchestratorJobPhase,
} from "@aqven/db/enums";
import type { OrchestratorJobSummary } from "@aqven/shared";
import type { Client } from "@libsql/client";
import {
	type OrchestratorJobSpec,
	orchestratorJobSpecSchema,
} from "../ports/controller-port";

export const DEFAULT_MAX_CRASHES = 5;
export const DEFAULT_BACKOFF_BASE_MS = 1_000;
export const DEFAULT_BACKOFF_CAP_MS = 300_000;
export const HEALTHY_CRASH_RESET_WINDOW_MS = 60_000;

export const TERMINAL_JOB_PHASES: ReadonlySet<OrchestratorJobPhase> =
	new Set<OrchestratorJobPhase>(["succeeded", "failed", "cancelled"]);

export const ACTIVE_JOB_PHASES: readonly OrchestratorJobPhase[] = [
	"pending",
	"spawning",
	"running",
	"paused",
	"waiting_batch",
	"waiting_children",
	"crash_loop_backoff",
];

export interface OrchestratorJobRecord extends OrchestratorJobSummary {
	priority: number;
	spec: OrchestratorJobSpec;
	statusJson: unknown;
	leaseEpoch: number | null;
	workerId: string | null;
	heartbeatAt: string | null;
	lastProgressAt: string | null;
	lastExitCode: number | null;
	lastExitSignal: string | null;
}

export interface CreateJobInput {
	jobId?: string;
	parentJobId?: string | null;
	spec: OrchestratorJobSpec;
	targetId?: string;
	expectedHash?: string | null;
	priority?: number;
	maxCrashes?: number;
	runId?: string | null;
	matrixId?: string | null;
	pipelineRunId?: string | null;
	itemKey?: string | null;
	stageId?: string | null;
}

export function deriveTargetIdFromSpec(spec: OrchestratorJobSpec): string {
	switch (spec.kind) {
		case "probe_run":
		case "matrix_run":
			return spec.probeId;
		case "pipeline_run":
			return spec.pipelineId;
		case "pipeline_item_stage":
			return spec.pipelineRunId;
		case "hitl_resume":
		case "checkpoint_retry":
			return spec.targetId;
	}
}

export function computeCrashBackoffMs(
	crashCount: number,
	baseMs = DEFAULT_BACKOFF_BASE_MS,
	capMs = DEFAULT_BACKOFF_CAP_MS,
): number {
	const exp = Math.min(capMs, baseMs * 2 ** Math.max(0, crashCount - 1));
	const maxJitter = Math.max(1, Math.min(250, Math.floor(baseMs / 2)));
	return exp + Math.floor(Math.random() * maxJitter);
}

function toSummary(record: OrchestratorJobRecord): OrchestratorJobSummary {
	return {
		jobId: record.jobId,
		parentJobId: record.parentJobId,
		kind: record.kind,
		desiredState: record.desiredState,
		targetId: record.targetId,
		expectedHash: record.expectedHash,
		phase: record.phase,
		runId: record.runId,
		matrixId: record.matrixId,
		pipelineRunId: record.pipelineRunId,
		itemKey: record.itemKey,
		stageId: record.stageId,
		workerPid: record.workerPid,
		workerGeneration: record.workerGeneration,
		crashCount: record.crashCount,
		maxCrashes: record.maxCrashes,
		nextRetryAt: record.nextRetryAt,
		error: record.error,
		createdAt: record.createdAt,
		updatedAt: record.updatedAt,
		startedAt: record.startedAt,
		finishedAt: record.finishedAt,
	};
}

function mapJobRow(row: Record<string, unknown>): OrchestratorJobRecord {
	const rawSpec = JSON.parse(String(row.spec_json));
	const spec = orchestratorJobSpecSchema.parse(rawSpec);
	return {
		jobId: String(row.job_id),
		parentJobId: row.parent_job_id != null ? String(row.parent_job_id) : null,
		kind: String(row.kind) as OrchestratorJobKind,
		desiredState: String(row.desired_state) as OrchestratorDesiredState,
		targetId: String(row.target_id),
		expectedHash: row.expected_hash != null ? String(row.expected_hash) : null,
		priority: Number(row.priority ?? 0),
		maxCrashes: Number(row.max_crashes ?? DEFAULT_MAX_CRASHES),
		spec,
		phase: String(row.phase) as OrchestratorJobPhase,
		statusJson:
			row.status_json != null ? JSON.parse(String(row.status_json)) : null,
		runId: row.run_id != null ? String(row.run_id) : null,
		matrixId: row.matrix_id != null ? String(row.matrix_id) : null,
		pipelineRunId:
			row.pipeline_run_id != null ? String(row.pipeline_run_id) : null,
		itemKey: row.item_key != null ? String(row.item_key) : null,
		stageId: row.stage_id != null ? String(row.stage_id) : null,
		leaseEpoch: row.lease_epoch != null ? Number(row.lease_epoch) : null,
		workerId: row.worker_id != null ? String(row.worker_id) : null,
		workerPid: row.worker_pid != null ? Number(row.worker_pid) : null,
		workerGeneration: Number(row.worker_generation ?? 0),
		heartbeatAt: row.heartbeat_at != null ? String(row.heartbeat_at) : null,
		lastProgressAt:
			row.last_progress_at != null ? String(row.last_progress_at) : null,
		crashCount: Number(row.crash_count ?? 0),
		nextRetryAt: row.next_retry_at != null ? String(row.next_retry_at) : null,
		lastExitCode:
			row.last_exit_code != null ? Number(row.last_exit_code) : null,
		lastExitSignal:
			row.last_exit_signal != null ? String(row.last_exit_signal) : null,
		error: row.error != null ? String(row.error) : null,
		createdAt: String(row.created_at),
		updatedAt: String(row.updated_at),
		startedAt: row.started_at != null ? String(row.started_at) : null,
		finishedAt: row.finished_at != null ? String(row.finished_at) : null,
	};
}

export class JobStore {
	constructor(private readonly client: Client) {}

	async createJob(input: CreateJobInput): Promise<OrchestratorJobRecord> {
		const validatedSpec = orchestratorJobSpecSchema.parse(input.spec);
		const jobId = input.jobId ?? randomUUID();
		const nowIso = new Date().toISOString();
		const targetId = input.targetId ?? deriveTargetIdFromSpec(validatedSpec);
		const matrixId =
			input.matrixId ??
			(validatedSpec.kind === "matrix_run"
				? validatedSpec.matrixId
				: validatedSpec.kind === "probe_run"
					? (validatedSpec.matrixId ?? null)
					: null);
		const pipelineRunId =
			input.pipelineRunId ??
			(validatedSpec.kind === "pipeline_item_stage"
				? validatedSpec.pipelineRunId
				: null);

		await this.client.execute({
			sql: `INSERT INTO orchestrator_jobs (
			        job_id, parent_job_id, kind, desired_state, target_id,
			        expected_hash, priority, max_crashes, spec_json, phase,
			        run_id, matrix_id, pipeline_run_id, item_key, stage_id,
			        created_at, updated_at
			      ) VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)`,
			args: [
				jobId,
				input.parentJobId ?? null,
				validatedSpec.kind,
				targetId,
				input.expectedHash ?? null,
				input.priority ?? 0,
				input.maxCrashes ?? DEFAULT_MAX_CRASHES,
				JSON.stringify(validatedSpec),
				input.runId ?? null,
				matrixId,
				pipelineRunId,
				input.itemKey ?? null,
				input.stageId ?? null,
				nowIso,
				nowIso,
			],
		});

		const created = await this.getJobWithSpec(jobId);
		if (!created) {
			throw new Error(`Failed to read created orchestrator_job ${jobId}`);
		}
		return created;
	}

	async getJobWithSpec(
		jobIdOrPrefix: string,
	): Promise<OrchestratorJobRecord | null> {
		const trimmed = jobIdOrPrefix.trim();
		if (!trimmed) return null;
		const res = await this.client.execute({
			sql: `SELECT * FROM orchestrator_jobs
			      WHERE job_id = ? OR substr(job_id, 1, ?) = ?
			      ORDER BY (job_id = ?) DESC, created_at DESC
			      LIMIT 2`,
			args: [trimmed, trimmed.length, trimmed, trimmed],
		});
		if (res.rows.length === 0) return null;
		if (res.rows.length > 1 && String(res.rows[0]?.job_id) !== trimmed) {
			throw new Error(`Ambiguous orchestrator job prefix "${trimmed}"`);
		}
		return mapJobRow(res.rows[0] as Record<string, unknown>);
	}

	async getJob(jobIdOrPrefix: string): Promise<OrchestratorJobSummary | null> {
		const record = await this.getJobWithSpec(jobIdOrPrefix);
		return record ? toSummary(record) : null;
	}

	async listJobRecords(filter?: {
		activeOnly?: boolean;
		phases?: readonly OrchestratorJobPhase[];
		runId?: string;
		pipelineRunId?: string;
		matrixId?: string;
		parentJobId?: string;
	}): Promise<OrchestratorJobRecord[]> {
		const clauses: string[] = [];
		const args: (string | number)[] = [];

		if (filter?.activeOnly) {
			clauses.push(`phase IN (${ACTIVE_JOB_PHASES.map(() => "?").join(", ")})`);
			args.push(...ACTIVE_JOB_PHASES);
		} else if (filter?.phases && filter.phases.length > 0) {
			clauses.push(`phase IN (${filter.phases.map(() => "?").join(", ")})`);
			args.push(...filter.phases);
		}
		if (filter?.runId) {
			clauses.push("(run_id = ? OR substr(run_id, 1, ?) = ?)");
			args.push(filter.runId, filter.runId.length, filter.runId);
		}
		if (filter?.pipelineRunId) {
			clauses.push(
				"(pipeline_run_id = ? OR substr(pipeline_run_id, 1, ?) = ?)",
			);
			args.push(
				filter.pipelineRunId,
				filter.pipelineRunId.length,
				filter.pipelineRunId,
			);
		}
		if (filter?.matrixId) {
			clauses.push("matrix_id = ?");
			args.push(filter.matrixId);
		}
		if (filter?.parentJobId) {
			clauses.push("parent_job_id = ?");
			args.push(filter.parentJobId);
		}

		const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
		const res = await this.client.execute({
			sql: `SELECT * FROM orchestrator_jobs
			      ${whereSql}
			      ORDER BY created_at DESC, job_id DESC`,
			args,
		});
		return res.rows.map((r) => mapJobRow(r as Record<string, unknown>));
	}

	async listJobs(filter?: {
		activeOnly?: boolean;
		runId?: string;
		pipelineRunId?: string;
		matrixId?: string;
	}): Promise<OrchestratorJobSummary[]> {
		const records = await this.listJobRecords(filter);
		return records.map(toSummary);
	}

	async updateDesiredState(
		idOrTargetId: string,
		desiredState: OrchestratorDesiredState,
		options?: { byRunId?: boolean; byPipelineRunId?: boolean },
	): Promise<{ updatedJobIds: string[] }> {
		const trimmed = idOrTargetId.trim();
		if (!trimmed) return { updatedJobIds: [] };

		let rootIds: string[] = [];
		if (options?.byRunId) {
			const rows = await this.client.execute({
				sql: `SELECT job_id FROM orchestrator_jobs
				      WHERE run_id = ? OR substr(run_id, 1, ?) = ?`,
				args: [trimmed, trimmed.length, trimmed],
			});
			rootIds = rows.rows.map((r) => String(r.job_id));
		} else if (options?.byPipelineRunId) {
			const rows = await this.client.execute({
				sql: `SELECT job_id FROM orchestrator_jobs
				      WHERE pipeline_run_id = ? OR substr(pipeline_run_id, 1, ?) = ?`,
				args: [trimmed, trimmed.length, trimmed],
			});
			rootIds = rows.rows.map((r) => String(r.job_id));
		} else {
			const found = await this.getJobWithSpec(trimmed);
			if (found) rootIds = [found.jobId];
		}

		if (rootIds.length === 0) return { updatedJobIds: [] };

		// Cascade recursively across child jobs via recursive CTE.
		const placeholders = rootIds.map(() => "?").join(", ");
		const treeRes = await this.client.execute({
			sql: `WITH RECURSIVE tree(job_id) AS (
			        SELECT job_id FROM orchestrator_jobs WHERE job_id IN (${placeholders})
			        UNION ALL
			        SELECT c.job_id FROM orchestrator_jobs c
			        JOIN tree t ON c.parent_job_id = t.job_id
			      )
			      SELECT o.job_id, o.phase, o.worker_pid
			      FROM orchestrator_jobs o
			      JOIN tree t ON t.job_id = o.job_id`,
			args: rootIds,
		});

		const nowIso = new Date().toISOString();
		const updatedJobIds: string[] = [];

		for (const row of treeRes.rows) {
			const jobId = String(row.job_id);
			const phase = String(row.phase) as OrchestratorJobPhase;
			if (TERMINAL_JOB_PHASES.has(phase)) continue;

			if (
				desiredState === "cancelled" &&
				(phase === "pending" ||
					phase === "crash_loop_backoff" ||
					phase === "waiting_batch" ||
					(phase === "paused" && row.worker_pid == null))
			) {
				await this.client.execute({
					sql: `UPDATE orchestrator_jobs
					      SET desired_state = 'cancelled',
					          phase = 'cancelled',
					          worker_id = NULL,
					          worker_pid = NULL,
					          next_retry_at = NULL,
					          updated_at = ?,
					          finished_at = COALESCE(finished_at, ?)
					      WHERE job_id = ?`,
					args: [nowIso, nowIso, jobId],
				});
			} else if (desiredState === "paused" && phase === "pending") {
				await this.client.execute({
					sql: `UPDATE orchestrator_jobs
					      SET desired_state = 'paused',
					          phase = 'paused',
					          updated_at = ?
					      WHERE job_id = ?`,
					args: [nowIso, jobId],
				});
			} else if (
				desiredState === "running" &&
				phase === "paused" &&
				row.worker_pid == null
			) {
				await this.client.execute({
					sql: `UPDATE orchestrator_jobs
					      SET desired_state = 'running',
					          phase = 'pending',
					          updated_at = ?
					      WHERE job_id = ?`,
					args: [nowIso, jobId],
				});
			} else {
				await this.client.execute({
					sql: `UPDATE orchestrator_jobs
					      SET desired_state = ?,
					          updated_at = ?
					      WHERE job_id = ?`,
					args: [desiredState, nowIso, jobId],
				});
			}
			updatedJobIds.push(jobId);
		}

		return { updatedJobIds };
	}

	async claimPendingJobs(
		limit: number,
		leaseEpoch: number,
		nowMs = Date.now(),
	): Promise<OrchestratorJobRecord[]> {
		if (limit <= 0) return [];
		const nowIso = new Date(nowMs).toISOString();
		const candidatesRes = await this.client.execute({
			sql: `SELECT job_id, phase FROM orchestrator_jobs
			      WHERE desired_state = 'running'
			        AND (
			          phase = 'pending'
			          OR (
			            phase = 'crash_loop_backoff'
			            AND (next_retry_at IS NULL OR next_retry_at <= ?)
			          )
			        )
			      ORDER BY priority DESC, created_at ASC
			      LIMIT ?`,
			args: [nowIso, limit],
		});

		const claimed: OrchestratorJobRecord[] = [];
		for (const row of candidatesRes.rows) {
			const jobId = String(row.job_id);
			const observedPhase = String(row.phase);
			const updated = await this.client.execute({
				sql: `UPDATE orchestrator_jobs
				      SET phase = 'spawning',
				          lease_epoch = ?,
				          next_retry_at = NULL,
				          updated_at = ?,
				          started_at = COALESCE(started_at, ?)
				      WHERE job_id = ?
				        AND phase = ?
				        AND desired_state = 'running'`,
				args: [leaseEpoch, nowIso, nowIso, jobId, observedPhase],
			});
			if (updated.rowsAffected === 1) {
				const full = await this.getJobWithSpec(jobId);
				if (full) claimed.push(full);
			}
		}
		return claimed;
	}

	async recordWorkerSpawn(
		jobId: string,
		worker: {
			workerId: string;
			workerPid: number;
			workerGeneration: number;
			leaseEpoch: number;
		},
	): Promise<OrchestratorJobRecord | null> {
		const nowIso = new Date().toISOString();
		await this.client.execute({
			sql: `UPDATE orchestrator_jobs
			      SET phase = CASE WHEN desired_state = 'paused' THEN 'paused' ELSE 'running' END,
			          worker_id = ?,
			          worker_pid = ?,
			          worker_generation = ?,
			          lease_epoch = ?,
			          heartbeat_at = ?,
			          last_progress_at = ?,
			          updated_at = ?,
			          started_at = COALESCE(started_at, ?)
			      WHERE job_id = ?`,
			args: [
				worker.workerId,
				worker.workerPid,
				worker.workerGeneration,
				worker.leaseEpoch,
				nowIso,
				nowIso,
				nowIso,
				nowIso,
				jobId,
			],
		});
		return this.getJobWithSpec(jobId);
	}

	async recordWorkerHeartbeat(
		jobId: string,
		workerId: string,
		options?: {
			progressMade?: boolean;
			nowMs?: number;
			healthyResetWindowMs?: number;
		},
	): Promise<void> {
		const nowMs = options?.nowMs ?? Date.now();
		const nowIso = new Date(nowMs).toISOString();
		const resetWindowMs =
			options?.healthyResetWindowMs ?? HEALTHY_CRASH_RESET_WINDOW_MS;

		await this.client.execute({
			sql: `UPDATE orchestrator_jobs
			      SET heartbeat_at = ?,
			          last_progress_at = CASE WHEN ? = 1 THEN ? ELSE COALESCE(last_progress_at, ?) END,
			          updated_at = ?
			      WHERE job_id = ? AND worker_id = ?`,
			args: [
				nowIso,
				options?.progressMade ? 1 : 0,
				nowIso,
				nowIso,
				nowIso,
				jobId,
				workerId,
			],
		});

		await this.resetCrashCountAfterHealthyWindow(jobId, nowMs, resetWindowMs);
	}

	async resetCrashCountAfterHealthyWindow(
		jobId: string,
		nowMs = Date.now(),
		windowMs = HEALTHY_CRASH_RESET_WINDOW_MS,
	): Promise<boolean> {
		const current = await this.getJobWithSpec(jobId);
		if (!current || current.crashCount <= 0 || current.phase !== "running") {
			return false;
		}
		const refIso = current.lastProgressAt ?? current.startedAt;
		if (!refIso) return false;
		const refMs = Date.parse(refIso);
		if (!Number.isFinite(refMs) || nowMs - refMs < windowMs) {
			return false;
		}
		const nowIso = new Date(nowMs).toISOString();
		const res = await this.client.execute({
			sql: `UPDATE orchestrator_jobs
			      SET crash_count = 0,
			          updated_at = ?
			      WHERE job_id = ? AND phase = 'running' AND crash_count > 0`,
			args: [nowIso, jobId],
		});
		return res.rowsAffected === 1;
	}

	async bindRunIdentifiers(
		jobId: string,
		ids: {
			runId?: string;
			pipelineRunId?: string;
			matrixId?: string;
		},
	): Promise<OrchestratorJobRecord | null> {
		const nowIso = new Date().toISOString();
		await this.client.execute({
			sql: `UPDATE orchestrator_jobs
			      SET run_id = COALESCE(?, run_id),
			          pipeline_run_id = COALESCE(?, pipeline_run_id),
			          matrix_id = COALESCE(?, matrix_id),
			          last_progress_at = ?,
			          updated_at = ?
			      WHERE job_id = ?`,
			args: [
				ids.runId ?? null,
				ids.pipelineRunId ?? null,
				ids.matrixId ?? null,
				nowIso,
				nowIso,
				jobId,
			],
		});
		return this.getJobWithSpec(jobId);
	}

	async setPhase(
		jobId: string,
		phase: OrchestratorJobPhase,
	): Promise<OrchestratorJobRecord | null> {
		const nowIso = new Date().toISOString();
		await this.client.execute({
			sql: `UPDATE orchestrator_jobs
			      SET phase = ?,
			          updated_at = ?
			      WHERE job_id = ?`,
			args: [phase, nowIso, jobId],
		});
		return this.getJobWithSpec(jobId);
	}

	async transitionToCrashBackoff(
		jobId: string,
		info: {
			exitCode: number | null;
			exitSignal: string | null;
			reason: string;
			nowMs?: number;
			baseBackoffMs?: number;
			maxBackoffMs?: number;
		},
	): Promise<{
		exhausted: boolean;
		crashCount: number;
		backoffMs: number;
		job: OrchestratorJobRecord | null;
	}> {
		const current = await this.getJobWithSpec(jobId);
		if (!current) {
			return { exhausted: true, crashCount: 0, backoffMs: 0, job: null };
		}
		const crashCount = current.crashCount + 1;
		const nowMs = info.nowMs ?? Date.now();
		const nowIso = new Date(nowMs).toISOString();

		if (crashCount > current.maxCrashes) {
			await this.client.execute({
				sql: `UPDATE orchestrator_jobs
				      SET crash_count = ?,
				          worker_id = NULL,
				          worker_pid = NULL,
				          last_exit_code = ?,
				          last_exit_signal = ?,
				          error = ?,
				          updated_at = ?
				      WHERE job_id = ?`,
				args: [
					crashCount,
					info.exitCode,
					info.exitSignal,
					info.reason,
					nowIso,
					jobId,
				],
			});
			return {
				exhausted: true,
				crashCount,
				backoffMs: 0,
				job: await this.getJobWithSpec(jobId),
			};
		}

		const backoffMs = computeCrashBackoffMs(
			crashCount,
			info.baseBackoffMs,
			info.maxBackoffMs,
		);
		const nextRetryAt = new Date(nowMs + backoffMs).toISOString();

		await this.client.execute({
			sql: `UPDATE orchestrator_jobs
			      SET phase = 'crash_loop_backoff',
			          crash_count = ?,
			          next_retry_at = ?,
			          worker_id = NULL,
			          worker_pid = NULL,
			          last_exit_code = ?,
			          last_exit_signal = ?,
			          error = ?,
			          updated_at = ?
			      WHERE job_id = ?`,
			args: [
				crashCount,
				nextRetryAt,
				info.exitCode,
				info.exitSignal,
				info.reason,
				nowIso,
				jobId,
			],
		});

		return {
			exhausted: false,
			crashCount,
			backoffMs,
			job: await this.getJobWithSpec(jobId),
		};
	}

	async markJobTerminal(
		jobId: string,
		phase: "succeeded" | "waiting_batch" | "failed" | "cancelled",
		details?: {
			error?: string | null;
			statusJson?: unknown;
			exitCode?: number | null;
			exitSignal?: string | null;
		},
	): Promise<OrchestratorJobRecord | null> {
		const nowIso = new Date().toISOString();
		const isTrueTerminal = phase !== "waiting_batch";
		await this.client.execute({
			sql: `UPDATE orchestrator_jobs
			      SET phase = ?,
			          worker_id = NULL,
			          worker_pid = NULL,
			          next_retry_at = NULL,
			          status_json = COALESCE(?, status_json),
			          error = ?,
			          last_exit_code = COALESCE(?, last_exit_code),
			          last_exit_signal = COALESCE(?, last_exit_signal),
			          updated_at = ?,
			          finished_at = CASE WHEN ? = 1 THEN COALESCE(finished_at, ?) ELSE NULL END
			      WHERE job_id = ?`,
			args: [
				phase,
				details?.statusJson !== undefined
					? JSON.stringify(details.statusJson)
					: null,
				details?.error ?? null,
				details?.exitCode ?? null,
				details?.exitSignal ?? null,
				nowIso,
				isTrueTerminal ? 1 : 0,
				nowIso,
				jobId,
			],
		});
		return this.getJobWithSpec(jobId);
	}
}
