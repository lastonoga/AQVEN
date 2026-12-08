/**
 * Single DRY source of truth for definition hashing (`probeHash` / `pipelineHash`)
 * and smoke + owner-acceptance launch gates.
 */
import { contentHash } from "@aqven/core";
import type { PipelineRunStatus, RunStatus } from "@aqven/db";
import type { Client } from "@libsql/client";
import type { SmokeGateVerification } from "../ports/repository-ports";

export type { SmokeGateVerification };

type SqlExecutor = Pick<Client, "execute">;

export interface DefinitionHashInput {
	id: string;
	version: string | number;
	sourceHash?: string;
	/** Optional content payload or factory used when `sourceHash` is absent. */
	content?: Record<string, unknown> | (() => unknown);
	/** Optional serialized workflow/pipeline graph used when neither `sourceHash` nor `content` is provided. */
	graph?: unknown;
}

/**
 * Computes the canonical definition hash registered in `definitions(hash)`.
 * Matches `runtime.ts` and `api/launch.ts` across file-backed (`sourceHash`)
 * and programmatic (`content` / `graph` / `{ id, version }`) definitions.
 */
export function computeDefinitionHash(input: DefinitionHashInput): string {
	if (typeof input.sourceHash === "string" && input.sourceHash.length > 0) {
		return contentHash({
			id: input.id,
			version: String(input.version),
			source: input.sourceHash,
		});
	}
	if (typeof input.content === "function") {
		return contentHash(input.content());
	}
	if (input.content !== undefined) {
		return contentHash(input.content);
	}
	if (input.graph !== undefined) {
		return contentHash({
			id: input.id,
			version: input.version,
			graph: input.graph,
		});
	}
	return contentHash({
		id: input.id,
		version: String(input.version),
	});
}

export interface CheckProbeSmokeGateInput {
	probeId: string;
	probeHash: string;
	datasetRef: string;
	/**
	 * Whether owner acceptance of the latest `done` smoke is required for `satisfied`
	 * (default: `true`, enforcing the §8.5 smoke + acceptance invariant).
	 */
	requireAcceptance?: boolean;
}

export interface CheckPipelineSmokeGateInput {
	pipelineId: string;
	pipelineHash: string;
	datasetRef: string;
	/**
	 * Whether an `acceptance` record matching the pipeline smoke is also required
	 * (default: `false`; pipeline launch gates require a `done` smoke campaign for
	 * `pipelineHash` + `datasetRef`).
	 */
	requireAcceptance?: boolean;
}

async function tableExists(
	client: SqlExecutor,
	tableName: string,
): Promise<boolean> {
	const res = await client.execute({
		sql: "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?",
		args: [tableName],
	});
	return res.rows.length > 0;
}

/**
 * Verifies the probe smoke + owner-acceptance gate for `(probeId, probeHash, datasetRef)`.
 * A newer smoke run lapses any older acceptance record so the owner always reviews
 * the latest smoke run for that hash + dataset. Falls back to legacy `ui_smoke_accepted`
 * audit events on pre-entity history.
 */
export async function checkProbeSmokeAndAcceptanceGate(
	client: SqlExecutor,
	input: CheckProbeSmokeGateInput,
): Promise<SmokeGateVerification> {
	if (!(await tableExists(client, "runs"))) {
		return {
			satisfied: false,
			smokeRunId: null,
			accepted: false,
			reviewer: null,
			acceptedAt: null,
			latestStatus: null,
		};
	}

	const latestRes = await client.execute({
		sql: `SELECT run_id, status, started_at
		      FROM runs
		      WHERE probe_id = ? AND probe_hash = ? AND dataset_ref = ? AND kind = 'smoke'
		      ORDER BY started_at DESC, rowid DESC LIMIT 1`,
		args: [input.probeId, input.probeHash, input.datasetRef],
	});
	const latestRow = latestRes.rows[0];
	if (!latestRow) {
		return {
			satisfied: false,
			smokeRunId: null,
			accepted: false,
			reviewer: null,
			acceptedAt: null,
			latestStatus: null,
		};
	}

	const smokeRunId = String(latestRow.run_id);
	const latestStatus = String(latestRow.status) as RunStatus;
	if (latestStatus !== "done") {
		return {
			satisfied: false,
			smokeRunId,
			accepted: false,
			reviewer: null,
			acceptedAt: null,
			latestStatus,
		};
	}

	let accepted = false;
	let reviewer: string | null = null;
	let acceptedAt: string | null = null;

	if (await tableExists(client, "acceptance")) {
		const accRes = await client.execute({
			sql: `SELECT smoke_run_id, reviewer, accepted_at
			      FROM acceptance
			      WHERE probe_id = ? AND probe_hash = ? AND dataset_ref = ?
			      ORDER BY accepted_at DESC, acceptance_id DESC LIMIT 1`,
			args: [input.probeId, input.probeHash, input.datasetRef],
		});
		const accRow = accRes.rows[0];
		if (accRow && String(accRow.smoke_run_id) === smokeRunId) {
			accepted = true;
			reviewer = accRow.reviewer != null ? String(accRow.reviewer) : null;
			acceptedAt =
				accRow.accepted_at != null ? String(accRow.accepted_at) : null;
		}
	}

	if (!accepted && (await tableExists(client, "run_events"))) {
		const eventRes = await client.execute({
			sql: `SELECT payload_json, created_at
			      FROM run_events
			      WHERE run_id = ? AND type = 'ui_smoke_accepted'
			      ORDER BY event_id DESC LIMIT 1`,
			args: [smokeRunId],
		});
		const eventRow = eventRes.rows[0];
		if (eventRow) {
			accepted = true;
			acceptedAt =
				eventRow.created_at != null ? String(eventRow.created_at) : null;
			if (typeof eventRow.payload_json === "string") {
				try {
					const parsed = JSON.parse(eventRow.payload_json) as {
						reviewer?: unknown;
					};
					if (
						typeof parsed.reviewer === "string" &&
						parsed.reviewer.length > 0
					) {
						reviewer = parsed.reviewer;
					}
				} catch {
					// ignore malformed legacy event payload
				}
			}
		}
	}

	const requireAcceptance = input.requireAcceptance ?? true;
	return {
		satisfied: requireAcceptance ? accepted : true,
		smokeRunId,
		accepted,
		reviewer,
		acceptedAt,
		latestStatus,
	};
}

/**
 * Verifies the pipeline smoke campaign gate for `(pipelineId, pipelineHash, datasetRef)`.
 */
export async function checkPipelineSmokeGate(
	client: SqlExecutor,
	input: CheckPipelineSmokeGateInput,
): Promise<SmokeGateVerification> {
	if (!(await tableExists(client, "pipeline_runs"))) {
		return {
			satisfied: false,
			smokeRunId: null,
			accepted: false,
			reviewer: null,
			acceptedAt: null,
			latestStatus: null,
		};
	}

	const [latestRes, doneRes] = await Promise.all([
		client.execute({
			sql: `SELECT pipeline_run_id, status
			      FROM pipeline_runs
			      WHERE pipeline_id = ? AND pipeline_hash = ? AND dataset_ref = ? AND kind = 'smoke'
			      ORDER BY started_at DESC, rowid DESC LIMIT 1`,
			args: [input.pipelineId, input.pipelineHash, input.datasetRef],
		}),
		client.execute({
			sql: `SELECT pipeline_run_id
			      FROM pipeline_runs
			      WHERE pipeline_id = ? AND pipeline_hash = ? AND dataset_ref = ?
			        AND kind = 'smoke' AND status = 'done'
			      ORDER BY started_at DESC, rowid DESC LIMIT 1`,
			args: [input.pipelineId, input.pipelineHash, input.datasetRef],
		}),
	]);

	const latestRow = latestRes.rows[0];
	const doneRow = doneRes.rows[0];
	if (!latestRow) {
		return {
			satisfied: false,
			smokeRunId: null,
			accepted: false,
			reviewer: null,
			acceptedAt: null,
			latestStatus: null,
		};
	}

	const latestStatus = String(latestRow.status) as PipelineRunStatus;
	const smokeRunId = doneRow
		? String(doneRow.pipeline_run_id)
		: String(latestRow.pipeline_run_id);

	let accepted = false;
	let reviewer: string | null = null;
	let acceptedAt: string | null = null;

	if (doneRow && (await tableExists(client, "acceptance"))) {
		const accRes = await client.execute({
			sql: `SELECT smoke_run_id, reviewer, accepted_at
			      FROM acceptance
			      WHERE probe_id = ? AND probe_hash = ? AND dataset_ref = ?
			      ORDER BY accepted_at DESC, acceptance_id DESC LIMIT 1`,
			args: [input.pipelineId, input.pipelineHash, input.datasetRef],
		});
		const accRow = accRes.rows[0];
		if (accRow && String(accRow.smoke_run_id) === smokeRunId) {
			accepted = true;
			reviewer = accRow.reviewer != null ? String(accRow.reviewer) : null;
			acceptedAt =
				accRow.accepted_at != null ? String(accRow.accepted_at) : null;
		}
	}

	const requireAcceptance = input.requireAcceptance ?? false;
	const hasDoneSmoke = Boolean(doneRow);
	return {
		satisfied: requireAcceptance ? hasDoneSmoke && accepted : hasDoneSmoke,
		smokeRunId,
		accepted,
		reviewer,
		acceptedAt,
		latestStatus,
	};
}
