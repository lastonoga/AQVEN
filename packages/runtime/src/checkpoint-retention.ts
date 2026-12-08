import { RUN_STATUSES } from "@aqven/db";
import type { Client } from "@libsql/client";

export const DEFAULT_CHECKPOINT_RETENTION_DAYS = 7;
export const WORKFLOW_STATES_TABLE = "voltagent_memory_workflow_states";

const ACTIVE_RUN_STATUSES = new Set(["running", "evaluating", "suspended"]);
const TERMINAL_RUN_STATUSES = RUN_STATUSES.filter(
	(status) => !ACTIVE_RUN_STATUSES.has(status),
);

// LibSQLMemoryAdapter 2.1.2 has no workflow-state delete operation. Retention
// needs a set-based join with journal lineage, so it uses the adapter's pinned
// table/column contract directly (node_modules/@voltagent/libsql/dist/index.mjs).
const WORKFLOW_STATE_COLUMNS = [
	"id",
	"workflow_id",
	"workflow_name",
	"status",
	"input",
	"context",
	"workflow_state",
	"suspension",
	"events",
	"output",
	"cancellation",
	"user_id",
	"conversation_id",
	"metadata",
	"created_at",
	"updated_at",
] as const;

const PAYLOAD_BYTES_SQL = WORKFLOW_STATE_COLUMNS.map(
	(column) => `COALESCE(LENGTH(CAST(ws.${column} AS BLOB)), 0)`,
).join(" + ");

const TERMINAL_PLACEHOLDERS = TERMINAL_RUN_STATUSES.map(() => "?").join(", ");

export type CheckpointRetentionReason =
	| "eligible"
	| "lineage"
	| "non_terminal"
	| "recent"
	| "unlinked";

export interface CheckpointPruneReport {
	dryRun: boolean;
	olderThanDays: number;
	cutoff: string;
	tablePresent: boolean;
	total: number;
	candidates: number;
	deleted: number;
	estimatedBytes: number;
	protected: Record<Exclude<CheckpointRetentionReason, "eligible">, number>;
}

export interface PruneWorkflowCheckpointsOptions {
	olderThanDays?: number;
	dryRun?: boolean;
	now?: Date;
}

type SqlExecutor = Pick<Client, "execute">;

function assertRetentionDays(value: number, source: string): number {
	if (!Number.isSafeInteger(value) || value < 1) {
		throw new Error(`${source} must be a positive integer number of days`);
	}
	return value;
}

/** Resolve CLI --older-than Nd over aqven.config and the seven-day default. */
export function resolveCheckpointRetentionDays(
	raw: string | undefined,
	configuredDays: number | undefined,
): number {
	if (raw === undefined) {
		return assertRetentionDays(
			configuredDays ?? DEFAULT_CHECKPOINT_RETENTION_DAYS,
			"retention.checkpoints.olderThanDays",
		);
	}
	const match = /^([1-9]\d*)d$/.exec(raw);
	if (!match) {
		throw new Error("--older-than must use Nd format, for example 7d");
	}
	return assertRetentionDays(Number(match[1]), "--older-than");
}

function emptyReport(
	dryRun: boolean,
	olderThanDays: number,
	cutoff: string,
	tablePresent: boolean,
): CheckpointPruneReport {
	return {
		dryRun,
		olderThanDays,
		cutoff,
		tablePresent,
		total: 0,
		candidates: 0,
		deleted: 0,
		estimatedBytes: 0,
		protected: { lineage: 0, non_terminal: 0, recent: 0, unlinked: 0 },
	};
}

async function workflowStatesTableExists(
	client: SqlExecutor,
): Promise<boolean> {
	const result = await client.execute({
		sql: "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?",
		args: [WORKFLOW_STATES_TABLE],
	});
	return result.rows.length === 1;
}

/**
 * Every lineage member is retained: a replay source may be needed by an
 * existing child, and every descendant must itself remain replayable. Journal
 * runs are append-only, so a chain is considered live while any of its runs
 * exists. Unlinked VoltAgent rows are also preserved because their journal
 * status cannot be proven safe to delete.
 */
function classifiedStatesSql(): string {
	return `
		WITH classified AS (
			SELECT ws.id, ${PAYLOAD_BYTES_SQL} AS payload_bytes,
				CASE
					WHEN r.run_id IS NULL THEN 'unlinked'
					WHEN r.status NOT IN (${TERMINAL_PLACEHOLDERS}) THEN 'non_terminal'
					WHEN r.resumed_from IS NOT NULL
						OR r.replay_from_step IS NOT NULL
						OR EXISTS (
							SELECT 1 FROM runs child WHERE child.resumed_from = r.run_id
						) THEN 'lineage'
					WHEN MAX(
						COALESCE(r.finished_at, ''),
						COALESCE(ws.updated_at, ''),
						COALESCE(r.started_at, '')
					) >= ? THEN 'recent'
					ELSE 'eligible'
				END AS reason
			FROM ${WORKFLOW_STATES_TABLE} ws
			LEFT JOIN runs r ON (
				r.workflow_execution_id = ws.id
				OR (
					INSTR(ws.id, '::') > 0
					AND r.workflow_execution_id = SUBSTR(ws.id, 1, INSTR(ws.id, '::') - 1)
				)
			)
		)`;
}

async function readPlan(
	client: SqlExecutor,
	cutoff: string,
): Promise<CheckpointPruneReport> {
	const report = emptyReport(true, 0, cutoff, true);
	const result = await client.execute({
		sql: `${classifiedStatesSql()}
			SELECT reason, COUNT(*) AS checkpoints,
				COALESCE(SUM(payload_bytes), 0) AS bytes
			FROM classified GROUP BY reason`,
		args: [...TERMINAL_RUN_STATUSES, cutoff],
	});
	for (const row of result.rows) {
		const reason = String(row.reason) as CheckpointRetentionReason;
		const count = Number(row.checkpoints);
		report.total += count;
		if (reason === "eligible") {
			report.candidates = count;
			report.estimatedBytes = Number(row.bytes);
		} else {
			report.protected[reason] = count;
		}
	}
	return report;
}

/**
 * Delete old terminal standalone workflow states. estimatedBytes is the exact
 * UTF-8 payload-size sum of the candidate rows, not a promise of file shrink:
 * SQLite may retain the freed pages until VACUUM.
 */
export async function pruneWorkflowCheckpoints(
	client: Client,
	options: PruneWorkflowCheckpointsOptions = {},
): Promise<CheckpointPruneReport> {
	const olderThanDays = assertRetentionDays(
		options.olderThanDays ?? DEFAULT_CHECKPOINT_RETENTION_DAYS,
		"olderThanDays",
	);
	const dryRun = options.dryRun ?? false;
	const now = options.now ?? new Date();
	const cutoff = new Date(
		now.getTime() - olderThanDays * 24 * 60 * 60 * 1000,
	).toISOString();
	if (!(await workflowStatesTableExists(client))) {
		return emptyReport(dryRun, olderThanDays, cutoff, false);
	}
	if (dryRun) {
		const plan = await readPlan(client, cutoff);
		return { ...plan, dryRun: true, olderThanDays };
	}

	const transaction = await client.transaction("write");
	try {
		const plan = await readPlan(transaction, cutoff);
		let deleted = 0;
		if (plan.candidates > 0) {
			const result = await transaction.execute({
				sql: `${classifiedStatesSql()}
					DELETE FROM ${WORKFLOW_STATES_TABLE}
					WHERE id IN (SELECT id FROM classified WHERE reason = 'eligible')`,
				args: [...TERMINAL_RUN_STATUSES, cutoff],
			});
			deleted = result.rowsAffected;
			if (deleted !== plan.candidates) {
				throw new Error(
					`Checkpoint prune plan changed: planned ${plan.candidates}, deleted ${deleted}; rolling back`,
				);
			}
		}
		await transaction.commit();
		return { ...plan, dryRun: false, olderThanDays, deleted };
	} finally {
		transaction.close();
	}
}
