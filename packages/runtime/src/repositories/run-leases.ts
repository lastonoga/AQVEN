/**
 * OS PID liveness, run execution lease checks, pipeline running-lease inspection,
 * and CAS heartbeat-backed restart leases on `runs`.
 */
import { randomUUID } from "node:crypto";
import type { Client } from "@libsql/client";
import { RuntimeStateError } from "../errors";
import type { SqlExecutor } from "./id-resolver";

export const CLAIM_TTL_MS = 15 * 60_000;
export const HEARTBEAT_MS = 60_000;
export const DEFAULT_UNCLAIMED_GRACE_MS = 30_000;

export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ESRCH") return false;
		// EPERM means the process exists on the host even if non-signalable.
		return true;
	}
}

export interface RunLeaseRow {
	restart_claim_pid?: unknown;
	restart_claimed_at?: unknown;
	restart_claim_token?: unknown;
	started_at?: unknown;
	last_activity_at?: unknown;
	[key: string]: unknown;
}

/**
 * Returns an O(log N) SQL scalar expression for `last_activity_at` on `runs`
 * (`runAlias`, default `"r"`).
 *
 * Avoids `(SELECT MAX(s.started_at) FROM steps s WHERE s.run_id = r.run_id)`,
 * which scans every `steps` row's trailing `started_at` column after multi-MB
 * `input_json`/`output_json` overflow page chains on multi-gigabyte databases:
 * - Leased runs (`restart_claim_token != ''`) use `r.restart_claimed_at` (`0`
 *   `steps` reads), falling back to a single reverse-rowid seek if null.
 * - Unleased runs seek only the latest inserted step (`ORDER BY s.rowid DESC LIMIT 1`
 *   via `idx_steps_run`, reading at most 1 row).
 */
export function latestStepActivitySql(
	runAlias = "r",
	options?: { hasLeaseColumn?: boolean },
): string {
	const latestStepExpr = `(SELECT s.started_at FROM steps s WHERE s.run_id = ${runAlias}.run_id ORDER BY s.rowid DESC LIMIT 1)`;
	if (options?.hasLeaseColumn === false) {
		return latestStepExpr;
	}
	return `CASE WHEN COALESCE(${runAlias}.restart_claim_token, '') = '' THEN ${latestStepExpr} ELSE COALESCE(${runAlias}.restart_claimed_at, ${latestStepExpr}) END`;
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
	client: SqlExecutor,
	pipelineRunId: string,
	pipelineId?: string,
	options?: { nowMs?: number; unclaimedGraceMs?: number },
): Promise<PipelineRunningLeaseInspection> {
	const psrTableRes = await client.execute(
		"SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'pipeline_stage_results'",
	);
	const hasPsrTable = psrTableRes.rows.length > 0;
	const activeCondition = hasPsrTable
		? `(
			r.status IN ('running', 'evaluating')
			OR EXISTS (
				SELECT 1 FROM pipeline_stage_results psr
				WHERE psr.pipeline_run_id = r.pipeline_run_id
				  AND psr.run_id = r.run_id
				  AND psr.status = 'running'
			)
		)`
		: "r.status IN ('running', 'evaluating')";

	const clauses = [
		"r.pipeline_run_id = ?",
		...(pipelineId ? ["r.probe_id = ?"] : []),
		activeCondition,
	];
	const args: string[] = pipelineId
		? [pipelineRunId, pipelineId]
		: [pipelineRunId];

	const res = await client.execute({
		sql: `SELECT r.run_id, r.status, r.restart_claim_pid, r.restart_claimed_at,
		             r.restart_claim_token, r.started_at,
		             ${latestStepActivitySql("r")} AS last_activity_at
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

export interface RestartLease {
	release: () => Promise<void>;
}

/**
 * Acquires a CAS heartbeat-backed execution lease on `runs` without holding a
 * long-lived SQLite transaction across provider calls.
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
		throw new RuntimeStateError(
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
		throw new RuntimeStateError(`restart already in progress for run ${runId}`);
	}
	const heartbeat = setInterval(() => {
		void client
			.execute({
				sql: `UPDATE runs SET restart_claimed_at = ?
				      WHERE run_id = ? AND restart_claim_token = ?`,
				args: [new Date().toISOString(), runId, token],
			})
			.catch(() => {
				// Best-effort heartbeat; PID liveness is immediate reclaim path.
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
