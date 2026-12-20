/**
 * Unified transactional repository for dead-PID orphan finalization across
 * `runs`, `steps`, `attempts`, `pipeline_stage_results`, and `pipeline_runs`,
 * re-exporting run execution lease primitives.
 */
import { AqvenStateError } from "@aqven/core";
import type { Client } from "@libsql/client";
import type {
	OrphanFinalizeOptions,
	OrphanFinalizeSummary,
	PipelineCampaignCounts,
	PipelineCampaignRollup,
} from "../ports/repository-ports";
import {
	type CampaignRollupSnapshot,
	computeCampaignRollupSnapshot,
	reconcilePipelineRunHeaderFromSiblings,
} from "./campaign-rollup";
import { EntityNotFoundError, resolveEntityId } from "./id-resolver";
import { type RunLeaseRow, isRunExecutionLeaseAlive } from "./run-leases";

export * from "./run-leases";
export {
	computeCampaignRollupSnapshot,
	reconcilePipelineRunHeaderFromSiblings,
	type CampaignRollupSnapshot,
	type OrphanFinalizeOptions,
	type OrphanFinalizeSummary,
	type PipelineCampaignCounts,
	type PipelineCampaignRollup,
};

export class TerminalRunError extends AqvenStateError {
	declare readonly code: "terminal_run";
	readonly runId: string;
	readonly status: string;

	constructor(runId: string, status: string, message?: string) {
		super(
			message ??
				`Run ${runId} is already terminal (status=${status}); orphan finalization refused`,
			{ code: "terminal_run", httpStatus: 409 },
		);
		this.name = "TerminalRunError";
		this.runId = runId;
		this.status = status;
	}
}

function assertFinalizableStatus(
	status: string,
	runId: string,
	terminalStatus: "error" | "aborted",
): void {
	if (
		status === "running" ||
		status === "evaluating" ||
		(status === "aborted" && terminalStatus === "aborted")
	) {
		return;
	}
	throw new TerminalRunError(runId, status);
}

/**
 * Unified transactional orphan finalization for a single run (exact ID or prefix).
 * Closes interrupted `attempts`, `steps`, `runs` (releasing any dead execution lease),
 * and `pipeline_stage_results`, emits `run_orphaned_finalized`, and reconciles the
 * parent `pipeline_runs` header (`status`, `stats_json`, `finished_at`).
 */
export async function finalizeOrphanedRun(
	writeClient: Client,
	runIdOrPrefix: string,
	options: OrphanFinalizeOptions,
): Promise<OrphanFinalizeSummary> {
	const runId = await resolveEntityId(writeClient, "run", runIdOrPrefix);
	const terminalStatus = options.terminalStatus ?? "aborted";
	const finishedAt = new Date(options.nowMs ?? Date.now()).toISOString();
	const errorText = options.reason.startsWith("orphaned:")
		? options.reason
		: `orphaned: ${options.reason}`;

	const tx = await writeClient.transaction("write");
	try {
		const [runColsRes, tablesRes] = await Promise.all([
			tx.execute("PRAGMA table_info(runs)"),
			tx.execute(
				`SELECT name FROM sqlite_master
				 WHERE type = 'table' AND name IN ('pipeline_runs', 'pipeline_stage_results')`,
			),
		]);
		const runCols = new Set(runColsRes.rows.map((r) => String(r.name)));
		const tableNames = new Set(tablesRes.rows.map((r) => String(r.name)));
		const hasLeaseCols = runCols.has("restart_claim_token");
		const hasPipelineRunCol = runCols.has("pipeline_run_id");

		const selectCols = [
			"r.status",
			"r.started_at",
			hasPipelineRunCol ? "r.pipeline_run_id" : "NULL AS pipeline_run_id",
			hasLeaseCols ? "r.restart_claim_pid" : "NULL AS restart_claim_pid",
			hasLeaseCols ? "r.restart_claimed_at" : "NULL AS restart_claimed_at",
			hasLeaseCols ? "r.restart_claim_token" : "NULL AS restart_claim_token",
			"(SELECT MAX(s.started_at) FROM steps s WHERE s.run_id = r.run_id) AS last_activity_at",
		];

		const runRes = await tx.execute({
			sql: `SELECT ${selectCols.join(", ")} FROM runs r WHERE r.run_id = ?`,
			args: [runId],
		});
		const row = runRes.rows[0];
		if (!row) {
			throw new EntityNotFoundError("run", runId);
		}

		const previousStatus = String(row.status ?? "");
		assertFinalizableStatus(previousStatus, runId, terminalStatus);

		const observedToken = row.restart_claim_token
			? String(row.restart_claim_token)
			: "";
		if (
			!options.forceLeaseTakeover &&
			(previousStatus === "running" || previousStatus === "evaluating") &&
			(options.autoRecovered || observedToken !== "") &&
			isRunExecutionLeaseAlive(row as RunLeaseRow, {
				nowMs: options.nowMs,
				unclaimedGraceMs: options.unclaimedGraceMs,
			})
		) {
			throw new TerminalRunError(
				runId,
				previousStatus,
				`Run ${runId} holds an active execution lease; orphan finalization refused`,
			);
		}

		const [attemptsRes, stepsRes] = await Promise.all([
			tx.execute({
				sql: "SELECT attempt_id FROM attempts WHERE run_id = ? AND status = 'running' ORDER BY attempt_id",
				args: [runId],
			}),
			tx.execute({
				sql: "SELECT step_row_id FROM steps WHERE run_id = ? AND status = 'running' ORDER BY step_row_id",
				args: [runId],
			}),
		]);
		const attemptIds = attemptsRes.rows.map((r) => String(r.attempt_id));
		const stepIds = stepsRes.rows.map((r) => String(r.step_row_id));

		const closedAttempts = await tx.execute({
			sql: `UPDATE attempts SET status = 'error', error = ?
			      WHERE run_id = ? AND status = 'running'`,
			args: [errorText, runId],
		});
		const closedSteps = await tx.execute({
			sql: `UPDATE steps SET status = 'error', error = ?, finished_at = ?
			      WHERE run_id = ? AND status = 'running'`,
			args: [errorText, finishedAt, runId],
		});

		const updatedRun = hasLeaseCols
			? await tx.execute({
					sql: `UPDATE runs
					      SET status = ?,
					          error = ?,
					          finished_at = ?,
					          restart_claim_pid = NULL,
					          restart_claimed_at = NULL,
					          restart_claim_token = NULL
					      WHERE run_id = ?
					        AND status IN ('running', 'evaluating', 'aborted')
					        AND COALESCE(restart_claim_token, '') = ?`,
					args: [terminalStatus, errorText, finishedAt, runId, observedToken],
				})
			: await tx.execute({
					sql: `UPDATE runs
					      SET status = ?, error = ?, finished_at = ?
					      WHERE run_id = ?
					        AND status IN ('running', 'evaluating', 'aborted')`,
					args: [terminalStatus, errorText, finishedAt, runId],
				});

		if (updatedRun.rowsAffected !== 1) {
			throw new TerminalRunError(
				runId,
				previousStatus,
				`Run ${runId} changed before finalization; no changes applied`,
			);
		}

		let closedStageCount = 0;
		if (tableNames.has("pipeline_stage_results")) {
			const stageUpdate = await tx.execute({
				sql: `UPDATE pipeline_stage_results
				      SET status = 'error', error = ?, finished_at = ?
				      WHERE run_id = ? AND status = 'running'`,
				args: [errorText, finishedAt, runId],
			});
			closedStageCount = stageUpdate.rowsAffected;
		}

		await tx.execute({
			sql: `INSERT INTO run_events (run_id, type, payload_json)
			      VALUES (?, 'run_orphaned_finalized', ?)`,
			args: [
				runId,
				JSON.stringify({
					schemaVersion: 1,
					orphaned: true,
					...(options.autoRecovered !== undefined
						? { autoRecovered: options.autoRecovered }
						: {}),
					reason: options.reason,
					previousStatus,
					terminalStatus,
					attemptIds,
					stepIds,
				}),
			],
		});

		const pipelineRunId =
			typeof row.pipeline_run_id === "string" && row.pipeline_run_id.length > 0
				? row.pipeline_run_id
				: null;

		if (pipelineRunId && tableNames.has("pipeline_runs")) {
			await reconcilePipelineRunHeaderFromSiblings(tx, pipelineRunId, {
				finishedAt,
			});
		}

		await tx.commit();
		return {
			runId,
			previousStatus,
			terminalStatus,
			closedAttemptCount: closedAttempts.rowsAffected,
			closedStepCount: closedSteps.rowsAffected,
			closedStageCount,
			pipelineRunId,
		};
	} finally {
		tx.close();
	}
}

/**
 * Atomically finalizes dead-PID orphaned pipeline item runs (and any lingering
 * `running` `pipeline_stage_results` rows) for `pipelineRunId`, reconciling the
 * parent `pipeline_runs` header (`status`, `stats_json`, `finished_at`).
 */
export async function finalizeOrphanedPipelineItemRuns(
	writeClient: Client,
	pipelineRunId: string,
	candidateRunIds: readonly string[],
	reason: string,
	options?: {
		nowMs?: number;
		unclaimedGraceMs?: number;
		forceLeaseTakeover?: boolean;
	},
): Promise<string[]> {
	if (candidateRunIds.length === 0) return [];
	const finalizedIds: string[] = [];
	const finishedAt = new Date(options?.nowMs ?? Date.now()).toISOString();
	const errorText = reason.startsWith("orphaned:")
		? reason
		: `orphaned: ${reason}`;

	for (const runId of candidateRunIds) {
		const checkRes = await writeClient.execute({
			sql: `SELECT r.status, r.restart_claim_pid, r.restart_claimed_at,
			             r.restart_claim_token, r.started_at,
			             (SELECT MAX(s.started_at) FROM steps s WHERE s.run_id = r.run_id) AS last_activity_at
			      FROM runs r
			      WHERE r.run_id = ? AND r.pipeline_run_id = ?`,
			args: [runId, pipelineRunId],
		});
		const row = checkRes.rows[0];
		if (!row) continue;
		const status = String(row.status ?? "");
		if (
			!options?.forceLeaseTakeover &&
			(status === "running" || status === "evaluating") &&
			isRunExecutionLeaseAlive(row as RunLeaseRow, options)
		) {
			continue;
		}

		if (
			status === "running" ||
			status === "evaluating" ||
			status === "aborted"
		) {
			try {
				await finalizeOrphanedRun(writeClient, runId, {
					reason,
					terminalStatus: "aborted",
					autoRecovered: true,
					nowMs: options?.nowMs,
					unclaimedGraceMs: options?.unclaimedGraceMs,
					forceLeaseTakeover: options?.forceLeaseTakeover,
				});
				finalizedIds.push(runId);
			} catch (err) {
				if (err instanceof TerminalRunError) continue;
				throw err;
			}
			continue;
		}

		await writeClient.batch(
			[
				{
					sql: `UPDATE attempts SET status = 'error', error = ?
					      WHERE run_id = ? AND status = 'running'`,
					args: [errorText, runId],
				},
				{
					sql: `UPDATE steps SET status = 'error', error = ?, finished_at = ?
					      WHERE run_id = ? AND status = 'running'`,
					args: [errorText, finishedAt, runId],
				},
				{
					sql: `UPDATE pipeline_stage_results
					      SET status = 'error', error = ?, finished_at = ?
					      WHERE pipeline_run_id = ? AND run_id = ? AND status = 'running'`,
					args: [errorText, finishedAt, pipelineRunId, runId],
				},
				{
					sql: `INSERT INTO run_events (run_id, type, payload_json)
					      VALUES (?, 'run_orphaned_finalized', ?)`,
					args: [
						runId,
						JSON.stringify({
							schemaVersion: 1,
							orphaned: true,
							autoRecovered: true,
							reason,
							previousStatus: status,
						}),
					],
				},
			],
			"write",
		);
		await reconcilePipelineRunHeaderFromSiblings(writeClient, pipelineRunId, {
			finishedAt,
		});
		finalizedIds.push(runId);
	}

	return finalizedIds;
}
