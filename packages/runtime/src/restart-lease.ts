import { randomUUID } from "node:crypto";
import type { Client } from "@libsql/client";

const CLAIM_TTL_MS = 15 * 60_000;
const HEARTBEAT_MS = 60_000;
const DEFAULT_UNCLAIMED_GRACE_MS = 30_000;

export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ESRCH") return false;
		// EPERM means the process exists but is not signalable by us. Fail safe.
		return true;
	}
}

export interface RunLeaseRow {
	restart_claim_pid?: unknown;
	restart_claimed_at?: unknown;
	restart_claim_token?: unknown;
	started_at?: unknown;
	last_activity_at?: unknown;
}

/**
 * Checks whether a `runs` row with `status IN ('running', 'evaluating')` is actively
 * owned by a live OS process. Rows holding an execution lease (`restart_claim_token`)
 * are checked immediately via `kill(pid, 0)` + heartbeat TTL; legacy or just-inserted
 * rows without a lease token yet get a short startup grace window (`30s` default).
 */
export function isRunExecutionLeaseAlive(
	row: RunLeaseRow,
	options?: { nowMs?: number; unclaimedGraceMs?: number },
): boolean {
	const nowMs = options?.nowMs ?? Date.now();
	const unclaimedGraceMs =
		options?.unclaimedGraceMs ?? DEFAULT_UNCLAIMED_GRACE_MS;
	const observedToken = row.restart_claim_token
		? String(row.restart_claim_token)
		: "";
	if (observedToken !== "") {
		const pid = Number(row.restart_claim_pid ?? 0);
		const claimedAt = Date.parse(String(row.restart_claimed_at ?? ""));
		const expired =
			!Number.isFinite(claimedAt) || nowMs - claimedAt > CLAIM_TTL_MS;
		return isProcessAlive(pid) && !expired;
	}
	const refIso = String(row.last_activity_at ?? row.started_at ?? "");
	const refMs = Date.parse(refIso);
	if (!Number.isFinite(refMs)) return false;
	return nowMs - refMs <= unclaimedGraceMs;
}

export interface PipelineRunningLeaseInspection {
	liveRunIds: string[];
	orphanedRunIds: string[];
}

/**
 * Pure read-only inspection of `running` / `evaluating` items (and stale `running`
 * `pipeline_stage_results` rows) for a `pipeline_run`, partitioning them into
 * genuinely live runs vs dead-PID orphaned runs.
 */
export async function inspectPipelineRunningLeases(
	client: Client,
	pipelineRunId: string,
	pipelineId?: string,
	options?: { nowMs?: number; unclaimedGraceMs?: number },
): Promise<PipelineRunningLeaseInspection> {
	const clauses = [
		"r.pipeline_run_id = ?",
		...(pipelineId ? ["r.probe_id = ?"] : []),
		`(
			r.status IN ('running', 'evaluating')
			OR EXISTS (
				SELECT 1 FROM pipeline_stage_results psr
				WHERE psr.pipeline_run_id = r.pipeline_run_id
				  AND psr.run_id = r.run_id
				  AND psr.status = 'running'
			)
		)`,
	];
	const args: string[] = pipelineId
		? [pipelineRunId, pipelineId]
		: [pipelineRunId];
	const res = await client.execute({
		sql: `SELECT r.run_id, r.status, r.restart_claim_pid, r.restart_claimed_at,
		             r.restart_claim_token, r.started_at,
		             (SELECT MAX(s.started_at) FROM steps s WHERE s.run_id = r.run_id) AS last_activity_at
		      FROM runs r
		      WHERE ${clauses.join(" AND ")}`,
		args,
	});
	const liveRunIds: string[] = [];
	const orphanedRunIds: string[] = [];
	for (const row of res.rows) {
		const runId = String(row.run_id ?? "");
		if (!runId) continue;
		const status = String(row.status ?? "");
		if (
			(status === "running" || status === "evaluating") &&
			isRunExecutionLeaseAlive(row as RunLeaseRow, options)
		) {
			liveRunIds.push(runId);
		} else {
			orphanedRunIds.push(runId);
		}
	}
	return { liveRunIds, orphanedRunIds };
}

/**
 * Atomically transitions dead-PID orphaned `running` / `evaluating` pipeline item
 * runs (and their interrupted `attempts`, `steps`, and `pipeline_stage_results` rows)
 * into `'aborted'` / `'error'` so checkpoint recovery can resume them cleanly.
 */
export async function finalizeOrphanedPipelineItemRuns(
	writeClient: Client,
	pipelineRunId: string,
	candidateRunIds: readonly string[],
	reason: string,
	options?: { nowMs?: number; unclaimedGraceMs?: number },
): Promise<string[]> {
	if (candidateRunIds.length === 0) return [];
	const finalizedIds: string[] = [];
	const finishedAt = new Date(options?.nowMs ?? Date.now()).toISOString();
	const errorText = `orphaned: ${reason}`;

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
			(status === "running" || status === "evaluating") &&
			isRunExecutionLeaseAlive(row as RunLeaseRow, options)
		) {
			continue;
		}
		const observedToken = row.restart_claim_token
			? String(row.restart_claim_token)
			: "";

		if (status === "running" || status === "evaluating") {
			const updated = await writeClient.execute({
				sql: `UPDATE runs
				      SET status = 'aborted',
				          error = ?,
				          finished_at = ?,
				          restart_claim_pid = NULL,
				          restart_claimed_at = NULL,
				          restart_claim_token = NULL
				      WHERE run_id = ?
				        AND status IN ('running', 'evaluating')
				        AND COALESCE(restart_claim_token, '') = ?`,
				args: [errorText, finishedAt, runId, observedToken],
			});
			if (updated.rowsAffected !== 1) {
				continue;
			}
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
		finalizedIds.push(runId);
	}

	return finalizedIds;
}

export interface RestartLease {
	release: () => Promise<void>;
}

/**
 * Short lease, not a transaction: provider calls never hold SQLite write locks.
 * The heartbeat keeps long-running restarts alive; a crashed owner stops both
 * its PID and its heartbeat, so a later claimant can steal safely by CAS.
 */
export async function acquireRestartLease(
	client: Client,
	runId: string,
): Promise<RestartLease> {
	const current = await client.execute({
		sql: `SELECT restart_claim_pid, restart_claimed_at, restart_claim_token
		      FROM runs WHERE run_id = ?`,
		args: [runId],
	});
	const row = current.rows[0];
	const observedToken = row?.restart_claim_token
		? String(row.restart_claim_token)
		: "";
	const pid = Number(row?.restart_claim_pid ?? 0);
	const claimedAt = Date.parse(String(row?.restart_claimed_at ?? ""));
	const expired =
		observedToken !== "" &&
		(!Number.isFinite(claimedAt) || Date.now() - claimedAt > CLAIM_TTL_MS);
	if (observedToken && isProcessAlive(pid) && !expired) {
		throw new Error(
			`restart already in progress for run ${runId} (pid ${pid})`,
		);
	}

	const token = randomUUID();
	const claimedAtIso = new Date().toISOString();
	const claimed = await client.execute({
		sql: `UPDATE runs
		      SET restart_claim_pid = ?, restart_claimed_at = ?, restart_claim_token = ?
		      WHERE run_id = ? AND COALESCE(restart_claim_token, '') = ?`,
		args: [process.pid, claimedAtIso, token, runId, observedToken],
	});
	if (claimed.rowsAffected !== 1) {
		throw new Error(`restart already in progress for run ${runId}`);
	}
	const heartbeat = setInterval(() => {
		void client
			.execute({
				sql: `UPDATE runs SET restart_claimed_at = ?
				      WHERE run_id = ? AND restart_claim_token = ?`,
				args: [new Date().toISOString(), runId, token],
			})
			.catch(() => {
				// Best effort only: TTL is a backstop, while PID liveness is the
				// immediate reclaim path. The next heartbeat may succeed again.
			});
	}, HEARTBEAT_MS);
	heartbeat.unref();
	return {
		release: async () => {
			clearInterval(heartbeat);
			await client.execute({
				sql: `UPDATE runs
				      SET restart_claim_pid = NULL, restart_claimed_at = NULL,
				          restart_claim_token = NULL
				      WHERE run_id = ? AND restart_claim_token = ?`,
				args: [runId, token],
			});
		},
	};
}
