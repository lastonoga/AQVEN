import { REPORT_KINDS } from "@aqven/db";
import type { Client } from "@libsql/client";
import type { StabilityReportPayload } from "../lifecycle";

const [REPORT_KIND_MATRIX] = REPORT_KINDS;
import {
	type ArtifactDescriptorDto,
	type ArtifactDto,
	type AttemptDetailDto,
	type AttemptMetadataDto,
	type BodyDescriptor,
	type CheckDto,
	type CollectionDto,
	type EventDto,
	type MatrixSummaryDto,
	type MetricDto,
	type NoteDto,
	type RunDetailDto,
	type RunSummaryDto,
	type StepAttemptDto,
	type StepDto,
	bodyDescriptor,
	bodyValue,
	collection,
	decodeStoredBody,
	storedJson,
} from "./dto";
import { JournalCliError } from "./errors";
import { resolveJournalId } from "./prefix";

type Row = Record<string, unknown>;

export interface RunFilters {
	probe?: string;
	matrix?: string;
	matrixOnly?: boolean;
	statuses?: string[];
	kind?: string;
	dataset?: string;
	hash?: string;
	since?: string;
}

const RUN_SUMMARY_COLUMNS = `run_id, probe_id, probe_hash, kind, status, dataset_ref,
	input_hash, matrix_id, CAST(variant_json AS BLOB) AS variant_json,
	typeof(variant_json) AS variant_json_storage, model_requested, started_at, finished_at`;

function runSummary(row: Row): RunSummaryDto {
	return {
		runId: String(row.run_id),
		probeId: String(row.probe_id),
		probeHash: String(row.probe_hash),
		kind: String(row.kind),
		status: String(row.status),
		datasetRef: String(row.dataset_ref),
		inputHash: String(row.input_hash),
		matrixId: nullableString(row.matrix_id),
		variant: storedJson(
			decodeStoredBody(row.variant_json, row.variant_json_storage),
		),
		modelRequested: nullableString(row.model_requested),
		startedAt: String(row.started_at),
		finishedAt: nullableString(row.finished_at),
	};
}

function runDetail(row: Row): RunDetailDto {
	return {
		...runSummary(row),
		gitSha: nullableString(row.git_sha),
		policy: storedJson(
			decodeStoredBody(
				row.resolved_policy_json,
				row.resolved_policy_json_storage,
			),
		),
		lineage: {
			workflowExecutionId: nullableString(row.workflow_execution_id),
			resumedFrom: nullableString(row.resumed_from),
			replayFromStep: nullableString(row.replay_from_step),
		},
		stats: storedJson(decodeStoredBody(row.stats_json, row.stats_json_storage)),
		error: nullableStoredText(row.error, row.error_storage, "runs.error"),
	};
}

function pageRows<T>(
	rows: Row[],
	limit: number,
	map: (row: Row) => T,
	offset = 0,
): CollectionDto<T> {
	const hasMore = rows.length > limit;
	return collection(rows.slice(0, limit).map(map), limit, hasMore, offset);
}

export async function listRuns(
	client: Client,
	filters: RunFilters,
	limit: number,
	offset = 0,
): Promise<CollectionDto<RunSummaryDto>> {
	const where: string[] = [];
	const args: Array<string | number> = [];
	if (filters.probe !== undefined) {
		where.push("probe_id = ?");
		args.push(filters.probe);
	}
	if (filters.matrixOnly) where.push("matrix_id IS NOT NULL");
	else if (filters.matrix !== undefined) {
		where.push("matrix_id = ?");
		args.push(filters.matrix);
	}
	if (filters.statuses && filters.statuses.length > 0) {
		where.push(`status IN (${filters.statuses.map(() => "?").join(",")})`);
		args.push(...filters.statuses);
	}
	if (filters.kind !== undefined) {
		where.push("kind = ?");
		args.push(filters.kind);
	}
	if (filters.dataset !== undefined) {
		where.push("dataset_ref = ?");
		args.push(filters.dataset);
	}
	if (filters.hash !== undefined) {
		where.push("(probe_hash = ? OR substr(probe_hash, 1, length(?)) = ?)");
		args.push(filters.hash, filters.hash, filters.hash);
	}
	if (filters.since !== undefined) {
		where.push("started_at >= ?");
		args.push(filters.since);
	}
	const result = await client.execute({
		sql: `SELECT ${RUN_SUMMARY_COLUMNS} FROM runs
		      ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
		      ORDER BY started_at DESC, run_id DESC LIMIT ? OFFSET ?`,
		args: [...args, limit + 1, offset],
	});
	return pageRows(result.rows as unknown as Row[], limit, runSummary, offset);
}

export async function getRun(
	client: Client,
	idOrPrefix: string,
): Promise<RunDetailDto> {
	const runId = await resolveJournalId(client, "run", idOrPrefix);
	const result = await client.execute({
		sql: `SELECT ${RUN_SUMMARY_COLUMNS},
		             CAST(resolved_policy_json AS BLOB) AS resolved_policy_json,
		             typeof(resolved_policy_json) AS resolved_policy_json_storage,
		             CAST(stats_json AS BLOB) AS stats_json, typeof(stats_json) AS stats_json_storage,
		             CAST(error AS BLOB) AS error, typeof(error) AS error_storage,
		             git_sha, workflow_execution_id, resumed_from, replay_from_step
		      FROM runs WHERE run_id = ?`,
		args: [runId],
	});
	const row = result.rows[0] as unknown as Row | undefined;
	if (!row) throw new JournalCliError("not_found", `Run "${runId}" not found`);
	return runDetail(row);
}

const stepsSupersededColCache = new WeakMap<Client, Promise<boolean>>();
const attemptsSupersededColCache = new WeakMap<Client, Promise<boolean>>();

function hasSupersededColumn(
	cache: WeakMap<Client, Promise<boolean>>,
	client: Client,
	table: "steps" | "attempts",
): Promise<boolean> {
	let cached = cache.get(client);
	if (!cached) {
		cached = client
			.execute(`PRAGMA table_info(${table})`)
			.then((res) =>
				res.rows.some((r) => String(r.name) === "superseded_by_pass_id"),
			)
			.catch(() => false);
		cache.set(client, cached);
	}
	return cached;
}

export async function listSteps(
	client: Client,
	runId: string,
	limit: number,
	offset = 0,
): Promise<CollectionDto<StepDto>> {
	const hasSuperseded = await hasSupersededColumn(
		stepsSupersededColCache,
		client,
		"steps",
	);
	const result = await client.execute({
		sql: `SELECT step_row_id, step_id, step_type,
		             CAST(name AS BLOB) AS name, typeof(name) AS name_storage,
		             parent_step_row_id, status,
		             CAST(error AS BLOB) AS error, typeof(error) AS error_storage,
		             started_at, finished_at,
		             (input_json IS NULL) AS input_absent,
		             COALESCE(octet_length(input_json), 0) AS input_bytes,
		             CASE WHEN input_json IS NULL THEN NULL ELSE json_valid(input_json) END AS input_json_valid,
		             (output_json IS NULL) AS output_absent,
		             COALESCE(octet_length(output_json), 0) AS output_bytes,
		             CASE WHEN output_json IS NULL THEN NULL ELSE json_valid(output_json) END AS output_json_valid
		      FROM steps
		      WHERE run_id = ?${hasSuperseded ? " AND superseded_by_pass_id IS NULL" : ""}
		      ORDER BY started_at, step_row_id LIMIT ? OFFSET ?`,
		args: [runId, limit + 1, offset],
	});
	return pageRows(
		result.rows as unknown as Row[],
		limit,
		(row) => ({
			stepRowId: String(row.step_row_id),
			stepId: String(row.step_id),
			stepType: String(row.step_type),
			name: nullableStoredText(row.name, row.name_storage, "steps.name"),
			parentStepRowId: nullableString(row.parent_step_row_id),
			status: String(row.status),
			startedAt: String(row.started_at),
			finishedAt: nullableString(row.finished_at),
			error: nullableStoredText(row.error, row.error_storage, "steps.error"),
			input: storedDescriptor(row, "input", true),
			output: storedDescriptor(row, "output", true),
		}),
		offset,
	);
}

export interface AttemptFilters {
	statuses?: string[];
	item?: string;
	stage?: string;
}

const ATTEMPT_METADATA_COLUMNS = `attempt_id, run_id, step_row_id, stage, item_key,
	agent_name, model_requested, model_observed, provider_observed, attempt_seq,
	status, finish_reason, CAST(error AS BLOB) AS error, typeof(error) AS error_storage,
	started_at, duration_ms`;

export function attemptMetadata(row: Row): AttemptMetadataDto {
	return {
		attemptId: String(row.attempt_id),
		runId: String(row.run_id),
		stepRowId: nullableString(row.step_row_id),
		stage: nullableString(row.stage),
		itemKey: nullableString(row.item_key),
		agentName: nullableString(row.agent_name),
		modelRequested: nullableString(row.model_requested),
		modelObserved: nullableString(row.model_observed),
		providerObserved: nullableString(row.provider_observed),
		attemptSeq: Number(row.attempt_seq),
		status: String(row.status),
		finishReason: nullableString(row.finish_reason),
		startedAt: String(row.started_at),
		durationMs:
			row.duration_ms === null || row.duration_ms === undefined
				? null
				: Number(row.duration_ms),
		error: nullableStoredText(row.error, row.error_storage, "attempts.error"),
		raw: storedDescriptor(row, "raw", false),
		parsed: storedDescriptor(row, "parsed", true),
	};
}

/** Extract canonical error class/code from persisted attempt error_details_json. */
export function attemptErrorCode(errorDetails: unknown): string {
	if (errorDetails && typeof errorDetails === "object") {
		const details = errorDetails as Record<string, unknown>;
		if (typeof details.class === "string" && details.class.length > 0) {
			return details.class;
		}
		if (typeof details.code === "string" && details.code.length > 0) {
			return details.code;
		}
	}
	return "error";
}

function finiteNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Extract cost and token counts from persisted attempt usage_json. */
export function parseUsageSummary(usage: unknown): {
	costUsd: number | null;
	tokensIn: number | null;
	tokensOut: number | null;
} {
	if (!usage || typeof usage !== "object") {
		return { costUsd: null, tokensIn: null, tokensOut: null };
	}
	const record = usage as Record<string, unknown>;
	const raw =
		record.raw && typeof record.raw === "object"
			? (record.raw as Record<string, unknown>)
			: undefined;
	return {
		costUsd:
			finiteNumber(raw?.cost) ??
			finiteNumber(record.costUsd) ??
			finiteNumber(record.cost),
		tokensIn: finiteNumber(record.inputTokens),
		tokensOut: finiteNumber(record.outputTokens),
	};
}

/** List all attempts of a run with error.code, providerObserved, and usage summary. */
export async function listRunStepAttempts(
	client: Client,
	runId: string,
): Promise<StepAttemptDto[]> {
	const hasSuperseded = await hasSupersededColumn(
		attemptsSupersededColCache,
		client,
		"attempts",
	);
	const result = await client.execute({
		sql: `SELECT ${ATTEMPT_METADATA_COLUMNS},
		             CAST(error_details_json AS BLOB) AS error_details_json,
		             typeof(error_details_json) AS error_details_json_storage,
		             CAST(usage_json AS BLOB) AS usage_json,
		             typeof(usage_json) AS usage_json_storage,
		             (raw_output IS NULL) AS raw_absent,
		             COALESCE(octet_length(raw_output), 0) AS raw_bytes,
		             (parsed_output IS NULL) AS parsed_absent,
		             COALESCE(octet_length(parsed_output), 0) AS parsed_bytes,
		             CASE WHEN parsed_output IS NULL THEN NULL ELSE json_valid(parsed_output) END AS parsed_json_valid
		      FROM attempts
		      WHERE run_id = ?${hasSuperseded ? " AND superseded_by_pass_id IS NULL" : ""}
		      ORDER BY started_at, attempt_seq, attempt_id`,
		args: [runId],
	});
	return (result.rows as unknown as Row[]).map((row) => {
		const meta = attemptMetadata(row);
		const errorDetails = storedJson(
			decodeStoredBody(row.error_details_json, row.error_details_json_storage),
		);
		const usage = storedJson(
			decodeStoredBody(row.usage_json, row.usage_json_storage),
		);
		const { costUsd, tokensIn, tokensOut } = parseUsageSummary(usage);
		return {
			...meta,
			costUsd,
			tokensIn,
			tokensOut,
			error: meta.error
				? {
						code: attemptErrorCode(errorDetails),
						message: meta.error,
					}
				: null,
		};
	});
}

export async function listAttempts(
	client: Client,
	runId: string,
	filters: AttemptFilters,
	limit: number,
	offset = 0,
): Promise<CollectionDto<AttemptMetadataDto>> {
	const where = ["run_id = ?"];
	const args: Array<string | number> = [runId];
	if (filters.statuses && filters.statuses.length > 0) {
		where.push(`status IN (${filters.statuses.map(() => "?").join(",")})`);
		args.push(...filters.statuses);
	}
	if (filters.item !== undefined) {
		where.push("item_key = ?");
		args.push(filters.item);
	}
	if (filters.stage !== undefined) {
		where.push("stage = ?");
		args.push(filters.stage);
	}
	const result = await client.execute({
		sql: `SELECT ${ATTEMPT_METADATA_COLUMNS},
		             (raw_output IS NULL) AS raw_absent,
		             COALESCE(octet_length(raw_output), 0) AS raw_bytes,
		             (parsed_output IS NULL) AS parsed_absent,
		             COALESCE(octet_length(parsed_output), 0) AS parsed_bytes,
		             CASE WHEN parsed_output IS NULL THEN NULL ELSE json_valid(parsed_output) END AS parsed_json_valid
		      FROM attempts WHERE ${where.join(" AND ")}
		      ORDER BY started_at, attempt_seq, attempt_id LIMIT ? OFFSET ?`,
		args: [...args, limit + 1, offset],
	});
	return pageRows(
		result.rows as unknown as Row[],
		limit,
		attemptMetadata,
		offset,
	);
}

export async function getAttempt(
	client: Client,
	idOrPrefix: string,
): Promise<AttemptDetailDto> {
	const attemptId = await resolveJournalId(client, "attempt", idOrPrefix);
	const result = await client.execute({
		sql: `SELECT ${ATTEMPT_METADATA_COLUMNS},
		             (raw_output IS NULL) AS raw_absent,
		             COALESCE(octet_length(raw_output), 0) AS raw_bytes,
		             (parsed_output IS NULL) AS parsed_absent,
		             COALESCE(octet_length(parsed_output), 0) AS parsed_bytes,
		             CASE WHEN parsed_output IS NULL THEN NULL ELSE json_valid(parsed_output) END AS parsed_json_valid,
		             (input_json IS NULL) AS input_absent,
		             COALESCE(octet_length(input_json), 0) AS input_bytes,
		             CASE WHEN input_json IS NULL THEN NULL ELSE json_valid(input_json) END AS input_json_valid,
		             (prompt IS NULL) AS prompt_absent,
		             COALESCE(octet_length(prompt), 0) AS prompt_bytes,
		             (model_messages IS NULL) AS messages_absent,
		             COALESCE(octet_length(model_messages), 0) AS messages_bytes,
		             CASE WHEN model_messages IS NULL THEN NULL ELSE json_valid(model_messages) END AS messages_json_valid,
		             (error_details_json IS NULL) AS errorDetails_absent,
		             COALESCE(octet_length(error_details_json), 0) AS errorDetails_bytes,
		             CASE WHEN error_details_json IS NULL THEN NULL ELSE json_valid(error_details_json) END AS errorDetails_json_valid,
		             (usage_json IS NULL) AS usage_absent,
		             COALESCE(octet_length(usage_json), 0) AS usage_bytes,
		             CASE WHEN usage_json IS NULL THEN NULL ELSE json_valid(usage_json) END AS usage_json_valid
		      FROM attempts WHERE attempt_id = ?`,
		args: [attemptId],
	});
	const row = result.rows[0] as unknown as Row | undefined;
	if (!row) {
		throw new JournalCliError("not_found", `Attempt "${attemptId}" not found`);
	}
	return {
		...attemptMetadata(row),
		input: storedDescriptor(row, "input", true),
		prompt: storedDescriptor(row, "prompt", false),
		messages: storedDescriptor(row, "messages", true),
		errorDetails: storedDescriptor(row, "errorDetails", true),
		usage: storedDescriptor(row, "usage", true),
	};
}

const ATTEMPT_BODY_COLUMNS = [
	"input_json",
	"prompt",
	"model_messages",
	"raw_output",
	"parsed_output",
	"error_details_json",
	"usage_json",
] as const;

export type AttemptBodyField = (typeof ATTEMPT_BODY_COLUMNS)[number];

export async function getAttemptBodies(
	client: Client,
	attemptId: string,
): Promise<Row> {
	const result = await client.execute({
		sql: `SELECT CAST(input_json AS BLOB) AS input_json, typeof(input_json) AS input_json_storage,
		             CAST(prompt AS BLOB) AS prompt, typeof(prompt) AS prompt_storage,
		             CAST(model_messages AS BLOB) AS model_messages, typeof(model_messages) AS model_messages_storage,
		             CAST(raw_output AS BLOB) AS raw_output, typeof(raw_output) AS raw_output_storage,
		             CAST(parsed_output AS BLOB) AS parsed_output, typeof(parsed_output) AS parsed_output_storage,
		             CAST(error_details_json AS BLOB) AS error_details_json, typeof(error_details_json) AS error_details_json_storage,
		             CAST(usage_json AS BLOB) AS usage_json, typeof(usage_json) AS usage_json_storage
		      FROM attempts WHERE attempt_id = ?`,
		args: [attemptId],
	});
	const row = result.rows[0] as unknown as Row | undefined;
	if (!row)
		throw new JournalCliError("not_found", `Attempt "${attemptId}" not found`);
	for (const column of ATTEMPT_BODY_COLUMNS) {
		row[column] = decodeStoredBody(row[column], row[`${column}_storage`]);
		delete row[`${column}_storage`];
	}
	return row;
}

export async function listChecks(
	client: Client,
	runId: string,
	limit: number,
	offset = 0,
): Promise<CollectionDto<CheckDto>> {
	const result = await client.execute({
		sql: `SELECT check_id, name, status,
		             CAST(details_json AS BLOB) AS details_json, typeof(details_json) AS details_json_storage,
		             created_at FROM checks
		      WHERE run_id = ? ORDER BY created_at, check_id LIMIT ? OFFSET ?`,
		args: [runId, limit + 1, offset],
	});
	return pageRows(
		result.rows as unknown as Row[],
		limit,
		(row) => ({
			checkId: String(row.check_id),
			name: String(row.name),
			status: String(row.status),
			details: storedJson(
				decodeStoredBody(row.details_json, row.details_json_storage),
			),
			createdAt: String(row.created_at),
		}),
		offset,
	);
}

export async function listMetrics(
	client: Client,
	runId: string,
	limit: number,
	offset = 0,
): Promise<CollectionDto<MetricDto>> {
	const result = await client.execute({
		sql: `SELECT name, CAST(value_json AS BLOB) AS value_json,
		             typeof(value_json) AS value_json_storage
		      FROM metrics WHERE run_id = ? ORDER BY name LIMIT ? OFFSET ?`,
		args: [runId, limit + 1, offset],
	});
	return pageRows(
		result.rows as unknown as Row[],
		limit,
		(row) => ({
			name: String(row.name),
			value: storedJson(
				decodeStoredBody(row.value_json, row.value_json_storage),
			),
		}),
		offset,
	);
}

export async function listNotes(
	client: Client,
	runId: string,
	limit: number,
	offset = 0,
): Promise<CollectionDto<NoteDto>> {
	const result = await client.execute({
		sql: `SELECT note_id, kind, CAST(text AS BLOB) AS text, typeof(text) AS text_storage,
		             created_at FROM run_notes WHERE run_id = ?
		      ORDER BY created_at, note_id LIMIT ? OFFSET ?`,
		args: [runId, limit + 1, offset],
	});
	return pageRows(
		result.rows as unknown as Row[],
		limit,
		(row) => ({
			noteId: String(row.note_id),
			kind: String(row.kind),
			text: String(
				nullableStoredText(row.text, row.text_storage, "run_notes.text"),
			),
			createdAt: String(row.created_at),
		}),
		offset,
	);
}

export async function listArtifacts(
	client: Client,
	runId: string,
	limit: number,
	offset = 0,
): Promise<CollectionDto<ArtifactDescriptorDto>> {
	const result = await client.execute({
		sql: `SELECT name, created_at,
		             COALESCE(octet_length(json), 0) AS bytes,
		             json_valid(json) AS json_valid
		      FROM artifacts WHERE run_id = ? ORDER BY name LIMIT ? OFFSET ?`,
		args: [runId, limit + 1, offset],
	});
	return pageRows(
		result.rows as unknown as Row[],
		limit,
		(row) => ({
			name: String(row.name),
			createdAt: String(row.created_at),
			body: {
				absent: false,
				bytes: Number(row.bytes),
				jsonValid: Number(row.json_valid) === 1,
			},
		}),
		offset,
	);
}

export async function getArtifact(
	client: Client,
	runIdOrPrefix: string,
	name: string,
): Promise<ArtifactDto & { raw: unknown }> {
	const runId = await resolveJournalId(client, "run", runIdOrPrefix);
	const result = await client.execute({
		sql: `SELECT name, CAST(json AS BLOB) AS json, typeof(json) AS json_storage, created_at
		      FROM artifacts WHERE run_id = ? AND name = ?`,
		args: [runId, name],
	});
	const row = result.rows[0] as unknown as Row | undefined;
	if (!row) {
		throw new JournalCliError(
			"not_found",
			`Run ${runId} has no artifact "${name}"`,
		);
	}
	const raw = decodeStoredBody(row.json, row.json_storage);
	return {
		runId,
		name: String(row.name),
		createdAt: String(row.created_at),
		body: bodyDescriptor(raw, true),
		raw,
	};
}

export async function getRunInput(
	client: Client,
	runId: string,
): Promise<{ raw: unknown; value: unknown }> {
	const result = await client.execute({
		sql: `SELECT CAST(input_json AS BLOB) AS input_json, typeof(input_json) AS input_json_storage
		      FROM run_inputs WHERE run_id = ?`,
		args: [runId],
	});
	const row = result.rows[0] as unknown as Row | undefined;
	if (!row) {
		throw new JournalCliError("missing_body", `Run ${runId} has no input`);
	}
	const raw = decodeStoredBody(row.input_json, row.input_json_storage);
	return {
		raw,
		value: bodyValue(raw, true),
	};
}

export async function listEvents(
	client: Client,
	runId: string,
	types: string[] | undefined,
	limit: number,
	offset = 0,
): Promise<CollectionDto<EventDto>> {
	const where = ["run_id = ?"];
	const args: Array<string | number> = [runId];
	if (types && types.length > 0) {
		where.push(`type IN (${types.map(() => "?").join(",")})`);
		args.push(...types);
	}
	const result = await client.execute({
		sql: `SELECT event_id, type, CAST(payload_json AS BLOB) AS payload_json,
		             typeof(payload_json) AS payload_json_storage, created_at FROM run_events
		      WHERE ${where.join(" AND ")} ORDER BY event_id LIMIT ? OFFSET ?`,
		args: [...args, limit + 1, offset],
	});
	return pageRows(
		result.rows as unknown as Row[],
		limit,
		(row) => ({
			eventId: Number(row.event_id),
			type: String(row.type),
			payload: storedJson(
				decodeStoredBody(row.payload_json, row.payload_json_storage),
			),
			createdAt: String(row.created_at),
		}),
		offset,
	);
}

export async function listMatrices(
	client: Client,
	probe: string | undefined,
	limit: number,
	offset = 0,
): Promise<CollectionDto<MatrixSummaryDto>> {
	const result = await client.execute({
		sql: `SELECT r.matrix_id, COUNT(*) AS run_count,
		             MIN(r.started_at) AS first_started_at,
		             MAX(r.started_at) AS last_started_at,
		             json_group_array(DISTINCT r.probe_id) AS probe_ids_json,
		             s.fingerprint AS report_fingerprint,
		             s.computed_at AS report_computed_at
		      FROM runs r
		      LEFT JOIN stability_reports s ON s.scope_id = r.matrix_id
		                                   AND s.report_kind = '${REPORT_KIND_MATRIX}'
		      WHERE r.matrix_id IS NOT NULL
		      ${probe === undefined ? "" : "AND r.probe_id = ?"}
		      GROUP BY r.matrix_id, s.fingerprint, s.computed_at
		      ORDER BY last_started_at DESC, r.matrix_id LIMIT ? OFFSET ?`,
		args:
			probe === undefined ? [limit + 1, offset] : [probe, limit + 1, offset],
	});
	return pageRows(
		result.rows as unknown as Row[],
		limit,
		matrixSummary,
		offset,
	);
}

export async function getMatrixSummary(
	client: Client,
	matrixId: string,
): Promise<MatrixSummaryDto> {
	const result = await client.execute({
		sql: `SELECT r.matrix_id, COUNT(*) AS run_count,
		             MIN(r.started_at) AS first_started_at,
		             MAX(r.started_at) AS last_started_at,
		             json_group_array(DISTINCT r.probe_id) AS probe_ids_json,
		             s.fingerprint AS report_fingerprint,
		             s.computed_at AS report_computed_at
		      FROM runs r
		      LEFT JOIN stability_reports s ON s.scope_id = r.matrix_id
		                                   AND s.report_kind = '${REPORT_KIND_MATRIX}'
		      WHERE r.matrix_id = ?
		      GROUP BY r.matrix_id, s.fingerprint, s.computed_at`,
		args: [matrixId],
	});
	const row = result.rows[0] as unknown as Row | undefined;
	if (!row) {
		const report = await client.execute({
			sql: `SELECT scope_id AS matrix_id, probe_id, fingerprint, computed_at
			      FROM stability_reports
			      WHERE scope_id = ? AND report_kind = '${REPORT_KIND_MATRIX}'`,
			args: [matrixId],
		});
		const reportRow = report.rows[0] as unknown as Row | undefined;
		if (!reportRow) {
			throw new JournalCliError("not_found", `Matrix "${matrixId}" not found`);
		}
		return {
			matrixId,
			probeIds: [String(reportRow.probe_id)],
			runCount: 0,
			firstStartedAt: "",
			lastStartedAt: "",
			report: {
				fingerprint: String(reportRow.fingerprint),
				computedAt: String(reportRow.computed_at),
			},
		};
	}
	return matrixSummary(row);
}

export interface JournalStoredReport {
	fingerprint: string;
	computedAt: string;
	raw: unknown;
	payload: StabilityReportPayload;
}

export async function getStoredStabilityReport(
	client: Client,
	matrixId: string,
): Promise<JournalStoredReport> {
	const result = await client.execute({
		sql: `SELECT fingerprint, CAST(report_json AS BLOB) AS report_json,
		             typeof(report_json) AS report_json_storage, computed_at
		      FROM stability_reports
		      WHERE scope_id = ? AND report_kind = '${REPORT_KIND_MATRIX}'`,
		args: [matrixId],
	});
	const row = result.rows[0];
	if (!row) {
		throw new JournalCliError(
			"not_found",
			`Matrix "${matrixId}" has no stored stability report`,
		);
	}
	const raw = decodeStoredBody(row.report_json, row.report_json_storage);
	return {
		fingerprint: String(row.fingerprint),
		computedAt: String(row.computed_at),
		raw,
		payload: storedJson(raw) as StabilityReportPayload,
	};
}

function matrixSummary(row: Row): MatrixSummaryDto {
	const probeIds = storedJson(row.probe_ids_json);
	return {
		matrixId: String(row.matrix_id),
		probeIds: Array.isArray(probeIds) ? probeIds.map(String).sort() : [],
		runCount: Number(row.run_count),
		firstStartedAt: String(row.first_started_at),
		lastStartedAt: String(row.last_started_at),
		report: row.report_fingerprint
			? {
					fingerprint: String(row.report_fingerprint),
					computedAt: String(row.report_computed_at),
				}
			: null,
	};
}

export function storedDescriptor(
	row: Row,
	prefix: string,
	json: boolean,
): BodyDescriptor {
	if (Number(row[`${prefix}_absent`]) === 1) {
		return { absent: true, bytes: 0, jsonValid: null };
	}
	const valid = row[`${prefix}_json_valid`];
	return {
		absent: false,
		bytes: Number(row[`${prefix}_bytes`]),
		jsonValid:
			json && valid !== null && valid !== undefined
				? Number(valid) === 1
				: null,
	};
}

export function nullableStoredText(
	value: unknown,
	storage: unknown,
	column: string,
): string | null {
	const decoded = decodeStoredBody(value, storage);
	if (decoded === null || decoded === undefined) return null;
	if (storage === "text" && typeof decoded !== "string") {
		throw new JournalCliError(
			"invalid_encoding",
			`Stored text ${column} is not valid UTF-8`,
		);
	}
	return String(decoded);
}

export function nullableString(value: unknown): string | null {
	return value === null || value === undefined ? null : String(value);
}
