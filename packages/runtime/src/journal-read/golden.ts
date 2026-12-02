import type { Client } from "@libsql/client";
import {
	type CollectionDto,
	type GoldenItemDto,
	type GoldenSetDetailDto,
	type GoldenSetDto,
	type VerdictDto,
	collection,
	storedJson,
} from "./dto";
import { JournalCliError } from "./errors";

type Row = Record<string, unknown>;

function goldenSet(row: Row): GoldenSetDto {
	return {
		goldenId: String(row.golden_id),
		name: String(row.name),
		version: Number(row.version),
		status: String(row.status),
		createdAt: String(row.created_at),
		itemsCount: Number(row.items_count),
	};
}

const GOLDEN_SET_SELECT = `SELECT gs.golden_id, gs.name, gs.version, gs.status,
	gs.created_at, COUNT(gi.item_key) AS items_count
	FROM golden_sets gs LEFT JOIN golden_items gi ON gi.golden_id = gs.golden_id`;

export async function listGoldenSets(
	client: Client,
	limit: number,
): Promise<CollectionDto<GoldenSetDto>> {
	const result = await client.execute({
		sql: `${GOLDEN_SET_SELECT}
		      GROUP BY gs.golden_id, gs.name, gs.version, gs.status, gs.created_at
		      ORDER BY gs.name, gs.version, gs.golden_id LIMIT ?`,
		args: [limit + 1],
	});
	return collection(
		result.rows.slice(0, limit).map((row) => goldenSet(row as unknown as Row)),
		limit,
		result.rows.length > limit,
	);
}

export async function resolveGoldenSet(
	client: Client,
	nameOrId: string,
	version?: number,
): Promise<GoldenSetDto> {
	const exactId = await client.execute({
		sql: `${GOLDEN_SET_SELECT} WHERE gs.golden_id = ?
		      GROUP BY gs.golden_id, gs.name, gs.version, gs.status, gs.created_at`,
		args: [nameOrId],
	});
	if (exactId.rows[0]) {
		const found = goldenSet(exactId.rows[0] as unknown as Row);
		if (version === undefined || found.version === version) return found;
		return throwGoldenNotFound(client, nameOrId, version);
	}
	const named = await client.execute({
		sql: `${GOLDEN_SET_SELECT} WHERE gs.name = ?
		      ${version === undefined ? "" : "AND gs.version = ?"}
		      GROUP BY gs.golden_id, gs.name, gs.version, gs.status, gs.created_at
		      ORDER BY gs.version DESC LIMIT 1`,
		args: version === undefined ? [nameOrId] : [nameOrId, version],
	});
	if (named.rows[0]) return goldenSet(named.rows[0] as unknown as Row);

	const prefixed = await client.execute({
		sql: `${GOLDEN_SET_SELECT}
		      WHERE substr(gs.golden_id, 1, length(?)) = ?
		      ${version === undefined ? "" : "AND gs.version = ?"}
		      GROUP BY gs.golden_id, gs.name, gs.version, gs.status, gs.created_at
		      ORDER BY gs.golden_id LIMIT 7`,
		args:
			version === undefined
				? [nameOrId, nameOrId]
				: [nameOrId, nameOrId, version],
	});
	if (prefixed.rows.length === 1) {
		return goldenSet(prefixed.rows[0] as unknown as Row);
	}
	if (prefixed.rows.length > 1) {
		const hasMore = prefixed.rows.length > 6;
		const candidates = prefixed.rows
			.slice(0, 6)
			.map((row) => String(row.golden_id));
		throw new JournalCliError(
			"ambiguous_id",
			`Golden id prefix "${nameOrId}" is ambiguous. Candidates: ${candidates.join(", ")}${hasMore ? " (showing first 6)" : ""}`,
			candidates,
		);
	}
	return throwGoldenNotFound(client, nameOrId, version);
}

async function throwGoldenNotFound(
	client: Client,
	nameOrId: string,
	version: number | undefined,
): Promise<never> {
	const candidates = await goldenCandidates(client);
	throw new JournalCliError(
		"not_found",
		`Golden set "${nameOrId}"${version === undefined ? "" : ` version ${version}`} not found. Candidates: ${candidates.join(", ") || "(none)"}`,
		candidates,
	);
}

async function goldenCandidates(client: Client): Promise<string[]> {
	const result = await client.execute(
		"SELECT golden_id, name, version FROM golden_sets ORDER BY name, version, golden_id LIMIT 6",
	);
	return result.rows.map(
		(row) =>
			`${String(row.name)}@${Number(row.version)} (${String(row.golden_id)})`,
	);
}

export async function listGoldenItems(
	client: Client,
	goldenId: string,
	verdicts: string[] | undefined,
	limit: number,
): Promise<CollectionDto<GoldenItemDto>> {
	const where = ["gi.golden_id = ?"];
	const args: Array<string | number> = [goldenId];
	if (verdicts && verdicts.length > 0) {
		where.push(`v.verdict IN (${verdicts.map(() => "?").join(",")})`);
		args.push(...verdicts);
	}
	const result = await client.execute({
		sql: `SELECT gi.item_key, gi.payload_json, gi.source_verdict_id,
		             v.verdict_id, v.verdict, v.target_kind, v.target_key,
		             v.candidate_json, v.correction_json, v.rationale,
		             v.created_at AS verdict_created_at,
		             r.run_id, r.probe_id, r.probe_hash, r.status AS run_status,
		             r.started_at AS run_started_at
		      FROM golden_items gi
		      LEFT JOIN verdicts v ON v.verdict_id = gi.source_verdict_id
		      LEFT JOIN runs r ON r.run_id = v.run_id
		      WHERE ${where.join(" AND ")}
		      ORDER BY gi.item_key LIMIT ?`,
		args: [...args, limit + 1],
	});
	const items = result.rows.slice(0, limit).map((value) => {
		const row = value as unknown as Row;
		return {
			itemKey: String(row.item_key),
			payload: storedJson(row.payload_json),
			sourceVerdict: row.verdict_id
				? {
						verdictId: String(row.verdict_id),
						verdict: String(row.verdict),
						targetKind: String(row.target_kind),
						targetKey: String(row.target_key),
						candidate: storedJson(row.candidate_json),
						correction: storedJson(row.correction_json),
						rationale: nullableString(row.rationale),
						createdAt: String(row.verdict_created_at),
						run: row.run_id
							? {
									runId: String(row.run_id),
									probeId: String(row.probe_id),
									probeHash: String(row.probe_hash),
									status: String(row.run_status),
									startedAt: String(row.run_started_at),
								}
							: null,
					}
				: null,
		} satisfies GoldenItemDto;
	});
	return collection(items, limit, result.rows.length > limit);
}

export async function listVerdicts(
	client: Client,
	filters: { runId?: string; targetKind?: string; targetKey?: string },
	limit: number,
): Promise<CollectionDto<VerdictDto>> {
	const where: string[] = [];
	const args: Array<string | number> = [];
	if (filters.runId !== undefined) {
		where.push("run_id = ?");
		args.push(filters.runId);
	}
	if (filters.targetKind !== undefined) {
		where.push("target_kind = ?");
		args.push(filters.targetKind);
	}
	if (filters.targetKey !== undefined) {
		where.push("target_key = ?");
		args.push(filters.targetKey);
	}
	const result = await client.execute({
		sql: `SELECT verdict_id, target_kind, target_key, run_id, verdict,
		             candidate_json, correction_json, rationale, created_at
		      FROM verdicts ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
		      ORDER BY created_at, verdict_id LIMIT ?`,
		args: [...args, limit + 1],
	});
	const items = result.rows.slice(0, limit).map((value) => {
		const row = value as unknown as Row;
		return {
			verdictId: String(row.verdict_id),
			targetKind: String(row.target_kind),
			targetKey: String(row.target_key),
			runId: nullableString(row.run_id),
			verdict: String(row.verdict),
			candidate: storedJson(row.candidate_json),
			correction: storedJson(row.correction_json),
			rationale: nullableString(row.rationale),
			createdAt: String(row.created_at),
		} satisfies VerdictDto;
	});
	return collection(items, limit, result.rows.length > limit);
}

export function goldenDetail(set: GoldenSetDto): GoldenSetDetailDto {
	return { ...set };
}

function nullableString(value: unknown): string | null {
	return value === null || value === undefined ? null : String(value);
}
