/**
 * SQLite repository over `orchestrator_jobs` (`JobStore`).
 *
 * Implements:
 * - Deterministic `lock_key` mutex exclusion & duplicate `batch_sync` / `checkpoint_retry` coalescing
 * - Priority tiers (`hitl_resume: 30`, `batch_sync: 25`, `checkpoint_retry/smoke: 15`, `full/matrix: 0`)
 * - Monotonic Temporal fencing tokens (`attempt_seq`) with write-side OCC
 * - Kubernetes `spec_generation` / `observed_generation` desired-state updates (Reconciler owns `phase`)
 * - Equal-jitter exponential `CrashLoopBackOff` + non-destructive `network_wait` hold
 * - Fixed 60s healthy-window crash counter reset (`awakeDuration >= windowMs && lastProgressAt >= spawnedAt`)
 */
import { randomUUID } from "node:crypto";
import { computeJitteredBackoffMs } from "@aqven/core";
import type {
	OrchestratorDesiredState,
	OrchestratorJobKind,
	OrchestratorJobPhase,
} from "@aqven/db/enums";
import type { OrchestratorJobSummary } from "@aqven/shared";
import type { Client } from "@libsql/client";
import { ControllerTransportError, NonRetryableJobError } from "../errors";
import {
	type OrchestratorJobSpec,
	orchestratorJobSpecSchema,
} from "../ports/controller-port";

export const DEFAULT_MAX_CRASHES = 8;
export const DEFAULT_BACKOFF_BASE_MS = 3_000;
export const DEFAULT_BACKOFF_CAP_MS = 300_000;
export const DEFAULT_NETWORK_WAIT_BASE_MS = 5_000;
export const DEFAULT_NETWORK_WAIT_CAP_MS = 60_000;
export const DEFAULT_MAX_NETWORK_OUTAGE_MS = 3 * 60 * 60_000;
export const HEALTHY_CRASH_RESET_WINDOW_MS = 60_000;

export const JOB_PRIORITY_TIERS = {
	hitlResume: 30,
	batchSync: 25,
	checkpointRetry: 15,
	smoke: 15,
	fullOrMatrix: 0,
} as const;

export const TERMINAL_JOB_PHASES: ReadonlySet<OrchestratorJobPhase> =
	new Set<OrchestratorJobPhase>(["succeeded", "failed", "cancelled"]);

export const ACTIVE_JOB_PHASES: readonly OrchestratorJobPhase[] = [
	"pending",
	"spawning",
	"running",
	"paused",
	"waiting_batch",
	"waiting_children",
	"network_wait",
	"crash_loop_backoff",
];

export interface OrchestratorJobRecord extends OrchestratorJobSummary {
	priority: number;
	lockKey: string | null;
	attemptSeq: number;
	specGeneration: number;
	observedGeneration: number;
	spawnedAt: string | null;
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
	lockKey?: string | null;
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
		case "batch_sync":
			return spec.pipelineRunId ?? spec.batchJobId ?? "workspace_batches";
	}
}

export function deriveDefaultJobPriority(spec: OrchestratorJobSpec): number {
	switch (spec.kind) {
		case "hitl_resume":
			return JOB_PRIORITY_TIERS.hitlResume;
		case "batch_sync":
			return JOB_PRIORITY_TIERS.batchSync;
		case "checkpoint_retry":
			return JOB_PRIORITY_TIERS.checkpointRetry;
		case "probe_run":
		case "pipeline_run":
		case "pipeline_item_stage":
			return spec.runKind === "smoke"
				? JOB_PRIORITY_TIERS.smoke
				: JOB_PRIORITY_TIERS.fullOrMatrix;
		case "matrix_run":
			return JOB_PRIORITY_TIERS.fullOrMatrix;
	}
}

export function deriveJobLockKey(params: {
	spec: OrchestratorJobSpec;
	pipelineRunId?: string | null;
	runId?: string | null;
	matrixId?: string | null;
}): string | null {
	const { spec } = params;
	if (spec.kind === "batch_sync") {
		const scope =
			spec.pipelineRunId ?? params.pipelineRunId ?? spec.batchJobId ?? "global";
		return `batch_sync:${scope}`;
	}

	const pipeId =
		params.pipelineRunId ??
		(spec.kind === "pipeline_item_stage"
			? spec.pipelineRunId
			: spec.kind === "pipeline_run"
				? (spec.resumePipelineRunId ?? null)
				: spec.kind === "hitl_resume" && spec.targetType === "pipeline_run"
					? spec.targetId
					: spec.kind === "checkpoint_retry" &&
							spec.targetType === "pipeline_retry"
						? spec.targetId
						: null);
	if (pipeId) {
		return `pipeline_run:${pipeId}`;
	}

	const matrixId =
		params.matrixId ??
		(spec.kind === "matrix_run"
			? spec.matrixId
			: spec.kind === "probe_run"
				? (spec.matrixId ?? null)
				: null);
	if (matrixId) {
		return `matrix:${matrixId}`;
	}

	const runId =
		params.runId ??
		(spec.kind === "hitl_resume" && spec.targetType === "run"
			? spec.targetId
			: spec.kind === "checkpoint_retry" &&
					(spec.targetType === "run_restart" ||
						spec.targetType === "run_replay")
				? spec.targetId
				: null);
	if (runId) {
		return `run:${runId}`;
	}

	return null;
}

export function computeCrashBackoffMs(
	crashCount: number,
	baseMs = DEFAULT_BACKOFF_BASE_MS,
	capMs = DEFAULT_BACKOFF_CAP_MS,
): number {
	return computeJitteredBackoffMs(crashCount, {
		baseMs,
		maxMs: capMs,
		factor: 2,
		jitterRatio: 0.5,
	});
}

function toSummary(record: OrchestratorJobRecord): OrchestratorJobSummary {
	return {
		jobId: record.jobId,
		parentJobId: record.parentJobId,
		kind: record.kind,
		desiredState: record.desiredState,
		targetId: record.targetId,
		expectedHash: record.expectedHash,
		lockKey: record.lockKey,
		attemptSeq: record.attemptSeq,
		specGeneration: record.specGeneration,
		observedGeneration: record.observedGeneration,
		phase: record.phase,
		runId: record.runId,
		matrixId: record.matrixId,
		pipelineRunId: record.pipelineRunId,
		itemKey: record.itemKey,
		stageId: record.stageId,
		workerPid: record.workerPid,
		workerGeneration: record.workerGeneration,
		heartbeatAt: record.heartbeatAt,
		lastProgressAt: record.lastProgressAt,
		spawnedAt: record.spawnedAt,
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
		lockKey: row.lock_key != null ? String(row.lock_key) : null,
		attemptSeq: Number(row.attempt_seq ?? 0),
		specGeneration: Number(row.spec_generation ?? 1),
		observedGeneration: Number(row.observed_generation ?? 0),
		spawnedAt: row.spawned_at != null ? String(row.spawned_at) : null,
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

interface NetworkWaitMeta {
	networkAttempts?: number;
	networkOutageStartedAt?: string;
}

function readNetworkMeta(statusJson: unknown): NetworkWaitMeta {
	if (
		!statusJson ||
		typeof statusJson !== "object" ||
		Array.isArray(statusJson)
	) {
		return {};
	}
	const rec = statusJson as Record<string, unknown>;
	return {
		...(typeof rec._networkAttempts === "number"
			? { networkAttempts: rec._networkAttempts }
			: {}),
		...(typeof rec._networkOutageStartedAt === "string"
			? { networkOutageStartedAt: rec._networkOutageStartedAt }
			: {}),
	};
}

function writeNetworkMeta(
	statusJson: unknown,
	meta: { networkAttempts: number; networkOutageStartedAt: string } | null,
): string | null {
	const base =
		statusJson && typeof statusJson === "object" && !Array.isArray(statusJson)
			? { ...(statusJson as Record<string, unknown>) }
			: {};
	if (meta === null) {
		const {
			_networkAttempts: _dropAttempts,
			_networkOutageStartedAt: _dropStarted,
			...rest
		} = base;
		return Object.keys(rest).length > 0 ? JSON.stringify(rest) : null;
	}
	base._networkAttempts = meta.networkAttempts;
	base._networkOutageStartedAt = meta.networkOutageStartedAt;
	return JSON.stringify(base);
}

export class JobStore {
	constructor(private readonly client: Client) {}

	async createJob(input: CreateJobInput): Promise<OrchestratorJobRecord> {
		const validatedSpec = orchestratorJobSpecSchema.parse(input.spec);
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
		const runId = input.runId ?? null;
		const priority = input.priority ?? deriveDefaultJobPriority(validatedSpec);
		const lockKey =
			input.lockKey !== undefined
				? input.lockKey
				: deriveJobLockKey({
						spec: validatedSpec,
						pipelineRunId,
						runId,
						matrixId,
					});

		// Coalesce duplicate active (`pending` / `spawning` / `running` / backoff) `batch_sync`
		// or identical-spec `checkpoint_retry` jobs with the same `lock_key` to prevent stampeding pods.
		// NEVER coalesce against `waiting_batch`, `waiting_children`, or `paused` jobs whose worker has
		// already detached — otherwise new failed/orphaned items cannot enqueue a fresh retry pass.
		const serializedSpec = JSON.stringify(validatedSpec);
		if (
			lockKey !== null &&
			(validatedSpec.kind === "batch_sync" ||
				validatedSpec.kind === "checkpoint_retry")
		) {
			const existingRes =
				validatedSpec.kind === "checkpoint_retry"
					? await this.client.execute({
							sql: `SELECT * FROM orchestrator_jobs
							      WHERE kind = ?
							        AND lock_key = ?
							        AND spec_json = ?
							        AND desired_state != 'cancelled'
							        AND phase IN ('pending', 'spawning', 'running', 'network_wait', 'crash_loop_backoff')
							      ORDER BY created_at DESC, rowid DESC
							      LIMIT 1`,
							args: [validatedSpec.kind, lockKey, serializedSpec],
						})
					: await this.client.execute({
							sql: `SELECT * FROM orchestrator_jobs
							      WHERE kind = ?
							        AND lock_key = ?
							        AND desired_state != 'cancelled'
							        AND phase IN ('pending', 'spawning', 'running', 'network_wait', 'crash_loop_backoff')
							      ORDER BY created_at DESC, rowid DESC
							      LIMIT 1`,
							args: [validatedSpec.kind, lockKey],
						});
			const existingRow = existingRes.rows[0] as
				| Record<string, unknown>
				| undefined;
			if (existingRow) {
				return mapJobRow(existingRow);
			}
		}

		// Supersede older detached `waiting_batch` `checkpoint_retry` shells on the same `lock_key`
		// so a campaign never accumulates multiple dormant `waiting_batch` retry rows in `/system`.
		if (
			lockKey !== null &&
			(validatedSpec.kind === "checkpoint_retry" ||
				validatedSpec.kind === "pipeline_run")
		) {
			await this.client.execute({
				sql: `UPDATE orchestrator_jobs
				      SET phase = 'succeeded',
				          observed_generation = spec_generation,
				          finished_at = COALESCE(finished_at, ?),
				          updated_at = ?
				      WHERE kind = 'checkpoint_retry'
				        AND lock_key = ?
				        AND phase = 'waiting_batch'`,
				args: [nowIso, nowIso, lockKey],
			});
		}

		const jobId = input.jobId ?? randomUUID();
		await this.client.execute({
			sql: `INSERT INTO orchestrator_jobs (
			        job_id, parent_job_id, kind, desired_state, target_id,
			        expected_hash, priority, max_crashes, spec_json, phase,
			        run_id, matrix_id, pipeline_run_id, item_key, stage_id,
			        lock_key, attempt_seq, spec_generation, observed_generation,
			        created_at, updated_at
			      ) VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, 0, 1, 0, ?, ?)`,
			args: [
				jobId,
				input.parentJobId ?? null,
				validatedSpec.kind,
				targetId,
				input.expectedHash ?? null,
				priority,
				input.maxCrashes ?? DEFAULT_MAX_CRASHES,
				serializedSpec,
				runId,
				matrixId,
				pipelineRunId,
				input.itemKey ?? null,
				input.stageId ?? null,
				lockKey,
				nowIso,
				nowIso,
			],
		});

		const created = await this.getJobWithSpec(jobId);
		if (!created) {
			throw new ControllerTransportError(
				`Failed to read created orchestrator_job ${jobId}`,
			);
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
			throw new ControllerTransportError(
				`Ambiguous orchestrator job prefix "${trimmed}"`,
			);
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
		lockKey?: string;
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
			clauses.push("(matrix_id = ? OR substr(matrix_id, 1, ?) = ?)");
			args.push(filter.matrixId, filter.matrixId.length, filter.matrixId);
		}
		if (filter?.parentJobId) {
			clauses.push("parent_job_id = ?");
			args.push(filter.parentJobId);
		}
		if (filter?.lockKey) {
			clauses.push("lock_key = ?");
			args.push(filter.lockKey);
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

	/**
	 * Pure Kubernetes `spec` mutation: increments `spec_generation` and updates
	 * `desired_state` across ALL jobs associated with the target (including terminal
	 * parent `pipeline_run` jobs and joined `runs` for `matrix_run` / pipeline items).
	 *
	 * Never mutates `phase` directly — `Reconciler` owns all `phase` transitions,
	 * target/batch settlement, `observed_generation = spec_generation`, and SSE broadcasts.
	 */
	async updateDesiredState(
		idOrTargetId: string,
		desiredState: OrchestratorDesiredState,
		options?: {
			byRunId?: boolean;
			byPipelineRunId?: boolean;
			byMatrixId?: boolean;
		},
	): Promise<{ updatedJobIds: string[] }> {
		const trimmed = idOrTargetId.trim();
		if (!trimmed) return { updatedJobIds: [] };

		const rootIdSet = new Set<string>();
		const matchedPipelineRunIds = new Set<string>();
		const matchedMatrixIds = new Set<string>();

		if (options?.byRunId) {
			const directRows = await this.client.execute({
				sql: `SELECT job_id, pipeline_run_id, matrix_id
				      FROM orchestrator_jobs
				      WHERE run_id = ? OR substr(run_id, 1, ?) = ?
				         OR lock_key = ?`,
				args: [trimmed, trimmed.length, trimmed, `run:${trimmed}`],
			});
			for (const r of directRows.rows) {
				rootIdSet.add(String(r.job_id));
				if (r.pipeline_run_id != null) {
					matchedPipelineRunIds.add(String(r.pipeline_run_id));
				}
				if (r.matrix_id != null) {
					matchedMatrixIds.add(String(r.matrix_id));
				}
			}

			// Join `runs` so pausing/stopping a `matrix_run` repeat or pipeline item run finds its job
			try {
				const runRows = await this.client.execute({
					sql: `SELECT run_id, matrix_id, pipeline_run_id
					      FROM runs
					      WHERE run_id = ? OR substr(run_id, 1, ?) = ?`,
					args: [trimmed, trimmed.length, trimmed],
				});
				for (const rr of runRows.rows) {
					const rId = String(rr.run_id ?? "");
					if (rId) {
						const byFullRun = await this.client.execute({
							sql: "SELECT job_id FROM orchestrator_jobs WHERE run_id = ? OR lock_key = ?",
							args: [rId, `run:${rId}`],
						});
						for (const j of byFullRun.rows) rootIdSet.add(String(j.job_id));
					}
					if (rr.matrix_id != null && String(rr.matrix_id).length > 0) {
						matchedMatrixIds.add(String(rr.matrix_id));
					}
					if (
						rr.pipeline_run_id != null &&
						String(rr.pipeline_run_id).length > 0
					) {
						matchedPipelineRunIds.add(String(rr.pipeline_run_id));
					}
				}
			} catch {
				// Minimal DB without `runs` table
			}
		} else if (options?.byMatrixId) {
			const directRows = await this.client.execute({
				sql: `SELECT job_id, matrix_id FROM orchestrator_jobs
				      WHERE matrix_id = ? OR substr(matrix_id, 1, ?) = ?
				         OR lock_key = ?`,
				args: [trimmed, trimmed.length, trimmed, `matrix:${trimmed}`],
			});
			for (const r of directRows.rows) {
				rootIdSet.add(String(r.job_id));
				if (r.matrix_id != null) matchedMatrixIds.add(String(r.matrix_id));
			}
			try {
				const joined = await this.client.execute({
					sql: `SELECT DISTINCT o.job_id, r.matrix_id
					      FROM runs r
					      JOIN orchestrator_jobs o
					        ON o.run_id = r.run_id OR o.matrix_id = r.matrix_id
					      WHERE r.matrix_id = ? OR substr(r.matrix_id, 1, ?) = ?`,
					args: [trimmed, trimmed.length, trimmed],
				});
				for (const r of joined.rows) {
					rootIdSet.add(String(r.job_id));
					if (r.matrix_id != null) matchedMatrixIds.add(String(r.matrix_id));
				}
			} catch {
				// Minimal DB without `runs` table
			}
		} else if (options?.byPipelineRunId) {
			const directRows = await this.client.execute({
				sql: `SELECT job_id, pipeline_run_id FROM orchestrator_jobs
				      WHERE pipeline_run_id = ? OR substr(pipeline_run_id, 1, ?) = ?
				         OR lock_key = ?`,
				args: [trimmed, trimmed.length, trimmed, `pipeline_run:${trimmed}`],
			});
			for (const r of directRows.rows) {
				rootIdSet.add(String(r.job_id));
				if (r.pipeline_run_id != null) {
					matchedPipelineRunIds.add(String(r.pipeline_run_id));
				}
			}
			try {
				const prRows = await this.client.execute({
					sql: `SELECT pipeline_run_id FROM pipeline_runs
					      WHERE pipeline_run_id = ? OR substr(pipeline_run_id, 1, ?) = ?`,
					args: [trimmed, trimmed.length, trimmed],
				});
				for (const pr of prRows.rows) {
					if (pr.pipeline_run_id != null) {
						matchedPipelineRunIds.add(String(pr.pipeline_run_id));
					}
				}
			} catch {
				// Minimal DB without `pipeline_runs` table
			}
		} else {
			const found = await this.getJobWithSpec(trimmed);
			if (found) {
				rootIdSet.add(found.jobId);
				if (found.pipelineRunId) {
					matchedPipelineRunIds.add(found.pipelineRunId);
				}
				if (found.matrixId) {
					matchedMatrixIds.add(found.matrixId);
				}
			}
		}

		// Expand all sibling/parent/child jobs sharing matched `pipeline_run_id` or `matrix_id`
		for (const pipeId of matchedPipelineRunIds) {
			const sibs = await this.client.execute({
				sql: `SELECT job_id FROM orchestrator_jobs
				      WHERE pipeline_run_id = ? OR lock_key = ?`,
				args: [pipeId, `pipeline_run:${pipeId}`],
			});
			for (const s of sibs.rows) rootIdSet.add(String(s.job_id));
		}
		for (const matId of matchedMatrixIds) {
			const sibs = await this.client.execute({
				sql: `SELECT job_id FROM orchestrator_jobs
				      WHERE matrix_id = ? OR lock_key = ?`,
				args: [matId, `matrix:${matId}`],
			});
			for (const s of sibs.rows) rootIdSet.add(String(s.job_id));
		}

		const rootIds = [...rootIdSet];
		if (rootIds.length === 0) return { updatedJobIds: [] };

		// Cascade recursively across child jobs via recursive CTE.
		const placeholders = rootIds.map(() => "?").join(", ");
		const treeRes = await this.client.execute({
			sql: `WITH RECURSIVE tree(job_id) AS (
			        SELECT job_id FROM orchestrator_jobs WHERE job_id IN (${placeholders})
			        UNION
			        SELECT c.job_id FROM orchestrator_jobs c
			        JOIN tree t ON c.parent_job_id = t.job_id
			      )
			      SELECT o.job_id, o.phase
			      FROM orchestrator_jobs o
			      JOIN tree t ON t.job_id = o.job_id`,
			args: rootIds,
		});

		const nowIso = new Date().toISOString();
		const activeUpdatedIds: string[] = [];
		const allUpdatedIds: string[] = [];

		for (const row of treeRes.rows) {
			const jobId = String(row.job_id);
			const phase = String(row.phase) as OrchestratorJobPhase;

			// Always update `desired_state` and bump `spec_generation` across all matching
			// jobs (including terminal parent `pipeline_run` jobs so zombie orphan sweeps
			// never read an older `'running'` desired_state). NEVER mutate `phase` here!
			await this.client.execute({
				sql: `UPDATE orchestrator_jobs
				      SET desired_state = ?,
				          spec_generation = COALESCE(spec_generation, 1) + 1,
				          updated_at = ?
				      WHERE job_id = ?`,
				args: [desiredState, nowIso, jobId],
			});
			allUpdatedIds.push(jobId);
			if (!TERMINAL_JOB_PHASES.has(phase)) {
				activeUpdatedIds.push(jobId);
			}
		}

		return {
			updatedJobIds:
				activeUpdatedIds.length > 0 ? activeUpdatedIds : allUpdatedIds,
		};
	}

	async acknowledgeObservedGeneration(
		jobId: string,
		observedGeneration: number,
	): Promise<void> {
		const nowIso = new Date().toISOString();
		await this.client.execute({
			sql: `UPDATE orchestrator_jobs
			      SET observed_generation = CASE
			            WHEN COALESCE(observed_generation, 0) < ? THEN ?
			            ELSE observed_generation
			          END,
			          updated_at = ?
			      WHERE job_id = ?`,
			args: [observedGeneration, observedGeneration, nowIso, jobId],
		});
	}

	async retryJob(jobIdOrPrefix: string): Promise<OrchestratorJobRecord> {
		const job = await this.getJobWithSpec(jobIdOrPrefix);
		if (!job) {
			throw new NonRetryableJobError(
				"not_found",
				`Orchestrator job "${jobIdOrPrefix}" not found`,
			);
		}
		if (
			job.phase === "running" ||
			job.phase === "spawning" ||
			job.phase === "succeeded"
		) {
			throw new NonRetryableJobError(
				"retry_conflict",
				`Job "${job.jobId}" cannot be retried while in phase "${job.phase}"`,
			);
		}

		const nowIso = new Date().toISOString();
		const cleanedStatusJson = writeNetworkMeta(job.statusJson, null);
		await this.client.execute({
			sql: `UPDATE orchestrator_jobs
			      SET phase = 'pending',
			          desired_state = 'running',
			          crash_count = 0,
			          next_retry_at = NULL,
			          error = NULL,
			          status_json = ?,
			          worker_id = NULL,
			          worker_pid = NULL,
			          finished_at = NULL,
			          spec_generation = COALESCE(spec_generation, 1) + 1,
			          updated_at = ?
			      WHERE job_id = ?`,
			args: [cleanedStatusJson, nowIso, job.jobId],
		});

		if (job.pipelineRunId) {
			await this.client.execute({
				sql: `UPDATE orchestrator_jobs
				      SET desired_state = 'running',
				          spec_generation = COALESCE(spec_generation, 1) + 1,
				          updated_at = ?
				      WHERE pipeline_run_id = ? AND job_id != ?`,
				args: [nowIso, job.pipelineRunId, job.jobId],
			});
		}

		const updated = await this.getJobWithSpec(job.jobId);
		if (!updated) {
			throw new ControllerTransportError(
				`Failed to read retried orchestrator_job ${job.jobId}`,
			);
		}
		return updated;
	}

	async claimPendingJobs(
		limit: number,
		leaseEpoch: number,
		nowMs = Date.now(),
	): Promise<OrchestratorJobRecord[]> {
		if (limit <= 0) return [];
		const nowIso = new Date(nowMs).toISOString();
		const candidatesRes = await this.client.execute({
			sql: `SELECT o.job_id, o.phase, o.lock_key
			      FROM orchestrator_jobs o
			      WHERE o.desired_state = 'running'
			        AND (
			          o.phase = 'pending'
			          OR (
			            o.phase IN ('crash_loop_backoff', 'network_wait')
			            AND (o.next_retry_at IS NULL OR o.next_retry_at <= ?)
			          )
			        )
			        AND (
			          o.lock_key IS NULL
			          OR NOT EXISTS (
			            SELECT 1 FROM orchestrator_jobs active
			            WHERE active.lock_key = o.lock_key
			              AND active.job_id != o.job_id
			              AND active.phase IN ('spawning', 'running')
			          )
			        )
			      ORDER BY o.priority DESC, o.created_at ASC
			      LIMIT ?`,
			args: [nowIso, Math.max(limit * 3, limit)],
		});

		const claimed: OrchestratorJobRecord[] = [];
		const claimedLockKeys = new Set<string>();

		for (const row of candidatesRes.rows) {
			if (claimed.length >= limit) break;
			const jobId = String(row.job_id);
			const observedPhase = String(row.phase);
			const lockKey = row.lock_key != null ? String(row.lock_key) : null;
			if (lockKey && claimedLockKeys.has(lockKey)) {
				continue;
			}

			const updated = await this.client.execute({
				sql: `UPDATE orchestrator_jobs
				      SET phase = 'spawning',
				          lease_epoch = ?,
				          next_retry_at = NULL,
				          updated_at = ?,
				          started_at = COALESCE(started_at, ?)
				      WHERE job_id = ?
				        AND phase = ?
				        AND desired_state = 'running'
				        AND (
				          lock_key IS NULL
				          OR NOT EXISTS (
				            SELECT 1 FROM orchestrator_jobs active
				            WHERE active.lock_key = orchestrator_jobs.lock_key
				              AND active.job_id != orchestrator_jobs.job_id
				              AND active.phase IN ('spawning', 'running')
				          )
				        )`,
				args: [leaseEpoch, nowIso, nowIso, jobId, observedPhase],
			});
			if (updated.rowsAffected === 1) {
				if (lockKey) claimedLockKeys.add(lockKey);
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
			attemptSeq?: number;
		},
	): Promise<OrchestratorJobRecord | null> {
		const nowIso = new Date().toISOString();
		await this.client.execute({
			sql: `UPDATE orchestrator_jobs
			      SET phase = 'running',
			          attempt_seq = COALESCE(?, COALESCE(attempt_seq, 0) + 1),
			          spawned_at = ?,
			          worker_id = ?,
			          worker_pid = ?,
			          worker_generation = ?,
			          lease_epoch = ?,
			          heartbeat_at = ?,
			          last_progress_at = NULL,
			          updated_at = ?,
			          started_at = COALESCE(started_at, ?)
			      WHERE job_id = ?`,
			args: [
				worker.attemptSeq ?? null,
				nowIso,
				worker.workerId,
				worker.workerPid,
				worker.workerGeneration,
				worker.leaseEpoch,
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
			attemptSeq?: number | null;
			progressMade?: boolean;
			nowMs?: number;
			healthyResetWindowMs?: number;
		},
	): Promise<{ accepted: boolean }> {
		const nowMs = options?.nowMs ?? Date.now();
		const nowIso = new Date(nowMs).toISOString();
		const resetWindowMs =
			options?.healthyResetWindowMs ?? HEALTHY_CRASH_RESET_WINDOW_MS;
		const expectedSeq = options?.attemptSeq ?? null;

		const updated = await this.client.execute({
			sql: `UPDATE orchestrator_jobs
			      SET heartbeat_at = ?,
			          last_progress_at = CASE WHEN ? = 1 THEN ? ELSE last_progress_at END,
			          updated_at = ?
			      WHERE job_id = ?
			        AND worker_id = ?
			        AND (attempt_seq = ? OR ? IS NULL)`,
			args: [
				nowIso,
				options?.progressMade ? 1 : 0,
				nowIso,
				nowIso,
				jobId,
				workerId,
				expectedSeq,
				expectedSeq,
			],
		});

		if (updated.rowsAffected === 0) {
			return { accepted: false };
		}

		await this.resetCrashCountAfterHealthyWindow(jobId, nowMs, resetWindowMs);
		return { accepted: true };
	}

	async resetCrashCountAfterHealthyWindow(
		jobId: string,
		nowMs = Date.now(),
		windowMs = HEALTHY_CRASH_RESET_WINDOW_MS,
	): Promise<boolean> {
		const current = await this.getJobWithSpec(jobId);
		if (!current || current.phase !== "running") {
			return false;
		}
		const hasNetworkMeta =
			readNetworkMeta(current.statusJson).networkAttempts !== undefined;
		if (current.crashCount <= 0 && !hasNetworkMeta) {
			return false;
		}

		const spawnAnchor = current.spawnedAt ?? current.startedAt;
		if (!spawnAnchor || current.lastProgressAt == null) {
			return false;
		}
		const spawnMs = Date.parse(spawnAnchor);
		const progressMs = Date.parse(current.lastProgressAt);
		if (
			!Number.isFinite(spawnMs) ||
			!Number.isFinite(progressMs) ||
			nowMs - spawnMs < windowMs ||
			progressMs < spawnMs
		) {
			return false;
		}

		const nowIso = new Date(nowMs).toISOString();
		const cleanedStatusJson = hasNetworkMeta
			? writeNetworkMeta(current.statusJson, null)
			: current.statusJson !== null
				? JSON.stringify(current.statusJson)
				: null;
		const res = await this.client.execute({
			sql: `UPDATE orchestrator_jobs
			      SET crash_count = 0,
			          status_json = ?,
			          updated_at = ?
			      WHERE job_id = ? AND phase = 'running'`,
			args: [cleanedStatusJson, nowIso, jobId],
		});
		return res.rowsAffected === 1 && current.crashCount > 0;
	}

	async bindRunIdentifiers(
		jobId: string,
		ids: {
			runId?: string;
			pipelineRunId?: string;
			matrixId?: string;
			attemptSeq?: number | null;
		},
	): Promise<OrchestratorJobRecord | null> {
		const current = await this.getJobWithSpec(jobId);
		if (!current) return null;
		const expectedSeq = ids.attemptSeq ?? null;
		if (expectedSeq !== null && current.attemptSeq !== expectedSeq) {
			return null;
		}

		const nextRunId = ids.runId ?? current.runId;
		const nextPipelineRunId = ids.pipelineRunId ?? current.pipelineRunId;
		const nextMatrixId = ids.matrixId ?? current.matrixId;
		const nextLockKey = deriveJobLockKey({
			spec: current.spec,
			pipelineRunId: nextPipelineRunId,
			runId: nextRunId,
			matrixId: nextMatrixId,
		});

		const nowIso = new Date().toISOString();
		await this.client.execute({
			sql: `UPDATE orchestrator_jobs
			      SET run_id = COALESCE(?, run_id),
			          pipeline_run_id = COALESCE(?, pipeline_run_id),
			          matrix_id = COALESCE(?, matrix_id),
			          lock_key = COALESCE(?, lock_key),
			          last_progress_at = ?,
			          updated_at = ?
			      WHERE job_id = ?
			        AND (attempt_seq = ? OR ? IS NULL)`,
			args: [
				ids.runId ?? null,
				ids.pipelineRunId ?? null,
				ids.matrixId ?? null,
				nextLockKey,
				nowIso,
				nowIso,
				jobId,
				expectedSeq,
				expectedSeq,
			],
		});
		return this.getJobWithSpec(jobId);
	}

	async setPhase(
		jobId: string,
		phase: OrchestratorJobPhase,
		options?: { observedGeneration?: number },
	): Promise<OrchestratorJobRecord | null> {
		const nowIso = new Date().toISOString();
		if (options?.observedGeneration !== undefined) {
			await this.client.execute({
				sql: `UPDATE orchestrator_jobs
				      SET phase = ?,
				          observed_generation = CASE
				            WHEN COALESCE(observed_generation, 0) < ? THEN ?
				            ELSE observed_generation
				          END,
				          updated_at = ?
				      WHERE job_id = ?`,
				args: [
					phase,
					options.observedGeneration,
					options.observedGeneration,
					nowIso,
					jobId,
				],
			});
		} else {
			await this.client.execute({
				sql: `UPDATE orchestrator_jobs
				      SET phase = ?,
				          updated_at = ?
				      WHERE job_id = ?`,
				args: [phase, nowIso, jobId],
			});
		}
		return this.getJobWithSpec(jobId);
	}

	/**
	 * Non-destructive `network_wait` hold for transient DNS, socket, timeout,
	 * rate-limit, and upstream 5xx outages. Uses equal-jitter exponential backoff
	 * (`5s..60s` cap, up to `maxNetworkOutageMs = 3h`) WITHOUT incrementing
	 * `crash_count` toward `max_crashes`.
	 */
	async transitionToNetworkWait(
		jobId: string,
		info: {
			exitCode: number | null;
			exitSignal: string | null;
			reason: string;
			attemptSeq?: number | null;
			nowMs?: number;
			baseBackoffMs?: number;
			maxBackoffMs?: number;
			maxOutageMs?: number;
		},
	): Promise<{
		fenced: boolean;
		exhausted: boolean;
		networkAttempts: number;
		backoffMs: number;
		job: OrchestratorJobRecord | null;
	}> {
		const current = await this.getJobWithSpec(jobId);
		if (!current) {
			return {
				fenced: false,
				exhausted: true,
				networkAttempts: 0,
				backoffMs: 0,
				job: null,
			};
		}
		const expectedSeq = info.attemptSeq ?? null;
		if (expectedSeq !== null && current.attemptSeq !== expectedSeq) {
			return {
				fenced: true,
				exhausted: false,
				networkAttempts: 0,
				backoffMs: 0,
				job: current,
			};
		}

		const nowMs = info.nowMs ?? Date.now();
		const nowIso = new Date(nowMs).toISOString();
		const prevMeta = readNetworkMeta(current.statusJson);
		const networkAttempts = (prevMeta.networkAttempts ?? 0) + 1;
		const outageStartedIso = prevMeta.networkOutageStartedAt ?? nowIso;
		const outageStartedMs = Date.parse(outageStartedIso);
		const maxOutageMs = info.maxOutageMs ?? DEFAULT_MAX_NETWORK_OUTAGE_MS;

		if (
			Number.isFinite(outageStartedMs) &&
			nowMs - outageStartedMs > maxOutageMs
		) {
			return {
				fenced: false,
				exhausted: true,
				networkAttempts,
				backoffMs: 0,
				job: current,
			};
		}

		const backoffMs = computeJitteredBackoffMs(networkAttempts, {
			baseMs: info.baseBackoffMs ?? DEFAULT_NETWORK_WAIT_BASE_MS,
			maxMs: info.maxBackoffMs ?? DEFAULT_NETWORK_WAIT_CAP_MS,
		});
		const nextRetryAt = new Date(nowMs + backoffMs).toISOString();
		const nextStatusJson = writeNetworkMeta(current.statusJson, {
			networkAttempts,
			networkOutageStartedAt: outageStartedIso,
		});

		const updated = await this.client.execute({
			sql: `UPDATE orchestrator_jobs
			      SET phase = 'network_wait',
			          next_retry_at = ?,
			          worker_id = NULL,
			          worker_pid = NULL,
			          last_exit_code = ?,
			          last_exit_signal = ?,
			          error = ?,
			          status_json = ?,
			          updated_at = ?
			      WHERE job_id = ?
			        AND (attempt_seq = ? OR ? IS NULL)`,
			args: [
				nextRetryAt,
				info.exitCode,
				info.exitSignal,
				info.reason,
				nextStatusJson,
				nowIso,
				jobId,
				expectedSeq,
				expectedSeq,
			],
		});

		if (updated.rowsAffected === 0) {
			return {
				fenced: true,
				exhausted: false,
				networkAttempts,
				backoffMs: 0,
				job: await this.getJobWithSpec(jobId),
			};
		}

		return {
			fenced: false,
			exhausted: false,
			networkAttempts,
			backoffMs,
			job: await this.getJobWithSpec(jobId),
		};
	}

	async transitionToCrashBackoff(
		jobId: string,
		info: {
			exitCode: number | null;
			exitSignal: string | null;
			reason: string;
			attemptSeq?: number | null;
			nowMs?: number;
			baseBackoffMs?: number;
			maxBackoffMs?: number;
		},
	): Promise<{
		fenced: boolean;
		exhausted: boolean;
		crashCount: number;
		backoffMs: number;
		job: OrchestratorJobRecord | null;
	}> {
		const current = await this.getJobWithSpec(jobId);
		if (!current) {
			return {
				fenced: false,
				exhausted: true,
				crashCount: 0,
				backoffMs: 0,
				job: null,
			};
		}
		const expectedSeq = info.attemptSeq ?? null;
		if (expectedSeq !== null && current.attemptSeq !== expectedSeq) {
			return {
				fenced: true,
				exhausted: false,
				crashCount: current.crashCount,
				backoffMs: 0,
				job: current,
			};
		}

		const crashCount = current.crashCount + 1;
		const nowMs = info.nowMs ?? Date.now();
		const nowIso = new Date(nowMs).toISOString();

		if (crashCount > current.maxCrashes) {
			const updated = await this.client.execute({
				sql: `UPDATE orchestrator_jobs
				      SET crash_count = ?,
				          worker_id = NULL,
				          worker_pid = NULL,
				          last_exit_code = ?,
				          last_exit_signal = ?,
				          error = ?,
				          updated_at = ?
				      WHERE job_id = ?
				        AND (attempt_seq = ? OR ? IS NULL)`,
				args: [
					crashCount,
					info.exitCode,
					info.exitSignal,
					info.reason,
					nowIso,
					jobId,
					expectedSeq,
					expectedSeq,
				],
			});
			if (updated.rowsAffected === 0) {
				return {
					fenced: true,
					exhausted: false,
					crashCount: current.crashCount,
					backoffMs: 0,
					job: await this.getJobWithSpec(jobId),
				};
			}
			return {
				fenced: false,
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

		const updated = await this.client.execute({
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
			      WHERE job_id = ?
			        AND (attempt_seq = ? OR ? IS NULL)`,
			args: [
				crashCount,
				nextRetryAt,
				info.exitCode,
				info.exitSignal,
				info.reason,
				nowIso,
				jobId,
				expectedSeq,
				expectedSeq,
			],
		});

		if (updated.rowsAffected === 0) {
			return {
				fenced: true,
				exhausted: false,
				crashCount: current.crashCount,
				backoffMs: 0,
				job: await this.getJobWithSpec(jobId),
			};
		}

		return {
			fenced: false,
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
			attemptSeq?: number | null;
			observedGeneration?: number;
			error?: string | null;
			statusJson?: unknown;
			exitCode?: number | null;
			exitSignal?: string | null;
		},
	): Promise<OrchestratorJobRecord | null> {
		const nowIso = new Date().toISOString();
		const isTrueTerminal = phase !== "waiting_batch";
		const expectedSeq = details?.attemptSeq ?? null;
		const obsGen = details?.observedGeneration ?? null;
		const updated = await this.client.execute({
			sql: `UPDATE orchestrator_jobs
			      SET phase = ?,
			          worker_id = NULL,
			          worker_pid = NULL,
			          next_retry_at = NULL,
			          observed_generation = CASE
			            WHEN ? IS NOT NULL AND COALESCE(observed_generation, 0) < ? THEN ?
			            ELSE observed_generation
			          END,
			          status_json = COALESCE(?, status_json),
			          error = ?,
			          last_exit_code = COALESCE(?, last_exit_code),
			          last_exit_signal = COALESCE(?, last_exit_signal),
			          updated_at = ?,
			          finished_at = CASE WHEN ? = 1 THEN COALESCE(finished_at, ?) ELSE NULL END
			      WHERE job_id = ?
			        AND (attempt_seq = ? OR ? IS NULL)`,
			args: [
				phase,
				obsGen,
				obsGen,
				obsGen,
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
				expectedSeq,
				expectedSeq,
			],
		});
		if (updated.rowsAffected === 0) {
			return null;
		}
		return this.getJobWithSpec(jobId);
	}
}
