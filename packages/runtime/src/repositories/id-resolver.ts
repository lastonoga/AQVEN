/**
 * Unified, `LIKE`-free exact-first entity ID & prefix resolver across all
 * platform SQLite tables (`substr(col, 1, length(?)) = ?`).
 */
import { AqvenNotFoundError, AqvenValidationError } from "@aqven/core";
import { REPORT_KINDS } from "@aqven/db";
import type { Client } from "@libsql/client";
import type { ResolvableEntityKind } from "../ports/repository-ports";

export type { ResolvableEntityKind };
export type ExtendedResolvableEntityKind = ResolvableEntityKind | "step";

export type SqlExecutor = Pick<Client, "execute">;

const [REPORT_KIND_MATRIX] = REPORT_KINDS;

export interface EntityResolutionSpec {
	readonly label: string;
	readonly from: string;
	readonly column: string;
	readonly order: string;
	readonly requiredTables: readonly string[];
}

export const ENTITY_RESOLUTION_SPECS: Readonly<
	Record<ExtendedResolvableEntityKind, EntityResolutionSpec>
> = {
	run: {
		label: "Run",
		from: "runs",
		column: "run_id",
		order: "run_id",
		requiredTables: ["runs"],
	},
	pipeline_run: {
		label: "Pipeline run",
		from: "pipeline_runs",
		column: "pipeline_run_id",
		order: "pipeline_run_id",
		requiredTables: ["pipeline_runs"],
	},
	batch_job: {
		label: "Batch job",
		from: "batch_jobs",
		column: "batch_job_id",
		order: "batch_job_id",
		requiredTables: ["batch_jobs"],
	},
	attempt: {
		label: "Attempt",
		from: "attempts",
		column: "attempt_id",
		order: "attempt_id",
		requiredTables: ["attempts"],
	},
	matrix: {
		label: "Matrix",
		from: `(SELECT matrix_id FROM runs WHERE matrix_id IS NOT NULL
		        UNION SELECT scope_id AS matrix_id FROM stability_reports
		        WHERE report_kind = '${REPORT_KIND_MATRIX}')`,
		column: "matrix_id",
		order: "matrix_id",
		requiredTables: ["runs"],
	},
	definition: {
		label: "Definition",
		from: "definitions",
		column: "hash",
		order: "hash",
		requiredTables: ["definitions"],
	},
	golden_set: {
		label: "Golden set",
		from: "golden_sets",
		column: "golden_id",
		order: "golden_id",
		requiredTables: ["golden_sets"],
	},
	orchestrator_job: {
		label: "Orchestrator job",
		from: "orchestrator_jobs",
		column: "job_id",
		order: "job_id",
		requiredTables: ["orchestrator_jobs"],
	},
	step: {
		label: "Step",
		from: "steps",
		column: "step_row_id",
		order: "step_row_id",
		requiredTables: ["steps"],
	},
};

export class InvalidEntityIdError extends AqvenValidationError {
	declare readonly code: "invalid_argument";
	readonly kind: ExtendedResolvableEntityKind;

	constructor(kind: ExtendedResolvableEntityKind, message?: string) {
		const label = ENTITY_RESOLUTION_SPECS[kind]?.label ?? String(kind);
		super(message ?? `${label} requires a non-empty id or prefix`, {
			code: "invalid_argument",
			httpStatus: 400,
		});
		this.name = "InvalidEntityIdError";
		this.kind = kind;
	}
}

export class EntityNotFoundError extends AqvenNotFoundError {
	declare readonly code: "not_found";
	readonly kind: ExtendedResolvableEntityKind;
	readonly idOrPrefix: string;

	constructor(
		kind: ExtendedResolvableEntityKind,
		idOrPrefix: string,
		customMessage?: string,
	) {
		const label = ENTITY_RESOLUTION_SPECS[kind]?.label ?? String(kind);
		super(customMessage ?? `${label} "${idOrPrefix}" not found`, {
			code: "not_found",
			httpStatus: 404,
		});
		this.name = "EntityNotFoundError";
		this.kind = kind;
		this.idOrPrefix = idOrPrefix;
	}
}

export class AmbiguousEntityIdError extends AqvenValidationError {
	declare readonly code: "ambiguous_id";
	readonly kind: ExtendedResolvableEntityKind;
	readonly idOrPrefix: string;
	readonly candidates: readonly string[];
	readonly hasMore: boolean;

	constructor(
		kind: ExtendedResolvableEntityKind,
		idOrPrefix: string,
		candidates: readonly string[],
		hasMore = false,
	) {
		const label = ENTITY_RESOLUTION_SPECS[kind]?.label ?? String(kind);
		const suffix = hasMore ? " (showing first 6)" : "";
		super(
			`${label} prefix "${idOrPrefix}" is ambiguous. Candidates: ${candidates.join(", ")}${suffix}`,
			{ code: "ambiguous_id", httpStatus: 400 },
		);
		this.name = "AmbiguousEntityIdError";
		this.kind = kind;
		this.idOrPrefix = idOrPrefix;
		this.candidates = candidates;
		this.hasMore = hasMore;
	}
}

function isMissingTableError(error: unknown): boolean {
	const msg = error instanceof Error ? error.message : String(error);
	return /no such table/i.test(msg);
}

async function resolveFromSource(
	client: SqlExecutor,
	kind: ExtendedResolvableEntityKind,
	fromClause: string,
	column: string,
	order: string,
	idOrPrefix: string,
): Promise<string> {
	const exact = await client.execute({
		sql: `SELECT ${column} AS id FROM ${fromClause}
		      WHERE ${column} = ? LIMIT 1`,
		args: [idOrPrefix],
	});
	if (exact.rows[0]?.id !== undefined && exact.rows[0]?.id !== null) {
		return String(exact.rows[0].id);
	}

	const prefixed = await client.execute({
		sql: `SELECT ${column} AS id FROM ${fromClause}
		      WHERE substr(${column}, 1, length(?)) = ?
		      ORDER BY ${order} LIMIT 7`,
		args: [idOrPrefix, idOrPrefix],
	});
	const hasMore = prefixed.rows.length > 6;
	const candidates = prefixed.rows.slice(0, 6).map((row) => String(row.id));
	if (candidates.length === 1 && candidates[0] && !hasMore) {
		return candidates[0];
	}
	if (candidates.length === 0) {
		throw new EntityNotFoundError(kind, idOrPrefix);
	}
	throw new AmbiguousEntityIdError(kind, idOrPrefix, candidates, hasMore);
}

/**
 * Resolves an exact entity ID or unambiguous literal prefix using `substr(...)`
 * so `%` and `_` characters are treated strictly as literal bytes, never SQLite
 * `LIKE` wildcards. Exact ID matches always take precedence over longer IDs
 * sharing the same prefix.
 */
export async function resolveEntityId(
	client: SqlExecutor,
	kind: ExtendedResolvableEntityKind,
	idOrPrefix: string,
): Promise<string> {
	const spec = ENTITY_RESOLUTION_SPECS[kind];
	if (!spec) {
		throw new InvalidEntityIdError(
			kind,
			`Unsupported entity kind "${String(kind)}"`,
		);
	}
	if (typeof idOrPrefix !== "string" || idOrPrefix.trim().length === 0) {
		throw new InvalidEntityIdError(kind);
	}

	try {
		return await resolveFromSource(
			client,
			kind,
			spec.from,
			spec.column,
			spec.order,
			idOrPrefix,
		);
	} catch (error) {
		if (
			error instanceof EntityNotFoundError ||
			error instanceof AmbiguousEntityIdError ||
			error instanceof InvalidEntityIdError
		) {
			throw error;
		}
		if (kind === "matrix" && isMissingTableError(error)) {
			// Fallback for pre-report DBs lacking `stability_reports`
			try {
				return await resolveFromSource(
					client,
					kind,
					"(SELECT DISTINCT matrix_id FROM runs WHERE matrix_id IS NOT NULL)",
					spec.column,
					spec.order,
					idOrPrefix,
				);
			} catch (fallbackErr) {
				if (isMissingTableError(fallbackErr)) {
					throw new EntityNotFoundError(kind, idOrPrefix);
				}
				throw fallbackErr;
			}
		}
		if (isMissingTableError(error)) {
			throw new EntityNotFoundError(kind, idOrPrefix);
		}
		throw error;
	}
}
