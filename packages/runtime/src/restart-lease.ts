import { randomUUID } from "node:crypto";
import type { Client } from "@libsql/client";

const CLAIM_TTL_MS = 15 * 60_000;
const HEARTBEAT_MS = 60_000;

function processIsAlive(pid: number): boolean {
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
	if (observedToken && processIsAlive(pid) && !expired) {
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
