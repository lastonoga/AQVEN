/**
 * Owner acceptance entity API (Phase C, owner §8.5, backend-gaps #14).
 *
 * GET  /api/probes/:id/acceptance?dataset=&probeHash=  — gate state: the
 *      latest acceptance record for the probe_hash + dataset and whether it
 *      accepts the LATEST done smoke (a newer smoke lapses it).
 * POST /api/probes/:id/accept — record an acceptance (reviewer/rationale/
 *      smokeRunId). This is the API's ONLY write path: it opens a short-lived
 *      write connection (createPlatformDb), never the read-only ctx.client.
 *      The launch gate (ui-actions readSmokeReviewState) reads this entity.
 */
import { createPlatformDb } from "@aqven/db";
import { type AcceptanceRecord, Journal } from "@aqven/journal";
import type { Client } from "@libsql/client";
import { readSmokeReviewState } from "../ui-actions";
import type { ApiContext } from "./context";
import { currentProbeHash } from "./launch";
import { ApiError } from "./routes";

export interface AcceptanceView {
	probeId: string;
	probeHash: string;
	datasetRef: string;
	accepted: boolean;
	record: {
		reviewer: string;
		acceptedAt: string;
		rationale: string;
		smokeRunId: string;
	} | null;
	latestSmoke: { runId: string; status: string; startedAt: string } | null;
}

async function latestProbeHash(
	client: Client,
	probeId: string,
): Promise<string | null> {
	const row = (
		await client.execute({
			sql: `SELECT hash FROM definitions WHERE id = ? AND kind = 'probe'
			      ORDER BY created_at DESC LIMIT 1`,
			args: [probeId],
		})
	).rows[0];
	return row ? String(row.hash) : null;
}

export async function acceptanceOf(
	ctx: ApiContext,
	probeId: string,
	url: URL,
): Promise<AcceptanceView> {
	if (!ctx.probes.has(probeId)) {
		const hash = await latestProbeHash(ctx.client, probeId);
		if (!hash) throw new ApiError(404, `Probe "${probeId}" not found`);
	}
	const datasetRef = url.searchParams.get("dataset");
	if (!datasetRef) {
		throw new ApiError(
			400,
			"acceptance requires ?dataset=<dataset_ref> (the gate is per probe_hash + dataset)",
		);
	}
	const requestedHash = url.searchParams.get("probeHash")?.trim() || undefined;
	const liveLoaded = ctx.probes.get(probeId);
	const liveHash = liveLoaded
		? currentProbeHash(liveLoaded.definition)
		: undefined;
	let probeHash: string | null = null;
	if (requestedHash) {
		if (
			liveHash &&
			(liveHash === requestedHash || liveHash.startsWith(requestedHash))
		) {
			probeHash = liveHash;
		} else {
			const matched = (
				await ctx.client.execute({
					sql: `SELECT hash FROM definitions
					      WHERE id = ? AND kind = 'probe'
					        AND (hash = ? OR substr(hash, 1, ?) = ?)
					      ORDER BY created_at DESC LIMIT 1`,
					args: [probeId, requestedHash, requestedHash.length, requestedHash],
				})
			).rows[0];
			probeHash = matched ? String(matched.hash) : requestedHash;
		}
	} else {
		probeHash = liveHash ?? (await latestProbeHash(ctx.client, probeId));
	}
	if (!probeHash) {
		throw new ApiError(404, `No definitions for probe "${probeId}"`);
	}
	const review = await readSmokeReviewState(ctx.client, {
		probeId,
		probeHash,
		dataset: datasetRef,
	});
	return {
		probeId,
		probeHash,
		datasetRef,
		accepted: review.accepted,
		record: review.record
			? {
					reviewer: review.record.reviewer,
					acceptedAt: review.record.acceptedAt,
					rationale: review.record.rationale,
					smokeRunId: review.record.smokeRunId,
				}
			: null,
		latestSmoke: review.latest ?? null,
	};
}

export interface AcceptInput {
	dataset?: string;
	smokeRunId?: string;
	probeHash?: string;
	reviewer?: unknown;
	rationale?: unknown;
}

function requireText(value: unknown, name: string): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new ApiError(400, `${name} must be a non-empty string`);
	}
	return value.trim();
}

export async function recordAcceptanceViaApi(
	ctx: ApiContext,
	probeId: string,
	input: AcceptInput,
): Promise<AcceptanceRecord> {
	const reviewer = requireText(input.reviewer, "reviewer");
	const rationale = requireText(input.rationale, "rationale");
	if (!ctx.probes.has(probeId)) {
		const hash = await latestProbeHash(ctx.client, probeId);
		if (!hash) throw new ApiError(404, `Probe "${probeId}" not found`);
	}
	// Resolve the accepted smoke: explicit run id, else the latest done smoke
	// of the probe on the given dataset. The run row is authoritative for
	// probe_hash + dataset_ref — never trust client-supplied identity.
	let runRow: Record<string, unknown> | undefined;
	if (input.smokeRunId !== undefined) {
		const smokeRunId = requireText(input.smokeRunId, "smokeRunId");
		runRow = (
			await ctx.client.execute({
				sql: `SELECT run_id, probe_id, probe_hash, kind, status, dataset_ref
				      FROM runs WHERE run_id = ?`,
				args: [smokeRunId],
			})
		).rows[0] as Record<string, unknown> | undefined;
		if (!runRow) throw new ApiError(404, `Run "${smokeRunId}" not found`);
	} else {
		const dataset = requireText(input.dataset, "dataset (or smokeRunId)");
		runRow = (
			await ctx.client.execute({
				sql: `SELECT run_id, probe_id, probe_hash, kind, status, dataset_ref
				      FROM runs
				      WHERE probe_id = ? AND dataset_ref = ? AND kind = 'smoke' AND status = 'done'
				      ORDER BY started_at DESC LIMIT 1`,
				args: [probeId, dataset],
			})
		).rows[0] as Record<string, unknown> | undefined;
		if (!runRow) {
			throw new ApiError(
				400,
				`No done smoke for probe "${probeId}" on dataset "${dataset}" — nothing to accept`,
			);
		}
	}
	if (String(runRow.probe_id) !== probeId) {
		throw new ApiError(
			400,
			`Run ${String(runRow.run_id)} belongs to probe ${String(runRow.probe_id)}, not ${probeId}`,
		);
	}
	if (String(runRow.kind) !== "smoke" || String(runRow.status) !== "done") {
		throw new ApiError(
			400,
			`Acceptance requires a DONE SMOKE run; ${String(runRow.run_id)} is ${String(runRow.kind)}/${String(runRow.status)}`,
		);
	}
	if (ctx.dbUrl.includes("mode=ro")) {
		throw new ApiError(
			500,
			"acceptance write requires a writable PLATFORM_DB_URL (context is read-only)",
		);
	}
	const client = await createPlatformDb(ctx.dbUrl);
	try {
		const journal = new Journal(client);
		const record = await journal.recordAcceptance({
			probeId,
			probeHash: String(runRow.probe_hash),
			datasetRef: String(runRow.dataset_ref),
			smokeRunId: String(runRow.run_id),
			reviewer,
			rationale,
		});
		// Audit trail parity with the UI confirm dialog.
		await journal.emit(String(runRow.run_id), "ui_smoke_accepted", {
			probeId,
			probeHash: String(runRow.probe_hash),
			dataset: String(runRow.dataset_ref),
			action: "api",
			reviewer,
		});
		return record;
	} finally {
		client.close();
	}
}
