import type { Client } from "@libsql/client";
import {
	type CollectionDto,
	type DefinitionDetailDto,
	type DefinitionDto,
	collection,
	decodeStoredBody,
} from "./dto";
import { JournalCliError } from "./errors";
import { resolveJournalId } from "./prefix";

type Row = Record<string, unknown>;

export interface DefinitionFilters {
	probe?: string;
	kind?: string;
}

function definition(row: Row): DefinitionDto {
	return {
		hash: String(row.hash),
		kind: String(row.kind),
		id: String(row.id),
		version: String(row.version),
		createdAt: String(row.created_at),
		contentDescriptor: {
			absent: false,
			bytes: Number(row.content_bytes),
			jsonValid: Number(row.content_json_valid) === 1,
		},
		graphDescriptor:
			Number(row.graph_absent) === 1
				? { absent: true, bytes: 0, jsonValid: null }
				: {
						absent: false,
						bytes: Number(row.graph_bytes),
						jsonValid: Number(row.graph_json_valid) === 1,
					},
	};
}

const DEFINITION_DESCRIPTORS = `COALESCE(length(CAST(content_json AS BLOB)), 0) AS content_bytes,
	json_valid(content_json) AS content_json_valid,
	(graph_json IS NULL) AS graph_absent,
	COALESCE(length(CAST(graph_json AS BLOB)), 0) AS graph_bytes,
	CASE WHEN graph_json IS NULL THEN NULL ELSE json_valid(graph_json) END AS graph_json_valid`;

export async function listDefinitions(
	client: Client,
	filters: DefinitionFilters,
	limit: number,
): Promise<CollectionDto<DefinitionDto>> {
	const where: string[] = [];
	const args: Array<string | number> = [];
	if (filters.probe !== undefined) {
		where.push("id = ?");
		args.push(filters.probe);
	}
	if (filters.kind !== undefined) {
		where.push("kind = ?");
		args.push(filters.kind);
	}
	const result = await client.execute({
		sql: `SELECT hash, kind, id, version, created_at, ${DEFINITION_DESCRIPTORS}
		      FROM definitions ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
		      ORDER BY created_at DESC, id, hash LIMIT ?`,
		args: [...args, limit + 1],
	});
	return collection(
		result.rows.slice(0, limit).map((row) => definition(row as unknown as Row)),
		limit,
		result.rows.length > limit,
	);
}

export interface DefinitionRecord extends DefinitionDetailDto {
	contentRaw: unknown;
	graphRaw: unknown;
}

export async function getDefinition(
	client: Client,
	hashOrPrefix: string,
): Promise<DefinitionRecord> {
	const hash = await resolveJournalId(client, "definition", hashOrPrefix);
	const result = await client.execute({
		sql: `SELECT hash, kind, id, version,
		             CAST(content_json AS BLOB) AS content_json, typeof(content_json) AS content_json_storage,
		             CAST(graph_json AS BLOB) AS graph_json, typeof(graph_json) AS graph_json_storage,
		             created_at, ${DEFINITION_DESCRIPTORS}
		      FROM definitions WHERE hash = ?`,
		args: [hash],
	});
	const row = result.rows[0] as unknown as Row | undefined;
	if (!row) {
		throw new JournalCliError("not_found", `Definition "${hash}" not found`);
	}
	return {
		...definition(row),
		contentRaw: decodeStoredBody(row.content_json, row.content_json_storage),
		graphRaw: decodeStoredBody(row.graph_json, row.graph_json_storage),
	};
}
