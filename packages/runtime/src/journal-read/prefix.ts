import { REPORT_KINDS } from "@aqven/db";
import type { Client } from "@libsql/client";
import { JournalCliError, invalidArgument } from "./errors";

const [REPORT_KIND_MATRIX] = REPORT_KINDS;

export type JournalEntity =
	| "run"
	| "attempt"
	| "matrix"
	| "definition"
	| "step";

const ENTITY_CONFIG = {
	run: {
		label: "Run",
		from: "runs",
		column: "run_id",
		order: "run_id",
	},
	attempt: {
		label: "Attempt",
		from: "attempts",
		column: "attempt_id",
		order: "attempt_id",
	},
	matrix: {
		label: "Matrix",
		from: `(SELECT matrix_id FROM runs WHERE matrix_id IS NOT NULL
		        UNION SELECT scope_id AS matrix_id FROM stability_reports
		        WHERE report_kind = '${REPORT_KIND_MATRIX}')`,
		column: "matrix_id",
		order: "matrix_id",
	},
	definition: {
		label: "Definition",
		from: "definitions",
		column: "hash",
		order: "hash",
	},
	step: {
		label: "Step",
		from: "steps",
		column: "step_row_id",
		order: "step_row_id",
	},
} as const;

/** Exact ids take precedence; otherwise only one literal prefix may match. */
export async function resolveJournalId(
	client: Client,
	entity: JournalEntity,
	idOrPrefix: string,
): Promise<string> {
	if (!idOrPrefix) throw invalidArgument(`${entity} requires an id or prefix`);
	const config = ENTITY_CONFIG[entity];
	const exact = await client.execute({
		sql: `SELECT ${config.column} AS id FROM ${config.from}
		      WHERE ${config.column} = ? LIMIT 1`,
		args: [idOrPrefix],
	});
	if (exact.rows[0]) return String(exact.rows[0].id);

	const result = await client.execute({
		sql: `SELECT ${config.column} AS id FROM ${config.from}
		      WHERE substr(${config.column}, 1, length(?)) = ?
		      ORDER BY ${config.order} LIMIT 7`,
		args: [idOrPrefix, idOrPrefix],
	});
	const hasMore = result.rows.length > 6;
	const candidates = result.rows.slice(0, 6).map((row) => String(row.id));
	if (candidates.length === 1 && candidates[0] && !hasMore)
		return candidates[0];
	if (candidates.length === 0) {
		throw new JournalCliError(
			"not_found",
			`${config.label} "${idOrPrefix}" not found`,
		);
	}
	const suffix = hasMore ? " (showing first 6)" : "";
	throw new JournalCliError(
		"ambiguous_id",
		`${config.label} prefix "${idOrPrefix}" is ambiguous. Candidates: ${candidates.join(", ")}${suffix}`,
		candidates,
	);
}
